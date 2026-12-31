/* Unified Extensible Settings Registry, Versioned Persistence & Modal UI for Collie Pasture. */
(function (global) {
  "use strict";

  const SCHEMA_VERSION = 1;
  const STORAGE_KEY = "collie.pasture.settings";
  const HOUR_MS = 60 * 60 * 1000;
  const DAY_MS = 24 * HOUR_MS;
  const DEFAULT_AUTO_PEN_IDLE_MS = 6 * HOUR_MS;

  let cachedZonesMod = null;
  function getZonesMod() {
    if (global && global.ColliePastureZones) return global.ColliePastureZones;
    if (cachedZonesMod) return cachedZonesMod;
    if (typeof require === "function") {
      try {
        const st = require("./store.js");
        cachedZonesMod = (st && st.Zones) || null;
        return cachedZonesMod;
      } catch (_) {
        return null;
      }
    }
    return null;
  }

  const WEATHER_MODE_OPTIONS = Object.freeze([
    { value: "auto",         label: "跟随实时环境（自动）" },
    { value: "clear",        label: "锁定 · ☀ 白天晴" },
    { value: "cloudy",       label: "锁定 · ☁ 多云" },
    { value: "rain",         label: "锁定 · ☂ 细雨" },
    { value: "thunderstorm", label: "锁定 · ⚡ 雷阵雨" },
    { value: "snow",         label: "锁定 · ❄ 飘雪" },
    { value: "fog",          label: "锁定 · ≡ 薄雾" },
    { value: "dawn",         label: "锁定 · ☼ 清晨" },
    { value: "dusk",         label: "锁定 · ◐ 黄昏" },
    { value: "night",        label: "锁定 · ☾ 夜晚" },
  ]);
  const WEATHER_MODE_SET = new Set(WEATHER_MODE_OPTIONS.map((o) => o.value));

  const ACTIVITY_SORT_OPTIONS = Object.freeze([
    { value: "activity", label: "按活跃度（近期靠前 · 默认）" },
    { value: "recent",   label: "按最近消息时间" },
    { value: "stable",   label: "稳定位置（减少自动重排）" },
  ]);
  const ACTIVITY_SORT_SET = new Set(ACTIVITY_SORT_OPTIONS.map((o) => o.value));

  const DEFAULT_ZOOM_OPTIONS = Object.freeze([
    { value: "comfort",  label: "标准 1:1（默认）" },
    { value: "panorama", label: "全景一览（完整地图）" },
    { value: "close",    label: "特写放大（1.22×）" },
  ]);
  const DEFAULT_ZOOM_SET = new Set(DEFAULT_ZOOM_OPTIONS.map((o) => o.value));

  const BGM_LOOP_OPTIONS = Object.freeze([
    { value: "playlist", label: "歌单轮播（随机不重复）" },
    { value: "single",   label: "单曲循环（无缝续播）" },
  ]);

  const AUTO_PEN_PRESET_OPTIONS = Object.freeze([
    { value: 0,           label: "不自动" },
    { value: 1 * HOUR_MS, label: "1 小时" },
    { value: 6 * HOUR_MS, label: "6 小时（默认）" },
    { value: 12 * HOUR_MS, label: "12 小时" },
    { value: 1 * DAY_MS,  label: "1 天" },
    { value: 3 * DAY_MS,  label: "3 天" },
    { value: 7 * DAY_MS,  label: "7 天" },
  ]);

  const STAGE_STRIP_MAX_CARDS_OPTIONS = Object.freeze([
    { value: "auto", label: "自动（按视口高度 4–6 张 · 默认）" },
    { value: "3",    label: "3 张（极简）" },
    { value: "4",    label: "4 张" },
    { value: "5",    label: "5 张" },
    { value: "6",    label: "6 张" },
    { value: "8",    label: "8 张（高密）" },
    { value: "10",   label: "10 张（最多）" },
  ]);

  const PET_COAT_OPTIONS = Object.freeze([
    Object.freeze({ value: "border-collie", label: "边牧", color: "#3f8d63" }),
    Object.freeze({ value: "husky",         label: "哈士奇", color: "#3a78bd" }),
    Object.freeze({ value: "shiba",         label: "柴犬", color: "#c24f32" }),
    Object.freeze({ value: "russian-blue",  label: "蓝猫", color: "#357e77" }),
    Object.freeze({ value: "ragdoll",       label: "布偶", color: "#6d6399" }),
    Object.freeze({ value: "black-cat",     label: "黑猫", color: "#d49a34" }),
  ]);
  const PET_COAT_SET = new Set(PET_COAT_OPTIONS.map((o) => o.value));

  const DISPATCH_KIND_OPTIONS = Object.freeze([
    { value: "",       label: "默认引擎（自动）" },
    { value: "claude", label: "Claude" },
    { value: "codex",  label: "Codex" },
    { value: "agy",    label: "Antigravity" },
    { value: "cursor", label: "Cursor" },
  ]);
  const DISPATCH_KIND_SET = new Set(DISPATCH_KIND_OPTIONS.map((o) => o.value));

  function normalizePetCoat(raw) {
    if (raw === null || raw === undefined) return "border-collie";
    let val = String(raw).trim();
    if (val.startsWith('"')) {
      try { val = String(JSON.parse(val) || "").trim(); } catch (_) { /* keep raw */ }
    }
    val = val.toLowerCase();
    return PET_COAT_SET.has(val) ? val : "border-collie";
  }

  function normalizeDispatchKind(raw) {
    const s = String(raw || "").trim().toLowerCase();
    return DISPATCH_KIND_SET.has(s) ? s : "";
  }

  function normalizeDispatchMachine(raw) {
    return String(raw || "").trim().slice(0, 120);
  }

  function resolvePetControlModeFromSkin(skinCfg) {
    if (global && global.ColliePastureDrawer && typeof global.ColliePastureDrawer.resolveWhistlePetControlMode === "function") {
      return global.ColliePastureDrawer.resolveWhistlePetControlMode(skinCfg);
    }
    if (!skinCfg || typeof skinCfg !== "object") {
      return { mode: "coat", variants: [] };
    }
    const variants = (skinCfg.pet && Array.isArray(skinCfg.pet.variants)) ? skinCfg.pet.variants : [];
    if (variants.length > 0) {
      return { mode: "variants", variants };
    }
    const sprites = (skinCfg.sprites && typeof skinCfg.sprites === "object") ? skinCfg.sprites : {};
    const hasCustomPetSheet = Boolean(sprites["collie-sheet"]);
    const hasCustomSinglePet = Boolean(skinCfg.pet && (skinCfg.pet.sprite || skinCfg.pet.sheetLayout === "single"));
    if (hasCustomPetSheet || hasCustomSinglePet) {
      return { mode: "hidden", variants: [] };
    }
    return { mode: "coat", variants: [] };
  }

  function normalizeStageStripMaxCards(raw) {
    if (raw === null || raw === undefined || raw === "") return "auto";
    const s = String(raw).trim().toLowerCase();
    if (!s || s === "auto" || s === "0") return "auto";
    const n = Number(s);
    if (!Number.isFinite(n)) return "auto";
    const clamped = Math.max(3, Math.min(10, Math.round(n)));
    return String(clamped);
  }

  const DEFAULT_SECTIONS = Object.freeze([
    Object.freeze({
      id: "drawer",
      title: "话题与抽屉",
      description: "控制话题抽屉的消息展示、提交行为、已读推进与排位归档策略",
    }),
    Object.freeze({
      id: "scene",
      title: "场景与画面",
      description: "统一调整画风皮肤、天气昼夜、节能模式、小地图与默认视角",
    }),
    Object.freeze({
      id: "audio",
      title: "音频与提醒",
      description: "控制背景音乐（BGM）、事件提示音效与消息通知策略",
    }),
  ]);

  function toBool(raw, fallback) {
    if (typeof raw === "boolean") return raw;
    if (raw === 1 || raw === "1" || raw === "true") return true;
    if (raw === 0 || raw === "0" || raw === "false") return false;
    return Boolean(fallback);
  }

  function clampPercent(raw, fallback) {
    const n = Number(raw);
    if (!Number.isFinite(n)) return fallback;
    const clamped = Math.max(0, Math.min(100, n));
    return Math.round(clamped / 5) * 5;
  }

  function normalizeAutoPenMs(raw) {
    if (raw === null || raw === undefined || raw === "") return DEFAULT_AUTO_PEN_IDLE_MS;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) return DEFAULT_AUTO_PEN_IDLE_MS;
    if (n === 0) return 0;
    return Math.min(365 * DAY_MS, Math.round(n));
  }

  function formatAutoPenMsShort(ms) {
    const n = normalizeAutoPenMs(ms);
    if (n === 0) return "不自动";
    if (n >= DAY_MS && n % DAY_MS === 0) return `${n / DAY_MS} 天`;
    if (n >= HOUR_MS && n % HOUR_MS === 0) return `${n / HOUR_MS} 小时`;
    const mins = Math.max(1, Math.round(n / 60000));
    return `${mins} 分钟`;
  }

  function normalizeSkinId(raw, ctx) {
    const val = typeof raw === "string" ? raw.trim().toLowerCase() : "";
    if (!val || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(val)) return "pasture";
    if (ctx && typeof ctx.getSkinOptions === "function") {
      const opts = ctx.getSkinOptions();
      if (Array.isArray(opts) && opts.length > 0) {
        if (opts.some((o) => String(o.value || "").toLowerCase() === val)) return val;
        return String(opts[0].value || "pasture");
      }
    }
    return val;
  }

  function safeStorageGet(storage, key) {
    if (!storage || typeof storage.getItem !== "function") return null;
    try {
      return storage.getItem(key);
    } catch (_) {
      return null;
    }
  }

  function safeStorageSet(storage, key, val) {
    if (!storage || typeof storage.setItem !== "function") return false;
    try {
      storage.setItem(key, String(val));
      return true;
    } catch (_) {
      return false;
    }
  }

  /**
   * Default declarative setting definitions.
   * Each entry is schema-validated, version-tolerant, and maps directly to a real runtime capability.
   */
  function createDefaultRegistry() {
    return [
      /* ---------------- Section 1: 话题与抽屉 ---------------- */
      {
        key: "hideDrawerActivity",
        section: "drawer",
        type: "boolean",
        label: "抽屉里隐藏动态",
        description: "隐藏话题抽屉中的系统动态、工具事件与 Agent 状态条目，仅保留人机对话与待拍板卡片",
        defaultValue: false,
        normalize: (v) => toBool(v, false),
      },
      {
        key: "autoCloseDrawerAfterAction",
        section: "drawer",
        type: "boolean",
        label: "发消息或拍板后自动关闭抽屉",
        description: "在话题抽屉内发送回复成功，或提交拍板/审批选项成功后自动关闭抽屉",
        defaultValue: false,
        normalize: (v) => toBool(v, false),
      },
      {
        key: "autoMarkRead",
        section: "drawer",
        type: "boolean",
        label: "阅读自动标记已读",
        description: "打开话题抽屉或浏览到新到达消息时自动推进已读游标；关闭后可手动点击「标为已读」",
        defaultValue: true,
        normalize: (v) => toBool(v, true),
      },
      {
        key: "activitySortMode",
        section: "drawer",
        type: "select",
        label: "话题排位策略",
        description: "控制草原上活跃话题由近及远的自然排位规则（近期活跃靠前，定时任务在后景）",
        defaultValue: "activity",
        options: ACTIVITY_SORT_OPTIONS,
        normalize: (v) => {
          const s = String(v || "").trim().toLowerCase();
          return ACTIVITY_SORT_SET.has(s) ? s : "activity";
        },
      },
      {
        key: "layoutActions",
        section: "drawer",
        type: "action",
        isAction: true,
        label: "话题位置与重排",
        description: "按最新活跃度由近及远自然重排，或一键清除手动摆放恢复自动排布",
      },
      {
        key: "defaultDispatchMachine",
        section: "drawer",
        type: "select",
        label: "发起新话题默认机器",
        description: "底部输入框发起新话题时的默认目标机器（留空由 Collie 按记忆偏好自动决定）",
        defaultValue: "",
        getOptions: (values, ctx) => {
          const cur = normalizeDispatchMachine(values ? values.defaultDispatchMachine : "");
          const list = [{ value: "", label: "跟随默认（按 Collie 偏好）" }];
          const machines = (ctx && typeof ctx.getMachineOptions === "function") ? ctx.getMachineOptions() : [];
          if (Array.isArray(machines)) {
            for (const m of machines) {
              if (!m || !m.value) continue;
              if (!list.some((o) => o.value === String(m.value))) {
                list.push({ value: String(m.value), label: String(m.label || m.value) });
              }
            }
          }
          if (cur && !list.some((o) => o.value === cur)) {
            list.push({ value: cur, label: `当前自定义（${cur}）` });
          }
          return list;
        },
        normalize: (v) => normalizeDispatchMachine(v),
      },
      {
        key: "defaultDispatchKind",
        section: "drawer",
        type: "select",
        label: "发起新话题默认引擎",
        description: "底部输入框发起新话题时的默认偏好 Agent 引擎",
        defaultValue: "",
        options: DISPATCH_KIND_OPTIONS,
        normalize: (v) => normalizeDispatchKind(v),
      },
      {
        key: "stageStripMaxCards",
        section: "drawer",
        type: "select",
        label: "左侧台前调度卡片数量",
        description: "控制左侧悬浮台前调度最多展示的话题微缩窗张数；超过视口舒适高度时会自动紧凑缩放并避让顶栏与底栏",
        defaultValue: "auto",
        getOptions: (values) => {
          const cur = normalizeStageStripMaxCards(values ? values.stageStripMaxCards : "auto");
          const list = STAGE_STRIP_MAX_CARDS_OPTIONS.map((o) => ({ value: o.value, label: o.label }));
          if (!list.some((o) => o.value === cur)) {
            list.push({ value: cur, label: `当前自定义（${cur} 张）` });
          }
          return list;
        },
        normalize: (v) => normalizeStageStripMaxCards(v),
        readLegacy: (storage) => {
          const raw = safeStorageGet(storage, "collie.pasture.stageStripMaxCards");
          if (raw === null || raw === "") return undefined;
          return normalizeStageStripMaxCards(raw);
        },
        writeLegacy: (storage, v) => {
          safeStorageSet(storage, "collie.pasture.stageStripMaxCards", normalizeStageStripMaxCards(v));
        },
      },
      {
        key: "autoPenIdleMs",
        section: "drawer",
        type: "select",
        label: "空闲话题自动收进羊圈",
        description: "静息超过指定时长后自动归档至羊圈（执行中或待拍板的话题不受影响）",
        defaultValue: DEFAULT_AUTO_PEN_IDLE_MS,
        valueType: "number",
        getOptions: (values) => {
          const cur = normalizeAutoPenMs(values ? values.autoPenIdleMs : DEFAULT_AUTO_PEN_IDLE_MS);
          const list = AUTO_PEN_PRESET_OPTIONS.map((o) => ({ value: o.value, label: o.label }));
          if (!list.some((o) => o.value === cur)) {
            list.push({ value: cur, label: `当前自定义（${formatAutoPenMsShort(cur)}）` });
          }
          return list;
        },
        normalize: (v) => normalizeAutoPenMs(v),
        readLegacy: (storage) => {
          const raw = safeStorageGet(storage, "collie.pasture.autoPenIdleMs");
          if (raw === null || raw === "") return undefined;
          return normalizeAutoPenMs(raw);
        },
        writeLegacy: (storage, v) => {
          safeStorageSet(storage, "collie.pasture.autoPenIdleMs", String(normalizeAutoPenMs(v)));
        },
      },
      {
        key: "zoneRules",
        section: "drawer",
        type: "zones",
        label: "自动分牧区规则",
        description: "按话题标题、最近消息摘要与关联 Agent 自动匹配牧区（零手工负担，亦可在抽屉/右键菜单单话题覆盖）",
        get defaultValue() {
          const zm = getZonesMod();
          return zm ? zm.cloneDefaultZones() : [];
        },
        normalize: (v) => {
          const zm = getZonesMod();
          return zm ? zm.normalizeZoneRules(v) : (Array.isArray(v) ? v : []);
        },
        equals: (a, b) => {
          const zm = getZonesMod();
          if (zm && typeof zm.areZoneRulesEqual === "function") return zm.areZoneRulesEqual(a, b);
          return JSON.stringify(a) === JSON.stringify(b);
        },
        readLegacy: (storage) => {
          const zm = getZonesMod();
          if (!zm) return undefined;
          const raw = safeStorageGet(storage, zm.STORAGE_ZONE_RULES);
          if (!raw) return undefined;
          return zm.normalizeZoneRules(raw);
        },
        writeLegacy: (storage, v) => {
          const zm = getZonesMod();
          if (!zm) return;
          safeStorageSet(storage, zm.STORAGE_ZONE_RULES, JSON.stringify(zm.exportZoneRulesEnvelope(v)));
        },
      },

      /* ---------------- Section 2: 场景与画面 ---------------- */
      {
        key: "skin",
        section: "scene",
        type: "select",
        label: "画风皮肤",
        description: "切换内置或外部扩展画风皮肤，与顶栏皮肤切换器实时同步",
        defaultValue: "pasture",
        getOptions: (_values, ctx) => {
          if (ctx && typeof ctx.getSkinOptions === "function") {
            const list = ctx.getSkinOptions();
            if (Array.isArray(list) && list.length > 0) return list;
          }
          return [
            { value: "pasture", label: "水彩草原" },
            { value: "shanshui", label: "国风山水" },
          ];
        },
        normalize: (v, ctx) => normalizeSkinId(v, ctx),
        readLegacy: (storage, ctx) => {
          const raw = safeStorageGet(storage, "collie.pasture.skin");
          if (!raw) return undefined;
          let parsed = raw;
          if (raw.startsWith('"')) {
            try { parsed = JSON.parse(raw); } catch (_) { parsed = raw; }
          }
          return normalizeSkinId(parsed, ctx);
        },
        writeLegacy: (storage, v) => {
          safeStorageSet(storage, "collie.pasture.skin", String(v || "pasture"));
        },
      },
      {
        key: "petCoat",
        section: "scene",
        type: "petAppearance",
        label: "切换边牧毛色",
        description: "切换统筹主角形象或边牧毛色，与顶栏皮肤菜单及 Collie 主界面实时同步",
        defaultValue: "border-collie",
        normalize: (v) => normalizePetCoat(v),
        readLegacy: (storage) => {
          const raw = safeStorageGet(storage, "collie.coat");
          if (raw === null || raw === "") return undefined;
          return normalizePetCoat(raw);
        },
        writeLegacy: (storage, v) => {
          safeStorageSet(storage, "collie.coat", JSON.stringify(normalizePetCoat(v)));
        },
      },
      {
        key: "weatherMode",
        section: "scene",
        type: "select",
        label: "天气与昼夜氛围",
        description: "选择跟随实时天气与日出日落自动变化，或手动锁定特定天气/时段",
        defaultValue: "auto",
        options: WEATHER_MODE_OPTIONS,
        normalize: (v) => {
          const s = String(v || "").trim().toLowerCase();
          return WEATHER_MODE_SET.has(s) ? s : "auto";
        },
      },
      {
        key: "ecoMode",
        section: "scene",
        type: "boolean",
        label: "节能模式",
        description: "关闭动态光影与天气粒子并降低空闲帧率，降低 CPU/GPU 占用",
        defaultValue: false,
        normalize: (v) => toBool(v, false),
        readLegacy: (storage) => {
          const raw = safeStorageGet(storage, "collie.pasture.effects");
          if (raw === null) return undefined;
          return raw === "0";
        },
        writeLegacy: (storage, v) => {
          safeStorageSet(storage, "collie.pasture.effects", v ? "0" : "1");
        },
      },
      {
        key: "showMinimap",
        section: "scene",
        type: "boolean",
        label: "显示缩略小地图",
        description: "当前视口未涵盖整张地图时，在右下角显示可点击跳转的导航小地图",
        defaultValue: true,
        normalize: (v) => toBool(v, true),
      },
      {
        key: "defaultZoom",
        section: "scene",
        type: "select",
        label: "默认视角缩放",
        description: "进入草原或按 Space 归位时的默认取景比例（切换后立即应用）",
        defaultValue: "comfort",
        options: DEFAULT_ZOOM_OPTIONS,
        normalize: (v) => {
          const s = String(v || "").trim().toLowerCase();
          return DEFAULT_ZOOM_SET.has(s) ? s : "comfort";
        },
      },
      {
        key: "hideLabels",
        section: "scene",
        type: "boolean",
        label: "隐藏场景话题名牌",
        description: "隐藏画布上常驻的话题名称标签，鼠标悬停时仍可临时查看",
        defaultValue: false,
        normalize: (v) => toBool(v, false),
        readLegacy: (storage) => {
          const raw = safeStorageGet(storage, "collie.pasture.hideLabels");
          if (raw === null) return undefined;
          return raw === "1";
        },
        writeLegacy: (storage, v) => {
          safeStorageSet(storage, "collie.pasture.hideLabels", v ? "1" : "0");
        },
      },
      {
        key: "zenMode",
        section: "scene",
        type: "boolean",
        label: "Zen 专注模式",
        description: "开启后仅展示独立 Zen 关注名单内的话题并居中排布，Zen 外待拍板仅在顶栏安静提示（快捷键 Z）",
        defaultValue: false,
        normalize: (v) => toBool(v, false),
        readLegacy: (storage) => {
          const raw = safeStorageGet(storage, "collie.pasture.zenMode");
          if (raw === null) return undefined;
          return raw === "1" || raw === "true";
        },
        writeLegacy: (storage, v) => {
          safeStorageSet(storage, "collie.pasture.zenMode", v ? "1" : "0");
        },
      },

      /* ---------------- Section 3: 音频与提醒 ---------------- */
      {
        key: "bgmEnabled",
        section: "audio",
        type: "boolean",
        label: "背景音乐（BGM）",
        description: "为含配乐的皮肤启用背景音乐，切后台自动淡出暂停",
        defaultValue: false,
        normalize: (v) => toBool(v, false),
        getHint: (values, ctx) => {
          if (ctx && typeof ctx.getBgmHint === "function") {
            return String(ctx.getBgmHint(values) || "");
          }
          return "";
        },
        readLegacy: (storage) => {
          const raw = safeStorageGet(storage, "collie.pasture.bgm");
          if (raw === null) return undefined;
          return raw === "1" || raw === "true";
        },
        writeLegacy: (storage, v) => {
          safeStorageSet(storage, "collie.pasture.bgm", v ? "1" : "0");
        },
      },
      {
        key: "bgmVolume",
        section: "audio",
        type: "range",
        label: "BGM 音量",
        description: "调节背景音乐相对音量（100% 为皮肤默认校准音量）",
        defaultValue: 100,
        min: 0,
        max: 100,
        step: 5,
        formatValue: (v) => `${clampPercent(v, 100)}%`,
        disabledWhen: (values) => !values.bgmEnabled,
        normalize: (v) => clampPercent(v, 100),
        readLegacy: (storage) => {
          const raw = safeStorageGet(storage, "collie.pasture.bgmVolume");
          if (raw === null || raw === "") return undefined;
          const n = Number(raw);
          if (!Number.isFinite(n)) return undefined;
          return clampPercent(n <= 1 ? n * 100 : n, 100);
        },
        writeLegacy: (storage, v) => {
          const pct = clampPercent(v, 100);
          safeStorageSet(storage, "collie.pasture.bgmVolume", String(Math.round(pct) / 100));
        },
      },
      {
        key: "bgmLoopMode",
        section: "audio",
        type: "select",
        label: "BGM 切歌模式",
        description: "多曲目皮肤下的播放循环策略",
        defaultValue: "playlist",
        options: BGM_LOOP_OPTIONS,
        disabledWhen: (values) => !values.bgmEnabled,
        normalize: (v) => (String(v || "").trim().toLowerCase() === "single" ? "single" : "playlist"),
        readLegacy: (storage) => {
          const raw = safeStorageGet(storage, "collie.pasture.bgmLoop");
          if (raw === null || raw === "") return undefined;
          return String(raw).trim().toLowerCase() === "single" ? "single" : "playlist";
        },
        writeLegacy: (storage, v) => {
          safeStorageSet(storage, "collie.pasture.bgmLoop", v === "single" ? "single" : "playlist");
        },
      },
      {
        key: "sfxEnabled",
        section: "audio",
        type: "boolean",
        label: "事件提示音效",
        description: "开启完工羊叫、待拍板犬吠与吹哨等牧场拟真提醒音效",
        defaultValue: false,
        normalize: (v) => toBool(v, false),
        readLegacy: (storage) => {
          const raw = safeStorageGet(storage, "collie.pasture.sound");
          if (raw === null) return undefined;
          return raw === "1";
        },
        writeLegacy: (storage, v) => {
          safeStorageSet(storage, "collie.pasture.sound", v ? "1" : "0");
        },
      },
      {
        key: "sfxVolume",
        section: "audio",
        type: "range",
        label: "事件音效音量",
        description: "调节全部事件提示与互动音效的播放音量",
        defaultValue: 100,
        min: 0,
        max: 100,
        step: 5,
        formatValue: (v) => `${clampPercent(v, 100)}%`,
        disabledWhen: (values) => !values.sfxEnabled,
        normalize: (v) => clampPercent(v, 100),
        readLegacy: (storage) => {
          const raw = safeStorageGet(storage, "collie.pasture.sfxVolume");
          if (raw === null || raw === "") return undefined;
          const n = Number(raw);
          if (!Number.isFinite(n)) return undefined;
          return clampPercent(n <= 1 ? n * 100 : n, 100);
        },
        writeLegacy: (storage, v) => {
          const pct = clampPercent(v, 100);
          safeStorageSet(storage, "collie.pasture.sfxVolume", String(Math.round(pct) / 100));
        },
      },
      {
        key: "notifyOnlyOnTaskFinish",
        section: "audio",
        type: "boolean",
        label: "仅 Agent 结束时通知",
        description: "屏蔽派活回执与运行中过程输出，单个 Agent 结束或待拍板时正常提醒",
        defaultValue: false,
        normalize: (v) => toBool(v, false),
      },
    ];
  }

  /**
   * Tolerant schema migrator for stored localStorage envelopes.
   * Handles: missing/corrupt JSON, flat legacy objects without envelope, older or newer schemaVersion,
   * unknown extra fields, and invalid field types.
   */
  function parseRawEnvelope(rawString) {
    if (typeof rawString !== "string" || !rawString.trim()) {
      return { valid: false, schemaVersion: 0, values: {} };
    }
    let parsed = null;
    try {
      parsed = JSON.parse(rawString);
    } catch (_) {
      return { valid: false, schemaVersion: 0, values: {} };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { valid: false, schemaVersion: 0, values: {} };
    }
    const ver = Number(parsed.schemaVersion);
    const hasEnvelope = parsed.values && typeof parsed.values === "object" && !Array.isArray(parsed.values);
    const rawValues = hasEnvelope ? parsed.values : parsed;
    return {
      valid: true,
      schemaVersion: Number.isFinite(ver) && ver > 0 ? Math.floor(ver) : 0,
      values: rawValues,
    };
  }

  function createSettingsManager(opts) {
    const cfg = opts || {};
    const storage = cfg.storage !== undefined
      ? cfg.storage
      : (typeof localStorage !== "undefined" ? localStorage : null);
    const storageKey = String(cfg.storageKey || STORAGE_KEY);
    const ctx = cfg.ctx || {};

    const sections = (Array.isArray(cfg.sections) && cfg.sections.length
      ? cfg.sections
      : DEFAULT_SECTIONS
    ).map((s) => ({ ...s }));
    const sectionIds = new Set(sections.map((s) => s.id));

    const defs = [];
    const defByKey = new Map();
    const values = Object.create(null);
    const listeners = new Set();

    function normalizeForDef(def, raw) {
      if (typeof def.normalize === "function") {
        try {
          return def.normalize(raw, ctx);
        } catch (_) {
          return def.defaultValue;
        }
      }
      return raw === undefined ? def.defaultValue : raw;
    }

    function registerSection(sec) {
      if (!sec || !sec.id || sectionIds.has(sec.id)) return false;
      const copy = {
        id: String(sec.id),
        title: String(sec.title || sec.id),
        description: String(sec.description || ""),
      };
      sections.push(copy);
      sectionIds.add(copy.id);
      return true;
    }

    const initialEnvelope = parseRawEnvelope(safeStorageGet(storage, storageKey));

    function hydrateDefValue(def, envelope) {
      const envValues = envelope && envelope.valid ? envelope.values : null;
      if (envValues && Object.prototype.hasOwnProperty.call(envValues, def.key)) {
        return normalizeForDef(def, envValues[def.key]);
      }
      if (typeof def.readLegacy === "function" && storage) {
        try {
          const legacyVal = def.readLegacy(storage, ctx);
          if (legacyVal !== undefined) {
            return normalizeForDef(def, legacyVal);
          }
        } catch (_) { /* ignore */ }
      }
      return normalizeForDef(def, def.defaultValue);
    }

    function register(def) {
      if (!def || typeof def !== "object" || !def.key) {
        throw new Error("Setting definition must include a non-empty key");
      }
      const key = String(def.key).trim();
      if (!key) throw new Error("Setting definition key cannot be blank");
      const entry = {
        ...def,
        key,
        section: String(def.section || "drawer"),
        type: String(def.type || "boolean"),
      };
      if (!sectionIds.has(entry.section)) {
        registerSection({ id: entry.section, title: entry.section, description: "" });
      }
      if (defByKey.has(key)) {
        const idx = defs.findIndex((d) => d.key === key);
        if (idx >= 0) defs[idx] = entry;
      } else {
        defs.push(entry);
      }
      defByKey.set(key, entry);
      if (!entry.isAction) {
        values[key] = hydrateDefValue(entry, initialEnvelope);
      }
      return entry;
    }

    const baseDefs = Array.isArray(cfg.registry) ? cfg.registry : createDefaultRegistry();
    for (const d of baseDefs) register(d);

    function persist(syncLegacyKeys) {
      if (!storage) return false;
      const payload = {
        schemaVersion: SCHEMA_VERSION,
        values: getAll(),
      };
      const ok = safeStorageSet(storage, storageKey, JSON.stringify(payload));
      if (Array.isArray(syncLegacyKeys)) {
        for (const k of syncLegacyKeys) {
          const d = defByKey.get(k);
          if (d && !d.isAction && typeof d.writeLegacy === "function") {
            try { d.writeLegacy(storage, values[k], ctx); } catch (_) { /* ignore */ }
          }
        }
      }
      return ok;
    }

    function notify(event) {
      for (const fn of [...listeners]) {
        try { fn(event); } catch (_) { /* keep other listeners healthy */ }
      }
    }

    function get(key) {
      return Object.prototype.hasOwnProperty.call(values, key) ? values[key] : undefined;
    }

    function getAll() {
      const out = {};
      for (const d of defs) {
        if (!d.isAction) out[d.key] = values[d.key];
      }
      return out;
    }

    function getDefaults() {
      const out = {};
      for (const d of defs) {
        if (!d.isAction) out[d.key] = normalizeForDef(d, d.defaultValue);
      }
      return out;
    }

    function areValuesEqual(def, a, b) {
      if (def && typeof def.equals === "function") {
        try { return Boolean(def.equals(a, b)); } catch (_) { /* fallback */ }
      }
      return a === b;
    }

    function isKeyDefault(key) {
      const d = defByKey.get(key);
      if (!d || d.isAction) return true;
      return areValuesEqual(d, values[key], normalizeForDef(d, d.defaultValue));
    }

    function getModifiedKeys() {
      return defs.filter((d) => !d.isAction && !isKeyDefault(d.key)).map((d) => d.key);
    }

    function isDefault() {
      return getModifiedKeys().length === 0;
    }

    function patch(updates, setOpts) {
      if (!updates || typeof updates !== "object") return [];
      const opt = setOpts || {};
      const prevValues = getAll();
      const changedKeys = [];
      for (const [k, rawVal] of Object.entries(updates)) {
        const d = defByKey.get(k);
        if (!d || d.isAction) continue;
        const nextVal = normalizeForDef(d, rawVal);
        if (!areValuesEqual(d, values[k], nextVal) || opt.force) {
          values[k] = nextVal;
          changedKeys.push(k);
        }
      }
      if (!changedKeys.length) return [];
      persist(opt.syncLegacy === false ? [] : changedKeys);
      if (!opt.silent) {
        notify({
          changedKeys,
          values: getAll(),
          prevValues,
          source: String(opt.source || "user"),
        });
      }
      return changedKeys;
    }

    function set(key, rawVal, setOpts) {
      const changed = patch({ [key]: rawVal }, setOpts);
      return changed.length > 0;
    }

    function reset(resetOpts) {
      const defaults = getDefaults();
      return patch(defaults, {
        ...(resetOpts || {}),
        source: String((resetOpts && resetOpts.source) || "reset"),
      });
    }

    function resetSection(sectionId, resetOpts) {
      const updates = {};
      for (const d of defs) {
        if (d.section === sectionId && !d.isAction) {
          updates[d.key] = normalizeForDef(d, d.defaultValue);
        }
      }
      return patch(updates, {
        ...(resetOpts || {}),
        source: String((resetOpts && resetOpts.source) || "reset-section"),
      });
    }

    function subscribe(listener) {
      if (typeof listener !== "function") return () => {};
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    }

    return {
      schemaVersion: SCHEMA_VERSION,
      storageKey,
      get,
      getAll,
      getDefaults,
      isKeyDefault,
      getModifiedKeys,
      isDefault,
      set,
      patch,
      reset,
      resetSection,
      subscribe,
      register,
      registerSection,
      getSections: () => sections.map((s) => ({ ...s })),
      getRegistry: () => defs.map((d) => ({ ...d })),
      getSchema: () => ({
        schemaVersion: SCHEMA_VERSION,
        sections: sections.map((s) => ({
          ...s,
          items: defs.filter((d) => d.section === s.id).map((d) => ({ ...d })),
        })),
      }),
    };
  }

  /* ---------------- Declarative Modal UI Controller (Pure DOM, Zero innerHTML) ---------------- */
  function createSettingsModal({ root, manager, triggerBtn, ctx, onOpen, onClose, onReset }) {
    if (!root || !manager) {
      return {
        open: () => false,
        close: () => false,
        toggle: () => false,
        isOpen: () => false,
        sync: () => {},
      };
    }

    const doc = root.ownerDocument || (typeof document !== "undefined" ? document : null);
    if (!doc) {
      return {
        open: () => false,
        close: () => false,
        toggle: () => false,
        isOpen: () => false,
        sync: () => {},
      };
    }

    function el(tag, cls, text) {
      const n = doc.createElement(tag);
      if (cls) n.className = cls;
      if (text !== undefined && text !== null) n.textContent = String(text);
      return n;
    }

    // Same non-credential hint contract as drawer.js markNonCredentialField:
    // zone name/keyword fields must not trigger contact/password autofill.
    function markNonCredentialField(node, name) {
      if (!node || typeof node.setAttribute !== "function") return node;
      if (name) node.setAttribute("name", name);
      node.setAttribute("autocomplete", "off");
      node.setAttribute("data-1p-ignore", "true");
      node.setAttribute("data-lpignore", "true");
      node.setAttribute("data-bwignore", "true");
      node.setAttribute("data-form-type", "other");
      return node;
    }

    let isOpenState = false;
    let built = false;
    let bodyEl = null;
    let footStatusEl = null;
    let resetBtn = null;
    let closeBtn = null;
    let dialogEl = null;
    const controlRefs = new Map(); // key -> { def, row, control, valueEl, hintEl }

    function makeGearSvg(size) {
      const NS = "http://www.w3.org/2000/svg";
      const svg = doc.createElementNS(NS, "svg");
      svg.setAttribute("width", String(size || 16));
      svg.setAttribute("height", String(size || 16));
      svg.setAttribute("viewBox", "0 0 24 24");
      svg.setAttribute("fill", "none");
      svg.setAttribute("stroke", "currentColor");
      svg.setAttribute("stroke-width", "2");
      svg.setAttribute("stroke-linecap", "round");
      svg.setAttribute("stroke-linejoin", "round");
      svg.setAttribute("aria-hidden", "true");
      const c = doc.createElementNS(NS, "circle");
      c.setAttribute("cx", "12");
      c.setAttribute("cy", "12");
      c.setAttribute("r", "3");
      const p = doc.createElementNS(NS, "path");
      p.setAttribute("d", "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z");
      svg.append(c, p);
      return svg;
    }

    function resolveOptions(def, values) {
      if (typeof def.getOptions === "function") {
        return def.getOptions(values, ctx) || [];
      }
      return Array.isArray(def.options) ? def.options : [];
    }

    function populateSelectOptions(selectEl, options, currentVal) {
      selectEl.replaceChildren();
      const strCur = String(currentVal);
      for (const opt of options) {
        const o = doc.createElement("option");
        o.value = String(opt.value);
        o.textContent = String(opt.label || opt.value);
        if (o.value === strCur) o.selected = true;
        selectEl.appendChild(o);
      }
      selectEl.value = strCur;
    }

    function buildDom() {
      root.replaceChildren();
      controlRefs.clear();

      dialogEl = el("div", "settings-dialog");
      dialogEl.setAttribute("role", "dialog");
      dialogEl.setAttribute("aria-modal", "true");
      dialogEl.setAttribute("aria-labelledby", "settings-modal-title");

      const head = el("div", "settings-head");
      const titleWrap = el("div", "settings-title-wrap");
      const titleRow = el("div", "settings-title-row");
      const titleH2 = el("h2", "settings-title", "牧场设置");
      titleH2.id = "settings-modal-title";
      titleRow.append(makeGearSvg(16), titleH2);
      const sub = el("div", "settings-sub", "即时生效 · 自动保存至本机");
      titleWrap.append(titleRow, sub);

      closeBtn = el("button", "popover-close settings-close", "×");
      closeBtn.type = "button";
      closeBtn.setAttribute("aria-label", "关闭设置");
      closeBtn.title = "关闭 (Esc)";
      closeBtn.addEventListener("click", () => close());
      head.append(titleWrap, closeBtn);

      bodyEl = el("div", "settings-body");
      const schema = manager.getSchema();
      const curValues = manager.getAll();

      for (const sec of schema.sections) {
        if (!sec.items.length) continue;
        const secEl = el("section", "settings-section");
        secEl.dataset.section = sec.id;
        const secHead = el("div", "settings-sec-head");
        secHead.append(el("h3", "settings-sec-title", sec.title));
        if (sec.description) {
          secHead.append(el("p", "settings-sec-desc", sec.description));
        }
        secEl.appendChild(secHead);

        const listEl = el("div", "settings-list");
        for (const def of sec.items) {
          const row = el("div", `settings-row settings-row-${def.type}`);
          row.dataset.settingKey = def.key;

          const info = el("div", "settings-row-info");
          const labelId = `setting-lbl-${def.key}`;
          const lbl = el("label", "settings-row-label", def.label);
          lbl.id = labelId;
          info.appendChild(lbl);
          const descEl = def.description ? el("div", "settings-row-desc", def.description) : el("div", "settings-row-desc hidden");
          info.appendChild(descEl);
          const hintEl = el("div", "settings-row-hint hidden");
          info.appendChild(hintEl);

          const ctrlWrap = el("div", "settings-row-ctrl");
          let control = null;
          let valueEl = null;

          if (def.type === "boolean") {
            const btn = el("button", "settings-switch");
            btn.type = "button";
            btn.setAttribute("role", "switch");
            btn.setAttribute("aria-labelledby", labelId);
            btn.dataset.settingControl = def.key;
            const thumb = el("span", "settings-switch-thumb");
            btn.appendChild(thumb);
            btn.addEventListener("click", () => {
              const cur = Boolean(manager.get(def.key));
              manager.set(def.key, !cur, { source: "modal" });
            });
            ctrlWrap.appendChild(btn);
            control = btn;
          } else if (def.type === "select") {
            const sel = el("select", "settings-select");
            sel.id = `setting-ctrl-${def.key}`;
            lbl.setAttribute("for", sel.id);
            sel.setAttribute("aria-labelledby", labelId);
            sel.dataset.settingControl = def.key;
            populateSelectOptions(sel, resolveOptions(def, curValues), curValues[def.key]);
            sel.addEventListener("change", () => {
              const nextVal = def.valueType === "number" ? Number(sel.value) : sel.value;
              manager.set(def.key, nextVal, { source: "modal" });
            });
            ctrlWrap.appendChild(sel);
            control = sel;
          } else if (def.type === "range") {
            const wrap = el("div", "settings-range-wrap");
            const inp = el("input", "settings-range");
            inp.type = "range";
            inp.id = `setting-ctrl-${def.key}`;
            lbl.setAttribute("for", inp.id);
            inp.setAttribute("aria-labelledby", labelId);
            inp.min = String(def.min ?? 0);
            inp.max = String(def.max ?? 100);
            inp.step = String(def.step ?? 5);
            inp.value = String(curValues[def.key] ?? def.defaultValue);
            inp.dataset.settingControl = def.key;
            valueEl = el("span", "settings-range-val");
            inp.addEventListener("input", () => {
              const num = Number(inp.value);
              if (valueEl) {
                valueEl.textContent = typeof def.formatValue === "function" ? def.formatValue(num) : String(num);
              }
              manager.set(def.key, num, { source: "modal" });
            });
            wrap.append(inp, valueEl);
            ctrlWrap.appendChild(wrap);
            control = inp;
          } else if (def.type === "zones") {
            const zm = getZonesMod();
            const editor = el("div", "settings-zones-editor");
            editor.dataset.settingControl = def.key;

            const toolbar = el("div", "settings-zones-toolbar");
            const addBtn = el("button", "btn sm settings-zones-add", "+ 新增牧区");
            addBtn.type = "button";
            const resetZonesBtn = el("button", "btn sm settings-zones-reset", "恢复默认规则");
            resetZonesBtn.type = "button";
            toolbar.append(addBtn, resetZonesBtn);

            const rowsWrap = el("div", "settings-zones-list");

            const getCurrentList = () => {
              const cur = manager.get(def.key);
              return zm ? zm.normalizeZoneRules(cur) : (Array.isArray(cur) ? cur.map((x) => ({ ...x })) : []);
            };

            const updateZoneToolbarState = () => {
              const listNow = getCurrentList();
              const maxZ = zm ? zm.MAX_ZONES : 12;
              addBtn.disabled = listNow.length >= maxZ;
              resetZonesBtn.disabled = manager.isKeyDefault(def.key);
            };

            const commitZones = (nextList, optsCommit) => {
              const src = (optsCommit && optsCommit.source) || "modal";
              manager.set(def.key, nextList, { source: src });
              if (optsCommit && optsCommit.rebuild) renderZoneRows(true);
              else updateZoneToolbarState();
            };

            const renderZoneRows = (force) => {
              if (!force && doc.activeElement && rowsWrap.contains(doc.activeElement)) {
                updateZoneToolbarState();
                return;
              }
              rowsWrap.replaceChildren();
              const zonesList = getCurrentList();
              const palette = (zm && Array.isArray(zm.ZONE_COLOR_PALETTE)) ? zm.ZONE_COLOR_PALETTE : ["#e07b39", "#3b82f6", "#2a9d68", "#7c6ee6"];

              zonesList.forEach((zone, idx) => {
                const itemRow = el("div", "settings-zone-item");
                itemRow.dataset.zoneId = zone.id;

                const colorBtn = el("button", "settings-zone-color");
                colorBtn.type = "button";
                colorBtn.title = "点击切换牧区标识色";
                colorBtn.setAttribute("aria-label", `切换「${zone.name}」牧区颜色`);
                colorBtn.style.background = zone.color;
                colorBtn.addEventListener("click", () => {
                  const listNow = getCurrentList();
                  if (!listNow[idx]) return;
                  const curPos = palette.findIndex((c) => c.toLowerCase() === String(listNow[idx].color || "").toLowerCase());
                  listNow[idx].color = palette[(curPos + 1) % palette.length];
                  commitZones(listNow, { rebuild: true });
                });

                const nameInp = markNonCredentialField(el("input", "settings-zone-name"), "zone_name");
                nameInp.type = "text";
                nameInp.value = zone.name;
                nameInp.maxLength = 20;
                nameInp.placeholder = "牧区名";
                nameInp.setAttribute("aria-label", `牧区 ${idx + 1} 名称`);
                nameInp.addEventListener("change", () => {
                  const listNow = getCurrentList();
                  if (!listNow[idx]) return;
                  const nextName = String(nameInp.value || "").trim().slice(0, 20);
                  if (!nextName) {
                    nameInp.value = listNow[idx].name;
                    return;
                  }
                  listNow[idx].name = nextName;
                  commitZones(listNow, { source: "modal-zone-input", rebuild: false });
                });

                const kwInp = markNonCredentialField(el("input", "settings-zone-keywords"), "zone_keywords");
                kwInp.type = "text";
                kwInp.value = zm ? zm.formatKeywordsInput(zone.keywords) : (Array.isArray(zone.keywords) ? zone.keywords.join(", ") : "");
                kwInp.placeholder = zone.isFallback ? "关键词（逗号分隔，未命中其他牧区自动兜底）" : "关键词（逗号或空格分隔，如 告警, 压测, ocr）";
                kwInp.setAttribute("aria-label", `牧区「${zone.name}」关键词`);
                kwInp.addEventListener("change", () => {
                  const listNow = getCurrentList();
                  if (!listNow[idx]) return;
                  listNow[idx].keywords = zm ? zm.parseKeywordsInput(kwInp.value) : String(kwInp.value || "").split(/[\s,，]+/).filter(Boolean);
                  commitZones(listNow, { source: "modal-zone-input", rebuild: false });
                });

                let tailEl;
                if (zone.isFallback) {
                  tailEl = el("span", "settings-zone-fallback-badge", "兜底");
                  tailEl.title = "默认兜底牧区：未命中其他牧区关键词的话题将自动落入此区";
                } else {
                  tailEl = el("button", "settings-zone-del", "×");
                  tailEl.type = "button";
                  tailEl.title = `删除牧区「${zone.name}」`;
                  tailEl.setAttribute("aria-label", `删除牧区「${zone.name}」`);
                  tailEl.addEventListener("click", () => {
                    const listNow = getCurrentList();
                    if (listNow.length <= 1) return;
                    listNow.splice(idx, 1);
                    commitZones(listNow, { rebuild: true });
                  });
                }

                itemRow.append(colorBtn, nameInp, kwInp, tailEl);
                rowsWrap.appendChild(itemRow);
              });
              updateZoneToolbarState();
            };

            addBtn.addEventListener("click", () => {
              const listNow = getCurrentList();
              const maxZ = zm ? zm.MAX_ZONES : 12;
              if (listNow.length >= maxZ) return;
              const palette = (zm && Array.isArray(zm.ZONE_COLOR_PALETTE)) ? zm.ZONE_COLOR_PALETTE : ["#d9468f"];
              const newIdx = listNow.length + 1;
              const newZone = {
                id: `custom_${Date.now().toString(36).slice(-4)}_${newIdx}`,
                name: `牧区 ${newIdx}`,
                color: palette[(newIdx - 1) % palette.length],
                isFallback: false,
                keywords: [],
              };
              const fbIdx = listNow.findIndex((z) => z.isFallback);
              if (fbIdx >= 0) listNow.splice(fbIdx, 0, newZone);
              else listNow.push(newZone);
              commitZones(listNow, { rebuild: true });
            });

            resetZonesBtn.addEventListener("click", () => {
              const defaults = zm ? zm.cloneDefaultZones() : [];
              commitZones(defaults, { rebuild: true });
            });

            editor.append(toolbar, rowsWrap);
            editor._renderZoneRows = renderZoneRows;
            ctrlWrap.appendChild(editor);
            control = editor;
            renderZoneRows(true);
          } else if (def.type === "petAppearance") {
            const container = el("div", "settings-pet-appearance");
            container.dataset.settingControl = def.key;

            const resolveAppearanceState = (vals) => {
              if (ctx && typeof ctx.getPetAppearanceState === "function") {
                const st = ctx.getPetAppearanceState(vals);
                if (st && typeof st === "object") return st;
              }
              const spritesMod = global.ColliePastureSprites;
              const appearanceMod = global.ColliePastureAppearance;
              const activeSkinId = (appearanceMod && typeof appearanceMod.getSkin === "function")
                ? appearanceMod.getSkin()
                : String((vals && vals.skin) || "pasture");
              const skinCfg = (spritesMod && typeof spritesMod.getSkinConfig === "function")
                ? spritesMod.getSkinConfig(activeSkinId)
                : null;
              const petCtrl = resolvePetControlModeFromSkin(skinCfg);
              const selectedVariantId = (petCtrl.mode === "variants" && spritesMod && typeof spritesMod.getSelectedPetVariantId === "function")
                ? spritesMod.getSelectedPetVariantId(activeSkinId, ctx && ctx.storage)
                : (petCtrl.variants[0] ? petCtrl.variants[0].id : null);
              return {
                mode: petCtrl.mode,
                skinId: activeSkinId,
                variants: petCtrl.variants,
                selectedVariantId,
                coat: normalizePetCoat(vals ? vals.petCoat : "border-collie"),
              };
            };

            const renderPetAppearance = (vals) => {
              const st = resolveAppearanceState(vals || manager.getAll());
              const mode = st.mode || "coat";
              row.dataset.petControl = mode;
              container.dataset.petControl = mode;
              container.replaceChildren();

              if (mode === "hidden") {
                row.classList.add("hidden");
                return;
              }
              row.classList.remove("hidden");

              if (mode === "variants" && Array.isArray(st.variants) && st.variants.length > 0) {
                lbl.textContent = "切换主角";
                descEl.textContent = "选择当前画风下的统筹主角形象，与顶栏皮肤菜单实时同步";
                descEl.classList.remove("hidden");
                const variantPills = el("div", "pet-variant-pills");
                variantPills.dataset.skinId = String(st.skinId || "");
                variantPills.setAttribute("role", "radiogroup");
                variantPills.setAttribute("aria-label", "切换主角");
                const activeVarId = st.selectedVariantId || (st.variants[0] && st.variants[0].id) || "";
                for (const v of st.variants) {
                  const isAct = activeVarId === v.id;
                  const pill = el("button", "pet-variant-pill" + (isAct ? " active" : ""));
                  pill.type = "button";
                  pill.dataset.skinId = String(st.skinId || "");
                  pill.dataset.variantId = v.id;
                  pill.setAttribute("role", "radio");
                  pill.setAttribute("aria-checked", String(isAct));
                  pill.title = `切换主角：${v.name}`;
                  if (v.icon) {
                    if (v.iconType === "image") {
                      const vImg = doc.createElement("img");
                      vImg.className = "pet-variant-img";
                      vImg.src = v.icon;
                      vImg.alt = "";
                      pill.appendChild(vImg);
                    } else {
                      pill.appendChild(el("span", "pet-variant-icon", v.icon));
                    }
                  }
                  pill.appendChild(el("span", "", v.name));
                  pill.addEventListener("click", () => {
                    let matched = null;
                    if (ctx && typeof ctx.onSelectPetVariant === "function") {
                      matched = ctx.onSelectPetVariant(st.skinId, v.id);
                    } else {
                      const spritesMod = global.ColliePastureSprites;
                      const appearanceMod = global.ColliePastureAppearance;
                      if (spritesMod && typeof spritesMod.setSelectedPetVariantId === "function") {
                        matched = spritesMod.setSelectedPetVariantId(st.skinId, v.id, ctx && ctx.storage);
                        if (appearanceMod && typeof appearanceMod.applyLook === "function") appearanceMod.applyLook();
                      }
                    }
                    const nextId = (matched && matched.id) || v.id;
                    variantPills.querySelectorAll(".pet-variant-pill").forEach((b) => {
                      const act = b.dataset.variantId === nextId;
                      b.classList.toggle("active", act);
                      b.setAttribute("aria-checked", String(act));
                    });
                  });
                  variantPills.appendChild(pill);
                }
                container.appendChild(variantPills);
              } else {
                lbl.textContent = "切换边牧毛色";
                descEl.textContent = "切换统筹边牧毛色，与 Collie 主界面实时同步";
                descEl.classList.remove("hidden");
                const currentCoat = normalizePetCoat(st.coat !== undefined ? st.coat : manager.get(def.key));
                const coatPills = el("div", "coat-pills");
                coatPills.setAttribute("role", "radiogroup");
                coatPills.setAttribute("aria-label", "切换边牧毛色");
                for (const opt of PET_COAT_OPTIONS) {
                  const isAct = currentCoat === opt.value;
                  const pill = el("button", "coat-pill" + (isAct ? " active" : ""));
                  pill.type = "button";
                  pill.dataset.coat = opt.value;
                  pill.setAttribute("role", "radio");
                  pill.setAttribute("aria-checked", String(isAct));
                  const dot = el("span", "coat-dot");
                  dot.style.background = opt.color;
                  pill.append(dot, el("span", "", opt.label));
                  pill.addEventListener("click", (ev) => {
                    manager.set(def.key, opt.value, { source: "modal" });
                    if (ctx && typeof ctx.onSelectCoat === "function") {
                      ctx.onSelectCoat(ev, opt.value, opt.label);
                    }
                  });
                  coatPills.appendChild(pill);
                }
                container.appendChild(coatPills);
              }
            };

            container._renderPetAppearance = renderPetAppearance;
            ctrlWrap.appendChild(container);
            control = container;
            renderPetAppearance(curValues);
          } else if (def.type === "action") {
            const actionWrap = el("div", "settings-action-btns");
            actionWrap.dataset.settingControl = def.key;

            const renderActionRow = () => {
              actionWrap.replaceChildren();
              const st = (ctx && typeof ctx.getLayoutActionState === "function")
                ? (ctx.getLayoutActionState() || {})
                : {};
              const customCount = Math.max(0, Number(st.customPosCount) || 0);
              const meadowCount = Math.max(0, Number(st.meadowCount) || 0);
              const topicUnit = String(st.topicUnit || "话题羊");
              const topicCounter = String(st.topicCounter || "只");

              if (customCount > 0) {
                descEl.textContent = `已有 ${customCount} ${topicCounter}${topicUnit}自定义摆放，可清除手动摆放并按最新活跃度重新排布`;
                descEl.classList.remove("hidden");
                const resetPosBtn = el("button", "btn sm settings-reset-pos-btn", "重置全部位置");
                resetPosBtn.type = "button";
                resetPosBtn.title = `清除全部手动摆放，并按最新活跃度重新排布${topicUnit}`;
                resetPosBtn.addEventListener("click", () => {
                  if (ctx && typeof ctx.onResetAllPositions === "function") {
                    ctx.onResetAllPositions();
                  }
                  renderActionRow();
                });
                actionWrap.appendChild(resetPosBtn);
              } else {
                descEl.textContent = `按最新活跃度由近及远自然重排全部${topicUnit}（定时任务固定在后景）`;
                descEl.classList.remove("hidden");
              }

              const resortBtn = el("button", "btn sm settings-resort-btn", "按活跃度重排");
              resortBtn.type = "button";
              resortBtn.title = `按最新活跃度由近及远自然重排全部${topicUnit}（定时任务固定在后景）`;
              resortBtn.disabled = meadowCount < 2 && customCount === 0;
              resortBtn.addEventListener("click", () => {
                if (ctx && typeof ctx.onResortByActivity === "function") {
                  ctx.onResortByActivity();
                }
                renderActionRow();
              });
              actionWrap.appendChild(resortBtn);
            };

            actionWrap._renderActionRow = renderActionRow;
            ctrlWrap.appendChild(actionWrap);
            control = actionWrap;
            renderActionRow();
          }

          row.append(info, ctrlWrap);
          listEl.appendChild(row);
          controlRefs.set(def.key, { def, row, control, valueEl, hintEl, labelEl: lbl, descEl });
        }
        secEl.appendChild(listEl);
        bodyEl.appendChild(secEl);
      }

      const foot = el("div", "settings-foot");
      footStatusEl = el("span", "settings-foot-status", "当前为默认配置");
      const footActions = el("div", "settings-foot-actions");
      resetBtn = el("button", "btn sm settings-reset-btn", "恢复默认");
      resetBtn.type = "button";
      resetBtn.id = "settings-reset-btn";
      resetBtn.addEventListener("click", () => {
        const changed = manager.reset({ source: "modal-reset" });
        sync();
        if (typeof onReset === "function") onReset(changed);
      });
      const doneBtn = el("button", "btn primary sm settings-done-btn", "完成");
      doneBtn.type = "button";
      doneBtn.id = "settings-done-btn";
      doneBtn.addEventListener("click", () => close());
      footActions.append(resetBtn, doneBtn);
      foot.append(footStatusEl, footActions);

      dialogEl.append(head, bodyEl, foot);
      root.appendChild(dialogEl);

      // Click outside dialog card (on backdrop) closes modal
      root.addEventListener("click", (ev) => {
        if (ev.target === root) close();
      });

      built = true;
    }

    function sync() {
      if (!built) return;
      const values = manager.getAll();
      for (const [key, ref] of controlRefs.entries()) {
        const { def, row, control, valueEl, hintEl } = ref;
        const val = values[key];
        const disabled = typeof def.disabledWhen === "function" ? Boolean(def.disabledWhen(values, ctx)) : false;
        row.classList.toggle("is-disabled", disabled);

        if (def.type === "boolean" && control) {
          const on = Boolean(val);
          control.classList.toggle("active", on);
          control.setAttribute("aria-checked", String(on));
          control.disabled = disabled;
        } else if (def.type === "select" && control) {
          if (typeof def.getOptions === "function") {
            populateSelectOptions(control, resolveOptions(def, values), val);
          } else {
            control.value = String(val);
          }
          control.disabled = disabled;
        } else if (def.type === "range" && control) {
          control.value = String(val);
          control.disabled = disabled;
          if (valueEl) {
            valueEl.textContent = typeof def.formatValue === "function" ? def.formatValue(val) : String(val);
          }
        } else if (def.type === "zones" && control && typeof control._renderZoneRows === "function") {
          control._renderZoneRows(false);
        } else if (def.type === "petAppearance" && control && typeof control._renderPetAppearance === "function") {
          control._renderPetAppearance(values);
        } else if (def.type === "action" && control && typeof control._renderActionRow === "function") {
          control._renderActionRow();
        }

        if (hintEl) {
          const hintText = typeof def.getHint === "function" ? String(def.getHint(values, ctx) || "").trim() : "";
          hintEl.textContent = hintText;
          hintEl.classList.toggle("hidden", !hintText);
        }
      }

      const modKeys = manager.getModifiedKeys();
      if (footStatusEl) {
        footStatusEl.textContent = modKeys.length > 0
          ? `已自定义 ${modKeys.length} 项配置`
          : "当前为默认配置";
      }
      if (resetBtn) {
        resetBtn.disabled = modKeys.length === 0;
      }
    }

    function open() {
      if (!built) buildDom();
      sync();
      if (isOpenState) return true;
      isOpenState = true;
      root.classList.remove("hidden");
      root.setAttribute("aria-hidden", "false");
      if (triggerBtn) {
        triggerBtn.setAttribute("aria-expanded", "true");
        triggerBtn.classList.add("is-open");
      }
      if (typeof onOpen === "function") onOpen();
      if (closeBtn && typeof closeBtn.focus === "function") {
        try { closeBtn.focus({ preventScroll: true }); } catch (_) { closeBtn.focus(); }
      }
      return true;
    }

    function close() {
      if (!isOpenState) return false;
      isOpenState = false;
      root.classList.add("hidden");
      root.setAttribute("aria-hidden", "true");
      if (triggerBtn) {
        triggerBtn.setAttribute("aria-expanded", "false");
        triggerBtn.classList.remove("is-open");
      }
      if (typeof onClose === "function") onClose();
      return true;
    }

    function toggle() {
      return isOpenState ? close() : open();
    }

    manager.subscribe(() => {
      if (built) sync();
    });

    return {
      open,
      close,
      toggle,
      isOpen: () => isOpenState,
      sync,
      focusSetting: (key) => {
        if (!isOpenState) open();
        const ref = controlRefs.get(String(key || ""));
        if (ref && ref.row && typeof ref.row.scrollIntoView === "function") {
          try { ref.row.scrollIntoView({ behavior: "smooth", block: "center" }); } catch (_) { ref.row.scrollIntoView(); }
        }
        return Boolean(ref);
      },
      rebuild: () => {
        buildDom();
        sync();
      },
    };
  }

  const api = Object.freeze({
    SCHEMA_VERSION,
    STORAGE_KEY,
    DEFAULT_SECTIONS,
    WEATHER_MODE_OPTIONS,
    ACTIVITY_SORT_OPTIONS,
    DEFAULT_ZOOM_OPTIONS,
    BGM_LOOP_OPTIONS,
    AUTO_PEN_PRESET_OPTIONS,
    PET_COAT_OPTIONS,
    DISPATCH_KIND_OPTIONS,
    normalizePetCoat,
    normalizeDispatchKind,
    normalizeDispatchMachine,
    resolvePetControlModeFromSkin,
    createDefaultRegistry,
    parseRawEnvelope,
    createSettingsManager,
    createSettingsModal,
  });

  global.ColliePastureSettings = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);

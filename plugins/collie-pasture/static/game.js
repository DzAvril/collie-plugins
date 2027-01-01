/* Collie Pasture — Extensible Pure-Frontend Game Mode Layer (Zero Real-Data Intrusion).
   - Strictly isolated simulation layer: never mutates Store, real topic coordinates, or issues write requests.
   - Pluggable game registry (registerGame / listGames / getGame) with data-driven per-skin compatibility.
   - Built-in games: "herding" (牧羊赶圈 / 水墨归栏), "leapfrog" (跳山羊 / 水墨跃羊), and "counting" (草原数羊眼力王 / 水墨数羊识真).
   - External skin packs opt in per game via skin.json `games.<gameId>.supported: true`;
     skins without explicit compatibility declarations safely degrade to unsupported.
*/
(function (global) {
  "use strict";

  const DEFAULT_GAME_ID = "herding";
  const LEAPFROG_GAME_ID = "leapfrog";
  const COUNTING_GAME_ID = "counting";
  const COUNTING_TOTAL_ROUNDS = 5;
  const COUNTING_COUNTDOWN_SEC = 2.1;
  const COUNTING_ANSWER_TIMEOUT_SEC = 12;
  const COUNTING_REVEAL_DURATION_SEC = 2.8;
  const HIGH_SCORE_STORAGE_KEY = "collie.pasture.game.highScores";
  const DAILY_STATS_STORAGE_KEY = "collie.pasture.game.dailyStats";
  const ROUND_DURATION_SEC = 60;
  const ACTION_COOLDOWN_SEC = 1.25;
  const COMBO_WINDOW_SEC = 4.2;
  const HERDING_MIN_SHEEP = 4;
  const LEAPFROG_MIN_SHEEP = 3;
  const PEN_RESPAWN_COOLDOWN_SEC = 5.5;

  const WELLNESS_THRESHOLDS = Object.freeze({
    sessionStepSec: 10 * 60, // 10 min continuous session reminder
    dailyFirstSec: 15 * 60,  // 15 min daily cumulative reminder
    dailySecondSec: 30 * 60, // 30 min daily cumulative reminder
  });

  function triggerSoundEvent(sound, eventName, fallbackMethod, opts) {
    if (!sound) return false;
    if (typeof sound.playEvent === "function") {
      return sound.playEvent(eventName, opts);
    }
    if (fallbackMethod && typeof sound[fallbackMethod] === "function") {
      return opts !== undefined ? sound[fallbackMethod](opts) : sound[fallbackMethod]();
    }
    return false;
  }

  const LEAPFROG_PHYSICS = Object.freeze({
    maxSpeed: 365,
    jumpVz: 590,
    gravity: 1520,
    jumpBoostSpeed: 120,
    vaultClearZ: 34,
    sheepHitRx: 44,
    sheepHitRy: 22,
    tumbleDurationSec: 1.15,
    invulnDurationSec: 0.85,
    passCooldownSec: 0.75,
  });

  const WORLD_SCALE = 1.45;
  const WORLD_W = 2784;
  const WORLD_H = 1566;
  const WORLD_CENTER_X = WORLD_W / 2;

  const ARENA_BOUNDS = Object.freeze({
    minX: 160,
    maxX: 2620,
    minY: 640,
    maxY: 1470,
  });

  // Right-hand barn / bamboo courtyard / village gate / portal entrance zone (aligned across all skins in 2x world)
  const GOAL_ZONE = Object.freeze({
    cx: 2401,
    cy: 908,
    rx: 136,
    ry: 107,
    funnelX: 2211,
    bannerX: 2436,
    bannerY: 690,
  });

  // Open wide-ground arena across all 4 wide maps (no invisible legacy static-landmark boxes)
  const ARENA_OBSTACLES = Object.freeze([]);

  const SHEEP_TYPES = Object.freeze({
    normal: Object.freeze({
      id: "normal",
      label: "普通羊",
      points: 10,
      maxSpeed: 215,
      alertRadius: 245,
      fleeForce: 540,
      scaleMul: 1.0,
      badgeText: "",
      color: "#2a8c57",
    }),
    agile: Object.freeze({
      id: "agile",
      label: "敏捷羊",
      points: 25,
      maxSpeed: 295,
      alertRadius: 288,
      fleeForce: 720,
      scaleMul: 0.94,
      badgeText: "⚡",
      color: "#e0891b",
    }),
    nap: Object.freeze({
      id: "nap",
      label: "打盹羊",
      points: 15,
      maxSpeed: 195,
      alertRadius: 235,
      fleeForce: 490,
      scaleMul: 1.0,
      badgeText: "zZ",
      color: "#45769c",
    }),
  });

  const HERDING_SKIN_THEMES = Object.freeze({
    pasture: Object.freeze({
      skinId: "pasture",
      supported: true,
      title: "牧羊赶圈",
      shortTitle: "牧羊赶圈",
      subtitle: "在当前草原操控牧羊犬，把真实话题羊赶进右侧木羊圈！",
      playerLabel: "牧羊犬",
      goalLabel: "羊圈入口",
      goalCountPrefix: "已入圈",
      caughtStatLabel: "入圈羊数",
      actionLabel: "汪！驱赶",
      actionCallout: "汪！",
      scoreVerb: "入圈",
      scorePopupVerb: "赶进羊圈！",
      respawnCallout: "又跑出来玩啦~",
      wakeCallout: "唔咩！醒啦",
      waveBanner: (w) => `第 ${w} 波 · 羊群又欢快跑回草原啦！`,
      goalRingColor: "#3aa866",
      goalFillLight: "rgba(74, 184, 108, 0.22)",
      goalFillDark: "rgba(96, 214, 138, 0.24)",
      waveColor: "#f0a63a",
      calloutAccent: "#2a8c57",
      showCharacterTags: false,
      prefixCharacterName: false,
      catchCallouts: Object.freeze([
        "咩~ 进圈啦！",
        "乖乖归圈~",
        "咩咩！好稳！",
        "进羊圈休息咯~",
      ]),
      agileTag: "敏捷羊",
      napTag: "打盹羊",
      normalTag: "普通羊",
      verdict: (stats) => {
        const sc = Number(stats?.score || 0);
        if (sc >= 220) return { title: "金牌牧羊犬！", subtitle: "羊群服服帖帖，全草原最稳的赶羊高手！" };
        if (sc >= 110) return { title: "牧羊小能手！", subtitle: "走位与驱赶节奏拿捏到位，羊圈满载而归！" };
        if (sc >= 40) return { title: "初出茅庐牧犬", subtitle: "小羊们挺能跑，配合 Space 驱赶波会更顺手！" };
        return { title: "羊群自由放飞中…", subtitle: "按 Space 或鼠标左键发出「汪！」驱赶波，轻松把羊赶进右侧羊圈！" };
      },
    }),
    shanshui: Object.freeze({
      skinId: "shanshui",
      supported: true,
      title: "水墨归栏",
      shortTitle: "水墨归栏",
      subtitle: "在当前山水草原操控水墨牧犬，引真实话题羊归入右侧竹篱院落！",
      playerLabel: "水墨牧犬",
      goalLabel: "竹篱院门",
      goalCountPrefix: "已归栏",
      caughtStatLabel: "归栏羊数",
      actionLabel: "唤！归栏",
      actionCallout: "汪！归栏",
      scoreVerb: "归栏",
      scorePopupVerb: "归入竹栏！",
      respawnCallout: "复出山谷矣~",
      wakeCallout: "初醒咩~",
      waveBanner: (w) => `第 ${w} 卷 · 群羊复出山谷`,
      goalRingColor: "#b8432a",
      goalFillLight: "rgba(56, 128, 104, 0.20)",
      goalFillDark: "rgba(96, 182, 152, 0.22)",
      waveColor: "#c85b36",
      calloutAccent: "#2c6e54",
      showCharacterTags: false,
      prefixCharacterName: false,
      catchCallouts: Object.freeze([
        "咩~ 归院矣",
        "轻步入竹栏",
        "悠然归圈~",
        "墨韵归栏！",
      ]),
      agileTag: "灵动羊",
      napTag: "小憩羊",
      normalTag: "水墨羊",
      verdict: (stats) => {
        const sc = Number(stats?.score || 0);
        if (sc >= 220) return { title: "丹青牧云宗师", subtitle: "山水间进退自如，群羊如墨归栏入画！" };
        if (sc >= 110) return { title: "清风归栏雅士", subtitle: "竹篱小院羊群安恬，颇得山林牧趣。" };
        if (sc >= 40) return { title: "山野初试牧童", subtitle: "远山烟波浩渺，再试一局定能更加从容。" };
        return { title: "云游山水未归栏", subtitle: "以 Space 或左键轻唤驱赶，引群羊缓步入竹院。" };
      },
    }),
  });

  const FONT_SANS = '"PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", "Microsoft YaHei", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  const FONT_MONO = '"JetBrains Mono", "SF Mono", ui-monospace, Menlo, Consolas, monospace';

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

  function normalizeSkinId(skinId) {
    const s = String(skinId || "pasture").trim().toLowerCase();
    if (!s) return "pasture";
    if (global.ColliePastureSprites && typeof global.ColliePastureSprites.resolveSkinId === "function") {
      return global.ColliePastureSprites.resolveSkinId(s);
    }
    return s;
  }

  function getSkinConfigForGame(skinId, skinCfgOverride) {
    if (skinCfgOverride && typeof skinCfgOverride === "object") return skinCfgOverride;
    if (global.ColliePastureSprites && typeof global.ColliePastureSprites.getSkinConfig === "function") {
      return global.ColliePastureSprites.getSkinConfig(skinId);
    }
    return null;
  }

  function isSpriteSheet2x4(img) {
    if (!img) return false;
    const w = img.naturalWidth || img.width || 0;
    const h = img.naturalHeight || img.height || 0;
    return w >= 1024 && h >= 512 && Math.abs((w / h) - 2) < 0.15;
  }

  function getSkinSheepCast(skinId, skinCfgOverride) {
    const cfg = getSkinConfigForGame(skinId, skinCfgOverride);
    const chars = cfg && cfg.sheep && Array.isArray(cfg.sheep.characters) ? cfg.sheep.characters : [];
    return chars.map((c) => ({
      id: c.id,
      name: c.name || c.id,
      sheetKey: c.sheetKey || `sheep-${c.id}`,
      pref: c.role || c.pref || "normal",
    }));
  }

  function computeScoreGain(kind, combo) {
    const spec = SHEEP_TYPES[kind] || SHEEP_TYPES.normal;
    const c = Math.max(1, Math.floor(Number(combo || 1)));
    const comboBonus = c >= 2 ? Math.min(c - 1, 5) * 5 : 0;
    return {
      basePoints: spec.points,
      comboBonus,
      total: spec.points + comboBonus,
      combo: c,
    };
  }

  function isInsideGoalZone(x, y, zone) {
    const gz = zone || GOAL_ZONE;
    const nx = (Number(x) - gz.cx) / gz.rx;
    const ny = (Number(y) - gz.cy) / gz.ry;
    return (nx * nx + ny * ny) <= 1.0;
  }

  function resolveArenaPoint(wx, wy, radius, allowGoalPen) {
    const r = Number(radius || 22);
    let x = clamp(wx, ARENA_BOUNDS.minX + r, allowGoalPen ? (ARENA_BOUNDS.maxX + 42) : (ARENA_BOUNDS.maxX - r));
    let y = clamp(wy, ARENA_BOUNDS.minY + r, ARENA_BOUNDS.maxY - r);

    for (let i = 0; i < ARENA_OBSTACLES.length; i++) {
      const ob = ARENA_OBSTACLES[i];
      const left = ob.x - r;
      const right = ob.x + ob.w + r;
      const top = ob.y - r;
      const bottom = ob.y + ob.h + r;
      if (x > left && x < right && y > top && y < bottom) {
        const dl = Math.abs(x - left);
        const dr = Math.abs(right - x);
        const dt = Math.abs(y - top);
        const db = Math.abs(bottom - y);
        const m = Math.min(dl, dr, dt, db);
        if (m === db) y = bottom;
        else if (m === dr) x = right;
        else if (m === dt) y = top;
        else x = left;
      }
    }
    x = clamp(x, ARENA_BOUNDS.minX + r, allowGoalPen ? (ARENA_BOUNDS.maxX + 42) : (ARENA_BOUNDS.maxX - r));
    y = clamp(y, ARENA_BOUNDS.minY + r, ARENA_BOUNDS.maxY - r);
    return { x, y };
  }

  /* ---------------- High Score Persistence ---------------- */
  function loadHighScoreStore(storage) {
    const st = storage !== undefined ? storage : (typeof localStorage !== "undefined" ? localStorage : null);
    if (!st || typeof st.getItem !== "function") return {};
    try {
      const raw = st.getItem(HIGH_SCORE_STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return (parsed && typeof parsed === "object" && !Array.isArray(parsed)) ? parsed : {};
    } catch (_) {
      return {};
    }
  }

  function getHighScoreRecord(gameId, storage) {
    const gid = String(gameId || DEFAULT_GAME_ID);
    const all = loadHighScoreStore(storage);
    const rec = all[gid];
    if (!rec || typeof rec !== "object") {
      return { bestScore: 0, bestCaught: 0, bestCombo: 0, plays: 0, bySkin: {} };
    }
    return {
      bestScore: Math.max(0, Math.floor(Number(rec.bestScore || 0))),
      bestCaught: Math.max(0, Math.floor(Number(rec.bestCaught || 0))),
      bestCombo: Math.max(0, Math.floor(Number(rec.bestCombo || 0))),
      plays: Math.max(0, Math.floor(Number(rec.plays || 0))),
      bySkin: (rec.bySkin && typeof rec.bySkin === "object") ? { ...rec.bySkin } : {},
    };
  }

  function recordHighScore(gameId, stats, skinId, storage) {
    const gid = String(gameId || DEFAULT_GAME_ID);
    const skin = normalizeSkinId(skinId);
    const st = storage !== undefined ? storage : (typeof localStorage !== "undefined" ? localStorage : null);
    const all = loadHighScoreStore(st);
    const prev = getHighScoreRecord(gid, st);
    const score = Math.max(0, Math.floor(Number(stats?.score || 0)));
    const caught = Math.max(0, Math.floor(Number(stats?.caught || 0)));
    const maxCombo = Math.max(0, Math.floor(Number(stats?.maxCombo || 0)));
    const isNewBest = score > prev.bestScore && score > 0;
    const prevSkinBest = Math.max(0, Math.floor(Number(prev.bySkin[skin] || 0)));
    const nextRec = {
      bestScore: Math.max(prev.bestScore, score),
      bestCaught: Math.max(prev.bestCaught, caught),
      bestCombo: Math.max(prev.bestCombo, maxCombo),
      plays: prev.plays + 1,
      bySkin: {
        ...prev.bySkin,
        [skin]: Math.max(prevSkinBest, score),
      },
    };
    all[gid] = nextRec;
    try {
      if (st && typeof st.setItem === "function") {
        st.setItem(HIGH_SCORE_STORAGE_KEY, JSON.stringify(all));
      }
    } catch (_) { /* ignore storage quota errors */ }
    return { record: nextRec, isNewBest, prevBest: prev.bestScore };
  }

  /* ---------------- Daily Playtime Statistics & Gentle Wellness Reminders ---------------- */
  function formatLocalDateKey(dateObj) {
    const d = dateObj instanceof Date ? dateObj : new Date(dateObj || Date.now());
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function formatDurationMMSS(totalSec) {
    const s = Math.max(0, Math.floor(Number(totalSec || 0)));
    const mins = Math.floor(s / 60);
    const secs = s % 60;
    return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }

  function createEmptyDailyStats(dateKey) {
    return {
      date: dateKey,
      totalSeconds: 0,
      byGame: { herding: 0, leapfrog: 0, counting: 0 },
      totalJumps: 0,
      totalCaught: 0,
      totalCountingRounds: 0,
      bestLeapfrogScore: 0,
      bestHerdingScore: 0,
      bestCountingScore: 0,
      remindedDaily15: false,
      remindedDaily30: false,
    };
  }

  function loadDailyStats(storage, nowDate) {
    const today = formatLocalDateKey(nowDate);
    const st = storage !== undefined ? storage : (typeof localStorage !== "undefined" ? localStorage : null);
    const base = createEmptyDailyStats(today);
    if (!st || typeof st.getItem !== "function") return base;
    try {
      const raw = st.getItem(DAILY_STATS_STORAGE_KEY);
      if (!raw) return base;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || parsed.date !== today) return base;
      const byGame = (parsed.byGame && typeof parsed.byGame === "object") ? parsed.byGame : {};
      return {
        date: today,
        totalSeconds: Math.max(0, Number(parsed.totalSeconds || 0)),
        byGame: {
          herding: Math.max(0, Number(byGame.herding || 0)),
          leapfrog: Math.max(0, Number(byGame.leapfrog || 0)),
          counting: Math.max(0, Number(byGame.counting || 0)),
          ...byGame,
        },
        totalJumps: Math.max(0, Math.floor(Number(parsed.totalJumps || 0))),
        totalCaught: Math.max(0, Math.floor(Number(parsed.totalCaught || 0))),
        totalCountingRounds: Math.max(0, Math.floor(Number(parsed.totalCountingRounds || 0))),
        bestLeapfrogScore: Math.max(0, Math.floor(Number(parsed.bestLeapfrogScore || 0))),
        bestHerdingScore: Math.max(0, Math.floor(Number(parsed.bestHerdingScore || 0))),
        bestCountingScore: Math.max(0, Math.floor(Number(parsed.bestCountingScore || 0))),
        remindedDaily15: Boolean(parsed.remindedDaily15),
        remindedDaily30: Boolean(parsed.remindedDaily30),
      };
    } catch (_) {
      return base;
    }
  }

  function saveDailyStats(stats, storage) {
    const st = storage !== undefined ? storage : (typeof localStorage !== "undefined" ? localStorage : null);
    try {
      if (st && typeof st.setItem === "function") {
        st.setItem(DAILY_STATS_STORAGE_KEY, JSON.stringify(stats));
      }
    } catch (_) { /* ignore storage quota errors */ }
    return stats;
  }

  function addDailyPlaytime(gameId, deltaSec, storage, nowDate) {
    const dSec = Math.max(0, Number(deltaSec || 0));
    const stats = loadDailyStats(storage, nowDate);
    if (dSec > 0) {
      const gid = String(gameId || DEFAULT_GAME_ID);
      stats.totalSeconds = Number((stats.totalSeconds + dSec).toFixed(2));
      stats.byGame[gid] = Number(((Number(stats.byGame[gid] || 0)) + dSec).toFixed(2));
      saveDailyStats(stats, storage);
    }
    return stats;
  }

  function recordDailyProgress(patch, storage, nowDate) {
    const p = patch || {};
    const stats = loadDailyStats(storage, nowDate);
    if (Number(p.addJumps || 0) > 0) stats.totalJumps += Math.floor(Number(p.addJumps));
    if (Number(p.addCaught || 0) > 0) stats.totalCaught += Math.floor(Number(p.addCaught));
    if (Number(p.addCountingRounds || 0) > 0) stats.totalCountingRounds += Math.floor(Number(p.addCountingRounds));
    if (Number(p.leapfrogScore || 0) > stats.bestLeapfrogScore) {
      stats.bestLeapfrogScore = Math.floor(Number(p.leapfrogScore));
    }
    if (Number(p.herdingScore || 0) > stats.bestHerdingScore) {
      stats.bestHerdingScore = Math.floor(Number(p.herdingScore));
    }
    if (Number(p.countingScore || 0) > stats.bestCountingScore) {
      stats.bestCountingScore = Math.floor(Number(p.countingScore));
    }
    if (p.remindedDaily15) stats.remindedDaily15 = true;
    if (p.remindedDaily30) stats.remindedDaily30 = true;
    saveDailyStats(stats, storage);
    return stats;
  }

  function evaluateWellnessReminder({ dailyStats, sessionSeconds, lastSessionMilestone, attentionCount } = {}) {
    const ds = dailyStats || createEmptyDailyStats(formatLocalDateKey());
    const totalSec = Math.max(0, Number(ds.totalSeconds || 0));
    const sessSec = Math.max(0, Number(sessionSeconds || 0));
    const prevMilestone = Math.max(0, Math.floor(Number(lastSessionMilestone || 0)));
    const attn = Math.max(0, Math.floor(Number(attentionCount || 0)));
    const attnNote = attn > 0 ? `草原上还有 ${attn} 项待拍板话题等你过目哦。` : "";

    if (totalSec >= WELLNESS_THRESHOLDS.dailySecondSec && !ds.remindedDaily30) {
      return {
        shouldRemind: true,
        kind: "daily30",
        markField: "remindedDaily30",
        nextSessionMilestone: prevMilestone,
        title: "劳逸结合 · 休息一下吧",
        message: `今日已累计游玩 ${formatDurationMMSS(totalSec)}，远眺几秒、活动一下肩颈会更舒服 ☕${attnNote ? " " + attnNote : ""}`,
      };
    }
    if (totalSec >= WELLNESS_THRESHOLDS.dailyFirstSec && !ds.remindedDaily15) {
      return {
        shouldRemind: true,
        kind: "daily15",
        markField: "remindedDaily15",
        nextSessionMilestone: prevMilestone,
        title: "劳逸结合小提醒",
        message: `今日已开心玩耍 ${formatDurationMMSS(totalSec)} 啦，喝口水、让眼睛放松一会儿吧 ☕${attnNote ? " " + attnNote : ""}`,
      };
    }
    const currentMilestone = Math.floor(sessSec / WELLNESS_THRESHOLDS.sessionStepSec);
    if (currentMilestone >= 1 && currentMilestone > prevMilestone) {
      return {
        shouldRemind: true,
        kind: "session10",
        markField: null,
        nextSessionMilestone: currentMilestone,
        title: "连续玩了一会儿啦",
        message: `本次已连续游玩 ${formatDurationMMSS(sessSec)}（今日累计 ${formatDurationMMSS(totalSec)}），适度歇一歇更精神哦 🌿${attnNote ? " " + attnNote : ""}`,
      };
    }
    return {
      shouldRemind: false,
      kind: null,
      markField: null,
      nextSessionMilestone: prevMilestone,
      title: "",
      message: "",
    };
  }

  function createPlaytimeTracker(opts) {
    const cfg = opts || {};
    const storage = cfg.storage;
    const nowFn = typeof cfg.now === "function" ? cfg.now : () => new Date();
    const onTick = typeof cfg.onTick === "function" ? cfg.onTick : null;
    const onReminder = typeof cfg.onReminder === "function" ? cfg.onReminder : null;
    const flushIntervalSec = Number(cfg.flushIntervalSec || 5);

    let activeGameId = null;
    let sessionSeconds = 0;
    let pendingFlushSec = 0;
    let lastSessionMilestone = 0;
    let lastFormatted = "";
    let cachedStats = loadDailyStats(storage, nowFn());

    function syncFromStorage() {
      const fresh = loadDailyStats(storage, nowFn());
      if (fresh.date !== cachedStats.date) {
        cachedStats = fresh;
        return;
      }
      cachedStats = {
        ...cachedStats,
        totalSeconds: Math.max(cachedStats.totalSeconds, fresh.totalSeconds),
        byGame: {
          ...fresh.byGame,
          ...cachedStats.byGame,
          herding: Math.max(Number(cachedStats.byGame?.herding || 0), Number(fresh.byGame?.herding || 0)),
          leapfrog: Math.max(Number(cachedStats.byGame?.leapfrog || 0), Number(fresh.byGame?.leapfrog || 0)),
          counting: Math.max(Number(cachedStats.byGame?.counting || 0), Number(fresh.byGame?.counting || 0)),
        },
        totalJumps: Math.max(cachedStats.totalJumps, fresh.totalJumps),
        totalCaught: Math.max(cachedStats.totalCaught, fresh.totalCaught),
        totalCountingRounds: Math.max(cachedStats.totalCountingRounds || 0, fresh.totalCountingRounds || 0),
        bestLeapfrogScore: Math.max(cachedStats.bestLeapfrogScore, fresh.bestLeapfrogScore),
        bestHerdingScore: Math.max(cachedStats.bestHerdingScore, fresh.bestHerdingScore),
        bestCountingScore: Math.max(cachedStats.bestCountingScore || 0, fresh.bestCountingScore || 0),
        remindedDaily15: Boolean(cachedStats.remindedDaily15 || fresh.remindedDaily15),
        remindedDaily30: Boolean(cachedStats.remindedDaily30 || fresh.remindedDaily30),
      };
    }

    function refreshDayIfNeeded() {
      syncFromStorage();
    }

    function flush() {
      refreshDayIfNeeded();
      if (pendingFlushSec > 0 && activeGameId) {
        cachedStats = addDailyPlaytime(activeGameId, pendingFlushSec, storage, nowFn());
        pendingFlushSec = 0;
      } else {
        cachedStats = loadDailyStats(storage, nowFn());
      }
      return getSnapshot();
    }

    function startSession(gameId) {
      if (activeGameId && activeGameId !== gameId) {
        flush();
      }
      activeGameId = String(gameId || DEFAULT_GAME_ID);
      refreshDayIfNeeded();
      if (onTick) onTick(getSnapshot());
    }

    function endSession() {
      flush();
      activeGameId = null;
      sessionSeconds = 0;
      lastSessionMilestone = 0;
      lastFormatted = "";
      return getSnapshot();
    }

    function tick(dt, attentionCount) {
      if (!activeGameId) return;
      const stepDt = clamp(Number(dt || 0), 0, 1.0);
      if (stepDt <= 0) return;
      refreshDayIfNeeded();
      sessionSeconds += stepDt;
      pendingFlushSec += stepDt;

      if (pendingFlushSec >= flushIntervalSec) {
        cachedStats = addDailyPlaytime(activeGameId, pendingFlushSec, storage, nowFn());
        pendingFlushSec = 0;
      }

      const liveTotal = cachedStats.totalSeconds + pendingFlushSec;
      const formatted = formatDurationMMSS(liveTotal);
      if (formatted !== lastFormatted) {
        lastFormatted = formatted;
        if (onTick) onTick(getSnapshot());
      }

      const evalRes = evaluateWellnessReminder({
        dailyStats: { ...cachedStats, totalSeconds: liveTotal },
        sessionSeconds,
        lastSessionMilestone,
        attentionCount,
      });
      if (evalRes.shouldRemind) {
        lastSessionMilestone = evalRes.nextSessionMilestone;
        if (evalRes.markField) {
          cachedStats = recordDailyProgress({ [evalRes.markField]: true }, storage, nowFn());
        }
        if (onReminder) onReminder(evalRes);
      }
    }

    function getSnapshot() {
      refreshDayIfNeeded();
      const totalSeconds = cachedStats.totalSeconds + pendingFlushSec;
      return {
        ...cachedStats,
        totalSeconds,
        formattedTotal: formatDurationMMSS(totalSeconds),
        sessionSeconds,
        formattedSession: formatDurationMMSS(sessionSeconds),
        activeGameId,
      };
    }

    return {
      startSession,
      endSession,
      tick,
      flush,
      getSnapshot,
      recordProgress: (patch) => {
        cachedStats = recordDailyProgress(patch, storage, nowFn());
        if (onTick) onTick(getSnapshot());
        return getSnapshot();
      },
    };
  }

  /* ---------------- Extensible Game Registry ---------------- */
  const gameRegistry = new Map();

  function registerGame(def) {
    if (!def || typeof def.id !== "string" || !def.id.trim()) {
      throw new Error("Game definition requires a non-empty string id");
    }
    if (typeof def.createSession !== "function") {
      throw new Error(`Game "${def.id}" requires a createSession(opts) factory`);
    }
    const id = def.id.trim().toLowerCase();
    const entry = Object.freeze({
      id,
      mode: def.mode === "overlay" ? "overlay" : "sandbox",
      badge: String(def.badge || (def.mode === "overlay" ? "当前草原直玩" : "独立沙盒 · 60s")),
      defaultTitle: String(def.defaultTitle || id),
      description: String(def.description || ""),
      skinThemes: def.skinThemes || HERDING_SKIN_THEMES,
      createSession: def.createSession,
    });
    gameRegistry.set(id, entry);
    return entry;
  }

  function listGames() {
    return Array.from(gameRegistry.values());
  }

  function resolveGameId(id) {
    const norm = String(id || DEFAULT_GAME_ID).trim().toLowerCase();
    return gameRegistry.has(norm) ? norm : DEFAULT_GAME_ID;
  }

  function getGame(id) {
    return gameRegistry.get(resolveGameId(id)) || null;
  }

  function isGameSupportedForSkin(gameId, skinId, skinCfgOverride) {
    const normGid = String(gameId || DEFAULT_GAME_ID).trim().toLowerCase();
    if (!gameRegistry.has(normGid)) return false;
    const skinCfg = getSkinConfigForGame(skinId, skinCfgOverride);
    if (skinCfg && skinCfg.source === "external") {
      const gDecl = skinCfg.games && skinCfg.games[normGid];
      return Boolean(gDecl && gDecl.supported === true);
    }
    if (skinCfg && skinCfg.games && Object.prototype.hasOwnProperty.call(skinCfg.games, normGid)) {
      return Boolean(skinCfg.games[normGid] && skinCfg.games[normGid].supported === true);
    }
    const sid = normalizeSkinId(skinId);
    const game = gameRegistry.get(normGid);
    return Boolean(game && game.skinThemes && Object.prototype.hasOwnProperty.call(game.skinThemes, sid));
  }

  function getSupportedGamesForSkin(skinId, skinCfgOverride) {
    return listGames().filter((g) => isGameSupportedForSkin(g.id, skinId, skinCfgOverride));
  }

  function hasAnySupportedGame(skinId, skinCfgOverride) {
    return getSupportedGamesForSkin(skinId, skinCfgOverride).length > 0;
  }

  function buildVerdictEvaluator(verdictsList, fallbackFn) {
    if (!Array.isArray(verdictsList) || !verdictsList.length) return fallbackFn;
    return (stats) => {
      const sc = Number(stats?.score || 0);
      const caught = Number(stats?.caught || 0);
      for (let i = 0; i < verdictsList.length; i++) {
        const v = verdictsList[i];
        const minScore = Number(v.minScore || 0);
        const hasMinCaught = Number.isFinite(v.minCaught) && v.minCaught > 0;
        if (sc >= minScore || (hasMinCaught && caught >= v.minCaught)) {
          return { title: String(v.title || "时间到！"), subtitle: String(v.subtitle || "") };
        }
      }
      const last = verdictsList[verdictsList.length - 1];
      return { title: String(last.title || "时间到！"), subtitle: String(last.subtitle || "") };
    };
  }

  function getGameTheme(gameId, skinId, skinCfgOverride) {
    const gid = resolveGameId(gameId);
    const game = getGame(gid);
    const themes = (game && game.skinThemes) || HERDING_SKIN_THEMES;
    const base = themes.pasture || HERDING_SKIN_THEMES.pasture;
    const sid = normalizeSkinId(skinId);
    const skinCfg = getSkinConfigForGame(sid, skinCfgOverride);

    if (skinCfg && skinCfg.source === "external") {
      const ext = skinCfg.games && skinCfg.games[gid];
      if (!ext || ext.supported !== true) {
        return {
          ...base,
          skinId: sid,
          supported: false,
          reason: (ext && ext.reason) || "",
        };
      }
      const waveBanner = typeof ext.waveBannerTemplate === "string" && ext.waveBannerTemplate
        ? (w) => ext.waveBannerTemplate.replace(/\{wave\}/g, String(w))
        : base.waveBanner;
      const verdict = buildVerdictEvaluator(ext.verdicts, base.verdict);
      const activeVariant = (global.ColliePastureSprites && typeof global.ColliePastureSprites.getActivePetVariant === "function")
        ? global.ColliePastureSprites.getActivePetVariant(sid)
        : null;
      const variantOverrides = activeVariant ? {
        ...(activeVariant.playerLabel || activeVariant.name ? { playerLabel: activeVariant.playerLabel || activeVariant.name } : {}),
        ...(activeVariant.actionCallout ? { actionCallout: activeVariant.actionCallout } : {}),
        ...(Array.isArray(activeVariant.jumpCallouts) && activeVariant.jumpCallouts.length ? { jumpCallouts: activeVariant.jumpCallouts } : {}),
        ...(Array.isArray(activeVariant.tumbleCallouts) && activeVariant.tumbleCallouts.length ? { tumbleCallouts: activeVariant.tumbleCallouts } : {}),
      } : {};
      return {
        ...base,
        ...ext,
        ...variantOverrides,
        skinId: sid,
        supported: true,
        waveBanner,
        verdict,
        playerBaseHeight: Number((activeVariant && activeVariant.baseHeight) || ext.playerBaseHeight) || Number(skinCfg.pet?.baseHeight) || base.playerBaseHeight || 132,
        playerHeadTopRatio: Number((activeVariant && activeVariant.anchorY) || ext.playerHeadTopRatio) || Number(skinCfg.pet?.anchorY) || base.playerHeadTopRatio || 0.82,
      };
    }

    const builtinTheme = themes[sid] || base;
    const activeVariant = (global.ColliePastureSprites && typeof global.ColliePastureSprites.getActivePetVariant === "function")
      ? global.ColliePastureSprites.getActivePetVariant(sid)
      : null;
    if (!activeVariant) return builtinTheme;
    return {
      ...builtinTheme,
      ...(activeVariant.playerLabel || activeVariant.name ? { playerLabel: activeVariant.playerLabel || activeVariant.name } : {}),
      ...(activeVariant.actionCallout ? { actionCallout: activeVariant.actionCallout } : {}),
      ...(Array.isArray(activeVariant.jumpCallouts) && activeVariant.jumpCallouts.length ? { jumpCallouts: activeVariant.jumpCallouts } : {}),
      ...(Array.isArray(activeVariant.tumbleCallouts) && activeVariant.tumbleCallouts.length ? { tumbleCallouts: activeVariant.tumbleCallouts } : {}),
      ...(Number.isFinite(activeVariant.baseHeight) ? { playerBaseHeight: Number(activeVariant.baseHeight) } : {}),
      ...(Number.isFinite(activeVariant.anchorY) ? { playerHeadTopRatio: Number(activeVariant.anchorY) } : {}),
    };
  }

  function shortTopicLabel(title, maxLen) {
    const raw = String(title || "").trim();
    if (!raw) return "";
    const limit = maxLen || 10;
    return raw.length > limit ? raw.slice(0, limit - 1) + "…" : raw;
  }

  /* ---------------- Herding Catching Session (Live Pasture Overlay) ---------------- */
  function createHerdingSession(opts) {
    const cfg = opts || {};
    const rng = typeof cfg.rng === "function" ? cfg.rng : Math.random;
    const storage = cfg.storage;
    const sound = cfg.sound || null;
    const roundDuration = Math.max(5, Number(cfg.roundDuration || ROUND_DURATION_SEC));
    const onHudChange = typeof cfg.onHudChange === "function" ? cfg.onHudChange : null;
    const onFinish = typeof cfg.onFinish === "function" ? cfg.onFinish : null;

    let skinId = normalizeSkinId(cfg.skinId || "pasture");
    let phase = "playing"; // "playing" | "finished" | "destroyed"
    let timeLeft = roundDuration;
    let elapsed = 0;
    let score = 0;
    let caught = 0;
    let combo = 0;
    let maxCombo = 0;
    let comboTimer = 0;
    let wave = 1;
    let nextSheepId = 1;
    let castCursor = 0;
    let isNewBest = false;
    let bestScore = getHighScoreRecord(DEFAULT_GAME_ID, storage).bestScore;
    let goalFlash = 0;
    let lastHudSig = "";
    let liveSyncedOnce = false;
    const caughtByType = { normal: 0, agile: 0, nap: 0 };

    const startX = Number.isFinite(cfg.startX) ? cfg.startX : 1130;
    const startY = Number.isFinite(cfg.startY) ? cfg.startY : 1140;
    const startSafe = resolveArenaPoint(startX, startY, 26, false);

    const player = {
      x: startSafe.x,
      y: startSafe.y,
      vx: 0,
      vy: 0,
      dir: "SE",
      facingX: 1,
      facingY: 0,
      gaitPhase: 0,
      moving: false,
      actionCooldown: 0,
      dashTimer: 0,
      dashVx: 0,
      dashVy: 0,
      callout: "",
      calloutTimer: 0,
    };

    const keys = { up: false, down: false, left: false, right: false };
    const pointer = { active: false, x: player.x, y: player.y };
    const sheep = [];
    const pennedSheep = [];
    const realSheepMap = new Map(); // topicKey -> sheep object (in sheep or pennedSheep)
    const actionWaves = [];
    const floatingTexts = [];
    const sparkles = [];
    let waveBannerText = "";
    let waveBannerTimer = 0;

    function resolveDir(vx, vy, prev) {
      if (global.ColliePastureCreatures && typeof global.ColliePastureCreatures.resolveDirection === "function") {
        return global.ColliePastureCreatures.resolveDirection(vx, vy, prev);
      }
      const spd = Math.hypot(vx, vy);
      if (spd < 2.5) return prev || "SE";
      const isRight = Math.abs(vx) > 3.5 ? vx >= 0 : (!prev || prev === "SE" || prev === "NE");
      const isFront = vy < -4.0 ? false : (vy > 2.2 ? true : (!prev || prev === "SE" || prev === "SW"));
      return isFront ? (isRight ? "SE" : "SW") : (isRight ? "NE" : "NW");
    }

    function depthScale(y) {
      if (global.ColliePastureLayout && typeof global.ColliePastureLayout.depthScale === "function") {
        return global.ColliePastureLayout.depthScale(y);
      }
      return clamp((Number(y) - 203) / (1211 - 203), 0.50, 1.15);
    }

    function resolveRealSheepCharacter(topicKey) {
      if (global.ColliePastureSprites && typeof global.ColliePastureSprites.resolveSkinSheepCharacter === "function") {
        const ch = global.ColliePastureSprites.resolveSkinSheepCharacter(skinId, topicKey);
        if (ch) return { id: ch.id, name: ch.name || ch.id, sheetKey: ch.sheetKey || `sheep-${ch.id}` };
      }
      return { id: null, name: "", sheetKey: null };
    }

    function pickCharacterForKind(kind, usedIds) {
      const cast = getSkinSheepCast(skinId);
      if (!cast.length) return { id: null, name: "", sheetKey: null };
      // Showcase distinct members from the active skin's character cast without duplicates per wave
      const avail = (arr) => (usedIds ? arr.filter((c) => !usedIds.has(c.id)) : arr);
      const prefAvail = avail(cast.filter((c) => c.pref === kind));
      const allAvail = avail(cast);
      const pool = prefAvail.length ? prefAvail : (allAvail.length ? allAvail : cast);
      const chosen = pool[castCursor % pool.length];
      castCursor = (castCursor + 1) % cast.length;
      if (usedIds && chosen) usedIds.add(chosen.id);
      return chosen;
    }

    function mapTopicStateToKind(state) {
      if (state === "scheduled") return "nap";
      if (state === "working" || state === "attention") return "agile";
      return "normal";
    }

    function spawnOneSheep(kind, slotHint, usedIds) {
      const spec = SHEEP_TYPES[kind] || SHEEP_TYPES.normal;
      // Pick spawn position well clear of the right-hand goal zone and player
      let sx = 980;
      let sy = 1120;
      for (let attempt = 0; attempt < 18; attempt++) {
        const candX = slotHint && attempt === 0
          ? slotHint.x
          : (760 + rng() * 1240);
        const candY = slotHint && attempt === 0
          ? slotHint.y
          : (945 + rng() * 420);
        const safe = resolveArenaPoint(candX, candY, 34, false);
        const distGoal = Math.hypot(safe.x - GOAL_ZONE.cx, safe.y - GOAL_ZONE.cy);
        const distPlayer = Math.hypot(safe.x - player.x, safe.y - player.y);
        let overlap = false;
        for (let i = 0; i < sheep.length; i++) {
          if (Math.hypot(safe.x - sheep[i].x, safe.y - sheep[i].y) < 120) {
            overlap = true;
            break;
          }
        }
        if (distGoal > 340 && (distPlayer > 170 || attempt > 8) && !overlap) {
          sx = safe.x;
          sy = safe.y;
          break;
        }
        sx = safe.x;
        sy = safe.y;
      }

      const ch = pickCharacterForKind(spec.id, usedIds);
      const isNap = spec.id === "nap";
      const sObj = {
        id: `gs-${nextSheepId++}`,
        topicKey: null,
        topicTitle: "贪玩小羊",
        isReal: false,
        isTemp: true,
        penned: false,
        respawnTimer: 0,
        kind: spec.id,
        points: spec.points,
        characterId: ch.id,
        characterName: ch.name,
        sheetKey: ch.sheetKey,
        x: sx,
        y: sy,
        vx: 0,
        vy: 0,
        dir: sx > WORLD_CENTER_X ? "SW" : "SE",
        gaitPhase: rng() * 4,
        phase: rng() * Math.PI * 2,
        asleep: isNap,
        awokeAt: -1,
        hopTimer: 0,
        wanderAng: rng() * Math.PI * 2,
        wanderTimer: 1.2 + rng() * 2.2,
        jukeSign: rng() < 0.5 ? 1 : -1,
        callout: "",
        calloutTimer: 0,
        fleeing: false,
      };
      sheep.push(sObj);
      return sObj;
    }

    function createRealTopicSheep(ls) {
      const kind = mapTopicStateToKind(ls.state);
      const spec = SHEEP_TYPES[kind] || SHEEP_TYPES.normal;
      const safe = resolveArenaPoint(Number(ls.x || 1380), Number(ls.y || 1150), 28, false);
      // Avoid instant zero-frame auto-capture if a real sheep happens to sit right inside the pen zone
      if (isInsideGoalZone(safe.x, safe.y, GOAL_ZONE)) {
        safe.x = Math.min(safe.x, GOAL_ZONE.funnelX - 65);
      }
      const ch = resolveRealSheepCharacter(ls.key);
      return {
        id: `real:${ls.key}`,
        topicKey: String(ls.key),
        topicTitle: String(ls.title || ls.key),
        isReal: true,
        isTemp: false,
        penned: false,
        respawnTimer: 0,
        homeX: Number(ls.x || safe.x),
        homeY: Number(ls.y || safe.y),
        homeDir: ls.dir || "SE",
        kind: spec.id,
        points: spec.points,
        characterId: ch.id,
        characterName: ch.name,
        sheetKey: ch.sheetKey,
        x: safe.x,
        y: safe.y,
        vx: 0,
        vy: 0,
        dir: ls.dir || (safe.x > WORLD_CENTER_X ? "SW" : "SE"),
        gaitPhase: rng() * 4,
        phase: Number.isFinite(ls.phase) ? ls.phase : rng() * Math.PI * 2,
        asleep: kind === "nap",
        awokeAt: -1,
        hopTimer: 0,
        wanderAng: rng() * Math.PI * 2,
        wanderTimer: 1.4 + rng() * 2.2,
        jukeSign: rng() < 0.5 ? 1 : -1,
        callout: "",
        calloutTimer: 0,
        fleeing: false,
      };
    }

    function syncLiveSheep(liveList) {
      if (!Array.isArray(liveList)) return;
      const isFirstLiveSync = !liveSyncedOnce;
      liveSyncedOnce = true;

      if (global.ColliePastureSprites && typeof global.ColliePastureSprites.syncSkinSheepCharacters === "function") {
        const syncKeys = [];
        for (let i = 0; i < liveList.length; i++) {
          if (liveList[i] && liveList[i].key) syncKeys.push(String(liveList[i].key));
        }
        if (syncKeys.length) global.ColliePastureSprites.syncSkinSheepCharacters(skinId, syncKeys);
      }

      const presentKeys = new Set();
      for (let i = 0; i < liveList.length; i++) {
        const ls = liveList[i];
        if (!ls || !ls.key) continue;
        const k = String(ls.key);
        presentKeys.add(k);
        const existing = realSheepMap.get(k);
        if (existing) {
          existing.topicTitle = String(ls.title || k);
        } else {
          const rs = createRealTopicSheep(ls);
          realSheepMap.set(k, rs);
          sheep.push(rs);
        }
      }

      // Remove real sheep that left the meadow (e.g. background SSE update)
      for (const [k, sObj] of realSheepMap.entries()) {
        if (!presentKeys.has(k)) {
          realSheepMap.delete(k);
          const ai = sheep.indexOf(sObj);
          if (ai >= 0) sheep.splice(ai, 1);
          const pi = pennedSheep.indexOf(sObj);
          if (pi >= 0) pennedSheep.splice(pi, 1);
        }
      }

      // On first sync with real topic sheep, trim any pre-init fallback temp sheep beyond the low-sheep floor
      if (isFirstLiveSync && realSheepMap.size > 0) {
        const desiredTemp = Math.max(0, HERDING_MIN_SHEEP - realSheepMap.size);
        let keptTemp = 0;
        for (let i = sheep.length - 1; i >= 0; i--) {
          if (sheep[i].isTemp) {
            if (keptTemp < desiredTemp) keptTemp++;
            else sheep.splice(i, 1);
          }
        }
      }

      // Low-sheep fallback: guarantee at least HERDING_MIN_SHEEP (4) sheep on the meadow (6 when 0 real sheep)
      const totalHerd = sheep.length + pennedSheep.length;
      const minTarget = realSheepMap.size === 0 ? 6 : HERDING_MIN_SHEEP;
      if (totalHerd < minTarget) {
        const need = minTarget - totalHerd;
        const usedIds = new Set(sheep.concat(pennedSheep).map((s) => s.characterId).filter(Boolean));
        const kindsCycle = ["normal", "agile", "nap", "normal", "normal", "agile"];
        for (let i = 0; i < need; i++) {
          spawnOneSheep(kindsCycle[i % kindsCycle.length], null, usedIds);
        }
      }
    }

    function releaseSinglePennedSheep(idx, staggerIdx) {
      const s = pennedSheep[idx];
      if (!s) return null;
      pennedSheep.splice(idx, 1);
      const theme = getGameTheme(DEFAULT_GAME_ID, skinId);
      const spreadY = (Number(staggerIdx || 0) % 5 - 2) * 38 + (rng() - 0.5) * 36;
      const outX = GOAL_ZONE.funnelX - 42 - rng() * 58;
      const outY = clamp(GOAL_ZONE.cy + spreadY, ARENA_BOUNDS.minY + 46, ARENA_BOUNDS.maxY - 46);
      const safe = resolveArenaPoint(outX, outY, 26, false);

      s.penned = false;
      s.respawnTimer = 0;
      s.x = safe.x;
      s.y = safe.y;
      s.vx = -(210 + rng() * 115);
      s.vy = clamp(spreadY * 1.4 + (rng() - 0.5) * 110, -170, 170);
      s.dir = "SW";
      s.asleep = false;
      s.hopTimer = 0.44;
      s.fleeing = true;
      s.callout = theme.respawnCallout || "又跑出来玩啦~";
      s.calloutTimer = 1.45;
      sheep.push(s);
      addSparkleBurst(safe.x + 12, safe.y - 22, (SHEEP_TYPES[s.kind] || SHEEP_TYPES.normal).color, 5);
      return s;
    }

    function releaseAllPennedSheep(waveNum, silentBanner) {
      let count = 0;
      while (pennedSheep.length > 0) {
        releaseSinglePennedSheep(0, count);
        count++;
      }
      // If active herd is still below minimum target, top up with temporary playful sheep
      const minTarget = realSheepMap.size === 0 ? 6 : HERDING_MIN_SHEEP;
      if (sheep.length < minTarget) {
        const usedIds = new Set(sheep.map((s) => s.characterId).filter(Boolean));
        const kindsCycle = ["agile", "normal", "nap", "normal", "agile", "normal"];
        while (sheep.length < minTarget) {
          spawnOneSheep(kindsCycle[sheep.length % kindsCycle.length], null, usedIds);
        }
      }
      if (!silentBanner) {
        const theme = getGameTheme(DEFAULT_GAME_ID, skinId);
        waveBannerText = typeof theme.waveBanner === "function" ? theme.waveBanner(waveNum) : `第 ${waveNum} 波来啦！`;
        waveBannerTimer = 2.1;
      }
      return count;
    }

    function spawnWave(waveNum, silentBanner) {
      const targetAdd = waveNum === 1 ? 6 : (waveNum === 2 ? 6 : 7);
      const kinds = [];
      const agileCount = waveNum === 1 ? 1 : Math.min(3, Math.floor(waveNum * 0.8) + 1);
      const napCount = waveNum === 1 ? 1 : Math.min(2, Math.floor((waveNum + 1) / 2));
      for (let i = 0; i < agileCount; i++) kinds.push("agile");
      for (let i = 0; i < napCount; i++) kinds.push("nap");
      while (kinds.length < targetAdd) kinds.push("normal");

      // Deterministic pleasant initial spread for Wave 1 so first frame looks balanced & inviting
      const wave1Slots = [
        { x: 1360, y: 1055 },
        { x: 1620, y: 1185 },
        { x: 1260, y: 1280 },
        { x: 1860, y: 1120 },
        { x: 1520, y: 970 },
        { x: 920,  y: 1295 },
      ];
      const usedIds = new Set(sheep.map((s) => s.characterId));
      for (let i = 0; i < kinds.length; i++) {
        spawnOneSheep(kinds[i], waveNum === 1 ? wave1Slots[i] : null, usedIds);
      }
      if (!silentBanner) {
        const theme = getGameTheme(DEFAULT_GAME_ID, skinId);
        waveBannerText = typeof theme.waveBanner === "function" ? theme.waveBanner(waveNum) : `第 ${waveNum} 波来啦！`;
        waveBannerTimer = 2.1;
      }
    }

    function addFloatingText(x, y, text, optsText) {
      const o = optsText || {};
      let ty = y;
      for (let pass = 0; pass < 4; pass++) {
        let bumped = false;
        for (let i = 0; i < floatingTexts.length; i++) {
          const other = floatingTexts[i];
          if (Math.abs(other.x - x) < 150 && Math.abs(other.y - ty) < 50) {
            ty = other.y - 52;
            bumped = true;
          }
        }
        if (!bumped) break;
      }
      floatingTexts.push({
        x,
        y: Math.max(150, ty),
        vy: o.vy ?? -54,
        text: String(text || ""),
        subtext: String(o.subtext || ""),
        color: o.color || "#ffffff",
        bg: o.bg || "rgba(24, 34, 28, 0.84)",
        life: 0,
        maxLife: o.maxLife || 1.35,
        scale: o.scale || 1.0,
      });
      if (floatingTexts.length > 24) floatingTexts.shift();
    }

    function addSparkleBurst(x, y, color, count) {
      const n = Math.min(12, count || 7);
      for (let i = 0; i < n; i++) {
        const ang = (i / n) * Math.PI * 2 + rng() * 0.4;
        const spd = 55 + rng() * 95;
        sparkles.push({
          x,
          y,
          vx: Math.cos(ang) * spd,
          vy: Math.sin(ang) * spd - 30,
          life: 0,
          maxLife: 0.55 + rng() * 0.35,
          r: 4 + rng() * 3.5,
          color: color || "#ffd447",
        });
      }
      if (sparkles.length > 64) sparkles.splice(0, sparkles.length - 64);
    }

    function emitHud(force) {
      if (!onHudChange) return;
      const snap = getHudSnapshot();
      const sig = `${snap.phase}|${snap.timeSec}|${snap.score}|${snap.caught}|${snap.combo}|${snap.wave}|${snap.bestScore}|${snap.actionReady ? 1 : 0}|${Math.round(snap.actionCooldownPct * 20)}|${snap.skinId}`;
      if (!force && sig === lastHudSig) return;
      lastHudSig = sig;
      onHudChange(snap);
    }

    function getHudSnapshot() {
      const theme = getGameTheme(DEFAULT_GAME_ID, skinId);
      const cdFrac = clamp(player.actionCooldown / ACTION_COOLDOWN_SEC, 0, 1);
      return {
        gameId: DEFAULT_GAME_ID,
        mode: "overlay",
        skinId,
        phase,
        title: theme.title,
        subtitle: theme.subtitle,
        actionLabel: theme.actionLabel,
        scoreVerb: theme.scoreVerb,
        timeLeft: Number(timeLeft.toFixed(2)),
        timeSec: Math.ceil(Math.max(0, timeLeft)),
        score,
        caught,
        combo,
        maxCombo,
        wave,
        activeSheep: sheep.length,
        pennedSheep: pennedSheep.length,
        realSheepCount: realSheepMap.size,
        tempSheepCount: sheep.filter((s) => s.isTemp).length + pennedSheep.filter((s) => s.isTemp).length,
        bestScore: Math.max(bestScore, score),
        isNewBest,
        actionReady: player.actionCooldown <= 0.001,
        actionCooldownPct: cdFrac,
        caughtByType: { ...caughtByType },
      };
    }

    function wakeUpSheep(s) {
      if (!s || !s.asleep) return false;
      s.asleep = false;
      s.awokeAt = elapsed;
      s.hopTimer = 0.44;
      const theme = getGameTheme(DEFAULT_GAME_ID, skinId);
      s.callout = theme.wakeCallout || "醒啦！";
      s.calloutTimer = 1.65;
      addSparkleBurst(s.x, s.y - 36, "#75b8ff", 5);
      return true;
    }

    function triggerAction(targetWx, targetWy) {
      if (phase !== "playing") return { triggered: false, reason: "not_playing" };
      if (player.actionCooldown > 0.001) return { triggered: false, reason: "cooldown" };

      const theme = getGameTheme(DEFAULT_GAME_ID, skinId);
      player.actionCooldown = ACTION_COOLDOWN_SEC;
      player.dashTimer = 0.22;
      player.callout = theme.actionCallout || "汪！";
      player.calloutTimer = 0.95;

      // Aim dash toward explicit click point if provided, else current facing
      let dx = player.facingX;
      let dy = player.facingY;
      if (Number.isFinite(targetWx) && Number.isFinite(targetWy)) {
        const mdx = targetWx - player.x;
        const mdy = targetWy - player.y;
        const md = Math.hypot(mdx, mdy);
        if (md > 10) {
          dx = mdx / md;
          dy = mdy / md;
          player.facingX = dx;
          player.facingY = dy;
          player.dir = resolveDir(dx * 50, dy * 50, player.dir);
        }
      }
      const dMag = Math.hypot(dx, dy) || 1;
      player.dashVx = (dx / dMag) * 520;
      player.dashVy = (dy / dMag) * 520;

      actionWaves.push({
        x: player.x,
        y: player.y - 24,
        r: 22,
        maxR: 265,
        life: 0,
        maxLife: 0.48,
        color: theme.waveColor || "#f0a63a",
      });

      let pushed = 0;
      let woken = 0;
      for (let i = 0; i < sheep.length; i++) {
        const s = sheep[i];
        const sdx = s.x - player.x;
        const sdy = s.y - player.y;
        const dist = Math.hypot(sdx, sdy);
        if (dist <= 285) {
          if (s.asleep) {
            if (wakeUpSheep(s)) woken++;
          }
          const nx = dist > 1 ? sdx / dist : dx / dMag;
          const ny = dist > 1 ? sdy / dist : dy / dMag;
          const falloff = clamp(1 - dist / 315, 0.35, 1.0);
          const impulse = (s.kind === "agile" ? 390 : 320) * falloff;
          s.vx += nx * impulse;
          s.vy += ny * impulse;
          s.hopTimer = Math.max(s.hopTimer, 0.30);
          s.fleeing = true;
          pushed++;
        }
      }

      triggerSoundEvent(sound, "hero", "playDogBark", { force: true });
      emitHud(true);
      return { triggered: true, pushed, woken };
    }

    function captureSheepAt(idx) {
      const s = sheep[idx];
      if (!s) return null;
      sheep.splice(idx, 1);

      combo = comboTimer > 0 ? (combo + 1) : 1;
      comboTimer = COMBO_WINDOW_SEC;
      if (combo > maxCombo) maxCombo = combo;

      const gain = computeScoreGain(s.kind, combo);
      score += gain.total;
      caught += 1;
      if (Object.prototype.hasOwnProperty.call(caughtByType, s.kind)) {
        caughtByType[s.kind] += 1;
      }
      if (score > bestScore) {
        bestScore = score;
        isNewBest = true;
      }
      goalFlash = 1.0;

      const theme = getGameTheme(DEFAULT_GAME_ID, skinId);
      const spec = SHEEP_TYPES[s.kind] || SHEEP_TYPES.normal;
      const calloutList = theme.catchCallouts || ["咩~"];
      const pickedCallout = calloutList[Math.floor(rng() * calloutList.length) % calloutList.length];
      const charPrefix = theme.prefixCharacterName && s.characterName ? `${s.characterName}：` : "";
      const tag = s.kind === "agile" ? " ⚡" : (s.kind === "nap" ? " ★" : "");
      const topicLabel = shortTopicLabel(s.topicTitle || s.characterName || "", 10);
      const verb = theme.scorePopupVerb || `${theme.scoreVerb || "入圈"}！`;
      const scoreTxt = topicLabel
        ? `+${gain.total} ${verb}「${topicLabel}」${tag}`
        : `+${gain.total} ${verb}${tag}`;
      const comboSub = combo >= 2 ? `COMBO ×${combo} · ${charPrefix}${pickedCallout}` : `${charPrefix}${pickedCallout}`;

      addFloatingText(
        GOAL_ZONE.cx - 56 + (rng() - 0.5) * 36,
        GOAL_ZONE.cy - 54,
        scoreTxt,
        {
          subtext: comboSub,
          color: s.kind === "agile" ? "#ffe066" : "#ffffff",
          bg: combo >= 3 ? "rgba(214, 96, 24, 0.92)" : "rgba(28, 52, 38, 0.88)",
          scale: combo >= 3 ? 1.08 : 1.0,
          maxLife: 1.65,
        }
      );
      addSparkleBurst(GOAL_ZONE.cx - 18, GOAL_ZONE.cy - 18, spec.color, 9);

      triggerSoundEvent(sound, "score", "playSheepBaa", { force: true, combo });
      recordDailyProgress({ addCaught: 1, herdingScore: score }, storage);

      // Temporarily hide penned sheep inside the pen; they joyfully run back out after a short cooldown or next wave!
      s.penned = true;
      s.vx = 0;
      s.vy = 0;
      s.fleeing = false;
      s.respawnTimer = PEN_RESPAWN_COOLDOWN_SEC;
      pennedSheep.push(s);

      if (sheep.length <= 2 && timeLeft > 3.5) {
        wave += 1;
        releaseAllPennedSheep(wave, false);
      }
      emitHud(true);
      return { sheep: s, gain, combo };
    }

    function finishRound() {
      if (phase !== "playing") return null;
      phase = "finished";
      timeLeft = 0;
      clearInputs();
      const saved = recordHighScore(DEFAULT_GAME_ID, { score, caught, maxCombo }, skinId, storage);
      bestScore = saved.record.bestScore;
      isNewBest = saved.isNewBest;
      const theme = getGameTheme(DEFAULT_GAME_ID, skinId);
      const verdict = typeof theme.verdict === "function"
        ? theme.verdict({ score, caught, maxCombo, isNewBest })
        : { title: "时间到！", subtitle: "" };
      const summary = {
        gameId: DEFAULT_GAME_ID,
        skinId,
        title: theme.title,
        scoreVerb: theme.scoreVerb,
        caughtStatLabel: theme.caughtStatLabel || "入圈羊数",
        score,
        caught,
        maxCombo,
        wave,
        bestScore,
        prevBest: saved.prevBest,
        isNewBest,
        caughtByType: { ...caughtByType },
        verdictTitle: verdict.title,
        verdictSubtitle: verdict.subtitle,
      };
      emitHud(true);
      if (onFinish) onFinish(summary);
      return summary;
    }

    function setKeyState(key, pressed) {
      const k = String(key || "").toLowerCase();
      const val = Boolean(pressed);
      if (k === "w" || k === "arrowup") { keys.up = val; return true; }
      if (k === "s" || k === "arrowdown") { keys.down = val; return true; }
      if (k === "a" || k === "arrowleft") { keys.left = val; return true; }
      if (k === "d" || k === "arrowright") { keys.right = val; return true; }
      return false;
    }

    function setPointerTarget(wx, wy, active) {
      if (Number.isFinite(wx) && Number.isFinite(wy)) {
        pointer.x = wx;
        pointer.y = wy;
      }
      if (active !== undefined) pointer.active = Boolean(active);
    }

    function clearInputs() {
      keys.up = false;
      keys.down = false;
      keys.left = false;
      keys.right = false;
      pointer.active = false;
    }

    function setSkin(nextSkinId) {
      skinId = normalizeSkinId(nextSkinId);
      const cast = getSkinSheepCast(skinId);
      const usedIds = new Set();
      const allHerd = sheep.concat(pennedSheep);
      if (global.ColliePastureSprites && typeof global.ColliePastureSprites.syncSkinSheepCharacters === "function") {
        const realKeys = allHerd.filter((s) => s.isReal && s.topicKey).map((s) => s.topicKey);
        if (realKeys.length) global.ColliePastureSprites.syncSkinSheepCharacters(skinId, realKeys);
      }
      for (let i = 0; i < allHerd.length; i++) {
        const s = allHerd[i];
        if (s.isReal && s.topicKey) {
          const ch = resolveRealSheepCharacter(s.topicKey);
          s.characterId = ch.id;
          s.characterName = ch.name;
          s.sheetKey = ch.sheetKey;
          if (ch.id) usedIds.add(ch.id);
        } else if (cast.length) {
          if (!s.characterId || !cast.some((c) => c.id === s.characterId)) {
            const ch = pickCharacterForKind(s.kind, usedIds);
            s.characterId = ch.id;
            s.characterName = ch.name;
            s.sheetKey = ch.sheetKey;
          } else {
            usedIds.add(s.characterId);
          }
        } else {
          s.characterId = null;
          s.characterName = "";
          s.sheetKey = null;
        }
      }
      emitHud(true);
      return skinId;
    }

    function step(rawDt, env) {
      if (phase !== "playing") return;
      const dt = clamp(Number(rawDt || 0.016), 0.001, 0.08);
      elapsed += dt;
      timeLeft = Math.max(0, timeLeft - dt);

      // Sync real topic sheep from live pasture (strictly read-only; never mutates env.liveSheep)
      if (env && Array.isArray(env.liveSheep)) {
        syncLiveSheep(env.liveSheep);
      }

      // Tick penned sheep short cooldown -> joyfully run back out onto the pasture!
      for (let i = pennedSheep.length - 1; i >= 0; i--) {
        const ps = pennedSheep[i];
        ps.respawnTimer = Math.max(0, Number(ps.respawnTimer || 0) - dt);
        if (ps.respawnTimer <= 0 && timeLeft > 2.0) {
          releaseSinglePennedSheep(i, i);
        }
      }

      if (comboTimer > 0) {
        comboTimer = Math.max(0, comboTimer - dt);
        if (comboTimer === 0) combo = 0;
      }
      if (player.actionCooldown > 0) {
        player.actionCooldown = Math.max(0, player.actionCooldown - dt);
      }
      if (player.calloutTimer > 0) {
        player.calloutTimer = Math.max(0, player.calloutTimer - dt);
        if (player.calloutTimer === 0) player.callout = "";
      }
      if (goalFlash > 0) goalFlash = Math.max(0, goalFlash - dt * 2.2);
      if (waveBannerTimer > 0) waveBannerTimer = Math.max(0, waveBannerTimer - dt);

      // 1. Player movement (WASD/Arrows take priority over pointer target; dash adds burst)
      let ix = (keys.right ? 1 : 0) - (keys.left ? 1 : 0);
      let iy = (keys.down ? 1 : 0) - (keys.up ? 1 : 0);
      let desiredVx = 0;
      let desiredVy = 0;
      const maxPlayerSpeed = 375;

      if (ix !== 0 || iy !== 0) {
        const mag = Math.hypot(ix, iy) || 1;
        desiredVx = (ix / mag) * maxPlayerSpeed;
        desiredVy = (iy / mag) * maxPlayerSpeed;
      } else if (pointer.active) {
        const pdx = pointer.x - player.x;
        const pdy = pointer.y - player.y;
        const pd = Math.hypot(pdx, pdy);
        if (pd > 14) {
          const factor = clamp((pd - 14) / 85, 0.25, 1.0);
          desiredVx = (pdx / pd) * maxPlayerSpeed * factor;
          desiredVy = (pdy / pd) * maxPlayerSpeed * factor;
        }
      }

      if (player.dashTimer > 0) {
        player.dashTimer = Math.max(0, player.dashTimer - dt);
        player.vx = player.dashVx;
        player.vy = player.dashVy;
      } else {
        const accel = 1 - Math.exp(-14 * dt);
        player.vx += (desiredVx - player.vx) * accel;
        player.vy += (desiredVy - player.vy) * accel;
      }

      const pNext = resolveArenaPoint(player.x + player.vx * dt, player.y + player.vy * dt, 26, false);
      player.x = pNext.x;
      player.y = pNext.y;
      const pSpeed = Math.hypot(player.vx, player.vy);
      player.moving = pSpeed > 18;
      if (pSpeed > 14) {
        player.facingX = player.vx / pSpeed;
        player.facingY = player.vy / pSpeed;
        player.dir = resolveDir(player.vx, player.vy, player.dir);
        player.gaitPhase = (player.gaitPhase + dt * clamp(pSpeed / 36, 4.5, 12.5)) % 4;
      }

      // Subtle wind coupling vector from WeatherEngine
      const wState = (env && env.weather) || null;
      const windKmh = Number(wState?.windKmh || 0);
      const windDir = (wState?.condition === "rain" || wState?.condition === "thunderstorm" || wState?.condition === "snow") ? -1 : 1;
      const windDriftX = windKmh >= 6 ? windDir * clamp((windKmh - 4) * 0.55, 0, 22) : 0;

      // 2. Sheep Herd AI (flee from player, mild flock separation + cohesion, soft wall bounce, goal funnel)
      for (let i = sheep.length - 1; i >= 0; i--) {
        const s = sheep[i];
        const spec = SHEEP_TYPES[s.kind] || SHEEP_TYPES.normal;

        if (s.hopTimer > 0) s.hopTimer = Math.max(0, s.hopTimer - dt);
        if (s.calloutTimer > 0) {
          s.calloutTimer = Math.max(0, s.calloutTimer - dt);
          if (s.calloutTimer === 0) s.callout = "";
        }

        const pdx = s.x - player.x;
        const pdy = s.y - player.y;
        const pDist = Math.hypot(pdx, pdy);

        // Napping sheep sleep until player gets close or barks nearby!
        if (s.asleep) {
          if (pDist < 108) {
            wakeUpSheep(s);
            const nx = pDist > 1 ? pdx / pDist : 1;
            const ny = pDist > 1 ? pdy / pDist : 0;
            s.vx += nx * 165;
            s.vy += ny * 165;
          } else {
            s.vx *= Math.exp(-8 * dt);
            s.vy *= Math.exp(-8 * dt);
            s.fleeing = false;
            continue;
          }
        }

        let ax = windDriftX;
        let ay = 0;

        // A. Flee away from player
        if (pDist < spec.alertRadius) {
          const nx = pDist > 1 ? pdx / pDist : 1;
          const ny = pDist > 1 ? pdy / pDist : 0;
          const urgency = Math.pow(clamp(1 - pDist / spec.alertRadius, 0.1, 1.0), 1.15);
          ax += nx * spec.fleeForce * urgency;
          ay += ny * spec.fleeForce * urgency;
          // Agile sheep add a playful lateral juke so chasing them feels dynamic
          if (s.kind === "agile") {
            const juke = Math.sin(elapsed * 4.5 + s.phase) * s.jukeSign * 145 * urgency;
            ax += -ny * juke;
            ay += nx * juke;
          }
          s.fleeing = true;
        } else {
          s.fleeing = false;
          // Gentle natural grazing wander when calm
          s.wanderTimer -= dt;
          if (s.wanderTimer <= 0) {
            s.wanderAng = rng() * Math.PI * 2;
            s.wanderTimer = 1.6 + rng() * 2.4;
          }
          ax += Math.cos(s.wanderAng) * 42;
          ay += Math.sin(s.wanderAng) * 28;
        }

        // B. Mild flock separation (prevent overlap) + soft fleeing alignment
        let alignVx = 0;
        let alignVy = 0;
        let alignCount = 0;
        for (let j = 0; j < sheep.length; j++) {
          if (i === j) continue;
          const o = sheep[j];
          const dx = s.x - o.x;
          const dy = s.y - o.y;
          const d = Math.hypot(dx, dy);
          if (d < 84 && d > 0.1) {
            const push = (1 - d / 84) * 320;
            ax += (dx / d) * push;
            ay += (dy / d) * push;
          } else if (s.fleeing && o.fleeing && d < 210) {
            alignVx += o.vx;
            alignVy += o.vy;
            alignCount++;
          }
        }
        if (alignCount > 0) {
          ax += (alignVx / alignCount - s.vx) * 0.45;
          ay += (alignVy / alignCount - s.vy) * 0.45;
        }

        // C. Soft arena boundary steering (keeps sheep off corners & smoothly slides along edges)
        const margin = 74;
        if (s.x < ARENA_BOUNDS.minX + margin) ax += (ARENA_BOUNDS.minX + margin - s.x) * 6.5;
        // Leave the right-side pen entrance wide open (no bounce at goal Y band!)
        const inGoalYBand = Math.abs(s.y - GOAL_ZONE.cy) < GOAL_ZONE.ry + 32;
        if (!inGoalYBand && s.x > ARENA_BOUNDS.maxX - margin) {
          ax -= (s.x - (ARENA_BOUNDS.maxX - margin)) * 6.5;
        }
        if (s.y < ARENA_BOUNDS.minY + margin) ay += (ARENA_BOUNDS.minY + margin - s.y) * 6.5;
        if (s.y > ARENA_BOUNDS.maxY - margin) ay -= (s.y - (ARENA_BOUNDS.maxY - margin)) * 6.5;

        // D. Goal entrance funnel assist: once pushed right into the pen gateway, glide cleanly in!
        const gdx = GOAL_ZONE.cx - s.x;
        const gdy = GOAL_ZONE.cy - s.y;
        const gDist = Math.hypot(gdx, gdy);
        if (s.x > GOAL_ZONE.funnelX && gDist < 185) {
          const pull = clamp(1 - gDist / 185, 0.15, 1.0) * 440;
          ax += (gdx / Math.max(1, gDist)) * pull;
          ay += (gdy / Math.max(1, gDist)) * pull;
        }

        // Integrate velocity with smooth drag & speed cap
        s.vx += ax * dt;
        s.vy += ay * dt;
        const drag = s.fleeing ? Math.exp(-2.8 * dt) : Math.exp(-4.2 * dt);
        s.vx *= drag;
        s.vy *= drag;

        const spd = Math.hypot(s.vx, s.vy);
        const cap = s.fleeing ? spec.maxSpeed * 1.25 : spec.maxSpeed * 0.65;
        if (spd > cap) {
          s.vx = (s.vx / spd) * cap;
          s.vy = (s.vy / spd) * cap;
        }

        const nextPos = resolveArenaPoint(s.x + s.vx * dt, s.y + s.vy * dt, 24, inGoalYBand);
        // Gentle velocity reflection if clipped on non-goal walls
        if (Math.abs(nextPos.x - (s.x + s.vx * dt)) > 0.5) s.vx *= -0.45;
        if (Math.abs(nextPos.y - (s.y + s.vy * dt)) > 0.5) s.vy *= -0.45;
        s.x = nextPos.x;
        s.y = nextPos.y;

        const actualSpd = Math.hypot(s.vx, s.vy);
        if (actualSpd > 10) {
          s.dir = resolveDir(s.vx, s.vy, s.dir);
          s.gaitPhase = (s.gaitPhase + dt * clamp(actualSpd / 28, 3.8, 12.0)) % 4;
        }

        // E. Check pen capture!
        if (isInsideGoalZone(s.x, s.y, GOAL_ZONE)) {
          captureSheepAt(i);
        }
      }

      // 3. Step visual wave ripples, floating score texts, and sparkles
      for (let i = actionWaves.length - 1; i >= 0; i--) {
        const w = actionWaves[i];
        w.life += dt;
        const t = w.life / w.maxLife;
        w.r = 22 + (w.maxR - 22) * (1 - Math.pow(1 - clamp(t, 0, 1), 2.2));
        if (w.life >= w.maxLife) actionWaves.splice(i, 1);
      }
      for (let i = floatingTexts.length - 1; i >= 0; i--) {
        const f = floatingTexts[i];
        f.life += dt;
        f.y += f.vy * dt;
        f.vy *= Math.exp(-1.8 * dt);
        if (f.life >= f.maxLife) floatingTexts.splice(i, 1);
      }
      for (let i = sparkles.length - 1; i >= 0; i--) {
        const sp = sparkles[i];
        sp.life += dt;
        sp.x += sp.vx * dt;
        sp.y += sp.vy * dt;
        sp.vy += 120 * dt;
        if (sp.life >= sp.maxLife) sparkles.splice(i, 1);
      }

      if (timeLeft <= 0) {
        finishRound();
        return;
      }
      emitHud(false);
    }

    function drawGoalZone(ctx, theme, wState, animClock) {
      const isNight = (wState?.nightAlpha || 0) > 0.5;
      const pulse = 0.5 + 0.5 * Math.sin(animClock * 4.2);
      const flashBoost = goalFlash * 0.45;
      const ringCol = theme.goalRingColor || "#3aa866";

      ctx.save();
      // Glowing elliptical landing target right at the right-side pen entrance
      ctx.fillStyle = isNight ? theme.goalFillDark : theme.goalFillLight;
      ctx.beginPath();
      ctx.ellipse(GOAL_ZONE.cx, GOAL_ZONE.cy + 8, GOAL_ZONE.rx, GOAL_ZONE.ry * 0.78, -0.06, 0, Math.PI * 2);
      ctx.fill();

      ctx.strokeStyle = ringCol;
      ctx.globalAlpha = clamp(0.68 + pulse * 0.22 + flashBoost, 0, 1);
      ctx.lineWidth = 3.2 + goalFlash * 2.4;
      ctx.setLineDash([12, 8]);
      ctx.lineDashOffset = -animClock * 26;
      ctx.beginPath();
      ctx.ellipse(GOAL_ZONE.cx, GOAL_ZONE.cy + 8, GOAL_ZONE.rx, GOAL_ZONE.ry * 0.78, -0.06, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);

      // Animated herding direction chevrons guiding into the pen
      for (let k = 0; k < 3; k++) {
        const shift = ((animClock * 1.45 + k * 0.33) % 1);
        const cx = GOAL_ZONE.funnelX - 18 + shift * 84;
        const cy = GOAL_ZONE.cy + 10 + (k - 1) * 20;
        const alpha = Math.sin(shift * Math.PI) * (0.62 + flashBoost * 0.4);
        ctx.strokeStyle = ringCol;
        ctx.globalAlpha = clamp(alpha, 0, 0.95);
        ctx.lineWidth = 3;
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.beginPath();
        ctx.moveTo(cx - 8, cy - 9);
        ctx.lineTo(cx + 3, cy);
        ctx.lineTo(cx - 8, cy + 9);
        ctx.stroke();
      }
      ctx.restore();

      // Crisp thematic pen entrance banner above the right-side barn/courtyard roof
      const labelTxt = `${theme.goalLabel} · ${theme.goalCountPrefix} ${caught}`;
      ctx.save();
      ctx.font = `700 13px ${FONT_SANS}`;
      const tw = ctx.measureText(labelTxt).width;
      const bw = tw + 26;
      const bh = 28;
      const bx = GOAL_ZONE.bannerX - bw / 2;
      const by = GOAL_ZONE.bannerY - bh / 2 - goalFlash * 4;
      ctx.fillStyle = isNight ? "rgba(18, 28, 36, 0.88)" : "rgba(255, 252, 244, 0.92)";
      ctx.strokeStyle = ringCol;
      ctx.lineWidth = 2;
      roundRect(ctx, bx, by, bw, bh, 14);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = isNight ? "#f4f7f2" : "#222923";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(labelTxt, GOAL_ZONE.bannerX, by + bh / 2 + 0.5);
      ctx.restore();
    }

    function drawPlayerGroundRing(ctx, sc, theme, animClock) {
      const rx = 38 * sc;
      const ry = 13 * sc;
      const ready = player.actionCooldown <= 0.001;
      const cdFrac = clamp(1 - player.actionCooldown / ACTION_COOLDOWN_SEC, 0, 1);

      ctx.save();
      // Subtle selection ring so player is instantly readable even during fast chases
      ctx.strokeStyle = ready ? theme.goalRingColor : "rgba(180, 190, 198, 0.65)";
      ctx.globalAlpha = ready ? (0.62 + 0.22 * Math.sin(animClock * 5.2)) : 0.45;
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      ctx.ellipse(player.x, player.y + 2 * sc, rx, ry, 0, 0, Math.PI * 2);
      ctx.stroke();

      if (!ready) {
        ctx.strokeStyle = theme.waveColor || "#f0a63a";
        ctx.globalAlpha = 0.9;
        ctx.lineWidth = 3.0;
        ctx.beginPath();
        ctx.ellipse(player.x, player.y + 2 * sc, rx, ry, 0, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * cdFrac);
        ctx.stroke();
      }
      ctx.restore();
    }

    function drawSpeechPill(ctx, x, y, text, accent, isNight) {
      if (!text) return;
      ctx.save();
      ctx.font = `700 12.5px ${FONT_SANS}`;
      const tw = ctx.measureText(text).width;
      const bw = tw + 18;
      const bh = 24;
      const bx = x - bw / 2;
      const by = y - bh;
      ctx.fillStyle = isNight ? "rgba(20, 28, 38, 0.90)" : "rgba(255, 253, 246, 0.94)";
      ctx.strokeStyle = accent || "#e0891b";
      ctx.lineWidth = 1.6;
      roundRect(ctx, bx, by, bw, bh, 12);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = isNight ? "#f4f7fb" : "#222923";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(text, x, by + bh / 2 + 0.5);
      ctx.restore();
    }

    function drawMiniSheepTag(ctx, x, y, text, accent, isNight) {
      if (!text) return;
      ctx.save();
      ctx.font = `700 11px ${FONT_SANS}`;
      const tw = ctx.measureText(text).width;
      const bw = tw + 12;
      const bh = 18;
      const bx = x - bw / 2;
      const by = y - bh;
      ctx.fillStyle = isNight ? "rgba(16, 26, 40, 0.80)" : "rgba(255, 253, 245, 0.86)";
      ctx.strokeStyle = accent || "rgba(80, 120, 160, 0.45)";
      ctx.lineWidth = 1.2;
      roundRect(ctx, bx, by, bw, bh, 9);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = isNight ? "#eef4fb" : "#1f2e3d";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(text, x, by + bh / 2 + 0.5);
      ctx.restore();
    }

    function getSheepOverride(topicKey) {
      if (phase === "destroyed" || !topicKey) return null;
      const s = realSheepMap.get(String(topicKey));
      if (!s) return null;
      if (s.penned) {
        return { hidden: true, penned: true, kind: s.kind };
      }
      const spec = SHEEP_TYPES[s.kind] || SHEEP_TYPES.normal;
      const sc = depthScale(s.y);
      const hopY = s.hopTimer > 0 ? Math.sin((s.hopTimer / 0.44) * Math.PI) * 16 * sc : 0;
      const pose = s.asleep ? "nap" : (Math.hypot(s.vx, s.vy) > 16 ? "trot" : "graze");
      return {
        hidden: false,
        penned: false,
        x: s.x,
        y: s.y,
        dir: s.dir,
        pose,
        gaitPhase: s.gaitPhase,
        hopY: -hopY,
        asleep: s.asleep,
        kind: s.kind,
        callout: s.callout || "",
        calloutColor: spec.color,
      };
    }

    function renderBackground(ctx, env) {
      if (!ctx || !env) return;
      const { wState, animClock } = env;
      const theme = getGameTheme(DEFAULT_GAME_ID, skinId);
      const clk = Number(animClock || elapsed);

      // 1. Goal Zone (under hooves)
      drawGoalZone(ctx, theme, wState, clk);

      // 2. Expanding Bark / Pounce Shockwaves (under entities)
      for (let i = 0; i < actionWaves.length; i++) {
        const w = actionWaves[i];
        const t = clamp(w.life / w.maxLife, 0, 1);
        ctx.save();
        ctx.strokeStyle = w.color;
        ctx.globalAlpha = (1 - t) * 0.78;
        ctx.lineWidth = 4.2 * (1 - t * 0.5);
        ctx.beginPath();
        ctx.ellipse(w.x, w.y + 18, w.r, w.r * 0.52, 0, 0, Math.PI * 2);
        ctx.stroke();
        ctx.globalAlpha = (1 - t) * 0.14;
        ctx.fillStyle = w.color;
        ctx.fill();
        ctx.restore();
      }
    }

    function renderPlayer(ctx, env) {
      if (!ctx || !env || !env.CreaturesMod || !env.assets) return;
      const { assets, CreaturesMod, wState, coat, animClock } = env;
      const theme = getGameTheme(DEFAULT_GAME_ID, skinId);
      const isNight = (wState?.nightAlpha || 0) > 0.5;
      const nightAlpha = Number(wState?.nightAlpha || 0);
      const clk = Number(animClock || elapsed);
      const sc = depthScale(player.y);

      drawPlayerGroundRing(ctx, sc, theme, clk);
      const geom = CreaturesMod.drawRouterPet(ctx, {
        x: player.x,
        y: player.y,
        scale: sc,
        dir: player.dir,
        pose: player.moving || player.dashTimer > 0 ? "run" : "stand",
        gaitFrame: player.gaitPhase,
        clock: clk,
        coatId: coat || "border-collie",
        assets,
        nightAlpha,
        isSelected: false,
        isHovered: false,
      });
      if (player.callout) {
        drawSpeechPill(ctx, player.x, (geom ? geom.topY : player.y - 96 * sc) - 8, player.callout, theme.waveColor, isNight);
      }
    }

    function renderOneGameSheep(ctx, s, env) {
      if (!ctx || !s || !env || !env.CreaturesMod || !env.assets) return;
      const { assets, CreaturesMod, wState, animClock } = env;
      const theme = getGameTheme(DEFAULT_GAME_ID, skinId);
      const isNight = (wState?.nightAlpha || 0) > 0.5;
      const nightAlpha = Number(wState?.nightAlpha || 0);
      const clk = Number(animClock || elapsed);
      const spec = SHEEP_TYPES[s.kind] || SHEEP_TYPES.normal;
      const sc = depthScale(s.y) * spec.scaleMul;
      const hopY = s.hopTimer > 0 ? Math.sin((s.hopTimer / 0.44) * Math.PI) * 16 * sc : 0;

      // Subtle ground aura for agile (golden) and sleeping nap (cool blue) sheep
      if (s.kind === "agile") {
        ctx.save();
        ctx.strokeStyle = "rgba(245, 168, 36, 0.76)";
        ctx.fillStyle = "rgba(255, 204, 72, 0.16)";
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.ellipse(s.x, s.y, 34 * sc, 11 * sc, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      } else if (s.asleep) {
        ctx.save();
        ctx.strokeStyle = "rgba(96, 152, 204, 0.65)";
        ctx.fillStyle = "rgba(116, 174, 224, 0.14)";
        ctx.lineWidth = 1.5;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.ellipse(s.x, s.y, 35 * sc, 11 * sc, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      }

      const pose = s.asleep ? "nap" : (Math.hypot(s.vx, s.vy) > 16 ? "trot" : "graze");
      const geom = CreaturesMod.drawTopicSheep(ctx, {
        x: s.x,
        y: s.y - hopY,
        scale: sc,
        dir: s.dir,
        pose,
        gaitFrame: s.gaitPhase,
        clock: clk,
        phase: s.phase,
        assets,
        nightAlpha,
        attentionCount: 0,
        showClock: false,
        isSelected: false,
        isHovered: false,
        topicKey: s.topicKey || s.characterId || s.id,
        sheetKey: s.sheetKey || undefined,
      });
      const headY = (geom ? geom.topY : s.y - 78 * sc) - 4;

      // Animated floating zZ over sleeping nap sheep
      if (s.asleep) {
        const floatOff = Math.sin(clk * 3.0 + s.phase) * 4;
        ctx.save();
        ctx.font = `800 ${Math.round(13 * clamp(sc, 0.85, 1.1))}px ${FONT_MONO}`;
        ctx.fillStyle = isNight ? "#9cd0ff" : "#356894";
        ctx.strokeStyle = isNight ? "rgba(10,18,28,0.8)" : "rgba(255,255,255,0.92)";
        ctx.lineWidth = 3;
        ctx.textAlign = "center";
        ctx.strokeText("zZ", s.x + 34 * sc, headY + 16 + floatOff);
        ctx.fillText("zZ", s.x + 34 * sc, headY + 16 + floatOff);
        ctx.restore();
      }

      // Compact tag for temporary playful sheep (real topic sheep use their native topic pills in renderer.js!)
      if (s.callout) {
        drawSpeechPill(ctx, s.x, headY - 4, s.callout, spec.color, isNight);
      } else if (theme.showCharacterTags && s.characterName) {
        const suffix = s.kind === "agile" ? " ⚡" : (s.asleep ? " zZ" : (s.kind === "nap" ? " ★" : ""));
        drawMiniSheepTag(ctx, s.x, headY, `${s.characterName}${suffix}`, spec.color, isNight);
      } else if (s.isTemp) {
        const suffix = s.kind === "agile" ? " ⚡" : (s.asleep ? " zZ" : "");
        drawMiniSheepTag(ctx, s.x, headY, `${s.topicTitle || "贪玩小羊"}${suffix}`, spec.color, isNight);
      } else if (s.kind === "agile") {
        drawMiniSheepTag(ctx, s.x, headY, `⚡ ${theme.agileTag} +25`, spec.color, isNight);
      } else if (s.asleep) {
        drawMiniSheepTag(ctx, s.x, headY, `zZ ${theme.napTag} +15`, spec.color, isNight);
      }
    }

    function renderForeground(ctx, env) {
      if (!ctx || !env) return;
      const { CreaturesMod, wState, animClock, effectsEnabled } = env;
      const theme = getGameTheme(DEFAULT_GAME_ID, skinId);
      const isNight = (wState?.nightAlpha || 0) > 0.5;
      const clk = Number(animClock || elapsed);

      // 4. Celebratory sparkles (skipped in eco mode to keep CPU ultra light)
      if (effectsEnabled !== false) {
        for (let i = 0; i < sparkles.length; i++) {
          const sp = sparkles[i];
          const fade = 1 - clamp(sp.life / sp.maxLife, 0, 1);
          if (CreaturesMod && typeof CreaturesMod.drawStarGlyph === "function") {
            CreaturesMod.drawStarGlyph(ctx, sp.x, sp.y, sp.r * (0.6 + fade * 0.5), sp.color, clk * 5 + i, fade);
          } else {
            ctx.save();
            ctx.globalAlpha = fade;
            ctx.fillStyle = sp.color;
            ctx.beginPath();
            ctx.arc(sp.x, sp.y, sp.r * 0.6, 0, Math.PI * 2);
            ctx.fill();
            ctx.restore();
          }
        }
      }

      // 5. Floating Score & Real Topic Name Callouts
      for (let i = 0; i < floatingTexts.length; i++) {
        const f = floatingTexts[i];
        const t = clamp(f.life / f.maxLife, 0, 1);
        const alpha = t < 0.15 ? (t / 0.15) : (1 - Math.max(0, (t - 0.55) / 0.45));
        ctx.save();
        ctx.globalAlpha = clamp(alpha, 0, 1);
        ctx.font = `800 ${Math.round(16 * f.scale)}px ${FONT_SANS}`;
        const tw1 = ctx.measureText(f.text).width;
        ctx.font = `650 12.5px ${FONT_SANS}`;
        const tw2 = f.subtext ? ctx.measureText(f.subtext).width : 0;
        const bw = Math.max(tw1, tw2) + 26;
        const bh = f.subtext ? 46 : 30;
        const bx = clamp(f.x - bw / 2, 120, 1800 - bw);
        const by = f.y - bh / 2;

        ctx.fillStyle = f.bg;
        ctx.strokeStyle = "rgba(255, 255, 255, 0.34)";
        ctx.lineWidth = 1.4;
        roundRect(ctx, bx, by, bw, bh, 12);
        ctx.fill();
        ctx.stroke();

        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.font = `800 ${Math.round(16 * f.scale)}px ${FONT_SANS}`;
        ctx.fillStyle = f.color;
        ctx.fillText(f.text, bx + bw / 2, by + (f.subtext ? 16 : bh / 2));

        if (f.subtext) {
          ctx.font = `650 12px ${FONT_SANS}`;
          ctx.fillStyle = "rgba(255, 252, 242, 0.94)";
          ctx.fillText(f.subtext, bx + bw / 2, by + 34);
        }
        ctx.restore();
      }

      // 6. Brief Wave Banner (top-center inside world canvas)
      if (waveBannerTimer > 0 && waveBannerText) {
        const a = waveBannerTimer < 0.4 ? (waveBannerTimer / 0.4) : Math.min(1, (2.1 - waveBannerTimer) / 0.25);
        ctx.save();
        ctx.globalAlpha = clamp(a, 0, 1);
        ctx.font = `750 16px ${FONT_SANS}`;
        const tw = ctx.measureText(waveBannerText).width;
        const bw = tw + 36;
        const bh = 36;
        const bx = WORLD_CENTER_X - bw / 2;
        const by = Math.round(112 * WORLD_SCALE);
        ctx.fillStyle = isNight ? "rgba(18, 28, 42, 0.88)" : "rgba(255, 252, 244, 0.94)";
        ctx.strokeStyle = theme.goalRingColor;
        ctx.lineWidth = 2;
        roundRect(ctx, bx, by, bw, bh, 18);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = isNight ? "#f4f8ff" : "#1f2a24";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(waveBannerText, WORLD_CENTER_X, by + bh / 2 + 0.5);
        ctx.restore();
      }
    }

    function render(ctx, env) {
      if (!ctx || !env || !env.CreaturesMod || !env.assets) return;
      renderBackground(ctx, env);
      const drawList = [{ kind: "player", y: player.y, ref: player }];
      for (let i = 0; i < sheep.length; i++) {
        drawList.push({ kind: "sheep", y: sheep[i].y, ref: sheep[i] });
      }
      drawList.sort((a, b) => a.y - b.y);
      for (let i = 0; i < drawList.length; i++) {
        if (drawList[i].kind === "player") renderPlayer(ctx, env);
        else renderOneGameSheep(ctx, drawList[i].ref, env);
      }
      renderForeground(ctx, env);
    }

    function destroy() {
      phase = "destroyed";
      clearInputs();
      sheep.length = 0;
      pennedSheep.length = 0;
      realSheepMap.clear();
      actionWaves.length = 0;
      floatingTexts.length = 0;
      sparkles.length = 0;
    }

    // Initialize from live real topic sheep when provided, else spawn fallback playful flock
    if (Array.isArray(cfg.initialLiveSheep)) {
      syncLiveSheep(cfg.initialLiveSheep);
    } else {
      spawnWave(1, true);
    }
    emitHud(true);

    return {
      id: DEFAULT_GAME_ID,
      mode: "overlay",
      isActive: () => phase !== "destroyed",
      isPlaying: () => phase === "playing",
      getPhase: () => phase,
      getSkinId: () => skinId,
      setSkin,
      step,
      render,
      renderBackground,
      renderPlayer,
      renderExtraSheep: renderOneGameSheep,
      renderForeground,
      getPlayerRenderY: () => player.y,
      getSheepOverride,
      getExtraSheepRenderItems: () => sheep.filter((s) => !s.isReal),
      setKeyState,
      setPointerTarget,
      triggerAction,
      clearInputs,
      finishRound,
      getHudSnapshot,
      getState: () => ({
        phase,
        skinId,
        timeLeft,
        score,
        caught,
        combo,
        maxCombo,
        wave,
        bestScore,
        isNewBest,
        realSheepCount: realSheepMap.size,
        tempSheepCount: sheep.filter((s) => s.isTemp).length + pennedSheep.filter((s) => s.isTemp).length,
        caughtByType: { ...caughtByType },
        player: { ...player },
        sheep: sheep.map((s) => ({ ...s })),
        pennedSheep: pennedSheep.map((s) => ({ ...s })),
        floatingTexts: floatingTexts.map((f) => ({ ...f })),
      }),
      // Test helper: inject deterministic sheep for unit verification
      _debugSpawnSheep: spawnOneSheep,
      _debugSetSheepList: (list) => {
        sheep.length = 0;
        pennedSheep.length = 0;
        realSheepMap.clear();
        for (const item of list) {
          const copy = { ...item };
          sheep.push(copy);
          if (copy.isReal && copy.topicKey) realSheepMap.set(String(copy.topicKey), copy);
        }
      },
      destroy,
    };
  }

  /* ---------------- Game #2: Leapfrog ("跳山羊" Live Pasture Overlay) ---------------- */
  const LEAPFROG_SKIN_THEMES = Object.freeze({
    pasture: Object.freeze({
      skinId: "pasture",
      supported: true,
      title: "跳山羊",
      shortTitle: "跳山羊",
      subtitle: "保留全部真实话题羊！助跑起跳越过小羊，绊倒会可爱扑街晕眩哦",
      playerLabel: "牧羊犬",
      actionLabel: "起跳越羊",
      scoreVerb: "跳羊",
      accentColor: "#2a8c57",
      jumpRingColor: "#3aa866",
      tumbleColor: "#e37e22",
      playerBaseHeight: 132,
      playerHeadTopRatio: 0.82,
      jumpCallouts: Object.freeze(["好轻盈！", "漂亮一跃！", "飞跃小羊~", "身手敏捷！", "汪！起飞！"]),
      tumbleCallouts: Object.freeze(["哎呀绊倒了！", "汪呜~ 晕乎乎", "扑街啦！", "差点就跳过去！"]),
    }),
    shanshui: Object.freeze({
      skinId: "shanshui",
      supported: true,
      title: "水墨跃羊",
      shortTitle: "水墨跃羊",
      subtitle: "山水间保留真实话题羊，踏云起跳越过水墨小羊，失足亦生趣",
      playerLabel: "水墨牧犬",
      actionLabel: "踏云起跳",
      scoreVerb: "跃羊",
      accentColor: "#2c6e54",
      jumpRingColor: "#b8432a",
      tumbleColor: "#c95b24",
      playerBaseHeight: 132,
      playerHeadTopRatio: 0.82,
      jumpCallouts: Object.freeze(["踏云一跃！", "身轻如燕~", "潇洒越羊！", "凌波微步！"]),
      tumbleCallouts: Object.freeze(["失足扑地矣！", "眼冒金星~", "哎呀绊了一跤！", "晕头转向~"]),
    }),
  });

  function computeLeapfrogScoreGain(combo) {
    const c = Math.max(1, Math.floor(Number(combo || 1)));
    const basePoints = 15;
    const comboBonus = c >= 2 ? Math.min(c - 1, 5) * 5 : 0;
    return {
      basePoints,
      comboBonus,
      total: basePoints + comboBonus,
      combo: c,
    };
  }

  /**
   * Pure vault-vs-tumble collision evaluator against a single sheep obstacle.
   * Returns: "none" | "vault" | "bump"
   */
  function evaluateSheepVaultCollision(playerState, sheepObstacle, physics) {
    if (!playerState || !sheepObstacle) return "none";
    const phys = physics || LEAPFROG_PHYSICS;
    const sc = clamp(Number(sheepObstacle.scale || 0.9), 0.55, 1.18);
    const rx = (phys.sheepHitRx || 44) * sc;
    const ry = (phys.sheepHitRy || 22) * sc;
    const dx = Number(playerState.x) - Number(sheepObstacle.x);
    const dy = Number(playerState.y) - Number(sheepObstacle.y);
    const ellDist = Math.hypot(dx / rx, dy / ry);
    if (ellDist > 1.0) return "none";
    if (Number(playerState.z || 0) >= (phys.vaultClearZ || 34)) {
      return "vault";
    }
    return "bump";
  }

  function createLeapfrogSession(opts) {
    const cfg = opts || {};
    const rng = typeof cfg.rng === "function" ? cfg.rng : Math.random;
    const storage = cfg.storage;
    const sound = cfg.sound || null;
    const onHudChange = typeof cfg.onHudChange === "function" ? cfg.onHudChange : null;

    let skinId = normalizeSkinId(cfg.skinId || "pasture");
    let phase = "playing"; // "playing" | "destroyed"
    let elapsed = 0;
    let score = 0;
    let jumps = 0;
    let tumbles = 0;
    let combo = 0;
    let maxCombo = 0;
    let bestScore = getHighScoreRecord(LEAPFROG_GAME_ID, storage).bestScore;
    let isNewBest = false;
    let lastHudSig = "";

    const startX = Number.isFinite(cfg.startX) ? cfg.startX : 1325;
    const startY = Number.isFinite(cfg.startY) ? cfg.startY : 1140;

    const player = {
      x: startX,
      y: startY,
      z: 0,
      vx: 0,
      vy: 0,
      vz: 0,
      dir: "SE",
      facingX: 1,
      facingY: 0,
      gaitPhase: 0,
      moving: false,
      inAir: false,
      tumbleTimer: 0,
      tumbleDuration: LEAPFROG_PHYSICS.tumbleDurationSec,
      tumbleRollDir: 1,
      invulnTimer: 0,
      callout: "",
      calloutTimer: 0,
      calloutAccent: "#2a8c57",
    };

    const keys = { up: false, down: false, left: false, right: false };
    const pointer = { active: false, x: player.x, y: player.y };
    const sheepCooldowns = new Map(); // sheepKey -> remaining cooldown seconds
    const roamingSheep = []; // dynamic moving sheep (real topic sheep + optional temp playful sheep)
    const realSheepMap = new Map(); // topicKey -> sheep object in roamingSheep
    const floatingTexts = [];
    const particles = []; // dust & stars

    // Fallback playful sheep used when real pasture has fewer than LEAPFROG_MIN_SHEEP (0-2) active topic sheep
    const DEFAULT_PRACTICE_SHEEP = [
      { key: "__practice_1", title: "贪玩小羊 A", x: 1080, y: 1220, scale: 0.92, dir: "SE", isPractice: true },
      { key: "__practice_2", title: "贪玩小羊 B", x: 1520, y: 1185, scale: 0.90, dir: "SW", isPractice: true },
      { key: "__practice_3", title: "贪玩小羊 C", x: 1920, y: 1130, scale: 0.82, dir: "SW", isPractice: true },
    ];
    function getPracticeSheepTemplates() {
      const theme = getGameTheme(LEAPFROG_GAME_ID, skinId);
      const cast = getSkinSheepCast(skinId);
      const src = Array.isArray(theme.practiceSheep) && theme.practiceSheep.length
        ? theme.practiceSheep
        : DEFAULT_PRACTICE_SHEEP;
      return src.map((ps, idx) => {
        let sheetKey = undefined;
        let characterName = "";
        if (cast.length) {
          const matched = ps.characterId ? cast.find((c) => c.id === ps.characterId) : cast[idx % cast.length];
          if (matched) {
            sheetKey = matched.sheetKey;
            characterName = matched.name || "";
          }
        }
        return { ...ps, sheetKey, characterName };
      });
    }
    let usingPracticeSheep = false;

    function pickRoamSpeed(state, isTemp) {
      if (isTemp) return 64 + rng() * 24;
      if (state === "working" || state === "attention") return 76 + rng() * 22;
      if (state === "scheduled") return 50 + rng() * 18;
      return 58 + rng() * 22;
    }

    function createRoamingSheepEntry(src, isReal) {
      const safe = resolveArenaPoint(Number(src.x || 1380), Number(src.y || 1160), 26, false);
      const spd = pickRoamSpeed(src.state, !isReal);
      const ang = rng() * Math.PI * 2;
      const vx = Math.cos(ang) * spd * 0.72;
      const vy = Math.sin(ang) * spd * 0.52;
      return {
        key: String(src.key),
        title: String(src.title || src.key || "贪玩小羊"),
        state: src.state || "idle",
        isReal: Boolean(isReal),
        isTemp: !isReal,
        characterId: src.characterId || null,
        characterName: src.characterName || "",
        sheetKey: src.sheetKey || undefined,
        x: safe.x,
        y: safe.y,
        homeX: Number(src.x || safe.x),
        homeY: Number(src.y || safe.y),
        vx,
        vy,
        speed: spd,
        wanderAng: ang,
        turnTimer: 1.8 + rng() * 2.6,
        dir: resolveDir(vx, vy, src.dir || "SE"),
        pose: "trot",
        gaitPhase: rng() * 4,
        phase: Number.isFinite(src.phase) ? src.phase : rng() * Math.PI * 2,
        scale: depthScale(safe.y),
      };
    }

    function syncRoamingSheep(liveList) {
      const hasLiveInput = Array.isArray(liveList);
      if (hasLiveInput) {
        const presentKeys = new Set();
        for (let i = 0; i < liveList.length; i++) {
          const ls = liveList[i];
          if (!ls || !ls.key) continue;
          const k = String(ls.key);
          presentKeys.add(k);
          const existing = realSheepMap.get(k);
          if (existing) {
            existing.title = String(ls.title || k);
            existing.state = ls.state || existing.state;
          } else {
            const entry = createRoamingSheepEntry(ls, true);
            realSheepMap.set(k, entry);
            roamingSheep.push(entry);
          }
        }
        // Remove real sheep that left the meadow
        for (const [k, sObj] of realSheepMap.entries()) {
          if (!presentKeys.has(k)) {
            realSheepMap.delete(k);
            const idx = roamingSheep.indexOf(sObj);
            if (idx >= 0) roamingSheep.splice(idx, 1);
          }
        }
      }

      // Low-sheep fallback (0-2 real sheep): top up to LEAPFROG_MIN_SHEEP with moving temporary playful sheep
      const realCount = realSheepMap.size;
      usingPracticeSheep = realCount === 0;
      const desiredTemp = Math.max(0, LEAPFROG_MIN_SHEEP - realCount);
      const currentTemp = roamingSheep.filter((s) => s.isTemp);
      if (currentTemp.length > desiredTemp) {
        let toRemove = currentTemp.length - desiredTemp;
        for (let i = roamingSheep.length - 1; i >= 0 && toRemove > 0; i--) {
          if (roamingSheep[i].isTemp) {
            roamingSheep.splice(i, 1);
            toRemove--;
          }
        }
      } else if (currentTemp.length < desiredTemp) {
        const templates = getPracticeSheepTemplates();
        const existingKeys = new Set(roamingSheep.map((s) => s.key));
        for (let i = 0; i < templates.length && roamingSheep.filter((s) => s.isTemp).length < desiredTemp; i++) {
          const tpl = templates[i];
          if (existingKeys.has(tpl.key)) continue;
          roamingSheep.push(createRoamingSheepEntry(tpl, false));
          existingKeys.add(tpl.key);
        }
      }
    }

    function stepRoamingSheep(dt) {
      const margin = 68;
      for (let i = 0; i < roamingSheep.length; i++) {
        const s = roamingSheep[i];
        s.turnTimer -= dt;
        if (s.turnTimer <= 0) {
          s.wanderAng += (rng() - 0.5) * 1.95;
          s.turnTimer = 2.0 + rng() * 3.0;
        }

        let targetVx = Math.cos(s.wanderAng) * s.speed;
        let targetVy = Math.sin(s.wanderAng) * s.speed * 0.72;

        // Mild inter-sheep separation so sheep stay nicely spaced across the meadow
        for (let j = 0; j < roamingSheep.length; j++) {
          if (i === j) continue;
          const o = roamingSheep[j];
          const dx = s.x - o.x;
          const dy = s.y - o.y;
          const d = Math.hypot(dx, dy);
          if (d < 96 && d > 0.1) {
            const push = (1 - d / 96) * 115;
            targetVx += (dx / d) * push;
            targetVy += (dy / d) * push;
          }
        }

        // Soft boundary steering inside safe meadow bounds
        if (s.x < ARENA_BOUNDS.minX + margin) targetVx += (ARENA_BOUNDS.minX + margin - s.x) * 2.4;
        else if (s.x > ARENA_BOUNDS.maxX - margin) targetVx -= (s.x - (ARENA_BOUNDS.maxX - margin)) * 2.4;
        if (s.y < ARENA_BOUNDS.minY + margin) targetVy += (ARENA_BOUNDS.minY + margin - s.y) * 2.4;
        else if (s.y > ARENA_BOUNDS.maxY - margin) targetVy -= (s.y - (ARENA_BOUNDS.maxY - margin)) * 2.4;

        const blend = 1 - Math.exp(-4.2 * dt);
        s.vx += (targetVx - s.vx) * blend;
        s.vy += (targetVy - s.vy) * blend;

        // Cap speed to natural walking pace
        const spd = Math.hypot(s.vx, s.vy);
        const maxSpd = s.speed * 1.25;
        if (spd > maxSpd) {
          s.vx = (s.vx / spd) * maxSpd;
          s.vy = (s.vy / spd) * maxSpd;
        }

        const predX = s.x + s.vx * dt;
        const predY = s.y + s.vy * dt;
        const nextPos = resolveArenaPoint(predX, predY, 26, false);
        let bounced = false;
        if (Math.abs(nextPos.x - predX) > 0.5) {
          s.vx = -s.vx * 0.85;
          bounced = true;
        }
        if (Math.abs(nextPos.y - predY) > 0.5) {
          s.vy = -s.vy * 0.85;
          bounced = true;
        }
        if (bounced) {
          s.wanderAng = Math.atan2(s.vy, s.vx);
          s.turnTimer = 1.4 + rng() * 1.8;
        }
        s.x = nextPos.x;
        s.y = nextPos.y;
        s.scale = depthScale(s.y);

        const actualSpd = Math.hypot(s.vx, s.vy);
        s.pose = actualSpd > 10 ? "trot" : "graze";
        if (actualSpd > 6) {
          s.dir = resolveDir(s.vx, s.vy, s.dir);
          s.gaitPhase = (s.gaitPhase + dt * clamp(actualSpd / 24, 3.2, 8.5)) % 4;
        }
      }
    }

    function getSheepOverride(topicKey) {
      if (phase === "destroyed" || !topicKey) return null;
      const s = realSheepMap.get(String(topicKey));
      if (!s) return null;
      return {
        hidden: false,
        x: s.x,
        y: s.y,
        dir: s.dir,
        pose: s.pose,
        gaitPhase: s.gaitPhase,
        hopY: 0,
      };
    }

    function resolveDir(vx, vy, prev) {
      if (global.ColliePastureCreatures && typeof global.ColliePastureCreatures.resolveDirection === "function") {
        return global.ColliePastureCreatures.resolveDirection(vx, vy, prev);
      }
      const spd = Math.hypot(vx, vy);
      if (spd < 2.5) return prev || "SE";
      const isRight = Math.abs(vx) > 3.5 ? vx >= 0 : (!prev || prev === "SE" || prev === "NE");
      const isFront = vy < -4.0 ? false : (vy > 2.2 ? true : (!prev || prev === "SE" || prev === "SW"));
      return isFront ? (isRight ? "SE" : "SW") : (isRight ? "NE" : "NW");
    }

    function depthScale(y) {
      if (global.ColliePastureLayout && typeof global.ColliePastureLayout.depthScale === "function") {
        return global.ColliePastureLayout.depthScale(y);
      }
      return clamp((Number(y) - 203) / (1211 - 203), 0.50, 1.15);
    }

    function addDustPuff(x, y, count, color) {
      const n = Math.min(8, count || 5);
      for (let i = 0; i < n; i++) {
        const ang = (i / n) * Math.PI * 2 + rng() * 0.5;
        const spd = 28 + rng() * 56;
        particles.push({
          kind: "dust",
          x: x + (rng() - 0.5) * 14,
          y: y + (rng() - 0.5) * 6,
          vx: Math.cos(ang) * spd,
          vy: Math.sin(ang) * spd * 0.45 - 12,
          life: 0,
          maxLife: 0.45 + rng() * 0.25,
          r: 4 + rng() * 3.5,
          color: color || "rgba(232, 224, 200, 0.78)",
        });
      }
      if (particles.length > 72) particles.splice(0, particles.length - 72);
    }

    function addStarBurst(x, y, count, color) {
      const n = Math.min(10, count || 7);
      for (let i = 0; i < n; i++) {
        const ang = (i / n) * Math.PI * 2 + rng() * 0.35;
        const spd = 60 + rng() * 90;
        particles.push({
          kind: "star",
          x,
          y,
          vx: Math.cos(ang) * spd,
          vy: Math.sin(ang) * spd - 40,
          life: 0,
          maxLife: 0.65 + rng() * 0.3,
          r: 5 + rng() * 3.5,
          color: color || "#ffd447",
        });
      }
      if (particles.length > 72) particles.splice(0, particles.length - 72);
    }

    function addFloatingText(x, y, text, optsText) {
      const o = optsText || {};
      let ty = y;
      for (let pass = 0; pass < 3; pass++) {
        let bumped = false;
        for (let i = 0; i < floatingTexts.length; i++) {
          const other = floatingTexts[i];
          if (Math.abs(other.x - x) < 140 && Math.abs(other.y - ty) < 48) {
            ty = other.y - 50;
            bumped = true;
          }
        }
        if (!bumped) break;
      }
      floatingTexts.push({
        x,
        y: Math.max(130, ty),
        vy: o.vy ?? -56,
        text: String(text || ""),
        subtext: String(o.subtext || ""),
        color: o.color || "#ffffff",
        bg: o.bg || "rgba(24, 48, 34, 0.90)",
        life: 0,
        maxLife: o.maxLife || 1.35,
        scale: o.scale || 1.0,
      });
      if (floatingTexts.length > 20) floatingTexts.shift();
    }

    function getHudSnapshot() {
      const theme = getGameTheme(LEAPFROG_GAME_ID, skinId);
      return {
        gameId: LEAPFROG_GAME_ID,
        mode: "overlay",
        skinId,
        phase,
        title: theme.title,
        subtitle: theme.subtitle,
        actionLabel: theme.actionLabel,
        scoreVerb: theme.scoreVerb,
        timeLeft: null,
        timeSec: null,
        score,
        caught: jumps,
        jumps,
        tumbles,
        combo,
        maxCombo,
        wave: null,
        bestScore: Math.max(bestScore, score),
        isNewBest,
        actionReady: !player.inAir && player.tumbleTimer <= 0,
        actionCooldownPct: player.inAir ? 0.5 : (player.tumbleTimer > 0 ? clamp(player.tumbleTimer / player.tumbleDuration, 0, 1) : 0),
        isTumbling: player.tumbleTimer > 0,
        usingPracticeSheep,
      };
    }

    function emitHud(force) {
      if (!onHudChange) return;
      const snap = getHudSnapshot();
      const sig = `${snap.phase}|${snap.score}|${snap.jumps}|${snap.tumbles}|${snap.combo}|${snap.bestScore}|${snap.actionReady ? 1 : 0}|${snap.isTumbling ? 1 : 0}|${snap.skinId}`;
      if (!force && sig === lastHudSig) return;
      lastHudSig = sig;
      onHudChange(snap);
    }

    function triggerAction(targetWx, targetWy) {
      if (phase !== "playing") return { triggered: false, reason: "not_playing" };
      if (player.tumbleTimer > 0) return { triggered: false, reason: "tumbling" };
      if (player.inAir || player.z > 2) return { triggered: false, reason: "in_air" };

      // Aim jump toward click target if provided and far enough
      if (Number.isFinite(targetWx) && Number.isFinite(targetWy)) {
        const dx = targetWx - player.x;
        const dy = targetWy - player.y;
        const d = Math.hypot(dx, dy);
        if (d > 14) {
          player.facingX = dx / d;
          player.facingY = dy / d;
          player.dir = resolveDir(dx, dy, player.dir);
        }
      }

      player.inAir = true;
      player.vz = LEAPFROG_PHYSICS.jumpVz;
      player.z = 1;
      const fMag = Math.hypot(player.facingX, player.facingY) || 1;
      player.vx += (player.facingX / fMag) * LEAPFROG_PHYSICS.jumpBoostSpeed;
      player.vy += (player.facingY / fMag) * LEAPFROG_PHYSICS.jumpBoostSpeed;

      addDustPuff(player.x, player.y + 4, 6);
      triggerSoundEvent(sound, "jump", "playPet", { force: true });
      emitHud(true);
      return { triggered: true, vz: player.vz };
    }

    function triggerTumble(sheepOb) {
      const theme = getGameTheme(LEAPFROG_GAME_ID, skinId);
      tumbles += 1;
      combo = 0;
      player.tumbleTimer = LEAPFROG_PHYSICS.tumbleDurationSec;
      player.invulnTimer = LEAPFROG_PHYSICS.tumbleDurationSec + LEAPFROG_PHYSICS.invulnDurationSec;
      player.inAir = false;
      player.z = 0;
      player.vz = 0;

      // Playful bounce/tumble knockback away from the sheep
      const dx = player.x - (sheepOb ? sheepOb.x : player.x - 10);
      const dy = player.y - (sheepOb ? sheepOb.y : player.y);
      const dist = Math.hypot(dx, dy) || 1;
      player.vx = (dx / dist) * 230;
      player.vy = (dy / dist) * 165;
      player.tumbleRollDir = player.vx >= 0 ? 1 : -1;

      const list = theme.tumbleCallouts || ["哎呀摔倒了！"];
      const picked = list[Math.floor(rng() * list.length) % list.length];
      player.callout = picked;
      player.calloutTimer = 1.45;
      player.calloutAccent = theme.tumbleColor || "#e37e22";

      addDustPuff(player.x, player.y + 4, 8, "rgba(222, 206, 174, 0.85)");
      addFloatingText(player.x, player.y - 150, "扑街摔倒！", {
        subtext: "连击清零 · 晕乎乎~",
        color: "#ffe4b5",
        bg: "rgba(154, 46, 36, 0.90)",
        maxLife: 1.25,
      });

      triggerSoundEvent(sound, "tumble", "playDogBark", { force: true });
      emitHud(true);
    }

    function triggerVaultSuccess(sheepOb) {
      const theme = getGameTheme(LEAPFROG_GAME_ID, skinId);
      combo += 1;
      if (combo > maxCombo) maxCombo = combo;
      jumps += 1;
      const gain = computeLeapfrogScoreGain(combo);
      score += gain.total;
      if (score > bestScore) {
        bestScore = score;
        isNewBest = true;
      }

      // Persist live best score & daily jump tally immediately
      recordHighScore(LEAPFROG_GAME_ID, { score, caught: jumps, maxCombo }, skinId, storage);
      recordDailyProgress({ addJumps: 1, leapfrogScore: score }, storage);

      const list = theme.jumpCallouts || ["跳过去啦！"];
      const picked = list[Math.floor(rng() * list.length) % list.length];
      const sheepLabel = sheepOb && sheepOb.title ? String(sheepOb.title).slice(0, 8) : "小羊";
      const sub = combo >= 2 ? `COMBO ×${combo} · 越过「${sheepLabel}」` : `${picked} · 越过「${sheepLabel}」`;

      const popupY = Math.min(sheepOb.y - 168, player.y - Math.max(player.z, 70) - 118);
      addFloatingText(sheepOb.x, popupY, `+${gain.total} 跃羊！`, {
        subtext: sub,
        color: combo >= 3 ? "#ffe066" : "#ffffff",
        bg: combo >= 3 ? "rgba(214, 96, 24, 0.92)" : "rgba(28, 72, 48, 0.90)",
        scale: combo >= 3 ? 1.12 : 1.0,
        maxLife: 1.4,
      });
      addStarBurst(sheepOb.x, sheepOb.y - 54, 8, "#ffd447");

      triggerSoundEvent(sound, "score", "playSheepBaa", { force: true, combo });
      emitHud(true);
      return { gain, combo, jumps };
    }

    function setKeyState(key, pressed) {
      const k = String(key || "").toLowerCase();
      const val = Boolean(pressed);
      if (k === "w" || k === "arrowup") { keys.up = val; return true; }
      if (k === "s" || k === "arrowdown") { keys.down = val; return true; }
      if (k === "a" || k === "arrowleft") { keys.left = val; return true; }
      if (k === "d" || k === "arrowright") { keys.right = val; return true; }
      return false;
    }

    function setPointerTarget(wx, wy, active) {
      if (Number.isFinite(wx) && Number.isFinite(wy)) {
        pointer.x = wx;
        pointer.y = wy;
      }
      if (active !== undefined) pointer.active = Boolean(active);
    }

    function clearInputs() {
      keys.up = false;
      keys.down = false;
      keys.left = false;
      keys.right = false;
      pointer.active = false;
    }

    function setSkin(nextSkinId) {
      skinId = normalizeSkinId(nextSkinId);
      const templates = getPracticeSheepTemplates();
      const tplByKey = new Map(templates.map((t) => [t.key, t]));
      for (let i = 0; i < roamingSheep.length; i++) {
        const s = roamingSheep[i];
        if (s.isTemp) {
          const tpl = tplByKey.get(s.key) || templates[i % Math.max(1, templates.length)];
          if (tpl) {
            s.characterId = tpl.characterId || null;
            s.characterName = tpl.characterName || "";
            s.sheetKey = tpl.sheetKey || undefined;
          }
        }
      }
      emitHud(true);
      return skinId;
    }

    function step(rawDt, env) {
      if (phase !== "playing") return;
      const dt = clamp(Number(rawDt || 0.016), 0.001, 0.08);
      elapsed += dt;

      if (player.invulnTimer > 0) player.invulnTimer = Math.max(0, player.invulnTimer - dt);
      if (player.calloutTimer > 0) {
        player.calloutTimer = Math.max(0, player.calloutTimer - dt);
        if (player.calloutTimer === 0) player.callout = "";
      }
      for (const [k, rem] of sheepCooldowns.entries()) {
        if (rem - dt <= 0) sheepCooldowns.delete(k);
        else sheepCooldowns.set(k, rem - dt);
      }

      // 1. Player horizontal & vertical jump / tumble kinematics
      if (player.tumbleTimer > 0) {
        player.tumbleTimer = Math.max(0, player.tumbleTimer - dt);
        const tumbleDrag = Math.exp(-5.2 * dt);
        player.vx *= tumbleDrag;
        player.vy *= tumbleDrag;
        const pNext = resolveArenaPoint(player.x + player.vx * dt, player.y + player.vy * dt, 26, false);
        player.x = pNext.x;
        player.y = pNext.y;
        player.moving = false;
      } else {
        const ix = (keys.right ? 1 : 0) - (keys.left ? 1 : 0);
        const iy = (keys.down ? 1 : 0) - (keys.up ? 1 : 0);
        let desiredVx = 0;
        let desiredVy = 0;
        if (ix !== 0 || iy !== 0) {
          const mag = Math.hypot(ix, iy) || 1;
          desiredVx = (ix / mag) * LEAPFROG_PHYSICS.maxSpeed;
          desiredVy = (iy / mag) * LEAPFROG_PHYSICS.maxSpeed;
        } else if (pointer.active) {
          const pdx = pointer.x - player.x;
          const pdy = pointer.y - player.y;
          const pd = Math.hypot(pdx, pdy);
          if (pd > 16) {
            const factor = clamp((pd - 16) / 85, 0.25, 1.0);
            desiredVx = (pdx / pd) * LEAPFROG_PHYSICS.maxSpeed * factor;
            desiredVy = (pdy / pd) * LEAPFROG_PHYSICS.maxSpeed * factor;
          }
        }
        // Slightly gentler steering in mid-air so jump trajectory feels weighty & natural
        const accel = 1 - Math.exp(-(player.inAir ? 5.0 : 13.5) * dt);
        player.vx += (desiredVx - player.vx) * accel;
        player.vy += (desiredVy - player.vy) * accel;

        const pNext = resolveArenaPoint(player.x + player.vx * dt, player.y + player.vy * dt, 26, false);
        player.x = pNext.x;
        player.y = pNext.y;

        const pSpeed = Math.hypot(player.vx, player.vy);
        player.moving = pSpeed > 18;
        if (pSpeed > 14) {
          player.facingX = player.vx / pSpeed;
          player.facingY = player.vy / pSpeed;
          player.dir = resolveDir(player.vx, player.vy, player.dir);
          player.gaitPhase = (player.gaitPhase + dt * clamp(pSpeed / 34, 4.5, 12.5)) % 4;
        }

        // Parabolic vertical jump integration
        if (player.inAir || player.z > 0) {
          player.z += player.vz * dt;
          player.vz -= LEAPFROG_PHYSICS.gravity * dt;
          if (player.z <= 0) {
            player.z = 0;
            player.vz = 0;
            player.inAir = false;
            addDustPuff(player.x, player.y + 4, 5);
          }
        }
      }

      // 2. Sync & step roaming sheep (strictly read-only on env.liveSheep!), then check vault/bump collisions
      if (env && Array.isArray(env.liveSheep)) {
        syncRoamingSheep(env.liveSheep);
      } else if (roamingSheep.length === 0) {
        syncRoamingSheep([]);
      }
      stepRoamingSheep(dt);

      if (player.tumbleTimer <= 0) {
        for (let i = 0; i < roamingSheep.length; i++) {
          const ob = roamingSheep[i];
          if (!ob || !ob.key || sheepCooldowns.has(ob.key)) continue;
          const res = evaluateSheepVaultCollision(player, ob, LEAPFROG_PHYSICS);
          if (res === "vault") {
            sheepCooldowns.set(ob.key, LEAPFROG_PHYSICS.passCooldownSec);
            triggerVaultSuccess(ob);
          } else if (res === "bump" && player.invulnTimer <= 0) {
            sheepCooldowns.set(ob.key, LEAPFROG_PHYSICS.tumbleDurationSec + 0.35);
            triggerTumble(ob);
            break;
          }
        }
      }

      // 3. Step particles & floating popups
      for (let i = particles.length - 1; i >= 0; i--) {
        const pt = particles[i];
        pt.life += dt;
        pt.x += pt.vx * dt;
        pt.y += pt.vy * dt;
        if (pt.kind === "star") pt.vy += 120 * dt;
        else {
          pt.vx *= Math.exp(-3.5 * dt);
          pt.vy *= Math.exp(-3.5 * dt);
        }
        if (pt.life >= pt.maxLife) particles.splice(i, 1);
      }
      for (let i = floatingTexts.length - 1; i >= 0; i--) {
        const f = floatingTexts[i];
        f.life += dt;
        f.y += f.vy * dt;
        f.vy *= Math.exp(-1.9 * dt);
        if (f.life >= f.maxLife) floatingTexts.splice(i, 1);
      }

      emitHud(false);
    }

    function drawSpeechPill(ctx, x, y, text, accent, isNight) {
      if (!text) return;
      ctx.save();
      ctx.font = `700 12.5px ${FONT_SANS}`;
      const tw = ctx.measureText(text).width;
      const bw = tw + 18;
      const bh = 24;
      const bx = x - bw / 2;
      const by = y - bh;
      ctx.fillStyle = isNight ? "rgba(20, 28, 38, 0.90)" : "rgba(255, 253, 246, 0.95)";
      ctx.strokeStyle = accent || "#e0891b";
      ctx.lineWidth = 1.6;
      roundRect(ctx, bx, by, bw, bh, 12);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = isNight ? "#f4f7fb" : "#222923";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(text, x, by + bh / 2 + 0.5);
      ctx.restore();
    }

    function drawDizzyStars(ctx, cx, cy, sc, clk) {
      ctx.save();
      // Soft spiral halo above dizzy head
      ctx.strokeStyle = "rgba(255, 206, 68, 0.82)";
      ctx.lineWidth = 1.8 * sc;
      ctx.beginPath();
      ctx.ellipse(cx, cy, 26 * sc, 8.5 * sc, 0, 0, Math.PI * 2);
      ctx.stroke();

      // 3 orbiting golden stars
      for (let i = 0; i < 3; i++) {
        const ang = clk * 6.4 + (i * Math.PI * 2) / 3;
        const sx = cx + Math.cos(ang) * 28 * sc;
        const sy = cy + Math.sin(ang) * 9.5 * sc;
        const sr = (5.5 + 1.5 * Math.sin(ang)) * sc;
        if (global.ColliePastureCreatures && typeof global.ColliePastureCreatures.drawStarGlyph === "function") {
          global.ColliePastureCreatures.drawStarGlyph(ctx, sx, sy, sr, i === 0 ? "#ffd447" : (i === 1 ? "#ff9f43" : "#fff3a6"), clk * 4 + i, 0.96);
        } else {
          ctx.fillStyle = "#ffd447";
          ctx.beginPath();
          ctx.arc(sx, sy, sr * 0.6, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.restore();
    }

    function renderExtraSheep(ctx, ps, env) {
      if (!ps || !ctx || !env || !env.CreaturesMod || !env.assets) return;
      const { assets, CreaturesMod, wState, animClock } = env;
      const isNight = (wState?.nightAlpha || 0) > 0.5;
      const nightAlpha = Number(wState?.nightAlpha || 0);
      const geom = CreaturesMod.drawTopicSheep(ctx, {
        x: ps.x,
        y: ps.y,
        scale: ps.scale,
        dir: ps.dir,
        pose: ps.pose || "trot",
        gaitFrame: ps.gaitPhase || 0,
        clock: animClock || elapsed,
        phase: ps.phase || 0,
        assets,
        nightAlpha,
        attentionCount: 0,
        showClock: false,
        isSelected: false,
        isHovered: false,
        topicKey: ps.characterId || ps.key,
        sheetKey: ps.sheetKey || undefined,
      });
      const label = ps.characterName || ps.title || "贪玩小羊";
      if (label) {
        const headY = (geom ? geom.topY : ps.y - 78 * ps.scale) - 4;
        ctx.save();
        ctx.font = `700 11px ${FONT_SANS}`;
        const tw = ctx.measureText(label).width;
        const bw = tw + 12;
        const bh = 18;
        const bx = ps.x - bw / 2;
        const by = headY - bh;
        ctx.fillStyle = isNight ? "rgba(16, 26, 40, 0.80)" : "rgba(255, 253, 245, 0.86)";
        ctx.strokeStyle = "rgba(80, 120, 160, 0.45)";
        ctx.lineWidth = 1.2;
        roundRect(ctx, bx, by, bw, bh, 9);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = isNight ? "#eef4fb" : "#1f2e3d";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(label, ps.x, by + bh / 2 + 0.5);
        ctx.restore();
      }
    }

    function renderPracticeSheepIfNeeded() {
      // Handled via Y-depth sorted getExtraSheepRenderItems() + renderExtraSheep()
    }

    function renderPlayer(ctx, env) {
      if (!ctx || !env || !env.CreaturesMod || !env.assets) return;
      const { assets, CreaturesMod, wState, coat, animClock } = env;
      const theme = getGameTheme(LEAPFROG_GAME_ID, skinId);
      const isNight = (wState?.nightAlpha || 0) > 0.5;
      const nightAlpha = Number(wState?.nightAlpha || 0);
      const clk = Number(animClock || elapsed);
      const sc = depthScale(player.y);
      const isTumbling = player.tumbleTimer > 0;
      const isRight = player.dir === "SE" || player.dir === "NE";
      const flipX = isRight ? 1 : -1;

      // 1. Anchored Ground Shadow (shrinks dynamically with jump altitude z so parabola height pops!)
      const altRatio = clamp(player.z / 130, 0, 1);
      const shadowScale = clamp(1 - altRatio * 0.52, 0.44, 1.0);
      const baseRx = (isTumbling ? 50 : 42) * sc * shadowScale;
      const baseRy = (isTumbling ? 14 : 13) * sc * shadowScale;
      if (typeof CreaturesMod.drawContactShadow === "function") {
        CreaturesMod.drawContactShadow(ctx, player.x, player.y - 2 * sc, baseRx, baseRy, nightAlpha);
      }

      // Ground control halo ring (shows jump readiness & height projection on ground!)
      ctx.save();
      ctx.strokeStyle = isTumbling ? theme.tumbleColor : theme.jumpRingColor;
      ctx.globalAlpha = isTumbling ? 0.85 : (player.inAir ? 0.55 : 0.72);
      ctx.lineWidth = isTumbling ? 2.6 : 2.2;
      if (player.inAir) ctx.setLineDash([6, 5]);
      ctx.beginPath();
      ctx.ellipse(player.x, player.y + 2 * sc, 36 * sc * shadowScale, 12 * sc * shadowScale, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();

      // 2. Player Sprite (elevated by z when jumping; cute flop/roll + squash when tumbling!)
      const drawY = player.y - player.z * sc;
      const skinCfg = getSkinConfigForGame(skinId);
      const baseH = Number(theme.playerBaseHeight) || Number(skinCfg?.pet?.baseHeight) || 132;
      const headTopRatio = Number(theme.playerHeadTopRatio) || Number(skinCfg?.pet?.anchorY) || 0.82;
      const spriteSize = baseH * sc;
      const overrideSheet = theme.sprites && theme.sprites.player && assets.getBakedImage
        ? assets.getBakedImage(`game:${LEAPFROG_GAME_ID}:player`, "none", isNight)
        : null;
      const leapPose = isTumbling ? "tumble" : (player.inAir ? "jump" : "stand");
      const petRenderSpec = (global.ColliePastureSprites && typeof global.ColliePastureSprites.resolvePetRenderSpec === "function")
        ? global.ColliePastureSprites.resolvePetRenderSpec(skinId, leapPose)
        : null;
      const isSinglePet = Boolean(
        (petRenderSpec && petRenderSpec.sheetLayout === "single" && petRenderSpec.spriteKey)
        || (skinCfg?.pet?.sheetLayout === "single" && skinCfg?.pet?.sprite)
      );
      let sheet = null;
      let useSingleSprite = false;
      if (overrideSheet) {
        sheet = overrideSheet;
        useSingleSprite = !isSpriteSheet2x4(overrideSheet);
      } else if (isSinglePet && assets.getBakedImage) {
        const singleFilter = (petRenderSpec && petRenderSpec.variant)
          ? "none"
          : (global.ColliePastureSprites
            ? global.ColliePastureSprites.getCoatConfig(coat || "border-collie", skinId).filter
            : "none");
        const pKey = (petRenderSpec && petRenderSpec.spriteKey) || "pet-single";
        const fbKey = (petRenderSpec && petRenderSpec.fallbackSpriteKey) || "pet-single";
        sheet = assets.getBakedImage(pKey, singleFilter, isNight)
          || (fbKey !== pKey ? assets.getBakedImage(fbKey, singleFilter, isNight) : null)
          || (pKey !== "pet-single" ? assets.getBakedImage("pet-single", singleFilter, isNight) : null);
        useSingleSprite = Boolean(sheet);
      } else if (petRenderSpec && petRenderSpec.variant && petRenderSpec.variant.sheetKey && assets.getBakedImage) {
        const coatCfg = global.ColliePastureSprites
          ? global.ColliePastureSprites.getCoatConfig(coat || "border-collie", skinId)
          : { filter: "none" };
        sheet = assets.getBakedImage(petRenderSpec.variant.sheetKey, coatCfg.filter, isNight);
        useSingleSprite = Boolean(sheet) && !isSpriteSheet2x4(sheet);
      } else {
        const sheetObj = assets.getPetSheet ? assets.getPetSheet(coat || "border-collie", isNight) : null;
        sheet = sheetObj ? sheetObj.sheet : null;
      }

      let headTopY = drawY - spriteSize * 0.86;
      if (sheet) {
        const isBack = player.dir === "NE" || player.dir === "NW";
        const row = isTumbling ? 0 : (isBack ? 1 : 0);
        const col = isTumbling
          ? 2
          : (player.inAir ? 1 : (player.moving ? (((Math.floor(player.gaitPhase) % 4) + 4) % 4) : 0));
        const sx = col * 256;
        const sy = row * 256;
        const iw = sheet.naturalWidth || sheet.width || 1;
        const ih = sheet.naturalHeight || sheet.height || 1;
        const singleW = spriteSize * (iw / ih);

        ctx.save();
        if (isTumbling) {
          // Cute tumble / belly-flop curve: tilts sideways ~72deg during faceplant, then hops upright in final 0.28s
          const rem = player.tumbleTimer;
          const dur = player.tumbleDuration;
          const progress = 1 - rem / dur; // 0 -> 1
          let rotRad;
          let sqX = 1.0;
          let sqY = 1.0;
          let flopOffsetY = 0;
          if (progress < 0.18) {
            // Initial trip roll into flop
            const t = progress / 0.18;
            rotRad = player.tumbleRollDir * t * 1.32;
            flopOffsetY = -Math.sin(t * Math.PI) * 14 * sc;
          } else if (progress < 0.78) {
            // Cute faceplant dizzy wiggle on grass
            const wiggle = Math.sin(clk * 18) * 0.07;
            rotRad = player.tumbleRollDir * (1.28 + wiggle);
            sqX = 1.10;
            sqY = 0.86;
            flopOffsetY = 10 * sc;
          } else {
            // Springy stand-up recovery
            const t = (progress - 0.78) / 0.22;
            rotRad = player.tumbleRollDir * (1 - t) * 1.28;
            flopOffsetY = (1 - t) * 10 * sc - Math.sin(t * Math.PI) * 8 * sc;
          }
          ctx.translate(player.x, player.y - 26 * sc + flopOffsetY);
          ctx.rotate(rotRad);
          ctx.scale(flipX * sqX, sqY);
          if (useSingleSprite) {
            ctx.drawImage(sheet, -singleW * 0.50, -spriteSize * 0.68, singleW, spriteSize);
          } else {
            ctx.drawImage(
              sheet,
              sx, sy, 256, 256,
              -spriteSize * 0.50,
              -spriteSize * 0.68,
              spriteSize,
              spriteSize
            );
          }
          headTopY = player.y - 68 * sc;
        } else {
          // Normal running / crisp airborne jump arc with upward/downward pitch tilt!
          const airTilt = player.inAir
            ? clamp(-player.vz / 2200, -0.24, 0.24) * flipX
            : 0;
          const stretchY = player.inAir
            ? (1 + clamp(Math.abs(player.vz) / 3800, 0, 0.08))
            : (1 + Math.sin(clk * 2.4) * 0.015);
          const runBob = (useSingleSprite && !player.inAir && player.moving)
            ? (-Math.abs(Math.sin((player.gaitPhase || 0) * Math.PI * 0.5)) * (Number(skinCfg?.pet?.runBob) || 3.0) * sc)
            : 0;
          ctx.translate(player.x, drawY + runBob);
          if (airTilt) ctx.rotate(airTilt);
          ctx.scale(flipX, stretchY);
          if (useSingleSprite) {
            ctx.drawImage(sheet, -singleW * 0.50, -spriteSize * 0.92, singleW, spriteSize);
          } else {
            ctx.drawImage(
              sheet,
              sx, sy, 256, 256,
              -spriteSize * 0.50,
              -spriteSize * (242 / 256),
              spriteSize,
              spriteSize
            );
          }
          headTopY = drawY + runBob - spriteSize * headTopRatio;
        }
        ctx.restore();
      } else {
        // Fallback through CreaturesMod if sheet not yet decoded
        const geom = CreaturesMod.drawRouterPet(ctx, {
          x: player.x,
          y: drawY,
          scale: sc,
          dir: player.dir,
          pose: player.moving || player.inAir ? "run" : "stand",
          gaitFrame: player.gaitPhase,
          clock: clk,
          coatId: coat || "border-collie",
          assets,
          nightAlpha,
        });
        if (geom) headTopY = geom.topY;
      }

      // 3. Dizzy orbiting stars during tumble!
      if (isTumbling) {
        drawDizzyStars(ctx, player.x, headTopY - 12 * sc, sc, clk);
      }

      // 4. Player speech callout (stumble / hype bubble)
      if (player.callout) {
        drawSpeechPill(ctx, player.x, headTopY - (isTumbling ? 28 * sc : 8), player.callout, player.calloutAccent, isNight);
      }
    }

    function renderForeground(ctx, env) {
      if (!ctx) return;
      const effectsEnabled = env ? env.effectsEnabled : true;
      const clk = Number(env?.animClock || elapsed);
      const CreaturesMod = env?.CreaturesMod || global.ColliePastureCreatures;

      // 1. Dust & celebratory star bursts
      if (effectsEnabled !== false) {
        for (let i = 0; i < particles.length; i++) {
          const pt = particles[i];
          const fade = 1 - clamp(pt.life / pt.maxLife, 0, 1);
          if (pt.kind === "star" && CreaturesMod && typeof CreaturesMod.drawStarGlyph === "function") {
            CreaturesMod.drawStarGlyph(ctx, pt.x, pt.y, pt.r * (0.65 + fade * 0.45), pt.color, clk * 5 + i, fade);
          } else {
            ctx.save();
            ctx.globalAlpha = fade * 0.78;
            ctx.fillStyle = pt.color;
            ctx.beginPath();
            ctx.arc(pt.x, pt.y, pt.r * (0.7 + (1 - fade) * 0.5), 0, Math.PI * 2);
            ctx.fill();
            ctx.restore();
          }
        }
      }

      // 2. Floating score / combo / stumble popups
      for (let i = 0; i < floatingTexts.length; i++) {
        const f = floatingTexts[i];
        const t = clamp(f.life / f.maxLife, 0, 1);
        const alpha = t < 0.14 ? (t / 0.14) : (1 - Math.max(0, (t - 0.56) / 0.44));
        ctx.save();
        ctx.globalAlpha = clamp(alpha, 0, 1);
        ctx.font = `800 ${Math.round(17 * f.scale)}px ${FONT_MONO}`;
        const tw1 = ctx.measureText(f.text).width;
        ctx.font = `650 12px ${FONT_SANS}`;
        const tw2 = f.subtext ? ctx.measureText(f.subtext).width : 0;
        const bw = Math.max(tw1, tw2) + 24;
        const bh = f.subtext ? 44 : 28;
        const bx = clamp(f.x - bw / 2, 120, 1800 - bw);
        const by = f.y - bh / 2;

        ctx.fillStyle = f.bg;
        ctx.strokeStyle = "rgba(255, 255, 255, 0.34)";
        ctx.lineWidth = 1.4;
        roundRect(ctx, bx, by, bw, bh, 12);
        ctx.fill();
        ctx.stroke();

        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.font = `800 ${Math.round(17 * f.scale)}px ${FONT_MONO}`;
        ctx.fillStyle = f.color;
        ctx.fillText(f.text, bx + bw / 2, by + (f.subtext ? 15 : bh / 2));

        if (f.subtext) {
          ctx.font = `650 12px ${FONT_SANS}`;
          ctx.fillStyle = "rgba(255, 252, 242, 0.94)";
          ctx.fillText(f.subtext, bx + bw / 2, by + 33);
        }
        ctx.restore();
      }
    }

    function render(ctx, env) {
      const extras = roamingSheep.filter((s) => !s.isReal);
      for (let i = 0; i < extras.length; i++) {
        renderExtraSheep(ctx, extras[i], env);
      }
      renderPlayer(ctx, env);
      renderForeground(ctx, env);
    }

    function destroy() {
      phase = "destroyed";
      clearInputs();
      roamingSheep.length = 0;
      realSheepMap.clear();
      sheepCooldowns.clear();
      floatingTexts.length = 0;
      particles.length = 0;
    }

    if (Array.isArray(cfg.initialLiveSheep)) {
      syncRoamingSheep(cfg.initialLiveSheep);
    }
    emitHud(true);

    return {
      id: LEAPFROG_GAME_ID,
      mode: "overlay",
      isActive: () => phase !== "destroyed",
      isPlaying: () => phase === "playing",
      getPhase: () => phase,
      getSkinId: () => skinId,
      setSkin,
      step,
      render,
      renderPracticeSheepIfNeeded,
      renderPlayer,
      renderExtraSheep,
      renderForeground,
      getSheepOverride,
      getExtraSheepRenderItems: () => roamingSheep.filter((s) => !s.isReal),
      // Sort airborne player slightly in front so leaping visibly clears over the sheep's back!
      getPlayerRenderY: () => player.y + (player.z > 18 ? 42 : 0),
      setKeyState,
      setPointerTarget,
      triggerAction,
      clearInputs,
      finishRound: () => null,
      getHudSnapshot,
      getState: () => ({
        phase,
        skinId,
        score,
        jumps,
        tumbles,
        combo,
        maxCombo,
        bestScore,
        isNewBest,
        usingPracticeSheep,
        realSheepCount: realSheepMap.size,
        tempSheepCount: roamingSheep.filter((s) => s.isTemp).length,
        player: { ...player },
        sheep: roamingSheep.map((s) => ({ ...s })),
      }),
      // Test/screenshot helper: inspect or position player cleanly without affecting real sheep
      _debugSetPlayer: (patch) => {
        Object.assign(player, patch || {});
      },
      _debugTriggerTumble: (sheepOb) => triggerTumble(sheepOb),
      _debugTriggerVault: (sheepOb) => triggerVaultSuccess(sheepOb),
      destroy,
    };
  }

  /* ---------------- Counting Game ('草原数羊眼力王' — 5-Round Live Pasture Overlay) ---------------- */
  const COUNTING_SKIN_THEMES = Object.freeze({
    pasture: Object.freeze({
      skinId: "pasture",
      supported: true,
      title: "草原数羊眼力王",
      shortTitle: "数羊眼力王",
      subtitle: "5 轮眼力抢答！数清呼啸穿过的奔跑真羊，识破混入队伍的淘气牧犬！",
      decoyLabel: "淘气牧犬",
      decoySprite: "husky",
      decoyAccessory: "sunglasses",
      decoyHint: "戴墨镜的淘气牧犬不计入真羊！",
      answerPrompt: "刚才跑过去几只真羊？（不算淘气牧犬哦！）",
      revealTemplate: "真羊 {trueCount} 只，另混入 {decoyCount} 只{decoyLabel}！",
      roundBannerTemplate: "第 {round} / {total} 轮 · 擦亮眼睛准备数羊！",
      caughtStatLabel: "精准命中",
      actionLabel: "确认提交",
      scoreVerb: "命中",
      accentColor: "#2a8c57",
      decoyAccent: "#e0891b",
      perfectCallout: "PERFECT! 火眼金睛！",
      closeCallout: "只差 1 只！好接近！",
      missCallout: "被淘气牧犬带偏啦，下轮盯紧！",
      showCharacterTags: false,
      verdict: (stats) => {
        const sc = Number(stats?.score || 0);
        const pf = Number(stats?.perfectCount || 0);
        if (pf >= 5 || sc >= 550) return { title: "草原火眼金睛王！", subtitle: "满堂精准命中！无论羊群跑多快、牧犬怎么捣乱都逃不过你的眼睛！" };
        if (sc >= 340) return { title: "草原鹰眼达人！", subtitle: "眼力极其敏锐，成群穿插也能稳稳数清真羊数量！" };
        if (sc >= 160) return { title: "数羊眼力小能手", subtitle: "节奏拿捏得不错！高轮次盯紧折返虚晃与墨镜牧犬，冲刺满分！" };
        return { title: "数着数着快睡着啦…", subtitle: "别被混进队伍的淘气牧犬带偏哦，再试一局练出草原鹰眼！" };
      },
    }),
    shanshui: Object.freeze({
      skinId: "shanshui",
      supported: true,
      title: "水墨数羊识真",
      shortTitle: "水墨数羊",
      subtitle: "五卷水墨眼力试炼！细数掠过山坪的真羊，辨出混迹其间的墨影顽犬！",
      decoyLabel: "墨影顽犬",
      decoySprite: "pet",
      decoyAccessory: "sunglasses",
      decoyHint: "混迹群羊中的墨影顽犬不计入真羊！",
      answerPrompt: "方才掠过几只水墨真羊？（不计墨影顽犬）",
      revealTemplate: "真羊 {trueCount} 只，另混入 {decoyCount} 只{decoyLabel}！",
      roundBannerTemplate: "第 {round} / {total} 卷 · 凝神观羊",
      caughtStatLabel: "精准命中",
      actionLabel: "落笔作答",
      scoreVerb: "明察",
      accentColor: "#2c6e54",
      decoyAccent: "#b8432a",
      perfectCallout: "明察秋毫！",
      closeCallout: "仅差一毫！",
      missCallout: "烟岚难辨，下卷再观！",
      showCharacterTags: false,
      verdict: (stats) => {
        const sc = Number(stats?.score || 0);
        const pf = Number(stats?.perfectCount || 0);
        if (pf >= 5 || sc >= 550) return { title: "丹青火眼宗师", subtitle: "五卷尽中！山水疾驰之间洞若观火，一羊不差！" };
        if (sc >= 340) return { title: "明察秋毫雅士", subtitle: "群羊疾掠而过仍从容辨真，眼力非凡。" };
        if (sc >= 160) return { title: "山坪观羊客", subtitle: "已有几分火候，留意墨影顽犬混迹其间，定可更进一步。" };
        return { title: "雾里看羊未分明", subtitle: "山间烟波浩渺，群羊疾走如风，再来一局细细辨识！" };
      },
    }),
  });

  function evaluateCountingGuess(guess, trueCount, combo, opts) {
    const o = opts || {};
    const g = Math.max(0, Math.floor(Number(guess || 0)));
    const actual = Math.max(0, Math.floor(Number(trueCount || 0)));
    const prevCombo = Math.max(0, Math.floor(Number(combo || 0)));
    const diff = Math.abs(g - actual);
    const timedOut = Boolean(o.timedOut);

    if (diff === 0) {
      const nextCombo = prevCombo + 1;
      const multiplier = 1 + Math.min(nextCombo - 1, 4) * 0.25;
      const points = Math.round(100 * multiplier);
      return {
        guess: g,
        trueCount: actual,
        diff: 0,
        grade: "perfect",
        points,
        basePoints: 100,
        multiplier,
        nextCombo,
        timedOut,
        badgeText: nextCombo >= 2 ? `PERFECT! +${points} (×${multiplier.toFixed(2).replace(/\.00$/, "")})` : `PERFECT! +${points}`,
      };
    }
    if (diff === 1) {
      return {
        guess: g,
        trueCount: actual,
        diff: 1,
        grade: "close",
        points: 40,
        basePoints: 40,
        multiplier: 1,
        nextCombo: 0,
        timedOut,
        badgeText: "差 1 只！+40",
      };
    }
    return {
      guess: g,
      trueCount: actual,
      diff,
      grade: timedOut ? "timeout" : "miss",
      points: 0,
      basePoints: 0,
      multiplier: 1,
      nextCombo: 0,
      timedOut,
      badgeText: timedOut ? `超时 · 差 ${diff} 只 (+0)` : `差了 ${diff} 只 · +0`,
    };
  }

  function generateCountingWave(roundNum, opts) {
    const o = opts || {};
    const r = clamp(Math.floor(Number(roundNum || 1)), 1, COUNTING_TOTAL_ROUNDS);
    const rng = typeof o.rng === "function" ? o.rng : Math.random;
    const cast = Array.isArray(o.cast) ? o.cast : [];

    // Escalating 5-round difficulty table
    const presets = [
      { minTrue: 5,  maxTrue: 7,  minDecoy: 1, maxDecoy: 1, twoWay: false, speedMin: 225, speedMax: 295, burstChance: 0.15, hopChance: 0.22, feintMax: 0, gapMin: 0.34, gapMax: 0.62 },
      { minTrue: 7,  maxTrue: 10, minDecoy: 1, maxDecoy: 2, twoWay: true,  speedMin: 240, speedMax: 345, burstChance: 0.30, hopChance: 0.35, feintMax: 0, gapMin: 0.26, gapMax: 0.54 },
      { minTrue: 9,  maxTrue: 13, minDecoy: 2, maxDecoy: 2, twoWay: true,  speedMin: 260, speedMax: 395, burstChance: 0.44, hopChance: 0.45, feintMax: 1, gapMin: 0.20, gapMax: 0.46 },
      { minTrue: 11, maxTrue: 15, minDecoy: 2, maxDecoy: 3, twoWay: true,  speedMin: 285, speedMax: 445, burstChance: 0.54, hopChance: 0.55, feintMax: 2, gapMin: 0.16, gapMax: 0.40 },
      { minTrue: 13, maxTrue: 18, minDecoy: 2, maxDecoy: 3, twoWay: true,  speedMin: 270, speedMax: 495, burstChance: 0.64, hopChance: 0.65, feintMax: 2, gapMin: 0.13, gapMax: 0.34 },
    ];
    const spec = presets[r - 1] || presets[0];

    const randInt = (lo, hi) => lo + Math.floor(rng() * (hi - lo + 1));
    const trueCount = Number.isFinite(o.forceTrueCount)
      ? Math.max(1, Math.floor(o.forceTrueCount))
      : randInt(spec.minTrue, spec.maxTrue);
    const decoyCount = Number.isFinite(o.forceDecoyCount)
      ? Math.max(0, Math.floor(o.forceDecoyCount))
      : randInt(spec.minDecoy, spec.maxDecoy);

    const total = trueCount + decoyCount;
    const roles = [];
    for (let i = 0; i < trueCount; i++) roles.push(false);
    for (let i = 0; i < decoyCount; i++) roles.push(true);

    // Fisher-Yates shuffle, avoiding placing all decoys at very start/end when total >= 4
    for (let i = roles.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = roles[i];
      roles[i] = roles[j];
      roles[j] = tmp;
    }

    const singleSide = rng() < 0.5 ? 1 : -1;
    const laneYs = [690, 810, 930, 1050, 1170, 1290, 1410];
    let spawnClock = 0.22;
    let feintsLeft = spec.feintMax > 0 ? randInt(1, spec.feintMax) : 0;
    const runners = [];

    for (let i = 0; i < total; i++) {
      const isDecoy = roles[i];
      const side = spec.twoWay ? (rng() < 0.5 ? 1 : -1) : singleSide; // 1 = L->R, -1 = R->L
      const laneIdx = (i + Math.floor(rng() * 3)) % laneYs.length;
      const baseY = clamp(laneYs[laneIdx] + (rng() - 0.5) * 48, 640, 1465);
      const speed = (spec.speedMin + rng() * (spec.speedMax - spec.speedMin)) * WORLD_SCALE;
      const hopAmp = rng() < spec.hopChance ? (18 + rng() * 24) : 0;
      const hopFreq = 3.2 + rng() * 2.4;

      // Occasional feint on higher rounds (brief reverse mid-meadow, then resumes original direction)
      let feintAtX = null;
      let feintDur = 0;
      if (feintsLeft > 0 && !isDecoy && i > 0 && i < total - 1 && rng() < 0.28) {
        feintAtX = (0.375 + rng() * 0.25) * WORLD_W;
        feintDur = 0.42 + rng() * 0.22;
        feintsLeft -= 1;
      }

      const charInfo = (!isDecoy && cast.length > 0) ? cast[i % cast.length] : null;
      const startX = side === 1 ? -120 : (WORLD_W + 120);
      const exitX = side === 1 ? (WORLD_W + 130) : -130;

      runners.push({
        id: `cnt_r${r}_${i + 1}`,
        isDecoy,
        side,
        spawnDelay: Number(spawnClock.toFixed(3)),
        spawned: false,
        finished: false,
        x: startX,
        y: baseY,
        baseY,
        exitX,
        vx: side * speed,
        speed,
        dir: side === 1 ? "SE" : "SW",
        gaitPhase: rng() * 4,
        phase: rng() * Math.PI * 2,
        hopAmp,
        hopFreq,
        hopY: 0,
        feintAtX,
        feintDur,
        feintState: "none", // "none" | "reversing" | "done"
        feintTimer: 0,
        dustTimer: 0.08 + rng() * 0.14,
        characterId: charInfo ? charInfo.id : null,
        characterName: charInfo ? charInfo.name : "",
        sheetKey: charInfo ? charInfo.sheetKey : undefined,
      });

      // Clustered bursts vs staggered cadence
      const isBurst = rng() < spec.burstChance;
      const gap = isBurst
        ? (0.06 + rng() * 0.14)
        : (spec.gapMin + rng() * (spec.gapMax - spec.gapMin));
      spawnClock += gap;
    }

    return {
      round: r,
      trueCount,
      decoyCount,
      totalCount: runners.length,
      twoWay: spec.twoWay,
      runners,
    };
  }

  function createCountingSession(opts) {
    const cfg = opts || {};
    const rng = typeof cfg.rng === "function" ? cfg.rng : Math.random;
    const storage = cfg.storage;
    const sound = cfg.sound || null;
    const totalRounds = Math.max(1, Math.floor(Number(cfg.totalRounds || COUNTING_TOTAL_ROUNDS)));
    const countdownSec = Math.max(0.2, Number(cfg.countdownSec || COUNTING_COUNTDOWN_SEC));
    const answerTimeoutSec = Math.max(3, Number(cfg.answerTimeoutSec || COUNTING_ANSWER_TIMEOUT_SEC));
    const revealDurationSec = Math.max(0.5, Number(cfg.revealDurationSec || COUNTING_REVEAL_DURATION_SEC));
    const onHudChange = typeof cfg.onHudChange === "function" ? cfg.onHudChange : null;
    const onFinish = typeof cfg.onFinish === "function" ? cfg.onFinish : null;

    let skinId = normalizeSkinId(cfg.skinId || "pasture");
    let phase = "countdown"; // "countdown" | "running" | "answering" | "reveal" | "finished" | "destroyed"
    let round = 1;
    let phaseTimer = countdownSec;
    let waveElapsed = 0;
    let elapsed = 0;
    let score = 0;
    let combo = 0;
    let maxCombo = 0;
    let perfectCount = 0;
    let closeCount = 0;
    let guessValue = 0;
    let guessDirty = false;
    let lastReveal = null;
    let isNewBest = false;
    let bestScore = getHighScoreRecord(COUNTING_GAME_ID, storage).bestScore;
    let lastHudSig = "";
    let currentWave = null;
    const roundHistory = [];
    const particles = [];

    function depthScale(y) {
      if (global.ColliePastureLayout && typeof global.ColliePastureLayout.depthScale === "function") {
        return global.ColliePastureLayout.depthScale(y);
      }
      return clamp((Number(y) - 203) / (1211 - 203), 0.50, 1.15);
    }

    function addDustPuff(x, y, count, color) {
      const n = Math.min(5, count || 3);
      for (let i = 0; i < n; i++) {
        const ang = rng() * Math.PI * 2;
        const spd = 22 + rng() * 44;
        particles.push({
          kind: "dust",
          x: x + (rng() - 0.5) * 14,
          y: y + (rng() - 0.5) * 6,
          vx: Math.cos(ang) * spd,
          vy: Math.sin(ang) * spd * 0.4 - 10,
          life: 0,
          maxLife: 0.38 + rng() * 0.22,
          r: 3.5 + rng() * 3,
          color: color || "rgba(235, 228, 206, 0.72)",
        });
      }
      if (particles.length > 84) particles.splice(0, particles.length - 84);
    }

    function addStarBurst(x, y, count, color) {
      const n = Math.min(12, count || 9);
      for (let i = 0; i < n; i++) {
        const ang = (i / n) * Math.PI * 2 + rng() * 0.3;
        const spd = 65 + rng() * 110;
        particles.push({
          kind: "star",
          x,
          y,
          vx: Math.cos(ang) * spd,
          vy: Math.sin(ang) * spd - 45,
          life: 0,
          maxLife: 0.72 + rng() * 0.3,
          r: 5.5 + rng() * 3.5,
          color: color || "#ffd447",
        });
      }
      if (particles.length > 84) particles.splice(0, particles.length - 84);
    }

    function prepareRound(nextRound, forceOpts) {
      round = nextRound;
      const cast = getSkinSheepCast(skinId);
      currentWave = generateCountingWave(round, {
        rng,
        cast,
        ...(forceOpts || {}),
      });
      phase = "countdown";
      phaseTimer = countdownSec;
      waveElapsed = 0;
      guessValue = 0;
      guessDirty = false;
      lastReveal = null;
      emitHud(true);
    }

    function formatRevealLine(theme, trueCount, decoyCount) {
      const tpl = (theme && typeof theme.revealTemplate === "string" && theme.revealTemplate)
        ? theme.revealTemplate
        : "真羊 {trueCount} 只，另混入 {decoyCount} 只{decoyLabel}！";
      const decoyLabel = (theme && theme.decoyLabel) || "淘气牧犬";
      return tpl
        .replace(/\{trueCount\}/g, String(trueCount))
        .replace(/\{decoyCount\}/g, String(decoyCount))
        .replace(/\{decoyLabel\}/g, decoyLabel);
    }

    function getHudSnapshot() {
      const theme = getGameTheme(COUNTING_GAME_ID, skinId);
      const timeSec = (phase === "answering" || phase === "countdown")
        ? Math.max(0, Math.ceil(phaseTimer))
        : null;
      const answerPct = phase === "answering"
        ? clamp(phaseTimer / answerTimeoutSec, 0, 1)
        : (phase === "reveal" ? clamp(phaseTimer / revealDurationSec, 0, 1) : 1);
      return {
        gameId: COUNTING_GAME_ID,
        mode: "overlay",
        skinId,
        phase,
        title: theme.title,
        subtitle: theme.subtitle,
        actionLabel: theme.actionLabel || "确认提交",
        scoreVerb: theme.scoreVerb || "命中",
        decoyLabel: theme.decoyLabel || "淘气牧犬",
        decoyHint: theme.decoyHint || "",
        answerPrompt: theme.answerPrompt || `刚才跑过去几只真羊？（不算${theme.decoyLabel || "干扰角色"}哦！）`,
        round,
        totalRounds,
        roundLabel: `第 ${round} / ${totalRounds} 轮`,
        wave: null,
        timeLeft: phase === "answering" ? phaseTimer : null,
        timeSec,
        answerTimeoutSec,
        answerPct,
        guessValue,
        score,
        caught: perfectCount,
        perfectCount,
        closeCount,
        combo,
        maxCombo,
        bestScore: Math.max(bestScore, score),
        isNewBest,
        actionReady: phase === "answering" || phase === "reveal",
        reveal: lastReveal ? { ...lastReveal } : null,
        isLastRound: round >= totalRounds,
      };
    }

    function emitHud(force) {
      if (!onHudChange) return;
      const snap = getHudSnapshot();
      const sig = `${snap.phase}|${snap.round}|${snap.timeSec}|${snap.guessValue}|${snap.score}|${snap.combo}|${snap.bestScore}|${snap.skinId}|${snap.reveal ? snap.reveal.grade : ""}`;
      if (!force && sig === lastHudSig) return;
      lastHudSig = sig;
      onHudChange(snap);
    }

    function adjustGuess(delta) {
      if (phase !== "answering") return guessValue;
      guessValue = clamp(guessValue + Math.trunc(Number(delta || 0)), 0, 99);
      guessDirty = true;
      emitHud(true);
      return guessValue;
    }

    function setGuess(val) {
      if (phase !== "answering") return guessValue;
      guessValue = clamp(Math.floor(Number(val || 0)), 0, 99);
      guessDirty = true;
      emitHud(true);
      return guessValue;
    }

    function appendGuessDigit(digit) {
      if (phase !== "answering") return guessValue;
      const d = Math.floor(Number(digit));
      if (!Number.isFinite(d) || d < 0 || d > 9) return guessValue;
      if (!guessDirty || guessValue === 0) {
        guessValue = d;
      } else {
        const next = guessValue * 10 + d;
        guessValue = next <= 99 ? next : d;
      }
      guessDirty = true;
      emitHud(true);
      return guessValue;
    }

    function backspaceGuess() {
      if (phase !== "answering") return guessValue;
      guessValue = Math.floor(guessValue / 10);
      guessDirty = true;
      emitHud(true);
      return guessValue;
    }

    function submitAnswer(explicitGuess, submitOpts) {
      if (phase !== "answering" || !currentWave) return null;
      const g = explicitGuess !== undefined ? clamp(Math.floor(Number(explicitGuess || 0)), 0, 99) : guessValue;
      guessValue = g;
      const evalRes = evaluateCountingGuess(g, currentWave.trueCount, combo, submitOpts);
      const theme = getGameTheme(COUNTING_GAME_ID, skinId);

      score += evalRes.points;
      combo = evalRes.nextCombo;
      if (combo > maxCombo) maxCombo = combo;
      if (evalRes.grade === "perfect") perfectCount += 1;
      else if (evalRes.grade === "close") closeCount += 1;

      if (score > bestScore) {
        bestScore = score;
        isNewBest = true;
      }

      const callout = evalRes.grade === "perfect"
        ? (theme.perfectCallout || "PERFECT! 火眼金睛！")
        : (evalRes.grade === "close"
          ? (theme.closeCallout || "只差 1 只！好接近！")
          : (theme.missCallout || "差了一点点，下轮盯紧！"));

      lastReveal = {
        round,
        totalRounds,
        guess: evalRes.guess,
        trueCount: currentWave.trueCount,
        decoyCount: currentWave.decoyCount,
        decoyLabel: theme.decoyLabel || "淘气牧犬",
        diff: evalRes.diff,
        grade: evalRes.grade,
        points: evalRes.points,
        multiplier: evalRes.multiplier,
        combo,
        timedOut: evalRes.timedOut,
        badgeText: evalRes.badgeText,
        callout,
        revealLine: formatRevealLine(theme, currentWave.trueCount, currentWave.decoyCount),
      };
      roundHistory.push({ ...lastReveal });
      recordDailyProgress({ addCountingRounds: 1, countingScore: score }, storage);

      phase = "reveal";
      phaseTimer = revealDurationSec;

      if (evalRes.grade === "perfect") {
        addStarBurst(WORLD_CENTER_X, Math.round(480 * WORLD_SCALE), 12, "#ffd447");
        triggerSoundEvent(sound, "score", "playSheepBaa", { force: true, combo });
      } else if (evalRes.grade === "close") {
        addStarBurst(WORLD_CENTER_X, Math.round(500 * WORLD_SCALE), 6, "#f5a623");
        triggerSoundEvent(sound, "sheep", "playPet", { force: true });
      } else {
        triggerSoundEvent(sound, "tumble", "playDogBark", { force: true });
      }

      emitHud(true);
      return lastReveal;
    }

    function finishGame() {
      if (phase === "finished" || phase === "destroyed") return null;
      phase = "finished";
      const theme = getGameTheme(COUNTING_GAME_ID, skinId);
      const saved = recordHighScore(
        COUNTING_GAME_ID,
        { score, caught: perfectCount, maxCombo },
        skinId,
        storage
      );
      bestScore = saved.record.bestScore;
      isNewBest = saved.isNewBest;
      recordDailyProgress({ countingScore: score }, storage);

      const vFn = typeof theme.verdict === "function" ? theme.verdict : COUNTING_SKIN_THEMES.pasture.verdict;
      const verdict = vFn({ score, caught: perfectCount, perfectCount, closeCount, maxCombo, totalRounds });
      const breakdown = roundHistory
        .map((h) => {
          const mark = h.grade === "perfect" ? "✓" : (h.grade === "close" ? "±1" : "✗");
          return `R${h.round} ${mark}(${h.trueCount})`;
        })
        .join(" · ");

      const summary = {
        gameId: COUNTING_GAME_ID,
        skinId,
        title: theme.title,
        modeSubtitle: `${theme.title} · ${totalRounds} 轮结算`,
        caughtStatLabel: theme.caughtStatLabel || "精准命中",
        caughtDisplay: `${perfectCount} / ${totalRounds} 轮`,
        score,
        caught: perfectCount,
        perfectCount,
        closeCount,
        totalRounds,
        maxCombo,
        bestScore,
        isNewBest,
        prevBest: saved.prevBest,
        verdictTitle: verdict.title,
        verdictSubtitle: verdict.subtitle,
        breakdownText: breakdown,
        roundHistory: roundHistory.map((h) => ({ ...h })),
      };
      emitHud(true);
      if (onFinish) onFinish(summary);
      return summary;
    }

    function advanceFromReveal() {
      if (phase !== "reveal") return false;
      if (round >= totalRounds) {
        finishGame();
        return true;
      }
      prepareRound(round + 1);
      return true;
    }

    function triggerAction() {
      if (phase === "answering") {
        submitAnswer();
        return { triggered: true, action: "submit" };
      }
      if (phase === "reveal") {
        advanceFromReveal();
        return { triggered: true, action: "advance" };
      }
      return { triggered: false };
    }

    function setKeyState(key, pressed) {
      if (!pressed) return false;
      const k = String(key || "");
      if (phase === "answering") {
        if (k === "ArrowUp" || k === "ArrowRight" || k === "+" || k === "=") {
          adjustGuess(1);
          return true;
        }
        if (k === "ArrowDown" || k === "ArrowLeft" || k === "-" || k === "_") {
          adjustGuess(-1);
          return true;
        }
        if (k >= "0" && k <= "9") {
          appendGuessDigit(Number(k));
          return true;
        }
        if (k === "Backspace") {
          backspaceGuess();
          return true;
        }
        if (k === "Enter") {
          submitAnswer();
          return true;
        }
      } else if (phase === "reveal") {
        if (k === "Enter") {
          advanceFromReveal();
          return true;
        }
      }
      return false;
    }

    function setSkin(nextSkinId) {
      skinId = normalizeSkinId(nextSkinId);
      if (currentWave && Array.isArray(currentWave.runners)) {
        const cast = getSkinSheepCast(skinId);
        for (let i = 0; i < currentWave.runners.length; i++) {
          const rn = currentWave.runners[i];
          if (!rn.isDecoy) {
            const c = cast.length > 0 ? cast[i % cast.length] : null;
            rn.characterId = c ? c.id : null;
            rn.characterName = c ? c.name : "";
            rn.sheetKey = c ? c.sheetKey : undefined;
          }
        }
      }
      if (lastReveal) {
        const theme = getGameTheme(COUNTING_GAME_ID, skinId);
        lastReveal.decoyLabel = theme.decoyLabel || "淘气牧犬";
        lastReveal.revealLine = formatRevealLine(theme, lastReveal.trueCount, lastReveal.decoyCount);
      }
      emitHud(true);
      return skinId;
    }

    function step(rawDt) {
      if (phase === "finished" || phase === "destroyed") return;
      const dt = clamp(Number(rawDt || 0.016), 0.001, 0.08);
      elapsed += dt;

      // Step particles
      for (let i = particles.length - 1; i >= 0; i--) {
        const pt = particles[i];
        pt.life += dt;
        pt.x += pt.vx * dt;
        pt.y += pt.vy * dt;
        if (pt.kind === "star") pt.vy += 125 * dt;
        else {
          pt.vx *= Math.exp(-3.4 * dt);
          pt.vy *= Math.exp(-3.4 * dt);
        }
        if (pt.life >= pt.maxLife) particles.splice(i, 1);
      }

      if (phase === "countdown") {
        phaseTimer -= dt;
        if (phaseTimer <= 0) {
          phase = "running";
          phaseTimer = 0;
          waveElapsed = 0;
          emitHud(true);
        } else {
          emitHud(false);
        }
        return;
      }

      if (phase === "running" && currentWave) {
        waveElapsed += dt;
        let allDone = true;
        for (let i = 0; i < currentWave.runners.length; i++) {
          const rn = currentWave.runners[i];
          if (rn.finished) continue;
          allDone = false;
          if (!rn.spawned) {
            if (waveElapsed >= rn.spawnDelay) {
              rn.spawned = true;
            } else {
              continue;
            }
          }

          // Optional feint (brief reverse mid-meadow, then resumes original direction)
          if (rn.feintAtX !== null && rn.feintState === "none") {
            const crossed = rn.side === 1 ? (rn.x >= rn.feintAtX) : (rn.x <= rn.feintAtX);
            if (crossed) {
              rn.feintState = "reversing";
              rn.feintTimer = rn.feintDur;
              rn.vx = -rn.side * rn.speed * 0.72;
              rn.dir = rn.vx >= 0 ? "SE" : "SW";
              addDustPuff(rn.x, rn.y + 4, 4, "rgba(255, 232, 175, 0.85)");
            }
          } else if (rn.feintState === "reversing") {
            rn.feintTimer -= dt;
            if (rn.feintTimer <= 0) {
              rn.feintState = "done";
              rn.vx = rn.side * rn.speed * 1.12;
              rn.dir = rn.vx >= 0 ? "SE" : "SW";
              addDustPuff(rn.x, rn.y + 4, 4, "rgba(255, 232, 175, 0.85)");
            }
          }

          rn.x += rn.vx * dt;
          rn.y = clamp(rn.baseY + Math.sin(waveElapsed * 2.6 + rn.phase) * 9, 505, 922);
          rn.gaitPhase = (rn.gaitPhase + dt * clamp(Math.abs(rn.vx) / 30, 5.5, 14.5)) % 4;

          if (rn.hopAmp > 0) {
            rn.hopY = Math.abs(Math.sin(waveElapsed * rn.hopFreq + rn.phase)) * rn.hopAmp;
          } else {
            rn.hopY = 0;
          }

          rn.dustTimer -= dt;
          if (rn.dustTimer <= 0 && rn.x > 60 && rn.x < 1860) {
            rn.dustTimer = 0.22 + rng() * 0.18;
            addDustPuff(rn.x - (rn.vx >= 0 ? 18 : -18), rn.y + 2, 2);
          }

          const exited = rn.side === 1 ? (rn.x >= rn.exitX) : (rn.x <= rn.exitX);
          if (exited) {
            rn.finished = true;
          }
        }

        if (allDone) {
          phase = "answering";
          phaseTimer = answerTimeoutSec;
          guessValue = 0;
          guessDirty = false;
          emitHud(true);
        }
        return;
      }

      if (phase === "answering") {
        phaseTimer -= dt;
        if (phaseTimer <= 0) {
          phaseTimer = 0;
          submitAnswer(guessValue, { timedOut: true });
        } else {
          emitHud(false);
        }
        return;
      }

      if (phase === "reveal") {
        phaseTimer -= dt;
        if (phaseTimer <= 0) {
          advanceFromReveal();
        }
      }
    }

    function drawDecoyAccessory(ctx, cx, headY, sc, accessory, flipX, isNight) {
      if (!accessory || accessory === "none") return;
      ctx.save();
      if (accessory === "sunglasses") {
        // Cool dark shades with crisp white specular glint right across the eyes
        const gx = cx + flipX * 14 * sc;
        const gy = headY + 42 * sc;
        ctx.fillStyle = "#141920";
        ctx.strokeStyle = "#f6c945";
        ctx.lineWidth = 1.6 * sc;
        roundRect(ctx, gx - 14 * sc, gy - 5 * sc, 12 * sc, 9 * sc, 3 * sc);
        ctx.fill();
        ctx.stroke();
        roundRect(ctx, gx + 1 * sc, gy - 5 * sc, 12 * sc, 9 * sc, 3 * sc);
        ctx.fill();
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(gx - 2 * sc, gy - 1 * sc);
        ctx.lineTo(gx + 1 * sc, gy - 1 * sc);
        ctx.stroke();
        // Specular gleam
        ctx.strokeStyle = "rgba(255,255,255,0.85)";
        ctx.lineWidth = 1.3 * sc;
        ctx.beginPath();
        ctx.moveTo(gx - 11 * sc, gy - 3 * sc);
        ctx.lineTo(gx - 7 * sc, gy + 1 * sc);
        ctx.moveTo(gx + 4 * sc, gy - 3 * sc);
        ctx.lineTo(gx + 8 * sc, gy + 1 * sc);
        ctx.stroke();
      } else if (accessory === "disguise") {
        // Fluffy wool-cloud disguise hat perched cheekily on top of the decoy!
        const hx = cx;
        const hy = headY + 4 * sc;
        ctx.fillStyle = isNight ? "#e4ebf5" : "#ffffff";
        ctx.strokeStyle = isNight ? "#8aa4c4" : "#b8c7d4";
        ctx.lineWidth = 1.6 * sc;
        ctx.beginPath();
        ctx.arc(hx - 12 * sc, hy, 9 * sc, 0, Math.PI * 2);
        ctx.arc(hx, hy - 5 * sc, 11.5 * sc, 0, Math.PI * 2);
        ctx.arc(hx + 12 * sc, hy, 9 * sc, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      ctx.restore();
    }

    function renderExtraSheep(ctx, rn, env) {
      if (!rn || !ctx || !env || !env.CreaturesMod || !env.assets) return;
      const { assets, CreaturesMod, wState, animClock } = env;
      const isNight = (wState?.nightAlpha || 0) > 0.5;
      const nightAlpha = Number(wState?.nightAlpha || 0);
      const clk = Number(animClock || elapsed);
      const sc = depthScale(rn.y);

      if (!rn.isDecoy) {
        CreaturesMod.drawTopicSheep(ctx, {
          x: rn.x,
          y: rn.y,
          scale: sc,
          dir: rn.dir,
          pose: "trot",
          gaitFrame: rn.gaitPhase,
          hopY: rn.hopY || 0,
          clock: clk,
          phase: rn.phase,
          assets,
          nightAlpha,
          attentionCount: 0,
          showClock: false,
          isSelected: false,
          isHovered: false,
          topicKey: rn.characterId || rn.id,
          sheetKey: rn.sheetKey || undefined,
        });
        return;
      }

      // Decoy runner (data-driven via skin.json games.counting: decoySprite / decoyAccessory)
      const theme = getGameTheme(COUNTING_GAME_ID, skinId);
      const flipX = rn.vx >= 0 ? 1 : -1;
      const drawY = rn.y - (rn.hopY || 0) * sc;
      const skinCfg = getSkinConfigForGame(skinId);
      const baseH = Number(theme.playerBaseHeight) || Number(skinCfg?.pet?.baseHeight) || 134;
      const spriteSize = baseH * sc;

      if (typeof CreaturesMod.drawContactShadow === "function") {
        CreaturesMod.drawContactShadow(ctx, rn.x, rn.y - 2 * sc, 36 * sc, 11 * sc, nightAlpha);
      }

      // Subtle warm amber dashed ring under decoy hooves so observant eyes can spot the trick!
      ctx.save();
      ctx.strokeStyle = theme.decoyAccent || "#e0891b";
      ctx.globalAlpha = 0.72;
      ctx.lineWidth = 2.0;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.ellipse(rn.x, rn.y + 2 * sc, 32 * sc, 10 * sc, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();

      const customDecoy = theme.sprites && theme.sprites.decoy && assets.getBakedImage
        ? assets.getBakedImage(`game:${COUNTING_GAME_ID}:decoy`, "none", isNight)
        : null;
      const coatKey = theme.decoySprite === "husky" ? "husky" : "border-collie";
      const decoyPetSpec = (global.ColliePastureSprites && typeof global.ColliePastureSprites.resolvePetRenderSpec === "function")
        ? global.ColliePastureSprites.resolvePetRenderSpec(skinId, "run")
        : null;
      const isSinglePetDecoy = Boolean(
        theme.decoySprite !== "husky" && (
          (decoyPetSpec && decoyPetSpec.sheetLayout === "single" && decoyPetSpec.spriteKey)
          || (skinCfg?.pet?.sheetLayout === "single" && skinCfg?.pet?.sprite)
        )
      );
      let sheet = null;
      let useSingleDecoy = false;
      if (customDecoy) {
        sheet = customDecoy;
        useSingleDecoy = !isSpriteSheet2x4(customDecoy);
      } else if (isSinglePetDecoy && assets.getBakedImage) {
        const decoyFilter = (decoyPetSpec && decoyPetSpec.variant)
          ? "none"
          : (global.ColliePastureSprites
            ? global.ColliePastureSprites.getCoatConfig(coatKey, skinId).filter
            : "none");
        const dKey = (decoyPetSpec && decoyPetSpec.spriteKey) || "pet-single";
        sheet = assets.getBakedImage(dKey, decoyFilter, isNight)
          || (dKey !== "pet-single" ? assets.getBakedImage("pet-single", decoyFilter, isNight) : null);
        useSingleDecoy = Boolean(sheet);
      } else {
        const sheetObj = assets.getPetSheet ? assets.getPetSheet(coatKey, isNight) : null;
        sheet = sheetObj ? sheetObj.sheet : null;
      }
      const headTopRatio = Number(theme.playerHeadTopRatio) || Number(skinCfg?.pet?.anchorY) || 0.86;
      let headY = drawY - spriteSize * headTopRatio;

      if (sheet) {
        ctx.save();
        if (useSingleDecoy) {
          const iw = sheet.naturalWidth || sheet.width || 1;
          const ih = sheet.naturalHeight || sheet.height || 1;
          const sw = spriteSize * (iw / ih);
          const runBob = -Math.abs(Math.sin((rn.gaitPhase || 0) * Math.PI * 0.5)) * (Number(skinCfg?.pet?.runBob) || 3.0) * sc;
          ctx.translate(rn.x, drawY + runBob);
          ctx.scale(flipX, 1);
          ctx.drawImage(sheet, -sw * 0.50, -spriteSize * 0.92, sw, spriteSize);
          headY = drawY + runBob - spriteSize * headTopRatio;
        } else {
          const col = ((Math.floor(rn.gaitPhase) % 4) + 4) % 4;
          ctx.translate(rn.x, drawY);
          ctx.scale(flipX, 1);
          ctx.drawImage(
            sheet,
            col * 256, 0, 256, 256,
            -spriteSize * 0.50,
            -spriteSize * (242 / 256),
            spriteSize,
            spriteSize
          );
        }
        ctx.restore();
      } else {
        const geom = CreaturesMod.drawRouterPet(ctx, {
          x: rn.x,
          y: drawY,
          scale: sc,
          dir: rn.dir,
          pose: "run",
          gaitFrame: rn.gaitPhase,
          clock: clk,
          coatId: coatKey,
          assets,
          nightAlpha,
        });
        if (geom) headY = geom.topY;
      }

      drawDecoyAccessory(ctx, rn.x, headY, sc, theme.decoyAccessory || "sunglasses", flipX, isNight);
    }

    function renderForeground(ctx, env) {
      if (!ctx) return;
      const theme = getGameTheme(COUNTING_GAME_ID, skinId);
      const isNight = (env?.wState?.nightAlpha || 0) > 0.5;
      const effectsEnabled = env ? env.effectsEnabled : true;
      const clk = Number(env?.animClock || elapsed);
      const CreaturesMod = env?.CreaturesMod || global.ColliePastureCreatures;

      // 1. Dust & celebratory star bursts
      if (effectsEnabled !== false) {
        for (let i = 0; i < particles.length; i++) {
          const pt = particles[i];
          const fade = 1 - clamp(pt.life / pt.maxLife, 0, 1);
          if (pt.kind === "star" && CreaturesMod && typeof CreaturesMod.drawStarGlyph === "function") {
            CreaturesMod.drawStarGlyph(ctx, pt.x, pt.y, pt.r * (0.65 + fade * 0.45), pt.color, clk * 5 + i, fade);
          } else {
            ctx.save();
            ctx.globalAlpha = fade * 0.72;
            ctx.fillStyle = pt.color;
            ctx.beginPath();
            ctx.arc(pt.x, pt.y, pt.r * (0.7 + (1 - fade) * 0.5), 0, Math.PI * 2);
            ctx.fill();
            ctx.restore();
          }
        }
      }

      // 2. Countdown banner before each round's stampede
      if (phase === "countdown") {
        const stepNum = Math.max(1, Math.ceil((phaseTimer / countdownSec) * 3));
        const bannerTpl = (typeof theme.roundBannerTemplate === "string" && theme.roundBannerTemplate)
          ? theme.roundBannerTemplate
          : "第 {round} / {total} 轮 · 擦亮眼睛准备数羊！";
        const bannerText = bannerTpl
          .replace(/\{round\}/g, String(round))
          .replace(/\{total\}/g, String(totalRounds));
        const hintText = theme.decoyHint || `混入队伍的${theme.decoyLabel || "干扰角色"}不计入真羊！`;

        ctx.save();
        const cx = WORLD_CENTER_X;
        const cy = Math.round(365 * WORLD_SCALE);
        const bw = 460;
        const bh = 166;
        ctx.fillStyle = isNight ? "rgba(16, 26, 42, 0.88)" : "rgba(255, 253, 246, 0.94)";
        ctx.strokeStyle = theme.accentColor || "#2a8c57";
        ctx.lineWidth = 2.4;
        roundRect(ctx, cx - bw / 2, cy - bh / 2, bw, bh, 22);
        ctx.fill();
        ctx.stroke();

        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.font = `700 18px ${FONT_SANS}`;
        ctx.fillStyle = isNight ? "#d8e7f8" : "#2b3e34";
        ctx.fillText(bannerText, cx, cy - 48);

        ctx.font = `900 62px ${FONT_MONO}`;
        ctx.fillStyle = theme.accentColor || "#2a8c57";
        ctx.fillText(String(stepNum), cx, cy + 8);

        ctx.font = `650 14px ${FONT_SANS}`;
        ctx.fillStyle = theme.decoyAccent || "#e0891b";
        ctx.fillText(hintText, cx, cy + 58);
        ctx.restore();
      } else if (phase === "running") {
        // Compact non-intrusive banner at upper meadow while stampede crosses
        ctx.save();
        const cx = WORLD_CENTER_X;
        const cy = Math.round(152 * WORLD_SCALE);
        const label = `第 ${round} / ${totalRounds} 轮 · 盯紧奔跑真羊（不算${theme.decoyLabel || "干扰角色"}）`;
        ctx.font = `700 15px ${FONT_SANS}`;
        const tw = ctx.measureText(label).width;
        const bw = tw + 36;
        const bh = 36;
        ctx.fillStyle = isNight ? "rgba(16, 26, 42, 0.80)" : "rgba(255, 253, 246, 0.88)";
        ctx.strokeStyle = isNight ? "rgba(140, 190, 230, 0.36)" : "rgba(42, 140, 87, 0.34)";
        ctx.lineWidth = 1.6;
        roundRect(ctx, cx - bw / 2, cy - bh / 2, bw, bh, 18);
        ctx.fill();
        ctx.stroke();
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillStyle = isNight ? "#edf5ff" : "#1f3227";
        ctx.fillText(label, cx, cy + 0.5);
        ctx.restore();
      }
    }

    function render(ctx, env) {
      const items = getExtraSheepRenderItems();
      items.sort((a, b) => a.y - b.y);
      for (let i = 0; i < items.length; i++) {
        renderExtraSheep(ctx, items[i], env);
      }
      renderForeground(ctx, env);
    }

    function getExtraSheepRenderItems() {
      if (phase !== "running" || !currentWave) return [];
      return currentWave.runners.filter((rn) => rn.spawned && !rn.finished);
    }

    function destroy() {
      phase = "destroyed";
      currentWave = null;
      particles.length = 0;
      roundHistory.length = 0;
      lastReveal = null;
    }

    // Start Round 1 immediately
    prepareRound(1, cfg.initialForceWave);

    return {
      id: COUNTING_GAME_ID,
      mode: "overlay",
      isActive: () => phase !== "destroyed",
      isPlaying: () => phase !== "finished" && phase !== "destroyed",
      getPhase: () => phase,
      getSkinId: () => skinId,
      setSkin,
      step,
      render,
      renderExtraSheep,
      renderForeground,
      getSheepOverride: () => null,
      getExtraSheepRenderItems,
      // Return null so renderer keeps the real Collie peacefully on the meadow!
      getPlayerRenderY: () => null,
      setKeyState,
      setPointerTarget: () => {},
      triggerAction,
      clearInputs: () => {},
      adjustGuess,
      setGuess,
      appendGuessDigit,
      backspaceGuess,
      submitAnswer,
      advanceFromReveal,
      finishRound: finishGame,
      getHudSnapshot,
      getState: () => ({
        phase,
        skinId,
        round,
        totalRounds,
        score,
        combo,
        maxCombo,
        perfectCount,
        closeCount,
        bestScore,
        isNewBest,
        guessValue,
        currentWave: currentWave
          ? {
              round: currentWave.round,
              trueCount: currentWave.trueCount,
              decoyCount: currentWave.decoyCount,
              totalCount: currentWave.totalCount,
              activeRunners: currentWave.runners.filter((rn) => rn.spawned && !rn.finished).length,
            }
          : null,
        lastReveal: lastReveal ? { ...lastReveal } : null,
        roundHistory: roundHistory.map((h) => ({ ...h })),
      }),
      // Test/screenshot helpers
      _debugSkipToRunning: () => {
        if (phase === "countdown") {
          phase = "running";
          phaseTimer = 0;
          waveElapsed = 0;
          emitHud(true);
        }
      },
      _debugSkipToAnswering: () => {
        if (currentWave) {
          for (let i = 0; i < currentWave.runners.length; i++) {
            currentWave.runners[i].spawned = true;
            currentWave.runners[i].finished = true;
          }
          phase = "answering";
          phaseTimer = answerTimeoutSec;
          emitHud(true);
        }
      },
      _debugForceWave: (trueCount, decoyCount) => {
        prepareRound(round, { forceTrueCount: trueCount, forceDecoyCount: decoyCount });
      },
      destroy,
    };
  }

  // Register all 3 games in the extensible registry (all live in-place pasture overlay)
  registerGame({
    id: DEFAULT_GAME_ID,
    mode: "overlay",
    badge: "当前草原直玩 · 60s",
    defaultTitle: "牧羊赶圈",
    description: "60 秒直接在当前草原赶真实话题羊入圈（随当前皮肤主题变化）",
    skinThemes: HERDING_SKIN_THEMES,
    createSession: createHerdingSession,
  });

  registerGame({
    id: LEAPFROG_GAME_ID,
    mode: "overlay",
    badge: "当前草原直玩",
    defaultTitle: "跳山羊",
    description: "保留真实话题羊！助跑起跳越过小羊，撞到会可爱摔倒",
    skinThemes: LEAPFROG_SKIN_THEMES,
    createSession: createLeapfrogSession,
  });

  registerGame({
    id: COUNTING_GAME_ID,
    mode: "overlay",
    badge: "当前草原直玩 · 5 轮",
    defaultTitle: "草原数羊眼力王",
    description: "5 轮眼力抢答！数清呼啸穿过的奔跑真羊，识破混入队伍的干扰角色",
    skinThemes: COUNTING_SKIN_THEMES,
    createSession: createCountingSession,
  });

  const api = Object.freeze({
    DEFAULT_GAME_ID,
    LEAPFROG_GAME_ID,
    COUNTING_GAME_ID,
    COUNTING_TOTAL_ROUNDS,
    COUNTING_COUNTDOWN_SEC,
    COUNTING_ANSWER_TIMEOUT_SEC,
    COUNTING_REVEAL_DURATION_SEC,
    HIGH_SCORE_STORAGE_KEY,
    DAILY_STATS_STORAGE_KEY,
    WELLNESS_THRESHOLDS,
    LEAPFROG_PHYSICS,
    ROUND_DURATION_SEC,
    ACTION_COOLDOWN_SEC,
    COMBO_WINDOW_SEC,
    HERDING_MIN_SHEEP,
    LEAPFROG_MIN_SHEEP,
    PEN_RESPAWN_COOLDOWN_SEC,
    ARENA_BOUNDS,
    GOAL_ZONE,
    SHEEP_TYPES,
    HERDING_SKIN_THEMES,
    LEAPFROG_SKIN_THEMES,
    COUNTING_SKIN_THEMES,
    registerGame,
    listGames,
    resolveGameId,
    getGame,
    getGameTheme,
    isGameSupportedForSkin,
    getSupportedGamesForSkin,
    hasAnySupportedGame,
    getSkinSheepCast,
    computeScoreGain,
    computeLeapfrogScoreGain,
    evaluateSheepVaultCollision,
    evaluateCountingGuess,
    generateCountingWave,
    isInsideGoalZone,
    resolveArenaPoint,
    loadHighScoreStore,
    getHighScoreRecord,
    recordHighScore,
    formatLocalDateKey,
    formatDurationMMSS,
    createEmptyDailyStats,
    loadDailyStats,
    saveDailyStats,
    addDailyPlaytime,
    recordDailyProgress,
    evaluateWellnessReminder,
    createPlaytimeTracker,
    createHerdingSession,
    createLeapfrogSession,
    createCountingSession,
  });

  global.ColliePastureGame = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);

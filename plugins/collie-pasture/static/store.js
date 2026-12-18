/* Collie Pasture — Single SSE store, strict 3-state classifier & M/B token formatter. */
(function (global) {
  "use strict";

  const WORKING_STATUSES = new Set(["starting", "working", "retrying"]);
  const STORAGE_MANUAL_PEN = "collie.pasture.manualPenTopics";
  const STORAGE_MANUAL_MEADOW = "collie.pasture.manualMeadowTopics";
  const STORAGE_MEADOW_RELEASED_AT = "collie.pasture.meadowReleasedAt";
  const STORAGE_AUTO_PEN_IDLE_MS = "collie.pasture.autoPenIdleMs";
  const STORAGE_AUTO_PEN_UNIT = "collie.pasture.autoPenUnit";
  const STORAGE_LAST_READ = "collie.pasture.lastReadAt";
  const STORAGE_LAST_READ_ENTRY = "collie.pasture.lastReadEntryId";
  const STORAGE_UNREAD_DONE = "collie.pasture.unreadFinishedTopics";
  const MAIN_READ_CURSOR_KEY = "collie.chatReadEntryId";
  const MINUTE_MS = 60 * 1000;
  const HOUR_MS = 60 * MINUTE_MS;
  const DAY_MS = 24 * HOUR_MS;
  const DEFAULT_RECENT_IDLE_WINDOW_MS = 6 * HOUR_MS;
  const DEFAULT_AUTO_PEN_IDLE_MS = DEFAULT_RECENT_IDLE_WINDOW_MS;
  const DEFAULT_MAX_INITIAL_RECENT_IDLE = 6;
  const AUTO_PEN_CUSTOM_VALUE = "custom";

  const AUTO_PEN_UNITS = Object.freeze([
    { key: "day",    label: "天",   ms: DAY_MS,    min: 1, max: 365 },
    { key: "hour",   label: "小时", ms: HOUR_MS,   min: 1, max: 8760 },
    { key: "minute", label: "分钟", ms: MINUTE_MS, min: 1, max: 525600 },
  ]);

  const AUTO_PEN_OPTIONS = Object.freeze([
    { value: 0,           label: "不自动" },
    { value: 1 * HOUR_MS, label: "1 小时" },
    { value: 6 * HOUR_MS, label: "6 小时（默认）" },
    { value: 12 * HOUR_MS, label: "12 小时" },
    { value: 1 * DAY_MS,  label: "1 天" },
    { value: 3 * DAY_MS,  label: "3 天" },
    { value: 7 * DAY_MS,  label: "7 天" },
  ]);

  function normalizeAutoPenIdleMs(raw) {
    if (raw === null || raw === undefined || raw === "") return DEFAULT_AUTO_PEN_IDLE_MS;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) return DEFAULT_AUTO_PEN_IDLE_MS;
    if (n === 0) return 0;
    return Math.round(n);
  }

  function isPresetAutoPenMs(ms) {
    const norm = normalizeAutoPenIdleMs(ms);
    return AUTO_PEN_OPTIONS.some((o) => o.value === norm);
  }

  function parseCustomAutoPenInput(rawAmount, unitKey) {
    const unitObj = AUTO_PEN_UNITS.find((u) => u.key === unitKey) || AUTO_PEN_UNITS[0];
    const str = String(rawAmount ?? "").trim();
    if (!/^\d+$/.test(str)) {
      return { ok: false, error: `请输入 ${unitObj.min}~${unitObj.max} 的正整数`, unit: unitObj.key };
    }
    const amount = Number(str);
    if (!Number.isSafeInteger(amount) || amount < unitObj.min) {
      return { ok: false, error: `请输入 ${unitObj.min}~${unitObj.max} 的正整数`, unit: unitObj.key };
    }
    if (amount > unitObj.max) {
      return { ok: false, error: `最大支持 ${unitObj.max} ${unitObj.label}`, unit: unitObj.key };
    }
    return {
      ok: true,
      amount,
      unit: unitObj.key,
      ms: amount * unitObj.ms,
    };
  }

  function decomposeAutoPenDuration(ms, preferredUnit) {
    const norm = normalizeAutoPenIdleMs(ms);
    if (norm <= 0) return { amount: 2, unit: "day" };
    const pref = AUTO_PEN_UNITS.find((u) => u.key === preferredUnit);
    if (pref && norm >= pref.ms && norm % pref.ms === 0) {
      const amt = norm / pref.ms;
      if (amt >= pref.min && amt <= pref.max) {
        return { amount: amt, unit: pref.key };
      }
    }
    if (norm >= DAY_MS && norm % DAY_MS === 0) {
      return { amount: Math.min(365, norm / DAY_MS), unit: "day" };
    }
    if (norm >= HOUR_MS && norm % HOUR_MS === 0) {
      return { amount: Math.min(8760, norm / HOUR_MS), unit: "hour" };
    }
    return { amount: Math.max(1, Math.min(525600, Math.round(norm / MINUTE_MS))), unit: "minute" };
  }

  function formatAutoPenLabel(ms, preferredUnit) {
    const norm = normalizeAutoPenIdleMs(ms);
    if (norm === 0) return "不自动";
    const pref = AUTO_PEN_UNITS.find((u) => u.key === preferredUnit);
    if (pref && norm >= pref.ms && norm % pref.ms === 0) {
      return `${norm / pref.ms} ${pref.label}`;
    }
    const hit = AUTO_PEN_OPTIONS.find((o) => o.value === norm);
    if (hit) return hit.label.replace("（默认）", "");
    if (norm >= DAY_MS && norm % DAY_MS === 0) return `${norm / DAY_MS} 天`;
    if (norm >= HOUR_MS && norm % HOUR_MS === 0) return `${norm / HOUR_MS} 小时`;
    if (norm >= MINUTE_MS && norm % MINUTE_MS === 0) return `${norm / MINUTE_MS} 分钟`;
    if (norm >= DAY_MS) return `${Math.round((norm / DAY_MS) * 10) / 10} 天`;
    if (norm >= HOUR_MS) return `${Math.round((norm / HOUR_MS) * 10) / 10} 小时`;
    return `${Math.max(1, Math.round(norm / MINUTE_MS))} 分钟`;
  }

  function shouldAutoPenIdleTopic(pen, opts) {
    const cfg = opts || {};
    const autoPenMs = normalizeAutoPenIdleMs(cfg.autoPenIdleMs);
    if (autoPenMs <= 0) return false;
    if (!pen || pen.isFreePasture || pen.isTimerOnly) return false;
    if (cfg.openTopicKey && pen.key === cfg.openTopicKey) return false;
    // Strict safety boundary: ONLY stopped/idle topics (never working, attention, scheduled, or with live agents)
    if (pen.state !== "idle") return false;
    if (pen.workingCount > 0 || pen.routerBusy) return false;
    if (pen.attentionTotal > 0 || (pen.attentionCards && pen.attentionCards.length > 0) || pen.attentionAgentCount > 0) return false;
    if (pen.hasWaitingTimer || pen.scheduledAgentCount > 0) return false;
    if (Array.isArray(pen.agents) && pen.agents.length > 0) return false;

    const now = Number(cfg.now || Date.now());
    const latestMs = Number(pen.latestMsgMs || 0);
    const releasedMs = Number(cfg.releasedAtMs || 0);
    const anchorMs = Math.max(latestMs, releasedMs);
    if (anchorMs <= 0) return true;
    return (now - anchorMs) >= autoPenMs;
  }

  function entryIdNum(id) {
    if (!id) return 0;
    if (typeof id === "number") return Number.isFinite(id) && id > 0 ? Math.floor(id) : 0;
    const s = String(id).trim();
    if (!s) return 0;
    if (s.charCodeAt(0) === 101 && s.length > 1) {
      const n = Number(s.slice(1));
      if (Number.isInteger(n) && n > 0) return n;
    }
    return parseInt(s.replace(/^[a-z]+/i, ""), 10) || 0;
  }
  const ENGINE_META = {
    claude: { label: "Claude", color: "#c96a4b", short: "C" },
    codex: { label: "Codex", color: "#3b8c66", short: "X" },
    agy: { label: "Antigravity", color: "#3d7cc4", short: "A" },
    cursor: { label: "Cursor", color: "#5c6bc0", short: "U" },
    traex: { label: "TraeX", color: "#7a638f", short: "T" },
    other: { label: "Agent", color: "#6d767e", short: "G" },
  };

  function list(v) { return Array.isArray(v) ? v : []; }

  function normalizeEngine(kind) {
    const k = String(kind || "").toLowerCase().trim();
    if (!k) return "other";
    if (k.includes("claude")) return "claude";
    if (k.includes("codex")) return "codex";
    if (k === "agy" || k.includes("antigravity") || k.includes("gemini")) return "agy";
    if (k.includes("cursor")) return "cursor";
    if (k.includes("trae")) return "traex";
    return "other";
  }

  function engineMeta(kind) {
    return ENGINE_META[normalizeEngine(kind)] || ENGINE_META.other;
  }

  function formatTokenShort(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return "0";
    if (n >= 1e9) return (n / 1e9).toFixed(2) + "B";
    if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
    if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
    return String(Math.round(n));
  }

  function formatTokenExact(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return "0";
    return Math.round(n).toLocaleString("en-US");
  }

  function formatDuration(sinceIso, nowMs) {
    if (!sinceIso) return "";
    const t = Date.parse(sinceIso);
    if (!Number.isFinite(t)) return "";
    const sec = Math.max(0, Math.floor(((nowMs || Date.now()) - t) / 1000));
    if (sec < 60) return `${sec}s`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr}h${min % 60 ? (min % 60) + "m" : ""}`;
    return `${Math.floor(hr / 24)}d`;
  }

  function formatCountdown(targetIso, nowMs) {
    if (!targetIso) return "";
    const t = Date.parse(targetIso);
    if (!Number.isFinite(t)) return "";
    const sec = Math.floor((t - (nowMs || Date.now())) / 1000);
    if (sec <= 0) return "即将触发";
    if (sec < 60) return `${sec}s`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr}h${min % 60 ? (min % 60) + "m" : ""}`;
    return `${Math.floor(hr / 24)}d${hr % 24 ? (hr % 24) + "h" : ""}`;
  }

  function isBarnWorker(w) {
    if (!w || typeof w !== "object") return true;
    return Boolean(w.hibernating || w.ended || w.stopped || w.status === "gone");
  }

  /**
   * Strict 3-state + 2-rest classifier (never misclassifies ask_silenced blocked as attention).
   * Returns: { state: "attention"|"working"|"scheduled"|"idle"|"barn", silencedBlocked: boolean, reason: string }
   */
  function classifyWorker(w, scheduledWorkerNames, stateAgent) {
    if (isBarnWorker(w)) {
      return { state: "barn", silencedBlocked: false, reason: w?.hibernating ? "已休眠" : "已归仓" };
    }
    const status = String(w.status || "unknown").toLowerCase();
    const silenced = w.ask_silenced === true || (stateAgent && stateAgent.ask_silenced === true);

    if (status === "blocked") {
      if (silenced) {
        return { state: "working", silencedBlocked: true, reason: "自动处理中" };
      }
      return { state: "attention", silencedBlocked: false, reason: "确有弹窗待答" };
    }
    if (status === "error" || status === "failed") {
      return { state: "attention", silencedBlocked: false, reason: status === "failed" ? "启动失败" : "运行异常" };
    }
    if (WORKING_STATUSES.has(status)) {
      return { state: "working", silencedBlocked: false, reason: status === "retrying" ? "重试中" : status === "starting" ? "启动中" : "正在执行" };
    }
    if (status === "waiting" || (scheduledWorkerNames && scheduledWorkerNames.has(w.name))) {
      return { state: "scheduled", silencedBlocked: false, reason: "等待定时" };
    }
    return { state: "idle", silencedBlocked: false, reason: status === "done" ? "刚完工" : "空闲" };
  }

  /**
   * Extract canonical entry ID from a pending item (supports `entry_id`, `entry`, `entry.id`, and `id`).
   */
  function resolvePendingEntryId(item) {
    if (!item || typeof item !== "object") return "";
    const raw = item.entry_id || (typeof item.entry === "string" ? item.entry : item.entry?.id) || item.id || "";
    return String(raw).trim();
  }

  /**
   * Strict pending card classifier:
   *  - --opt & switch cards -> kind: "opt"|"switch", isAttention: true
   *  - --check cards -> kind: "check", isAttention: false, isReview: true (calm slate note, never steals alerts)
   */
  function classifyPending(item, entry) {
    const matchedEntry = entry || (item && typeof item.entry === "object" && item.entry ? item.entry : null);
    const entryId = resolvePendingEntryId(item);
    const hasSwitch = Boolean(matchedEntry && list(matchedEntry.switch_options).length > 0);
    const rawKind = String(item?.kind || "").toLowerCase();
    const isCheck = !hasSwitch && (rawKind === "check" || item?.check === true || matchedEntry?.check === true);
    const kind = hasSwitch ? "switch" : (isCheck ? "check" : "opt");
    const options = list(item?.options).length ? list(item.options) : list(matchedEntry?.options);
    const approvalAction = String(matchedEntry?.approval_action || "");
    const entryText = matchedEntry && typeof matchedEntry.text === "string" ? matchedEntry.text.trim() : "";
    const itemFull = String(item?.full_text || item?.text || "").trim();
    const itemSummary = String(item?.summary || "").trim();
    const hasFullEntry = Boolean(entryText || itemFull);
    const fullText = entryText || itemFull || itemSummary;
    const files = Array.isArray(matchedEntry?.files)
      ? matchedEntry.files
      : (Array.isArray(item?.files) ? item.files : null);
    return {
      id: String(item?.id || entryId),
      entryId: entryId || String(item?.id || ""),
      at: item?.at || matchedEntry?.at || "",
      summary: itemSummary || entryText || itemFull,
      fullText,
      hasFullEntry,
      files,
      topic: String(item?.topic || matchedEntry?.topic || "").trim(),
      options,
      kind,
      isAttention: kind === "opt" || kind === "switch",
      isReview: kind === "check",
      approvalAction,
      externalApproval: Boolean(approvalAction),
      switchOptions: hasSwitch ? list(matchedEntry.switch_options) : [],
      thread: String(matchedEntry?.thread || "chat:main"),
    };
  }

  function extractPrimaryQuota(quotaSnap) {
    const agents = list(quotaSnap?.agents);
    if (!agents.length) return { available: false, windows: [], agents: [] };

    const flatWindows = (ag) => {
      const wins = [];
      for (const pool of list(ag.pools)) {
        for (const w of list(pool.windows)) {
          wins.push({ ...w, group: pool.group || "", agentKind: ag.kind, agentName: ag.name || ag.kind });
        }
      }
      return wins;
    };

    const pickBest = (ag) => {
      const wins = flatWindows(ag);
      const w5h = wins.find(w => /5h|5\s*小时|short/i.test(w.id + " " + w.label) || w.duration_mins === 300) || wins[0] || null;
      const w7d = wins.find(w => w !== w5h && (/7d|7\s*天|week/i.test(w.id + " " + w.label) || w.duration_mins === 10080)) || wins[1] || null;
      return { wins, w5h, w7d };
    };

    const llmproxy = agents.find(a => String(a.kind || "").toLowerCase() === "llmproxy" && flatWindows(a).length > 0);
    const chosen = llmproxy || agents.find(a => flatWindows(a).length > 0) || null;
    if (!chosen) return { available: false, windows: [], agents };

    const { wins, w5h, w7d } = pickBest(chosen);
    const minPct = Math.min(
      w5h ? Number(w5h.remaining_pct) : 100,
      w7d ? Number(w7d.remaining_pct) : 100
    );
    const over = Boolean((w5h && w5h.over) || (w7d && w7d.over));
    const level = (over || minPct < 15) ? "danger" : (minPct <= 30 ? "warn" : "ok");
    return {
      available: true,
      primaryKind: chosen.kind,
      primaryName: chosen.name || chosen.kind,
      w5h,
      w7d,
      minPct,
      over,
      level,
      windows: wins,
      agents,
      updatedAt: quotaSnap?.updated_at || "",
      refreshCooldownSec: Number(quotaSnap?.refresh_cooldown_sec || 0),
    };
  }

  function extractTokenSummary(usageRank, quotaSnap) {
    if (usageRank && usageRank.available) {
      const today = usageRank.today || {};
      const week = usageRank.week || {};
      return {
        source: "usage-rank",
        todayTokens: Number(today.total_tokens || 0),
        todayInput: Number(today.input_tokens || 0),
        todayOutput: Number(today.output_tokens || 0),
        todayCache: Number(today.cache_read_tokens || 0),
        todayPeak: Number(today.peak || 0),
        todayTurns: Number(today.turns || 0),
        weekTokens: Number(week.total_tokens || 0),
        weekInput: Number(week.input_tokens || 0),
        weekOutput: Number(week.output_tokens || 0),
        weekCache: Number(week.cache_read_tokens || 0),
        weekPeak: Number(week.peak || 0),
        workerOkPct: week.worker_ok_pct,
        workerP50Sec: week.worker_p50_sec,
        hourlyTurns: list(usageRank.hourly_turns),
        peakHour: usageRank.peak_hour,
        peakWindow: usageRank.peak_window || "",
        models: list(usageRank.models),
        engines: list(usageRank.engines),
        daily14: list(usageRank.daily_14),
      };
    }
    const tu = quotaSnap?.token_usage || {};
    return {
      source: (tu.today_tokens || tu.week_tokens) ? "hub-quota" : "none",
      todayTokens: Number(tu.today_tokens || 0),
      todayInput: 0, todayOutput: 0, todayCache: 0, todayPeak: 0, todayTurns: 0,
      weekTokens: Number(tu.week_tokens || 0),
      weekInput: 0, weekOutput: 0, weekCache: 0, weekPeak: 0,
      workerOkPct: null, workerP50Sec: null,
      hourlyTurns: new Array(24).fill(0),
      peakHour: null, peakWindow: "",
      models: [], engines: [], daily14: [],
    };
  }

  function identityDisplayName(identitySnap) {
    const custom = String(identitySnap?.assistant_name || "").trim();
    const def = String(identitySnap?.default_name || "").trim();
    return custom || def || "Collie";
  }

  function toStringSet(v) {
    if (v instanceof Set) return v;
    if (Array.isArray(v)) return new Set(v.map((x) => String(x || "")).filter(Boolean));
    return new Set();
  }

  /**
   * Compute full normalized pasture domain model from super + state + quota + usageRank + topicUsage + identity.
   */
  function computePastureModel({
    superSnap,
    stateSnap,
    quotaSnap,
    timersSnap,
    usageRank,
    topicUsage,
    identitySnap,
    resolvedCardIds,
    manualPenTopics,
    manualMeadowTopics,
    meadowReleasedAt,
    autoPenIdleMs,
    openTopicKey,
    lastReadAt,
    lastReadEntryId,
    mainReadCursorId,
    unreadFinishedTopics,
    hydratedTopicEntries,
    hydratedEntriesById,
    initialBaselineMs,
    recentIdleWindowMs,
    maxInitialRecentIdle,
    nowMs,
  }) {
    const now = nowMs || Date.now();
    const superData = superSnap || {};
    const stateData = stateSnap || {};
    const resolvedSet = resolvedCardIds instanceof Set ? resolvedCardIds : null;
    const manualPenSet = toStringSet(manualPenTopics);
    const manualMeadowSet = toStringSet(manualMeadowTopics);
    const releasedAtMap = (meadowReleasedAt && typeof meadowReleasedAt === "object") ? meadowReleasedAt : {};
    const activeOpenTopicKey = String(openTopicKey || "").trim();
    const unreadDoneSet = toStringSet(unreadFinishedTopics);
    const lastReadMap = (lastReadAt && typeof lastReadAt === "object") ? lastReadAt : {};
    const lastReadEntryMap = (lastReadEntryId && typeof lastReadEntryId === "object") ? lastReadEntryId : {};
    const globalReadNum = Math.max(
      entryIdNum(superData.last_read_entry_id),
      entryIdNum(mainReadCursorId)
    );
    const baselineMs = Number(initialBaselineMs || 0);
    const effectiveAutoPenMs = normalizeAutoPenIdleMs(
      autoPenIdleMs !== undefined ? autoPenIdleMs : recentIdleWindowMs
    );
    const recentWindowMs = effectiveAutoPenMs > 0 ? effectiveAutoPenMs : DEFAULT_RECENT_IDLE_WINDOW_MS;
    const maxRecentIdle = Number.isFinite(Number(maxInitialRecentIdle)) ? Number(maxInitialRecentIdle) : DEFAULT_MAX_INITIAL_RECENT_IDLE;

    // Index state agents by pane_id and name for Todo & live ask_silenced enrichment
    const stateByPane = new Map();
    const stateByName = new Map();
    for (const ag of list(stateData.agents)) {
      if (ag.pane_id) stateByPane.set(ag.pane_id, ag);
      if (ag.name) stateByName.set(ag.name, ag);
    }

    // Index entries by id and by topic / root_id for Topic-first conversation view
    // Merge hydrated full entries (from /api/super/topics/view & on-demand /api/super/earlier)
    // BEFORE classifying pending cards so every pending card resolves its complete Markdown body!
    const entryById = new Map();
    const entriesByTopic = new Map();
    const entriesByRoot = new Map();
    const pushEntryTo = (map, k, e) => {
      if (!k) return;
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(e);
    };
    const indexById = (e) => {
      if (!e || typeof e !== "object" || !e.id) return;
      entryById.set(String(e.id).trim(), e);
    };
    if (hydratedEntriesById instanceof Map) {
      for (const e of hydratedEntriesById.values()) indexById(e);
    } else if (hydratedEntriesById && typeof hydratedEntriesById === "object") {
      for (const e of Object.values(hydratedEntriesById)) indexById(e);
    }
    if (hydratedTopicEntries instanceof Map) {
      for (const arr of hydratedTopicEntries.values()) {
        if (Array.isArray(arr)) {
          for (const e of arr) indexById(e);
        }
      }
    }
    for (const e of list(superData.entries)) {
      if (!e) continue;
      indexById(e);
      const et = String(e.topic || "").trim();
      if (et) pushEntryTo(entriesByTopic, et, e);
      const er = String(e.root_id || "").trim();
      if (er) pushEntryTo(entriesByRoot, er, e);
    }

    // Index ALL enabled timers by target worker, topic, and standalone (topicless) timers
    const scheduledWorkerNames = new Set();
    const waitingTimersByTopic = new Map(); // topic -> earliest next_run ISO
    const timerCountByTopic = new Map();    // topic -> count of enabled timers
    const timerPreviewByTopic = new Map();  // topic -> representative timer text
    const topiclessTimers = [];

    const recordTopicTimer = (topicName, nextRun, previewText, countIncrement) => {
      const k = String(topicName || "").trim();
      if (!k) return;
      const prevNext = waitingTimersByTopic.get(k);
      if (nextRun && (!prevNext || (Date.parse(nextRun) || Infinity) < (Date.parse(prevNext) || Infinity))) {
        waitingTimersByTopic.set(k, nextRun);
      } else if (!waitingTimersByTopic.has(k)) {
        waitingTimersByTopic.set(k, nextRun || null);
      }
      if (previewText && !timerPreviewByTopic.has(k)) {
        timerPreviewByTopic.set(k, String(previewText).trim());
      }
      if (countIncrement) {
        timerCountByTopic.set(k, (timerCountByTopic.get(k) || 0) + countIncrement);
      }
    };

    const timersList = list(timersSnap?.timers).filter((t) => t && t.enabled);
    const hasDetailedTimers = timersList.length > 0;
    for (const t of timersList) {
      if (t.target && t.target !== "router") scheduledWorkerNames.add(t.target);
      const tTopic = String(t.topic || "").trim();
      if (tTopic) {
        recordTopicTimer(tTopic, t.next_run || null, t.text || t.spec || "", 1);
      } else {
        topiclessTimers.push(t);
      }
    }
    for (const wt of list(superData.waiting_timers)) {
      if (!wt || !wt.topic) continue;
      const k = String(wt.topic).trim();
      if (!k) continue;
      // Only increment count from waiting_timers if full timersSnap hasn't already counted this topic
      const inc = hasDetailedTimers && timerCountByTopic.has(k) ? 0 : 1;
      recordTopicTimer(k, wt.next_run || null, wt.text || "", inc);
    }

    // Pending cards (filter out optimistically resolved cards immediately so popovers never stall)
    const pendingCards = [];
    const attentionCards = [];
    const reviewCards = [];
    for (const p of list(superData.pending)) {
      const eid = resolvePendingEntryId(p);
      const pid = String(p?.id || eid || "").trim();
      if (resolvedSet && ((pid && resolvedSet.has(pid)) || (eid && resolvedSet.has(eid)))) continue;
      const matchedEntry = (eid && entryById.get(eid)) || (pid && entryById.get(pid)) || null;
      const card = classifyPending(p, matchedEntry);
      pendingCards.push(card);
      if (card.isAttention) attentionCards.push(card);
      else if (card.isReview) reviewCards.push(card);
    }

    // Classify workers into live sheep vs barn archive
    const liveAgents = [];
    const barnAgents = [];
    const seenBarn = new Set();

    for (const w of list(superData.workers)) {
      const stAg = (w.pane_id && stateByPane.get(w.pane_id)) || stateByName.get(w.name) || null;
      const cls = classifyWorker(w, scheduledWorkerNames, stAg);
      const model = w.model || (Array.isArray(w.run) ? w.run[0] : "") || stAg?.model || "";
      const effort = w.effort || (Array.isArray(w.run) ? w.run[1] : "") || stAg?.effort || "";
      const normalized = {
        name: w.name,
        label: w.label || w.name,
        kind: w.kind || "other",
        engineKey: normalizeEngine(w.kind),
        engine: engineMeta(w.kind),
        machine: w.machine || "",
        cwd: w.cwd || stAg?.cwd || "",
        task: w.task || "",
        topic: String(w.topic || "").trim(),
        paneId: w.pane_id || stAg?.pane_id || "",
        status: w.status || "unknown",
        state: cls.state,
        silencedBlocked: cls.silencedBlocked,
        stateLabel: cls.reason,
        askSilenced: Boolean(w.ask_silenced || stAg?.ask_silenced),
        model,
        effort,
        createdAt: w.created_at || "",
        endedAt: w.ended_at || "",
        uptime: formatDuration(w.created_at, now),
        todo: stAg?.todo || null,
        lastReport: w.last_report || "",
        lastError: w.last_error || "",
        retryCount: Number(w.retry_count || 0),
        hibernating: Boolean(w.hibernating),
        ended: Boolean(w.ended),
        stopped: Boolean(w.stopped),
        session: w.session || "",
        clipped: Boolean(w.task_clipped || w.last_report_clipped || w.last_error_clipped || w.note_clipped),
      };
      if (cls.state === "barn") {
        barnAgents.push(normalized);
        seenBarn.add(w.name);
      } else {
        liveAgents.push(normalized);
      }
    }

    // Merge EndedWorkerIndex entries not already in barnAgents
    for (const ew of list(superData.ended_worker_index)) {
      if (!ew || !ew.name || seenBarn.has(ew.name)) continue;
      seenBarn.add(ew.name);
      barnAgents.push({
        name: ew.name,
        label: ew.label || ew.name,
        kind: ew.kind || "other",
        engineKey: normalizeEngine(ew.kind),
        engine: engineMeta(ew.kind),
        machine: ew.machine || "",
        cwd: "",
        task: "",
        topic: String(ew.topic || "").trim(),
        paneId: "",
        status: ew.status || "done",
        state: "barn",
        silencedBlocked: false,
        stateLabel: "已归仓",
        askSilenced: false,
        model: "",
        effort: "",
        createdAt: ew.created_at || "",
        endedAt: ew.ended_at || "",
        uptime: formatDuration(ew.created_at, now),
        todo: null,
        lastReport: "",
        lastError: "",
        retryCount: 0,
        hibernating: false,
        ended: true,
        stopped: false,
        session: ew.session || "",
        clipped: true,
      });
    }
    barnAgents.sort((a, b) => (Date.parse(b.endedAt || b.createdAt || 0) || 0) - (Date.parse(a.endedAt || a.createdAt || 0) || 0));

    // Machines
    const machinesRaw = list(stateData.machines);
    const machines = machinesRaw.length
      ? machinesRaw.map(m => ({
          id: m.local ? "" : m.id,
          rawId: m.id,
          name: m.alias || m.name || (m.local ? "本机 Hub" : m.id),
          local: Boolean(m.local),
          online: m.online !== false,
          os: m.os || "",
          agents: list(m.agents),
        }))
      : [{ id: "", rawId: "local", name: "本机 Hub", local: true, online: true, os: "linux", agents: [] }];

    // Build Topic Pens
    const pinnedSet = new Set(list(superData.pinned_topics));
    const topicMap = new Map();

    const ensurePen = (key, title, meta) => {
      if (!topicMap.has(key)) {
        const tName = title || key;
        const hasTimer = Boolean(meta?.has_waiting_timer || waitingTimersByTopic.has(tName) || waitingTimersByTopic.has(key));
        const tCount = Number(meta?.timerCount || timerCountByTopic.get(tName) || timerCountByTopic.get(key) || (hasTimer ? 1 : 0));
        topicMap.set(key, {
          key,
          title: tName,
          rootId: meta?.root_id || "",
          preview: meta?.preview || timerPreviewByTopic.get(tName) || "",
          latestAt: meta?.latest_at || "",
          pinned: Boolean(meta?.pinned || pinnedSet.has(title) || pinnedSet.has(key)),
          routerBusy: Boolean(meta?.router_busy),
          hasWaitingTimer: hasTimer,
          waitingTimerNextRun: meta?.waiting_timer_next_run || waitingTimersByTopic.get(tName) || waitingTimersByTopic.get(key) || null,
          timerCount: tCount,
          isTimerOnly: Boolean(meta?.isTimerOnly),
          timerId: meta?.timerId || "",
          agents: [],
          attentionCards: [],
          reviewCards: [],
          usage: (topicUsage && meta?.root_id && topicUsage[meta.root_id]) || null,
          isFreePasture: key === "__free__",
        });
      }
      return topicMap.get(key);
    };

    for (const tv of list(superData.topics)) {
      const name = String(tv.topic || tv.title || "").trim();
      if (!name) continue;
      ensurePen(name, name, tv);
    }

    // Ensure EVERY topic with an enabled timer gets a pen even if outside recent superData.topics!
    for (const [tTopic, nextRun] of waitingTimersByTopic.entries()) {
      const pen = ensurePen(tTopic, tTopic, {
        has_waiting_timer: true,
        waiting_timer_next_run: nextRun,
        preview: timerPreviewByTopic.get(tTopic) || "",
        timerCount: timerCountByTopic.get(tTopic) || 1,
      });
      pen.hasWaitingTimer = true;
      if (nextRun && !pen.waitingTimerNextRun) pen.waitingTimerNextRun = nextRun;
      pen.timerCount = Math.max(pen.timerCount || 0, timerCountByTopic.get(tTopic) || 1);
    }

    // Standalone topicless enabled timers appear as sleeping windmill sheep too!
    topiclessTimers.forEach((t, idx) => {
      const key = `__timer__:${t.id || idx}`;
      const rawTitle = String(t.text || t.spec || "定时提醒").replace(/\s+/g, " ").trim();
      ensurePen(key, rawTitle || "定时提醒", {
        has_waiting_timer: true,
        waiting_timer_next_run: t.next_run || null,
        preview: rawTitle,
        timerCount: 1,
        isTimerOnly: true,
        timerId: String(t.id || ""),
      });
    });

    for (const ag of liveAgents) {
      const key = ag.topic || "__free__";
      const pen = ensurePen(key, ag.topic || "自由草坡（未归类）", null);
      pen.agents.push(ag);
    }

    for (const card of pendingCards) {
      const key = card.topic || "__free__";
      const pen = ensurePen(key, card.topic || "自由草坡（未归类）", null);
      if (card.isAttention) pen.attentionCards.push(card);
      else if (card.isReview) pen.reviewCards.push(card);
    }

    // Group barn agents by topic for Topic-first collapsed "执行详情"
    const barnByTopic = new Map();
    for (const bag of barnAgents) {
      const k = bag.topic || "__free__";
      if (!barnByTopic.has(k)) barnByTopic.set(k, []);
      barnByTopic.get(k).push(bag);
    }

    // Separate active pens vs quiet archived topics (Topic-first: 1 sheep = 1 topic)
    const allPens = Array.from(topicMap.values()).map(pen => {
      const workingCount = pen.agents.filter(a => a.state === "working").length;
      const attentionAgentCount = pen.agents.filter(a => a.state === "attention").length;
      const scheduledAgentCount = pen.agents.filter(a => a.state === "scheduled").length;
      const attentionTotal = pen.attentionCards.length + attentionAgentCount;
      const hasActivity = pen.agents.length > 0 || pen.attentionCards.length > 0 || pen.reviewCards.length > 0 || pen.hasWaitingTimer || pen.routerBusy || pen.pinned;

      // Strict 3-state + idle Topic rollup
      let state = "idle";
      let stateLabel = "近期活跃";
      if (attentionTotal > 0) {
        state = "attention";
        stateLabel = pen.attentionCards.length > 0 ? "待你拍板" : "确有问题待答";
      } else if (workingCount > 0 || pen.routerBusy) {
        state = "working";
        stateLabel = "正在执行";
      } else if (pen.hasWaitingTimer || scheduledAgentCount > 0) {
        state = "scheduled";
        stateLabel = "等待定时";
      } else if (pen.reviewCards.length > 0) {
        state = "idle";
        stateLabel = "有待阅便签";
      }

      // Collect topic conversation entries (merge super.entries + hydrated single-topic history, deduplicated, chronological, last 24)
      const seenEntry = new Set();
      const rawEntries = [];
      const pushUniqueEntry = (e) => {
        if (!e) return;
        const eid = e.id || `${e.at}:${e.text}`;
        if (!seenEntry.has(eid)) { seenEntry.add(eid); rawEntries.push(e); }
      };
      for (const e of (entriesByTopic.get(pen.title) || [])) pushUniqueEntry(e);
      if (pen.rootId) {
        const rootE = entryById.get(pen.rootId);
        if (rootE) pushUniqueEntry(rootE);
        for (const e of (entriesByRoot.get(pen.rootId) || [])) pushUniqueEntry(e);
      }
      if (hydratedTopicEntries instanceof Map) {
        const extra = hydratedTopicEntries.get(pen.key) || hydratedTopicEntries.get(pen.title);
        if (Array.isArray(extra)) {
          for (const e of extra) pushUniqueEntry(e);
        }
      }
      rawEntries.sort((a, b) => (Date.parse(a.at || 0) || 0) - (Date.parse(b.at || 0) || 0));
      const topicEntries = rawEntries.slice(-24);

      // Primary engine color (subtle visual accent only — raw worker names stay hidden)
      const leadAgent = pen.agents.find(a => a.state === "attention")
        || pen.agents.find(a => a.state === "working")
        || pen.agents[0]
        || null;
      const primaryEngineKey = leadAgent ? leadAgent.engineKey : "claude";
      const primaryEngine = leadAgent ? leadAgent.engine : ENGINE_META.claude;

      const latestEntry = topicEntries.length ? topicEntries[topicEntries.length - 1] : null;
      const latestSummary = String(
        pen.attentionCards[0]?.fullText
        || pen.attentionCards[0]?.summary
        || (latestEntry && latestEntry.text)
        || pen.preview
        || leadAgent?.todo?.current
        || leadAgent?.task
        || ""
      ).trim();

      let priority = 0;
      if (attentionTotal > 0) priority = 500 + attentionTotal * 10;
      else if (workingCount > 0 || pen.routerBusy) priority = 400 + workingCount * 10;
      else if (pen.hasWaitingTimer || scheduledAgentCount > 0) priority = 300;
      else if (pen.pinned) priority = 200;
      else if (pen.agents.length > 0 || pen.reviewCards.length > 0) priority = 100;

      const topicBarnAgents = barnByTopic.get(pen.key) || [];

      // Unread badge computation: inherits Collie main-app global read_cursor (one-way) + per-topic Pasture cursors
      let latestMsgMs = Date.parse(pen.latestAt || 0) || 0;
      let maxEntryNum = 0;
      for (const e of topicEntries) {
        const t = Date.parse(e.at || 0) || 0;
        if (t > latestMsgMs) latestMsgMs = t;
        const en = entryIdNum(e.id);
        if (en > maxEntryNum) maxEntryNum = en;
      }
      const readAt = Number(lastReadMap[pen.key] || 0);
      const topicReadNum = entryIdNum(lastReadEntryMap[pen.key]);
      const effectiveReadNum = Math.max(globalReadNum, topicReadNum);
      const coveredByMainCursor = globalReadNum > 0 && maxEntryNum > 0 && maxEntryNum <= globalReadNum;
      const isUnreadFinished = !coveredByMainCursor && unreadDoneSet.has(pen.key);

      const unreadEntryIds = [];
      if (!coveredByMainCursor) {
        for (const e of topicEntries) {
          if (String(e.role || "").toLowerCase() === "user") continue;
          const en = entryIdNum(e.id);
          if (en > 0 && effectiveReadNum > 0) {
            if (en > effectiveReadNum) {
              unreadEntryIds.push(String(e.id));
            }
          } else {
            const t = Date.parse(e.at || 0) || 0;
            if ((readAt > 0 && t > readAt) || (readAt === 0 && baselineMs > 0 && t > baselineMs)) {
              unreadEntryIds.push(String(e.id || `${e.at}:${e.text}`));
            }
          }
        }
      }

      let unreadCount = unreadEntryIds.length;
      if (!coveredByMainCursor && unreadCount === 0) {
        if (effectiveReadNum > 0 && maxEntryNum > effectiveReadNum) {
          unreadCount = 1;
        } else if (effectiveReadNum === 0 && readAt > 0 && latestMsgMs > readAt) {
          unreadCount = 1;
        } else if (effectiveReadNum === 0 && readAt === 0 && baselineMs > 0 && latestMsgMs > baselineMs) {
          unreadCount = 1;
        } else if (isUnreadFinished) {
          unreadCount = 1;
        }
        if (unreadCount > 0 && topicEntries.length) {
          const lastNonUser = [...topicEntries].reverse().find((e) => String(e.role || "").toLowerCase() !== "user") || topicEntries[topicEntries.length - 1];
          if (lastNonUser) unreadEntryIds.push(String(lastNonUser.id || `${lastNonUser.at}:${lastNonUser.text}`));
        }
      }

      return {
        ...pen,
        state,
        stateLabel,
        workingCount,
        attentionAgentCount,
        scheduledAgentCount,
        activeAgentCount: pen.agents.length,
        attentionTotal,
        hasActivity,
        priority,
        primaryEngineKey,
        primaryEngine,
        entries: topicEntries,
        barnAgents: topicBarnAgents,
        latestSummary,
        latestMsgMs,
        maxEntryNum,
        unreadEntryIds,
        unreadCount,
        hasUnread: unreadCount > 0,
        inManualPen: manualPenSet.has(pen.key),
        inManualMeadow: manualMeadowSet.has(pen.key),
        timerCountdown: formatCountdown(pen.waitingTimerNextRun, now),
      };
    });

    // Sort topics by urgency/relevance, then recency
    allPens.sort((a, b) => {
      if (a.isFreePasture !== b.isFreePasture) return a.isFreePasture ? 1 : -1;
      if (b.priority !== a.priority) return b.priority - a.priority;
      return (Date.parse(b.latestAt || 0) || 0) - (Date.parse(a.latestAt || 0) || 0);
    });

    // Topic-first meadow vs 羊圈 admission rule:
    // - working & attention ALWAYS stay on meadow (auto-releasing from manualPenTopics so alerts are never missed)
    // - manualPenTopics -> 羊圈 (persisted until user releases or topic re-enters working/attention)
    // - scheduled (active timers), live Agents, or currently open topic popover -> meadow
    // - manualMeadowTopics / completed idle topics: stay on meadow until exceeding configurable autoPenIdleMs (0 = never auto-pen)
    // - First-time idle topics: keep recent active topics (within recentWindowMs, capped at maxRecentIdle) on meadow; ancient history defaults to 羊圈
    const meadowTopics = [];
    const barnTopics = [];
    const autoPennedKeys = [];
    let initialRecentIdleCount = 0;
    for (const pen of allPens) {
      if (pen.isFreePasture && pen.agents.length === 0 && pen.attentionTotal === 0) {
        continue;
      }
      const isForceActive = pen.state === "attention" || pen.state === "working";
      if (isForceActive) {
        meadowTopics.push(pen);
        continue;
      }
      if (manualPenSet.has(pen.key)) {
        barnTopics.push(pen);
        continue;
      }
      const isScheduledOrLive = pen.state === "scheduled" || pen.hasWaitingTimer || pen.agents.length > 0;
      if (isScheduledOrLive || (activeOpenTopicKey && pen.key === activeOpenTopicKey)) {
        meadowTopics.push(pen);
        continue;
      }
      if (manualMeadowSet.has(pen.key) || unreadDoneSet.has(pen.key)) {
        const shouldPen = shouldAutoPenIdleTopic(pen, {
          now,
          autoPenIdleMs: effectiveAutoPenMs,
          openTopicKey: activeOpenTopicKey,
          releasedAtMs: releasedAtMap[pen.key],
        });
        if (shouldPen) {
          autoPennedKeys.push(pen.key);
          barnTopics.push(pen);
        } else {
          meadowTopics.push(pen);
        }
        continue;
      }
      const releasedMs = Number(releasedAtMap[pen.key] || 0);
      const anchorMs = Math.max(pen.latestMsgMs || 0, releasedMs);
      const ageMs = anchorMs > 0 ? Math.max(0, now - anchorMs) : Infinity;
      if ((effectiveAutoPenMs === 0 || ageMs <= recentWindowMs) && initialRecentIdleCount < maxRecentIdle) {
        initialRecentIdleCount++;
        meadowTopics.push(pen);
      } else {
        barnTopics.push(pen);
      }
    }

    const activePens = meadowTopics;
    const quietPens = barnTopics;

    // Strict 3-state HUD counts
    const workingCount = liveAgents.filter(a => a.state === "working").length;
    const attentionAgentCount = liveAgents.filter(a => a.state === "attention").length;
    const scheduledAgentCount = liveAgents.filter(a => a.state === "scheduled").length;
    const enabledTimerTotal = hasDetailedTimers
      ? timersList.length
      : allPens.reduce((sum, p) => sum + (p.hasWaitingTimer ? Math.max(1, p.timerCount || 1) : 0), 0);
    const timersCount = Math.max(Number(superData.timers_count || 0), enabledTimerTotal);

    const counts = {
      working: workingCount,
      workingTopics: allPens.filter(p => p.state === "working").length,
      scheduled: Math.max(scheduledAgentCount, timersCount),
      scheduledAgents: scheduledAgentCount,
      timers: timersCount,
      attention: attentionCards.length + attentionAgentCount,
      attentionCards: attentionCards.length,
      attentionAgents: attentionAgentCount,
      idle: meadowTopics.filter(p => p.state === "idle").length,
      reviewCards: reviewCards.length,
      barn: barnTopics.length,
      barnAgents: Math.max(barnAgents.length, Number(superData.ended_workers_total || 0)),
      barnTopics: barnTopics.length,
      meadowTopics: meadowTopics.length,
      live: liveAgents.length,
    };

    const r = superData.router || {};
    const router = {
      alive: r.alive !== false,
      status: r.status || (r.alive === false ? "offline" : "idle"),
      kind: r.kind || "claude",
      model: r.model || "",
      effort: r.effort || "",
      contextPct: Number(r.context || 0),
      rotateAt: Number(r.rotate_at || 80),
      contextUsed: Number(r.context_used || 0),
      contextWindow: Number(r.context_window || 0),
      handover: Boolean(r.handover),
      dreaming: Boolean(r.dreaming),
      fallbackActive: Boolean(r.fallback_active),
      primaryKind: r.primary_kind || "",
      primaryModel: r.primary_model || "",
      turnKind: r.turn_kind || "",
      queuedRouter: Number(superData.queued_router || 0),
      paused: Boolean(superData.paused),
      error: r.error || null,
    };

    const identity = {
      displayName: identityDisplayName(identitySnap),
      assistantName: String(identitySnap?.assistant_name || "").trim(),
      defaultName: String(identitySnap?.default_name || "").trim() || "Collie",
    };

    return {
      now,
      identity,
      router,
      liveAgents,
      barnAgents,
      meadowTopics,
      barnTopics,
      autoPennedKeys,
      autoPenIdleMs: effectiveAutoPenMs,
      pens: activePens,
      quietPens,
      allPens,
      machines,
      pendingCards,
      attentionCards,
      reviewCards,
      counts,
      quota: extractPrimaryQuota(quotaSnap),
      tokens: extractTokenSummary(usageRank, quotaSnap),
      follow: superData.follow || null,
      recentEntries: list(superData.entries).slice(-8).reverse(),
      tasksSig: superData.tasks_sig || "",
      pinnedTopics: list(superData.pinned_topics),
    };
  }

  /**
   * Live Store manager (browser only, storage injectable for tests)
   */
  function createLiveStore(opts) {
    const cfg = opts || {};
    const storage = cfg.storage !== undefined
      ? cfg.storage
      : (typeof localStorage !== "undefined" ? localStorage : null);

    function loadJsonSet(key) {
      try {
        if (!storage) return new Set();
        const raw = storage.getItem(key);
        if (!raw) return new Set();
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) return new Set(arr.map((x) => String(x || "")).filter(Boolean));
      } catch (_) {}
      return new Set();
    }
    function saveJsonSet(key, setObj) {
      try {
        if (!storage) return;
        storage.setItem(key, JSON.stringify(Array.from(setObj).slice(-200)));
      } catch (_) {}
    }
    function loadJsonMap(key) {
      try {
        if (!storage) return {};
        const raw = storage.getItem(key);
        if (!raw) return {};
        const obj = JSON.parse(raw);
        if (obj && typeof obj === "object" && !Array.isArray(obj)) return obj;
      } catch (_) {}
      return {};
    }
    function saveJsonMap(key, mapObj) {
      try {
        if (!storage) return;
        const entries = Object.entries(mapObj);
        if (entries.length > 240) {
          entries.sort((a, b) => Number(b[1] || 0) - Number(a[1] || 0));
          const trimmed = Object.fromEntries(entries.slice(0, 200));
          storage.setItem(key, JSON.stringify(trimmed));
          return;
        }
        storage.setItem(key, JSON.stringify(mapObj));
      } catch (_) {}
    }

    const manualPenTopics = loadJsonSet(STORAGE_MANUAL_PEN);
    const manualMeadowTopics = loadJsonSet(STORAGE_MANUAL_MEADOW);
    const meadowReleasedAt = loadJsonMap(STORAGE_MEADOW_RELEASED_AT);
    const unreadFinishedTopics = loadJsonSet(STORAGE_UNREAD_DONE);
    const lastReadAt = loadJsonMap(STORAGE_LAST_READ);
    const lastReadEntryId = loadJsonMap(STORAGE_LAST_READ_ENTRY);
    const hydratedTopicEntries = new Map(); // topicKey -> Entry[] (persisted in-memory across SSE ticks)
    const hydratedTopicMeta = new Map();    // topicKey -> { fetchedAtMs, latestAt }
    const hydratedEntriesById = new Map();  // entryId -> Entry (full entries from topics/view & on-demand earlier/entry lookups)
    const initialBaselineMs = Date.now();
    const prevStatesByKey = new Map();
    const nowFn = typeof cfg.now === "function" ? cfg.now : () => Date.now();
    let openTopicKey = "";
    let autoPenIdleMs = DEFAULT_AUTO_PEN_IDLE_MS;
    let autoPenUnit = "day";
    try {
      if (storage) {
        const savedAutoPen = storage.getItem(STORAGE_AUTO_PEN_IDLE_MS);
        if (savedAutoPen !== null && savedAutoPen !== undefined && savedAutoPen !== "") {
          autoPenIdleMs = normalizeAutoPenIdleMs(savedAutoPen);
        }
        const savedUnit = storage.getItem(STORAGE_AUTO_PEN_UNIT);
        if (AUTO_PEN_UNITS.some((u) => u.key === savedUnit)) {
          autoPenUnit = savedUnit;
        }
      }
    } catch (_) {
      autoPenIdleMs = DEFAULT_AUTO_PEN_IDLE_MS;
      autoPenUnit = "day";
    }

    function readMainReadCursorId() {
      try {
        if (!storage) return "";
        const raw = storage.getItem(MAIN_READ_CURSOR_KEY);
        if (!raw) return "";
        try {
          const parsed = JSON.parse(raw);
          if (typeof parsed === "string" || typeof parsed === "number") return String(parsed);
        } catch (_) {}
        return String(raw).trim();
      } catch (_) {
        return "";
      }
    }

    const listeners = new Set();
    const state = {
      connected: false,
      everConnected: false,
      reconnecting: false,
      startedAt: Date.now(),
      lastEventAt: 0,
      latencyMs: null,
      authError: null,
      superSnap: null,
      stateSnap: null,
      quotaSnap: null,
      timersSnap: null,
      usageRank: null,
      identitySnap: null,
      topicUsage: {},
      topicUsageEnabled: false,
      config: { default_view: "topic", usage_rank_enabled: true },
      model: null,
      lastLayoutSig: "",
    };

    const lastRaw = { superSnap: "", stateSnap: "", quotaSnap: "" };
    const optimisticResolved = new Map(); // cardId -> expiresAtMs (15s TTL, pruned when server confirms gone)
    const STORAGE_RESOLVED_CHOICES = "collie.pasture.resolvedChoices";
    const resolvedChoices = new Map(); // cardId -> { state, text, at }
    try {
      const savedRaw = global.sessionStorage ? global.sessionStorage.getItem(STORAGE_RESOLVED_CHOICES) : null;
      if (savedRaw) {
        const parsed = JSON.parse(savedRaw);
        if (parsed && typeof parsed === "object") {
          for (const [k, v] of Object.entries(parsed)) {
            if (k && v && typeof v === "object") {
              resolvedChoices.set(String(k), {
                state: String(v.state || "picked"),
                text: String(v.text || ""),
                at: String(v.at || ""),
              });
            }
          }
        }
      }
    } catch (_) { /* ignore storage errors */ }

    function persistResolvedChoices() {
      try {
        if (!global.sessionStorage) return;
        const entries = Array.from(resolvedChoices.entries()).slice(-64);
        const obj = {};
        for (const [k, v] of entries) obj[k] = v;
        global.sessionStorage.setItem(STORAGE_RESOLVED_CHOICES, JSON.stringify(obj));
      } catch (_) { /* ignore */ }
    }

    let es = null;
    let topicUsageTimer = null;
    let usageRankTimer = null;
    let autoPenTimer = null;
    let initialGraceTimer = null;
    let lastIdentityFetchAt = 0;
    let lastTimersFetchAt = 0;
    let timersFetchFailedAt = 0;

    function activeResolvedSet() {
      if (!optimisticResolved.size) return null;
      const now = Date.now();
      const serverPendingIds = new Set(list(state.superSnap?.pending).map((p) => String(p?.id || "")));
      for (const [id, exp] of optimisticResolved.entries()) {
        if (now >= exp || !serverPendingIds.has(id)) {
          optimisticResolved.delete(id);
        }
      }
      return optimisticResolved.size ? new Set(optimisticResolved.keys()) : null;
    }

    function markCardResolved(cardId, choiceInfo) {
      const id = String(cardId || "").trim();
      if (!id) return;
      optimisticResolved.set(id, Date.now() + 15000);
      if (choiceInfo && typeof choiceInfo === "object") {
        resolvedChoices.set(id, {
          state: String(choiceInfo.state || "picked"),
          text: String(choiceInfo.text || "").trim(),
          at: String(choiceInfo.at || new Date().toISOString()),
        });
        persistResolvedChoices();
      }
      recompute("card-resolved");
    }

    function getResolvedChoice(cardId) {
      const id = String(cardId || "").trim();
      return id ? (resolvedChoices.get(id) || null) : null;
    }

    function getResolvedChoices() {
      return resolvedChoices;
    }

    function sendTopicToPen(topicKey) {
      const k = String(topicKey || "").trim();
      if (!k || k === "__free__") return false;
      manualPenTopics.add(k);
      manualMeadowTopics.delete(k);
      unreadFinishedTopics.delete(k);
      saveJsonSet(STORAGE_MANUAL_PEN, manualPenTopics);
      saveJsonSet(STORAGE_MANUAL_MEADOW, manualMeadowTopics);
      saveJsonSet(STORAGE_UNREAD_DONE, unreadFinishedTopics);
      recompute("manual-pen");
      return true;
    }

    function releaseTopicToMeadow(topicKey, explicitNowMs) {
      const k = String(topicKey || "").trim();
      if (!k || k === "__free__") return false;
      manualPenTopics.delete(k);
      manualMeadowTopics.add(k);
      meadowReleasedAt[k] = Number(explicitNowMs || nowFn());
      saveJsonSet(STORAGE_MANUAL_PEN, manualPenTopics);
      saveJsonSet(STORAGE_MANUAL_MEADOW, manualMeadowTopics);
      saveJsonMap(STORAGE_MEADOW_RELEASED_AT, meadowReleasedAt);
      recompute("manual-meadow");
      return true;
    }

    function getAutoPenIdleMs() {
      return autoPenIdleMs;
    }

    function getAutoPenUnit() {
      return autoPenUnit;
    }

    function setAutoPenIdleMs(nextMs, unitKey) {
      const norm = normalizeAutoPenIdleMs(nextMs);
      autoPenIdleMs = norm;
      if (unitKey && AUTO_PEN_UNITS.some((u) => u.key === unitKey)) {
        autoPenUnit = unitKey;
        try {
          if (storage) storage.setItem(STORAGE_AUTO_PEN_UNIT, autoPenUnit);
        } catch (_) {}
      } else if (isPresetAutoPenMs(norm)) {
        autoPenUnit = "day";
        try {
          if (storage) {
            if (typeof storage.removeItem === "function") storage.removeItem(STORAGE_AUTO_PEN_UNIT);
            else storage.setItem(STORAGE_AUTO_PEN_UNIT, "");
          }
        } catch (_) {}
      }
      try {
        if (storage) storage.setItem(STORAGE_AUTO_PEN_IDLE_MS, String(norm));
      } catch (_) {}
      recompute("auto-pen-setting");
      return norm;
    }

    function setOpenTopicKey(topicKey) {
      const next = String(topicKey || "").trim();
      if (next === openTopicKey) return openTopicKey;
      openTopicKey = next;
      if (state.model) recompute("open-topic-guard");
      return openTopicKey;
    }

    function markTopicRead(topicKey, explicitReadMs) {
      const k = String(topicKey || "").trim();
      if (!k) return false;
      const existingPen = state.model?.allPens?.find((p) => p.key === k);
      const latestMs = existingPen ? Number(existingPen.latestMsgMs || 0) : 0;
      const maxEn = existingPen ? Number(existingPen.maxEntryNum || 0) : 0;
      const ts = Math.max(Number(explicitReadMs || Date.now()), latestMs);
      const prevTs = Number(lastReadAt[k] || 0);
      const prevEn = entryIdNum(lastReadEntryId[k]);
      const hadUnreadDone = unreadFinishedTopics.has(k);
      if (!hadUnreadDone && prevTs >= ts && prevEn >= maxEn && (!existingPen || !existingPen.hasUnread)) {
        return false;
      }
      lastReadAt[k] = ts;
      if (maxEn > prevEn) lastReadEntryId[k] = maxEn;
      unreadFinishedTopics.delete(k);
      saveJsonMap(STORAGE_LAST_READ, lastReadAt);
      saveJsonMap(STORAGE_LAST_READ_ENTRY, lastReadEntryId);
      saveJsonSet(STORAGE_UNREAD_DONE, unreadFinishedTopics);
      recompute("mark-read");
      return true;
    }

    function recordHydratedEntries(entries) {
      if (!Array.isArray(entries) || !entries.length) return 0;
      let added = 0;
      for (const e of entries) {
        if (!e || typeof e !== "object" || !e.id) continue;
        const eid = String(e.id).trim();
        if (!eid) continue;
        hydratedEntriesById.set(eid, e);
        added++;
      }
      while (hydratedEntriesById.size > 240) {
        const firstKey = hydratedEntriesById.keys().next().value;
        hydratedEntriesById.delete(firstKey);
      }
      return added;
    }

    function setHydratedEntries(entries) {
      const added = recordHydratedEntries(entries);
      if (added > 0) recompute("entries-hydrated");
      return added > 0;
    }

    function setHydratedTopicEntries(topicKey, entries, latestAt) {
      const k = String(topicKey || "").trim();
      if (!k) return false;
      // Record ALL returned entries by ID BEFORE slicing so even older pending cards in long topics get full body!
      recordHydratedEntries(entries);
      const arr = Array.isArray(entries) ? entries.slice(-40) : [];
      hydratedTopicEntries.set(k, arr);
      hydratedTopicMeta.set(k, { fetchedAtMs: Date.now(), latestAt: String(latestAt || "") });
      recompute("topic-hydrated");
      return true;
    }

    function needsTopicHydration(topicKey) {
      const k = String(topicKey || "").trim();
      if (!k || k === "__free__") return false;
      const meta = hydratedTopicMeta.get(k);
      if (!meta) return true;
      const pen = state.model?.allPens?.find((p) => p.key === k);
      if (pen && pen.entries.length === 0 && (Date.now() - meta.fetchedAtMs) > 10000) return true;
      if (pen && pen.latestAt && pen.latestAt !== meta.latestAt && (Date.now() - meta.fetchedAtMs) > 5000) return true;
      return false;
    }

    function getPersistenceState() {
      return {
        manualPenTopics: Array.from(manualPenTopics),
        manualMeadowTopics: Array.from(manualMeadowTopics),
        meadowReleasedAt: { ...meadowReleasedAt },
        autoPenIdleMs,
        unreadFinishedTopics: Array.from(unreadFinishedTopics),
        lastReadAt: { ...lastReadAt },
      };
    }

    function layoutSignature(m) {
      if (!m) return "";
      const pSig = m.pens.map(p => `${p.key}:${p.state}:${p.agents.length}:${p.attentionTotal}:${p.hasWaitingTimer ? 1 : 0}:${p.timerCount || 0}:${p.pinned ? 1 : 0}`).join("|");
      const mSig = m.machines.map(x => `${x.id}:${x.online ? 1 : 0}`).join("|");
      return pSig + "#" + mSig;
    }

    function recompute(reason) {
      const nowMs = nowFn();
      const mainReadCursorId = readMainReadCursorId();
      const mainReadNum = Math.max(
        entryIdNum(state.superSnap?.last_read_entry_id),
        entryIdNum(mainReadCursorId)
      );
      let model = computePastureModel({
        superSnap: state.superSnap,
        stateSnap: state.stateSnap,
        quotaSnap: state.quotaSnap,
        timersSnap: state.timersSnap,
        usageRank: state.usageRank,
        topicUsage: state.topicUsage,
        identitySnap: state.identitySnap,
        resolvedCardIds: activeResolvedSet(),
        manualPenTopics,
        manualMeadowTopics,
        meadowReleasedAt,
        autoPenIdleMs,
        openTopicKey,
        lastReadAt,
        lastReadEntryId,
        mainReadCursorId,
        unreadFinishedTopics,
        hydratedTopicEntries,
        hydratedEntriesById,
        initialBaselineMs,
        nowMs,
      });

      // Auto-release from manualPenTopics when a topic re-enters working/attention;
      // record idle start timestamp on working->idle so configurable auto-pen counts from stop time;
      // prune auto-penned topics from manualMeadowTopics cleanly;
      // and prune unreadFinishedTopics whenever Collie main app's read_cursor has already covered them!
      let penDirty = false;
      let meadowDirty = false;
      let releasedDirty = false;
      let unreadDirty = false;
      let needsReflow = false;

      if (Array.isArray(model.autoPennedKeys) && model.autoPennedKeys.length > 0) {
        for (const key of model.autoPennedKeys) {
          if (manualMeadowTopics.delete(key)) meadowDirty = true;
          if (unreadFinishedTopics.delete(key)) unreadDirty = true;
        }
      }

      for (const tp of model.allPens) {
        if (!tp || !tp.key || tp.isFreePasture) continue;
        if (mainReadNum > 0 && tp.maxEntryNum > 0 && tp.maxEntryNum <= mainReadNum) {
          if (unreadFinishedTopics.delete(tp.key)) unreadDirty = true;
        }
        const prevSt = prevStatesByKey.get(tp.key);
        if (tp.state === "working" || tp.state === "attention") {
          if (manualPenTopics.delete(tp.key)) {
            penDirty = true;
          }
          if (!manualMeadowTopics.has(tp.key)) {
            manualMeadowTopics.add(tp.key);
            meadowDirty = true;
          }
        } else if (prevSt === "working" && tp.state === "idle") {
          // Just finished working -> stay on meadow grazing, start idle timer from stop time, & mark unread until opened!
          if (!manualPenTopics.has(tp.key)) {
            if (!manualMeadowTopics.has(tp.key)) {
              manualMeadowTopics.add(tp.key);
              meadowDirty = true;
              needsReflow = true;
            }
            if ((Number(meadowReleasedAt[tp.key] || 0)) < nowMs) {
              meadowReleasedAt[tp.key] = nowMs;
              releasedDirty = true;
              needsReflow = true;
            }
            if (!unreadFinishedTopics.has(tp.key)) {
              unreadFinishedTopics.add(tp.key);
              unreadDirty = true;
              needsReflow = true;
            }
          }
        }
        prevStatesByKey.set(tp.key, tp.state);
      }

      // Record initially admitted idle meadow topics so they remain on meadow until manually penned or auto-pen timer elapses
      for (const tp of model.meadowTopics) {
        if (tp && tp.key && !tp.isFreePasture && !tp.isTimerOnly && !manualPenTopics.has(tp.key) && !manualMeadowTopics.has(tp.key)) {
          manualMeadowTopics.add(tp.key);
          meadowDirty = true;
        }
      }

      if (penDirty) saveJsonSet(STORAGE_MANUAL_PEN, manualPenTopics);
      if (meadowDirty) saveJsonSet(STORAGE_MANUAL_MEADOW, manualMeadowTopics);
      if (releasedDirty) saveJsonMap(STORAGE_MEADOW_RELEASED_AT, meadowReleasedAt);
      if (unreadDirty) saveJsonSet(STORAGE_UNREAD_DONE, unreadFinishedTopics);

      if (needsReflow) {
        model = computePastureModel({
          superSnap: state.superSnap,
          stateSnap: state.stateSnap,
          quotaSnap: state.quotaSnap,
          timersSnap: state.timersSnap,
          usageRank: state.usageRank,
          topicUsage: state.topicUsage,
          identitySnap: state.identitySnap,
          resolvedCardIds: activeResolvedSet(),
          manualPenTopics,
          manualMeadowTopics,
          meadowReleasedAt,
          autoPenIdleMs,
          openTopicKey,
          lastReadAt,
          lastReadEntryId,
          mainReadCursorId,
          unreadFinishedTopics,
          hydratedTopicEntries,
          hydratedEntriesById,
          initialBaselineMs,
          nowMs,
        });
      }

      const sig = layoutSignature(model);
      const terrainDirty = sig !== state.lastLayoutSig;
      state.lastLayoutSig = sig;
      state.model = model;
      for (const fn of listeners) {
        try { fn({ state, model, terrainDirty, reason }); } catch (err) { console.error(err); }
      }
    }

    async function fetchJson(url, extraHeaders) {
      const res = await fetch(url, {
        method: "GET",
        credentials: "same-origin",
        mode: "same-origin",
        cache: "no-store",
        redirect: "error",
        headers: { Accept: "application/json", ...(extraHeaders || {}) },
      });
      if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
      return res.json();
    }

    async function loadPluginConfig() {
      try {
        const cfg = await fetchJson("./api/config", { "X-Collie-Pasture": "1" });
        state.config = { ...state.config, ...cfg };
      } catch (_) { /* direct loopback or fallback */ }
    }

    async function loadIdentity(force) {
      const now = Date.now();
      if (!force && lastIdentityFetchAt && (now - lastIdentityFetchAt) < 15000) return;
      lastIdentityFetchAt = now;
      try {
        const prevName = identityDisplayName(state.identitySnap);
        const ident = await fetchJson("../../api/identity");
        if (ident && typeof ident === "object") {
          state.identitySnap = ident;
          if (identityDisplayName(ident) !== prevName) {
            recompute("identity");
          }
        }
      } catch (_) { /* older hub or direct loopback falls back to "Collie" */ }
    }

    async function loadUsageRank(force) {
      if (!state.config.usage_rank_enabled) return;
      try {
        const url = force ? "./api/usage-rank?refresh=1" : "./api/usage-rank";
        state.usageRank = await fetchJson(url, { "X-Collie-Pasture": "1" });
        recompute("usage-rank");
      } catch (_) {
        state.usageRank = { available: false, reason: "unavailable" };
      }
    }

    async function probeTopicUsage() {
      try {
        const data = await fetchJson("../../api/super/plugins");
        const plugins = list(data?.plugins || data);
        const found = plugins.find(p => p.id === "topic-usage" && (p.state === "connected" || p.state === "running"));
        state.topicUsageEnabled = Boolean(found);
        if (state.topicUsageEnabled) fetchTopicUsageSummary();
      } catch (_) {
        state.topicUsageEnabled = false;
      }
    }

    async function fetchTopicUsageSummary() {
      if (!state.topicUsageEnabled || !state.model || document.hidden) return;
      const ids = state.model.pens.map(p => p.rootId).filter(Boolean).slice(0, 16);
      if (!ids.length) return;
      try {
        const qs = ids.map(id => `topic_id=${encodeURIComponent(id)}`).join("&");
        const res = await fetchJson(`../../plugins/topic-usage/usage?view=summary&lang=zh&${qs}`);
        const items = res?.topics || res?.items || {};
        if (items && typeof items === "object") {
          state.topicUsage = items;
          recompute("topic-usage");
        }
      } catch (_) { /* silently degrade */ }
    }

    async function loadTimers(force) {
      const now = Date.now();
      if (!force && timersFetchFailedAt && (now - timersFetchFailedAt) < 30000) return;
      if (!force && lastTimersFetchAt && (now - lastTimersFetchAt) < 1500) return;
      lastTimersFetchAt = now;
      try {
        state.timersSnap = await fetchJson("../../api/super/timers?ended_limit=0");
        timersFetchFailedAt = 0;
        recompute("timers");
      } catch (err) {
        if (err && (err.status === 404 || err.status === 403 || err.status === 401)) {
          timersFetchFailedAt = Date.now();
          return;
        }
        try {
          state.timersSnap = await fetchJson("../../api/super/timers");
          timersFetchFailedAt = 0;
          recompute("timers");
        } catch (_2) {
          timersFetchFailedAt = Date.now();
        }
      }
    }

    function connect() {
      if (es) { try { es.close(); } catch (_) {} }
      if (initialGraceTimer) { clearTimeout(initialGraceTimer); initialGraceTimer = null; }
      state.startedAt = Date.now();
      const t0 = performance.now();
      es = new EventSource("../../api/events");

      es.addEventListener("open", () => {
        if (initialGraceTimer) { clearTimeout(initialGraceTimer); initialGraceTimer = null; }
        state.connected = true;
        state.everConnected = true;
        state.reconnecting = false;
        state.authError = null;
        state.latencyMs = Math.max(1, Math.round(performance.now() - t0));
        recompute("sse-open");
        loadIdentity(false);
        loadTimers();
      });

      const handle = (key) => (ev) => {
        try {
          if (initialGraceTimer) { clearTimeout(initialGraceTimer); initialGraceTimer = null; }
          const rawStr = typeof ev.data === "string" ? ev.data : "";
          const wasDisconnected = !state.connected || state.reconnecting;
          state.connected = true;
          state.everConnected = true;
          state.reconnecting = false;
          state.lastEventAt = Date.now();
          // Raw SSE payload fingerprint dedup: skip JSON.parse & full model recompute when identical!
          if (rawStr && rawStr === lastRaw[key] && !wasDisconnected) {
            return;
          }
          lastRaw[key] = rawStr;
          const prevTimers = state.superSnap?.timers_count;
          state[key] = JSON.parse(rawStr);
          recompute(key);
          if (key === "superSnap" && (state.superSnap?.timers_count !== prevTimers || (!state.timersSnap && (state.superSnap?.timers_count || 0) > 0))) {
            loadTimers();
          }
        } catch (_) { /* malformed frame */ }
      };

      es.addEventListener("super", handle("superSnap"));
      es.addEventListener("state", handle("stateSnap"));
      es.addEventListener("quota", handle("quotaSnap"));

      es.addEventListener("error", async () => {
        const wasConnected = state.connected || state.everConnected;
        state.connected = false;
        const elapsed = Date.now() - state.startedAt;
        // Never flash "SSE 重连中…" during the first 3s initial connect grace period
        if (wasConnected || elapsed >= 3000) {
          state.reconnecting = true;
        } else if (!initialGraceTimer) {
          initialGraceTimer = setTimeout(() => {
            initialGraceTimer = null;
            if (!state.connected) {
              state.reconnecting = true;
              recompute("sse-grace-expired");
            }
          }, Math.max(50, 3000 - elapsed));
        }
        // Distinguish 401 vs 403 vs transient disconnect
        try {
          const check = await fetch("../../api/super", {
            method: "GET", credentials: "same-origin", mode: "same-origin", cache: "no-store",
          });
          if (check.status === 401) state.authError = { status: 401, message: "登录已失效，请返回 Collie Hub 重新登录。" };
          else if (check.status === 403) state.authError = { status: 403, message: "访问被拒绝（403），请确认来源地址与所有者权限。" };
          else state.authError = null;
        } catch (_) {
          state.authError = null;
        }
        recompute("sse-error");
      });
    }

    async function start() {
      await loadPluginConfig();
      recompute("init");
      connect();
      loadIdentity(true);
      loadUsageRank(false);
      usageRankTimer = setInterval(() => {
        if (!document.hidden) loadUsageRank(false);
      }, 60000);
      topicUsageTimer = setInterval(() => {
        if (!document.hidden && state.topicUsageEnabled) fetchTopicUsageSummary();
      }, 15000);
      autoPenTimer = setInterval(() => {
        if (!document.hidden && autoPenIdleMs > 0) recompute("auto-pen-tick");
      }, 30000);
      if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", () => {
          if (!document.hidden) {
            loadIdentity(false);
            recompute("visibility");
          }
        });
      }
      if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
        window.addEventListener("storage", (ev) => {
          if (ev && (ev.key === MAIN_READ_CURSOR_KEY || ev.key === STORAGE_AUTO_PEN_IDLE_MS || ev.key === STORAGE_AUTO_PEN_UNIT || ev.key === null)) {
            if ((ev.key === STORAGE_AUTO_PEN_IDLE_MS || ev.key === null) && storage) {
              autoPenIdleMs = normalizeAutoPenIdleMs(storage.getItem(STORAGE_AUTO_PEN_IDLE_MS));
            }
            if ((ev.key === STORAGE_AUTO_PEN_UNIT || ev.key === null) && storage) {
              const u = storage.getItem(STORAGE_AUTO_PEN_UNIT);
              autoPenUnit = AUTO_PEN_UNITS.some((x) => x.key === u) ? u : "day";
            }
            recompute("main-read-cursor");
          }
        });
      }
    }

    function stop() {
      if (es) es.close();
      if (usageRankTimer) clearInterval(usageRankTimer);
      if (topicUsageTimer) clearInterval(topicUsageTimer);
      if (autoPenTimer) clearInterval(autoPenTimer);
    }

    return {
      state,
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      start,
      stop,
      loadTimers,
      loadUsageRank,
      loadIdentity,
      markCardResolved,
      getResolvedChoice,
      getResolvedChoices,
      sendTopicToPen,
      releaseTopicToMeadow,
      getAutoPenIdleMs,
      getAutoPenUnit,
      setAutoPenIdleMs,
      setOpenTopicKey,
      markTopicRead,
      setHydratedEntries,
      setHydratedTopicEntries,
      needsTopicHydration,
      getPersistenceState,
      recompute,
      getModel: () => state.model,
    };
  }

  /**
   * Search meadow active topics and barn historical topics cleanly for HUD spotlight + dropdown.
   */
  function searchTopics(model, rawQuery) {
    const q = String(rawQuery || "").trim().toLowerCase();
    if (!model || !q) return { meadow: [], barn: [], total: 0 };
    const matches = (tp) => {
      if (!tp) return false;
      const hay = `${tp.title || ""} ${tp.preview || ""} ${tp.latestSummary || ""} ${tp.stateLabel || ""}`.toLowerCase();
      if (hay.includes(q)) return true;
      if (Array.isArray(tp.agents) && tp.agents.some((a) => `${a.label || ""} ${a.kind || ""} ${a.model || ""}`.toLowerCase().includes(q))) {
        return true;
      }
      return false;
    };
    const meadow = (model.meadowTopics || []).filter(matches).slice(0, 6);
    const barn = (model.barnTopics || []).filter(matches).slice(0, 6);
    return { meadow, barn, total: meadow.length + barn.length };
  }

  /**
   * Detect genuinely NEW attention alerts via pending card ID set-diff & attention agent set-diff.
   * Never misses a new pending card when an old card resolves simultaneously (total count unchanged),
   * and never false-triggers on the initial empty pre-SSE init tick.
   */
  function detectNewAttentionAlerts(tracker, model, hasSuperSnap) {
    if (!tracker || !model || !hasSuperSnap) return false;
    const nextCardIds = new Set(
      list(model.attentionCards).map((c) => String(c?.id || "")).filter(Boolean)
    );
    const nextAgentNames = new Set(
      list(model.liveAgents).filter((a) => a && a.state === "attention").map((a) => String(a.name || "")).filter(Boolean)
    );
    if (!tracker.initialized) {
      tracker.initialized = true;
      tracker.knownCardIds = nextCardIds;
      tracker.knownAgentNames = nextAgentNames;
      return false;
    }
    let hasNew = false;
    for (const id of nextCardIds) {
      if (!tracker.knownCardIds.has(id)) { hasNew = true; break; }
    }
    if (!hasNew) {
      for (const name of nextAgentNames) {
        if (!tracker.knownAgentNames.has(name)) { hasNew = true; break; }
      }
    }
    tracker.knownCardIds = nextCardIds;
    tracker.knownAgentNames = nextAgentNames;
    return hasNew;
  }

  const api = {
    ENGINE_META,
    STORAGE_MANUAL_PEN,
    STORAGE_MANUAL_MEADOW,
    STORAGE_MEADOW_RELEASED_AT,
    STORAGE_AUTO_PEN_IDLE_MS,
    STORAGE_AUTO_PEN_UNIT,
    STORAGE_LAST_READ,
    STORAGE_LAST_READ_ENTRY,
    STORAGE_UNREAD_DONE,
    MAIN_READ_CURSOR_KEY,
    MINUTE_MS,
    HOUR_MS,
    DAY_MS,
    DEFAULT_RECENT_IDLE_WINDOW_MS,
    DEFAULT_AUTO_PEN_IDLE_MS,
    DEFAULT_MAX_INITIAL_RECENT_IDLE,
    AUTO_PEN_CUSTOM_VALUE,
    AUTO_PEN_UNITS,
    AUTO_PEN_OPTIONS,
    normalizeAutoPenIdleMs,
    isPresetAutoPenMs,
    parseCustomAutoPenInput,
    decomposeAutoPenDuration,
    formatAutoPenLabel,
    shouldAutoPenIdleTopic,
    entryIdNum,
    normalizeEngine,
    engineMeta,
    identityDisplayName,
    formatTokenShort,
    formatTokenExact,
    formatDuration,
    formatCountdown,
    isBarnWorker,
    classifyWorker,
    resolvePendingEntryId,
    classifyPending,
    extractPrimaryQuota,
    extractTokenSummary,
    computePastureModel,
    detectNewAttentionAlerts,
    searchTopics,
    createLiveStore,
  };

  global.ColliePastureStore = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);

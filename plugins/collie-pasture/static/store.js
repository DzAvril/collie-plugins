/* Collie Pasture — Single SSE store, strict 3-state classifier & M/B token formatter. */
(function (global) {
  "use strict";

  const WORKING_STATUSES = new Set(["starting", "working", "retrying"]);
  const ACTIVITY_ENTRY_KINDS = new Set([
    "activity", "event", "system", "status", "tool", "tool_call", "worker", "worker_event", "notice",
  ]);

  /**
   * Determine whether a topic feed entry is a non-dialogue system/worker/tool "动态" (activity) entry.
   * Shared canonical rule with drawer.js:
   * - Active pending decision/approval cards (`pendingIds` match) ALWAYS return `false` so blocking approvals
   *   are never hidden or excluded from unread counts.
   * - Entries explicitly tagged `isActivity === true` / `activity === true` or with `kind`/`type` in
   *   `ACTIVITY_ENTRY_KINDS` return `true`.
   * - Real human-AI conversation entries (`role === "user"` or `role === "collie"`) return `false`.
   * - All other roles (e.g. `event`, `worker`, `system`, `tool`, or missing role) return `true`.
   */
  function isDrawerActivityEntry(entry, pendingIds) {
    if (!entry || typeof entry !== "object") return false;
    const eid = entry.id ? String(entry.id).trim() : "";
    if (eid && pendingIds) {
      if (pendingIds instanceof Set && pendingIds.has(eid)) return false;
      if (Array.isArray(pendingIds) && pendingIds.includes(eid)) return false;
    }
    if (entry.isActivity === true || entry.activity === true) return true;
    const kind = String(entry.kind || entry.type || "").trim().toLowerCase();
    if (kind && ACTIVITY_ENTRY_KINDS.has(kind)) return true;
    const role = String(entry.role || "").trim().toLowerCase();
    if (role === "user" || role === "collie") return false;
    return true;
  }
  const STORAGE_MANUAL_PEN = "collie.pasture.manualPenTopics";
  const STORAGE_MANUAL_MEADOW = "collie.pasture.manualMeadowTopics";
  const STORAGE_RESTORED_ARCHIVES = "collie.pasture.restoredArchiveTopics";
  const STORAGE_MEADOW_RELEASED_AT = "collie.pasture.meadowReleasedAt";
  const STORAGE_AUTO_PEN_IDLE_MS = "collie.pasture.autoPenIdleMs";
  const STORAGE_AUTO_PEN_UNIT = "collie.pasture.autoPenUnit";
  const STORAGE_LAST_READ = "collie.pasture.lastReadAt";
  const STORAGE_LAST_READ_ENTRY = "collie.pasture.lastReadEntryId";
  const STORAGE_UNREAD_DONE = "collie.pasture.unreadFinishedTopics";
  const STORAGE_PEER_LAST_READ = "collie.pasture.peerLastReadAt";
  const STORAGE_QUOTA_PREFS = "collie.pasture.quotaPrefs";
  const STORAGE_SHEEP_POSITIONS = "collie.pasture.sheepPositions";
  const STORAGE_ZEN_TOPICS = "collie.pasture.zenTopicKeys";
  const STORAGE_ZEN_MODE = "collie.pasture.zenMode";
  const MAX_CUSTOM_SHEEP_POSITIONS = 200;
  const MAX_ZEN_TOPICS = 200;
  const MAIN_READ_CURSOR_KEY = "collie.chatReadEntryId";
  const COST_MASK_TEXT = "¥••••";
  const DEFAULT_QUOTA_PREFS = Object.freeze({
    primaryProvider: "auto",
    showCost24h: true,
    showCost7d: true,
    hideCost: false,
  });
  const MINUTE_MS = 60 * 1000;
  const HOUR_MS = 60 * MINUTE_MS;
  const DAY_MS = 24 * HOUR_MS;
  const PEER_ONLINE_WINDOW_MS = 15 * MINUTE_MS;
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

  /**
   * Deduplicate and merge two arrays of topic entries in strict chronological order
   * (oldest -> newest) without truncating history.
   */
  function mergeTopicEntriesChronological(existingEntries, incomingEntries) {
    const byKey = new Map();
    const put = (e) => {
      if (!e || typeof e !== "object") return;
      const eid = String(e.id || "").trim();
      const key = eid || `${e.at || ""}:${e.role || ""}:${String(e.text || "")}`;
      const prev = byKey.get(key);
      if (!prev) {
        byKey.set(key, e);
        return;
      }
      // Prefer richer object (full text / files / quote) while letting incoming refresh metadata
      const prevScore = (prev.text ? String(prev.text).length : 0) + (Array.isArray(prev.files) ? prev.files.length * 10 : 0);
      const nextScore = (e.text ? String(e.text).length : 0) + (Array.isArray(e.files) ? e.files.length * 10 : 0);
      byKey.set(key, nextScore >= prevScore ? e : prev);
    };
    if (Array.isArray(existingEntries)) {
      for (const e of existingEntries) put(e);
    }
    if (Array.isArray(incomingEntries)) {
      for (const e of incomingEntries) put(e);
    }
    const merged = Array.from(byKey.values());
    merged.sort((a, b) => {
      const ta = Date.parse(a?.at || 0) || 0;
      const tb = Date.parse(b?.at || 0) || 0;
      if (ta !== tb) return ta - tb;
      const na = entryIdNum(a?.id);
      const nb = entryIdNum(b?.id);
      if (na !== nb) return na - nb;
      return String(a?.id || "").localeCompare(String(b?.id || ""));
    });
    return merged;
  }
  const ENGINE_META = {
    claude: { label: "Claude", color: "#c96a4b", short: "C" },
    codex: { label: "Codex", color: "#3b8c66", short: "X" },
    agy: { label: "Antigravity", color: "#3d7cc4", short: "A" },
    cursor: { label: "Cursor", color: "#5c6bc0", short: "U" },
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

  function normalizeCustomSheepPosition(pos) {
    if (!pos || typeof pos !== "object") return null;
    const x = Number(pos.x);
    const y = Number(pos.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    return {
      x: Math.round(x * 10) / 10,
      y: Math.round(y * 10) / 10,
    };
  }

  function normalizeCustomSheepPositions(raw) {
    const out = Object.create(null);
    if (!raw || typeof raw !== "object") return out;
    const entries = Object.entries(raw);
    const slice = entries.length > MAX_CUSTOM_SHEEP_POSITIONS
      ? entries.slice(-MAX_CUSTOM_SHEEP_POSITIONS)
      : entries;
    for (const [k, v] of slice) {
      const key = String(k || "").trim();
      if (!key || key === "__free__" || key === "__proto__" || key === "constructor" || key === "prototype") continue;
      const norm = normalizeCustomSheepPosition(v);
      if (norm) out[key] = norm;
    }
    return out;
  }

  function normalizeZenTopicKey(raw) {
    const key = String(raw || "").trim();
    if (!key) return "";
    if (
      key === "__free__"
      || key === "__proto__"
      || key === "constructor"
      || key === "prototype"
      || key.startsWith("__timer__:")
    ) {
      return "";
    }
    return key;
  }

  function normalizeZenTopicKeys(raw) {
    let items = [];
    if (raw instanceof Set) {
      items = Array.from(raw);
    } else if (Array.isArray(raw)) {
      items = raw;
    } else if (typeof raw === "string" && raw.trim()) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) items = parsed;
      } catch (_) {
        items = [];
      }
    }
    const seen = new Set();
    const out = [];
    for (const item of items) {
      const k = normalizeZenTopicKey(item);
      if (!k || seen.has(k)) continue;
      seen.add(k);
      out.push(k);
    }
    return out.length > MAX_ZEN_TOPICS ? out.slice(-MAX_ZEN_TOPICS) : out;
  }

  const ZEN_AUTO_ENROLL_TTL_MS = 180_000;
  const MAX_PENDING_ZEN_AUTO_ENROLLS = 16;

  function normalizeZenAutoEnrollText(raw) {
    return String(raw || "").replace(/\s+/g, " ").trim().slice(0, 120);
  }

  function extractTopicCreationHints(opts) {
    const cfg = (opts && typeof opts === "object") ? opts : {};
    const sentRes = (cfg.sentRes && typeof cfg.sentRes === "object") ? cfg.sentRes : null;
    const sentEntry = (sentRes && sentRes.entry && typeof sentRes.entry === "object") ? sentRes.entry : null;
    const sentWorker = (sentRes && sentRes.worker && typeof sentRes.worker === "object") ? sentRes.worker : null;

    const explicitTopic = normalizeZenTopicKey(
      sentEntry?.topic
      || sentRes?.topic
      || sentWorker?.topic
      || cfg.explicitTopic
      || cfg.topic
      || ""
    );
    const entryId = String(
      cfg.entryId
      || sentEntry?.id
      || sentEntry?.entry_id
      || sentRes?.entry_id
      || sentRes?.id
      || ""
    ).trim();
    const rootId = String(
      cfg.rootId
      || sentEntry?.root_id
      || sentRes?.root_id
      || entryId
      || ""
    ).trim();
    const clientMsgId = String(
      cfg.clientMsgId
      || sentEntry?.client_msg_id
      || sentRes?.client_msg_id
      || ""
    ).trim();
    const workerName = String(
      cfg.workerName
      || sentWorker?.name
      || sentRes?.worker_name
      || (typeof sentRes?.worker === "string" ? sentRes.worker : "")
      || sentRes?.name
      || ""
    ).trim();
    const textFingerprint = normalizeZenAutoEnrollText(
      cfg.text
      || sentEntry?.text
      || sentRes?.text
      || ""
    );
    return {
      explicitTopic,
      entryId,
      rootId,
      clientMsgId,
      workerName,
      textFingerprint,
    };
  }

  /**
   * Pure resolver for a pending Zen auto-enroll tracker against the latest superSnap & computed model.
   * Priority:
   *  1. Exact client_msg_id / entryId / rootId match (handles async classification & temp->formal rename).
   *  2. Exact spawned workerName match.
   *  3. User entry textFingerprint + timestamp window match (promotes tracker to exact entryId/rootId).
   *  4. Explicit topic specified at creation time.
   *  5. Conservative brand-new topic fallback (strictly excludes knownTopicKeys, __free__, timers, and old topics).
   */
  function resolvePendingZenAutoEnroll(record, superSnap, model, nowMs) {
    if (!record || record.cancelled) return "";
    const now = Number(nowMs || Date.now());
    if (record.expiresAtMs && now > record.expiresAtMs) return "";

    const allPens = Array.isArray(model?.allPens) ? model.allPens : [];
    const entries = Array.isArray(superSnap?.entries) ? superSnap.entries : [];
    const rawTopics = Array.isArray(superSnap?.topics) ? superSnap.topics : [];
    const rawWorkers = Array.isArray(superSnap?.workers) ? superSnap.workers : [];

    const penByKey = new Map();
    for (const p of allPens) {
      if (p && p.key) penByKey.set(p.key, p);
    }
    const isEnrollable = (rawKey) => {
      const k = normalizeZenTopicKey(rawKey);
      if (!k) return false;
      const pen = penByKey.get(k);
      if (pen && (pen.isFreePasture || pen.isTimerOnly)) return false;
      return true;
    };

    let matchedOwnedEntry = false;

    // 1. Exact client_msg_id lookup on superSnap.entries
    if (record.clientMsgId) {
      for (const e of entries) {
        if (!e) continue;
        if (String(e.client_msg_id || "").trim() === record.clientMsgId) {
          matchedOwnedEntry = true;
          const eid = String(e.id || "").trim();
          const rid = String(e.root_id || eid || "").trim();
          if (eid && !record.entryId) record.entryId = eid;
          if (rid && !record.rootId) record.rootId = rid;
          break;
        }
      }
    }

    const resolveByRootOrEntry = () => {
      const rid = String(record.rootId || "").trim();
      const eid = String(record.entryId || "").trim();
      if (!rid && !eid) return "";

      // Prefer model.allPens (reflects latest formal topic title on that root_id)
      for (const p of allPens) {
        if (!p || p.isFreePasture || p.isTimerOnly || !p.rootId) continue;
        if ((rid && p.rootId === rid) || (eid && p.rootId === eid)) {
          if (isEnrollable(p.key)) return normalizeZenTopicKey(p.key);
        }
      }
      // Next check raw superSnap.topics
      for (const tv of rawTopics) {
        if (!tv || !tv.root_id) continue;
        const tvRoot = String(tv.root_id || "").trim();
        if ((rid && tvRoot === rid) || (eid && tvRoot === eid)) {
          const tk = normalizeZenTopicKey(tv.topic || tv.title || "");
          if (isEnrollable(tk)) return tk;
        }
      }
      // Next check superSnap.entries (take latest matching entry that has a topic)
      let bestTopic = "";
      let bestTs = -1;
      let bestNum = -1;
      for (const e of entries) {
        if (!e) continue;
        const eId = String(e.id || "").trim();
        const eRoot = String(e.root_id || "").trim();
        const hit = (eid && eId === eid)
          || (rid && (eRoot === rid || eId === rid))
          || (eid && eRoot === eid);
        if (!hit) continue;
        matchedOwnedEntry = true;
        const tk = normalizeZenTopicKey(e.topic || "");
        if (!isEnrollable(tk)) continue;
        const ts = Date.parse(e.at || 0) || 0;
        const num = entryIdNum(eId);
        if (ts > bestTs || (ts === bestTs && num >= bestNum)) {
          bestTs = ts;
          bestNum = num;
          bestTopic = tk;
        }
      }
      return bestTopic;
    };

    // 2. Exact rootId / entryId match
    let resolved = resolveByRootOrEntry();
    if (resolved) return resolved;

    // 3. Exact workerName match (directSpawn)
    if (record.workerName) {
      const wn = record.workerName;
      for (const w of rawWorkers) {
        if (w && String(w.name || "").trim() === wn && isEnrollable(w.topic)) {
          return normalizeZenTopicKey(w.topic);
        }
      }
      for (const ag of (Array.isArray(model?.liveAgents) ? model.liveAgents : [])) {
        if (ag && ag.name === wn && isEnrollable(ag.topic)) {
          return normalizeZenTopicKey(ag.topic);
        }
      }
      for (const ag of (Array.isArray(model?.barnAgents) ? model.barnAgents : [])) {
        if (ag && ag.name === wn && isEnrollable(ag.topic)) {
          return normalizeZenTopicKey(ag.topic);
        }
      }
      for (const p of allPens) {
        if (!p || p.isFreePasture || p.isTimerOnly) continue;
        const hasW = (Array.isArray(p.agents) && p.agents.some((a) => a && a.name === wn))
          || (Array.isArray(p.workerNames) && p.workerNames.includes(wn))
          || Boolean(p.workerLinks && p.workerLinks[wn]);
        if (hasW && isEnrollable(p.key)) return normalizeZenTopicKey(p.key);
      }
    }

    // 4. User entry textFingerprint + timestamp window match (promotes to exact entryId/rootId)
    if (!record.entryId && !record.rootId && record.textFingerprint) {
      const fp = record.textFingerprint;
      const minTs = (record.createdAtMs || 0) - 10_000;
      const maxTs = record.expiresAtMs || (now + 10_000);
      for (let i = entries.length - 1; i >= 0; i--) {
        const e = entries[i];
        if (!e || e.role !== "user") continue;
        const eTs = Date.parse(e.at || 0) || 0;
        if (eTs > 0 && (eTs < minTs || eTs > maxTs)) continue;
        const eText = normalizeZenAutoEnrollText(e.text || "");
        if (!eText) continue;
        const textMatch = eText === fp
          || (fp.length >= 12 && (eText.includes(fp) || fp.includes(eText)));
        if (!textMatch) continue;
        matchedOwnedEntry = true;
        const eid = String(e.id || "").trim();
        const rid = String(e.root_id || eid || "").trim();
        if (eid) record.entryId = eid;
        if (rid) record.rootId = rid;
        resolved = resolveByRootOrEntry();
        if (resolved) return resolved;
        if (isEnrollable(e.topic)) return normalizeZenTopicKey(e.topic);
        break;
      }
    }

    // 5. Explicit topic specified at creation time
    if (record.explicitTopic && isEnrollable(record.explicitTopic)) {
      return normalizeZenTopicKey(record.explicitTopic);
    }

    // 6. Conservative brand-new topic fallback:
    // Only when we haven't enrolled yet, no explicit topic, and no owned entry is still waiting with topic === "".
    if (!record.enrolledTopicKey && !matchedOwnedEntry && !record.workerName) {
      const known = record.knownTopicKeys instanceof Set ? record.knownTopicKeys : new Set();
      const minTs = (record.createdAtMs || 0) - 5_000;
      const candidates = allPens.filter((p) => {
        if (!p || !p.key || p.isFreePasture || p.isTimerOnly) return false;
        if (known.has(p.key)) return false;
        const ts = Number(p.latestMsgMs || 0) || (Date.parse(p.latestAt || 0) || 0);
        if (ts > 0 && ts < minTs) return false;
        return isEnrollable(p.key);
      });
      if (candidates.length === 1) {
        const hit = candidates[0];
        if (hit.rootId && !record.rootId) record.rootId = hit.rootId;
        return normalizeZenTopicKey(hit.key);
      }
      if (candidates.length > 1 && record.textFingerprint) {
        const fp = record.textFingerprint;
        const textHits = candidates.filter((p) => {
          const pv = normalizeZenAutoEnrollText(p.preview || "");
          if (pv && (pv === fp || (fp.length >= 8 && (pv.includes(fp) || fp.includes(pv))))) return true;
          if (Array.isArray(p.entries)) {
            return p.entries.some((e) => {
              if (!e || e.role !== "user") return false;
              const et = normalizeZenAutoEnrollText(e.text || "");
              return Boolean(et && (et === fp || (fp.length >= 8 && (et.includes(fp) || fp.includes(et)))));
            });
          }
          return false;
        });
        if (textHits.length === 1) {
          const hit = textHits[0];
          if (hit.rootId && !record.rootId) record.rootId = hit.rootId;
          return normalizeZenTopicKey(hit.key);
        }
      }
    }

    return "";
  }

  /**
   * Pure Zen focus-mode summary:
   * - Filters meadow topics strictly to the independent zenTopicKeys watchlist (never reads/mutates Collie pinned).
   * - Identifies all pending-attention topics OUTSIDE the Zen watchlist for quiet top-bar badge display.
   */
  function computeZenViewSummary(model, zenTopicKeys) {
    const zenKeyList = normalizeZenTopicKeys(zenTopicKeys);
    const zenSet = new Set(zenKeyList);
    const meadow = Array.isArray(model?.meadowTopics)
      ? model.meadowTopics
      : (Array.isArray(model?.pens) ? model.pens : []);
    const allPens = Array.isArray(model?.allPens) ? model.allPens : meadow;

    const visibleMeadowTopics = meadow.filter((tp) => tp && !tp.isFreePasture && !tp.isTimerOnly && zenSet.has(tp.key));

    const seenAttn = new Set();
    const outsideAttentionTopics = [];
    const considerAttn = (tp) => {
      if (!tp || !tp.key || seenAttn.has(tp.key)) return;
      if (zenSet.has(tp.key)) return;
      const attnTotal = Number(tp.attentionTotal || 0);
      const attnCards = Array.isArray(tp.attentionCards) ? tp.attentionCards.length : 0;
      const isAttn = tp.state === "attention" || attnTotal > 0 || attnCards > 0;
      if (!isAttn) return;
      seenAttn.add(tp.key);
      outsideAttentionTopics.push(tp);
    };
    for (const tp of meadow) considerAttn(tp);
    for (const tp of allPens) considerAttn(tp);

    outsideAttentionTopics.sort((a, b) => {
      const aFree = a.isFreePasture ? 1 : 0;
      const bFree = b.isFreePasture ? 1 : 0;
      if (aFree !== bFree) return aFree - bFree;
      const aCnt = Math.max(1, Number(a.attentionTotal || 0));
      const bCnt = Math.max(1, Number(b.attentionTotal || 0));
      if (bCnt !== aCnt) return bCnt - aCnt;
      const bTs = Number(b.latestMsgMs || 0) || (Date.parse(b.latestAt || 0) || 0);
      const aTs = Number(a.latestMsgMs || 0) || (Date.parse(a.latestAt || 0) || 0);
      if (bTs !== aTs) return bTs - aTs;
      return String(a.title || a.key || "").localeCompare(String(b.title || b.key || ""));
    });

    const outsideAttentionItemCount = outsideAttentionTopics.reduce(
      (sum, tp) => sum + Math.max(1, Number(tp.attentionTotal || 0) || (Array.isArray(tp.attentionCards) ? tp.attentionCards.length : 0)),
      0
    );

    return {
      zenTopicKeys: zenKeyList,
      zenCount: zenKeyList.length,
      visibleMeadowTopics,
      visibleCount: visibleMeadowTopics.length,
      outsideAttentionTopics,
      outsideAttentionTopicCount: outsideAttentionTopics.length,
      outsideAttentionItemCount,
    };
  }

  function normalizeQuotaPrefs(raw) {
    const src = (raw && typeof raw === "object") ? raw : {};
    const rawProv = String(src.primaryProvider ?? src.primary_provider ?? "auto").trim().toLowerCase();
    const primaryProvider = rawProv && rawProv !== "auto" ? rawProv.slice(0, 64) : "auto";
    return {
      primaryProvider,
      showCost24h: src.showCost24h === undefined ? DEFAULT_QUOTA_PREFS.showCost24h : Boolean(src.showCost24h),
      showCost7d: src.showCost7d === undefined ? DEFAULT_QUOTA_PREFS.showCost7d : Boolean(src.showCost7d),
      hideCost: src.hideCost === undefined ? DEFAULT_QUOTA_PREFS.hideCost : Boolean(src.hideCost),
    };
  }

  /**
   * Format a currency amount (defaulting to ¥, or custom symbol like $) cleanly.
   */
  function formatCurrencyAmount(amount, status, symbol) {
    const n = Number(amount);
    if (!Number.isFinite(n) || n < 0) return "";
    const sym = String(symbol || "¥");
    let core;
    if (n === 0) core = sym + "0";
    else if (n >= 100) core = sym + Math.round(n).toLocaleString("en-US");
    else if (n >= 1) core = sym + n.toFixed(2).replace(/\.?0+$/, "");
    else if (n < 0.01) core = "<" + sym + "0.01";
    else core = sym + n.toFixed(2);
    return status === "partial" ? core + "+" : core;
  }

  /**
   * Parse optional 24h / 7d cost figures (e.g. "24h ¥120 · 7d ¥540+" or "24h $12.50 · 7d $48")
   * from any Collie Hub quota provider's native note string.
   */
  function parseQuotaCostFromNote(note) {
    const text = String(note || "");
    if (!text) return null;
    const out = {};
    let detectedSymbol = "¥";
    for (const rng of ["24h", "7d"]) {
      const re = new RegExp(`\\b${rng}\\s*(<)?([¥$])\\s*([0-9][0-9,]*(?:\\.[0-9]+)?)(\\+)?`, "i");
      const m = text.match(re);
      if (!m) continue;
      const isLt = Boolean(m[1]);
      const sym = m[2] || "¥";
      detectedSymbol = sym;
      const num = Number(String(m[3]).replace(/,/g, ""));
      if (!Number.isFinite(num) || num < 0) continue;
      const status = m[4] === "+" ? "partial" : "priced";
      const val = isLt ? 0.005 : num;
      out[rng] = {
        amount: val,
        costStatus: status,
        symbol: sym,
        formatted: isLt ? ("<" + sym + m[3]) : formatCurrencyAmount(val, status, sym),
        requests: 0,
        pricedRequests: 0,
        unpricedRequests: 0,
        totalTokens: 0,
      };
    }
    if (!out["24h"] && !out["7d"]) return null;
    out.symbol = detectedSymbol;
    out.currency = detectedSymbol === "$" ? "USD" : "CNY";
    return out;
  }

  /**
   * Mask concrete currency amounts inside quota provider notes when hideCost is enabled.
   */
  function redactCostNote(note, hideCost) {
    const text = String(note || "");
    if (!text || !hideCost) return text;
    return text.replace(/(<)?[¥$]\s*[0-9][0-9,]*(?:\.[0-9]+)?\+?/g, COST_MASK_TEXT);
  }

  function normalizeQuotaCost(quotaSnap, preferredNormKind) {
    const agents = list(quotaSnap?.agents);
    const ordered = preferredNormKind && preferredNormKind !== "auto"
      ? [
          ...agents.filter((a) => String(a?.kind || a?.name || "").trim().toLowerCase() === preferredNormKind),
          ...agents.filter((a) => String(a?.kind || a?.name || "").trim().toLowerCase() !== preferredNormKind),
        ]
      : agents;

    for (const ag of ordered) {
      if (!ag || !ag.note) continue;
      const parsed = parseQuotaCostFromNote(ag.note);
      if (parsed) {
        return {
          available: true,
          source: "quota-note",
          providerName: String(ag.name || ag.kind || "").trim(),
          currency: parsed.currency || "CNY",
          symbol: parsed.symbol || "¥",
          updatedAt: String(ag.updated_at || quotaSnap?.updated_at || ""),
          entry24h: parsed["24h"] || null,
          entry7d: parsed["7d"] || null,
        };
      }
    }

    return {
      available: false,
      source: "none",
      providerName: "",
      currency: "CNY",
      symbol: "¥",
      updatedAt: "",
      entry24h: null,
      entry7d: null,
    };
  }

  function formatQuotaCostSummary(costSummary, rawPrefs) {
    const prefs = normalizeQuotaPrefs(rawPrefs);
    if (!costSummary || !costSummary.available) {
      return {
        visible: false,
        hidden: prefs.hideCost,
        text: "",
        compactText: "",
        parts: [],
      };
    }
    const enabled = [];
    if (prefs.showCost24h && costSummary.entry24h) {
      enabled.push({ key: "24h", label: "24H 费用", entry: costSummary.entry24h });
    }
    if (prefs.showCost7d && costSummary.entry7d) {
      enabled.push({ key: "7d", label: "7d 费用", entry: costSummary.entry7d });
    }
    if (!enabled.length) {
      return {
        visible: false,
        hidden: prefs.hideCost,
        text: "",
        compactText: "",
        parts: [],
      };
    }
    if (prefs.hideCost) {
      const parts = enabled.map((item) => ({
        key: item.key,
        label: item.label,
        display: COST_MASK_TEXT,
        masked: true,
      }));
      return {
        visible: true,
        hidden: true,
        text: parts.map((p) => `${p.key} ${COST_MASK_TEXT}`).join(" · "),
        compactText: "费用已隐藏",
        parts,
      };
    }
    const parts = enabled.map((item) => ({
      key: item.key,
      label: item.label,
      display: item.entry.formatted,
      masked: false,
      costStatus: item.entry.costStatus,
    }));
    const text = parts.map((p) => `${p.key} ${p.display}`).join(" · ");
    return {
      visible: true,
      hidden: false,
      text,
      compactText: text,
      parts,
    };
  }

  function shortProviderName(name, kind) {
    const rawName = String(name || "").trim();
    const normKind = String(kind || "").trim().toLowerCase();
    if (normKind === "claude") return "Claude";
    if (normKind === "codex") return "Codex";
    if (normKind === "agy") return "Antigravity";
    if (normKind === "cursor") return "Cursor";
    const cleaned = rawName.replace(/\s*个人额度$/u, "").trim() || normKind || "默认";
    return cleaned.length > 12 ? cleaned.slice(0, 12) : cleaned;
  }

  function extractPrimaryQuota(quotaSnap, quotaPrefs) {
    const prefs = normalizeQuotaPrefs(quotaPrefs);
    const costSummary = normalizeQuotaCost(quotaSnap, prefs.primaryProvider);
    const costDisplay = formatQuotaCostSummary(costSummary, prefs);
    const agents = list(quotaSnap?.agents);

    const flatWindows = (ag) => {
      const wins = [];
      for (const pool of list(ag?.pools)) {
        for (const w of list(pool?.windows)) {
          wins.push({
            ...w,
            resets_at: w.resets_at || w.reset_at || "",
            group: pool.group || "",
            agentKind: ag.kind,
            agentName: ag.name || ag.kind,
          });
        }
      }
      return wins;
    };

    const pickBest = (ag) => {
      const wins = flatWindows(ag);
      const w5h = wins.find(w => /5h|5\s*小时|short/i.test((w.id || "") + " " + (w.label || "")) || w.duration_mins === 300) || wins[0] || null;
      const w7d = wins.find(w => w !== w5h && (/7d|7\s*天|week/i.test((w.id || "") + " " + (w.label || "")) || w.duration_mins === 10080)) || wins[1] || null;
      return { wins, w5h, w7d };
    };

    const providers = agents
      .filter((ag) => ag && (ag.kind || ag.name))
      .map((ag) => {
        const { wins, w5h, w7d } = pickBest(ag);
        const kind = String(ag.kind || ag.name || "").trim();
        const normKind = kind.toLowerCase();
        const name = String(ag.name || ag.kind || "").trim() || kind;
        const minPct = wins.length
          ? Math.min(w5h ? Number(w5h.remaining_pct) : 100, w7d ? Number(w7d.remaining_pct) : 100)
          : 100;
        const over = Boolean((w5h && w5h.over) || (w7d && w7d.over));
        const level = (over || minPct < 15) ? "danger" : (minPct <= 30 ? "warn" : "ok");
        return {
          kind,
          normKind,
          name,
          shortName: shortProviderName(name, normKind),
          plan: String(ag.plan || ""),
          status: String(ag.status || ""),
          note: String(ag.note || ""),
          hasWindows: wins.length > 0,
          w5h,
          w7d,
          minPct,
          over,
          level,
          windows: wins,
          pools: list(ag.pools),
          raw: ag,
        };
      });

    if (!providers.length) {
      return {
        available: false,
        windows: [],
        agents: [],
        providers: [],
        prefs,
        fallbackActive: false,
        missingPreferredProvider: prefs.primaryProvider !== "auto" ? prefs.primaryProvider : "",
        costSummary,
        costDisplay,
        updatedAt: quotaSnap?.updated_at || "",
        refreshCooldownSec: Number(quotaSnap?.refresh_cooldown_sec || 0),
      };
    }

    const autoChoice = providers.find((p) => p.hasWindows) || null;

    let chosen = autoChoice;
    let fallbackActive = false;
    let missingPreferredProvider = "";

    if (prefs.primaryProvider !== "auto") {
      const preferred = providers.find((p) => p.normKind === prefs.primaryProvider && p.hasWindows);
      if (preferred) {
        chosen = preferred;
      } else {
        missingPreferredProvider = prefs.primaryProvider;
        chosen = autoChoice;
        fallbackActive = Boolean(autoChoice);
      }
    }

    if (!chosen) {
      return {
        available: false,
        windows: [],
        agents,
        providers,
        prefs,
        fallbackActive: false,
        missingPreferredProvider,
        costSummary,
        costDisplay,
        updatedAt: quotaSnap?.updated_at || "",
        refreshCooldownSec: Number(quotaSnap?.refresh_cooldown_sec || 0),
      };
    }

    return {
      available: true,
      primaryKind: chosen.kind,
      primaryNormKind: chosen.normKind,
      primaryName: chosen.name,
      primaryShortName: chosen.shortName,
      primaryPlan: chosen.plan,
      w5h: chosen.w5h,
      w7d: chosen.w7d,
      minPct: chosen.minPct,
      over: chosen.over,
      level: chosen.level,
      windows: chosen.windows,
      agents,
      providers,
      prefs,
      fallbackActive,
      missingPreferredProvider,
      costSummary,
      costDisplay,
      updatedAt: quotaSnap?.updated_at || "",
      refreshCooldownSec: Number(quotaSnap?.refresh_cooldown_sec || 0),
    };
  }

  function extractTokenSummary(quotaSnap) {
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
   * Determine if a paired peer is online, matching Collie internal/collie/peer.go Summary() verbatim:
   * - status === "active" and global peers inbox enabled !== false
   * - pull_server / pull_client: pull_online === true
   * - push / default: last_ok_at within 15 minutes
   */
  function isPeerOnline(peer, peersEnabled, nowMs) {
    if (!peer || peersEnabled === false) return false;
    if (String(peer.status || "").toLowerCase() !== "active") return false;
    const linkMode = String(peer.link_mode || peer.linkMode || "").trim().toLowerCase();
    if (linkMode === "pull_server" || linkMode === "pull_client") {
      return Boolean(peer.pull_online ?? peer.pullOnline);
    }
    const okRaw = peer.last_ok_at || peer.lastOkAt || "";
    const okMs = okRaw ? Date.parse(okRaw) : NaN;
    if (!Number.isFinite(okMs) || okMs <= 0) return false;
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    return (now - okMs) <= PEER_ONLINE_WINDOW_MS;
  }

  /**
   * Normalize Collie native GET /api/super/peers payload into visitor peer dogs.
   * Strictly excludes unapproved (pending_incoming/pending_outgoing) and revoked peers.
   * Never pollutes local Collie or topic sheep counts.
   */
  function normalizePeers(peersSnap, opts) {
    const cfg = opts || {};
    const now = Number.isFinite(Number(cfg.nowMs)) ? Number(cfg.nowMs) : Date.now();
    const superSummary = (cfg.superSummary && typeof cfg.superSummary === "object") ? cfg.superSummary : null;
    const snap = (peersSnap && typeof peersSnap === "object") ? peersSnap : null;
    const enabled = snap ? (snap.enabled !== false) : (superSummary ? superSummary.enabled !== false : true);
    const hubName = String(snap?.hub_name || "").trim();
    const summary = (snap && snap.summary && typeof snap.summary === "object")
      ? snap.summary
      : (superSummary || { total: 0, active: 0, online: 0, paused: 0, enabled });
    const rawList = Array.isArray(snap?.peers) ? snap.peers : [];
    const readMap = (cfg.peerLastRead && typeof cfg.peerLastRead === "object") ? cfg.peerLastRead : {};
    const latestMap = (cfg.peerLatestMessages && typeof cfg.peerLatestMessages === "object") ? cfg.peerLatestMessages : {};
    const peers = [];
    for (const p of rawList) {
      if (!p || !p.id) continue;
      const st = String(p.status || "").toLowerCase();
      // Only paired peers (active / paused) appear on pasture; pending/revoked stay out
      if (st !== "active" && st !== "paused") continue;
      const id = String(p.id).trim();
      if (!id) continue;
      const online = isPeerOnline(p, enabled, now);
      const lastOkAt = p.last_ok_at || "";
      const lastOkMs = lastOkAt ? (Date.parse(lastOkAt) || 0) : 0;
      const lastActiveAt = p.last_active_at || "";
      const lastActiveMs = lastActiveAt ? (Date.parse(lastActiveAt) || 0) : 0;
      const readAtMs = Number(readMap[id] || 0);
      const latestMsg = (latestMap[id] && typeof latestMap[id] === "object") ? latestMap[id] : null;
      const latestMsgMs = latestMsg && latestMsg.created_at ? (Date.parse(latestMsg.created_at) || 0) : 0;
      const latestInbound = Boolean(latestMsg && String(latestMsg.direction || "") === "in");
      const latestOutbound = Boolean(latestMsg && String(latestMsg.direction || "") === "out");
      const effectiveActivityMs = latestOutbound
        ? 0
        : Math.max(lastActiveMs, latestInbound ? latestMsgMs : 0);
      const hasUnread = Boolean(
        (latestInbound && latestMsgMs > readAtMs && (now - latestMsgMs) <= 24 * HOUR_MS)
        || (!latestOutbound && effectiveActivityMs > readAtMs && readAtMs > 0 && (now - effectiveActivityMs) <= 6 * HOUR_MS)
        || (readAtMs === 0 && latestInbound && latestMsgMs > 0 && (now - latestMsgMs) <= 2 * HOUR_MS)
      );
      let greetingText = "";
      if (latestInbound && latestMsg) {
        const preview = String(latestMsg.body || latestMsg.title || latestMsg.subject || "").replace(/\s+/g, " ").trim();
        if (preview) {
          greetingText = preview.length > 26 ? preview.slice(0, 25).trimEnd() + "…" : preview;
        }
      }
      if (!greetingText && hasUnread) {
        greetingText = "汪~ 发来新私信啦";
      }
      peers.push({
        id,
        hubId: String(p.hub_id || "").trim(),
        name: String(p.name || id).trim() || id,
        note: String(p.note || "").trim(),
        avatar: String(p.avatar || "").trim(),
        mode: String(p.mode || "advise").trim().toLowerCase(),
        status: st,
        linkMode: String(p.link_mode || "push").trim().toLowerCase(),
        pullOnline: Boolean(p.pull_online),
        outboxPending: Number(p.outbox_pending || 0),
        todayCount: Number(p.today_count || 0),
        lastOkAt,
        lastOkMs,
        lastActiveAt,
        lastActiveMs,
        online,
        hasUnread,
        latestMessage: latestMsg,
        greetingText,
      });
    }
    peers.sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1;
      if (a.hasUnread !== b.hasUnread) return a.hasUnread ? -1 : 1;
      const diff = (b.lastActiveMs || b.lastOkMs || 0) - (a.lastActiveMs || a.lastOkMs || 0);
      if (diff !== 0) return diff;
      return a.name.localeCompare(b.name);
    });
    return { enabled, hubName, summary, peers };
  }

  const BARN_TIME_RANGES = Object.freeze([
    { key: "all",   label: "全部",   windowMs: 0 },
    { key: "24h",   label: "24小时", windowMs: 24 * HOUR_MS },
    { key: "7d",    label: "7天",    windowMs: 7 * DAY_MS },
    { key: "30d",   label: "30天",   windowMs: 30 * DAY_MS },
    { key: "older", label: "更早",   windowMs: -30 * DAY_MS },
  ]);

  /**
   * Normalize Collie Hub native GET /api/super/topics?limit=... payload into deduplicated
   * historical topic records sorted by last_at descending.
   * Ignores blank / reserved "__free__" topics.
   */
  function normalizeAllHistoryTopics(allTopicsSnap) {
    const rawList = Array.isArray(allTopicsSnap)
      ? allTopicsSnap
      : (Array.isArray(allTopicsSnap?.topics) ? allTopicsSnap.topics : []);
    if (!rawList.length) return [];
    const byName = new Map();
    for (const item of rawList) {
      if (!item || typeof item !== "object") continue;
      const name = String(item.topic || item.title || "").trim();
      if (!name || name === "__free__") continue;
      const lastAt = String(item.last_at || item.latest_at || "").trim();
      const lastMs = lastAt ? (Date.parse(lastAt) || 0) : 0;
      const entries = Math.max(0, Number(item.entries || 0) || 0);
      const workers = Math.max(0, Number(item.workers || 0) || 0);
      const timers = Math.max(0, Number(item.timers || 0) || 0);
      const pinned = Boolean(item.pinned);
      const prev = byName.get(name);
      if (!prev || lastMs > prev.latestMsgMs || (lastMs === prev.latestMsgMs && entries > prev.entryCount)) {
        byName.set(name, {
          key: name,
          title: name,
          isArchive: true,
          isColdHistory: true,
          state: "archive",
          stateLabel: "历史归档",
          entryCount: entries,
          workerCount: workers,
          timerCount: timers,
          pinned,
          latestAt: lastAt,
          latestMsgMs: lastMs,
          latestSummary: "",
          preview: "",
          entries: [],
          agents: [],
          barnAgents: [],
          attentionCards: [],
          reviewCards: [],
          hasUnread: false,
          unreadCount: 0,
          inManualPen: false,
          inManualMeadow: false,
          isFreePasture: false,
          isTimerOnly: false,
          timerCountdown: "",
        });
      }
    }
    const result = Array.from(byName.values());
    result.sort((a, b) => {
      if (b.latestMsgMs !== a.latestMsgMs) return b.latestMsgMs - a.latestMsgMs;
      return a.title.localeCompare(b.title);
    });
    return result;
  }

  /**
   * Filter barn topics by time-range key ("all" | "24h" | "7d" | "30d" | "older").
   */
  function filterBarnTopicsByRange(topics, rangeKey, nowMs) {
    const arr = Array.isArray(topics) ? topics : [];
    const key = String(rangeKey || "all").trim();
    if (!key || key === "all") return arr;
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    const spec = BARN_TIME_RANGES.find((r) => r.key === key);
    if (!spec || spec.windowMs === 0) return arr;
    if (spec.windowMs < 0) {
      const cutoff = now - Math.abs(spec.windowMs);
      return arr.filter((tp) => {
        if (!tp) return false;
        const ts = Number(tp.latestMsgMs || 0) || (tp.latestAt ? (Date.parse(tp.latestAt) || 0) : 0);
        return ts <= 0 || ts < cutoff;
      });
    }
    const cutoff = now - spec.windowMs;
    return arr.filter((tp) => {
      if (!tp) return false;
      const ts = Number(tp.latestMsgMs || 0) || (tp.latestAt ? (Date.parse(tp.latestAt) || 0) : 0);
      return ts > 0 && ts >= cutoff;
    });
  }

  /**
   * Compute full normalized pasture domain model from super + state + quota + identity + peers + allTopicsSnap.
   */
  function computePastureModel({
    superSnap,
    stateSnap,
    quotaSnap,
    quotaPrefs,
    timersSnap,
    allTopicsSnap,
    identitySnap,
    peersSnap,
    peerLastRead,
    peerLatestMessages,
    resolvedCardIds,
    manualPenTopics,
    manualMeadowTopics,
    restoredArchiveTopics,
    meadowReleasedAt,
    customSheepPositions,
    autoPenIdleMs,
    openTopicKey,
    hideDrawerActivity,
    zenMode,
    zenTopicKeys,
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
    const hideActivity = Boolean(hideDrawerActivity);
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
        reportAt: w.report_at || "",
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
        reportAt: ew.report_at || "",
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
          workerLinks: (meta && meta.worker_links && typeof meta.worker_links === "object") ? meta.worker_links : {},
          workerNames: Array.isArray(meta?.workers) ? meta.workers.map((n) => String(n || "").trim()).filter(Boolean) : [],
          attentionCards: [],
          reviewCards: [],
          usage: null,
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

    // Group barn agents by topic for Topic-first Agent strip & collapsed details
    const liveByName = new Map(liveAgents.map((a) => [a.name, a]));
    const barnByName = new Map(barnAgents.map((a) => [a.name, a]));
    const barnByTopic = new Map();
    for (const bag of barnAgents) {
      const k = bag.topic || "__free__";
      if (!barnByTopic.has(k)) barnByTopic.set(k, []);
      barnByTopic.get(k).push(bag);
    }

    // Separate active pens vs quiet archived topics (Topic-first: 1 sheep = 1 topic)
    const allPens = Array.from(topicMap.values()).map(pen => {
      // Merge topic-owned agents from Collie worker_links / workers (aligns with Collie main app extractThreadWorkers)
      const penAgents = [];
      const seenLive = new Set();
      for (const ag of pen.agents) {
        if (!ag || !ag.name || seenLive.has(ag.name)) continue;
        seenLive.add(ag.name);
        penAgents.push(ag);
      }
      const topicBarnAgents = [];
      const seenTopicBarn = new Set();
      for (const bag of (barnByTopic.get(pen.key) || [])) {
        if (!bag || !bag.name || seenLive.has(bag.name) || seenTopicBarn.has(bag.name)) continue;
        seenTopicBarn.add(bag.name);
        topicBarnAgents.push(bag);
      }
      const linkedNames = [];
      if (pen.workerLinks && typeof pen.workerLinks === "object") {
        for (const [wName, link] of Object.entries(pen.workerLinks)) {
          if (wName && link && link.owns) linkedNames.push(wName);
        }
      }
      if (Array.isArray(pen.workerNames)) {
        for (const wName of pen.workerNames) {
          if (wName && !linkedNames.includes(wName)) linkedNames.push(wName);
        }
      }
      const missingLinked = [];
      for (const wName of linkedNames) {
        if (seenLive.has(wName) || seenTopicBarn.has(wName)) continue;
        const liveMatch = liveByName.get(wName);
        if (liveMatch) {
          seenLive.add(wName);
          penAgents.push(liveMatch);
          continue;
        }
        const barnMatch = barnByName.get(wName);
        if (barnMatch) {
          seenTopicBarn.add(wName);
          topicBarnAgents.push(barnMatch);
          continue;
        }
        missingLinked.push(wName);
      }
      // Fallback stubs for historical topic-owned Agents omitted from capped ended_worker_index
      // so users still see & can click to load detail via GET /api/super/show/{name}
      if (missingLinked.length && topicBarnAgents.length < 12) {
        const linksObj = (pen.workerLinks && typeof pen.workerLinks === "object") ? pen.workerLinks : {};
        missingLinked.sort((a, b) => {
          const ta = Date.parse(linksObj[a]?.mention_at || 0) || 0;
          const tb = Date.parse(linksObj[b]?.mention_at || 0) || 0;
          if (tb !== ta) return tb - ta;
          return String(b).localeCompare(String(a));
        });
        const maxStubs = Math.min(6, Math.max(0, 12 - topicBarnAgents.length));
        for (const wName of missingLinked.slice(0, maxStubs)) {
          if (seenLive.has(wName) || seenTopicBarn.has(wName)) continue;
          const linkInfo = linksObj[wName] || null;
          const mentionAt = String(linkInfo?.mention_at || "").trim();
          seenTopicBarn.add(wName);
          topicBarnAgents.push({
            name: wName,
            label: wName,
            kind: "other",
            engineKey: "other",
            engine: engineMeta("other"),
            machine: "",
            cwd: "",
            task: "",
            topic: pen.title,
            paneId: "",
            status: "done",
            state: "barn",
            silencedBlocked: false,
            stateLabel: "已归仓",
            askSilenced: false,
            model: "",
            effort: "",
            createdAt: mentionAt,
            reportAt: mentionAt,
            endedAt: mentionAt,
            uptime: mentionAt ? formatDuration(mentionAt, now) : "",
            todo: null,
            lastReport: "",
            lastError: "",
            retryCount: 0,
            hibernating: false,
            ended: true,
            stopped: false,
            session: "",
            clipped: true,
            stub: true,
          });
        }
      }
      pen.agents = penAgents;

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

      // Collect topic conversation entries (merge super.entries + hydrated single-topic history, deduplicated, chronological, never truncated)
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
      rawEntries.sort((a, b) => {
        const ta = Date.parse(a.at || 0) || 0;
        const tb = Date.parse(b.at || 0) || 0;
        if (ta !== tb) return ta - tb;
        return entryIdNum(a.id) - entryIdNum(b.id);
      });
      const topicEntries = rawEntries;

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

      // topicBarnAgents already merged with worker_links / workers above

      // Unread badge computation: inherits Collie main-app global read_cursor (one-way) + per-topic Pasture cursors
      const activePendingIds = new Set();
      for (const c of [...pen.attentionCards, ...pen.reviewCards]) {
        if (!c) continue;
        const eid = String(c.entryId || "").trim();
        const cid = String(c.id || "").trim();
        if (eid) activePendingIds.add(eid);
        if (cid) activePendingIds.add(cid);
      }
      const isHiddenActivity = (e) => hideActivity && isDrawerActivityEntry(e, activePendingIds);

      let latestMsgMs = Date.parse(pen.latestAt || 0) || 0;
      let latestEntryMs = 0;
      let maxEntryNum = 0;
      let maxNonUserEntryNum = 0;
      for (const e of topicEntries) {
        const t = Date.parse(e.at || 0) || 0;
        if (t > latestMsgMs) latestMsgMs = t;
        if (t > latestEntryMs) latestEntryMs = t;
        const en = entryIdNum(e.id);
        if (en > maxEntryNum) maxEntryNum = en;
        if (String(e.role || "").toLowerCase() !== "user" && !isHiddenActivity(e) && en > maxNonUserEntryNum) {
          maxNonUserEntryNum = en;
        }
      }
      const penMetaLatestMs = Date.parse(pen.latestAt || 0) || 0;
      const hasUnhydratedNewerMeta = topicEntries.length === 0
        ? penMetaLatestMs > 0
        : penMetaLatestMs > latestEntryMs;

      const readAt = Number(lastReadMap[pen.key] || 0);
      const topicReadNum = entryIdNum(lastReadEntryMap[pen.key]);
      const effectiveReadNum = Math.max(globalReadNum, topicReadNum);
      const coveredByMainCursor = globalReadNum > 0
        && !hasUnhydratedNewerMeta
        && (
          (maxNonUserEntryNum > 0 && maxNonUserEntryNum <= globalReadNum)
          || (maxNonUserEntryNum === 0 && maxEntryNum > 0 && maxEntryNum <= globalReadNum)
        );
      const isUnreadFinished = !coveredByMainCursor && unreadDoneSet.has(pen.key);

      const unreadEntryIds = [];
      if (!coveredByMainCursor) {
        for (const e of topicEntries) {
          if (String(e.role || "").toLowerCase() === "user") continue;
          if (isHiddenActivity(e)) continue;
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
        if (hasUnhydratedNewerMeta) {
          if (readAt > 0 && penMetaLatestMs > readAt) {
            unreadCount = 1;
          } else if (readAt === 0 && baselineMs > 0 && penMetaLatestMs > baselineMs) {
            unreadCount = 1;
          }
        }
        if (unreadCount === 0 && isUnreadFinished) {
          unreadCount = 1;
        }
      }

      const cutoff24h = now - DAY_MS;
      let recentMsgCount = 0;
      for (const e of topicEntries) {
        const t = Date.parse(e?.at || 0) || 0;
        if (t >= cutoff24h) recentMsgCount++;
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
        entryCount: Math.max(Number(pen.entryCount || 0) || 0, topicEntries.length),
        recentMsgCount,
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
      const bTs = Number(b.latestMsgMs || 0) || (Date.parse(b.latestAt || 0) || 0);
      const aTs = Number(a.latestMsgMs || 0) || (Date.parse(a.latestAt || 0) || 0);
      if (bTs !== aTs) return bTs - aTs;
      return String(a.key || "").localeCompare(String(b.key || ""));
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

    // Merge full historical topic index (from GET /api/super/topics) strictly into 羊圈 (barnTopics),
    // deduplicating by canonical topic name so recent /api/super topics retain live state/unread/pinned metadata
    // and cold historical topics NEVER pollute meadowTopics / allPens or main pasture sheep rendering.
    const recentBarnTopics = barnTopics.slice();
    const normalizedHistory = normalizeAllHistoryTopics(allTopicsSnap);
    const historyByName = new Map();
    for (const h of normalizedHistory) historyByName.set(h.key, h);

    // Enrich live meadow & recent barn topics with exact DB entryCount when available (without overwriting live fields)
    for (const p of allPens) {
      if (!p || p.isFreePasture || p.isTimerOnly) continue;
      const h = historyByName.get(p.key) || historyByName.get(p.title);
      if (h) {
        if (h.entryCount > 0) p.entryCount = Math.max(Number(p.entryCount || 0) || 0, h.entryCount);
        if (h.workerCount > 0 && !p.workerCount) p.workerCount = h.workerCount;
        if (h.latestMsgMs > 0 && !p.latestMsgMs) p.latestMsgMs = h.latestMsgMs;
      }
    }

    const liveTopicKeys = new Set();
    for (const pen of allPens) {
      if (!pen || pen.isFreePasture || pen.isTimerOnly) continue;
      if (pen.key) liveTopicKeys.add(pen.key);
      if (pen.title) liveTopicKeys.add(pen.title);
    }
    const archiveTopics = [];
    const restoredArchiveMap = (restoredArchiveTopics && typeof restoredArchiveTopics === "object")
      ? restoredArchiveTopics
      : Object.create(null);
    const promotedArchiveKeys = new Set();

    const buildRestoredArchivePen = (h) => {
      const k = String((h && (h.key || h.title)) || "").trim();
      const title = String((h && (h.title || h.key)) || k).trim() || k;
      const hydratedList = (hydratedTopicEntries instanceof Map && hydratedTopicEntries.has(k))
        ? hydratedTopicEntries.get(k)
        : [];
      const entries = Array.isArray(hydratedList) ? hydratedList : [];
      const latestEntry = entries.length ? entries[entries.length - 1] : null;
      const latestAt = (latestEntry && latestEntry.at) || (h && h.latestAt) || "";
      const latestMsgMs = Math.max(Number((h && h.latestMsgMs) || 0), latestAt ? (Date.parse(latestAt) || 0) : 0);
      const latestSummary = (h && h.latestSummary) ? String(h.latestSummary) : "";
      const preview = (latestEntry && latestEntry.text)
        ? String(latestEntry.text).replace(/\s+/g, " ").trim().slice(0, 120)
        : (latestSummary || (h && h.preview) || "历史归档话题 · 点击加载完整对话");
      return {
        key: k,
        title,
        isFreePasture: false,
        isTimerOnly: false,
        isArchive: true,
        isRestoredArchive: true,
        state: "idle",
        stateLabel: "历史归档",
        onMeadow: true,
        inPen: false,
        inManualMeadow: true,
        canSendToPen: true,
        pinned: Boolean(h && h.pinned),
        hasUnread: false,
        unreadCount: 0,
        hasWaitingTimer: false,
        timerCount: 0,
        entries,
        agents: [],
        workers: [],
        timers: [],
        attentionCards: [],
        reviewCards: [],
        attentionTotal: 0,
        attentionAgentCount: 0,
        workingCount: 0,
        scheduledCount: 0,
        entryCount: Math.max(Number((h && h.entryCount) || 0), entries.length),
        workerCount: Number((h && h.workerCount) || 0),
        latestAt,
        latestMsgMs,
        latestSummary,
        preview,
        maxEntryNum: entries.reduce((mx, e) => Math.max(mx, entryIdNum(e && e.id)), 0),
      };
    };

    for (const h of normalizedHistory) {
      if (liveTopicKeys.has(h.key) || liveTopicKeys.has(h.title)) continue;
      if (!manualPenSet.has(h.key) && (manualMeadowSet.has(h.key) || Object.prototype.hasOwnProperty.call(restoredArchiveMap, h.key))) {
        const promoted = buildRestoredArchivePen(h);
        allPens.push(promoted);
        meadowTopics.push(promoted);
        promotedArchiveKeys.add(h.key);
        continue;
      }
      archiveTopics.push(h);
    }

    // Also restore persisted archive topics even before /api/super/topics finishes loading on cold page reload
    for (const [rk, rmeta] of Object.entries(restoredArchiveMap)) {
      const k = String(rk || "").trim();
      if (!k || liveTopicKeys.has(k) || promotedArchiveKeys.has(k) || manualPenSet.has(k)) continue;
      const promoted = buildRestoredArchivePen({
        ...(rmeta && typeof rmeta === "object" ? rmeta : {}),
        key: k,
        title: (rmeta && rmeta.title) || k,
      });
      allPens.push(promoted);
      meadowTopics.push(promoted);
      promotedArchiveKeys.add(k);
    }

    if (archiveTopics.length > 0) {
      for (const h of archiveTopics) barnTopics.push(h);
      barnTopics.sort((a, b) => {
        if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
        const tDiff = (b.latestMsgMs || 0) - (a.latestMsgMs || 0);
        if (tDiff !== 0) return tDiff;
        if (Boolean(a.isArchive) !== Boolean(b.isArchive)) return a.isArchive ? 1 : -1;
        return a.title.localeCompare(b.title);
      });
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
      barnRecentTopics: recentBarnTopics.length,
      barnArchiveTopics: archiveTopics.length,
      allTopicsTotal: meadowTopics.length + barnTopics.length,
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

    const peerData = normalizePeers(peersSnap, {
      superSummary: superData.peers_summary || null,
      peerLastRead,
      peerLatestMessages,
      nowMs: now,
    });

    const zenSummary = computeZenViewSummary({ meadowTopics, allPens }, zenTopicKeys);

    return {
      now,
      identity,
      router,
      peers: peerData.peers,
      peersSummary: peerData.summary,
      peersEnabled: peerData.enabled,
      peersHubName: peerData.hubName,
      liveAgents,
      barnAgents,
      meadowTopics,
      barnTopics,
      recentBarnTopics,
      archiveTopics,
      autoPennedKeys,
      autoPenIdleMs: effectiveAutoPenMs,
      customSheepPositions: normalizeCustomSheepPositions(customSheepPositions),
      zenMode: Boolean(zenMode),
      zenTopicKeys: zenSummary.zenTopicKeys,
      zenSummary,
      pens: activePens,
      quietPens,
      allPens,
      machines,
      pendingCards,
      attentionCards,
      reviewCards,
      counts,
      quota: extractPrimaryQuota(quotaSnap, quotaPrefs),
      tokens: extractTokenSummary(quotaSnap),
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
      const out = Object.create(null);
      try {
        if (!storage) return out;
        const raw = storage.getItem(key);
        if (!raw) return out;
        const obj = JSON.parse(raw);
        if (obj && typeof obj === "object" && !Array.isArray(obj)) {
          for (const k of Object.keys(obj)) {
            if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
            out[k] = obj[k];
          }
        }
      } catch (_) {}
      return out;
    }
    function mapEntrySortKey(val) {
      if (val && typeof val === "object") {
        return Number(val.latestMsgMs || val.updatedAt || 0) || 0;
      }
      return Number(val || 0) || 0;
    }
    function saveJsonMap(key, mapObj) {
      try {
        const entries = Object.entries(mapObj);
        if (entries.length > 240) {
          entries.sort((a, b) => mapEntrySortKey(b[1]) - mapEntrySortKey(a[1]));
          const keep = entries.slice(0, 200);
          for (let i = 200; i < entries.length; i++) {
            delete mapObj[entries[i][0]];
          }
          if (!storage) return;
          const trimmed = Object.create(null);
          for (const [k, v] of keep) trimmed[k] = v;
          storage.setItem(key, JSON.stringify(trimmed));
          return;
        }
        if (!storage) return;
        storage.setItem(key, JSON.stringify(mapObj));
      } catch (_) {}
    }

    const manualPenTopics = loadJsonSet(STORAGE_MANUAL_PEN);
    const manualMeadowTopics = loadJsonSet(STORAGE_MANUAL_MEADOW);
    const restoredArchiveTopics = loadJsonMap(STORAGE_RESTORED_ARCHIVES);
    const meadowReleasedAt = loadJsonMap(STORAGE_MEADOW_RELEASED_AT);
    let customSheepPositions = normalizeCustomSheepPositions(loadJsonMap(STORAGE_SHEEP_POSITIONS));
    const zenTopicKeys = new Set(normalizeZenTopicKeys(loadJsonSet(STORAGE_ZEN_TOPICS)));
    const pendingZenAutoEnrolls = [];
    let zenAutoEnrollSeq = 0;
    let zenMode = false;
    if (cfg.zenMode !== undefined) {
      zenMode = Boolean(cfg.zenMode);
    } else {
      try {
        if (storage) {
          const savedZen = storage.getItem(STORAGE_ZEN_MODE);
          zenMode = savedZen === "1" || savedZen === "true";
        }
      } catch (_) {
        zenMode = false;
      }
    }
    const unreadFinishedTopics = loadJsonSet(STORAGE_UNREAD_DONE);
    const lastReadAt = loadJsonMap(STORAGE_LAST_READ);
    const lastReadEntryId = loadJsonMap(STORAGE_LAST_READ_ENTRY);
    const peerLastRead = loadJsonMap(STORAGE_PEER_LAST_READ);
    const peerLatestMessages = {};
    const peerPreviewFetchedAt = new Map(); // peerId -> { activeAt, todayCount, at }
    const hydratedTopicEntries = new Map(); // topicKey -> Entry[] (persisted in-memory across SSE ticks, merged chronologically)
    const hydratedTopicMeta = new Map();    // topicKey -> { fetchedAtMs, latestAt, topicMeta }
    const topicHistoryPaging = new Map();   // topicKey -> { nextBefore, hasMore, exhausted, loadedPages }
    const hydratedEntriesById = new Map();  // entryId -> Entry (full entries from topics/view & on-demand earlier/entry lookups)
    const initialBaselineMs = Date.now();
    const prevStatesByKey = new Map();
    const nowFn = typeof cfg.now === "function" ? cfg.now : () => Date.now();
    let openTopicKey = "";
    let hideDrawerActivity = Boolean(cfg.hideDrawerActivity);
    let autoPenIdleMs = DEFAULT_AUTO_PEN_IDLE_MS;
    let autoPenUnit = "day";
    let quotaPrefs = normalizeQuotaPrefs(null);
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
        const savedQuotaPrefs = storage.getItem(STORAGE_QUOTA_PREFS);
        if (savedQuotaPrefs) {
          quotaPrefs = normalizeQuotaPrefs(JSON.parse(savedQuotaPrefs));
        }
      }
    } catch (_) {
      autoPenIdleMs = DEFAULT_AUTO_PEN_IDLE_MS;
      autoPenUnit = "day";
      quotaPrefs = normalizeQuotaPrefs(null);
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
      allTopicsSnap: null,
      allTopicsLoading: false,
      peersSnap: null,
      identitySnap: null,
      config: { default_view: "topic" },
      model: null,
      lastLayoutSig: "",
    };

    const lastRaw = { superSnap: "", stateSnap: "", quotaSnap: "", allTopicsSnap: "" };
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
    let autoPenTimer = null;
    let peersTimer = null;
    let initialGraceTimer = null;
    let lastIdentityFetchAt = 0;
    let lastTimersFetchAt = 0;
    let timersFetchFailedAt = 0;
    let lastPeersFetchAt = 0;
    let peersFetchFailedAt = 0;
    let lastAllTopicsFetchAt = 0;
    let allTopicsFetchFailedAt = 0;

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
      if (Object.prototype.hasOwnProperty.call(restoredArchiveTopics, k)) {
        delete restoredArchiveTopics[k];
        saveJsonMap(STORAGE_RESTORED_ARCHIVES, restoredArchiveTopics);
      }
      if (Object.prototype.hasOwnProperty.call(customSheepPositions, k)) {
        delete customSheepPositions[k];
        saveJsonMap(STORAGE_SHEEP_POSITIONS, customSheepPositions);
      }
      saveJsonSet(STORAGE_MANUAL_PEN, manualPenTopics);
      saveJsonSet(STORAGE_MANUAL_MEADOW, manualMeadowTopics);
      saveJsonSet(STORAGE_UNREAD_DONE, unreadFinishedTopics);
      recompute("manual-pen");
      return true;
    }

    function getCustomSheepPositions() {
      const copy = {};
      for (const [k, v] of Object.entries(customSheepPositions)) {
        copy[k] = { x: v.x, y: v.y };
      }
      return copy;
    }

    function getCustomSheepPosition(topicKey) {
      const k = String(topicKey || "").trim();
      if (!k || !Object.prototype.hasOwnProperty.call(customSheepPositions, k)) return null;
      const v = customSheepPositions[k];
      return { x: v.x, y: v.y };
    }

    function setCustomSheepPosition(topicKey, pos) {
      const k = String(topicKey || "").trim();
      if (!k || k === "__free__") return null;
      const norm = normalizeCustomSheepPosition(pos);
      if (!norm) return null;
      customSheepPositions[k] = norm;
      const keys = Object.keys(customSheepPositions);
      if (keys.length > MAX_CUSTOM_SHEEP_POSITIONS) {
        for (const oldKey of keys.slice(0, keys.length - MAX_CUSTOM_SHEEP_POSITIONS)) {
          delete customSheepPositions[oldKey];
        }
      }
      saveJsonMap(STORAGE_SHEEP_POSITIONS, customSheepPositions);
      recompute("sheep-position");
      return { x: norm.x, y: norm.y };
    }

    function clearCustomSheepPosition(topicKey) {
      const k = String(topicKey || "").trim();
      if (!k || !Object.prototype.hasOwnProperty.call(customSheepPositions, k)) return false;
      delete customSheepPositions[k];
      saveJsonMap(STORAGE_SHEEP_POSITIONS, customSheepPositions);
      recompute("sheep-position-reset");
      return true;
    }

    function clearAllCustomSheepPositions() {
      if (!Object.keys(customSheepPositions).length) return false;
      customSheepPositions = {};
      saveJsonMap(STORAGE_SHEEP_POSITIONS, customSheepPositions);
      recompute("sheep-position-reset-all");
      return true;
    }

    function releaseTopicToMeadow(topicKey, explicitNowMs, archiveMeta) {
      const k = String(topicKey || "").trim();
      if (!k || k === "__free__") return false;
      manualPenTopics.delete(k);
      manualMeadowTopics.add(k);
      meadowReleasedAt[k] = Number(explicitNowMs || nowFn());
      if (archiveMeta && typeof archiveMeta === "object" && k !== "__proto__" && k !== "constructor" && k !== "prototype") {
        restoredArchiveTopics[k] = {
          key: k,
          title: String(archiveMeta.title || k).trim() || k,
          latestAt: String(archiveMeta.latestAt || ""),
          latestMsgMs: Number(archiveMeta.latestMsgMs || 0),
          entryCount: Number(archiveMeta.entryCount || 0),
          workerCount: Number(archiveMeta.workerCount || 0),
          latestSummary: String(archiveMeta.latestSummary || archiveMeta.preview || "").slice(0, 160),
          pinned: Boolean(archiveMeta.pinned),
        };
        saveJsonMap(STORAGE_RESTORED_ARCHIVES, restoredArchiveTopics);
      }
      saveJsonSet(STORAGE_MANUAL_PEN, manualPenTopics);
      saveJsonSet(STORAGE_MANUAL_MEADOW, manualMeadowTopics);
      saveJsonMap(STORAGE_MEADOW_RELEASED_AT, meadowReleasedAt);
      recompute("manual-meadow");
      return true;
    }

    function getQuotaPrefs() {
      return { ...quotaPrefs };
    }

    function setQuotaPrefs(patch) {
      const merged = (patch && typeof patch === "object")
        ? { ...quotaPrefs, ...patch }
        : { ...quotaPrefs };
      quotaPrefs = normalizeQuotaPrefs(merged);
      try {
        if (storage) storage.setItem(STORAGE_QUOTA_PREFS, JSON.stringify(quotaPrefs));
      } catch (_) {}
      recompute("quota-prefs");
      return { ...quotaPrefs };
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

    function getHideDrawerActivity() {
      return hideDrawerActivity;
    }

    function setHideDrawerActivity(next) {
      const val = Boolean(next);
      if (val === hideDrawerActivity) return hideDrawerActivity;
      hideDrawerActivity = val;
      recompute("hide-drawer-activity-setting");
      return hideDrawerActivity;
    }

    function getZenTopicKeys() {
      return Array.from(zenTopicKeys);
    }

    function isZenTopic(topicKey) {
      const k = normalizeZenTopicKey(topicKey);
      return Boolean(k && zenTopicKeys.has(k));
    }

    function persistZenTopicKeys() {
      const norm = normalizeZenTopicKeys(zenTopicKeys);
      zenTopicKeys.clear();
      for (const k of norm) zenTopicKeys.add(k);
      try {
        if (storage) storage.setItem(STORAGE_ZEN_TOPICS, JSON.stringify(norm));
      } catch (_) {}
      return norm;
    }

    function addZenTopic(topicKey) {
      const k = normalizeZenTopicKey(topicKey);
      if (!k || zenTopicKeys.has(k)) return false;
      zenTopicKeys.add(k);
      persistZenTopicKeys();
      recompute("zen-topic-add");
      return true;
    }

    function cancelPendingZenAutoEnrollsForKey(topicKey) {
      const k = normalizeZenTopicKey(topicKey);
      if (!k) return;
      for (const rec of pendingZenAutoEnrolls) {
        if (rec && rec.enrolledTopicKey === k) rec.cancelled = true;
      }
    }

    function snapshotKnownTopicKeys() {
      const known = new Set();
      const addKey = (raw) => {
        const k = normalizeZenTopicKey(raw);
        if (k) known.add(k);
      };
      for (const p of list(state.model?.allPens)) {
        if (p) { addKey(p.key); addKey(p.title); }
      }
      for (const p of list(state.model?.barnTopics)) {
        if (p) { addKey(p.key); addKey(p.title); }
      }
      for (const t of list(state.superSnap?.topics)) {
        if (t) { addKey(t.topic); addKey(t.title); }
      }
      for (const h of normalizeAllHistoryTopics(state.allTopicsSnap)) {
        if (h) { addKey(h.key); addKey(h.title); }
      }
      return known;
    }

    function registerZenTopicCreation(opts) {
      if (!zenMode) return null;
      const cfg = (opts && typeof opts === "object") ? opts : {};
      const nowMs = nowFn();
      const elapsedMs = Number.isFinite(Number(cfg.elapsedMs)) && Number(cfg.elapsedMs) >= 0
        ? Math.min(60_000, Number(cfg.elapsedMs))
        : 0;
      const createdAtMs = Number.isFinite(Number(cfg.createdAtMs))
        ? Number(cfg.createdAtMs)
        : (nowMs - elapsedMs);
      const ttlMs = Number.isFinite(Number(cfg.ttlMs)) && Number(cfg.ttlMs) > 0
        ? Number(cfg.ttlMs)
        : ZEN_AUTO_ENROLL_TTL_MS;
      const hints = extractTopicCreationHints(cfg);
      const knownTopicKeys = cfg.knownTopicKeys instanceof Set
        ? new Set(cfg.knownTopicKeys)
        : (Array.isArray(cfg.knownTopicKeys) ? new Set(cfg.knownTopicKeys.map(normalizeZenTopicKey).filter(Boolean)) : snapshotKnownTopicKeys());

      const record = {
        id: `zen_enroll_${++zenAutoEnrollSeq}`,
        createdAtMs,
        expiresAtMs: Math.max(createdAtMs, nowMs) + ttlMs,
        explicitTopic: hints.explicitTopic,
        entryId: hints.entryId,
        rootId: hints.rootId,
        clientMsgId: hints.clientMsgId,
        workerName: hints.workerName,
        textFingerprint: hints.textFingerprint,
        knownTopicKeys,
        enrolledTopicKey: "",
        cancelled: false,
      };

      if (hints.explicitTopic) {
        zenTopicKeys.add(hints.explicitTopic);
        persistZenTopicKeys();
        manualPenTopics.delete(hints.explicitTopic);
        manualMeadowTopics.add(hints.explicitTopic);
        meadowReleasedAt[hints.explicitTopic] = Math.max(Number(meadowReleasedAt[hints.explicitTopic] || 0), nowMs);
        saveJsonSet(STORAGE_MANUAL_PEN, manualPenTopics);
        saveJsonSet(STORAGE_MANUAL_MEADOW, manualMeadowTopics);
        saveJsonMap(STORAGE_MEADOW_RELEASED_AT, meadowReleasedAt);
        record.enrolledTopicKey = hints.explicitTopic;
      }

      pendingZenAutoEnrolls.push(record);
      if (pendingZenAutoEnrolls.length > MAX_PENDING_ZEN_AUTO_ENROLLS) {
        pendingZenAutoEnrolls.splice(0, pendingZenAutoEnrolls.length - MAX_PENDING_ZEN_AUTO_ENROLLS);
      }
      recompute("zen-topic-auto-enroll");
      return {
        trackingId: record.id,
        enrolledTopicKey: record.enrolledTopicKey || "",
      };
    }

    function renameZenTopic(fromKey, toKey) {
      const from = normalizeZenTopicKey(fromKey);
      const to = normalizeZenTopicKey(toKey);
      if (!from || !to || from === to) return false;
      for (const rec of pendingZenAutoEnrolls) {
        if (rec && (rec.enrolledTopicKey === from || rec.explicitTopic === from)) {
          rec.cancelled = true;
        }
      }
      if (!zenTopicKeys.has(from)) return false;
      zenTopicKeys.delete(from);
      zenTopicKeys.add(to);
      persistZenTopicKeys();
      recompute("zen-topic-rename");
      return true;
    }

    function getPendingZenAutoEnrolls() {
      return pendingZenAutoEnrolls
        .filter((r) => r && !r.cancelled)
        .map((r) => ({
          id: r.id,
          createdAtMs: r.createdAtMs,
          expiresAtMs: r.expiresAtMs,
          explicitTopic: r.explicitTopic,
          entryId: r.entryId,
          rootId: r.rootId,
          clientMsgId: r.clientMsgId,
          workerName: r.workerName,
          enrolledTopicKey: r.enrolledTopicKey,
        }));
    }

    function removeZenTopic(topicKey) {
      const k = normalizeZenTopicKey(topicKey);
      if (!k || !zenTopicKeys.has(k)) return false;
      cancelPendingZenAutoEnrollsForKey(k);
      zenTopicKeys.delete(k);
      persistZenTopicKeys();
      recompute("zen-topic-remove");
      return true;
    }

    function toggleZenTopic(topicKey) {
      const k = normalizeZenTopicKey(topicKey);
      if (!k) return false;
      if (zenTopicKeys.has(k)) {
        cancelPendingZenAutoEnrollsForKey(k);
        zenTopicKeys.delete(k);
        persistZenTopicKeys();
        recompute("zen-topic-remove");
        return false;
      }
      zenTopicKeys.add(k);
      persistZenTopicKeys();
      recompute("zen-topic-add");
      return true;
    }

    function setZenTopicKeys(keys) {
      const norm = normalizeZenTopicKeys(keys);
      const prev = Array.from(zenTopicKeys);
      const same = prev.length === norm.length && prev.every((k, i) => k === norm[i]);
      if (same) return norm;
      const nextSet = new Set(norm);
      for (const oldK of prev) {
        if (!nextSet.has(oldK)) cancelPendingZenAutoEnrollsForKey(oldK);
      }
      zenTopicKeys.clear();
      for (const k of norm) zenTopicKeys.add(k);
      persistZenTopicKeys();
      recompute("zen-topics-set");
      return norm;
    }

    function clearZenTopics() {
      if (!zenTopicKeys.size) return false;
      for (const rec of pendingZenAutoEnrolls) {
        if (rec && rec.enrolledTopicKey) rec.cancelled = true;
      }
      zenTopicKeys.clear();
      persistZenTopicKeys();
      recompute("zen-topics-clear");
      return true;
    }

    function getZenMode() {
      return zenMode;
    }

    function setZenMode(enabled) {
      const val = Boolean(enabled);
      if (val === zenMode) return zenMode;
      zenMode = val;
      try {
        if (storage) storage.setItem(STORAGE_ZEN_MODE, zenMode ? "1" : "0");
      } catch (_) {}
      recompute("zen-mode");
      return zenMode;
    }

    function toggleZenMode() {
      return setZenMode(!zenMode);
    }

    function markTopicRead(topicKey, explicitReadMs, opts) {
      const k = String(topicKey || "").trim();
      if (!k) return false;
      const cfg = (opts && typeof opts === "object") ? opts : null;
      const existingPen = state.model?.allPens?.find((p) => p.key === k);
      const latestMs = existingPen ? Number(existingPen.latestMsgMs || 0) : 0;
      const maxEn = existingPen ? Number(existingPen.maxEntryNum || 0) : 0;
      const prevTs = Number(lastReadAt[k] || 0);
      const prevEn = entryIdNum(lastReadEntryId[k]);
      const hadUnreadDone = unreadFinishedTopics.has(k);

      let targetTs;
      let targetEn;
      if (cfg && cfg.clampToExplicit) {
        const expEn = entryIdNum(cfg.maxEntryNum) || (Number.isFinite(Number(cfg.maxEntryNum)) ? Math.max(0, Math.floor(Number(cfg.maxEntryNum))) : 0);
        const expTs = Number.isFinite(Number(cfg.readMs)) && Number(cfg.readMs) > 0
          ? Number(cfg.readMs)
          : (Number.isFinite(Number(explicitReadMs)) && Number(explicitReadMs) > 0 ? Number(explicitReadMs) : 0);
        targetEn = Math.max(prevEn, expEn > 0 ? expEn : 0);
        targetTs = Math.max(prevTs, expTs > 0 ? expTs : (expEn > 0 ? latestMs : Math.max(Date.now(), latestMs)));
        if (!hadUnreadDone && targetTs <= prevTs && targetEn <= prevEn) {
          return false;
        }
      } else {
        targetTs = Math.max(prevTs, Number(explicitReadMs || Date.now()), latestMs);
        targetEn = Math.max(prevEn, maxEn);
        if (!hadUnreadDone && prevTs >= targetTs && prevEn >= targetEn && (!existingPen || !existingPen.hasUnread)) {
          return false;
        }
      }

      lastReadAt[k] = targetTs;
      if (targetEn > prevEn) lastReadEntryId[k] = targetEn;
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
      while (hydratedEntriesById.size > 1200) {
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

    function setHydratedTopicEntries(topicKey, entries, latestAt, topicMeta) {
      const k = String(topicKey || "").trim();
      if (!k) return false;
      // Record ALL returned entries by ID and merge chronologically with any already-loaded older history
      // so refreshing or SSE hydration NEVER truncates or wipes earlier messages!
      recordHydratedEntries(entries);
      const prev = hydratedTopicEntries.get(k) || [];
      const merged = mergeTopicEntriesChronological(prev, Array.isArray(entries) ? entries : []);
      hydratedTopicEntries.set(k, merged);
      const prevMeta = hydratedTopicMeta.get(k);
      hydratedTopicMeta.set(k, {
        fetchedAtMs: Date.now(),
        latestAt: String(latestAt || (topicMeta && topicMeta.latest_at) || ""),
        topicMeta: (topicMeta && typeof topicMeta === "object") ? topicMeta : (prevMeta ? prevMeta.topicMeta : null),
      });
      recompute("topic-hydrated");
      return true;
    }

    function prependTopicHistoryEntries(topicKey, olderEntries, pageInfo) {
      const k = String(topicKey || "").trim();
      if (!k) return { addedCount: 0, totalCount: 0, hasMore: false, nextBefore: "" };
      const incoming = Array.isArray(olderEntries) ? olderEntries : [];
      recordHydratedEntries(incoming);
      const prev = hydratedTopicEntries.get(k) || [];
      const pen = state.model?.allPens?.find((p) => p.key === k || p.title === k) || null;
      const base = mergeTopicEntriesChronological(pen && Array.isArray(pen.entries) ? pen.entries : [], prev);
      const merged = mergeTopicEntriesChronological(base, incoming);
      const addedCount = Math.max(0, merged.length - base.length);
      hydratedTopicEntries.set(k, merged);

      const prevPaging = topicHistoryPaging.get(k) || {};
      const info = (pageInfo && typeof pageInfo === "object") ? pageInfo : {};
      const hasMore = info.hasMore === undefined ? (prevPaging.hasMore !== false) : Boolean(info.hasMore);
      const oldestEntry = merged.find((e) => e && e.id && /^e\d+$/i.test(String(e.id).trim())) || merged[0] || null;
      const nextBefore = String(info.nextBefore || info.oldestId || prevPaging.nextBefore || (oldestEntry && oldestEntry.id) || "").trim();
      topicHistoryPaging.set(k, {
        nextBefore,
        hasMore,
        exhausted: !hasMore,
        loadedPages: (Number(prevPaging.loadedPages) || 0) + 1,
      });
      recompute("topic-history-prepended");
      return {
        addedCount,
        totalCount: merged.length,
        hasMore,
        nextBefore,
      };
    }

    function getTopicHistoryState(topicKey) {
      const k = String(topicKey || "").trim();
      if (!k) {
        return {
          loadedCount: 0,
          knownTotalCount: 0,
          hasMore: false,
          nextBefore: "",
          exhausted: true,
          oldestEntryId: "",
          hydrated: false,
        };
      }
      const pen = state.model?.allPens?.find((p) => p.key === k || p.title === k) || null;
      const cached = hydratedTopicEntries.get(k) || [];
      const combined = mergeTopicEntriesChronological(pen && Array.isArray(pen.entries) ? pen.entries : [], cached);
      const loadedCount = combined.length;
      const oldestWithId = combined.find((e) => e && e.id && /^e\d+$/i.test(String(e.id).trim())) || combined[0] || null;
      const oldestEntryId = String(oldestWithId && oldestWithId.id || "").trim();
      const histItem = Array.isArray(state.historyTopics)
        ? state.historyTopics.find((h) => h && (String(h.topic || "").trim() === k || String(h.title || "").trim() === k))
        : null;
      const knownTotalCount = Math.max(0, Number(histItem && (histItem.entries ?? histItem.entryCount ?? histItem.count)) || 0);
      const paging = topicHistoryPaging.get(k) || null;
      const hydrated = hydratedTopicMeta.has(k);
      const nextBefore = String((paging && paging.nextBefore) || oldestEntryId || "").trim();

      let exhausted = Boolean(paging && paging.exhausted);
      if (!exhausted && hydrated && knownTotalCount > 0 && loadedCount >= knownTotalCount) {
        exhausted = true;
      }
      if (!exhausted && hydrated && loadedCount === 0 && !nextBefore) {
        exhausted = true;
      }
      const hasMore = !exhausted && Boolean(nextBefore);
      return {
        loadedCount,
        knownTotalCount,
        hasMore,
        nextBefore,
        exhausted,
        oldestEntryId,
        hydrated,
      };
    }

    function getHydratedTopicEntries(topicKey) {
      const k = String(topicKey || "").trim();
      if (!k) return [];
      const arr = hydratedTopicEntries.get(k);
      return Array.isArray(arr) ? arr : [];
    }

    function getHydratedTopicMeta(topicKey) {
      const k = String(topicKey || "").trim();
      if (!k) return null;
      return hydratedTopicMeta.get(k) || null;
    }

    function needsTopicHydration(topicKey) {
      const k = String(topicKey || "").trim();
      if (!k || k === "__free__") return false;
      const meta = hydratedTopicMeta.get(k);
      if (!meta) return true;
      const cachedEntries = hydratedTopicEntries.get(k);
      if ((!cachedEntries || cachedEntries.length === 0) && (Date.now() - meta.fetchedAtMs) > 10000) return true;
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
        zenMode,
        zenTopicKeys: Array.from(zenTopicKeys),
      };
    }

    function markPeerRead(peerId, explicitReadMs) {
      const k = String(peerId || "").trim();
      if (!k) return;
      const ts = Number.isFinite(Number(explicitReadMs)) ? Number(explicitReadMs) : nowFn();
      if (ts > Number(peerLastRead[k] || 0)) {
        peerLastRead[k] = ts;
        saveJsonMap(STORAGE_PEER_LAST_READ, peerLastRead);
        recompute("mark-peer-read");
      }
    }

    function recordPeerLatestMessage(peerId, msg) {
      const k = String(peerId || "").trim();
      if (!k || !msg || typeof msg !== "object") return;
      const prev = peerLatestMessages[k];
      const nextTs = msg.created_at ? (Date.parse(msg.created_at) || 0) : 0;
      const prevTs = prev && prev.created_at ? (Date.parse(prev.created_at) || 0) : 0;
      if (!prev || nextTs >= prevTs) {
        peerLatestMessages[k] = msg;
        recompute("peer-latest-msg");
      }
    }

    function layoutSignature(m) {
      if (!m) return "";
      const pSig = m.pens.map(p => `${p.key}:${p.state}:${p.agents.length}:${p.attentionTotal}:${p.hasWaitingTimer ? 1 : 0}:${p.timerCount || 0}:${p.pinned ? 1 : 0}:${p.hasUnread ? 1 : 0}:${p.unreadCount || 0}`).join("|");
      const mSig = m.machines.map(x => `${x.id}:${x.online ? 1 : 0}`).join("|");
      const peerSig = list(m.peers).map(p => `${p.id}:${p.online ? 1 : 0}:${p.status}`).join("|");
      const posSig = Object.entries(m.customSheepPositions || {}).sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => `${k}:${v.x},${v.y}`).join("|");
      const zenSig = `${m.zenMode ? 1 : 0}:${list(m.zenTopicKeys).join(",")}`;
      return pSig + "#" + mSig + "#" + peerSig + "#" + posSig + "#" + zenSig;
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
        quotaPrefs,
        timersSnap: state.timersSnap,
        allTopicsSnap: state.allTopicsSnap,
        identitySnap: state.identitySnap,
        peersSnap: state.peersSnap,
        peerLastRead,
        peerLatestMessages,
        resolvedCardIds: activeResolvedSet(),
        manualPenTopics,
        manualMeadowTopics,
        restoredArchiveTopics,
        meadowReleasedAt,
        customSheepPositions,
        autoPenIdleMs,
        openTopicKey,
        hideDrawerActivity,
        zenMode,
        zenTopicKeys,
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
      let zenDirty = false;
      let needsReflow = false;

      // Resolve any pending Zen-mode topic creations (including async Router topic classification
      // and temporary/draft -> formal topic name renames on the same root_id/entryId).
      if (pendingZenAutoEnrolls.length > 0) {
        const allPenKeys = new Set(model.allPens.map((p) => p && p.key).filter(Boolean));
        for (let i = pendingZenAutoEnrolls.length - 1; i >= 0; i--) {
          const rec = pendingZenAutoEnrolls[i];
          if (!rec || rec.cancelled || (rec.expiresAtMs && nowMs > rec.expiresAtMs)) {
            pendingZenAutoEnrolls.splice(i, 1);
            continue;
          }
          const resolvedKey = resolvePendingZenAutoEnroll(rec, state.superSnap, model, nowMs);
          if (resolvedKey && resolvedKey !== rec.enrolledTopicKey) {
            const prevEnrolled = rec.enrolledTopicKey;
            if (!zenTopicKeys.has(resolvedKey)) {
              zenTopicKeys.add(resolvedKey);
              zenDirty = true;
            }
            if (prevEnrolled && prevEnrolled !== resolvedKey && !allPenKeys.has(prevEnrolled)) {
              if (zenTopicKeys.delete(prevEnrolled)) zenDirty = true;
            }
            rec.enrolledTopicKey = resolvedKey;
            if (manualPenTopics.delete(resolvedKey)) penDirty = true;
            if (!manualMeadowTopics.has(resolvedKey)) {
              manualMeadowTopics.add(resolvedKey);
              meadowDirty = true;
            }
            if (Number(meadowReleasedAt[resolvedKey] || 0) < nowMs) {
              meadowReleasedAt[resolvedKey] = nowMs;
              releasedDirty = true;
            }
            needsReflow = true;
          }
        }
      }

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
            const activelyViewingOpenDrawer = tp.key === openTopicKey && !(typeof document !== "undefined" && document.hidden);
            if (!activelyViewingOpenDrawer && !unreadFinishedTopics.has(tp.key)) {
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
      if (zenDirty) persistZenTopicKeys();

      if (needsReflow) {
        model = computePastureModel({
          superSnap: state.superSnap,
          stateSnap: state.stateSnap,
          quotaSnap: state.quotaSnap,
          quotaPrefs,
          timersSnap: state.timersSnap,
          allTopicsSnap: state.allTopicsSnap,
          identitySnap: state.identitySnap,
          peersSnap: state.peersSnap,
          peerLastRead,
          peerLatestMessages,
          resolvedCardIds: activeResolvedSet(),
          manualPenTopics,
          manualMeadowTopics,
          restoredArchiveTopics,
          meadowReleasedAt,
          customSheepPositions,
          autoPenIdleMs,
          openTopicKey,
          hideDrawerActivity,
          zenMode,
          zenTopicKeys,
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

    async function loadPeerLatestPreviews(rawPeers) {
      const candidates = list(rawPeers).filter((p) => {
        if (!p || !p.id) return false;
        const st = String(p.status || "").toLowerCase();
        if (st !== "active" && st !== "paused") return false;
        return Number(p.today_count || 0) > 0 || Boolean(p.last_active_at);
      }).slice(0, 6);
      if (!candidates.length) return;
      let changed = false;
      for (const p of candidates) {
        const pid = String(p.id).trim();
        const prev = peerPreviewFetchedAt.get(pid);
        const activeAt = String(p.last_active_at || "");
        const todayCount = Number(p.today_count || 0);
        if (prev && prev.activeAt === activeAt && prev.todayCount === todayCount) continue;
        peerPreviewFetchedAt.set(pid, { activeAt, todayCount, at: Date.now() });
        try {
          const page = await fetchJson(`../../api/super/peers/${encodeURIComponent(pid)}/messages?limit=1`);
          const latest = Array.isArray(page?.messages) && page.messages.length ? page.messages[0] : null;
          if (latest && typeof latest === "object") {
            peerLatestMessages[pid] = latest;
            changed = true;
          }
        } catch (_) {
          // Graceful ignore on single peer preview failure
        }
      }
      if (changed) recompute("peer-previews");
    }

    async function loadAllTopics(force) {
      const now = Date.now();
      if (!force && allTopicsFetchFailedAt && (now - allTopicsFetchFailedAt) < 30000) return;
      if (!force && lastAllTopicsFetchAt && (now - lastAllTopicsFetchAt) < 30000) return;
      lastAllTopicsFetchAt = now;
      state.allTopicsLoading = true;
      try {
        const data = await fetchJson("../../api/super/topics?limit=1000");
        const norm = (data && typeof data === "object" && Array.isArray(data.topics))
          ? { topics: data.topics }
          : { topics: [] };
        const fp = JSON.stringify(norm);
        allTopicsFetchFailedAt = 0;
        state.allTopicsLoading = false;
        if (fp !== lastRaw.allTopicsSnap) {
          lastRaw.allTopicsSnap = fp;
          state.allTopicsSnap = norm;
          recompute("all-topics");
        }
      } catch (err) {
        state.allTopicsLoading = false;
        allTopicsFetchFailedAt = Date.now();
      }
    }

    async function loadPeers(force) {
      const now = Date.now();
      if (!force && peersFetchFailedAt && (now - peersFetchFailedAt) < 30000) return;
      if (!force && lastPeersFetchAt && (now - lastPeersFetchAt) < 4000) return;
      lastPeersFetchAt = now;
      try {
        const data = await fetchJson("../../api/super/peers");
        state.peersSnap = (data && typeof data === "object") ? data : { enabled: true, peers: [] };
        peersFetchFailedAt = 0;
        recompute("peers");
        if (Array.isArray(state.peersSnap.peers) && state.peersSnap.peers.length > 0) {
          loadPeerLatestPreviews(state.peersSnap.peers);
        }
      } catch (err) {
        peersFetchFailedAt = Date.now();
        if (err && (err.status === 404 || err.status === 503)) {
          state.peersSnap = { enabled: false, peers: [] };
          recompute("peers-unavailable");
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
        loadAllTopics(false);
        loadPeers(false);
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
          const prevPeersSum = state.superSnap?.peers_summary ? JSON.stringify(state.superSnap.peers_summary) : "";
          state[key] = JSON.parse(rawStr);
          recompute(key);
          if (key === "superSnap") {
            if (state.superSnap?.timers_count !== prevTimers || (!state.timersSnap && (state.superSnap?.timers_count || 0) > 0)) {
              loadTimers();
            }
            const nextPeersSum = state.superSnap?.peers_summary ? JSON.stringify(state.superSnap.peers_summary) : "";
            if (nextPeersSum !== prevPeersSum) {
              loadPeers(true);
            }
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
      loadAllTopics(false);
      loadPeers(true);
      peersTimer = setInterval(() => {
        if (!document.hidden) loadPeers(false);
      }, 30000);
      autoPenTimer = setInterval(() => {
        if (!document.hidden && autoPenIdleMs > 0) recompute("auto-pen-tick");
      }, 30000);
      if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", () => {
          if (!document.hidden) {
            loadIdentity(false);
            loadAllTopics(false);
            loadPeers(false);
            recompute("visibility");
          }
        });
      }
      if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
        window.addEventListener("storage", (ev) => {
          if (ev && (ev.key === MAIN_READ_CURSOR_KEY || ev.key === STORAGE_AUTO_PEN_IDLE_MS || ev.key === STORAGE_AUTO_PEN_UNIT || ev.key === STORAGE_QUOTA_PREFS || ev.key === STORAGE_SHEEP_POSITIONS || ev.key === STORAGE_ZEN_TOPICS || ev.key === STORAGE_ZEN_MODE || ev.key === null)) {
            if ((ev.key === STORAGE_AUTO_PEN_IDLE_MS || ev.key === null) && storage) {
              autoPenIdleMs = normalizeAutoPenIdleMs(storage.getItem(STORAGE_AUTO_PEN_IDLE_MS));
            }
            if ((ev.key === STORAGE_AUTO_PEN_UNIT || ev.key === null) && storage) {
              const u = storage.getItem(STORAGE_AUTO_PEN_UNIT);
              autoPenUnit = AUTO_PEN_UNITS.some((x) => x.key === u) ? u : "day";
            }
            if ((ev.key === STORAGE_QUOTA_PREFS || ev.key === null) && storage) {
              try {
                const rawQp = storage.getItem(STORAGE_QUOTA_PREFS);
                quotaPrefs = normalizeQuotaPrefs(rawQp ? JSON.parse(rawQp) : null);
              } catch (_) {
                quotaPrefs = normalizeQuotaPrefs(null);
              }
            }
            if ((ev.key === STORAGE_SHEEP_POSITIONS || ev.key === null) && storage) {
              customSheepPositions = normalizeCustomSheepPositions(loadJsonMap(STORAGE_SHEEP_POSITIONS));
            }
            if ((ev.key === STORAGE_ZEN_TOPICS || ev.key === null) && storage) {
              const nextZenKeys = normalizeZenTopicKeys(loadJsonSet(STORAGE_ZEN_TOPICS));
              zenTopicKeys.clear();
              for (const k of nextZenKeys) zenTopicKeys.add(k);
            }
            if ((ev.key === STORAGE_ZEN_MODE || ev.key === null) && storage) {
              const savedZen = storage.getItem(STORAGE_ZEN_MODE);
              zenMode = savedZen === "1" || savedZen === "true";
            }
            recompute("main-read-cursor");
          }
        });
      }
    }

    function stop() {
      if (es) es.close();
      if (autoPenTimer) clearInterval(autoPenTimer);
      if (peersTimer) clearInterval(peersTimer);
    }

    return {
      state,
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      start,
      stop,
      loadTimers,
      loadAllTopics,
      loadIdentity,
      loadPeers,
      markPeerRead,
      recordPeerLatestMessage,
      markCardResolved,
      getResolvedChoice,
      getResolvedChoices,
      sendTopicToPen,
      releaseTopicToMeadow,
      getCustomSheepPositions,
      getCustomSheepPosition,
      setCustomSheepPosition,
      clearCustomSheepPosition,
      clearAllCustomSheepPositions,
      getQuotaPrefs,
      setQuotaPrefs,
      getAutoPenIdleMs,
      getAutoPenUnit,
      setAutoPenIdleMs,
      setOpenTopicKey,
      getHideDrawerActivity,
      setHideDrawerActivity,
      getZenTopicKeys,
      isZenTopic,
      addZenTopic,
      removeZenTopic,
      toggleZenTopic,
      setZenTopicKeys,
      clearZenTopics,
      renameZenTopic,
      snapshotKnownTopicKeys,
      registerZenTopicCreation,
      getPendingZenAutoEnrolls,
      getZenMode,
      setZenMode,
      toggleZenMode,
      markTopicRead,
      setHydratedEntries,
      setHydratedTopicEntries,
      prependTopicHistoryEntries,
      getTopicHistoryState,
      getHydratedTopicEntries,
      getHydratedTopicMeta,
      needsTopicHydration,
      getPersistenceState,
      recompute,
      getModel: () => state.model,
    };
  }

  const HISTORY_SEARCH_DEBOUNCE_MS = 260;

  /**
   * Search meadow active topics and barn historical topics cleanly for HUD spotlight + palette.
   * Supports space-separated multi-term queries matching Collie native Cmd+K.
   */
  function searchTopics(model, rawQuery) {
    const q = String(rawQuery || "").trim().toLowerCase();
    if (!model || !q) return { meadow: [], barn: [], total: 0 };
    const terms = [...new Set(q.split(/\s+/).filter(Boolean))];
    if (!terms.length) return { meadow: [], barn: [], total: 0 };
    const matches = (tp) => {
      if (!tp) return false;
      const parts = [tp.title || "", tp.preview || "", tp.latestSummary || "", tp.stateLabel || ""];
      if (Array.isArray(tp.agents)) {
        for (const a of tp.agents) {
          parts.push(a.label || "", a.name || "", a.kind || "", a.model || "");
        }
      }
      const hay = parts.join(" ").toLowerCase();
      return terms.every((tm) => hay.includes(tm));
    };
    const meadow = (model.meadowTopics || []).filter(matches).slice(0, 6);
    const barn = (model.barnTopics || []).filter(matches).slice(0, 6);
    return { meadow, barn, total: meadow.length + barn.length };
  }

  /**
   * Deduplicate & aggregate Collie Hub /api/super/search results by canonical `topic` field,
   * keeping ONLY historical cold topics not already covered by the local pasture model.
   * Never mutates or pollutes model.meadowTopics / model.barnTopics.
   */
  function aggregateSearchHistoryTopics(searchData, model, rawQuery, opts) {
    const cfg = opts || {};
    const results = Array.isArray(searchData?.results) ? searchData.results : [];
    if (!results.length) return [];

    const excludeLocal = cfg.excludeLocal !== false;
    const maxItems = Math.max(1, Math.min(50, Number(cfg.maxItems) || 8));
    const qLower = String(rawQuery || searchData?.query || "").trim().toLowerCase();

    const localKeys = new Set();
    if (cfg.excludeKeys) {
      for (const k of toStringSet(cfg.excludeKeys)) localKeys.add(k);
    }
    if (excludeLocal && model && typeof model === "object") {
      const addLocal = (arr, skipColdArchive) => {
        if (!Array.isArray(arr)) return;
        for (const tp of arr) {
          if (!tp || tp.isFreePasture || tp.isTimerOnly) continue;
          if (skipColdArchive && tp.isArchive) continue;
          const k = String(tp.key || "").trim();
          const t = String(tp.title || "").trim();
          if (k) localKeys.add(k);
          if (t) localKeys.add(t);
        }
      };
      addLocal(model.allPens, false);
      addLocal(model.meadowTopics, false);
      // Exclude recent /api/super barn topics (they already have full preview/entries locally),
      // while allowing cold archive topics from /api/super/topics to surface body-text hits via /api/super/search
      // unless already matched & passed in cfg.excludeKeys!
      addLocal(model.barnTopics, true);
    }

    const buckets = new Map();
    for (const item of results) {
      if (!item || typeof item !== "object") continue;
      const kind = String(item.kind || "entry").toLowerCase();
      // Only chat entries and topic summaries map cleanly to historical conversation topics
      if (kind !== "entry" && kind !== "topic") continue;
      const routeTopic = item.route && typeof item.route === "object" ? item.route.topic : "";
      const topicName = String(
        item.topic
        || routeTopic
        || (kind === "topic" ? (item.title || item.id) : "")
        || ""
      ).trim();
      if (!topicName || topicName === "__free__") continue;
      if (excludeLocal && localKeys.has(topicName)) continue;

      let bucket = buckets.get(topicName);
      if (!bucket) {
        bucket = {
          key: topicName,
          title: topicName,
          isArchive: true,
          state: "archive",
          stateLabel: "历史归档",
          hitCount: 0,
          latestAt: "",
          latestMsgMs: 0,
          latestSummary: "",
          preview: "",
          maxScore: -Infinity,
          titleExact: Boolean(qLower && topicName.toLowerCase() === qLower),
          titleMatch: Boolean(qLower && topicName.toLowerCase().includes(qLower)),
          seenIds: new Set(),
          hits: [],
        };
        buckets.set(topicName, bucket);
      }

      const rawId = String(item.id || "").trim();
      const at = String(item.at || "").trim();
      const atMs = Date.parse(at) || 0;
      const snippet = String(item.snippet || item.text || "").replace(/\s+/g, " ").trim();
      const score = Number.isFinite(Number(item.score)) ? Number(item.score) : 0;
      if (score > bucket.maxScore) bucket.maxScore = score;

      if (kind === "entry") {
        const dedupKey = rawId || `${at}:${snippet.slice(0, 48)}`;
        if (!bucket.seenIds.has(dedupKey)) {
          bucket.seenIds.add(dedupKey);
          bucket.hitCount += 1;
          bucket.hits.push({
            id: rawId || `search_${bucket.hitCount}`,
            role: String(item.role || "collie").toLowerCase(),
            at,
            text: snippet,
            topic: topicName,
          });
        }
      } else if (bucket.hitCount === 0) {
        bucket.hitCount = 1;
      }

      if (atMs > bucket.latestMsgMs || (!bucket.latestAt && at)) {
        bucket.latestMsgMs = atMs;
        bucket.latestAt = at;
        if (snippet && (kind === "entry" || !bucket.latestSummary)) {
          bucket.latestSummary = snippet;
          bucket.preview = snippet;
        }
      } else if (!bucket.latestSummary && snippet && kind === "entry") {
        bucket.latestSummary = snippet;
        bucket.preview = snippet;
      }
    }

    const items = Array.from(buckets.values()).map((b) => {
      b.hits.sort((a, c) => (Date.parse(a.at || 0) || 0) - (Date.parse(c.at || 0) || 0));
      if (!b.latestSummary && b.hits.length) {
        const lastSnippet = b.hits[b.hits.length - 1].text || "";
        b.latestSummary = lastSnippet;
        b.preview = lastSnippet;
      }
      return {
        key: b.key,
        title: b.title,
        isArchive: true,
        state: "archive",
        stateLabel: "历史归档",
        hitCount: Math.max(1, b.hitCount),
        latestAt: b.latestAt,
        latestMsgMs: b.latestMsgMs,
        latestSummary: b.latestSummary,
        preview: b.preview,
        maxScore: Number.isFinite(b.maxScore) ? b.maxScore : 0,
        titleExact: b.titleExact,
        titleMatch: b.titleMatch,
        hits: b.hits.slice(-24),
      };
    });

    items.sort((a, b) => {
      if (a.titleExact !== b.titleExact) return a.titleExact ? -1 : 1;
      if (a.titleMatch !== b.titleMatch) return a.titleMatch ? -1 : 1;
      if (b.latestMsgMs !== a.latestMsgMs) return b.latestMsgMs - a.latestMsgMs;
      if (b.hitCount !== a.hitCount) return b.hitCount - a.hitCount;
      return b.maxScore - a.maxScore;
    });

    return items.slice(0, maxItems);
  }

  /**
   * Race-free debounced controller for Collie Hub /api/super/search fallback queries.
   * Combines debounce timer + AbortController cancellation + monotonic request sequence guard.
   */
  function createHistorySearchController(opts) {
    const cfg = opts || {};
    const searchFn = typeof cfg.searchFn === "function" ? cfg.searchFn : null;
    const debounceMs = Math.max(0, Number.isFinite(Number(cfg.debounceMs)) ? Number(cfg.debounceMs) : HISTORY_SEARCH_DEBOUNCE_MS);
    const onUpdate = typeof cfg.onUpdate === "function" ? cfg.onUpdate : () => {};
    const setTimer = typeof cfg.setTimeout === "function" ? cfg.setTimeout : setTimeout;
    const clearTimer = typeof cfg.clearTimeout === "function" ? cfg.clearTimeout : clearTimeout;
    const AbortCtor = cfg.AbortController || (typeof AbortController !== "undefined" ? AbortController : null);

    let timer = null;
    let activeController = null;
    let seq = 0;
    let state = {
      query: "",
      status: "idle", // "idle" | "loading" | "done" | "error"
      rawData: null,
      error: "",
      seq: 0,
    };

    function snapshot() {
      return { ...state };
    }

    function abortInFlight() {
      if (activeController) {
        try { activeController.abort(); } catch (_) {}
        activeController = null;
      }
    }

    function clearPendingTimer() {
      if (timer !== null) {
        clearTimer(timer);
        timer = null;
      }
    }

    function emit() {
      onUpdate(snapshot());
    }

    async function execute(cleanQuery, reqSeq) {
      if (!searchFn) {
        if (reqSeq !== seq) return null;
        state = { query: cleanQuery, status: "done", rawData: { query: cleanQuery, results: [], total: 0 }, error: "", seq: reqSeq };
        emit();
        return state.rawData;
      }
      abortInFlight();
      const ctrl = AbortCtor ? new AbortCtor() : null;
      activeController = ctrl;
      try {
        const data = await searchFn(cleanQuery, ctrl ? ctrl.signal : undefined);
        if (reqSeq !== seq || (ctrl && ctrl.signal && ctrl.signal.aborted)) {
          return null;
        }
        if (activeController === ctrl) activeController = null;
        state = {
          query: cleanQuery,
          status: "done",
          rawData: data && typeof data === "object" ? data : { query: cleanQuery, results: [], total: 0 },
          error: "",
          seq: reqSeq,
        };
        emit();
        return state.rawData;
      } catch (err) {
        if (activeController === ctrl) activeController = null;
        if (reqSeq !== seq || (ctrl && ctrl.signal && ctrl.signal.aborted) || (err && err.name === "AbortError")) {
          return null;
        }
        state = {
          query: cleanQuery,
          status: "error",
          rawData: null,
          error: (err && err.message) ? String(err.message) : "历史检索失败",
          seq: reqSeq,
        };
        emit();
        return null;
      }
    }

    function cancel(cancelOpts) {
      const silent = Boolean(cancelOpts && cancelOpts.silent);
      clearPendingTimer();
      abortInFlight();
      const wasActive = state.status !== "idle" || state.query !== "";
      seq += 1;
      state = { query: "", status: "idle", rawData: null, error: "", seq };
      if (!silent && wasActive) emit();
    }

    function schedule(rawQuery) {
      const q = String(rawQuery || "").trim();
      clearPendingTimer();
      if (!q) {
        cancel();
        return;
      }
      if (q === state.query && (state.status === "loading" || state.status === "done")) {
        return;
      }
      abortInFlight();
      const reqSeq = ++seq;
      state = { query: q, status: "loading", rawData: null, error: "", seq: reqSeq };
      emit();
      timer = setTimer(() => {
        timer = null;
        execute(q, reqSeq);
      }, debounceMs);
    }

    async function runNow(rawQuery) {
      const q = String(rawQuery || "").trim();
      clearPendingTimer();
      if (!q) {
        cancel();
        return null;
      }
      if (q === state.query && state.status === "done") {
        return state.rawData;
      }
      const reqSeq = ++seq;
      state = { query: q, status: "loading", rawData: null, error: "", seq: reqSeq };
      emit();
      return execute(q, reqSeq);
    }

    return {
      schedule,
      runNow,
      cancel,
      getState: snapshot,
    };
  }

  const MESSAGE_ACTIVITY_KINDS = new Set([
    "activity", "event", "system", "status", "tool", "tool_call", "worker", "worker_event", "notice",
  ]);

  function isNotifiableCollieEntry(entry) {
    if (!entry || typeof entry !== "object") return false;
    if (entry.isActivity === true || entry.activity === true) return false;
    const role = String(entry.role || "").trim().toLowerCase();
    if (role !== "collie") return false;
    const kind = String(entry.kind || entry.type || "").trim().toLowerCase();
    if (kind && MESSAGE_ACTIVITY_KINDS.has(kind)) return false;
    return true;
  }

  /**
   * Return true when a topic still has active running Agents or Router work in flight.
   */
  function isTopicTaskInProgress(topic) {
    if (!topic || typeof topic !== "object") return false;
    if (Number(topic.workingCount || 0) > 0) return true;
    if (topic.routerBusy === true) return true;
    if (topic.state === "working") return true;
    if (Array.isArray(topic.agents) && topic.agents.some((a) => a && a.state === "working")) return true;
    return false;
  }

  const AGENT_FINISH_REPORT_WINDOW_MS = 60 * 1000;

  /**
   * Unified notification policy gate for `notifyOnlyOnTaskFinish` ("仅 Agent 结束时通知"):
   * - "attention" (pending decision/approval card or blocked/error Agent): ALWAYS notifies.
   * - "agent_complete" (any single associated Agent finished, even if sibling Agents still run): ALWAYS notifies.
   * - "complete" (topic transitioned working -> idle): notifies when idle or an Agent just finished.
   * - "progress" / "start" (intermediate work-start bubble): silent when notifyOnlyOnTaskFinish is enabled.
   * - "message" (new Collie reply):
   *   - when disabled: always notifies;
   *   - when enabled: notifies if NO Agent is running on the topic (direct/final reply), OR if an
   *     associated Agent just finished / this message is its completion wrap-up report (even while
   *     other Agents in the same topic are still running); otherwise silences intermediate output.
   */
  function shouldNotifyTopicEvent({ eventType, topic, notifyOnlyOnTaskFinish, hasCompletedAgent, isAgentFinishReport } = {}) {
    const kind = String(eventType || "message").trim().toLowerCase();
    if (kind === "attention") return true;
    if (kind === "agent_complete") return true;
    if (kind === "complete") return !isTopicTaskInProgress(topic) || Boolean(hasCompletedAgent);
    if (kind === "progress" || kind === "start") return !Boolean(notifyOnlyOnTaskFinish);
    if (!notifyOnlyOnTaskFinish) return true;
    if (Boolean(hasCompletedAgent) || Boolean(isAgentFinishReport)) return true;
    return !isTopicTaskInProgress(topic);
  }

  /**
   * Detect individual Agent completions (working -> done/idle/barn/scheduled/gone, excluding attention/error)
   * across all topics — including partial completions when sibling Agents on the SAME topic are still working!
   */
  function detectCompletedAgents(tracker, model, hasSuperSnap, opts) {
    if (!tracker || !model || !hasSuperSnap) return [];
    if (!(tracker.workingAgents instanceof Map)) tracker.workingAgents = new Map();
    if (!(tracker.knownEndedAgents instanceof Set)) tracker.knownEndedAgents = new Set();

    const cfg = opts && typeof opts === "object" ? opts : {};
    const nowMs = Number.isFinite(Number(cfg.nowMs)) ? Number(cfg.nowMs) : Date.now();
    const pens = list(model.allPens);
    const penByKey = new Map();
    const penByTitle = new Map();
    for (const pen of pens) {
      if (!pen || !pen.key) continue;
      penByKey.set(pen.key, pen);
      if (pen.title) penByTitle.set(pen.title, pen);
    }

    const resolveTopicForAgent = (ag, fallbackPen) => {
      if (fallbackPen && fallbackPen.key) return fallbackPen;
      const t = String(ag && ag.topic || "").trim();
      if (t) {
        return penByKey.get(t) || penByTitle.get(t) || { key: t, title: t, workingCount: 0 };
      }
      return { key: "__free__", title: "自由牧场", workingCount: 0 };
    };

    const nextWorking = new Map();
    const attentionNow = new Set();
    const endedNow = new Map();

    const inspectAgent = (ag, fallbackPen, forceEnded) => {
      if (!ag || typeof ag !== "object") return;
      const name = String(ag.name || "").trim();
      if (!name) return;
      const st = String(ag.state || "").trim().toLowerCase();
      const rawStatus = String(ag.status || "").trim().toLowerCase();
      const topicPen = resolveTopicForAgent(ag, fallbackPen);
      const isErrOrBlocked = !forceEnded && (
        st === "attention"
        || (!ag.silencedBlocked && (rawStatus === "blocked" || rawStatus === "error" || rawStatus === "failed"))
      );
      if (isErrOrBlocked) {
        attentionNow.add(name);
        return;
      }
      const isWorking = !forceEnded && st === "working";
      if (isWorking) {
        nextWorking.set(name, {
          name,
          label: String(ag.label || name).trim() || name,
          topicKey: topicPen.key,
          topicTitle: topicPen.title || topicPen.key,
        });
        return;
      }
      const isEnded = forceEnded
        || st === "barn"
        || st === "idle"
        || st === "scheduled"
        || ag.ended === true
        || ag.stopped === true
        || ag.hibernating === true
        || rawStatus === "done"
        || rawStatus === "stopped"
        || rawStatus === "gone";
      if (isEnded && !nextWorking.has(name)) {
        const endedAtMs = Math.max(
          Date.parse(ag.endedAt || ag.ended_at || 0) || 0,
          Date.parse(ag.reportAt || ag.report_at || 0) || 0
        );
        const prev = endedNow.get(name);
        if (!prev || endedAtMs >= prev.endedAtMs) {
          endedNow.set(name, {
            name,
            label: String(ag.label || name).trim() || name,
            topicKey: topicPen.key,
            topicTitle: topicPen.title || topicPen.key,
            endedAtMs,
          });
        }
      }
    };

    for (const pen of pens) {
      if (!pen) continue;
      for (const ag of list(pen.agents)) inspectAgent(ag, pen, false);
      for (const bag of list(pen.barnAgents)) inspectAgent(bag, pen, true);
    }
    for (const ag of list(model.liveAgents)) inspectAgent(ag, null, false);
    for (const bag of list(model.barnAgents)) inspectAgent(bag, null, true);

    if (!tracker.initialized) {
      tracker.initialized = true;
      tracker.seededAtMs = nowMs;
      tracker.workingAgents = nextWorking;
      tracker.knownEndedAgents = new Set(endedNow.keys());
      return [];
    }

    const completed = [];
    const seenCompleted = new Set();
    const pushCompleted = (info, fallbackPen) => {
      if (!info || !info.name || seenCompleted.has(info.name)) return;
      seenCompleted.add(info.name);
      const pen = penByKey.get(info.topicKey) || fallbackPen || null;
      const remainingWorkingCount = pen ? Math.max(0, Number(pen.workingCount || 0)) : 0;
      completed.push({
        agentName: info.name,
        agentLabel: info.label || info.name,
        topicKey: info.topicKey,
        topicTitle: (pen && pen.title) || info.topicTitle || info.topicKey,
        remainingWorkingCount,
        allTopicAgentsFinished: remainingWorkingCount === 0 && !(pen && pen.routerBusy === true),
        completedAtMs: nowMs,
      });
    };

    // 1. Agents that were previously working and are now no longer working (and not blocked/error)
    for (const [name, prevInfo] of tracker.workingAgents.entries()) {
      if (nextWorking.has(name) || attentionNow.has(name)) continue;
      const endInfo = endedNow.get(name);
      pushCompleted(endInfo || prevInfo, penByKey.get((endInfo || prevInfo).topicKey));
    }

    // 2. Fast Agents that started and finished strictly between two SSE frames after initial bootstrap
    const seededAtMs = Number(tracker.seededAtMs || 0);
    for (const [name, endInfo] of endedNow.entries()) {
      if (tracker.workingAgents.has(name) || tracker.knownEndedAgents.has(name)) continue;
      if (nextWorking.has(name) || attentionNow.has(name)) continue;
      if (endInfo.endedAtMs > seededAtMs) {
        pushCompleted(endInfo, penByKey.get(endInfo.topicKey));
      }
    }

    // Update tracker state: resumed working agents leave knownEndedAgents so future completions notify again
    tracker.workingAgents = nextWorking;
    for (const name of nextWorking.keys()) {
      tracker.knownEndedAgents.delete(name);
    }
    for (const name of endedNow.keys()) {
      tracker.knownEndedAgents.add(name);
    }
    for (const c of completed) {
      tracker.knownEndedAgents.add(c.agentName);
    }
    if (tracker.knownEndedAgents.size > 2000) {
      tracker.knownEndedAgents = new Set(Array.from(tracker.knownEndedAgents).slice(-1000));
    }

    return completed;
  }

  /**
   * Detect genuinely NEW Collie messages across topics via monotonic per-topic/global entry tracking.
   * - Never false-triggers on initial bootstrap, older history pagination, or cold archive hydration.
   * - Always advances tracker cursors even when suppressed, so toggling `notifyOnlyOnTaskFinish` off
   *   later never replays already-silenced intermediate progress messages.
   * - Associates per-Agent completions (including partial completions while sibling Agents still run)
   *   with wrap-up messages so individual Agent finish reports notify cleanly even in multi-Agent topics.
   */
  function detectNewTopicMessages(tracker, model, hasSuperSnap, opts) {
    const empty = { events: [], notifyEvents: [], suppressedEvents: [] };
    if (!tracker || !model || !hasSuperSnap) return empty;
    if (!(tracker.knownEntryIds instanceof Set)) tracker.knownEntryIds = new Set();
    if (!(tracker.knownMaxByTopic instanceof Map)) tracker.knownMaxByTopic = new Map();
    if (!(tracker.knownMaxTsByTopic instanceof Map)) tracker.knownMaxTsByTopic = new Map();
    if (!(tracker.pendingAgentFinishByTopic instanceof Map)) tracker.pendingAgentFinishByTopic = new Map();
    if (!Number.isFinite(Number(tracker.maxEntryNum))) tracker.maxEntryNum = 0;

    const cfg = opts && typeof opts === "object" ? opts : {};
    const notifyOnlyOnTaskFinish = Boolean(cfg.notifyOnlyOnTaskFinish);
    const nowMs = Number.isFinite(Number(cfg.nowMs)) ? Number(cfg.nowMs) : Date.now();
    const pens = list(model.allPens);

    const sameTickCompletedByTopic = new Map();
    for (const ca of list(cfg.completedAgents)) {
      if (!ca || !ca.topicKey) continue;
      const tk = String(ca.topicKey).trim();
      if (!tk) continue;
      if (!sameTickCompletedByTopic.has(tk)) sameTickCompletedByTopic.set(tk, []);
      sameTickCompletedByTopic.get(tk).push(ca);
      const q = tracker.pendingAgentFinishByTopic.get(tk) || [];
      q.push({
        agentName: String(ca.agentName || ""),
        agentLabel: String(ca.agentLabel || ca.agentName || ""),
        atMs: Number.isFinite(Number(ca.completedAtMs)) ? Number(ca.completedAtMs) : nowMs,
      });
      tracker.pendingAgentFinishByTopic.set(tk, q.slice(-8));
    }

    // Prune expired pending agent-finish report slots
    for (const [tk, q] of tracker.pendingAgentFinishByTopic.entries()) {
      const fresh = q.filter((item) => item && (nowMs - Number(item.atMs || 0)) <= AGENT_FINISH_REPORT_WINDOW_MS);
      if (fresh.length) tracker.pendingAgentFinishByTopic.set(tk, fresh);
      else tracker.pendingAgentFinishByTopic.delete(tk);
    }

    const attentionIds = new Set();
    for (const c of list(model.attentionCards)) {
      if (!c) continue;
      if (c.entryId) attentionIds.add(String(c.entryId).trim());
      if (c.id) attentionIds.add(String(c.id).trim());
    }

    if (!tracker.initialized) {
      tracker.initialized = true;
      tracker.seededAtMs = nowMs;
      for (const pen of pens) {
        if (!pen || !pen.key) continue;
        let tMaxEn = tracker.knownMaxByTopic.get(pen.key) || 0;
        let tMaxTs = tracker.knownMaxTsByTopic.get(pen.key) || 0;
        for (const e of list(pen.entries)) {
          if (!isNotifiableCollieEntry(e)) continue;
          const eid = String(e.id || "").trim();
          const key = eid || `${pen.key}:${e.at || ""}:${String(e.text || "").slice(0, 40)}`;
          tracker.knownEntryIds.add(key);
          const en = entryIdNum(eid);
          if (en > tMaxEn) tMaxEn = en;
          if (en > tracker.maxEntryNum) tracker.maxEntryNum = en;
          const ts = Date.parse(e.at || 0) || 0;
          if (ts > tMaxTs) tMaxTs = ts;
        }
        tracker.knownMaxByTopic.set(pen.key, tMaxEn);
        tracker.knownMaxTsByTopic.set(pen.key, tMaxTs);
      }
      return empty;
    }

    const prevGlobalMax = Number(tracker.maxEntryNum || 0);
    const seededAtMs = Number(tracker.seededAtMs || 0);
    const events = [];
    const notifyEvents = [];
    const suppressedEvents = [];

    for (const pen of pens) {
      if (!pen || !pen.key) continue;
      const hadTopic = tracker.knownMaxByTopic.has(pen.key);
      const prevTopicMax = hadTopic ? Number(tracker.knownMaxByTopic.get(pen.key) || 0) : 0;
      const prevTopicTs = hadTopic ? Number(tracker.knownMaxTsByTopic.get(pen.key) || 0) : 0;
      let nextTopicMax = prevTopicMax;
      let nextTopicTs = prevTopicTs;
      const inProgress = isTopicTaskInProgress(pen);
      const sameTickCompletions = sameTickCompletedByTopic.get(pen.key) || [];
      const hasCompletedAgent = sameTickCompletions.length > 0;

      for (const e of list(pen.entries)) {
        if (!isNotifiableCollieEntry(e)) continue;
        const eid = String(e.id || "").trim();
        const key = eid || `${pen.key}:${e.at || ""}:${String(e.text || "").slice(0, 40)}`;
        const en = entryIdNum(eid);
        const ts = Date.parse(e.at || 0) || 0;
        const alreadyKnown = tracker.knownEntryIds.has(key);
        tracker.knownEntryIds.add(key);
        if (en > nextTopicMax) nextTopicMax = en;
        if (en > tracker.maxEntryNum) tracker.maxEntryNum = en;
        if (ts > nextTopicTs) nextTopicTs = ts;
        if (alreadyKnown) continue;

        let isNew = false;
        if (en > 0) {
          isNew = hadTopic
            ? (prevTopicMax > 0 ? en > prevTopicMax : en > prevGlobalMax)
            : (prevGlobalMax > 0 ? en > prevGlobalMax : true);
        } else {
          const tsFloor = Math.max(prevTopicTs, seededAtMs);
          isNew = ts > tsFloor;
        }
        if (!isNew) continue;

        const cleanText = String(e.text || "").replace(/\s+/g, " ").trim();
        const isAttention = Boolean(eid && attentionIds.has(eid));

        // Match & consume a pending per-Agent finish slot when a completion report arrives
        // (either in the same tick or shortly after the Agent ended while sibling Agents still run)
        let isAgentFinishReport = false;
        let matchedFinishedAgent = "";
        const pendingQ = tracker.pendingAgentFinishByTopic.get(pen.key);
        if (!isAttention && Array.isArray(pendingQ) && pendingQ.length > 0) {
          let hitIdx = pendingQ.findIndex((item) => {
            if (!item) return false;
            return (item.agentName && cleanText.includes(item.agentName))
              || (item.agentLabel && cleanText.includes(item.agentLabel));
          });
          if (hitIdx < 0) hitIdx = 0;
          const [consumed] = pendingQ.splice(hitIdx, 1);
          if (pendingQ.length === 0) tracker.pendingAgentFinishByTopic.delete(pen.key);
          isAgentFinishReport = true;
          matchedFinishedAgent = consumed ? String(consumed.agentName || "") : "";
        }

        const allowed = shouldNotifyTopicEvent({
          eventType: isAttention ? "attention" : "message",
          topic: pen,
          notifyOnlyOnTaskFinish,
          hasCompletedAgent,
          isAgentFinishReport,
        });
        const reason = isAttention
          ? "attention"
          : (hasCompletedAgent || isAgentFinishReport)
            ? "agent_finish"
            : !inProgress
              ? "idle_reply"
              : allowed
                ? "message"
                : "suppressed_in_progress";
        const preview = cleanText.length > 22 ? cleanText.slice(0, 21) + "…" : cleanText;
        const item = {
          topicKey: pen.key,
          topicTitle: pen.title || pen.key,
          entryId: eid,
          text: cleanText,
          preview: preview || "有新回复",
          inProgress,
          isAttention,
          isAgentFinishReport: Boolean(hasCompletedAgent || isAgentFinishReport),
          matchedFinishedAgent,
          reason,
          suppressed: !allowed,
        };
        events.push(item);
        if (allowed) notifyEvents.push(item);
        else suppressedEvents.push(item);
      }
      tracker.knownMaxByTopic.set(pen.key, nextTopicMax);
      tracker.knownMaxTsByTopic.set(pen.key, nextTopicTs);
    }

    if (tracker.knownEntryIds.size > 4000) {
      const keep = Array.from(tracker.knownEntryIds).slice(-2000);
      tracker.knownEntryIds = new Set(keep);
    }

    return { events, notifyEvents, suppressedEvents };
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
    ACTIVITY_ENTRY_KINDS,
    isDrawerActivityEntry,
    STORAGE_MANUAL_PEN,
    STORAGE_MANUAL_MEADOW,
    STORAGE_MEADOW_RELEASED_AT,
    STORAGE_AUTO_PEN_IDLE_MS,
    STORAGE_AUTO_PEN_UNIT,
    STORAGE_LAST_READ,
    STORAGE_LAST_READ_ENTRY,
    STORAGE_UNREAD_DONE,
    STORAGE_PEER_LAST_READ,
    STORAGE_QUOTA_PREFS,
    STORAGE_SHEEP_POSITIONS,
    STORAGE_ZEN_TOPICS,
    STORAGE_ZEN_MODE,
    MAIN_READ_CURSOR_KEY,
    COST_MASK_TEXT,
    DEFAULT_QUOTA_PREFS,
    MINUTE_MS,
    HOUR_MS,
    DAY_MS,
    PEER_ONLINE_WINDOW_MS,
    DEFAULT_RECENT_IDLE_WINDOW_MS,
    DEFAULT_AUTO_PEN_IDLE_MS,
    DEFAULT_MAX_INITIAL_RECENT_IDLE,
    HISTORY_SEARCH_DEBOUNCE_MS,
    AUTO_PEN_CUSTOM_VALUE,
    AUTO_PEN_UNITS,
    AUTO_PEN_OPTIONS,
    BARN_TIME_RANGES,
    normalizeAllHistoryTopics,
    filterBarnTopicsByRange,
    normalizeAutoPenIdleMs,
    isPresetAutoPenMs,
    parseCustomAutoPenInput,
    decomposeAutoPenDuration,
    formatAutoPenLabel,
    shouldAutoPenIdleTopic,
    entryIdNum,
    mergeTopicEntriesChronological,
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
    normalizeCustomSheepPosition,
    normalizeCustomSheepPositions,
    normalizeZenTopicKey,
    normalizeZenTopicKeys,
    normalizeZenAutoEnrollText,
    extractTopicCreationHints,
    resolvePendingZenAutoEnroll,
    computeZenViewSummary,
    normalizeQuotaPrefs,
    formatCurrencyAmount,
    parseQuotaCostFromNote,
    redactCostNote,
    normalizeQuotaCost,
    formatQuotaCostSummary,
    shortProviderName,
    extractPrimaryQuota,
    extractTokenSummary,
    isPeerOnline,
    normalizePeers,
    computePastureModel,
    isTopicTaskInProgress,
    shouldNotifyTopicEvent,
    detectCompletedAgents,
    detectNewTopicMessages,
    detectNewAttentionAlerts,
    searchTopics,
    aggregateSearchHistoryTopics,
    createHistorySearchController,
    createLiveStore,
  };

  global.ColliePastureStore = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);

/* Collie Pasture — Cmd+K / '/' Full-Text Search Palette (aligned with Collie native Cmd+K). */
(function (global) {
  "use strict";

  const SEARCH_DEBOUNCE_MS = 180;
  const SEARCH_TOPIC_COLLAPSED_N = 3;
  const SEARCH_AGENT_COLLAPSED_N = 3;
  const SEARCH_RECENT_EMPTY_MAX = 8;
  const SEARCH_LOCAL_REPLY_MAX = 15;
  const SEARCH_REMOTE_CHAT_LIMIT = 30;
  const SEARCH_REMOTE_TOPIC_LIMIT = 15;
  const SEARCH_REMOTE_WORKER_LIMIT = 20;

  function splitSearchTerms(q) {
    return [...new Set(String(q || "").trim().split(/\s+/).filter(Boolean))];
  }

  function normalizeTopicKey(raw) {
    return String(raw || "").trim().replace(/\s+/g, " ").toLowerCase();
  }

  function escapeRegExp(s) {
    return String(s || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function buildHighlightSegments(text, query) {
    const raw = String(text || "");
    if (!raw) return [];
    const terms = splitSearchTerms(query).sort((a, b) => b.length - a.length);
    if (!terms.length) return [{ text: raw, match: false }];
    const re = new RegExp("(" + terms.map(escapeRegExp).join("|") + ")", "gi");
    const out = [];
    let pos = 0;
    for (const m of raw.matchAll(re)) {
      const idx = Number(m.index);
      const hit = m[0];
      if (!hit) continue;
      if (idx > pos) out.push({ text: raw.slice(pos, idx), match: false });
      out.push({ text: hit, match: true });
      pos = idx + hit.length;
    }
    if (pos < raw.length) out.push({ text: raw.slice(pos), match: false });
    return out;
  }

  function appendHighlightedText(container, text, query) {
    if (!container) return container;
    const doc = container.ownerDocument || (typeof document !== "undefined" ? document : null);
    if (!doc) return container;
    const segs = buildHighlightSegments(text, query);
    for (const seg of segs) {
      if (!seg.text) continue;
      if (seg.match) {
        const mark = doc.createElement("mark");
        mark.className = "ss-mark";
        mark.textContent = seg.text;
        container.appendChild(mark);
      } else {
        container.appendChild(doc.createTextNode(seg.text));
      }
    }
    return container;
  }

  function extractSnippetAroundTerms(text, query, maxLen) {
    const cap = Math.max(24, Number(maxLen) || 110);
    const raw = String(text || "").replace(/\s+/g, " ").trim();
    if (!raw) return "";
    if (raw.length <= cap) return raw;
    const terms = splitSearchTerms(query).map((t) => t.toLowerCase());
    const low = raw.toLowerCase();
    let hitPos = -1;
    for (const t of terms) {
      const idx = low.indexOf(t);
      if (idx >= 0 && (hitPos < 0 || idx < hitPos)) hitPos = idx;
    }
    if (hitPos <= 20) return raw.slice(0, cap - 1).trimEnd() + "…";
    const start = Math.max(0, hitPos - 22);
    const end = Math.min(raw.length, start + cap - 2);
    return (start > 0 ? "…" : "") + raw.slice(start, end).trim() + (end < raw.length ? "…" : "");
  }

  function toValidTs(raw) {
    if (typeof raw === "number") return Number.isFinite(raw) && raw > 0 ? raw : 0;
    if (!raw) return 0;
    const n = Date.parse(String(raw));
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  function pad2(n) {
    return n < 10 ? "0" + n : String(n);
  }

  function formatCompactSearchTime(rawTs, nowMs) {
    const ms = toValidTs(rawTs);
    if (!ms) return "";
    const d = new Date(ms);
    const now = new Date(Number(nowMs) || Date.now());
    const hhmm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    if (
      d.getFullYear() === now.getFullYear()
      && d.getMonth() === now.getMonth()
      && d.getDate() === now.getDate()
    ) {
      return hhmm;
    }
    const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    if (
      d.getFullYear() === yest.getFullYear()
      && d.getMonth() === yest.getMonth()
      && d.getDate() === yest.getDate()
    ) {
      return `昨天 ${hhmm}`;
    }
    if (d.getFullYear() === now.getFullYear()) {
      return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hhmm}`;
    }
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }

  function formatFullSearchTime(rawTs) {
    const ms = toValidTs(rawTs);
    if (!ms) return "";
    const d = new Date(ms);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }

  function isMacPlatform(nav) {
    const n = nav || (typeof navigator !== "undefined" ? navigator : null);
    const plat = String((n && (n.userAgentData?.platform || n.platform || n.userAgent)) || "");
    return /Mac|iPhone|iPad|iPod/i.test(plat);
  }

  function isEditableTarget(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = String(el.tagName || "").toUpperCase();
    if (tag === "TEXTAREA" || tag === "SELECT") return true;
    if (tag === "INPUT") {
      const t = String(el.type || "text").toLowerCase();
      return t !== "button" && t !== "submit" && t !== "reset" && t !== "checkbox" && t !== "radio";
    }
    return Boolean(el.isContentEditable);
  }

  function shouldTriggerCmdKShortcut(ev, opts) {
    if (!ev || ev.defaultPrevented || ev.isComposing || ev.keyCode === 229) return false;
    const cfg = opts || {};
    if (cfg.gameModeActive || cfg.settingsModalOpen || cfg.lightboxOpen) return false;
    const key = String(ev.key || "").toLowerCase();
    return Boolean((ev.metaKey || ev.ctrlKey) && !ev.altKey && !ev.shiftKey && key === "k");
  }

  function shouldTriggerSlashShortcut(ev, opts) {
    if (!ev || ev.defaultPrevented || ev.isComposing || ev.keyCode === 229) return false;
    const cfg = opts || {};
    if (cfg.gameModeActive || cfg.settingsModalOpen || cfg.lightboxOpen) return false;
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return false;
    if (ev.key !== "/") return false;
    const active = cfg.activeElement !== undefined
      ? cfg.activeElement
      : (typeof document !== "undefined" ? document.activeElement : null);
    if (isEditableTarget(ev.target) || isEditableTarget(active)) return false;
    return true;
  }

  function shouldTriggerZenShortcut(ev, opts) {
    if (!ev || ev.defaultPrevented || ev.isComposing || ev.keyCode === 229) return false;
    const cfg = opts || {};
    if (cfg.gameModeActive || cfg.settingsModalOpen || cfg.lightboxOpen || cfg.searchModalOpen) return false;
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return false;
    const key = String(ev.key || "").toLowerCase();
    if (key !== "z") return false;
    const active = cfg.activeElement !== undefined
      ? cfg.activeElement
      : (typeof document !== "undefined" ? document.activeElement : null);
    if (isEditableTarget(ev.target) || isEditableTarget(active)) return false;
    return true;
  }

  function buildTopicLookup(model) {
    const byKey = new Map();
    const byNorm = new Map();
    const add = (arr, locationKind) => {
      if (!Array.isArray(arr)) return;
      for (const tp of arr) {
        if (!tp || tp.isFreePasture || tp.isTimerOnly) continue;
        const key = String(tp.key || tp.title || "").trim();
        if (!key) continue;
        const loc = tp.isArchive ? "archive" : locationKind;
        const rec = { topic: tp, locationKind: loc };
        if (!byKey.has(key)) byKey.set(key, rec);
        const nk = normalizeTopicKey(tp.title || key);
        if (nk && !byNorm.has(nk)) byNorm.set(nk, rec);
      }
    };
    if (model && typeof model === "object") {
      add(model.meadowTopics, "meadow");
      add(model.barnTopics, "barn");
      add(model.allPens, "barn");
    }
    return {
      find(topicName) {
        const clean = String(topicName || "").trim();
        if (!clean) return null;
        return byKey.get(clean) || byNorm.get(normalizeTopicKey(clean)) || null;
      },
    };
  }

  function collectRecentLocalTopics(model, maxItems) {
    const cap = Math.max(1, Number(maxItems) || SEARCH_RECENT_EMPTY_MAX);
    if (!model || typeof model !== "object") return [];
    const seen = new Set();
    const out = [];
    const pushList = (arr, locationKind) => {
      if (!Array.isArray(arr)) return;
      for (const tp of arr) {
        if (!tp || tp.isFreePasture || tp.isTimerOnly) continue;
        const key = String(tp.key || tp.title || "").trim();
        const nk = normalizeTopicKey(tp.title || key);
        if (!key || seen.has(nk || key)) continue;
        seen.add(nk || key);
        const loc = tp.isArchive ? "archive" : locationKind;
        const atMs = Number(tp.latestMsgMs) || toValidTs(tp.latestAt);
        const totalCount = Number(tp.totalCount) || (Array.isArray(tp.entries) ? tp.entries.length : 0);
        out.push({
          key: "tp:" + (nk || key),
          topicKey: key,
          title: String(tp.title || key).trim(),
          preview: String(tp.preview || tp.latestSummary || "").trim(),
          atMs,
          at: tp.latestAt || "",
          totalCount,
          locationKind: loc,
          state: tp.state || (loc === "archive" ? "archive" : "idle"),
          stateLabel: loc === "meadow"
            ? (tp.stateLabel || "草地")
            : (loc === "archive" ? "历史归档" : "羊圈"),
          topicObj: tp,
          local: true,
        });
      }
    };
    pushList(model.meadowTopics, "meadow");
    pushList(model.barnTopics, "barn");
    out.sort((a, b) => {
      const locScore = (x) => (x.locationKind === "meadow" ? 0 : x.locationKind === "barn" ? 1 : 2);
      if (locScore(a) !== locScore(b)) return locScore(a) - locScore(b);
      return (b.atMs || 0) - (a.atMs || 0);
    });
    return out.slice(0, cap);
  }

  function collectLocalTopicResults(model, rawQuery) {
    const q = String(rawQuery || "").trim().toLowerCase();
    if (!model || !q) return [];
    const terms = splitSearchTerms(q);
    if (!terms.length) return [];

    const seen = new Set();
    const scored = [];
    const scan = (arr, locationKind) => {
      if (!Array.isArray(arr)) return;
      for (const tp of arr) {
        if (!tp || tp.isFreePasture || tp.isTimerOnly) continue;
        const key = String(tp.key || tp.title || "").trim();
        const title = String(tp.title || key).trim();
        const nk = normalizeTopicKey(title || key);
        if (!key || seen.has(nk || key)) continue;
        const preview = String(tp.preview || tp.latestSummary || "").trim();
        const agentStr = Array.isArray(tp.agents)
          ? tp.agents.map((a) => `${a.label || ""} ${a.name || ""} ${a.kind || ""} ${a.model || ""}`).join(" ")
          : "";
        const titleLow = `${title} ${key}`.toLowerCase();
        const hayLow = `${titleLow} ${preview.toLowerCase()} ${agentStr.toLowerCase()}`;
        if (!terms.every((tm) => hayLow.includes(tm))) continue;
        seen.add(nk || key);

        const normTitle = title.toLowerCase();
        let rank = 3;
        if (normTitle === q) rank = 0;
        else if (terms.every((tm) => titleLow.includes(tm))) {
          rank = normTitle.startsWith(terms[0]) ? 1 : 2;
        }
        const loc = tp.isArchive ? "archive" : locationKind;
        const atMs = Number(tp.latestMsgMs) || toValidTs(tp.latestAt);
        const totalCount = Number(tp.totalCount) || (Array.isArray(tp.entries) ? tp.entries.length : 0);
        scored.push({
          rank,
          item: {
            key: "tp:" + (nk || key),
            topicKey: key,
            title,
            preview: preview ? extractSnippetAroundTerms(preview, rawQuery, 96) : "",
            atMs,
            at: tp.latestAt || "",
            totalCount,
            locationKind: loc,
            state: tp.state || (loc === "archive" ? "archive" : "idle"),
            stateLabel: loc === "meadow"
              ? (tp.stateLabel || "草地")
              : (loc === "archive" ? "历史归档" : "羊圈"),
            topicObj: tp,
            local: true,
          },
        });
      }
    };
    scan(model.meadowTopics, "meadow");
    scan(model.barnTopics, "barn");
    scored.sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      const locOrder = (x) => (x.locationKind === "meadow" ? 0 : x.locationKind === "barn" ? 1 : 2);
      if (locOrder(a.item) !== locOrder(b.item)) return locOrder(a.item) - locOrder(b.item);
      return (b.item.atMs || 0) - (a.item.atMs || 0);
    });
    return scored.map((s) => s.item);
  }

  function mergeTopicResults(rawQuery, localTopics, remoteTopicData, remoteChatData, model) {
    const out = Array.isArray(localTopics) ? localTopics.slice() : [];
    const seenNorm = new Set();
    for (const item of out) {
      const nk = normalizeTopicKey(item.title || item.topicKey);
      if (nk) seenNorm.add(nk);
    }
    const lookup = buildTopicLookup(model);

    const addRemoteTopic = (topicName, atRaw, previewText, entryId) => {
      const title = String(topicName || "").trim();
      if (!title || title === "__free__") return;
      const nk = normalizeTopicKey(title);
      if (!nk || seenNorm.has(nk)) return;
      seenNorm.add(nk);

      const localRec = lookup.find(title);
      const loc = localRec ? localRec.locationKind : "archive";
      const tpObj = localRec ? localRec.topic : {
        key: title,
        title,
        isArchive: true,
        state: "archive",
        stateLabel: "历史归档",
        latestAt: atRaw || "",
        latestMsgMs: toValidTs(atRaw),
        latestSummary: previewText || "",
        preview: previewText || "",
        hits: entryId ? [{ id: entryId, role: "collie", at: atRaw || "", text: previewText || "", topic: title }] : [],
      };
      out.push({
        key: "tp:" + nk,
        topicKey: String(tpObj.key || title),
        title: String(tpObj.title || title),
        preview: previewText ? extractSnippetAroundTerms(previewText, rawQuery, 96) : String(tpObj.preview || "").trim(),
        atMs: toValidTs(atRaw) || Number(tpObj.latestMsgMs) || 0,
        at: atRaw || tpObj.latestAt || "",
        totalCount: Number(tpObj.totalCount) || 0,
        locationKind: loc,
        state: tpObj.state || (loc === "archive" ? "archive" : "idle"),
        stateLabel: loc === "meadow"
          ? (tpObj.stateLabel || "草地")
          : (loc === "archive" ? "历史归档" : "羊圈"),
        topicObj: tpObj,
        entryId: entryId || "",
        local: Boolean(localRec),
      });
    };

    const topicHits = Array.isArray(remoteTopicData?.results) ? remoteTopicData.results : [];
    for (const h of topicHits) {
      if (!h || typeof h !== "object") continue;
      const rt = (h.route && typeof h.route === "object") ? h.route : {};
      const thread = String(rt.thread || h.thread || "").trim();
      if (thread && thread !== "chat:main") continue;
      const rawTopic = String(rt.topic || h.title || h.id || "").trim();
      const rawEntry = String(rt.entry || "").trim();
      const safeEntry = /^e\d+$/i.test(rawEntry) ? rawEntry : "";
      addRemoteTopic(rawTopic, h.at, "", safeEntry);
    }

    // Also promote topics from remote chat hits ONLY when the topic title itself matches all query terms
    const terms = splitSearchTerms(String(rawQuery || "").toLowerCase());
    const chatHits = Array.isArray(remoteChatData?.results) ? remoteChatData.results : [];
    if (terms.length) {
      for (const h of chatHits) {
        if (!h || typeof h !== "object") continue;
        const rawTopic = String(h.topic || h.route?.topic || "").trim();
        if (!rawTopic) continue;
        const low = rawTopic.toLowerCase();
        if (terms.every((tm) => low.includes(tm))) {
          addRemoteTopic(rawTopic, h.at, h.snippet || "", String(h.id || "").trim());
        }
      }
    }

    return out;
  }

  function resolveReplySenderLabel(role, petName, sourceLabel) {
    const r = String(role || "collie").toLowerCase();
    if (r === "user") return "你";
    if (r === "event") return sourceLabel || "系统动态";
    if (r === "system") return sourceLabel || "系统";
    return String(petName || "Collie");
  }

  function collectLocalReplyResults(model, rawQuery, opts) {
    const q = String(rawQuery || "").trim().toLowerCase();
    if (!model || !q) return [];
    const terms = splitSearchTerms(q);
    if (!terms.length) return [];
    const cfg = opts || {};
    const maxItems = Math.max(1, Number(cfg.maxItems) || SEARCH_LOCAL_REPLY_MAX);
    const lookup = buildTopicLookup(model);
    const seenIds = new Set();
    const hits = [];

    const pens = Array.isArray(model.allPens) ? model.allPens : [];
    for (const pen of pens) {
      if (!pen || !Array.isArray(pen.entries)) continue;
      const topicTitle = pen.isFreePasture ? "" : String(pen.title || pen.key || "").trim();
      const locRec = topicTitle ? lookup.find(topicTitle) : null;
      const locationKind = pen.isFreePasture ? "free" : (locRec ? locRec.locationKind : (pen.isArchive ? "archive" : "barn"));
      for (const e of pen.entries) {
        if (!e || typeof e !== "object") continue;
        const text = String(e.text || "").trim();
        if (!text) continue;
        const low = text.toLowerCase();
        if (!terms.every((tm) => low.includes(tm))) continue;
        const eid = String(e.id || "").trim();
        const dedupKey = eid || `${topicTitle}:${e.at || ""}:${text.slice(0, 40)}`;
        if (seenIds.has(dedupKey)) continue;
        seenIds.add(dedupKey);
        const atMs = toValidTs(e.at);
        hits.push({
          key: "h:" + dedupKey,
          id: eid,
          targetId: eid,
          role: String(e.role || "collie").toLowerCase(),
          at: String(e.at || ""),
          atMs,
          snippet: extractSnippetAroundTerms(text, rawQuery, 120),
          topic: topicTitle,
          topicKey: pen.isFreePasture ? "__free__" : String(pen.key || topicTitle),
          sourceLabel: String(e.source_label || "").trim(),
          thread: String(e.thread || "chat:main"),
          locationKind,
          topicObj: pen,
          isRemote: false,
        });
      }
    }
    hits.sort((a, b) => (b.atMs || 0) - (a.atMs || 0));
    return hits.slice(0, maxItems);
  }

  function mergeReplyResults(rawQuery, localReplies, remoteChatData, model) {
    const lookup = buildTopicLookup(model);
    const out = [];
    const seenIds = new Set();

    const remoteHits = Array.isArray(remoteChatData?.results) ? remoteChatData.results : [];
    for (let i = 0; i < remoteHits.length; i++) {
      const h = remoteHits[i];
      if (!h || typeof h !== "object") continue;
      const kind = String(h.kind || "entry").toLowerCase();
      if (kind !== "entry") continue;
      const id = String(h.id || "").trim();
      const targetId = String(h.target_id || id).trim();
      const snippet = String(h.snippet || h.text || "").replace(/\s+/g, " ").trim();
      if (!id && !snippet) continue;
      const dedupKey = id || `remote_${i}:${h.at || ""}:${snippet.slice(0, 40)}`;
      if (seenIds.has(dedupKey)) continue;
      seenIds.add(dedupKey);

      const topicName = String(h.topic || h.route?.topic || "").trim();
      const locRec = topicName ? lookup.find(topicName) : null;
      const locationKind = !topicName
        ? "free"
        : (locRec ? locRec.locationKind : "archive");
      const topicObj = locRec
        ? locRec.topic
        : (topicName ? {
            key: topicName,
            title: topicName,
            isArchive: true,
            state: "archive",
            stateLabel: "历史归档",
            latestAt: String(h.at || ""),
            latestMsgMs: toValidTs(h.at),
            latestSummary: snippet,
            preview: snippet,
            hits: [{
              id: targetId || id,
              role: String(h.role || "collie").toLowerCase(),
              at: String(h.at || ""),
              text: snippet,
              topic: topicName,
            }],
          } : null);

      out.push({
        key: "h:" + dedupKey,
        id,
        targetId: targetId || id,
        role: String(h.role || "collie").toLowerCase(),
        at: String(h.at || ""),
        atMs: toValidTs(h.at),
        snippet: snippet || extractSnippetAroundTerms(String(h.title || ""), rawQuery, 120),
        topic: topicName,
        topicKey: topicName ? String(topicObj?.key || topicName) : "__free__",
        sourceLabel: String(h.source_label || "").trim(),
        thread: String(h.thread || h.route?.thread || "chat:main"),
        locationKind,
        topicObj,
        isRemote: true,
      });
    }

    // Supplement with local hits not already present in remote FTS results (e.g. while pending or offline)
    if (Array.isArray(localReplies)) {
      for (const lh of localReplies) {
        const dk = lh.id || lh.key;
        if (dk && seenIds.has(dk)) continue;
        if (dk) seenIds.add(dk);
        out.push(lh);
      }
    }
    return out;
  }

  function classifyAgentSearchState(rawStatus, ended) {
    const s = String(rawStatus || "").toLowerCase();
    if (s === "blocked" || s === "error" || s === "failed") {
      return { dotCls: "blocked", stateLabel: s === "blocked" ? "待确认" : "异常", isAttn: true, bucket: "blocked" };
    }
    if (s === "working" || s === "starting" || s === "retrying") {
      return { dotCls: "active", stateLabel: "运行中", isAttn: false, bucket: "active" };
    }
    if (s === "waiting") {
      return { dotCls: "active", stateLabel: "等待定时", isAttn: false, bucket: "active" };
    }
    if (s === "gone" || ended) {
      return { dotCls: "archived", stateLabel: "已结束", isAttn: false, bucket: "archived" };
    }
    return { dotCls: "ended", stateLabel: s === "done" ? "已完成" : "空闲", isAttn: false, bucket: "ended" };
  }

  function collectAgentResults(rawQuery, model, remoteWorkerData) {
    const q = String(rawQuery || "").trim().toLowerCase();
    if (!q) return [];
    const terms = splitSearchTerms(q);
    if (!terms.length) return [];

    const seen = new Set();
    const out = [];
    const lookup = buildTopicLookup(model);

    const addLocalWorker = (w, topicTitle) => {
      if (!w || typeof w !== "object") return;
      const name = String(w.name || "").trim();
      if (!name || seen.has(name)) return;
      const label = String(w.label || name).trim();
      const taskText = String(w.task || w.summary || "").trim();
      const tp = String(topicTitle || w.topic || "").trim();
      const hay = `${name} ${label} ${w.kind || ""} ${w.model || ""} ${tp} ${taskText}`.toLowerCase();
      if (!terms.every((tm) => hay.includes(tm))) return;
      seen.add(name);
      const ended = Boolean(w.ended || w.stopped || w.hibernating || w.status === "gone");
      const st = classifyAgentSearchState(w.status, ended);
      const atMs = toValidTs(w.ended_at || w.updated_at || w.started_at || w.created_at);
      const locRec = tp ? lookup.find(tp) : null;
      out.push({
        key: "a:" + name,
        name,
        displayTitle: label && label !== name ? `${label}` : name,
        subName: label && label !== name ? name : "",
        topic: tp,
        topicKey: tp ? String(locRec?.topic?.key || tp) : "",
        locationKind: locRec ? locRec.locationKind : (tp ? "archive" : ""),
        topicObj: locRec ? locRec.topic : null,
        snippet: taskText ? extractSnippetAroundTerms(taskText, rawQuery, 96) : "",
        atMs,
        at: w.ended_at || w.updated_at || w.started_at || w.created_at || "",
        dotCls: st.dotCls,
        stateLabel: st.stateLabel,
        isAttn: st.isAttn,
        bucket: st.bucket,
        ended,
        local: true,
        workerObj: w,
      });
    };

    if (model && typeof model === "object") {
      for (const pen of (Array.isArray(model.allPens) ? model.allPens : [])) {
        const tp = pen.isFreePasture ? "" : String(pen.title || pen.key || "");
        for (const a of (Array.isArray(pen.agents) ? pen.agents : [])) {
          addLocalWorker(a, tp);
        }
      }
      for (const w of (Array.isArray(model.barnWorkers) ? model.barnWorkers : [])) {
        addLocalWorker(w, w.topic || "");
      }
    }

    const remoteWorkers = Array.isArray(remoteWorkerData?.results) ? remoteWorkerData.results : [];
    for (const h of remoteWorkers) {
      if (!h || typeof h !== "object") continue;
      const rt = (h.route && typeof h.route === "object") ? h.route : {};
      const name = String(rt.worker || h.id || "").trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const title = String(h.title || name).trim();
      const ended = Boolean(rt.ended || rt.status === "gone");
      const st = classifyAgentSearchState(rt.status || (ended ? "gone" : "done"), ended);
      const atMs = toValidTs(h.at || rt.ended_at || rt.created_at);
      out.push({
        key: "a:" + name,
        name,
        displayTitle: title,
        subName: title !== name ? name : "",
        topic: "",
        topicKey: "",
        locationKind: "",
        topicObj: null,
        snippet: String(h.snippet || "").replace(/\s+/g, " ").trim(),
        atMs,
        at: String(h.at || rt.ended_at || rt.created_at || ""),
        dotCls: st.dotCls,
        stateLabel: st.stateLabel,
        isAttn: st.isAttn,
        bucket: st.bucket,
        ended,
        local: false,
        workerObj: null,
      });
    }

    const bucketOrder = { blocked: 0, active: 1, ended: 2, archived: 3 };
    out.sort((a, b) => {
      const ba = bucketOrder[a.bucket] ?? 3;
      const bb = bucketOrder[b.bucket] ?? 3;
      if (ba !== bb) return ba - bb;
      return (b.atMs || 0) - (a.atMs || 0);
    });
    return out;
  }

  function createSvgIcon(kind, doc) {
    const ns = "http://www.w3.org/2000/svg";
    const svg = doc.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("aria-hidden", "true");
    if (kind === "topic") {
      const p = doc.createElementNS(ns, "path");
      p.setAttribute("d", "M2.5 3.5h11a1 1 0 0 1 1 1v6.2a1 1 0 0 1-1 1H6.3l-2.8 2.1v-2.1h-1a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z");
      svg.appendChild(p);
    } else if (kind === "reply") {
      const p = doc.createElementNS(ns, "path");
      p.setAttribute("d", "M2.5 4h11M2.5 8h8.5M2.5 12h6");
      svg.appendChild(p);
    }
    return svg;
  }

  /**
   * Create the Collie-native-aligned Cmd+K / '/' Search Palette controller.
   */
  function createSearchPalette(opts) {
    const cfg = opts || {};
    const modalEl = cfg.modalEl || null;
    const cardEl = cfg.cardEl || null;
    const inputEl = cfg.inputEl || null;
    const clearEl = cfg.clearEl || null;
    const closeEl = cfg.closeEl || null;
    const metaEl = cfg.metaEl || null;
    const panelEl = cfg.panelEl || null;
    const listEl = cfg.listEl || null;
    const hintEl = cfg.hintEl || null;
    const triggerBtn = cfg.triggerBtn || null;
    const getModel = typeof cfg.getModel === "function" ? cfg.getModel : () => null;
    const getPetName = typeof cfg.getPetName === "function" ? cfg.getPetName : () => "Collie";
    const getSkinCopy = typeof cfg.getSkinCopy === "function" ? cfg.getSkinCopy : () => ({ scene: "草地", barn: "羊圈" });
    const searchRemote = typeof cfg.searchRemote === "function" ? cfg.searchRemote : null;
    const isZenTopic = typeof cfg.isZenTopic === "function" ? cfg.isZenTopic : null;
    const onToggleZenTopic = typeof cfg.onToggleZenTopic === "function" ? cfg.onToggleZenTopic : null;
    const onSelectTopic = typeof cfg.onSelectTopic === "function" ? cfg.onSelectTopic : () => {};
    const onSelectReply = typeof cfg.onSelectReply === "function" ? cfg.onSelectReply : () => {};
    const onSelectAgent = typeof cfg.onSelectAgent === "function" ? cfg.onSelectAgent : () => {};
    const onOpenChange = typeof cfg.onOpenChange === "function" ? cfg.onOpenChange : () => {};
    const debounceMs = Math.max(0, Number.isFinite(Number(cfg.debounceMs)) ? Number(cfg.debounceMs) : SEARCH_DEBOUNCE_MS);
    const setTimer = typeof cfg.setTimeout === "function" ? cfg.setTimeout : setTimeout;
    const clearTimer = typeof cfg.clearTimeout === "function" ? cfg.clearTimeout : clearTimeout;
    const AbortCtor = cfg.AbortController || (typeof AbortController !== "undefined" ? AbortController : null);
    const doc = (modalEl && modalEl.ownerDocument) || (typeof document !== "undefined" ? document : null);

    let opened = false;
    let composing = false;
    let query = "";
    let searchSeq = 0;
    let debounceTimer = null;
    let activeAbort = null;
    let remoteStatus = "idle"; // "idle" | "loading" | "done" | "error"
    let remoteData = null; // { query, chat, topics, workers }
    let remoteError = "";
    let topicsExpanded = false;
    let agentsExpanded = false;
    let flatItems = [];
    let activeIdx = -1;
    let lastTriggerEl = null;

    function abortRemote() {
      if (activeAbort) {
        try { activeAbort.abort(); } catch (_) {}
        activeAbort = null;
      }
    }

    function clearDebounce() {
      if (debounceTimer !== null) {
        clearTimer(debounceTimer);
        debounceTimer = null;
      }
    }

    function setMetaText(text) {
      if (!metaEl) return;
      if (text) {
        metaEl.textContent = text;
        metaEl.classList.remove("hidden");
      } else {
        metaEl.textContent = "";
        metaEl.classList.add("hidden");
      }
    }

    function syncActiveDom(scrollInto) {
      if (!listEl || !inputEl) return;
      const nodes = Array.from(listEl.querySelectorAll(".ss-item"));
      nodes.forEach((node, idx) => {
        const on = idx === activeIdx;
        node.classList.toggle("active", on);
        node.classList.toggle("first", on);
        node.setAttribute("aria-selected", String(on));
        if (on && scrollInto && typeof node.scrollIntoView === "function") {
          node.scrollIntoView({ block: "nearest" });
        }
      });
      const activeNode = activeIdx >= 0 && nodes[activeIdx] ? nodes[activeIdx] : null;
      if (activeNode && activeNode.id) {
        inputEl.setAttribute("aria-activedescendant", activeNode.id);
      } else {
        inputEl.removeAttribute("aria-activedescendant");
      }
    }

    function syncClearBtn() {
      if (!clearEl || !inputEl) return;
      const hasVal = Boolean(inputEl.value && inputEl.value.length > 0);
      clearEl.classList.toggle("visible", hasVal);
      clearEl.hidden = !hasVal;
    }

    function buildLocationBadgeLabel(locationKind, stateLabel) {
      const sc = getSkinCopy() || { scene: "草地", barn: "羊圈" };
      if (locationKind === "meadow") return stateLabel || sc.scene || "草地";
      if (locationKind === "barn") return sc.barn || "羊圈";
      if (locationKind === "archive") return "历史归档";
      if (locationKind === "free") return "自由草原";
      return stateLabel || "";
    }

    function render() {
      if (!listEl || !panelEl || !doc) return;
      const q = String(query || "").trim();
      const prevKey = activeIdx >= 0 && flatItems[activeIdx] ? flatItems[activeIdx].key : "";
      const prevScrollTop = listEl.scrollTop || 0;
      const model = getModel();
      const petName = getPetName();

      flatItems = [];
      listEl.replaceChildren();

      // Empty query: show quick-access recent topics (meadow + barn)
      if (!q) {
        const recent = collectRecentLocalTopics(model, SEARCH_RECENT_EMPTY_MAX);
        setMetaText("");
        if (hintEl) {
          hintEl.textContent = "输入关键词搜索全部话题名、历史回复内容或 Agent（多词用空格分隔）";
        }
        if (!recent.length) {
          panelEl.classList.add("hidden");
          if (inputEl) inputEl.setAttribute("aria-expanded", "false");
          activeIdx = -1;
          return;
        }
        const gHead = doc.createElement("div");
        gHead.className = "ss-group-head search-drop-group";
        gHead.setAttribute("role", "presentation");
        const gLbl = doc.createElement("span");
        gLbl.textContent = "最近话题";
        gHead.appendChild(gLbl);
        listEl.appendChild(gHead);

        recent.forEach((tp, idx) => {
          flatItems.push({ kind: "topic", key: tp.key, item: tp });
          const btn = buildTopicButton(tp, "", idx);
          listEl.appendChild(btn);
        });
        panelEl.classList.remove("hidden");
        if (inputEl) inputEl.setAttribute("aria-expanded", "true");
        activeIdx = 0;
        syncActiveDom(false);
        return;
      }

      const matchedRemote = remoteData && remoteData.query === q ? remoteData : null;
      const isPending = remoteStatus === "loading";
      const isError = remoteStatus === "error";

      const localTopics = collectLocalTopicResults(model, q);
      const topics = mergeTopicResults(q, localTopics, matchedRemote?.topics, matchedRemote?.chat, model);
      const localReplies = collectLocalReplyResults(model, q);
      const replies = mergeReplyResults(q, localReplies, matchedRemote?.chat, model);
      const agents = collectAgentResults(q, model, matchedRemote?.workers);

      const shownTopics = topicsExpanded ? topics : topics.slice(0, SEARCH_TOPIC_COLLAPSED_N);
      const shownAgents = agentsExpanded ? agents : agents.slice(0, SEARCH_AGENT_COLLAPSED_N);

      const chatTotal = matchedRemote?.chat ? Math.max(replies.length, Number(matchedRemote.chat.total) || 0) : replies.length;
      const topicTotal = matchedRemote?.topics ? Math.max(topics.length, Number(matchedRemote.topics.total) || 0) : topics.length;
      const agentTotal = matchedRemote?.workers ? Math.max(agents.length, Number(matchedRemote.workers.total) || 0) : agents.length;
      const totalCombined = topicTotal + chatTotal + agentTotal;
      const shownCombined = shownTopics.length + replies.length + shownAgents.length;
      const hasMore = Boolean(
        matchedRemote?.chat?.has_more
        || matchedRemote?.topics?.has_more
        || matchedRemote?.workers?.has_more
        || shownTopics.length < topics.length
        || shownAgents.length < agents.length
      );

      if (!shownCombined && !isPending) {
        setMetaText("0 条");
        if (hintEl) {
          hintEl.textContent = isError
            ? "全库检索暂不可用，当前仅搜索已加载内容"
            : "换个关键词或减少筛选词试试";
        }
        const emp = doc.createElement("div");
        emp.className = "ss-empty search-drop-empty";
        emp.textContent = isError
          ? `未找到包含「${q}」的本地内容（全库历史检索暂不可用）`
          : `没有找到包含「${q}」的话题、回复或 Agent`;
        listEl.appendChild(emp);
        panelEl.classList.remove("hidden");
        if (inputEl) inputEl.setAttribute("aria-expanded", "true");
        activeIdx = -1;
        syncActiveDom(false);
        return;
      }

      if (isPending && !shownCombined) {
        setMetaText("检索中…");
      } else if (hasMore && totalCombined > shownCombined) {
        setMetaText(`${shownCombined}/${totalCombined} 条`);
      } else {
        setMetaText(`${totalCombined} 条`);
      }

      if (hintEl) {
        if (isPending) {
          hintEl.textContent = "正在检索全库历史话题与回复…";
        } else if (isError) {
          hintEl.textContent = "全库历史检索暂不可用，当前仅展示已加载结果";
        } else if (hasMore && totalCombined > shownCombined) {
          hintEl.textContent = `共 ${totalCombined} 条命中，当前展示 ${shownCombined} 条 · 回车打开或定位消息`;
        } else {
          hintEl.textContent = "回车或点击打开话题抽屉并定位到对应回复";
        }
      }

      let optIdx = 0;
      let hasRenderedGroup = false;

      // Group 1: Topics
      if (shownTopics.length) {
        const head = doc.createElement("div");
        head.className = "ss-group-head search-drop-group";
        head.setAttribute("role", "presentation");
        const titleSpan = doc.createElement("span");
        titleSpan.textContent = `话题 (${topics.length})`;
        head.appendChild(titleSpan);
        if (topics.length > SEARCH_TOPIC_COLLAPSED_N) {
          const moreBtn = doc.createElement("button");
          moreBtn.type = "button";
          moreBtn.className = "ss-group-more";
          moreBtn.dataset.act = "ss-topics-toggle";
          moreBtn.setAttribute("aria-expanded", String(topicsExpanded));
          moreBtn.textContent = topicsExpanded ? "收起" : `展开全部 ${topics.length} 个`;
          head.appendChild(moreBtn);
        }
        listEl.appendChild(head);
        for (const tp of shownTopics) {
          const idx = optIdx++;
          flatItems.push({ kind: "topic", key: tp.key, item: tp });
          listEl.appendChild(buildTopicButton(tp, q, idx));
        }
        hasRenderedGroup = true;
      }

      // Group 2: Replies / Messages
      if (replies.length) {
        const head = doc.createElement("div");
        head.className = "ss-group-head search-drop-group" + (hasRenderedGroup ? " has-sep" : "");
        head.setAttribute("role", "presentation");
        const titleSpan = doc.createElement("span");
        titleSpan.textContent = chatTotal > replies.length
          ? `回复与消息 (${replies.length}/${chatTotal})`
          : `回复与消息 (${replies.length})`;
        head.appendChild(titleSpan);
        listEl.appendChild(head);

        for (const hit of replies) {
          const idx = optIdx++;
          flatItems.push({ kind: "reply", key: hit.key, item: hit });
          listEl.appendChild(buildReplyButton(hit, q, idx, petName));
        }
        hasRenderedGroup = true;
      }

      // Group 3: Agents
      if (shownAgents.length) {
        const head = doc.createElement("div");
        head.className = "ss-group-head search-drop-group" + (hasRenderedGroup ? " has-sep" : "");
        head.setAttribute("role", "presentation");
        const titleSpan = doc.createElement("span");
        titleSpan.textContent = `Agent (${agents.length})`;
        head.appendChild(titleSpan);
        if (agents.length > SEARCH_AGENT_COLLAPSED_N) {
          const moreBtn = doc.createElement("button");
          moreBtn.type = "button";
          moreBtn.className = "ss-group-more";
          moreBtn.dataset.act = "ss-agents-toggle";
          moreBtn.setAttribute("aria-expanded", String(agentsExpanded));
          moreBtn.textContent = agentsExpanded ? "收起" : `展开全部 ${agents.length} 个`;
          head.appendChild(moreBtn);
        }
        listEl.appendChild(head);

        for (const ag of shownAgents) {
          const idx = optIdx++;
          flatItems.push({ kind: "agent", key: ag.key, item: ag });
          listEl.appendChild(buildAgentButton(ag, q, idx));
        }
        hasRenderedGroup = true;
      }

      if (isPending) {
        const st = doc.createElement("div");
        st.className = "search-drop-status";
        st.textContent = "正在检索全库历史话题与回复…";
        listEl.appendChild(st);
      } else if (isError && shownCombined > 0) {
        const st = doc.createElement("div");
        st.className = "search-drop-status";
        st.textContent = "全库历史检索暂不可用，以上为本地已加载结果";
        listEl.appendChild(st);
      }

      if (prevKey) {
        const preserved = flatItems.findIndex((x) => x.key === prevKey);
        activeIdx = preserved >= 0 ? preserved : (flatItems.length ? 0 : -1);
      } else {
        activeIdx = flatItems.length ? 0 : -1;
      }
      panelEl.classList.remove("hidden");
      if (inputEl) inputEl.setAttribute("aria-expanded", "true");
      listEl.scrollTop = prevScrollTop;
      syncActiveDom(false);
    }

    function buildTopicButton(tp, q, idx) {
      const btn = doc.createElement("div");
      btn.id = `ss-opt-${idx}`;
      btn.className = "ss-item search-drop-item" + (tp.locationKind === "archive" ? " is-archive" : "");
      btn.setAttribute("role", "option");
      btn.setAttribute("tabindex", "-1");
      btn.setAttribute("aria-selected", "false");
      btn.dataset.flatIdx = String(idx);

      const top = doc.createElement("div");
      top.className = "ss-top";

      const ico = doc.createElement("span");
      ico.className = "ss-topic-ico";
      ico.setAttribute("aria-hidden", "true");
      ico.appendChild(createSvgIcon("topic", doc));
      top.appendChild(ico);

      const who = doc.createElement("span");
      who.className = "ss-who task";
      who.title = tp.title;
      appendHighlightedText(who, tp.title, q);
      top.appendChild(who);

      const badge = doc.createElement("span");
      badge.className = "badge ss-loc-badge " + (tp.locationKind === "meadow" ? (tp.state || "") : (tp.locationKind === "archive" ? "archive" : ""));
      badge.textContent = buildLocationBadgeLabel(tp.locationKind, tp.stateLabel);
      top.appendChild(badge);

      const zoneLbl = tp.topicObj && tp.topicObj.zoneLabel ? String(tp.topicObj.zoneLabel).trim() : "";
      if (zoneLbl) {
        const zTag = doc.createElement("span");
        zTag.className = "ss-zone-tag";
        zTag.textContent = zoneLbl;
        if (tp.topicObj.zoneColor && zTag.style && typeof zTag.style.setProperty === "function") {
          zTag.style.setProperty("--zone-color", tp.topicObj.zoneColor);
        }
        top.appendChild(zTag);
      }

      if (tp.totalCount > 0) {
        const cnt = doc.createElement("span");
        cnt.className = "ss-state-txt";
        cnt.textContent = `${tp.totalCount} 条`;
        top.appendChild(cnt);
      }

      if (tp.atMs) {
        const when = doc.createElement("span");
        when.className = "ss-when";
        when.textContent = formatCompactSearchTime(tp.atMs);
        when.title = formatFullSearchTime(tp.atMs);
        top.appendChild(when);
      }

      if (onToggleZenTopic && tp.topicKey && tp.topicKey !== "__free__") {
        const inZen = Boolean(isZenTopic && isZenTopic(tp.topicKey));
        const zenBtn = doc.createElement("button");
        zenBtn.type = "button";
        zenBtn.className = "ss-zen-btn" + (inZen ? " active" : "");
        zenBtn.dataset.act = "ss-zen-toggle";
        zenBtn.dataset.topicKey = tp.topicKey;
        zenBtn.dataset.topicTitle = tp.title;
        zenBtn.setAttribute("aria-pressed", String(inZen));
        zenBtn.textContent = inZen ? "Zen ✓" : "+ Zen";
        zenBtn.title = inZen
          ? "已加入 Zen 专注名单 · 点击移出"
          : "加入 Zen 专注名单（独立于 Collie 原生置顶）";
        top.appendChild(zenBtn);
      }

      btn.appendChild(top);

      if (tp.preview) {
        const snip = doc.createElement("div");
        snip.className = "ss-snip";
        appendHighlightedText(snip, tp.preview, q);
        btn.appendChild(snip);
      }
      return btn;
    }

    function buildReplyButton(hit, q, idx, petName) {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.id = `ss-opt-${idx}`;
      btn.className = "ss-item search-drop-item is-reply";
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", "false");
      btn.dataset.flatIdx = String(idx);
      if (hit.id) btn.dataset.hitId = hit.id;
      if (hit.targetId) btn.dataset.targetId = hit.targetId;

      const top = doc.createElement("div");
      top.className = "ss-top";

      const who = doc.createElement("span");
      const roleCls = hit.role === "user" ? "user" : (hit.role === "event" ? "task" : "collie");
      who.className = `ss-who ${roleCls}`;
      who.textContent = resolveReplySenderLabel(hit.role, petName, hit.sourceLabel);
      top.appendChild(who);

      const topicLabel = hit.topic || "自由草原";
      const topicPill = doc.createElement("span");
      topicPill.className = "ss-src" + (hit.locationKind === "archive" ? " is-archive" : "");
      topicPill.title = topicLabel;
      appendHighlightedText(topicPill, topicLabel, q);
      top.appendChild(topicPill);

      if (hit.locationKind === "archive" || hit.locationKind === "barn") {
        const locTag = doc.createElement("span");
        locTag.className = "ss-state-txt" + (hit.locationKind === "archive" ? " is-archived" : "");
        locTag.textContent = hit.locationKind === "archive" ? "归档" : (getSkinCopy()?.barn || "羊圈");
        top.appendChild(locTag);
      }

      if (hit.atMs) {
        const when = doc.createElement("span");
        when.className = "ss-when";
        when.textContent = formatCompactSearchTime(hit.atMs);
        when.title = formatFullSearchTime(hit.atMs);
        top.appendChild(when);
      }

      btn.appendChild(top);

      const snip = doc.createElement("div");
      snip.className = "ss-snip";
      appendHighlightedText(snip, hit.snippet, q);
      btn.appendChild(snip);

      return btn;
    }

    function buildAgentButton(ag, q, idx) {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.id = `ss-opt-${idx}`;
      btn.className = "ss-item search-drop-item is-agent";
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", "false");
      btn.dataset.flatIdx = String(idx);
      btn.dataset.agentName = ag.name;

      const top = doc.createElement("div");
      top.className = "ss-top";

      const dot = doc.createElement("span");
      dot.className = `ss-dot ${ag.dotCls}`;
      dot.setAttribute("aria-hidden", "true");
      top.appendChild(dot);

      const who = doc.createElement("span");
      who.className = "ss-who task";
      who.title = ag.subName ? `${ag.displayTitle} (${ag.subName})` : ag.displayTitle;
      appendHighlightedText(who, ag.displayTitle, q);
      top.appendChild(who);

      const stSpan = doc.createElement("span");
      stSpan.className = "ss-state-txt" + (ag.isAttn ? " is-attn" : ag.bucket === "archived" ? " is-archived" : "");
      stSpan.textContent = ag.stateLabel;
      top.appendChild(stSpan);

      if (ag.topic) {
        const tpPill = doc.createElement("span");
        tpPill.className = "ss-src";
        tpPill.title = ag.topic;
        appendHighlightedText(tpPill, ag.topic, q);
        top.appendChild(tpPill);
      }

      if (ag.atMs) {
        const when = doc.createElement("span");
        when.className = "ss-when";
        when.textContent = formatCompactSearchTime(ag.atMs);
        when.title = formatFullSearchTime(ag.atMs);
        top.appendChild(when);
      }

      btn.appendChild(top);

      if (ag.snippet) {
        const snip = doc.createElement("div");
        snip.className = "ss-snip";
        appendHighlightedText(snip, ag.snippet, q);
        btn.appendChild(snip);
      }

      return btn;
    }

    async function executeRemote(cleanQuery, reqSeq) {
      if (!searchRemote) {
        if (reqSeq !== searchSeq) return null;
        remoteStatus = "done";
        remoteData = {
          query: cleanQuery,
          chat: { results: [], total: 0, has_more: false },
          topics: { results: [], total: 0, has_more: false },
          workers: { results: [], total: 0, has_more: false },
        };
        if (opened) render();
        return remoteData;
      }
      abortRemote();
      const ctrl = AbortCtor ? new AbortCtor() : null;
      activeAbort = ctrl;
      try {
        const data = await searchRemote(cleanQuery, {
          signal: ctrl ? ctrl.signal : undefined,
          chatLimit: SEARCH_REMOTE_CHAT_LIMIT,
          topicLimit: SEARCH_REMOTE_TOPIC_LIMIT,
          workerLimit: SEARCH_REMOTE_WORKER_LIMIT,
        });
        if (reqSeq !== searchSeq || (ctrl && ctrl.signal && ctrl.signal.aborted)) return null;
        if (activeAbort === ctrl) activeAbort = null;
        remoteStatus = "done";
        remoteError = "";
        remoteData = {
          query: cleanQuery,
          chat: data?.chat || (Array.isArray(data?.results) ? data : { results: [], total: 0, has_more: false }),
          topics: data?.topics || { results: [], total: 0, has_more: false },
          workers: data?.workers || { results: [], total: 0, has_more: false },
        };
        if (opened) render();
        return remoteData;
      } catch (err) {
        if (activeAbort === ctrl) activeAbort = null;
        if (reqSeq !== searchSeq || (ctrl && ctrl.signal && ctrl.signal.aborted) || (err && err.name === "AbortError")) {
          return null;
        }
        remoteStatus = "error";
        remoteError = (err && err.message) ? String(err.message) : "检索失败";
        if (opened) render();
        return null;
      }
    }

    function scheduleInput(rawVal, immediate) {
      const clean = String(rawVal || "").trim();
      const changed = clean !== query;
      query = clean;
      syncClearBtn();
      clearDebounce();
      abortRemote();
      if (changed) {
        topicsExpanded = false;
        agentsExpanded = false;
        activeIdx = -1;
      }
      if (!clean) {
        searchSeq += 1;
        remoteStatus = "idle";
        remoteData = null;
        remoteError = "";
        if (opened) render();
        return;
      }
      if (remoteData && remoteData.query === clean && remoteStatus === "done") {
        if (opened) render();
        return;
      }
      const reqSeq = ++searchSeq;
      remoteStatus = "loading";
      remoteError = "";
      if (opened) render();
      if (immediate) {
        executeRemote(clean, reqSeq);
      } else {
        debounceTimer = setTimer(() => {
          debounceTimer = null;
          executeRemote(clean, reqSeq);
        }, debounceMs);
      }
    }

    function activateEntry(entry) {
      if (!entry) return;
      const savedQuery = query;
      close({ refocus: false });
      if (entry.kind === "topic") {
        onSelectTopic(entry.item, savedQuery);
      } else if (entry.kind === "reply") {
        onSelectReply(entry.item, savedQuery);
      } else if (entry.kind === "agent") {
        onSelectAgent(entry.item, savedQuery);
      }
    }

    function open(openOpts) {
      if (!modalEl || !inputEl) return false;
      const o = openOpts || {};
      const wasOpen = opened;
      opened = true;
      if (o.triggerEl) lastTriggerEl = o.triggerEl;
      modalEl.classList.remove("hidden");
      modalEl.setAttribute("aria-hidden", "false");
      if (triggerBtn) {
        triggerBtn.classList.add("active");
        triggerBtn.setAttribute("aria-expanded", "true");
      }
      if (typeof o.initialQuery === "string") {
        inputEl.value = o.initialQuery;
      }
      syncClearBtn();
      try { inputEl.focus({ preventScroll: true }); } catch (_) { inputEl.focus(); }
      const shouldSelectExisting = o.selectExisting !== false;
      if (shouldSelectExisting && inputEl.value) {
        if (typeof inputEl.select === "function") {
          inputEl.select();
        } else if (typeof inputEl.setSelectionRange === "function") {
          try { inputEl.setSelectionRange(0, inputEl.value.length); } catch (_) {}
        }
      }
      if (!wasOpen) {
        topicsExpanded = false;
        agentsExpanded = false;
        onOpenChange(true);
      }
      const curQ = String(inputEl.value || "").trim();
      if (curQ) {
        scheduleInput(curQ, true);
      } else {
        query = "";
        remoteStatus = "idle";
        render();
      }
      return true;
    }

    function close(closeOpts) {
      if (!modalEl) return false;
      const o = closeOpts || {};
      clearDebounce();
      abortRemote();
      searchSeq += 1;
      const wasOpen = opened;
      opened = false;
      modalEl.classList.add("hidden");
      modalEl.setAttribute("aria-hidden", "true");
      if (panelEl) panelEl.classList.add("hidden");
      if (triggerBtn) {
        triggerBtn.classList.remove("active");
        triggerBtn.setAttribute("aria-expanded", "false");
      }
      if (inputEl) {
        inputEl.setAttribute("aria-expanded", "false");
        inputEl.removeAttribute("aria-activedescendant");
        if (doc && doc.activeElement === inputEl && typeof inputEl.blur === "function") {
          inputEl.blur();
        }
      }
      if (o.clearQuery && inputEl) {
        inputEl.value = "";
        query = "";
        remoteStatus = "idle";
        remoteData = null;
        syncClearBtn();
      }
      if (o.refocus && lastTriggerEl && typeof lastTriggerEl.focus === "function") {
        try { lastTriggerEl.focus({ preventScroll: true }); } catch (_) {}
      }
      if (wasOpen) onOpenChange(false);
      return wasOpen;
    }

    // Event bindings
    const onInput = () => {
      if (composing) return;
      scheduleInput(inputEl.value, false);
    };
    const onCompStart = () => { composing = true; };
    const onCompEnd = () => {
      composing = false;
      scheduleInput(inputEl.value, false);
    };
    const onKeyDown = (ev) => {
      if (composing || ev.isComposing || ev.keyCode === 229) return;
      if (ev.key === "ArrowDown") {
        if (!flatItems.length) return;
        ev.preventDefault();
        activeIdx = (activeIdx + 1) % flatItems.length;
        syncActiveDom(true);
      } else if (ev.key === "ArrowUp") {
        if (!flatItems.length) return;
        ev.preventDefault();
        activeIdx = (activeIdx - 1 + flatItems.length) % flatItems.length;
        syncActiveDom(true);
      } else if (ev.key === "Enter") {
        ev.preventDefault();
        const q = String(inputEl.value || "").trim();
        if (flatItems.length && activeIdx >= 0 && flatItems[activeIdx]) {
          activateEntry(flatItems[activeIdx]);
        } else if (flatItems.length) {
          activateEntry(flatItems[0]);
        } else if (q) {
          scheduleInput(q, true);
        }
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        close({ refocus: true });
      }
    };
    const onClearClick = (ev) => {
      if (ev) ev.preventDefault();
      if (!inputEl) return;
      inputEl.value = "";
      scheduleInput("", false);
      try { inputEl.focus({ preventScroll: true }); } catch (_) { inputEl.focus(); }
    };
    const onCloseClick = (ev) => {
      if (ev) ev.preventDefault();
      close({ refocus: true });
    };
    const onBackdropMouseDown = (ev) => {
      if (ev.target === modalEl) {
        ev.preventDefault();
        close({ refocus: false });
      }
    };
    const onListMouseMove = (ev) => {
      const item = ev.target && typeof ev.target.closest === "function" ? ev.target.closest(".ss-item[data-flat-idx]") : null;
      if (!item) return;
      const idx = Number(item.dataset.flatIdx);
      if (Number.isInteger(idx) && idx >= 0 && idx < flatItems.length && idx !== activeIdx) {
        activeIdx = idx;
        syncActiveDom(false);
      }
    };
    const onListMouseDown = (ev) => {
      // Prevent input blur before click handles item selection
      const btn = ev.target && typeof ev.target.closest === "function"
        ? ev.target.closest(".ss-item, .ss-group-more, .ss-zen-btn")
        : null;
      if (btn) ev.preventDefault();
    };
    const onListClick = (ev) => {
      const zenToggle = ev.target && typeof ev.target.closest === "function"
        ? ev.target.closest("[data-act=ss-zen-toggle]")
        : null;
      if (zenToggle && onToggleZenTopic) {
        ev.preventDefault();
        ev.stopPropagation();
        const tk = String(zenToggle.dataset.topicKey || "").trim();
        const tt = String(zenToggle.dataset.topicTitle || tk).trim();
        if (tk) {
          onToggleZenTopic(tk, tt);
          render();
          if (inputEl) {
            try { inputEl.focus({ preventScroll: true }); } catch (_) {}
          }
        }
        return;
      }
      const topicsToggle = ev.target && typeof ev.target.closest === "function"
        ? ev.target.closest("[data-act=ss-topics-toggle]")
        : null;
      if (topicsToggle) {
        ev.preventDefault();
        topicsExpanded = !topicsExpanded;
        render();
        if (inputEl) {
          try { inputEl.focus({ preventScroll: true }); } catch (_) {}
        }
        return;
      }
      const agentsToggle = ev.target && typeof ev.target.closest === "function"
        ? ev.target.closest("[data-act=ss-agents-toggle]")
        : null;
      if (agentsToggle) {
        ev.preventDefault();
        agentsExpanded = !agentsExpanded;
        render();
        if (inputEl) {
          try { inputEl.focus({ preventScroll: true }); } catch (_) {}
        }
        return;
      }
      const item = ev.target && typeof ev.target.closest === "function"
        ? ev.target.closest(".ss-item[data-flat-idx]")
        : null;
      if (!item) return;
      const idx = Number(item.dataset.flatIdx);
      if (Number.isInteger(idx) && flatItems[idx]) {
        ev.preventDefault();
        activateEntry(flatItems[idx]);
      }
    };
    const onTriggerClick = (ev) => {
      if (ev) ev.preventDefault();
      if (opened) close({ refocus: true });
      else open({ selectExisting: true, triggerEl: triggerBtn });
    };

    if (inputEl) {
      inputEl.addEventListener("input", onInput);
      inputEl.addEventListener("compositionstart", onCompStart);
      inputEl.addEventListener("compositionend", onCompEnd);
      inputEl.addEventListener("keydown", onKeyDown);
    }
    if (clearEl) clearEl.addEventListener("click", onClearClick);
    if (closeEl) closeEl.addEventListener("click", onCloseClick);
    if (modalEl) modalEl.addEventListener("mousedown", onBackdropMouseDown);
    if (listEl) {
      listEl.addEventListener("mousemove", onListMouseMove);
      listEl.addEventListener("mousedown", onListMouseDown);
      listEl.addEventListener("click", onListClick);
    }
    if (triggerBtn) triggerBtn.addEventListener("click", onTriggerClick);

    syncClearBtn();

    return {
      open,
      close,
      isOpen: () => opened,
      refresh: () => { if (opened) render(); },
      setQuery: (q, setOpts) => {
        if (inputEl) inputEl.value = String(q || "");
        scheduleInput(q, Boolean(setOpts && setOpts.immediate));
      },
      getState: () => ({
        opened,
        query,
        remoteStatus,
        remoteError,
        activeIdx,
        flatCount: flatItems.length,
        flatItems: flatItems.slice(),
        topicsExpanded,
        agentsExpanded,
      }),
      destroy: () => {
        clearDebounce();
        abortRemote();
        if (inputEl) {
          inputEl.removeEventListener("input", onInput);
          inputEl.removeEventListener("compositionstart", onCompStart);
          inputEl.removeEventListener("compositionend", onCompEnd);
          inputEl.removeEventListener("keydown", onKeyDown);
        }
        if (clearEl) clearEl.removeEventListener("click", onClearClick);
        if (closeEl) closeEl.removeEventListener("click", onCloseClick);
        if (modalEl) modalEl.removeEventListener("mousedown", onBackdropMouseDown);
        if (listEl) {
          listEl.removeEventListener("mousemove", onListMouseMove);
          listEl.removeEventListener("mousedown", onListMouseDown);
          listEl.removeEventListener("click", onListClick);
        }
        if (triggerBtn) triggerBtn.removeEventListener("click", onTriggerClick);
      },
    };
  }

  const api = Object.freeze({
    SEARCH_DEBOUNCE_MS,
    SEARCH_TOPIC_COLLAPSED_N,
    SEARCH_AGENT_COLLAPSED_N,
    splitSearchTerms,
    normalizeTopicKey,
    buildHighlightSegments,
    appendHighlightedText,
    extractSnippetAroundTerms,
    formatCompactSearchTime,
    formatFullSearchTime,
    isMacPlatform,
    isEditableTarget,
    shouldTriggerCmdKShortcut,
    shouldTriggerSlashShortcut,
    shouldTriggerZenShortcut,
    collectRecentLocalTopics,
    collectLocalTopicResults,
    mergeTopicResults,
    collectLocalReplyResults,
    mergeReplyResults,
    collectAgentResults,
    createSearchPalette,
  });

  global.ColliePastureSearch = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);

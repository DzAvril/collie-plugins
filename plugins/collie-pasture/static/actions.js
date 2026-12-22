/* Owner-initiated direct Hub actions (zero plugin write relay, strict isTrusted & locks). */
(function (global) {
  "use strict";

  const API_BASE = "../../api";

  function newClientMsgId(prefix) {
    const rand = (global.crypto && typeof global.crypto.randomUUID === "function")
      ? global.crypto.randomUUID().slice(0, 12)
      : Math.random().toString(16).slice(2, 14);
    return `pasture_${prefix}_${Date.now().toString(36)}_${rand}`;
  }

  function explainHttpError(status, posted) {
    if (status === 401) return "登录已失效（401），请返回已登录的 Collie Hub 重新打开。";
    if (status === 403) return "Hub 拒绝了该操作（403），请核对所有者权限与同源访问地址。";
    if (status === 409) return "目标状态已变化（409），请刷新后核对。";
    if (status === 429) return "操作过于频繁（429），请稍后再试。";
    if (!posted) return "未能核对最新状态，本次尚未发送，请稍后重试。";
    if (status >= 400 && status < 500) return `Hub 未接受该操作（${status}），请检查参数或原文。`;
    return "提交结果未确认，请先在 Collie 原界面核对，切勿盲目重复提交。";
  }

  async function hubFetch(path, options) {
    const method = (options && options.method) || "GET";
    const hasBody = method === "POST" || method === "PATCH" || method === "PUT";
    const timeoutMs = (options && Number.isFinite(Number(options.timeoutMs))) ? Number(options.timeoutMs) : 20000;
    let signal = options && options.signal ? options.signal : undefined;
    const timeoutSig = global.AbortSignal?.timeout?.(timeoutMs);
    if (signal && timeoutSig && typeof global.AbortSignal?.any === "function") {
      signal = global.AbortSignal.any([signal, timeoutSig]);
    } else if (!signal) {
      signal = timeoutSig;
    }
    const res = await fetch(API_BASE + path, {
      method,
      credentials: "same-origin",
      mode: "same-origin",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "same-origin",
      headers: {
        Accept: "application/json",
        ...(hasBody ? { "Content-Type": "application/json" } : {}),
      },
      ...(hasBody && options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      ...(signal ? { signal } : {}),
    });
    let data = null;
    const ct = res.headers.get("content-type") || "";
    if (ct.includes("application/json")) {
      try { data = await res.json(); } catch (_) { data = null; }
    } else {
      try { data = await res.text(); } catch (_) { data = null; }
    }
    if (!res.ok) {
      const msg = (data && typeof data === "object" && data.error) ? data.error : explainHttpError(res.status, hasBody);
      throw Object.assign(new Error(msg), { status: res.status, data });
    }
    return { status: res.status, data };
  }

  function requireTrusted(event) {
    if (!event || event.isTrusted !== true) {
      throw new Error("仅接受页面真实点击触发的操作");
    }
  }

  function cardStillMatches(card, superSnap) {
    const pending = Array.isArray(superSnap?.pending) ? superSnap.pending : [];
    const item = pending.find(p => p.id === card.id);
    if (!item) return false;
    const itemKind = item.kind === "check" || item.check ? "check" : "opt";
    const expectedKind = card.kind === "switch" ? "opt" : card.kind;
    if (itemKind !== expectedKind) return false;
    const opts = Array.isArray(item.options) ? item.options : [];
    if (opts.length !== card.options.length) return false;
    return opts.every((lbl, i) => lbl === card.options[i]);
  }

  async function withLock(lockName, fn) {
    const locks = global.navigator?.locks;
    if (locks && typeof locks.request === "function") {
      return locks.request(lockName, { ifAvailable: true }, async (lock) => {
        if (!lock) throw new Error("另一个标签页正在处理此操作，请稍候。");
        return fn();
      });
    }
    return fn();
  }

  /**
   * Build the exact POST /api/super/say payload for picking a --opt decision button
   * (1:1 aligned with Collie native web/js/06-collie-asks-compose.js & superapi_chat.go).
   */
  function buildDecisionPickPayload(card, optionIndex, opts) {
    const entryId = String((card && (card.entryId || card.id)) || "").trim();
    if (!entryId) throw new Error("缺少待拍板消息 ID");
    const text = card && Array.isArray(card.options) ? card.options[optionIndex] : "";
    if (!text) throw new Error("无效选项");
    const cfg = opts || {};
    const body = {
      re: entryId,
      text,
      pick: true,
      client_msg_id: cfg.clientMsgId || newClientMsgId("pick"),
    };
    const topic = String(cfg.topic !== undefined ? cfg.topic : (card.topic || "")).trim();
    if (topic) body.topic = topic;
    return body;
  }

  /**
   * Build the exact POST /api/super/say payload for inline 「补充一句」 custom decision reply
   * (1:1 aligned with Collie native submitInlineDecision & superapi_chat.go: no pick:true, no invented note/comment fields).
   */
  function buildDecisionReplyPayload(card, text, opts) {
    const entryId = String((card && (card.entryId || card.id)) || "").trim();
    if (!entryId) throw new Error("缺少待拍板消息 ID");
    const clean = String(text || "").trim();
    if (!clean) throw new Error("请输入补充内容");
    const cfg = opts || {};
    const body = {
      re: entryId,
      text: clean,
      in_place: cfg.inPlace !== undefined ? Boolean(cfg.inPlace) : true,
      client_msg_id: cfg.clientMsgId || newClientMsgId("reply"),
    };
    const topic = String(cfg.topic !== undefined ? cfg.topic : (card.topic || "")).trim();
    if (topic) body.topic = topic;
    return body;
  }

  /** Pick a --opt or switch decision card with pre-flight freshness verification & cross-tab lock. */
  async function pickDecision(event, card, optionIndex, opts) {
    requireTrusted(event);
    return withLock(`collie-pasture-card-${card.id}`, async () => {
      const { data: snap } = await hubFetch("/super", { method: "GET" });
      if (!cardStillMatches(card, snap)) {
        throw Object.assign(new Error("该待拍板卡片已处理或选项已变化，本次未发送。"), { status: 409 });
      }
      if (card.kind === "switch" && !card.externalApproval) {
        const res = await hubFetch("/super/router/recover", {
          method: "POST",
          body: { entry_id: card.id, option_index: optionIndex },
        });
        if (res.status !== 202 || !res.data?.ok) throw new Error("恢复切换未确认，请刷新核对");
        return res.data;
      }
      const body = buildDecisionPickPayload(card, optionIndex, opts);
      const res = await hubFetch("/super/say", {
        method: "POST",
        body,
      });
      return res.data;
    });
  }

  /** Send an in-place 「补充一句」 custom reply to a pending card (native POST /api/super/say). */
  async function replyDecision(event, card, text, opts) {
    requireTrusted(event);
    const body = buildDecisionReplyPayload(card, text, opts);
    return withLock(`collie-pasture-card-${card.id}`, async () => {
      const { data: snap } = await hubFetch("/super", { method: "GET" });
      if (!cardStillMatches(card, snap)) {
        throw Object.assign(new Error("该待拍板卡片已关闭或变化，本次未发送。"), { status: 409 });
      }
      const res = await hubFetch("/super/say", {
        method: "POST",
        body,
      });
      return res.data;
    });
  }

  /** Dismiss a --check or pending card silently (does NOT wake Router). */
  async function dismissCard(event, entryId) {
    requireTrusted(event);
    const res = await hubFetch("/super/dismiss", {
      method: "POST",
      body: { id: entryId },
    });
    return res.data;
  }

  const imageBlobCache = new Map();

  function formatMessageWithFiles(files, text) {
    const clean = String(text || "").trim();
    const valid = Array.isArray(files) ? files.filter((f) => f && f.path) : [];
    if (!valid.length) return clean;
    return (clean ? clean + "\n\n" : "") + "附件：\n" + valid.map((f) => f.path).join("\n");
  }

  /**
   * Upload a binary file/image directly to Collie Hub's native POST /api/uploads endpoint.
   * Mirrors web/js/20-input-menus-boot.js & internal/collie/upload.go verbatim.
   */
  async function uploadFile(blob, name, machine) {
    if (!blob) throw new Error("没有可上传的文件内容");
    const safeName = String(name || "粘贴的图片.png").trim() || "粘贴的图片.png";
    const qs = `?name=${encodeURIComponent(safeName)}${machine ? "&machine=" + encodeURIComponent(machine) : ""}`;
    const res = await fetch(API_BASE + "/uploads" + qs, {
      method: "POST",
      credentials: "same-origin",
      mode: "same-origin",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "same-origin",
      body: blob,
      signal: global.AbortSignal?.timeout?.(30000),
    });
    let data = null;
    try { data = await res.json(); } catch (_) { data = null; }
    if (!res.ok) {
      const msg = (data && data.error) ? data.error : explainHttpError(res.status, true);
      throw Object.assign(new Error(msg), { status: res.status, data });
    }
    if (!data || !data.path) throw new Error("上传响应缺少文件路径");
    return data; // { path, name, size }
  }

  /**
   * Fetch a local image via Collie Hub's native GET /api/file?path=...&as=image and return a cached blob: URL.
   */
  async function fetchImageBlobUrl(path, machine) {
    const clean = String(path || "").trim();
    if (!clean) return null;
    const cacheKey = `${machine || ""}|${clean}`;
    if (imageBlobCache.has(cacheKey)) return imageBlobCache.get(cacheKey);
    const qs = `?path=${encodeURIComponent(clean)}&as=image${machine ? "&machine=" + encodeURIComponent(machine) : ""}`;
    const res = await fetch(API_BASE + "/file" + qs, {
      method: "GET",
      credentials: "same-origin",
      mode: "same-origin",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "same-origin",
      signal: global.AbortSignal?.timeout?.(15000),
    });
    if (!res.ok) return null;
    const blob = await res.blob();
    if (!blob || blob.size === 0) return null;
    const url = URL.createObjectURL(blob);
    if (imageBlobCache.size > 80) {
      const firstKey = imageBlobCache.keys().next().value;
      const oldUrl = imageBlobCache.get(firstKey);
      imageBlobCache.delete(firstKey);
      try { URL.revokeObjectURL(oldUrl); } catch (_) {}
    }
    imageBlobCache.set(cacheKey, url);
    return url;
  }

  const SEL_QUOTE_MAX_RUNES = 300;

  /**
   * Normalize a user-selected quote excerpt identically to Collie native web & Go cleanQuoteExcerpt:
   * replaces line breaks/tabs with spaces, strips ASCII control chars, collapses whitespace, trims,
   * and caps length at 300 Unicode code points (appending "…" when truncated).
   */
  function cleanSelectionQuoteText(raw) {
    const s = String(raw ?? "")
      .replace(/[\r\n\t]+/g, " ")
      .replace(/[\u0000-\u001F\u007F]+/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!s) return "";
    const chars = Array.from(s);
    if (chars.length <= SEL_QUOTE_MAX_RUNES) return s;
    return chars.slice(0, SEL_QUOTE_MAX_RUNES - 1).join("").trimEnd() + "…";
  }

  /**
   * Build the exact POST /api/super/say request body matching Collie native web composer.
   * Supports plain text, uploaded attachments, topic anchoring, whole-message quote (`re`),
   * and selection-quote (`re` + `quote_text`).
   */
  function buildSayPayload({ text, files, topic, machine, kind, model, effort, re, replyTo, reply_to, quoteText, quote_text, clientMsgId } = {}) {
    const finalText = formatMessageWithFiles(files, text);
    if (!finalText) throw new Error("请输入内容或添加图片附件");
    const body = {
      text: finalText,
      client_msg_id: clientMsgId || newClientMsgId("whistle"),
    };
    const reId = String(re || replyTo || reply_to || "").trim();
    if (reId) {
      body.re = reId;
      const rawQuote = quote_text !== undefined ? quote_text : quoteText;
      const cleanedQuote = rawQuote ? cleanSelectionQuoteText(rawQuote) : "";
      if (cleanedQuote) body.quote_text = cleanedQuote;
    }
    if (topic && String(topic).trim()) body.topic = String(topic).trim();
    if (machine) body.machine = machine;
    if (kind) body.kind = kind;
    if (model && String(model).trim()) body.model = String(model).trim();
    if (effort) body.effort = effort;
    return body;
  }

  /** Whistle a new task or topic reply to Collie Router (POST /api/super/say), supporting text, attachments & selection quotes. */
  async function whistleSay(event, params) {
    requireTrusted(event);
    const body = buildSayPayload(params || {});
    const res = await hubFetch("/super/say", { method: "POST", body });
    return res.data;
  }

  /** Direct-spawn or resume a single Agent without waking Router (POST /api/super/spawn). */
  async function directSpawn(event, { task, topic, kind, cwd, machine, label, model, effort, resume }) {
    requireTrusted(event);
    const body = {};
    if (resume) body.resume = resume;
    if (task && task.trim()) body.task = task.trim();
    if (!resume && !body.task) throw new Error("请填写给该 Agent 的任务简报");
    if (topic) body.topic = topic.trim();
    if (kind) body.kind = kind;
    if (cwd && cwd.trim()) body.cwd = cwd.trim();
    if (machine !== undefined && machine !== "") body.machine = machine;
    if (label && label.trim()) body.label = label.trim();
    if (model && model.trim()) body.model = model.trim();
    if (effort) body.effort = effort;
    const res = await hubFetch("/super/spawn", { method: "POST", body });
    return res.data;
  }

  /** Follow up directly with a live Agent without waking Router (POST /api/super/send). */
  async function sendToAgent(event, workerName, text) {
    requireTrusted(event);
    const clean = String(text || "").trim();
    if (!clean) throw new Error("请输入追问内容");
    const res = await hubFetch("/super/send", {
      method: "POST",
      body: { to: workerName, text: clean, thread: "chat:main" },
    });
    return res.data;
  }

  /** Answer a real blocked terminal prompt on an Agent without waking Router (POST /api/super/answer). */
  async function answerAgent(event, workerName, choice) {
    requireTrusted(event);
    const res = await hubFetch("/super/answer", {
      method: "POST",
      body: { worker: workerName, choice: String(choice) },
    });
    return res.data;
  }

  /** Gracefully stop/hibernate an Agent (retains session for --resume, POST /api/super/stop). */
  async function stopAgent(event, workerName, force) {
    requireTrusted(event);
    const res = await hubFetch("/super/stop", {
      method: "POST",
      body: { worker: workerName, force: Boolean(force) },
    });
    return res.data;
  }

  /** Create / delete custom timer without waking Router. */
  async function addTimer(event, { spec, text, topic, target }) {
    requireTrusted(event);
    if (!spec || !spec.trim()) throw new Error("请填写定时规则（如 in 15m / 09:00）");
    if (!text || !text.trim()) throw new Error("请填写触发提醒内容");
    const body = { spec: spec.trim(), text: text.trim(), thread: "chat:main" };
    if (topic) body.topic = topic.trim();
    if (target) body.target = target.trim();
    const res = await hubFetch("/super/timers", { method: "POST", body });
    return res.data;
  }

  async function deleteTimer(event, timerId) {
    requireTrusted(event);
    const res = await hubFetch(`/super/timers/${encodeURIComponent(timerId)}/delete`, {
      method: "POST",
      body: {},
    });
    return res.data;
  }

  /** Trigger manual quota refresh (respects Hub 30s cooldown). */
  async function refreshQuota(event) {
    requireTrusted(event);
    const res = await hubFetch("/quota/refresh", { method: "POST", body: {} });
    return res.data;
  }

  const WORKER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;
  const WORKER_SCREEN_SOURCES = new Set(["visible", "recent-unwrapped", "recent", "detection"]);

  function validateWorkerName(name) {
    const clean = String(name || "").trim();
    if (!clean || clean.includes("..") || !WORKER_NAME_RE.test(clean)) {
      throw new Error("无效的 Agent 名称");
    }
    return clean;
  }

  /** Read-only helper queries for drawers. */
  async function fetchWorkerDetail(name) {
    const clean = validateWorkerName(name);
    const res = await hubFetch(`/super/worker/${encodeURIComponent(clean)}`, { method: "GET" });
    return res.data;
  }

  async function fetchWorkerScreen(name, opts) {
    const clean = validateWorkerName(name);
    const cfg = opts && typeof opts === "object" ? opts : {};
    const rawSource = String(cfg.source || "recent-unwrapped").trim();
    const source = WORKER_SCREEN_SOURCES.has(rawSource) ? rawSource : "recent-unwrapped";
    const rawLines = Number(cfg.lines);
    const lines = Number.isFinite(rawLines) ? Math.max(1, Math.min(400, Math.round(rawLines))) : 160;
    const res = await hubFetch(
      `/super/show/${encodeURIComponent(clean)}?screen=1&source=${encodeURIComponent(source)}&lines=${lines}`,
      { method: "GET" }
    );
    return typeof res.data === "string" ? res.data : "";
  }

  async function fetchPaneAsk(paneId) {
    const res = await hubFetch(`/panes/${encodeURIComponent(paneId)}/ask`, { method: "GET" });
    return res.data;
  }

  async function fetchTimers() {
    const res = await hubFetch("/super/timers", { method: "GET" });
    return res.data;
  }

  /** Fetch single-topic fresh snapshot via Collie native GET /api/super/topics/view?topic=... */
  async function fetchTopicView(topicTitle) {
    const clean = String(topicTitle || "").trim();
    if (!clean) throw new Error("缺少话题名称");
    const res = await hubFetch(`/super/topics/view?topic=${encodeURIComponent(clean)}`, { method: "GET" });
    return res.data;
  }

  /**
   * Fetch a global chronological page of earlier entries via Collie native
   * GET /api/super/earlier?before=<id>&limit=<n> (limit capped at 200 by Hub).
   */
  async function fetchEarlierEntries(opts) {
    const cfg = opts || {};
    const before = String(cfg.before || "").trim();
    if (!before) {
      return { entries: [], hasOlder: false, oldestId: "", newestId: "" };
    }
    const limit = Math.max(1, Math.min(200, Number(cfg.limit) || 200));
    const qs = `?before=${encodeURIComponent(before)}&limit=${limit}`;
    const res = await hubFetch(`/super/earlier${qs}`, {
      method: "GET",
      signal: cfg.signal,
      timeoutMs: Number(cfg.timeoutMs) || 10000,
    });
    const data = (res.data && typeof res.data === "object") ? res.data : {};
    const entries = Array.isArray(data.entries) ? data.entries : [];
    const hasOlder = Boolean(data.has_older ?? data.more);
    const oldestId = String(data.oldest_id || (entries[0] && entries[0].id) || "").trim();
    const newestId = String(data.newest_id || (entries[entries.length - 1] && entries[entries.length - 1].id) || "").trim();
    return { entries, hasOlder, oldestId, newestId };
  }

  function entryMatchesTopicFilter(entry, cleanTopic, cleanRootId, isFreePasture) {
    if (!entry || typeof entry !== "object") return false;
    const eTopic = String(entry.topic || "").trim();
    if (isFreePasture) {
      if (!eTopic) return true;
      return Boolean(cleanRootId && (String(entry.root_id || "").trim() === cleanRootId || String(entry.id || "").trim() === cleanRootId));
    }
    if (cleanTopic && eTopic === cleanTopic) return true;
    if (cleanRootId) {
      const eRoot = String(entry.root_id || "").trim();
      const eId = String(entry.id || "").trim();
      if (eRoot === cleanRootId || eId === cleanRootId) return true;
    }
    return false;
  }

  /**
   * Load an older batch of messages for a single topic by paging backward through
   * Collie Hub's read-only GET /api/super/earlier?before=<cursor>&limit=200.
   * Returns { entries, hasMore, nextBefore, oldestId, scannedPages }.
   */
  async function fetchTopicOlderHistory(topicTitle, opts) {
    const cfg = opts || {};
    const cleanTopic = String(topicTitle || "").trim();
    const cleanRootId = String(cfg.rootId || "").trim();
    const isFreePasture = Boolean(cfg.isFreePasture);
    let cursor = String(cfg.before || cfg.cursor || "").trim();
    if (!cursor || (!cleanTopic && !isFreePasture && !cleanRootId)) {
      return { entries: [], hasMore: false, nextBefore: cursor, oldestId: cursor, scannedPages: 0 };
    }
    const targetLimit = Math.max(1, Math.min(200, Number(cfg.limit) || 24));
    const pageLimit = Math.max(20, Math.min(200, Number(cfg.pageLimit) || 200));
    const maxScanPages = Math.max(1, Math.min(30, Number(cfg.maxScanPages) || 12));
    const seen = new Set();
    const collected = [];
    let hasOlder = false;
    let scannedPages = 0;

    while (collected.length < targetLimit && scannedPages < maxScanPages && cursor) {
      const page = await fetchEarlierEntries({
        before: cursor,
        limit: pageLimit,
        signal: cfg.signal,
        timeoutMs: cfg.timeoutMs,
      });
      scannedPages++;
      const pageEntries = Array.isArray(page.entries) ? page.entries : [];
      const hits = [];
      for (const e of pageEntries) {
        if (!entryMatchesTopicFilter(e, cleanTopic, cleanRootId, isFreePasture)) continue;
        const key = String(e.id || `${e.at || ""}:${e.role || ""}:${e.text || ""}`);
        if (seen.has(key)) continue;
        seen.add(key);
        hits.push(e);
      }
      if (hits.length) {
        collected.unshift(...hits);
      }
      hasOlder = Boolean(page.hasOlder);
      const nextCursor = String(page.oldestId || "").trim();
      if (!hasOlder || !nextCursor || nextCursor === cursor || pageEntries.length === 0) {
        cursor = nextCursor || cursor;
        hasOlder = false;
        break;
      }
      cursor = nextCursor;
    }

    collected.sort((a, b) => {
      const ta = Date.parse(a?.at || 0) || 0;
      const tb = Date.parse(b?.at || 0) || 0;
      if (ta !== tb) return ta - tb;
      const ma = /^e(\d+)$/i.exec(String(a?.id || ""));
      const mb = /^e(\d+)$/i.exec(String(b?.id || ""));
      if (ma && mb) return Number(ma[1]) - Number(mb[1]);
      return 0;
    });

    return {
      entries: collected,
      hasMore: hasOlder,
      nextBefore: cursor,
      oldestId: collected.length ? String(collected[0].id || cursor) : cursor,
      scannedPages,
    };
  }

  /** Fetch full historical topic index via Collie native read-only GET /api/super/topics?limit=... */
  async function fetchAllTopics(opts) {
    const cfg = opts || {};
    const limit = Math.max(1, Math.min(2000, Number(cfg.limit) || 1000));
    const res = await hubFetch(`/super/topics?limit=${limit}`, {
      method: "GET",
      signal: cfg.signal,
      timeoutMs: Number(cfg.timeoutMs) || 10000,
    });
    const data = (res.data && typeof res.data === "object") ? res.data : {};
    return {
      topics: Array.isArray(data.topics) ? data.topics : [],
    };
  }

  /** Fetch topic history by entry ID fallback (GET /api/super/topics/view?entry=...). */
  async function fetchTopicViewByEntry(entryId) {
    const clean = String(entryId || "").trim();
    if (!clean) throw new Error("缺少消息 ID");
    const res = await hubFetch(`/super/topics/view?entry=${encodeURIComponent(clean)}`, { method: "GET" });
    return res.data;
  }

  const SEARCH_SCOPES = new Set(["chat", "topic", "worker", "memory", "file", "all"]);

  /**
   * Read-only full-database history search via Collie Hub native GET /api/super/search?q=...
   * Aligns with Collie native Cmd+K (supports optional scope=chat|topic|worker|memory|file|all,
   * thread, cursor, limit, and caller AbortSignal for race-free debounced cancellation).
   */
  async function searchSuperHistory(query, opts) {
    const clean = String(query || "").trim();
    const cfg = opts || {};
    const rawScope = String(cfg.scope || "").trim().toLowerCase();
    const scope = rawScope && SEARCH_SCOPES.has(rawScope) ? rawScope : "";
    if (!clean) {
      return { query: "", results: [], total: 0, has_more: false, scope: scope || "chat" };
    }
    const limit = Math.max(1, Math.min(50, Number(cfg.limit) || 50));
    let qs = `?q=${encodeURIComponent(clean)}&limit=${limit}`;
    if (scope) qs += `&scope=${encodeURIComponent(scope)}`;
    const thread = String(cfg.thread || "").trim();
    if (thread) qs += `&thread=${encodeURIComponent(thread)}`;
    const cursor = String(cfg.cursor || "").trim();
    if (cursor) qs += `&cursor=${encodeURIComponent(cursor)}`;
    const res = await hubFetch(`/super/search${qs}`, {
      method: "GET",
      signal: cfg.signal,
      timeoutMs: Number(cfg.timeoutMs) || 8000,
    });
    return (res.data && typeof res.data === "object")
      ? res.data
      : { query: clean, results: [], total: 0, has_more: false, scope: scope || "chat" };
  }

  /**
   * Parallel Collie native Cmd+K search across chat replies (default scope), topics (scope=topic),
   * and Agents (scope=worker). Mirrors web/js/05a-collie-search.js runSuperSearch().
   */
  async function searchCollieCmdK(query, opts) {
    const clean = String(query || "").trim();
    if (!clean) {
      return {
        query: "",
        chat: { query: "", results: [], total: 0, has_more: false, scope: "chat" },
        topics: { query: "", results: [], total: 0, has_more: false, scope: "topic" },
        workers: { query: "", results: [], total: 0, has_more: false, scope: "worker" },
      };
    }
    const cfg = opts || {};
    const signal = cfg.signal;
    const timeoutMs = Number(cfg.timeoutMs) || 8000;
    const chatLimit = Math.max(1, Math.min(50, Number(cfg.chatLimit) || 30));
    const topicLimit = Math.max(1, Math.min(50, Number(cfg.topicLimit) || 15));
    const workerLimit = Math.max(1, Math.min(50, Number(cfg.workerLimit) || 20));
    const includeWorkers = cfg.includeWorkers !== false;

    const settled = await Promise.allSettled([
      searchSuperHistory(clean, { limit: chatLimit, signal, timeoutMs }),
      searchSuperHistory(clean, { limit: topicLimit, scope: "topic", signal, timeoutMs }),
      includeWorkers
        ? searchSuperHistory(clean, { limit: workerLimit, scope: "worker", signal, timeoutMs })
        : Promise.resolve({ query: clean, results: [], total: 0, has_more: false, scope: "worker" }),
    ]);

    if (signal && signal.aborted) {
      const err = new Error("Aborted");
      err.name = "AbortError";
      throw err;
    }

    const [chatRes, topicRes, workerRes] = settled;
    const chatOk = chatRes.status === "fulfilled";
    const topicOk = topicRes.status === "fulfilled";
    const workerOk = includeWorkers && workerRes.status === "fulfilled";
    if (!chatOk && !topicOk && !workerOk) {
      const firstErr = (chatRes.status === "rejected" && chatRes.reason)
        || (topicRes.status === "rejected" && topicRes.reason)
        || (workerRes.status === "rejected" && workerRes.reason)
        || new Error("搜索服务暂不可用");
      throw firstErr;
    }
    return {
      query: clean,
      chat: chatOk ? chatRes.value : { query: clean, results: [], total: 0, has_more: false, scope: "chat" },
      topics: topicOk ? topicRes.value : { query: clean, results: [], total: 0, has_more: false, scope: "topic" },
      workers: workerRes.status === "fulfilled"
        ? workerRes.value
        : { query: clean, results: [], total: 0, has_more: false, scope: "worker" },
      partialError: !(chatOk && topicOk && (!includeWorkers || workerOk)),
    };
  }

  /**
   * Fetch a single full entry by ID when a pending decision card's original message lies outside
   * the current /api/super snapshot or topic view window.
   * Tries Collie Hub native read-only endpoints in order:
   *   1. GET /api/super/earlier?anchor=<id>&win=4  (direct SQLite window around target entry)
   *   2. GET /api/super/topics/view?entry=<id>     (topic history / in-memory fallback)
   */
  async function fetchEntryById(entryId) {
    const clean = String(entryId || "").trim();
    if (!clean) throw new Error("缺少消息 ID");
    const findMatch = (data) => {
      const entries = Array.isArray(data?.entries) ? data.entries : [];
      const hit = entries.find((e) => e && String(e.id || "").trim() === clean) || null;
      return { hit, entries };
    };
    try {
      const res = await hubFetch(`/super/earlier?anchor=${encodeURIComponent(clean)}&win=4`, { method: "GET" });
      const { hit, entries } = findMatch(res.data);
      if (hit) return { entry: hit, entries };
    } catch (_) {
      // Fall through to topics/view?entry=...
    }
    try {
      const res2 = await hubFetch(`/super/topics/view?entry=${encodeURIComponent(clean)}`, { method: "GET" });
      const { hit, entries } = findMatch(res2.data);
      if (hit) return { entry: hit, entries };
    } catch (_) {
      // Entry unavailable on both endpoints
    }
    return { entry: null, entries: [] };
  }

  /**
   * Rename (or confirmed-merge) a topic via Collie native POST /api/super/topics/organize.
   * Collie v0.4.14+ decodes this endpoint with DisallowUnknownFields():
   *   - Normal rename sends `{ from, to, reject_merge: true }` so accidental merges return 409.
   *   - Confirmed merge (`opts.confirmMerge === true`) omits `reject_merge` (sends `{ from, to }` only,
   *     never an undeclared `merge` field that would trigger HTTP 400).
   */
  async function renameTopic(event, fromTitle, toTitle, opts) {
    requireTrusted(event);
    const from = String(fromTitle || "").trim();
    const to = String(toTitle || "").trim();
    if (!from) throw new Error("原话题名为空");
    if (!to) throw new Error("请输入新的话题名称");
    if (from === to) return { from, to, unchanged: true };

    const confirmMerge = Boolean(opts && opts.confirmMerge);
    const body = confirmMerge ? { from, to } : { from, to, reject_merge: true };
    const res = await hubFetch("/super/topics/organize", { method: "POST", body });
    return res.data;
  }

  /** Sync Collie native coat preference via PATCH /api/ui-prefs (gracefully tolerates direct/offline mode). */
  async function saveCoatPref(event, coatId) {
    requireTrusted(event);
    const clean = String(coatId || "").trim();
    if (!clean) throw new Error("无效毛色");
    const res = await hubFetch("/ui-prefs", {
      method: "PATCH",
      body: { coat: clean },
    });
    return res.data;
  }

  /** Read-only paired peers list via Collie native GET /api/super/peers. */
  async function fetchPeers(opts) {
    const cfg = opts || {};
    const res = await hubFetch("/super/peers", {
      method: "GET",
      signal: cfg.signal,
      timeoutMs: Number(cfg.timeoutMs) || 10000,
    });
    return (res.data && typeof res.data === "object")
      ? res.data
      : { enabled: true, peers: [], summary: null };
  }

  /** Read-only 1-on-1 peer correspondence via Collie native GET /api/super/peers/{id}/messages. */
  async function fetchPeerMessages(peerId, opts) {
    const cleanId = String(peerId || "").trim();
    if (!cleanId) throw new Error("缺少狗友 ID");
    const cfg = opts || {};
    const limit = Math.max(1, Math.min(80, Number(cfg.limit) || 40));
    const qs = new URLSearchParams({ limit: String(limit) });
    if (cfg.before && String(cfg.before).trim()) {
      qs.set("before", String(cfg.before).trim());
    }
    const res = await hubFetch(`/super/peers/${encodeURIComponent(cleanId)}/messages?${qs.toString()}`, {
      method: "GET",
      signal: cfg.signal,
      timeoutMs: Number(cfg.timeoutMs) || 12000,
    });
    return (res.data && typeof res.data === "object")
      ? res.data
      : { peer: null, messages: [], total: 0, has_more: false, next_before: "" };
  }

  /**
   * Format a manual peer DM request matching Collie native web/js/08-peers.js composeToPeer().
   * Collie Hub enforces an always-on deferred approval token on POST /api/super/peers/{id}/send,
   * so human-initiated peer messages go through POST /api/super/say for Collie's native
   * --opt confirmation card flow rather than bypassing Hub approval checks.
   */
  function buildPeerSayText(peerId, text, opts) {
    const cleanId = String(peerId || "").trim();
    if (!cleanId) throw new Error("缺少狗友 ID");
    const cleanText = String(text || "").trim();
    if (!cleanText) throw new Error("请输入私信内容");
    if (cleanText.length > 16000) throw new Error("私信正文超过 16 KB 限制");
    const cfg = opts || {};
    const cleanName = String(cfg.peerName || "").trim();
    const targetLabel = (cleanName && cleanName !== cleanId)
      ? `「${cleanName}」（peer_id: ${cleanId}）`
      : `「${cleanName || cleanId}」`;
    return `给${targetLabel}发消息：${cleanText}`;
  }

  /**
   * Manually initiate a direct message to a paired peer via Collie's native human chat endpoint
   * (POST /api/super/say), matching Collie Web UI's composeToPeer -> approval card flow.
   * Strictly requires a trusted human UI event (event.isTrusted === true).
   * Never auto-sends, never auto-replies, and never bypasses Hub external approval guardrails.
   */
  async function sendPeerMessage(event, peerId, text, opts) {
    requireTrusted(event);
    const cleanId = String(peerId || "").trim();
    const cleanText = String(text || "").trim();
    const sayText = buildPeerSayText(cleanId, cleanText, opts);
    const cfg = opts || {};
    const body = {
      text: sayText,
      client_msg_id: cfg.clientMsgId || newClientMsgId("peer_dm"),
    };
    return withLock(`collie-pasture-peer-send-${cleanId}`, async () => {
      const res = await hubFetch("/super/say", {
        method: "POST",
        body,
        timeoutMs: 18000,
      });
      return {
        ...(res.data && typeof res.data === "object" ? res.data : {}),
        mode: "collie_approval",
        peer_id: cleanId,
        body: cleanText,
      };
    });
  }

  const api = Object.freeze({
    SEL_QUOTE_MAX_RUNES,
    newClientMsgId,
    cleanSelectionQuoteText,
    buildSayPayload,
    buildDecisionPickPayload,
    buildDecisionReplyPayload,
    buildPeerSayText,
    explainHttpError,
    formatMessageWithFiles,
    uploadFile,
    fetchImageBlobUrl,
    pickDecision,
    replyDecision,
    dismissCard,
    whistleSay,
    directSpawn,
    sendToAgent,
    answerAgent,
    stopAgent,
    addTimer,
    deleteTimer,
    refreshQuota,
    validateWorkerName,
    fetchWorkerDetail,
    fetchWorkerScreen,
    fetchPaneAsk,
    fetchTimers,
    fetchTopicView,
    fetchEarlierEntries,
    fetchTopicOlderHistory,
    fetchTopicViewByEntry,
    fetchAllTopics,
    fetchEntryById,
    searchSuperHistory,
    searchCollieCmdK,
    renameTopic,
    saveCoatPref,
    fetchPeers,
    fetchPeerMessages,
    sendPeerMessage,
  });

  global.ColliePastureActions = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);

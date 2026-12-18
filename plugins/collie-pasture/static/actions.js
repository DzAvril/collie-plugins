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
      signal: global.AbortSignal?.timeout?.(20000),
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

  /** Pick a --opt or switch decision card with pre-flight freshness verification & cross-tab lock. */
  async function pickDecision(event, card, optionIndex) {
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
      const text = card.options[optionIndex];
      if (!text) throw new Error("无效选项");
      const res = await hubFetch("/super/say", {
        method: "POST",
        body: {
          re: card.id,
          text,
          pick: true,
          client_msg_id: newClientMsgId("pick"),
        },
      });
      return res.data;
    });
  }

  /** Send an in-place custom reply to a pending card. */
  async function replyDecision(event, card, text) {
    requireTrusted(event);
    const clean = String(text || "").trim();
    if (!clean) throw new Error("请输入回复内容");
    return withLock(`collie-pasture-card-${card.id}`, async () => {
      const { data: snap } = await hubFetch("/super", { method: "GET" });
      if (!cardStillMatches(card, snap)) {
        throw Object.assign(new Error("该待拍板卡片已关闭或变化，本次未发送。"), { status: 409 });
      }
      const res = await hubFetch("/super/say", {
        method: "POST",
        body: {
          re: card.id,
          text: clean,
          in_place: true,
          client_msg_id: newClientMsgId("reply"),
        },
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

  /** Whistle a new task or topic reply to Collie Router (POST /api/super/say), supporting text and/or uploaded attachments. */
  async function whistleSay(event, { text, files, topic, machine, kind, model, effort }) {
    requireTrusted(event);
    const finalText = formatMessageWithFiles(files, text);
    if (!finalText) throw new Error("请输入内容或添加图片附件");
    const body = {
      text: finalText,
      client_msg_id: newClientMsgId("whistle"),
    };
    if (topic) body.topic = topic.trim();
    if (machine) body.machine = machine;
    if (kind) body.kind = kind;
    if (model) body.model = model.trim();
    if (effort) body.effort = effort;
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

  /** Read-only helper queries for drawers. */
  async function fetchWorkerDetail(name) {
    const res = await hubFetch(`/super/worker/${encodeURIComponent(name)}`, { method: "GET" });
    return res.data;
  }

  async function fetchWorkerScreen(name) {
    const res = await hubFetch(
      `/super/show/${encodeURIComponent(name)}?screen=1&source=recent-unwrapped&lines=80`,
      { method: "GET" }
    );
    return res.data;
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
   * Handles HTTP 409 merge-confirmation gracefully if a newer Hub enforces server-side 409 merge guard.
   */
  async function renameTopic(event, fromTitle, toTitle, opts) {
    requireTrusted(event);
    const from = String(fromTitle || "").trim();
    const to = String(toTitle || "").trim();
    if (!from) throw new Error("原话题名为空");
    if (!to) throw new Error("请输入新的话题名称");
    if (from === to) return { from, to, unchanged: true };

    const body = { from, to };
    try {
      const res = await hubFetch("/super/topics/organize", { method: "POST", body });
      return res.data;
    } catch (err) {
      if (err && err.status === 409 && opts && opts.confirmMerge) {
        // Forward-compatible with PR #43 server-side 409 merge confirmation if installed on Hub
        const res2 = await hubFetch("/super/topics/organize", {
          method: "POST",
          body: { from, to, merge: true },
        });
        return res2.data;
      }
      throw err;
    }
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

  const api = Object.freeze({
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
    fetchWorkerDetail,
    fetchWorkerScreen,
    fetchPaneAsk,
    fetchTimers,
    fetchTopicView,
    fetchEntryById,
    renameTopic,
    saveCoatPref,
  });

  global.ColliePastureActions = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);

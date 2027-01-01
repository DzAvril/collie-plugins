/* Right slide-over interactive drawer: Agent live terminal SSE, Decisions, Whistle/Spawn, Barn, Windmill, Quota, Silo. */
(function (global) {
  "use strict";

  const ANSI_COLORS = {
    30: "#4c5450", 31: "#e07a72", 32: "#6bc48e", 33: "#e0b363",
    34: "#6fa8dc", 35: "#c394d6", 36: "#63c2be", 37: "#dce3de",
    90: "#7a857f", 91: "#f09992", 92: "#8cdca9", 93: "#f0cb84",
    94: "#94c1eb", 95: "#d9b4e8", 96: "#8adbd7", 97: "#ffffff",
  };

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  /**
   * Mark a free-text control as non-credential for password managers.
   *
   * Safari/iCloud Keychain and the Chromium iCloud Passwords extension run
   * credential heuristics on <form> + submit-button structures and on names /
   * placeholders that resemble username/password/OTP fields. Every composer in
   * this app is JS-driven (server CSP sets `form-action 'none'`), so we opt out
   * explicitly with standard autocomplete hints plus the vendor ignore
   * attributes used by 1Password/LastPass/Bitwarden/Dashlane. Never use
   * free-text fields with an SMS/2FA one-time-code autocomplete token.
   */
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

  /**
   * Convert a pure-JS composer container to a group instead of a <form>, so
   * password managers never classify it as a login/signup form. The send
   * button must stay `type="button"` and submit via click/Enter handlers.
   */
  function markComposerGroup(node, label) {
    if (!node || typeof node.setAttribute !== "function") return node;
    node.setAttribute("role", "group");
    if (label) node.setAttribute("aria-label", label);
    return node;
  }

  /**
   * Lightweight inline SVG icon factory (zero emoji tofu across all OS/font stacks, CSP-safe).
   */
  const SVG_NS = "http://www.w3.org/2000/svg";
  const ICON_PATHS = {
    mail:    ['M4 6h16a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Z', 'm22 8-10 6L2 8'],
    note:    ['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z', 'M14 2v6h6', 'M8 13h8', 'M8 17h5'],
    lock:    ['M5 11h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2Z', 'M7 11V7a5 5 0 0 1 10 0v4'],
    warn:    ['M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z', 'M12 9v4', 'M12 17h.01'],
    silo:    ['M3 20h18', 'M6 20V11', 'M12 20V6', 'M18 20v-7'],
    drop:    ['M12 2.7 6.3 9.6a7 7 0 1 0 11.4 0Z'],
    wind:    ['M17.7 7.7a2.5 2.5 0 1 1 1.8 4.3H2', 'M9.6 4.6A2 2 0 1 1 11 8H2', 'M12.6 19.4A2 2 0 1 0 14 16H2'],
    refresh: ['M21 12a9 9 0 1 1-2.64-6.36', 'M21 3v6h-6'],
    stop:    ['M6 6h12v12H6Z'],
    play:    ['M6 4l14 8-14 8Z'],
    plus:    ['M12 5v14', 'M5 12h14'],
    cpu:     ['M5 5h14v14H5Z', 'M9 9h6v6H9Z', 'M9 2v3', 'M15 2v3', 'M9 19v3', 'M15 19v3', 'M2 9h3', 'M2 15h3', 'M19 9h3', 'M19 15h3'],
    pin:     ['M12 17v5', 'M9 11V4h6v7l3 3H6Z'],
    spark:   ['M12 2l2.4 7.2L22 12l-7.6 2.8L12 22l-2.4-7.2L2 12l7.6-2.8Z'],
    eye:     ['M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z', 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z'],
    eyeOff:  ['M3 3l18 18', 'M10.6 10.6a2.5 2.5 0 0 0 3.5 3.5', 'M9.9 5.2A10.4 10.4 0 0 1 12 5c6.5 0 10 7 10 7a16.7 16.7 0 0 1-3.2 4.3', 'M6.6 6.6C4 8.4 2 12 2 12s3.5 7 10 7c1.6 0 3.1-.4 4.4-1'],
    edit:    ['M12 20h9', 'M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z'],
    close:   ['M6 6l12 12', 'M18 6L6 18'],
    sendUp:  ['M12 19V5', 'M5 12l7-7 7 7'],
    chevDown:['M7 10l5 5 5-5'],
    quote:   [
      'M16 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z',
      'M5 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z',
    ],
  };

  function svgIcon(name, size) {
    const sz = size || 14;
    const span = document.createElement("span");
    span.className = "ui-ico";
    span.setAttribute("aria-hidden", "true");
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("width", String(sz));
    svg.setAttribute("height", String(sz));
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    for (const d of (ICON_PATHS[name] || ICON_PATHS.spark)) {
      const p = document.createElementNS(SVG_NS, "path");
      p.setAttribute("d", d);
      svg.appendChild(p);
    }
    span.appendChild(svg);
    return span;
  }

  function labelWithIcon(iconName, text, size) {
    const wrap = el("span", "head-with-ico");
    wrap.append(svgIcon(iconName, size || 14), el("span", "", text));
    return wrap;
  }

  /**
   * Resolve the user's made choice for a Collie decision entry (options / switch_options).
   * Checks optimistic local picks, Collie server `e.pick`, compat fields (`picked`/`choice`/`chosen`/`answered`),
   * and linked user reply entries (`re.entry === e.id` or `re === e.id`).
   * Returns null if not a decision entry or still actively pending.
   */
  function resolveEntryDecision(entry, allEntries, resolvedChoices, activePendingIds) {
    if (!entry || typeof entry !== "object") return null;
    const eid = String(entry.id || "").trim();
    const opts = Array.isArray(entry.options) ? entry.options : [];
    const switchOpts = Array.isArray(entry.switch_options) ? entry.switch_options : [];
    const hasOptions = opts.length > 0 || switchOpts.length > 0;

    const getLocal = () => {
      if (!eid || !resolvedChoices) return null;
      if (resolvedChoices instanceof Map) return resolvedChoices.get(eid) || null;
      if (typeof resolvedChoices === "object") return resolvedChoices[eid] || null;
      return null;
    };

    const localPick = getLocal();
    if (localPick && (localPick.state || localPick.text)) {
      return {
        state: String(localPick.state || (localPick.text ? "picked" : "dismissed")),
        text: String(localPick.text || "").trim(),
        at: String(localPick.at || ""),
      };
    }

    const isStillPending = Boolean(
      eid && activePendingIds && (
        activePendingIds instanceof Set
          ? activePendingIds.has(eid)
          : (Array.isArray(activePendingIds) && activePendingIds.includes(eid))
      )
    );
    if (isStillPending) return null;

    // 1. Canonical Collie Hub field: entry.pick = { state: "picked"|"custom"|"dismissed"|"superseded"|"receded", text, at, in_place }
    if (entry.pick && typeof entry.pick === "object" && (entry.pick.state || entry.pick.text)) {
      const txt = String(entry.pick.text || "").trim();
      const st = String(entry.pick.state || (txt ? "picked" : "dismissed"));
      if (st !== "receded") {
        return { state: st, text: txt, at: String(entry.pick.at || "") };
      }
    }

    // 2. Compatible alternative fields: picked / choice / chosen / answered
    for (const field of ["picked", "choice", "chosen", "answered"]) {
      const raw = entry[field];
      if (!raw) continue;
      if (typeof raw === "string" && raw.trim()) {
        return { state: "picked", text: raw.trim(), at: "" };
      }
      if (typeof raw === "object") {
        const txt = String(raw.text || raw.label || raw.value || raw.option || "").trim();
        const st = String(raw.state || (txt ? "picked" : "dismissed"));
        if (txt || raw.state) return { state: st, text: txt, at: String(raw.at || "") };
      }
    }

    if (!hasOptions) return null;

    // 3. Linked user reply entry pointing to this decision card via re.entry / re
    if (eid && Array.isArray(allEntries) && allEntries.length > 0) {
      const parentOf = new Map();
      for (let i = 0; i < allEntries.length; i++) {
        const x = allEntries[i];
        if (!x || !x.id) continue;
        const ref = typeof x.re === "string" ? x.re : (x.re && typeof x.re === "object" ? x.re.entry : "");
        if (ref) parentOf.set(String(x.id), String(ref));
      }
      for (let i = 0; i < allEntries.length; i++) {
        const x = allEntries[i];
        if (!x || x.role !== "user") continue;
        let cur = typeof x.re === "string" ? x.re : (x.re && typeof x.re === "object" ? x.re.entry : "");
        let matched = false;
        for (let step = 0; step < 16 && cur; step++) {
          if (String(cur) === eid) { matched = true; break; }
          cur = parentOf.get(String(cur)) || "";
        }
        if (matched) {
          const txt = String(x.text || "").trim();
          if (txt) {
            const matchedOpt = opts.some((o) => String(o).trim() === txt);
            return {
              state: matchedOpt ? "picked" : "custom",
              text: txt,
              at: String(x.at || ""),
            };
          }
        }
      }
    }

    // 4. Entry had options and is no longer pending (e.g. dismissed)
    if (entry.role === "collie") {
      return { state: "dismissed", text: "", at: "" };
    }
    return null;
  }

  function buildDecisionReceiptEl(decision) {
    if (!decision) return null;
    const isMuted = decision.state === "dismissed" || decision.state === "superseded";
    const isCustom = decision.state === "custom";
    const bar = el("div", "decision-picked-bar" + (isMuted ? " is-dismissed" : "") + (isCustom ? " is-custom" : ""));
    const pill = el("span", "decision-picked-pill");
    if (decision.state === "picked" && decision.text) {
      pill.textContent = `✓ 已选择：${decision.text}`;
    } else if (decision.state === "custom" && decision.text) {
      pill.textContent = `✓ 已补充：${decision.text}`;
    } else if (decision.state === "custom") {
      pill.textContent = "✓ 已文字回复";
    } else if (decision.state === "superseded") {
      pill.textContent = "已被新选项顶替";
    } else {
      pill.textContent = "已收起";
    }
    bar.append(pill);
    return bar;
  }

  const TOPIC_INITIAL_VISIBLE_LIMIT = 16;
  const TOPIC_HISTORY_PAGE_SIZE = 24;
  const TOPIC_HISTORY_AUTO_LOAD_PX = 56;
  const TOPIC_HISTORY_AUTO_DEBOUNCE_MS = 140;
  const ACTIVITY_ENTRY_KINDS = (global.ColliePastureStore && global.ColliePastureStore.ACTIVITY_ENTRY_KINDS instanceof Set)
    ? global.ColliePastureStore.ACTIVITY_ENTRY_KINDS
    : new Set([
        "activity", "event", "system", "status", "tool", "tool_call", "worker", "worker_event", "notice",
      ]);

  /**
   * Determine whether a topic feed entry is a non-dialogue system/worker/tool "动态" (activity) entry.
   * Strict rules:
   * - Real human-AI conversation entries (`role === "user"` or `role === "collie"`, unless explicitly tagged
   *   with an activity kind/flag) return `false`.
   * - Active pending decision/approval cards (`pendingIds` match) ALWAYS return `false` so blocking approvals
   *   are never hidden.
   * - All other entries (e.g. `role: "event" | "activity" | "system" | "status" | "worker" | "tool"` or
   *   missing role that renders as "动态" / "Agent · ...") return `true`.
   */
  function isDrawerActivityEntry(entry, pendingIds) {
    if (global.ColliePastureStore && typeof global.ColliePastureStore.isDrawerActivityEntry === "function") {
      return global.ColliePastureStore.isDrawerActivityEntry(entry, pendingIds);
    }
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

  /**
   * Filter topic entries for display in the topic drawer.
   * When `hideActivity` is true, strips activity/event entries while preserving all real dialogue and active pending cards.
   */
  function filterTopicEntriesForDisplay(entries, opts) {
    const list = Array.isArray(entries) ? entries : [];
    const cfg = opts || {};
    if (!cfg.hideActivity) return list.slice();
    const keepIds = cfg.keepIds;
    const isKept = (eid) => {
      if (!eid || !keepIds) return false;
      if (keepIds instanceof Set) return keepIds.has(eid);
      if (Array.isArray(keepIds)) return keepIds.includes(eid);
      return false;
    };
    return list.filter((e) => {
      const eid = e && e.id ? String(e.id).trim() : "";
      if (isKept(eid)) return true;
      return !isDrawerActivityEntry(e, cfg.pendingIds);
    });
  }

  /**
   * Select chronological entries shown in the topic chat feed:
   * always includes the most recent `limit` entries PLUS any earlier entry that still has an active
   * pending decision (or was resolved in the current open view), so original pending bubbles always
   * render inline in the feed without needing a duplicate bottom card.
   */
  function selectShownTopicEntries(entries, pendingIds, limit, keepIds) {
    const list = Array.isArray(entries) ? entries : [];
    const maxRecent = Number(limit) > 0 ? Number(limit) : 16;
    if (list.length <= maxRecent) return list.slice();
    const startIdx = list.length - maxRecent;
    const hasId = (col, id) => {
      if (!col || !id) return false;
      if (col instanceof Set) return col.has(id);
      if (Array.isArray(col)) return col.includes(id);
      return false;
    };
    const olderPinned = [];
    for (let i = 0; i < startIdx; i++) {
      const e = list[i];
      const eid = e && e.id ? String(e.id).trim() : "";
      if (eid && (hasId(pendingIds, eid) || hasId(keepIds, eid))) {
        olderPinned.push(e);
      }
    }
    if (!olderPinned.length) return list.slice(startIdx);
    return [...olderPinned, ...list.slice(startIdx)];
  }

  /**
   * Compute visibility & copy for the compact single-line floating pending banner
   * anchored at the bottom of the topic popover when one or more pending original
   * message bubbles have scrolled out of the visible message list viewport.
   * Never duplicates any message body text.
   */
  function computePendingFloatState(scrollerRect, targets) {
    const empty = {
      visible: false,
      count: 0,
      attentionCount: 0,
      reviewCount: 0,
      direction: "up",
      targetEntryId: "",
      offscreenIds: [],
      label: "",
    };
    if (!scrollerRect || !Array.isArray(targets) || targets.length === 0) return empty;
    const sTop = Number(scrollerRect.top);
    const sBottom = Number(scrollerRect.bottom);
    if (!Number.isFinite(sTop) || !Number.isFinite(sBottom) || sBottom <= sTop + 4) return empty;

    const EDGE_PAD = 8;
    const offscreen = [];
    for (const t of targets) {
      if (!t || !t.entryId) continue;
      const r = t.decisionRect || t.rect;
      if (!r) continue;
      const rTop = Number(r.top);
      const rBottom = Number(r.bottom);
      if (!Number.isFinite(rTop) || !Number.isFinite(rBottom) || rBottom <= rTop) continue;
      const above = rBottom <= sTop + EDGE_PAD;
      const below = rTop >= sBottom - EDGE_PAD;
      if (above || below) {
        offscreen.push({
          entryId: String(t.entryId),
          isAttention: t.isAttention !== false,
          direction: above ? "up" : "down",
        });
      }
    }
    if (!offscreen.length) return empty;

    const offAttn = offscreen.filter((x) => x.isAttention);
    const offRev = offscreen.filter((x) => !x.isAttention);
    const primaryList = offAttn.length ? offAttn : offRev;
    const primary = primaryList[0];
    const arrow = primary.direction === "down" ? "↓" : "↑";
    const count = primaryList.length;
    const label = offAttn.length
      ? `待你拍板（${count} 条）· ${arrow} 定位去拍板`
      : `未勾选便签（${count} 条）· ${arrow} 定位查看`;

    return {
      visible: true,
      count,
      attentionCount: offAttn.length,
      reviewCount: offRev.length,
      direction: primary.direction,
      targetEntryId: primary.entryId,
      offscreenIds: primaryList.map((x) => x.entryId),
      label,
    };
  }

  function isInlineNoteCancelKey(ev) {
    if (!ev) return false;
    if (ev.isComposing || ev.keyCode === 229) return false;
    return ev.key === "Escape";
  }

  /* ── 1:1 Collie Thread Drawer iMessage 3-Dot Typing Indicator State Machine ── */
  const TOPIC_TYPING_LOCAL_SEND_TTL_MS = 6000;
  const TOPIC_TYPING_HEALTH_TICK_MS = 5000;

  function toValidTypingTs(raw) {
    if (typeof raw === "number") return Number.isFinite(raw) && raw > 0 ? raw : 0;
    if (typeof raw === "string" && raw.trim()) {
      const ts = Date.parse(raw);
      return Number.isFinite(ts) && ts > 0 ? ts : 0;
    }
    return 0;
  }

  function normalizeTypingTopicKey(raw) {
    return String(raw || "").trim().toLowerCase();
  }

  function formatTypingCompactDuration(ms, opts) {
    const secs = Math.max(1, Math.floor((Number(ms) || 0) / 1000));
    if (secs < 60) return `${secs}s`;
    const mins = Math.floor(secs / 60);
    const rem = secs % 60;
    if ((opts && opts.short) || mins >= 10 || rem === 0) return `${mins}m`;
    return `${mins}m ${rem}s`;
  }

  function resolveTopicTypingHealth(router, opts) {
    const r = router || {};
    const cfg = opts || {};
    const now = typeof cfg.nowMs === "number" ? cfg.nowMs : Date.now();
    const fallbackStartMs = toValidTypingTs(cfg.fallbackSince);
    const startedMs = toValidTypingTs(r.turnStartedAt || r.turn_started_at) || fallbackStartMs;
    const lastProgMs = toValidTypingTs(r.lastProgressAt || r.last_progress_at) || startedMs;
    const elapsedMs = startedMs > 0 ? Math.max(0, now - startedMs) : 0;
    const silentMs = lastProgMs > 0 ? Math.max(0, now - lastProgMs) : 0;
    const hasRecentProgress = lastProgMs > 0 && (now - lastProgMs) < 35000;
    const isRetrying = Boolean(r.activity === "retrying" || cfg.retrying);
    const rawHealth = String(r.health || "").trim().toLowerCase();
    const health = (rawHealth === "stuck" || rawHealth === "slow" || rawHealth === "active")
      ? rawHealth
      : (isRetrying ? "slow" : "active");
    return {
      health,
      startedMs,
      lastProgMs,
      elapsedMs,
      silentMs,
      hasRecentProgress,
      isRetrying,
      nudged: Boolean(r.nudged),
      stallMinutes: Number(r.stallMinutes ?? r.stall_minutes) || 0,
      paneId: String(r.paneId || r.pane_id || "").trim(),
    };
  }

  function isCompactTopicTypingState(info) {
    return Boolean(info && !info.offline && (
      info.phase === "queued"
      || info.phase === "waking"
      || (info.phase === "working" && info.health !== "slow" && info.health !== "stuck")
    ));
  }

  function latestTopicCollieEntryId(entries) {
    if (!Array.isArray(entries)) return "";
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (e && e.role === "collie" && e.id) return String(e.id);
    }
    return "";
  }

  function hasTopicLocalSendReply(entries, localSend) {
    if (!localSend || !Array.isArray(entries)) return false;
    const storeMod = global && global.ColliePastureStore;
    const idNum = (id) => (storeMod && typeof storeMod.entryIdNum === "function" ? storeMod.entryIdNum(id) : 0);
    const afterNum = Number(localSend.afterNum || 0);
    const baseCollieId = String(localSend.baseCollieId || "");
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (!e || e.role !== "collie" || !e.id) continue;
      const eid = String(e.id);
      if (baseCollieId && eid === baseCollieId) return false;
      const n = idNum(eid);
      if (afterNum > 0 && n > 0 && n <= afterNum) return false;
      return true;
    }
    return false;
  }

  /**
   * Resolve per-topic Collie typing indicator state (1:1 aligned with Collie main #td-working + thinking_topics scoping).
   * Guarantees strict isolation across Normal mode, Zen mode, and multi-pinned drawers (zero cross-talk).
   */
  function resolveTopicTypingState(pen, model, opts) {
    if (!pen || !model) return null;
    const cfg = opts || {};
    const now = typeof cfg.nowMs === "number" ? cfg.nowMs : Date.now();
    const r = model.router || {};
    if (r.paused) return null;

    const errCode = String((r.error && r.error.code) || "").trim().toLowerCase();
    const authBlocked = Boolean(!r.alive && r.status !== "starting" && errCode === "auth");
    const regionBlocked = Boolean(r.status !== "starting" && r.status !== "working" && errCode === "region");
    const networkBlocked = Boolean(r.status !== "starting" && r.status !== "working" && errCode === "network");
    if (authBlocked || regionBlocked || networkBlocked || r.status === "dreaming" || r.status === "blocked") {
      return null;
    }

    const idSet = new Set();
    if (pen.rootId) idSet.add(String(pen.rootId).trim());
    for (const eid of (pen.entryIds || [])) {
      if (eid) idSet.add(String(eid).trim());
    }
    const entries = Array.isArray(pen.entries) ? pen.entries : [];
    for (const e of entries) {
      if (e && e.id) idSet.add(String(e.id).trim());
    }
    const topicKeyNorm = normalizeTypingTopicKey(pen.title || pen.key);
    const keyNorm = normalizeTypingTopicKey(pen.key);

    // 1. Per-entry msg_states attribution (strictly scoped to this topic's entry IDs)
    const msMap = (model.msgStates && typeof model.msgStates === "object") ? model.msgStates : {};
    let hasProcessing = false;
    let procRetrying = false;
    let procSince = "";
    let hasQueued = false;
    let queuedSince = "";
    for (const id of idSet) {
      const ms = msMap[id];
      if (!ms || !ms.state) continue;
      if (ms.state === "processing") {
        hasProcessing = true;
        if (ms.reason === "retrying") procRetrying = true;
        if (ms.since && (!procSince || toValidTypingTs(ms.since) < toValidTypingTs(procSince))) procSince = ms.since;
      } else if (ms.state === "queued" && ms.reason !== "paused" && ms.reason !== "auth") {
        hasQueued = true;
        if (ms.since && (!queuedSince || toValidTypingTs(ms.since) < toValidTypingTs(queuedSince))) queuedSince = ms.since;
      }
    }

    // 2. Per-topic router_busy flag
    const topicBusy = Boolean(pen.routerBusy);

    // 3. Router thinking_topics attribution (strictly matches this topic's rootId/entryIds/title/key)
    const thinkingList = Array.isArray(r.thinkingTopics) ? r.thinkingTopics : null;
    let thinkingMatchesTopic = false;
    if (thinkingList && thinkingList.length > 0) {
      for (let i = 0; i < thinkingList.length; i++) {
        const raw = String(thinkingList[i] || "").trim();
        const k = normalizeTypingTopicKey(raw);
        if (!raw) continue;
        if (idSet.has(raw) || (k && (idSet.has(k) || (topicKeyNorm && k === topicKeyNorm) || (keyNorm && k === keyNorm)))) {
          thinkingMatchesTopic = true;
          break;
        }
      }
    }
    const routerActiveForTopic = Boolean(
      thinkingMatchesTopic
      && !r.replied
      && r.status === "working"
      && (!r.turnKind || r.turnKind === "chat")
    );
    const routerQueuedForTopic = Boolean(thinkingMatchesTopic && r.queuedChat);

    // 4. Optimistic local send scoped strictly to THIS topic drawer instance
    let hasLocalSend = false;
    let localSendAtMs = 0;
    const ls = cfg.localSend;
    if (ls && ls.penKey && (ls.penKey === pen.key || normalizeTypingTopicKey(ls.penKey) === keyNorm)) {
      const ageMs = now - Number(ls.atMs || 0);
      if (ageMs >= 0 && ageMs <= TOPIC_TYPING_LOCAL_SEND_TTL_MS && !hasTopicLocalSendReply(entries, ls)) {
        hasLocalSend = true;
        localSendAtMs = Number(ls.atMs || 0);
      }
    }

    const isWorking = hasProcessing || topicBusy || routerActiveForTopic;
    const isQueued = !isWorking && (hasQueued || routerQueuedForTopic || hasLocalSend);
    if (!isWorking && !isQueued) return null;

    // Count parallel busy topics for slow-tier disclosure note
    let busyTopicCount = 0;
    const seenBusyKeys = new Set();
    for (const p of (model.allPens || [])) {
      if (p && p.routerBusy) {
        const bk = String(p.rootId || p.key || "").trim();
        if (bk && !seenBusyKeys.has(bk)) {
          seenBusyKeys.add(bk);
          busyTopicCount += 1;
        }
      }
    }
    const selfKey = String(pen.rootId || pen.key || "").trim();
    if (isWorking && selfKey && !seenBusyKeys.has(selfKey)) {
      busyTopicCount += 1;
    }

    const offline = Boolean(cfg.offline ?? model.sseOffline);
    if (offline) {
      return {
        phase: "offline",
        offline: true,
        health: "",
        source: hasProcessing ? "chat" : (pen.routerBusySource || "chat"),
        elapsedMs: 0,
        silentMs: 0,
        hasRecentProgress: false,
        isRetrying: false,
        nudged: false,
        paneId: String(r.paneId || "").trim(),
        busyTopicCount,
      };
    }

    if (isWorking) {
      const fallbackSince = procSince || pen.routerBusySince || "";
      const hInfo = resolveTopicTypingHealth(r, { nowMs: now, fallbackSince, retrying: procRetrying });
      return {
        phase: "working",
        offline: false,
        source: hasProcessing ? "chat" : (pen.routerBusySource || "chat"),
        busyTopicCount,
        ...hInfo,
      };
    }

    const waking = !r.alive || r.status === "starting";
    const startMs = toValidTypingTs(queuedSince) || localSendAtMs;
    return {
      phase: waking ? "waking" : "queued",
      offline: false,
      health: "active",
      source: "chat",
      elapsedMs: startMs > 0 ? Math.max(0, now - startMs) : 0,
      silentMs: 0,
      hasRecentProgress: false,
      isRetrying: false,
      nudged: false,
      paneId: String(r.paneId || "").trim(),
      busyTopicCount,
    };
  }

  const BUILTIN_AGENT_KINDS = Object.freeze([
    ["claude", "Claude"],
    ["codex", "Codex"],
    ["windows-codex", "Windows Codex"],
    ["agy", "Antigravity"],
    ["doubao", "Doubao"],
    ["cursor", "Cursor"],
    ["pi", "Pi"],
    ["omp", "Oh My Pi"],
  ]);

  const EFFORT_LABELS = Object.freeze({
    off: "关闭",
    minimal: "极简",
    low: "低",
    medium: "中",
    high: "高",
    xhigh: "超高",
    max: "极限",
    auto: "自动",
  });

  const AGY_EFFORT_RE = /-(low|medium|high|xhigh|max)$/i;
  const PI_THINKING_SUFFIX_RE = /:(off|minimal|low|medium|high|xhigh|max|auto)$/i;

  function normModelKind(kind) {
    const k = String(kind || "").trim().toLowerCase();
    if (k === "antigravity") return "agy";
    if (k === "cursor-agent") return "cursor";
    if (k === "oh-my-pi") return "omp";
    return k;
  }

  /**
   * 1:1 port of Collie web/js/06-collie-asks-compose.js effortsFor(info, kind, model).
   * Returns supported reasoning effort options for the selected engine & model (empty array hides the effort chip).
   */
  function effortsFor(info, kind, model) {
    const sel = String(model || "").trim();
    const k = normModelKind(kind);
    if (k === "cursor" && /\[[^\]]*\beffort\s*=/i.test(sel)) return [];
    if (k === "agy" && sel && (AGY_EFFORT_RE.test(sel) || /orchestrator/i.test(sel))) return [];
    if ((k === "pi" || k === "omp") && sel && PI_THINKING_SUFFIX_RE.test(sel)) return [];
    const id = sel || String((info && info.default) || "").trim();
    const m = id && info && Array.isArray(info.models) ? info.models.find((x) => x && x.id === id) : null;
    if (m && Array.isArray(m.efforts) && (sel || m.efforts.length)) return m.efforts;
    return info && Array.isArray(info.efforts) ? info.efforts : [];
  }

  function friendlyModelLabel(m) {
    if (!m) return "";
    if (typeof m === "string") {
      const s = m.trim();
      return s ? (s.split("/").pop() || s) : "";
    }
    const lbl = String(m.label || m.displayName || m.display_name || "").trim();
    if (lbl) return lbl;
    const id = String(m.id || "").trim();
    return id ? (id.split("/").pop() || id) : "";
  }

  /**
   * Resolve exact POST /api/super/say dispatch override fields (machine, kind, model, effort)
   * matching Collie web/js/06-collie-asks-compose.js targetOverrideFlags & sendSuper().
   */
  function resolveDispatchPayload({ target, targetDefault, modelInfo, fallbackMachine, fallbackKind } = {}) {
    const d = {
      machine: String((targetDefault && targetDefault.machine) || "").trim(),
      kind: normModelKind((targetDefault && targetDefault.kind) || "claude") || "claude",
      model: String((targetDefault && targetDefault.model) || "").trim(),
      effort: String((targetDefault && targetDefault.effort) || "").trim(),
    };
    const rawT = target && typeof target === "object" ? target : null;
    const effMachine = rawT && rawT.machine !== undefined ? String(rawT.machine || "").trim() : d.machine;
    const effKind = rawT && rawT.kind !== undefined ? (normModelKind(rawT.kind) || d.kind) : d.kind;
    const kindChanged = effKind !== d.kind;
    const baseModel = kindChanged ? "" : d.model;
    const baseEffort = kindChanged ? "" : d.effort;
    const effModel = rawT && rawT.model !== undefined ? String(rawT.model || "").trim() : baseModel;
    const effEffortRaw = rawT && rawT.effort !== undefined ? String(rawT.effort || "").trim() : baseEffort;
    const effList = effortsFor(modelInfo, effKind, effModel);
    const hideEff = effList.length === 0;
    const effEffort = (!hideEff && effList.includes(effEffortRaw)) ? effEffortRaw : "";
    const defOwnEffort = (!hideEff && effList.includes(baseEffort)) ? baseEffort : "";

    const machineChanged = effMachine !== d.machine;
    const modelChanged = effModel !== baseModel;
    const effortChanged = !hideEff && effEffort !== defOwnEffort && effEffort !== "";
    const anyOverride = machineChanged || kindChanged || modelChanged || effortChanged;

    if (anyOverride) {
      return {
        anyOverride: true,
        machineChanged,
        kindChanged,
        modelChanged,
        effortChanged,
        machine: machineChanged ? (effMachine || "local") : "",
        kind: kindChanged ? effKind : "",
        model: (modelChanged || kindChanged) ? effModel : "",
        effort: (effortChanged || kindChanged) ? effEffort : "",
      };
    }

    const fbMachine = String(fallbackMachine || "").trim();
    const fbKind = normModelKind(fallbackKind || "");
    return {
      anyOverride: false,
      machineChanged: false,
      kindChanged: false,
      modelChanged: false,
      effortChanged: false,
      machine: fbMachine,
      kind: fbKind,
      model: "",
      effort: "",
    };
  }

  /**
   * Compute native Collie-style dispatch pill copy & override state for the composer toolbar
   * (1:1 aligned with Collie web/js/06-collie-asks-compose.js updateDispatchBar).
   */
  function formatWhistleDispatchPill({
    expanded,
    defaultMachineId,
    machineId,
    machineName,
    kind,
    defaultKind,
    kindLabel,
    model,
    defaultModel,
    modelLabel,
    effort,
    defaultEffort,
    topic,
  } = {}) {
    const cleanMachine = String(machineId || "").trim();
    const defMachine = String(defaultMachineId || "").trim();
    const cleanKind = normModelKind(kind || "");
    const defKind = normModelKind(defaultKind || "");
    const cleanModel = String(model || "").trim();
    const defModel = String(defaultModel || "").trim();
    const cleanEffort = String(effort || "").trim();
    const defEffort = String(defaultEffort || "").trim();
    const cleanTopic = String(topic || "").trim();
    const machineChanged = cleanMachine !== defMachine;
    const kindChanged = defKind ? (Boolean(cleanKind) && cleanKind !== defKind) : Boolean(cleanKind);
    const modelChanged = cleanModel !== (kindChanged ? "" : defModel) && Boolean(cleanModel || defModel);
    const effortChanged = cleanEffort !== (kindChanged ? "" : defEffort) && Boolean(cleanEffort);
    const topicChanged = Boolean(cleanTopic);
    const hasOverride = machineChanged || kindChanged || modelChanged || effortChanged || topicChanged;
    const KIND_LABELS = Object.fromEntries(BUILTIN_AGENT_KINDS);
    const parts = [];
    if (machineChanged) parts.push(String(machineName || cleanMachine || "本机"));
    if (kindChanged || modelChanged || effortChanged) {
      const kLbl = String(kindLabel || KIND_LABELS[cleanKind] || cleanKind || "").trim();
      if (kLbl) parts.push(kLbl);
    }
    if (modelChanged && (modelLabel || cleanModel)) {
      parts.push(String(modelLabel || friendlyModelLabel(cleanModel)));
    }
    if (effortChanged && cleanEffort) {
      parts.push(`思考:${EFFORT_LABELS[cleanEffort] || cleanEffort}`);
    }
    if (topicChanged) parts.push(`#${cleanTopic}`);
    let label = "派活 · 默认";
    if (expanded) {
      label = hasOverride ? "本次派活" : "派活";
    } else if (hasOverride) {
      label = `本次 · ${parts.join(" · ") || "已指定"}`;
    }
    return {
      hasOverride,
      machineChanged,
      kindChanged,
      modelChanged,
      effortChanged,
      topicChanged,
      parts,
      label,
    };
  }

  /**
   * Resolve the full Markdown text & file attachments for a pending decision/review card.
   * Priority:
   *   1. Matched entry in `entries` by `entryId` / `entry_id` / `entry` / `id` (e.g. from /api/super/topics/view)
   *   2. `card.fullText` (hydrated via store entryById or on-demand /api/super/earlier lookup)
   *   3. `card.summary` (temporary fallback only while on-demand fetch is in flight)
   * Strictly never truncates content.
   */
  function resolvePendingCardContent(card, entries) {
    if (!card || typeof card !== "object") {
      return { text: "", files: null, hasFullEntry: false, matchedEntry: null, entryId: "" };
    }
    const entryId = String(
      card.entryId ||
      card.entry_id ||
      (typeof card.entry === "string" ? card.entry : card.entry?.id) ||
      card.id ||
      ""
    ).trim();
    let matched = null;
    if (entryId && Array.isArray(entries)) {
      matched = entries.find((e) => e && String(e.id || "").trim() === entryId) || null;
    }
    const matchedText = matched && typeof matched.text === "string" ? matched.text.trim() : "";
    const cardFull = typeof card.fullText === "string" ? card.fullText.trim() : "";
    const cardSum = typeof card.summary === "string" ? card.summary.trim() : "";
    const text = matchedText || cardFull || cardSum;
    const files = (matched && Array.isArray(matched.files))
      ? matched.files
      : (Array.isArray(card.files) ? card.files : null);
    const hasFullEntry = Boolean(matchedText || card.hasFullEntry);
    return { text, files, hasFullEntry, matchedEntry: matched, entryId };
  }

  function pulseLocateTarget(node, cls) {
    if (!node) return;
    node.classList.remove(cls);
    // Force reflow so repeat clicks replay the locate animation smoothly
    void node.offsetWidth;
    node.classList.add(cls);
    setTimeout(() => {
      node.classList.remove(cls);
    }, 1800);
  }

  /** Strip ANSI/OSC/CSI control sequences safely into plain text. */
  function stripAnsiAndControl(rawText) {
    return String(rawText || "")
      .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
      .replace(/\x1b[@-Z\\-_]/g, "")
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "\n");
  }

  /** Safe ANSI-to-DOM fragment renderer (no innerHTML; strips non-SGR control sequences). */
  function renderAnsiToNode(container, rawText) {
    const frag = document.createDocumentFragment();
    const text = String(rawText || "")
      .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
      .replace(/\x1b\[[0-?]*[ -/]*[@-ln-~]/g, "")
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "\n");
    const re = /\x1b\[([0-9;]*)m/g;
    let last = 0;
    let curColor = "";
    let bold = false;
    let dim = false;
    let match;
    const appendChunk = (chunk) => {
      if (!chunk) return;
      if (curColor || bold || dim) {
        const sp = document.createElement("span");
        if (curColor) sp.style.color = curColor;
        if (bold) sp.style.fontWeight = "700";
        if (dim) sp.style.opacity = "0.72";
        sp.textContent = chunk;
        frag.appendChild(sp);
      } else {
        frag.appendChild(document.createTextNode(chunk));
      }
    };
    while ((match = re.exec(text)) !== null) {
      if (match.index > last) appendChunk(text.slice(last, match.index));
      const codes = (match[1] || "0").split(";").map(Number);
      for (const c of codes) {
        if (c === 0) { curColor = ""; bold = false; dim = false; }
        else if (c === 1) bold = true;
        else if (c === 2) dim = true;
        else if (c === 22) { bold = false; dim = false; }
        else if (ANSI_COLORS[c]) curColor = ANSI_COLORS[c];
        else if (c === 39) curColor = "";
      }
      last = re.lastIndex;
    }
    if (last < text.length) appendChunk(text.slice(last));
    container.replaceChildren(frag);
  }

  /** Rank a topic-associated Agent identically to Collie main app's threadWorkerRank. */
  function topicAgentRank(ag) {
    if (!ag) return 5;
    const ended = Boolean(ag.state === "barn" || ag.ended || ag.stopped || ag.hibernating);
    const st = String(ag.status || "").toLowerCase();
    if (ended || st === "gone" || st === "done" || st === "stopped") return 4;
    if (ag.state === "attention" || st === "blocked" || st === "error" || st === "failed") return 0;
    if (ag.state === "working" || st === "working" || st === "starting" || st === "retrying") return 1;
    if (ag.state === "scheduled" || st === "waiting") return 2;
    return 3;
  }

  /** Resolve Collie-aligned status dot class & concise Chinese label for a topic Agent. */
  function resolveTopicAgentDisplay(ag) {
    const ended = Boolean(ag.state === "barn" || ag.ended || ag.stopped || ag.hibernating);
    const st = String(ag.status || "").toLowerCase();
    if (ended) {
      if (st === "error" || st === "failed") return { ended: true, dotStatus: "error", statusText: "异常结束" };
      if (ag.hibernating) return { ended: true, dotStatus: "ended", statusText: "已休眠" };
      return { ended: true, dotStatus: "ended", statusText: "已完成" };
    }
    if (ag.silencedBlocked) return { ended: false, dotStatus: "working", statusText: "处理中" };
    if (st === "error" || st === "failed") return { ended: false, dotStatus: "error", statusText: "异常" };
    if (st === "retrying") return { ended: false, dotStatus: "retrying", statusText: "重试中" };
    if (ag.state === "attention" || st === "blocked") return { ended: false, dotStatus: "blocked", statusText: "待答" };
    if (ag.state === "working" || st === "working" || st === "starting") return { ended: false, dotStatus: "working", statusText: st === "starting" ? "启动中" : "运行中" };
    if (ag.state === "scheduled" || st === "waiting") return { ended: false, dotStatus: "waiting", statusText: "等待中" };
    return { ended: false, dotStatus: "idle", statusText: ag.stateLabel || "空闲" };
  }

  /**
   * Collect and sort all Agents associated with a topic (live + waiting + recently ended),
   * deduplicated by name and ordered identically to Collie main app's thread drawer (#td-workers).
   */
  function collectTopicAgents(pen) {
    if (!pen || typeof pen !== "object") return [];
    const seen = new Set();
    const out = [];
    const push = (ag, isBarn) => {
      if (!ag || !ag.name || seen.has(ag.name)) return;
      seen.add(ag.name);
      const disp = resolveTopicAgentDisplay(isBarn ? { ...ag, state: "barn", ended: true } : ag);
      const lastActive = Math.max(
        Date.parse(ag.reportAt || 0) || 0,
        Date.parse(ag.endedAt || 0) || 0,
        Date.parse(ag.createdAt || 0) || 0
      );
      out.push({
        ...ag,
        isEnded: disp.ended,
        dotStatus: disp.dotStatus,
        statusText: disp.statusText,
        hasLivePane: Boolean(!disp.ended && ag.paneId),
        lastActive,
      });
    };
    for (const ag of Array.isArray(pen.agents) ? pen.agents : []) push(ag, false);
    for (const bag of Array.isArray(pen.barnAgents) ? pen.barnAgents : []) push(bag, true);
    out.sort((a, b) =>
      topicAgentRank(a) - topicAgentRank(b)
      || b.lastActive - a.lastActive
      || String(a.name).localeCompare(String(b.name))
    );
    return out;
  }

  /**
   * Source badge helpers — 1:1 aligned with Collie main app (`web/js/04-collie-chat.js`).
   */
  const BLOCKED_SOURCE_SCHEMES_RE = /^(?:javascript|data|vbscript|file|blob|about|chrome|chrome-extension|chrome-search|chrome-untrusted|edge|view-source|moz-extension|safari-extension|safari-web-extension|devtools|filesystem|ftp|ftps|ws|wss|jar|wyciwyg|ms-msdt|search-ms|jscript|livescript)$/;

  function cleanSourceBadgeLabel(raw) {
    const s = String(raw ?? "")
      .replace(/[\r\n\t]+/g, " ")
      .replace(/[\u0000-\u001F\u007F]+/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!s) return "";
    const chars = Array.from(s);
    return chars.length > 80 ? chars.slice(0, 80).join("").trim() : s;
  }

  function parseSafeSourceUrl(rawUrl) {
    const raw = String(rawUrl ?? "").trim();
    if (!raw || raw.length > 2048 || /[\u0000-\u0020\u007F-\u009F\s]/.test(raw)) return "";
    const sm = raw.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//);
    if (!sm) return "";
    const scheme = sm[1].toLowerCase();
    if (BLOCKED_SOURCE_SCHEMES_RE.test(scheme)) return "";
    const after = raw.slice(sm[0].length);
    if (!after) return "";
    const authEnd = after.search(/[/?#]/);
    const authority = authEnd >= 0 ? after.slice(0, authEnd) : after;
    if (/[\\@]/.test(authority)) return "";
    let parsed;
    try { parsed = new URL(raw); } catch (_) { return ""; }
    if (parsed.protocol !== `${scheme}:` || parsed.username || parsed.password) return "";
    if (scheme === "http" || scheme === "https") {
      if (!parsed.hostname) return "";
    } else {
      if (parsed.host && !parsed.hostname) return "";
      const pathTrimmed = String(parsed.pathname || "").replace(/^\/+/, "");
      if (!parsed.hostname && !pathTrimmed) return "";
    }
    const href = parsed.href;
    if (!href || href.length > 2048) return "";
    return href;
  }

  function resolveEntrySourceBadge(entry) {
    if (!entry || typeof entry !== "object") return null;
    const explicit = cleanSourceBadgeLabel(entry.source_label);
    if (explicit) {
      return {
        label: explicit,
        kind: "explicit",
        href: parseSafeSourceUrl(entry.source_url),
        handoff: Boolean(entry.source_handoff),
      };
    }
    if (entry.role && String(entry.role).toLowerCase() !== "user") return null;
    const ch = String(entry.channel ?? "").trim().toLowerCase();
    if (ch === "feishu") return { label: "飞书", kind: "channel", channel: "feishu", href: "", handoff: false };
    if (ch === "wechat") return { label: "微信", kind: "channel", channel: "wechat", href: "", handoff: false };
    if (ch === "telegram") return { label: "Telegram", kind: "channel", channel: "telegram", href: "", handoff: false };
    return null;
  }

  /**
   * Resolve inline attached workers / subagents for a Collie message entry,
   * aligned with Collie main app (`06-super-render.js:computeSuperAttachedSpawns` & `resolveSuperSpawnDispatchInfo`).
   */
  function resolveAttachedWorkerDisplay(refName, spawnEntry, workerMap) {
    const ref = String(refName || spawnEntry?.ref || "").trim();
    const w = (ref && workerMap && workerMap.get(ref)) || null;
    const rawStatus = String(w?.rawStatus || w?.status || "").trim().toLowerCase();
    const wState = String(w?.state || "").trim().toLowerCase();
    const ended = Boolean(w?.ended || w?.stopped || rawStatus === "done" || rawStatus === "gone" || rawStatus === "ended" || rawStatus === "stopped");

    let dState = "done";
    if (!ended && rawStatus === "retrying") dState = "retrying";
    else if (!ended && (wState === "working" || rawStatus === "working" || rawStatus === "starting" || rawStatus === "running")) dState = "running";
    else if (!ended && (wState === "attention" || rawStatus === "blocked" || rawStatus === "waiting")) dState = "blocked";
    else if (rawStatus === "error" || rawStatus === "failed") dState = "error";
    else if (w?.stopped || rawStatus === "stopped" || rawStatus === "aborted" || rawStatus === "cancelled") dState = "stopped";
    else if (!w && spawnEntry?.at) {
      const ageMs = Date.now() - (Date.parse(spawnEntry.at) || 0);
      if (Number.isFinite(ageMs) && ageMs >= -5000 && ageMs < 15000) dState = "running";
    }

    const dlStateText = dState === "running" ? "进行中"
      : dState === "retrying" ? "重试中"
      : dState === "blocked" ? "等你确认"
      : dState === "error" ? "出错"
      : dState === "stopped" ? "已中止"
      : "已完成";
    const dlStateCls = dState === "running" ? " is-running"
      : dState === "retrying" ? " is-attn"
      : dState === "blocked" ? " is-attn"
      : dState === "error" ? " is-danger"
      : dState === "stopped" ? " is-stopped"
      : "";
    const dlDotTone = dState === "blocked" ? " is-attn"
      : dState === "error" ? " is-danger"
      : dState === "stopped" ? " is-stopped"
      : " is-done";

    let label = String(w?.label || "").trim() || ref;
    if (!label && spawnEntry?.text) {
      const mSp = /^(?:派出|续上)\s+([^\s（(：:]+)/.exec(String(spawnEntry.text).trim());
      label = mSp ? mSp[1] : String(spawnEntry.text).trim();
    }

    return {
      id: String(spawnEntry?.id || "").trim(),
      ref,
      dState,
      dlStateText,
      dlStateCls,
      dlDotTone,
      dlLabel: label || ref,
      isSpinning: dState === "running" || dState === "retrying",
      sig: `${ref}|${dState}|${label}|${dlStateText}`,
    };
  }

  function collectMessageAttachedWorkers(collieEntry, allEntries, workerMap) {
    if (!collieEntry || String(collieEntry.role || "").toLowerCase() !== "collie") return [];
    const eid = String(collieEntry.id || "").trim();
    if (!eid) return [];
    const entries = Array.isArray(allEntries) ? allEntries : [];
    const cIdx = entries.findIndex((x) => x === collieEntry || (x && String(x.id || "").trim() === eid));
    const cAtMs = collieEntry.at ? (Date.parse(collieEntry.at) || 0) : 0;
    const ATTACH_MAX_GAP_MS = 90 * 1000;

    const seenRefs = new Set();
    const out = [];
    const addWorker = (refName, spEntry) => {
      const ref = String(refName || spEntry?.ref || "").trim();
      if (!ref || seenRefs.has(ref)) return;
      seenRefs.add(ref);
      out.push(resolveAttachedWorkerDisplay(ref, spEntry, workerMap));
    };

    // 1. Scan spawn event entries directly linked (re.entry / worker.origin_entry) or adjacent within 90s
    for (let i = 0; i < entries.length; i++) {
      const sp = entries[i];
      if (!sp || String(sp.role || "").toLowerCase() !== "event" || String(sp.tone || "").toLowerCase() !== "spawn") continue;
      const ref = String(sp.ref || "").trim();
      if (!ref) continue;
      const wRec = workerMap && workerMap.get(ref);
      const linkedOrigin = String(wRec?.origin_entry || wRec?.originEntry || "").trim();
      const linkedRe = String(sp.re?.entry || "").trim();
      if (linkedRe === eid || linkedOrigin === eid) {
        addWorker(ref, sp);
        continue;
      }
      if (cIdx >= 0 && !linkedRe && !linkedOrigin) {
        // Check if adjacent to collieEntry without any intervening user or other collie host entry
        const lo = Math.min(i, cIdx);
        const hi = Math.max(i, cIdx);
        let blocked = false;
        for (let k = lo + 1; k < hi; k++) {
          const mid = entries[k];
          if (!mid) continue;
          const mr = String(mid.role || "").toLowerCase();
          if (mr === "user" || mr === "collie") { blocked = true; break; }
        }
        if (!blocked) {
          const spAtMs = sp.at ? (Date.parse(sp.at) || 0) : 0;
          if (!cAtMs || !spAtMs || Math.abs(spAtMs - cAtMs) <= ATTACH_MAX_GAP_MS) {
            addWorker(ref, sp);
          }
        }
      }
    }

    // 2. Also include any workers in workerMap whose origin_entry explicitly points to this collieEntry
    if (workerMap instanceof Map) {
      for (const [wName, wRec] of workerMap.entries()) {
        if (!wRec) continue;
        const orig = String(wRec.origin_entry || wRec.originEntry || "").trim();
        if (orig === eid) addWorker(wName, null);
      }
    }

    return out;
  }

  /**
   * Normalize Collie Hub `entry.suggest` text using the exact same sanitization rule as
   * Collie main app (`06-collie-asks-compose.js:syncComposerSuggest`).
   */
  function normalizeSuggestText(raw) {
    return String(raw || "").replace(/[\0-\x1f\x7f\s]+/g, " ").trim();
  }

  /**
   * Resolve the active Collie-provided input prediction (`entry.suggest`) for a single topic
   * drawer view, strictly reusing Collie main app's eligibility & invalidation rules:
   * - Only inspects the latest live dialogue entry (`role === "collie" | "user"`); if the user
   *   already replied after Collie, returns null.
   * - Suppressed when the topic has active pending decision cards, or the tail entry itself is
   *   a `--check` / unresolved `--opt` card.
   * - Suppressed when the user dismissed this entry's suggestion via Escape (`suppressedIds`).
   * - Never fabricates or guesses suggestions; reads only `tail.suggest` from Collie Hub.
   */
  function resolveTopicSuggestCandidate(pen, opts) {
    if (!pen || typeof pen !== "object") return null;
    const cfg = opts || {};
    const entries = Array.isArray(pen.entries) ? pen.entries : [];
    if (!entries.length) return null;

    const suppressedIds = cfg.suppressedIds instanceof Set ? cfg.suppressedIds : null;
    const resolvedIds = cfg.resolvedIds instanceof Set ? cfg.resolvedIds : null;
    const pendingIds = cfg.pendingIds instanceof Set ? cfg.pendingIds : null;
    const hideActivity = Boolean(cfg.hideActivity);

    // Topic-level active non-ask pending decision cards suppress suggestions (matches `topicPend`)
    const attnCards = Array.isArray(pen.attentionCards) ? pen.attentionCards : [];
    const activeAttn = attnCards.filter((c) => {
      if (!c) return false;
      const cid = String(c.id || "").trim();
      const eid = String(c.entryId || c.entry_id || "").trim();
      if (resolvedIds && ((cid && resolvedIds.has(cid)) || (eid && resolvedIds.has(eid)))) return false;
      return String(c.kind || "").toLowerCase() !== "ask";
    });
    if (activeAttn.length > 0) return null;

    // Filter to live dialogue turns (collie / user), matching Collie `talk`
    const talk = [];
    for (const e of entries) {
      if (!e || typeof e !== "object") continue;
      const role = String(e.role || "").toLowerCase();
      if (role !== "collie" && role !== "user") continue;
      if (hideActivity && isDrawerActivityEntry(e, pendingIds)) continue;
      talk.push(e);
    }
    if (!talk.length) return null;

    const tail = talk[talk.length - 1];
    if (!tail || String(tail.role || "").toLowerCase() !== "collie") return null;
    const entryId = String(tail.id || "").trim();
    if (!entryId) return null;
    if (suppressedIds && suppressedIds.has(entryId)) return null;
    if (tail.check) return null;

    const hasUnresolvedOpts = Array.isArray(tail.options)
      && tail.options.length > 0
      && (!tail.pick || tail.pick.state === "receded")
      && !(resolvedIds && resolvedIds.has(entryId));
    if (hasUnresolvedOpts) return null;

    const text = normalizeSuggestText(tail.suggest);
    if (!text) return null;

    return { entryId, text, entry: tail };
  }

  /**
   * Determine whether pressing Tab should currently accept the resolved topic suggestion,
   * aligned 1:1 with Collie main app's `resolveTabSuggest`.
   */
  function canAcceptTopicSuggestWithTab(candidate, ctx) {
    if (!candidate || !candidate.text || !candidate.entryId) return false;
    const c = ctx || {};
    if (c.disabled) return false;
    if (String(c.inputValue || "") !== "") return false;
    if (c.isComposing) return false;
    if (Number(c.pendingFileCount || 0) > 0) return false;
    if (c.hasReplyQuote) return false;
    if (c.visible === false) return false;
    return true;
  }

  /**
   * Decide whether a keydown event on the multi-line quick-reply textarea should submit.
   * Enter submits; Shift+Enter inserts newline; IME composition (isComposing / keyCode 229) NEVER misfires.
   */
  /**
   * Decide whether Water Trough should render secondary per-pool breakdown cards.
   * Single-pool setups render 1 unified gauge card (no duplicate repeated 5h/7d bars!).
   */
  function shouldShowQuotaPoolDetails(quota) {
    if (!quota || !Array.isArray(quota.agents)) return false;
    const totalPools = quota.agents.reduce((sum, ag) => sum + (Array.isArray(ag?.pools) ? ag.pools.length : 0), 0);
    return totalPools >= 2;
  }

  function shouldSubmitComposerKey(ev) {
    if (!ev) return false;
    if (ev.isComposing || ev.keyCode === 229) return false;
    if (ev.key !== "Enter") return false;
    if (ev.shiftKey || ev.ctrlKey || ev.metaKey || ev.altKey) return false;
    return true;
  }

  /**
   * Smart viewport anti-overflow popover positioning with directional pointer arrow & entity clearance.
   * Ensures the popover NEVER overlaps the clicked sheep body or overhead title pill (anchorClearance >= 56px).
   * Pure function exported for Node unit testing & live Chromium verification.
   */
  function computePopoverPosition({ anchorX, anchorY, anchorBox, anchorClearance, popW, popH, viewW, viewH, margin, topSafe, bottomSafe, gap }) {
    const m = margin ?? 12;
    const tSafe = topSafe ?? 54;
    const bSafe = bottomSafe ?? 48;
    const baseGap = gap ?? 16;
    const clearance = Math.max(baseGap, Number(anchorClearance || 0));
    const w = Math.min(popW || 410, Math.max(240, viewW - m * 2));
    const h = Math.min(popH || 380, Math.max(180, viewH - tSafe - bSafe));
    const ax = Number.isFinite(anchorX) ? anchorX : viewW * 0.5;
    const ay = Number.isFinite(anchorY) ? anchorY : viewH * 0.48;

    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const maxLeft = Math.max(m, viewW - m - w);
    const maxTop = Math.max(tSafe, viewH - bSafe - h);

    // Small viewport fallback: clean centered modal
    if (viewW < 640) {
      return {
        placement: "center",
        left: Math.round(clamp((viewW - w) / 2, m, maxLeft)),
        top: Math.round(clamp((viewH - h) / 2, tSafe, maxTop)),
        arrowX: 0,
        arrowY: 0,
      };
    }

    // Effective entity edges to clear cleanly (never cover the sheep or its overhead title!)
    const padEdge = 16;
    const rightEdge = anchorBox && Number.isFinite(anchorBox.right)
      ? Math.max(anchorBox.right + padEdge, ax + clearance)
      : ax + clearance;
    const leftEdge = anchorBox && Number.isFinite(anchorBox.left)
      ? Math.min(anchorBox.left - padEdge, ax - clearance)
      : ax - clearance;
    const bottomEdge = anchorBox && Number.isFinite(anchorBox.bottom)
      ? Math.max(anchorBox.bottom + padEdge, ay + clearance)
      : ay + clearance;
    const topEdge = anchorBox && Number.isFinite(anchorBox.top)
      ? Math.min(anchorBox.top - padEdge, ay - clearance)
      : ay - clearance;

    const spaceRight = viewW - m - rightEdge;
    const spaceLeft = leftEdge - m;
    const spaceBottom = (viewH - bSafe) - bottomEdge;
    const spaceTop = topEdge - tSafe;

    // Prefer side placement that completely clears the sheep/entity bounding box!
    if (spaceRight >= w) {
      const left = clamp(rightEdge, m, maxLeft);
      const idealTop = ay - Math.min(h * 0.36, 120);
      const top = clamp(idealTop, tSafe, maxTop);
      return {
        placement: "right",
        left: Math.round(left),
        top: Math.round(top),
        arrowX: 0,
        arrowY: Math.round(clamp(ay - top - 6, 18, Math.max(18, h - 30))),
      };
    }
    if (spaceLeft >= w) {
      const left = clamp(leftEdge - w, m, maxLeft);
      const idealTop = ay - Math.min(h * 0.36, 120);
      const top = clamp(idealTop, tSafe, maxTop);
      return {
        placement: "left",
        left: Math.round(left),
        top: Math.round(top),
        arrowX: 0,
        arrowY: Math.round(clamp(ay - top - 6, 18, Math.max(18, h - 30))),
      };
    }
    // Vertical placement if neither side fits cleanly outside the entity
    if (spaceBottom >= h || (spaceBottom >= spaceTop && spaceBottom >= h * 0.75)) {
      const left = clamp(ax - w / 2, m, maxLeft);
      const top = clamp(bottomEdge, tSafe, maxTop);
      return {
        placement: "bottom",
        left: Math.round(left),
        top: Math.round(top),
        arrowX: Math.round(clamp(ax - left - 6, 20, Math.max(20, w - 32))),
        arrowY: 0,
      };
    }
    if (spaceTop >= h || (spaceTop >= spaceBottom && spaceTop >= h * 0.75)) {
      const left = clamp(ax - w / 2, m, maxLeft);
      const top = clamp(topEdge - h, tSafe, maxTop);
      return {
        placement: "top",
        left: Math.round(left),
        top: Math.round(top),
        arrowX: Math.round(clamp(ax - left - 6, 20, Math.max(20, w - 32))),
        arrowY: 0,
      };
    }
    // Neither horizontal side nor vertical band clears the entity cleanly (e.g. widened dialog over mid-meadow sheep):
    // center cleanly near anchor and clamp strictly inside the viewport with zero dangling arrow.
    return {
      placement: "center",
      left: Math.round(clamp(ax - w / 2, m, maxLeft)),
      top: Math.round(clamp(ay - h * 0.42, tSafe, maxTop)),
      arrowX: 0,
      arrowY: 0,
    };
  }

  const WHISTLE_POPOVER_MAX_WIDTH = 780;
  const WHISTLE_SPAWN_MAX_WIDTH = 440;
  const WHISTLE_POPOVER_GAP_ABOVE_FOOT = 14;

  /**
   * Compute fixed bottom-center floating geometry for the Whistle composer inside the pasture stage.
   * Always stays horizontally centered and anchored above the floating bottom control bar (.foot-float)
   * without clipping across desktop, laptop, tablet, and narrow mobile viewports.
   */
  function computeWhistleBottomCenterPosition({ popW, popH, viewW, viewH, margin, topSafe, bottomSafe, footHeight, maxWidth } = {}) {
    const vw = Math.max(320, Number(viewW) || 1280);
    const vh = Math.max(240, Number(viewH) || 800);
    const m = margin ?? (vw <= 480 ? 10 : 12);
    const tSafe = topSafe ?? (vw <= 768 ? 92 : 56);
    const defaultFootReserve = vw <= 860 ? 52 : 58;
    const measuredBottom = Number.isFinite(Number(footHeight)) && Number(footHeight) > 0
      ? Math.ceil(Number(footHeight)) + WHISTLE_POPOVER_GAP_ABOVE_FOOT
      : 0;
    const bSafe = Math.max(
      Number.isFinite(Number(bottomSafe)) ? Number(bottomSafe) : defaultFootReserve,
      measuredBottom
    );
    const widthCap = Number(maxWidth) > 0 ? Number(maxWidth) : WHISTLE_POPOVER_MAX_WIDTH;
    const requestedW = Number(popW) > 0 ? Math.min(Number(popW), widthCap) : widthCap;
    const w = Math.round(Math.min(requestedW, Math.max(240, vw - m * 2)));
    const maxH = Math.round(Math.max(96, vh - tSafe - bSafe));
    const h = Math.round(Math.min(Math.max(64, Number(popH) || 108), maxH));
    const left = Math.round(Math.max(m, Math.min(vw - m - w, (vw - w) / 2)));
    const top = Math.round(Math.max(tSafe, vh - bSafe - h));
    return {
      placement: "bottom-center",
      left,
      top,
      width: w,
      maxHeight: maxH,
      bottomOffset: Math.round(bSafe),
      topSafe: Math.round(tSafe),
      margin: m,
    };
  }

  const POPOVER_WIDTH_STORAGE_KEY = "collie.pasture.popoverWidth";
  const POPOVER_DEFAULT_WIDTH = 410;
  const POPOVER_MIN_WIDTH = 360;
  const POPOVER_WIDE_TARGET = 820;
  const POPOVER_MAX_WIDTH = 960;
  const POPOVER_WIDE_VIEWPORT_RATIO = 0.88;
  const POPOVER_EXPANDED_THRESHOLD = 24;
  const POPOVER_DRAG_THRESHOLD_PX = 3;
  const POPOVER_DRAG_EXCLUDE_SEL = 'button, a, input, select, textarea, [data-no-drag], [role="button"], [contenteditable]';

  /**
   * Clamp a popover top-left coordinate strictly inside the safe viewport band
   * (respecting top HUD, bottom bar, and horizontal margins).
   */
  function clampPopoverPosition({ left, top, popW, popH, viewW, viewH, margin, topSafe, bottomSafe }) {
    const m = margin ?? 12;
    const tSafe = topSafe ?? 54;
    const bSafe = bottomSafe ?? 48;
    const vw = Math.max(320, Number(viewW) || 1280);
    const vh = Math.max(240, Number(viewH) || 800);
    const w = Math.min(Math.max(160, Number(popW) || POPOVER_DEFAULT_WIDTH), Math.max(240, vw - m * 2));
    const h = Math.min(Math.max(120, Number(popH) || 380), Math.max(120, vh - tSafe - bSafe));
    const maxLeft = Math.max(m, vw - m - w);
    const maxTop = Math.max(tSafe, vh - bSafe - h);
    const rawLeft = Number.isFinite(Number(left)) ? Number(left) : m;
    const rawTop = Number.isFinite(Number(top)) ? Number(top) : tSafe;
    return {
      left: Math.round(Math.max(m, Math.min(maxLeft, rawLeft))),
      top: Math.round(Math.max(tSafe, Math.min(maxTop, rawTop))),
    };
  }

  /**
   * Compute clamped popover position during a pointer drag gesture.
   */
  function computePopoverDragPosition({ startLeft, startTop, deltaX, deltaY, popW, popH, viewW, viewH, margin, topSafe, bottomSafe }) {
    const sLeft = Number.isFinite(Number(startLeft)) ? Number(startLeft) : 12;
    const sTop = Number.isFinite(Number(startTop)) ? Number(startTop) : 54;
    const dx = Number.isFinite(Number(deltaX)) ? Number(deltaX) : 0;
    const dy = Number.isFinite(Number(deltaY)) ? Number(deltaY) : 0;
    return clampPopoverPosition({
      left: sLeft + dx,
      top: sTop + dy,
      popW,
      popH,
      viewW,
      viewH,
      margin,
      topSafe,
      bottomSafe,
    });
  }

  /**
   * Return true if a pointerdown target inside .popover-head belongs to an interactive control
   * (button, link, input, [data-no-drag], etc.) that should NOT initiate drawer dragging.
   */
  function isPopoverDragExcludedTarget(target, boundaryEl) {
    if (!target) return true;
    let cur = target;
    if (cur.nodeType === 3) cur = cur.parentElement || cur.parentNode;
    if (cur && typeof cur.closest === "function") {
      const hit = cur.closest(POPOVER_DRAG_EXCLUDE_SEL);
      if (hit) {
        if (!boundaryEl || typeof boundaryEl.contains !== "function") return true;
        if (boundaryEl.contains(hit) || hit === boundaryEl) return true;
      }
    }
    const EXCLUDE_TAGS = new Set(["BUTTON", "A", "INPUT", "SELECT", "TEXTAREA"]);
    while (cur) {
      const tag = String(cur.tagName || "").toUpperCase();
      if (EXCLUDE_TAGS.has(tag)) return true;
      if (typeof cur.getAttribute === "function") {
        if (cur.getAttribute("data-no-drag") !== null) return true;
        if (String(cur.getAttribute("role") || "").toLowerCase() === "button") return true;
        const ce = cur.getAttribute("contenteditable");
        if (ce !== null && ce !== "false") return true;
      }
      if (cur.dataset && Object.prototype.hasOwnProperty.call(cur.dataset, "noDrag")) return true;
      if (cur.isContentEditable) return true;
      if (cur === boundaryEl) break;
      cur = cur.parentElement || cur.parentNode;
    }
    return false;
  }

  /* Selection-quote reply constants & pure helpers (1:1 aligned with Collie native web & Go backend) */
  const SEL_QUOTE_MAX_RUNES = 300;
  const SEL_QUOTE_MIN_RUNES = 2;
  const SEL_EXCLUDE_SEL = [
    "input", "textarea", "select", "button", "[contenteditable]",
    ".sel-quote-pop", ".sel-quote-bar", ".re-draft",
    ".popover-head", ".popover-foot", ".popover-resize-handle",
    ".chat-msg-head", ".chat-msg-acts", ".chat-msg-re", ".src-badge",
    ".msg-workers", ".msg-suggest-row", ".msg-suggest", ".decision-receipt",
    ".chat-msg-pending-bar", ".chat-msg-decision-wrap", ".decision-picked-bar",
    ".pending-float-bar", ".topic-pending-wrap", ".exec-details",
    ".topic-agents-section", ".topic-agents-strip", ".topic-agent-panel",
    ".rename-bar", ".unread-divider",
    ".md-code-head", ".md-code-bar", ".md-code-lang", ".md-copy-btn", ".md-code-fold-btn",
    ".md-float-acts", ".md-table-acts",
    ".md-svg-bar", ".md-svg-acts", ".md-mermaid-bar", ".md-mermaid-acts", ".md-mermaid-error",
    ".md-gallery", ".md-thumb-btn", ".md-file-chips",
  ].join(", ");

  // Shared singleton coordinator for desktop #sel-quote-pop across primary + pinned drawer instances
  let sharedSelQuotePopOwner = null;
  let sharedSelQuotePopEl = null;
  let sharedSelQuotePopBtn = null;
  const sharedSelQuotePopOwners = new Map(); // ownerToken -> { lockPending, applyLocked }

  function ensureSharedSelQuotePopBound(popEl, btnEl) {
    if (!popEl || !btnEl || typeof btnEl.addEventListener !== "function") return;
    if (sharedSelQuotePopEl === popEl && sharedSelQuotePopBtn === btnEl) return;
    sharedSelQuotePopEl = popEl;
    sharedSelQuotePopBtn = btnEl;
    let lockedOwner = null;
    let lockedTarget = null;
    const capturePress = (ev) => {
      ev.preventDefault?.();
      ev.stopPropagation?.();
      const owner = sharedSelQuotePopOwner;
      const api = owner ? sharedSelQuotePopOwners.get(owner) : null;
      if (api) {
        lockedOwner = owner;
        lockedTarget = api.lockPending(800);
      }
    };
    btnEl.addEventListener("pointerdown", capturePress);
    btnEl.addEventListener("mousedown", capturePress);
    btnEl.addEventListener("click", (ev) => {
      ev.preventDefault?.();
      ev.stopPropagation?.();
      const owner = lockedOwner || sharedSelQuotePopOwner;
      const target = lockedTarget;
      lockedOwner = null;
      lockedTarget = null;
      const api = owner ? sharedSelQuotePopOwners.get(owner) : null;
      if (api) api.applyLocked(target, { dedupe: true });
    });
  }

  /**
   * Convert Markdown text to a single plain line for whole-message quote previews.
   * Mirrors Collie native web/js/20-input-menus-boot.js plainLine() 1:1.
   */
  function plainLine(t) {
    return String(t ?? "")
      .split("\n")
      .map((l) => l
        .replace(/^\s*(?:[-*+]|\d+\.|#+|>)\s+/, "")
        .replace(/^\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/i, "")
        .replace(/<\/?(?:details(?:\s+open(?:\s*=\s*(?:"(?:open)?"|'(?:open)?'|open))?)?|summary)>/gi, " ")
        .replace(/(?<!\\)<br[ \t]*(?:\/[ \t]*)?>/gi, " ")
        .replace(/^\[[ xX~*!]\]\s+/, "")
        .trim())
      .filter(Boolean)
      .join(" ")
      .replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, "$1")
      .replace(/<kbd>([^<\n]{1,64})<\/kbd>/gi, "$1")
      .replace(/==([^=\n]+)==/g, "$1")
      .replace(/\*\*|__|~~|`/g, "")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/[ \t]{2,}/g, " ")
      .trim();
  }

  /**
   * Identify whether a topic drawer entry is a quotable main Agent reply.
   * Mirrors Collie native web/js/14-files-lightbox.js msgActs() (.re-btn[data-re]):
   * rendered for persisted main Agent replies (role === "collie" with non-empty entry.id).
   */
  function canQuoteMessageEntry(entry) {
    return Boolean(entry && entry.role === "collie" && String(entry.id || "").trim());
  }

  /**
   * Format single-line preview text for whole-message quoting of a main Agent reply.
   * Mirrors Collie native setReply(e, { mode: "quote" }) + reLine(e.text) with attachment fallback.
   */
  function formatWholeReplyQuoteText(entry) {
    const plain = cleanSelectionQuoteText(plainLine(entry?.text || ""));
    if (plain) return plain;
    const files = Array.isArray(entry?.files) ? entry.files.filter(Boolean) : [];
    if (files.length > 0) {
      const allImg = files.every((f) => /\.(png|jpe?g|gif|webp|bmp|svg|avif)(?:[?#].*)?$/i.test(String(f || "")));
      if (allImg) return files.length > 1 ? `${files.length} 张图片` : "图片";
      return files.length > 1 ? `${files.length} 个附件` : "附件";
    }
    return "主 Agent 回复";
  }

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

  function formatExcerptQuotes(text) {
    const s = String(text || "").trim();
    return s ? `“${s}”` : "";
  }

  function nodeToElement(node) {
    if (!node) return null;
    return node.nodeType === 1 ? node : (node.parentElement || null);
  }

  function effectiveRangeBoundaryNode(range, isEnd) {
    if (!range) return null;
    const node = isEnd ? range.endContainer : range.startContainer;
    const offset = isEnd ? range.endOffset : range.startOffset;
    if (!node) return null;
    if (!isEnd) {
      if (node.nodeType === 1 && offset < (node.childNodes?.length || 0)) {
        return node.childNodes[offset];
      }
      return node;
    }
    if (offset === 0) {
      let cur = node;
      while (cur && cur !== range.commonAncestorContainer) {
        if (cur.previousSibling) {
          cur = cur.previousSibling;
          while (cur.lastChild) cur = cur.lastChild;
          return cur;
        }
        cur = cur.parentNode;
      }
      return node;
    }
    if (node.nodeType === 1 && offset > 0 && offset <= (node.childNodes?.length || 0)) {
      let cur = node.childNodes[offset - 1];
      while (cur && cur.lastChild) cur = cur.lastChild;
      return cur || node;
    }
    return node;
  }

  function getSelectionRangeRect(range) {
    if (!range) return null;
    const r = typeof range.getBoundingClientRect === "function" ? range.getBoundingClientRect() : null;
    if (r && (r.width > 0 || r.height > 0)) return r;
    const rects = typeof range.getClientRects === "function" ? range.getClientRects() : null;
    if (rects && rects.length) {
      for (let i = 0; i < rects.length; i++) {
        if (rects[i].width > 0 || rects[i].height > 0) return rects[i];
      }
    }
    return null;
  }

  /**
   * Resolve a browser Selection into a validated quote target inside Topic Popover.
   * Mirrors Collie native web/js/20-input-menus-boot.js resolveSelectionTarget() 1:1:
   * - Requires non-collapsed selection >= 2 Unicode runes after cleaning
   * - Rejects editable focus selections, excluded chrome/controls, and cross-message selections
   * - Requires both range boundaries inside the same .chat-msg[data-entry-id] .chat-msg-body
   * - Restricts to entries with role === "user" || role === "collie" (matching Hub sayQuoteLocked)
   */
  function resolveSelectionQuoteTarget({ selection, activeElement, feedEl, entries, petName, topicTitle, isOpen, isLightboxOpen, isModalOpen, isResizing }) {
    if (!isOpen || isLightboxOpen || isModalOpen || isResizing) return null;
    if (activeElement && (activeElement.tagName === "INPUT" || activeElement.tagName === "TEXTAREA")) {
      if (
        typeof activeElement.selectionStart === "number"
        && typeof activeElement.selectionEnd === "number"
        && activeElement.selectionStart !== activeElement.selectionEnd
      ) {
        return null;
      }
    } else if (activeElement && activeElement.isContentEditable) {
      if (selection && selection.anchorNode && typeof activeElement.contains === "function" && activeElement.contains(selection.anchorNode)) {
        return null;
      }
    }
    if (!selection || selection.isCollapsed || !selection.rangeCount) return null;
    const excerpt = cleanSelectionQuoteText(typeof selection.toString === "function" ? selection.toString() : "");
    if (Array.from(excerpt).length < SEL_QUOTE_MIN_RUNES) return null;
    let range = null;
    try { range = selection.getRangeAt(0); } catch (_) { return null; }
    if (!range) return null;

    const startEl = nodeToElement(effectiveRangeBoundaryNode(range, false));
    const endEl = nodeToElement(effectiveRangeBoundaryNode(range, true));
    if (!startEl || !endEl) return null;
    if (startEl.closest?.(SEL_EXCLUDE_SEL) || endEl.closest?.(SEL_EXCLUDE_SEL)) return null;
    if (range.startOffset > 0 && nodeToElement(range.startContainer)?.closest?.(SEL_EXCLUDE_SEL)) return null;
    if (range.endOffset > 0 && nodeToElement(range.endContainer)?.closest?.(SEL_EXCLUDE_SEL)) return null;

    const sBody = startEl.closest?.(".chat-msg[data-entry-id] .chat-msg-body");
    const eBody = endEl.closest?.(".chat-msg[data-entry-id] .chat-msg-body");
    if (!sBody || !eBody || sBody !== eBody) return null;
    const msgEl = sBody.closest?.(".chat-msg[data-entry-id]");
    if (!msgEl || msgEl.classList?.contains?.("is-media-only")) return null;
    if (feedEl && typeof feedEl.contains === "function" && !feedEl.contains(msgEl)) return null;

    const entryId = String(msgEl.dataset?.entryId || "").trim();
    if (!entryId) return null;
    const list = Array.isArray(entries) ? entries : [];
    let entry = null;
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i] && String(list[i].id || "").trim() === entryId) {
        entry = list[i];
        break;
      }
    }
    if (!entry || !entry.id || (entry.role !== "user" && entry.role !== "collie")) return null;
    let stableRange = range;
    try { if (typeof range.cloneRange === "function") stableRange = range.cloneRange(); } catch (_) {}
    const who = entry.role === "user" ? "你" : (petName || "Collie");
    const topic = String(entry.topic || topicTitle || "").trim();
    return {
      entryId: String(entry.id),
      entry,
      role: entry.role,
      who,
      excerpt,
      topic,
      range: stableRange,
      key: `${entry.id}|${excerpt}`,
    };
  }

  /**
   * Compute viewport-safe coordinates for the floating desktop selection quote capsule.
   * Mirrors Collie native web/js/20-input-menus-boot.js showForTarget() 1:1.
   */
  function computeSelectionPopPosition({ rect, scrollRect, popW, popH, viewW, viewH, pad, gap }) {
    if (!rect || (!rect.width && !rect.height)) return null;
    if (scrollRect && (rect.bottom < scrollRect.top + 2 || rect.top > scrollRect.bottom - 2)) {
      return null;
    }
    const p = pad ?? 12;
    const g = gap ?? 8;
    const w = popW || 104;
    const h = popH || 34;
    const vw = viewW || 1280;
    const vh = viewH || 800;
    const minTop = Math.max(p, scrollRect ? Math.round(scrollRect.top) + 6 : p);
    const maxTop = Math.max(p, vh - h - p);
    let top = rect.top - h - g;
    let placement = "top";
    if (top < minTop) {
      top = rect.bottom + g;
      placement = "bottom";
    }
    top = Math.max(p, Math.min(top, maxTop));
    let left = rect.left + rect.width / 2 - w / 2;
    left = Math.max(p, Math.min(left, vw - w - p));
    return {
      left: Math.round(left),
      top: Math.round(top),
      placement,
    };
  }

  function isWidenableViewType(type) {
    return type === "topic" || type === "pen" || type === "decision" || type === "agent" || type === "peer";
  }

  function getPopoverWidthBounds(viewW) {
    const vw = Math.max(320, Number(viewW) || 1280);
    const margin = 12;
    const hardMax = Math.max(240, Math.floor(vw - margin * 2));
    const defaultW = Math.min(POPOVER_DEFAULT_WIDTH, hardMax);
    const vwCap = Math.floor(vw * POPOVER_WIDE_VIEWPORT_RATIO);
    const wideW = Math.min(POPOVER_WIDE_TARGET, Math.max(defaultW, Math.min(hardMax, vwCap)));
    const minW = Math.min(POPOVER_MIN_WIDTH, defaultW);
    const maxW = Math.max(wideW, Math.min(POPOVER_MAX_WIDTH, vwCap, hardMax));
    return { minW, defaultW, wideW, maxW, hardMax, margin };
  }

  function normalizePopoverWidthPref(raw) {
    if (!raw || typeof raw !== "object") {
      return { mode: "default", customWidth: null };
    }
    const mode = raw.mode === "wide" || raw.mode === "custom" ? raw.mode : "default";
    const num = Number(raw.customWidth);
    const customWidth = Number.isFinite(num) && num > 0 ? Math.round(num) : null;
    if (mode === "custom" && !customWidth) {
      return { mode: "default", customWidth: null };
    }
    return { mode, customWidth: mode === "custom" ? customWidth : null };
  }

  function loadPopoverWidthPref(storage) {
    const st = storage !== undefined ? storage : (typeof global.localStorage !== "undefined" ? global.localStorage : null);
    if (!st || typeof st.getItem !== "function") return { mode: "default", customWidth: null };
    try {
      const raw = st.getItem(POPOVER_WIDTH_STORAGE_KEY);
      if (!raw) return { mode: "default", customWidth: null };
      if (raw === "wide") return { mode: "wide", customWidth: null };
      if (raw === "default") return { mode: "default", customWidth: null };
      const parsed = JSON.parse(raw);
      if (typeof parsed === "number" && Number.isFinite(parsed) && parsed > 0) {
        return { mode: "custom", customWidth: Math.round(parsed) };
      }
      return normalizePopoverWidthPref(parsed);
    } catch (_) {
      return { mode: "default", customWidth: null };
    }
  }

  function savePopoverWidthPref(pref, storage) {
    const norm = normalizePopoverWidthPref(pref);
    const st = storage !== undefined ? storage : (typeof global.localStorage !== "undefined" ? global.localStorage : null);
    if (!st || typeof st.setItem !== "function") return norm;
    try {
      st.setItem(POPOVER_WIDTH_STORAGE_KEY, JSON.stringify(norm));
    } catch (_) {
      // Ignore storage quota/privacy mode failures
    }
    return norm;
  }

  function resolvePopoverWidth(pref, viewW) {
    const bounds = getPopoverWidthBounds(viewW);
    const norm = normalizePopoverWidthPref(pref);
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    let width = bounds.defaultW;
    if (norm.mode === "wide") {
      width = bounds.wideW;
    } else if (norm.mode === "custom" && norm.customWidth !== null) {
      width = Math.round(clamp(norm.customWidth, bounds.minW, bounds.maxW));
    }
    const isExpanded = (width > bounds.defaultW + POPOVER_EXPANDED_THRESHOLD)
      || (norm.mode === "wide" && bounds.wideW > bounds.defaultW);
    return { width, isExpanded, bounds, pref: norm };
  }

  function togglePopoverWidthPref(pref, viewW) {
    const cur = resolvePopoverWidth(pref, viewW);
    if (cur.isExpanded) {
      return { mode: "default", customWidth: null };
    }
    return { mode: "wide", customWidth: null };
  }

  function computeDragResizeGeometry({ edge, startLeft, startWidth, deltaX, viewW, margin }) {
    const bounds = getPopoverWidthBounds(viewW);
    const m = margin ?? bounds.margin;
    const vw = Math.max(320, Number(viewW) || 1280);
    const sLeft = Number.isFinite(startLeft) ? startLeft : m;
    const sWidth = Number.isFinite(startWidth) ? startWidth : bounds.defaultW;
    const dx = Number.isFinite(deltaX) ? deltaX : 0;
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

    const rawW = edge === "left" ? (sWidth - dx) : (sWidth + dx);
    const width = Math.round(clamp(rawW, bounds.minW, bounds.maxW));
    const maxLeft = Math.max(m, vw - m - width);
    let left;
    if (edge === "left") {
      const startRight = sLeft + sWidth;
      left = Math.round(clamp(startRight - width, m, maxLeft));
    } else {
      left = Math.round(clamp(sLeft, m, maxLeft));
    }
    return {
      width,
      left,
      right: left + width,
      isExpanded: width > bounds.defaultW + POPOVER_EXPANDED_THRESHOLD,
      bounds,
    };
  }

  /**
   * Build a virtual topic pen object for a historical cold topic found via /api/super/search
   * that is outside the recent 21-topic /api/super snapshot.
   * Never mutates model.meadowTopics / model.barnTopics (zero meadow sheep pollution).
   */
  function buildArchiveTopicPen(penKey, archiveTopic, store) {
    const key = String(penKey || archiveTopic?.key || archiveTopic?.title || "").trim();
    if (!key) return null;
    const hydratedEntries = (store && typeof store.getHydratedTopicEntries === "function")
      ? store.getHydratedTopicEntries(key)
      : [];
    const hydratedMeta = (store && typeof store.getHydratedTopicMeta === "function")
      ? store.getHydratedTopicMeta(key)
      : null;
    const topicMeta = hydratedMeta && hydratedMeta.topicMeta && typeof hydratedMeta.topicMeta === "object"
      ? hydratedMeta.topicMeta
      : null;
    const hits = Array.isArray(archiveTopic?.hits) ? archiveTopic.hits : [];
    const entries = hydratedEntries.length > 0
      ? hydratedEntries.slice(-24)
      : (archiveTopic && archiveTopic.hydrationFailed && hits.length > 0 ? hits.slice(-24) : []);
    const title = String(topicMeta?.title || topicMeta?.topic || archiveTopic?.title || key).trim() || key;
    const latestAt = String(
      (entries.length && entries[entries.length - 1]?.at)
      || topicMeta?.latest_at
      || archiveTopic?.latestAt
      || ""
    );
    const latestSummary = String(
      (entries.length && entries[entries.length - 1]?.text)
      || topicMeta?.preview
      || archiveTopic?.latestSummary
      || archiveTopic?.preview
      || ""
    ).trim();
    const modelNow = (store && typeof store.getModel === "function") ? store.getModel() : null;
    const liveByName = new Map((Array.isArray(modelNow?.liveAgents) ? modelNow.liveAgents : []).map((a) => [a.name, a]));
    const barnByName = new Map((Array.isArray(modelNow?.barnAgents) ? modelNow.barnAgents : []).map((a) => [a.name, a]));
    const archiveLiveAgents = [];
    const archiveBarnAgents = [];
    const seenArchAg = new Set();
    const rawWorkerLinks = (topicMeta && topicMeta.worker_links && typeof topicMeta.worker_links === "object")
      ? topicMeta.worker_links
      : {};
    const linkedWorkerNames = [];
    for (const [wName, link] of Object.entries(rawWorkerLinks)) {
      if (wName && link && link.owns) linkedWorkerNames.push(wName);
    }
    for (const wName of (Array.isArray(topicMeta?.workers) ? topicMeta.workers : [])) {
      const clean = String(wName || "").trim();
      if (clean && !linkedWorkerNames.includes(clean)) linkedWorkerNames.push(clean);
    }
    const missingArchWorkers = [];
    for (const wName of linkedWorkerNames) {
      if (seenArchAg.has(wName)) continue;
      const liveHit = liveByName.get(wName);
      if (liveHit) {
        seenArchAg.add(wName);
        archiveLiveAgents.push(liveHit);
        continue;
      }
      const barnHit = barnByName.get(wName);
      if (barnHit) {
        seenArchAg.add(wName);
        archiveBarnAgents.push(barnHit);
        continue;
      }
      missingArchWorkers.push(wName);
    }
    if (missingArchWorkers.length && archiveBarnAgents.length < 12) {
      missingArchWorkers.sort((a, b) => {
        const ta = Date.parse(rawWorkerLinks[a]?.mention_at || 0) || 0;
        const tb = Date.parse(rawWorkerLinks[b]?.mention_at || 0) || 0;
        if (tb !== ta) return tb - ta;
        return String(b).localeCompare(String(a));
      });
      const maxArchStubs = Math.min(6, Math.max(0, 12 - archiveBarnAgents.length));
      for (const wName of missingArchWorkers.slice(0, maxArchStubs)) {
        if (seenArchAg.has(wName)) continue;
        seenArchAg.add(wName);
        const mentionAt = String(rawWorkerLinks[wName]?.mention_at || "").trim();
        archiveBarnAgents.push({
          name: wName,
          label: wName,
          kind: "other",
          engineKey: "other",
          engine: { label: "其他" },
          status: "done",
          state: "barn",
          ended: true,
          createdAt: mentionAt,
          reportAt: mentionAt,
          endedAt: mentionAt,
          stub: true,
        });
      }
    }
    return {
      key,
      title,
      rootId: String(topicMeta?.root_id || ""),
      preview: String(topicMeta?.preview || archiveTopic?.preview || latestSummary),
      latestAt,
      latestMsgMs: Date.parse(latestAt || 0) || Number(archiveTopic?.latestMsgMs || 0),
      latestSummary,
      pinned: Boolean(topicMeta?.pinned),
      routerBusy: false,
      hasWaitingTimer: false,
      waitingTimerNextRun: null,
      timerCount: 0,
      isTimerOnly: false,
      isFreePasture: false,
      isArchive: true,
      state: "archive",
      stateLabel: "历史归档",
      workingCount: archiveLiveAgents.filter((a) => a.state === "working").length,
      attentionAgentCount: archiveLiveAgents.filter((a) => a.state === "attention").length,
      scheduledAgentCount: archiveLiveAgents.filter((a) => a.state === "scheduled").length,
      activeAgentCount: archiveLiveAgents.length,
      attentionTotal: 0,
      agents: archiveLiveAgents,
      barnAgents: archiveBarnAgents,
      attentionCards: [],
      reviewCards: [],
      entries,
      usage: null,
      hitCount: Number(archiveTopic?.hitCount || 0),
      hits,
      hydrationFailed: Boolean(archiveTopic?.hydrationFailed),
      timerCountdown: "",
    };
  }

  /**
   * Resolve which pet switcher UI (if any) the Whistle hub card should show for a skin:
   * - "variants": skin explicitly declares pet.variants (e.g. multi-hero external skin)
   * - "coat": built-in native dog skins (pasture / shanshui) or external skins without custom pet sprites
   * - "hidden": external skins using custom pet sprite(s) without pet.variants (hides coat row, keeps token count)
   */
  function resolveWhistlePetControlMode(skinCfg) {
    if (!skinCfg || typeof skinCfg !== "object") {
      return { mode: "coat", variants: [] };
    }
    const variants = (skinCfg.pet && Array.isArray(skinCfg.pet.variants))
      ? skinCfg.pet.variants.filter((v) => v && typeof v.id === "string" && v.id.trim())
      : [];
    if (variants.length > 0) {
      return { mode: "variants", variants };
    }
    const skinId = typeof skinCfg.id === "string" ? skinCfg.id.trim().toLowerCase() : "";
    const isBuiltin = skinCfg.source === "builtin" || skinId === "pasture" || skinId === "shanshui";
    if (isBuiltin) {
      return { mode: "coat", variants: [] };
    }
    const sprites = (skinCfg.sprites && typeof skinCfg.sprites === "object") ? skinCfg.sprites : null;
    const hasCustomPetSprite = Boolean(
      (skinCfg.pet && typeof skinCfg.pet.sprite === "string" && skinCfg.pet.sprite.trim())
      || (sprites && (sprites["pet-single"] || sprites["collie-sheet"] || sprites["husky-sheet"] || sprites["collie-sleep"]))
    );
    if (hasCustomPetSprite) {
      return { mode: "hidden", variants: [] };
    }
    return { mode: "coat", variants: [] };
  }

  /**
   * Resolve topic-unit display noun & counter word from skin copy (defaults to 话题羊 / 只).
   */
  function resolveSkinTopicUnitLabel(skinCfg) {
    const labels = (skinCfg && skinCfg.scene && skinCfg.scene.labels && typeof skinCfg.scene.labels === "object")
      ? skinCfg.scene.labels
      : {};
    const sheep = (skinCfg && skinCfg.sheep && typeof skinCfg.sheep === "object") ? skinCfg.sheep : {};
    const candidates = [
      labels.topicUnit,
      labels.sheepUnit,
      labels.sheepLabel,
      sheep.unitLabel,
      sheep.label,
    ];
    let unit = "";
    for (const raw of candidates) {
      if (typeof raw === "string" && raw.trim()) {
        unit = raw.trim();
        break;
      }
    }
    const spritesMod = global.ColliePastureSprites;
    if (!unit && skinCfg && skinCfg.id && spritesMod && typeof spritesMod.getSkinCopy === "function") {
      const sc = spritesMod.getSkinCopy(skinCfg.id);
      if (sc && sc.unit) {
        return { unit: sc.unit, counter: sc.counter || (sc.unit.endsWith("羊") ? "只" : "个") };
      }
    }
    if (!unit) unit = "话题羊";
    const rawCounter = (typeof labels.topicCounter === "string" && labels.topicCounter.trim())
      ? labels.topicCounter.trim()
      : ((typeof labels.sheepCounter === "string" && labels.sheepCounter.trim())
        ? labels.sheepCounter.trim()
        : "");
    const counter = rawCounter || (unit.endsWith("羊") ? "只" : "个");
    return { unit, counter };
  }

  /**
   * Resolve max concurrently pinned topic drawers based on viewport width
   * (desktop >= 1280px: 3 pinned + 1 floating; medium >= 900px: 2; narrow: 1).
   */
  function resolveMaxPinnedDrawers(viewW) {
    const w = Math.max(320, Number(viewW) || 1280);
    if (w >= 1280) return 3;
    if (w >= 900) return 2;
    return 1;
  }

  /**
   * Compute a non-overlapping right-to-left tiled (or neatly staggered on narrower viewports)
   * position for a pinned topic drawer slot, clamped cleanly inside safe HUD/footer margins.
   */
  function computePinnedDrawerPosition({ slotIdx, totalPinned, popW, popH, viewW, viewH }) {
    const vw = Math.max(320, Number(viewW) || 1280);
    const vh = Math.max(240, Number(viewH) || 800);
    const w = Math.max(280, Math.min(Number(popW) || POPOVER_DEFAULT_WIDTH, vw - 24));
    const h = Math.max(220, Math.min(Number(popH) || 460, vh - 116));
    const idx = Math.max(0, Math.floor(Number(slotIdx) || 0));
    const count = Math.max(idx + 1, Math.floor(Number(totalPinned) || 1));
    const marginX = 12;
    const topSafe = 58;
    const bottomSafe = 54;
    const gap = 12;
    const availW = Math.max(w, vw - marginX * 2);

    let left;
    let top = topSafe;
    if (count * w + (count - 1) * gap <= availW) {
      // Tile neatly from right edge to left with zero overlap
      left = vw - marginX - (idx + 1) * w - idx * gap;
    } else {
      // Staggered cascade from right-top toward left-down, keeping titles & close buttons accessible
      const stepX = Math.max(28, Math.min(48, Math.floor((availW - w) / Math.max(1, count - 1))));
      left = vw - marginX - w - idx * stepX;
      top = topSafe + idx * 28;
    }

    const clamped = clampPopoverPosition({
      left,
      top,
      popW: w,
      popH: h,
      viewW: vw,
      viewH: vh,
      margin: marginX,
      topMargin: topSafe,
      bottomMargin: bottomSafe,
    });
    return { left: clamped.left, top: clamped.top };
  }

  const FILE_PREVIEW_LANG_LABELS = Object.freeze({
    md: "Markdown", markdown: "Markdown", mdx: "Markdown",
    txt: "文本", log: "Log",
    json: "JSON", jsonl: "JSON", jsonc: "JSON",
    yaml: "YAML", yml: "YAML", toml: "TOML", ini: "INI", conf: "Config", cfg: "Config",
    py: "Python", pyi: "Python",
    js: "JavaScript", mjs: "JavaScript", cjs: "JavaScript", jsx: "JSX",
    ts: "TypeScript", mts: "TypeScript", cts: "TypeScript", tsx: "TSX",
    go: "Go", rs: "Rust", java: "Java", kt: "Kotlin", c: "C", h: "C", cpp: "C++", hpp: "C++",
    sh: "Shell", bash: "Shell", zsh: "Shell",
    sql: "SQL", html: "HTML", htm: "HTML", css: "CSS", scss: "CSS", less: "CSS", xml: "XML",
    csv: "CSV", tsv: "TSV", diff: "Diff", patch: "Diff",
    pdf: "PDF", zip: "ZIP", gz: "Archive", tar: "Archive", tgz: "Archive",
    png: "图片", jpg: "图片", jpeg: "图片", gif: "图片", webp: "图片", svg: "图片", bmp: "图片", avif: "图片",
  });

  function detectFilePreviewMeta(filePath) {
    const clean = String(filePath || "").split(/[?#]/)[0].trim();
    const name = clean.split("/").pop() || clean || "文档预览";
    const low = name.toLowerCase();
    const dotIdx = low.lastIndexOf(".");
    const ext = dotIdx > 0 && dotIdx < low.length - 1 ? low.slice(dotIdx + 1) : "";
    const isMarkdown = ext === "md" || ext === "markdown" || ext === "mdx";
    const isHtml = ext === "html" || ext === "htm";
    const isImage = /^(?:png|jpe?g|gif|webp|svg|bmp|avif)$/.test(ext);
    const label = FILE_PREVIEW_LANG_LABELS[ext] || (ext ? ext.toUpperCase() : "文件");
    return { name, ext, label, isMarkdown, isHtml, isImage };
  }

  function formatFileBytes(rawBytes) {
    const n = Number(rawBytes);
    if (!Number.isFinite(n) || n < 0) return "";
    if (n < 1024) return `${Math.round(n)} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(n >= 100 * 1024 ? 0 : 1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function createDrawer({ root, headEl, arrowEl, titleEl, subEl, extraEl, agentsEl, bodyEl, footEl, pinBtn, widenBtn, closeBtn, storage, store, actions, settings, toast, onWhistleEffect, onFlyToTopic, onFocusTopic, onSendToPen, onReleaseToMeadow, onToggleZenTopic, onTogglePinCharacter, onSetTopicZone, onSelectPetVariant, onResortByActivity, onClose, onDrawerStateChange, _isPinnedInstance, _onRequestUnpin, _onRequestClose, _onFocus, _onTopicRenamed, _onOpenLightbox, _onOpenSvgLightbox, _onOpenFilePreview }) {
    const isPinnedInstance = Boolean(_isPinnedInstance);
    const primaryDrawerOpts = { storage, store, actions, settings, toast, onWhistleEffect, onFlyToTopic, onFocusTopic, onSendToPen, onReleaseToMeadow, onToggleZenTopic, onTogglePinCharacter, onSetTopicZone, onSelectPetVariant, onResortByActivity };
    function notifyDrawerStateChange() {
      if (!isPinnedInstance && typeof onDrawerStateChange === "function") {
        try { onDrawerStateChange(); } catch (_) {}
      }
    }
    function readDrawerSetting(key, fallback) {
      if (!settings) return fallback;
      if (typeof settings.get === "function") {
        const val = settings.get(key);
        return val === undefined ? fallback : val;
      }
      if (typeof settings === "object" && Object.prototype.hasOwnProperty.call(settings, key)) {
        return settings[key];
      }
      return fallback;
    }
    const isHideDrawerActivityEnabled = () => Boolean(readDrawerSetting("hideDrawerActivity", false));
    const isAutoCloseDrawerAfterActionEnabled = () => Boolean(readDrawerSetting("autoCloseDrawerAfterAction", false));
    const isAutoMarkReadEnabled = () => readDrawerSetting("autoMarkRead", true) !== false;
    let resolvedAgentsSlot = agentsEl || null;
    if (!resolvedAgentsSlot && bodyEl && bodyEl.parentNode && typeof bodyEl.parentNode.insertBefore === "function") {
      const slot = el("div", "popover-agents hidden");
      slot.hidden = true;
      slot.setAttribute("aria-label", "话题关联 Agent");
      bodyEl.parentNode.insertBefore(slot, bodyEl);
      resolvedAgentsSlot = slot;
    }

    function clearAgentsSlot() {
      if (!resolvedAgentsSlot) return;
      resolvedAgentsSlot.hidden = true;
      resolvedAgentsSlot.classList.add("hidden");
      resolvedAgentsSlot.replaceChildren();
    }
    function getSkinCopy() {
      const appearance = global.ColliePastureAppearance;
      const spritesMod = global.ColliePastureSprites;
      const activeSkinId = (appearance && typeof appearance.getSkin === "function")
        ? appearance.getSkin()
        : (appearance && typeof appearance.getState === "function" ? appearance.getState().skin : "pasture");
      if (spritesMod && typeof spritesMod.getSkinCopy === "function") {
        return spritesMod.getSkinCopy(activeSkinId);
      }
      return {
        skinId: "pasture",
        isDefaultPasture: true,
        scene: "草原",
        barn: "羊圈",
        unit: "话题羊",
        counter: "只",
        hero: "边牧",
        silo: "粮仓",
        siloTooltip: "木谷仓 · 今日牧场收成",
        trough: "狗粮",
        troughTooltip: "狗粮储备 · 额度监测",
        troughDesc: "狗粮盆 = 5h 短期额度 · 麻布大粮袋 = 7d 长期额度",
        mailbox: "路边信箱",
        pending: "待我拍板",
        releaseVerb: "放回草原",
        releaseTooltip: (title) => `将「${title}」放回草原吃草`,
        sendToBarnVerb: "收进羊圈",
      };
    }
    let currentView = null; // { type, id, opts }
    let currentAnchor = null; // { x, y } relative to stage-wrap / viewport
    let currentAnchorBox = null; // { left, top, right, bottom } entity bounding box to clear
    let currentClearance = 16;
    let paneEs = null;
    let barnHistorySearch = null;
    let lastRenderedViewSig = "";
    let penDomState = null; // incremental update refs for open topic/pen popover
    const suppressedSuggestIds = new Set(); // entryIds dismissed via Escape in this session (aligns with Collie sg.sup)
    let whistleDomState = null; // active whistle composer refs for auto-jump guardrails
    let topicHydrateSeq = 0; // monotonic sequence guard to prevent cross-topic race when switching sheep quickly
    let topicHydrateInFlightKey = ""; // avoid firing duplicate fetchEntryById while fetchTopicView is in flight for same topic
    let locateEntrySeq = 0; // monotonic sequence guard for Cmd+K reply jump-and-locate
    const entryHydrateInFlight = new Set(); // entryIds currently being fetched on-demand via fetchEntryById
    const entryHydrateMissAt = new Map();   // entryId -> timestamp of last miss (30s negative cache)
    const ENTRY_HYDRATE_MISS_TTL_MS = 30_000;
    let widthPref = loadPopoverWidthPref(storage);
    let appliedWidthPx = POPOVER_DEFAULT_WIDTH;
    let widthAnimTimer = 0;
    let activeResize = null;
    let customPosition = null; // { left, top } once user drags the popover header
    let activeDrag = null;
    let programmaticScrollGuard = 0;
    let peerDmState = null; // active 1-on-1 peer DM popover state

    // Reply quote state (1:1 aligned with Collie native web: whole-message quote & selection-excerpt quote)
    let activeReplyQuote = null; // { entry, role, who, text, excerpt: boolean, topic, mode: "quote" } | null
    let selQuoteActiveTarget = null;
    let selQuotePendingTarget = null;
    let selQuotePendingUntil = 0;
    let selQuoteLastOutsidePressAt = 0;
    let selQuoteLastAppliedAt = 0;
    let selQuoteLastAppliedKey = "";
    let selQuoteDismissedKey = "";
    let selQuotePointerDown = false;
    const selQuoteOwnerToken = {};

    // Inline 「补充一句」 decision note state (1:1 aligned with Collie native web/js/06-collie-asks-compose.js)
    const inlineDecisionDrafts = new Map(); // entryId -> draft string
    let openInlineDecisionId = null;
    let selQuoteTouchTimer = 0;
    let selQuoteTouchCollapseTimer = 0;
    let selQuoteEvalRAF = 0;

    const selQuoteNowTs = () => (
      typeof performance !== "undefined" && typeof performance.now === "function"
        ? performance.now()
        : Date.now()
    );
    const clearSelQuoteTouchCollapseTimer = () => {
      if (selQuoteTouchCollapseTimer) {
        clearTimeout(selQuoteTouchCollapseTimer);
        selQuoteTouchCollapseTimer = 0;
      }
    };
    const clearSelQuotePendingTarget = () => {
      selQuotePendingTarget = null;
      selQuotePendingUntil = 0;
    };
    const getSelQuoteLockedTarget = () => (
      selQuoteActiveTarget
      || (selQuotePendingTarget && selQuoteNowTs() <= selQuotePendingUntil ? selQuotePendingTarget : resolveCurrentSelectionTarget())
    );
    const lockSelQuotePendingTarget = (ttlMs = 800) => {
      const t = getSelQuoteLockedTarget();
      if (t) {
        selQuotePendingTarget = t;
        selQuotePendingUntil = selQuoteNowTs() + ttlMs;
      }
      return t;
    };

    const selQuotePop = typeof document !== "undefined" ? document.getElementById("sel-quote-pop") : null;
    const selQuotePopBtn = typeof document !== "undefined" ? document.getElementById("sel-quote-btn") : null;

    function isTouchQuoteMode() {
      if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
      if (window.matchMedia("(pointer: coarse)").matches) return true;
      if (window.matchMedia("(hover: none)").matches) {
        if (!window.matchMedia("(pointer: none)").matches) return true;
        if (typeof navigator !== "undefined" && (navigator.maxTouchPoints || 0) > 0) return true;
      }
      return false;
    }

    function setSelOpenState(container, btn, open) {
      if (!container) return;
      const want = Boolean(open);
      const wantAria = want ? "false" : "true";
      const wantTab = want ? "0" : "-1";
      const curOpen = Boolean(container.classList?.contains?.("is-open"));
      const curAria = container.getAttribute?.("aria-hidden");
      const hasInert = "inert" in container;
      const inertMatch = !hasInert || Boolean(container.inert) === !want;
      const btnMatch = !btn || btn.getAttribute?.("tabindex") === wantTab;
      if (curOpen === want && curAria === wantAria && inertMatch && btnMatch) return;
      if (curOpen !== want) container.classList?.toggle?.("is-open", want);
      if (curAria !== wantAria) container.setAttribute?.("aria-hidden", wantAria);
      if (hasInert && Boolean(container.inert) !== !want) container.inert = !want;
      if (btn && btn.getAttribute?.("tabindex") !== wantTab) btn.setAttribute?.("tabindex", wantTab);
    }

    function isSelectionQuoteOpen() {
      const touchBar = penDomState && penDomState.selQuoteBar;
      const popOwnedAndOpen = Boolean(
        selQuotePop?.classList?.contains("is-open")
        && (!sharedSelQuotePopOwner || sharedSelQuotePopOwner === selQuoteOwnerToken)
      );
      return Boolean(popOwnedAndOpen || touchBar?.classList?.contains("is-open"));
    }

    function hideSelectionQuotePop(force) {
      if (!force && sharedSelQuotePopOwner && sharedSelQuotePopOwner !== selQuoteOwnerToken) return;
      if (sharedSelQuotePopOwner === selQuoteOwnerToken) sharedSelQuotePopOwner = null;
      setSelOpenState(selQuotePop, selQuotePopBtn, false);
    }

    function hideSelectionQuoteTouchBar() {
      const touchBar = penDomState && penDomState.selQuoteBar;
      const touchBtn = penDomState && penDomState.selQuoteBarBtn;
      setSelOpenState(touchBar, touchBtn, false);
    }

    function hideSelectionQuoteAll(opts) {
      clearSelQuoteTouchCollapseTimer();
      selQuoteActiveTarget = null;
      hideSelectionQuotePop(Boolean(opts && opts.forcePop));
      hideSelectionQuoteTouchBar();
    }

    function dismissSelectionQuote() {
      if (!isSelectionQuoteOpen()) return false;
      selQuoteDismissedKey = selQuoteActiveTarget?.key || selQuotePendingTarget?.key || "";
      clearSelQuotePendingTarget();
      hideSelectionQuoteAll({ forcePop: true });
      return true;
    }

    function syncQuotedMsgHighlight() {
      const feedEl = penDomState && penDomState.feed;
      if (!feedEl || typeof feedEl.querySelectorAll !== "function") return;
      const quotedId = activeReplyQuote && activeReplyQuote.entry ? String(activeReplyQuote.entry) : "";
      for (const node of feedEl.querySelectorAll(".chat-msg[data-entry-id]")) {
        const isTarget = Boolean(quotedId && node.dataset && node.dataset.entryId === quotedId);
        node.classList?.toggle?.("is-quoting", isTarget);
        const reBtn = typeof node.querySelector === "function" ? node.querySelector(".re-btn[data-re]") : null;
        if (reBtn) {
          reBtn.classList?.toggle?.("is-active", isTarget);
          reBtn.setAttribute?.("aria-pressed", isTarget ? "true" : "false");
        }
      }
    }

    function syncReplyQuoteDraftUI() {
      syncQuotedMsgHighlight();
      if (!penDomState || !penDomState.reDraftEl) return;
      const box = penDomState.reDraftEl;
      const whoEl = penDomState.reDraftWhoEl;
      const topicEl = penDomState.reDraftTopicEl;
      const textEl = penDomState.reDraftTextEl;
      if (!activeReplyQuote) {
        box.hidden = true;
        box.classList?.remove?.("is-excerpt");
        if (whoEl) whoEl.textContent = "";
        if (topicEl) {
          topicEl.textContent = "";
          topicEl.hidden = true;
        }
        if (textEl) {
          textEl.textContent = "";
          textEl.title = "";
        }
        return;
      }
      box.hidden = false;
      box.classList?.toggle?.("is-excerpt", Boolean(activeReplyQuote.excerpt));
      if (whoEl) whoEl.textContent = activeReplyQuote.who || "";
      if (topicEl) {
        const qTopic = String(activeReplyQuote.topic || "").trim();
        const curPenTitle = String(penDomState.penTitle || "").trim();
        const showTopicChip = Boolean(qTopic && (penDomState.isFreePasture || (curPenTitle && qTopic !== curPenTitle)));
        topicEl.textContent = showTopicChip ? qTopic : "";
        topicEl.hidden = !showTopicChip;
      }
      if (textEl) {
        const display = activeReplyQuote.excerpt
          ? formatExcerptQuotes(activeReplyQuote.text)
          : String(activeReplyQuote.text || "");
        textEl.textContent = display;
        textEl.title = String(activeReplyQuote.text || "");
      }
    }

    function clearReplyQuote(opts) {
      const had = Boolean(activeReplyQuote);
      activeReplyQuote = null;
      syncReplyQuoteDraftUI();
      if (penDomState && typeof penDomState.syncTopicSuggestUI === "function") {
        penDomState.syncTopicSuggestUI();
      }
      if (had && (!opts || opts.reposition !== false) && currentView) {
        requestAnimationFrame(() => reposition({ skipWidthSync: true }));
      }
    }

    function setReplyQuote(target, opts) {
      const cfg = opts || {};
      if (!target || !target.entryId) {
        clearReplyQuote(cfg);
        return null;
      }
      const isExcerpt = target.excerpt === true
        || (typeof target.excerpt === "string" && target.excerpt.trim().length > 0);
      let quotePreviewText = "";
      if (isExcerpt) {
        const rawExcerpt = typeof target.excerpt === "string"
          ? target.excerpt
          : (typeof target.text === "string" ? target.text : "");
        quotePreviewText = cleanSelectionQuoteText(rawExcerpt);
        if (!quotePreviewText) {
          clearReplyQuote(cfg);
          return null;
        }
      } else {
        quotePreviewText = formatWholeReplyQuoteText(target.entry || { text: target.text, files: target.files });
      }
      const model = store && typeof store.getModel === "function" ? store.getModel() : null;
      const petName = getPetName(model);
      const role = String(target.role || target.entry?.role || "");
      const who = target.who || (role === "user" ? "你" : petName);
      activeReplyQuote = {
        entry: String(target.entryId),
        role,
        who,
        text: quotePreviewText,
        excerpt: isExcerpt,
        topic: String(target.topic || target.entry?.topic || "").trim(),
        mode: "quote",
      };
      syncReplyQuoteDraftUI();
      if (penDomState && typeof penDomState.syncTopicSuggestUI === "function") {
        penDomState.syncTopicSuggestUI();
      }
      if (currentView && typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => reposition({ skipWidthSync: true }));
      }
      if (cfg.focus !== false && penDomState && penDomState.replyInput && typeof penDomState.replyInput.focus === "function") {
        try { penDomState.replyInput.focus({ preventScroll: true }); } catch (_) { penDomState.replyInput.focus(); }
      }
      return { ...activeReplyQuote };
    }

    function isAnyBlockingModalOpen() {
      if (typeof document === "undefined") return false;
      const searchModal = typeof document.getElementById === "function" ? document.getElementById("search-modal") : null;
      if (searchModal && !searchModal.classList?.contains?.("hidden")) return true;
      const settingsModal = typeof document.getElementById === "function" ? document.getElementById("settings-modal") : null;
      if (settingsModal && !settingsModal.classList?.contains?.("hidden")) return true;
      if (typeof document.querySelector === "function" && document.querySelector("dialog[open]")) return true;
      return false;
    }

    function resolveCurrentSelectionTarget() {
      if (typeof window === "undefined" || typeof window.getSelection !== "function") return null;
      const isTopicOpen = Boolean(
        currentView
        && (currentView.type === "topic" || currentView.type === "pen")
        && penDomState
        && root?.classList?.contains("open")
      );
      if (!isTopicOpen) return null;
      const model = store && typeof store.getModel === "function" ? store.getModel() : null;
      const pen = resolvePenForView(model, currentView.id, currentView.opts);
      const entries = Array.isArray(pen?.entries) ? pen.entries : [];
      return resolveSelectionQuoteTarget({
        selection: window.getSelection(),
        activeElement: typeof document !== "undefined" ? document.activeElement : null,
        feedEl: penDomState.feed,
        entries,
        petName: getPetName(model),
        topicTitle: pen && !pen.isFreePasture ? pen.title : "",
        isOpen: isTopicOpen,
        isLightboxOpen: Boolean(lightboxEl && lightboxEl.classList.contains("open")),
        isModalOpen: isAnyBlockingModalOpen(),
        isResizing: Boolean(activeResize),
      });
    }

    function showSelectionQuoteForTarget(target) {
      if (!target) {
        hideSelectionQuoteAll();
        return;
      }
      if (selQuoteDismissedKey && selQuoteDismissedKey === target.key) {
        hideSelectionQuoteAll();
        return;
      }
      clearSelQuoteTouchCollapseTimer();
      clearSelQuotePendingTarget();
      selQuoteLastOutsidePressAt = 0;
      selQuoteLastAppliedAt = 0;
      selQuoteLastAppliedKey = "";
      selQuoteActiveTarget = target;
      if (isTouchQuoteMode()) {
        hideSelectionQuotePop();
        const touchBar = penDomState && penDomState.selQuoteBar;
        const touchText = penDomState && penDomState.selQuoteBarText;
        const touchBtn = penDomState && penDomState.selQuoteBarBtn;
        if (touchBar) {
          if (touchText) touchText.textContent = formatExcerptQuotes(target.excerpt);
          setSelOpenState(touchBar, touchBtn, true);
        }
        return;
      }
      hideSelectionQuoteTouchBar();
      if (!selQuotePop) return;
      const rect = getSelectionRangeRect(target.range);
      if (!rect) {
        hideSelectionQuoteAll();
        return;
      }
      const scrollRect = bodyEl && typeof bodyEl.getBoundingClientRect === "function"
        ? bodyEl.getBoundingClientRect()
        : null;
      const viewW = (typeof window !== "undefined" && window.innerWidth) || (typeof document !== "undefined" && document.documentElement?.clientWidth) || 1280;
      const viewH = (typeof window !== "undefined" && window.innerHeight) || (typeof document !== "undefined" && document.documentElement?.clientHeight) || 800;
      const pos = computeSelectionPopPosition({
        rect,
        scrollRect,
        popW: selQuotePop.offsetWidth || 104,
        popH: selQuotePop.offsetHeight || 36,
        viewW,
        viewH,
      });
      if (!pos) {
        hideSelectionQuoteAll();
        return;
      }
      sharedSelQuotePopOwner = selQuoteOwnerToken;
      selQuotePop.style.left = `${pos.left}px`;
      selQuotePop.style.top = `${pos.top}px`;
      // Ensure floating desktop capsule always renders above focused/pinned drawers while staying below modals
      const rootZ = Number.parseInt(root?.style?.zIndex || "", 10);
      if (Number.isFinite(rootZ) && rootZ >= 74) {
        selQuotePop.style.zIndex = String(rootZ + 2);
      } else if (selQuotePop.style.zIndex) {
        selQuotePop.style.zIndex = "";
      }
      if (selQuotePop.dataset) selQuotePop.dataset.placement = pos.placement;
      setSelOpenState(selQuotePop, selQuotePopBtn, true);
    }

    function evaluateSelectionQuoteNow() {
      const target = resolveCurrentSelectionTarget();
      if (!target) {
        const sel = typeof window !== "undefined" && typeof window.getSelection === "function"
          ? window.getSelection()
          : null;
        const collapsed = !sel || sel.isCollapsed;
        if (selQuoteDismissedKey && collapsed) selQuoteDismissedKey = "";
        hideSelectionQuoteAll({ forcePop: collapsed });
        return;
      }
      if (selQuoteDismissedKey && selQuoteDismissedKey !== target.key) selQuoteDismissedKey = "";
      showSelectionQuoteForTarget(target);
    }

    function scheduleSelectionQuoteEval() {
      if (selQuoteEvalRAF && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(selQuoteEvalRAF);
      }
      if (typeof requestAnimationFrame === "function") {
        selQuoteEvalRAF = requestAnimationFrame(() => {
          selQuoteEvalRAF = 0;
          evaluateSelectionQuoteNow();
        });
      } else {
        evaluateSelectionQuoteNow();
      }
    }

    function applySelectionQuoteTarget(target, opts) {
      const cfg = opts || {};
      const now = selQuoteNowTs();
      const t = target || getSelQuoteLockedTarget();
      const applyKey = t ? `q|${t.key || ""}` : "";
      if (
        cfg.dedupe
        && selQuoteLastAppliedAt
        && now - selQuoteLastAppliedAt < 450
        && (!applyKey || !selQuoteLastAppliedKey || applyKey === selQuoteLastAppliedKey)
      ) {
        return null;
      }
      clearTimeout(selQuoteTouchTimer);
      selQuoteTouchTimer = 0;
      clearSelQuoteTouchCollapseTimer();
      selQuoteDismissedKey = "";
      clearSelQuotePendingTarget();
      hideSelectionQuoteAll({ forcePop: true });
      try { window.getSelection?.()?.removeAllRanges?.(); } catch (_) {}
      if (!t || !t.entryId) return null;
      selQuoteLastAppliedAt = now;
      selQuoteLastAppliedKey = applyKey;
      return setReplyQuote(t, { focus: true });
    }

    function bindSelectionQuoteBtn(btn, opts) {
      if (!btn || typeof btn.addEventListener !== "function") return;
      const cfg = opts || {};
      const ignoreBtnChild = (ev) => Boolean(
        cfg.barOnly && ev?.target && (ev.target.tagName === "BUTTON" || ev.target.closest?.("button"))
      );
      let lockedTarget = null;
      let touchStartPt = null;
      const capturePress = (ev) => {
        if (ignoreBtnChild(ev)) return;
        ev.preventDefault?.();
        ev.stopPropagation?.();
        clearSelQuoteTouchCollapseTimer();
        const t = lockSelQuotePendingTarget(800);
        if (t) lockedTarget = t;
      };
      btn.addEventListener("touchstart", (ev) => {
        if (ignoreBtnChild(ev)) return;
        const pt = ev.touches?.[0] || ev.changedTouches?.[0] || null;
        touchStartPt = pt ? { x: pt.clientX, y: pt.clientY } : null;
        capturePress(ev);
      }, { passive: false });
      btn.addEventListener("touchend", (ev) => {
        if (ignoreBtnChild(ev)) return;
        ev.preventDefault?.();
        ev.stopPropagation?.();
        const endPt = ev.changedTouches?.[0] || ev.touches?.[0] || null;
        const startPt = touchStartPt;
        touchStartPt = null;
        if (startPt && endPt && Math.hypot(endPt.clientX - startPt.clientX, endPt.clientY - startPt.clientY) > 28) {
          lockedTarget = null;
          return;
        }
        const t = lockedTarget || getSelQuoteLockedTarget();
        lockedTarget = null;
        if (t) applySelectionQuoteTarget(t, { dedupe: true });
      }, { passive: false });
      btn.addEventListener("touchcancel", () => {
        touchStartPt = null;
        lockedTarget = null;
      }, { passive: true });
      btn.addEventListener("pointerdown", capturePress);
      btn.addEventListener("mousedown", capturePress);
      btn.addEventListener("click", (ev) => {
        if (ignoreBtnChild(ev)) return;
        ev.preventDefault?.();
        ev.stopPropagation?.();
        const t = lockedTarget || getSelQuoteLockedTarget();
        lockedTarget = null;
        applySelectionQuoteTarget(t, { dedupe: true });
      });
    }

    sharedSelQuotePopOwners.set(selQuoteOwnerToken, {
      lockPending: (ttlMs) => lockSelQuotePendingTarget(ttlMs),
      applyLocked: (target, opts) => applySelectionQuoteTarget(target, opts),
    });
    if (selQuotePop && selQuotePopBtn) {
      if (!sharedSelQuotePopOwner) setSelOpenState(selQuotePop, selQuotePopBtn, false);
      ensureSharedSelQuotePopBound(selQuotePop, selQuotePopBtn);
    }

    const selQuoteCleanups = [];
    const addSelListener = (target, type, fn, opts) => {
      if (!target || typeof target.addEventListener !== "function") return;
      target.addEventListener(type, fn, opts);
      selQuoteCleanups.push(() => {
        try { target.removeEventListener(type, fn, opts); } catch (_) {}
      });
    };

    const drawerGlobalCleanups = [];
    const addDrawerListener = (target, type, fn, opts) => {
      if (!target || typeof target.addEventListener !== "function") return;
      target.addEventListener(type, fn, opts);
      drawerGlobalCleanups.push(() => {
        try {
          if (typeof target.removeEventListener === "function") {
            target.removeEventListener(type, fn, opts);
          }
        } catch (_) {}
      });
    };

    function cleanupDrawerListeners() {
      while (drawerGlobalCleanups.length) {
        const fn = drawerGlobalCleanups.pop();
        try { fn(); } catch (_) {}
      }
    }

    function cleanupSelectionQuoteListeners() {
      clearTimeout(selQuoteTouchTimer);
      selQuoteTouchTimer = 0;
      clearSelQuoteTouchCollapseTimer();
      if (selQuoteEvalRAF && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(selQuoteEvalRAF);
        selQuoteEvalRAF = 0;
      }
      clearSelQuotePendingTarget();
      hideSelectionQuoteAll();
      sharedSelQuotePopOwners.delete(selQuoteOwnerToken);
      while (selQuoteCleanups.length) {
        const fn = selQuoteCleanups.pop();
        try { fn(); } catch (_) {}
      }
    }

    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      const onDocPressStart = (ev) => {
        if (ev.target?.closest?.(".sel-quote-pop, .sel-quote-bar")) {
          clearSelQuoteTouchCollapseTimer();
          if (selQuoteActiveTarget || sharedSelQuotePopOwner === selQuoteOwnerToken) {
            lockSelQuotePendingTarget(800);
          }
          return;
        }
        selQuoteLastOutsidePressAt = selQuoteNowTs();
        clearSelQuotePendingTarget();
        if (ev.type === "pointerdown") {
          selQuotePointerDown = true;
          selQuoteDismissedKey = "";
          if (!isTouchQuoteMode()) hideSelectionQuotePop();
        }
      };
      addSelListener(document, "touchstart", onDocPressStart, { capture: true, passive: true });
      addSelListener(document, "pointerdown", onDocPressStart, { capture: true });
      addSelListener(document, "pointerup", (ev) => {
        if (ev.target?.closest?.(".sel-quote-pop, .sel-quote-bar")) return;
        selQuotePointerDown = false;
        if (!isTouchQuoteMode()) scheduleSelectionQuoteEval();
      }, { capture: true });
      addSelListener(document, "pointercancel", () => {
        selQuotePointerDown = false;
      }, { capture: true });
      addSelListener(document, "mouseup", (ev) => {
        if (ev.target?.closest?.(".sel-quote-pop, .sel-quote-bar")) return;
        selQuotePointerDown = false;
        if (!isTouchQuoteMode()) scheduleSelectionQuoteEval();
      }, { capture: true });
      addSelListener(document, "keyup", (ev) => {
        if (!ev || ev.key === "Escape") return;
        const aeTag = document.activeElement?.tagName;
        if ((aeTag === "INPUT" || aeTag === "TEXTAREA") && !isSelectionQuoteOpen() && !selQuoteActiveTarget && !selQuotePendingTarget) return;
        if (isTouchQuoteMode()) return;
        if (
          ev.key === "Shift"
          || ev.key.startsWith("Arrow")
          || ev.key === "Home"
          || ev.key === "End"
          || ((ev.metaKey || ev.ctrlKey) && String(ev.key).toLowerCase() === "a")
        ) {
          scheduleSelectionQuoteEval();
        }
      });
      addSelListener(document, "keydown", (ev) => {
        if (!ev || ev.key !== "Escape" || ev.isComposing || ev.keyCode === 229) return;
        if (!isSelectionQuoteOpen()) return;
        dismissSelectionQuote();
        ev.preventDefault();
        ev.stopPropagation();
      }, { capture: true });
      addSelListener(document, "selectionchange", () => {
        if (!isSelectionQuoteOpen() && !selQuoteActiveTarget && !selQuotePendingTarget) {
          const aeTag = document.activeElement?.tagName;
          if (aeTag === "INPUT" || aeTag === "TEXTAREA") {
            if (selQuoteTouchTimer) { clearTimeout(selQuoteTouchTimer); selQuoteTouchTimer = 0; }
            if (selQuoteEvalRAF && typeof cancelAnimationFrame === "function") {
              cancelAnimationFrame(selQuoteEvalRAF);
              selQuoteEvalRAF = 0;
            }
            if (selQuoteDismissedKey) selQuoteDismissedKey = "";
            return;
          }
          const sel = typeof window !== "undefined" ? window.getSelection?.() : null;
          if (!sel || sel.isCollapsed) {
            if (selQuoteTouchTimer) { clearTimeout(selQuoteTouchTimer); selQuoteTouchTimer = 0; }
            if (selQuoteEvalRAF && typeof cancelAnimationFrame === "function") {
              cancelAnimationFrame(selQuoteEvalRAF);
              selQuoteEvalRAF = 0;
            }
            if (selQuoteDismissedKey) selQuoteDismissedKey = "";
            return;
          }
        }
        if (isTouchQuoteMode()) {
          clearTimeout(selQuoteTouchTimer);
          selQuoteTouchTimer = 0;
          const sel = typeof window !== "undefined" ? window.getSelection?.() : null;
          if (!sel || sel.isCollapsed) {
            selQuoteDismissedKey = "";
            const now = selQuoteNowTs();
            if (selQuotePendingTarget && now <= selQuotePendingUntil) {
              selQuoteActiveTarget = null;
              return;
            }
            if (selQuoteActiveTarget && isSelectionQuoteOpen() && (!selQuoteLastOutsidePressAt || now - selQuoteLastOutsidePressAt > 400)) {
              selQuotePendingTarget = selQuoteActiveTarget;
              selQuotePendingUntil = now + 350;
              selQuoteActiveTarget = null;
              clearSelQuoteTouchCollapseTimer();
              selQuoteTouchCollapseTimer = setTimeout(() => {
                selQuoteTouchCollapseTimer = 0;
                if (!selQuoteActiveTarget) {
                  clearSelQuotePendingTarget();
                  hideSelectionQuoteTouchBar();
                }
              }, 220);
              return;
            }
            clearSelQuoteTouchCollapseTimer();
            clearSelQuotePendingTarget();
            hideSelectionQuoteTouchBar();
            selQuoteActiveTarget = null;
            return;
          }
          clearSelQuoteTouchCollapseTimer();
          selQuoteTouchTimer = setTimeout(() => {
            selQuoteTouchTimer = 0;
            evaluateSelectionQuoteNow();
          }, 110);
          return;
        }
        if (selQuotePointerDown) return;
        scheduleSelectionQuoteEval();
      });
      addSelListener(document, "scroll", () => {
        if (selQuotePop?.classList?.contains("is-open") && sharedSelQuotePopOwner === selQuoteOwnerToken) {
          hideSelectionQuotePop();
          selQuoteActiveTarget = null;
        }
      }, { capture: true, passive: true });
    }
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      addSelListener(window, "resize", () => {
        if (selQuotePop?.classList?.contains("is-open") && sharedSelQuotePopOwner === selQuoteOwnerToken) {
          hideSelectionQuotePop();
          selQuoteActiveTarget = null;
        }
      }, { passive: true });
      addSelListener(window, "hashchange", () => {
        clearSelQuotePendingTarget();
        hideSelectionQuoteAll();
      });
    }

    const resolvedHeadEl = headEl || (root && typeof root.querySelector === "function" ? root.querySelector(".popover-head") : null);
    const resolvedPinBtn = pinBtn || (root && typeof root.querySelector === "function" ? root.querySelector("#popover-pin, .popover-pin") : null);
    const pinIconOff = resolvedPinBtn && typeof resolvedPinBtn.querySelector === "function"
      ? resolvedPinBtn.querySelector(".popover-pin-icon-off")
      : null;
    const pinIconOn = resolvedPinBtn && typeof resolvedPinBtn.querySelector === "function"
      ? resolvedPinBtn.querySelector(".popover-pin-icon-on")
      : null;
    const resolvedWidenBtn = widenBtn || (root && typeof root.querySelector === "function" ? root.querySelector("#popover-widen, .popover-widen") : null);
    const widenIconExpand = resolvedWidenBtn && typeof resolvedWidenBtn.querySelector === "function"
      ? resolvedWidenBtn.querySelector("#popover-widen-icon-expand")
      : null;
    const widenIconRestore = resolvedWidenBtn && typeof resolvedWidenBtn.querySelector === "function"
      ? resolvedWidenBtn.querySelector("#popover-widen-icon-restore")
      : null;
    const resizeHandles = root && typeof root.querySelectorAll === "function"
      ? Array.from(root.querySelectorAll("[data-resize-edge]"))
      : [];

    function getStageMetrics() {
      const parent = (root && root.parentElement) || (typeof document !== "undefined" ? document.documentElement : null);
      const pRect = parent && typeof parent.getBoundingClientRect === "function"
        ? parent.getBoundingClientRect()
        : { left: 0, top: 0, width: (typeof window !== "undefined" ? window.innerWidth : 1280), height: (typeof window !== "undefined" ? window.innerHeight : 800) };
      const viewW = Math.max(320, pRect.width || (typeof window !== "undefined" ? window.innerWidth : 1280));
      const viewH = Math.max(240, pRect.height || (typeof window !== "undefined" ? window.innerHeight : 800));
      return { pRect, viewW, viewH };
    }

    function syncPinButton(allowPin, pinned) {
      if (!resolvedPinBtn) return;
      const show = Boolean(allowPin);
      const isP = Boolean(show && pinned);
      resolvedPinBtn.classList.toggle("hidden", !show);
      resolvedPinBtn.classList.toggle("is-pinned", isP);
      resolvedPinBtn.setAttribute("aria-pressed", String(isP));
      resolvedPinBtn.setAttribute("aria-label", isP ? "取消固定抽屉" : "固定抽屉");
      resolvedPinBtn.title = isP
        ? "取消固定抽屉（恢复单抽屉模式）"
        : "固定抽屉（固定后可继续打开其他话题多开并排查看）";
      if (pinIconOff) pinIconOff.classList.toggle("hidden", isP);
      if (pinIconOn) pinIconOn.classList.toggle("hidden", !isP);
    }

    function syncWidthControls(allowWiden, isExpanded, curWidth) {
      if (root) {
        root.classList.toggle("is-wide", Boolean(allowWiden && isExpanded));
      }
      if (resolvedWidenBtn) {
        resolvedWidenBtn.classList.toggle("hidden", !allowWiden);
        resolvedWidenBtn.classList.toggle("is-wide", Boolean(allowWiden && isExpanded));
        resolvedWidenBtn.setAttribute("aria-pressed", String(Boolean(allowWiden && isExpanded)));
        resolvedWidenBtn.setAttribute("aria-label", isExpanded ? "还原默认宽度" : "加宽显示");
        resolvedWidenBtn.title = isExpanded
          ? `还原默认宽度（当前 ${Math.round(curWidth)}px）`
          : "加宽显示（方便查看宽表格/长内容）";
      }
      if (widenIconExpand) widenIconExpand.classList.toggle("hidden", Boolean(isExpanded));
      if (widenIconRestore) widenIconRestore.classList.toggle("hidden", !isExpanded);
      for (const h of resizeHandles) {
        h.classList.toggle("hidden", !allowWiden);
      }
    }

    function applyPopoverWidth(opts) {
      if (!root) return POPOVER_DEFAULT_WIDTH;
      const cfg = opts || {};
      const { viewW, viewH } = getStageMetrics();
      if (currentView && currentView.type === "whistle") {
        const isSpawn = (currentView.opts && currentView.opts.tab) === "spawn";
        const wPos = computeWhistleBottomCenterPosition({
          viewW,
          viewH,
          maxWidth: isSpawn ? WHISTLE_SPAWN_MAX_WIDTH : WHISTLE_POPOVER_MAX_WIDTH,
        });
        appliedWidthPx = wPos.width;
        root.style.width = `${wPos.width}px`;
        syncWidthControls(false, false, wPos.width);
        return wPos.width;
      }
      const allowWiden = Boolean(currentView && isWidenableViewType(currentView.type));
      const resolved = allowWiden
        ? resolvePopoverWidth(widthPref, viewW)
        : resolvePopoverWidth({ mode: "default", customWidth: null }, viewW);
      appliedWidthPx = resolved.width;
      if (cfg.animate && !activeResize) {
        clearTimeout(widthAnimTimer);
        root.classList.add("popover-width-anim");
        widthAnimTimer = setTimeout(() => {
          if (root) root.classList.remove("popover-width-anim");
          if (currentView) {
            reposition({ skipWidthSync: true });
            if ((currentView.type === "topic" || currentView.type === "pen") && penDomState && penDomState.stickToBottom) {
              scrollBodyToBottom({ settle: false });
            }
          }
        }, 200);
      }
      root.style.width = `${resolved.width}px`;
      syncWidthControls(allowWiden, resolved.isExpanded, resolved.width);
      return resolved.width;
    }

    function scrollBodyToBottom(opts) {
      if (!bodyEl) return;
      const cfg = opts || {};
      const setOnce = () => {
        if (!bodyEl) return;
        const target = Math.max(0, Number(bodyEl.scrollHeight || 0));
        programmaticScrollGuard = Date.now() + 120;
        if (typeof bodyEl.scrollTo === "function") {
          try {
            bodyEl.scrollTo({ top: target, behavior: "auto" });
          } catch (_) {
            bodyEl.scrollTop = target;
          }
        } else {
          bodyEl.scrollTop = target;
        }
        if (penDomState && typeof penDomState.syncPendingFloatBar === "function") {
          penDomState.syncPendingFloatBar();
        }
      };
      setOnce();
      if (cfg.settle && typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => {
          if (!currentView || (currentView.type !== "topic" && currentView.type !== "pen")) return;
          if (penDomState && penDomState.stickToBottom === false) return;
          setOnce();
          requestAnimationFrame(() => {
            if (!currentView || (currentView.type !== "topic" && currentView.type !== "pen")) return;
            if (penDomState && penDomState.stickToBottom === false) return;
            setOnce();
          });
        });
      }
    }

    const OPEN_READ_SYNC_DEBOUNCE_MS = 180;
    let openReadSyncTimer = null;
    let openReadSyncPending = null; // { penKey, maxEntryNum, readMs }

    function parseEntryIdNumber(rawId) {
      const m = String(rawId || "").trim().match(/^e(\d+)$/i);
      return m ? Number(m[1]) : 0;
    }

    function extractDisplayedTopicCursor(pen, shownEntries) {
      let maxEntryNum = 0;
      let readMs = 0;
      const list = Array.isArray(shownEntries) ? shownEntries : [];
      for (let i = 0; i < list.length; i++) {
        const e = list[i];
        if (!e) continue;
        const en = parseEntryIdNumber(e.id);
        if (en > maxEntryNum) maxEntryNum = en;
        const ms = Date.parse(e.at || 0) || 0;
        if (ms > readMs) readMs = ms;
      }
      if (list.length === 0 && pen) {
        maxEntryNum = Math.max(maxEntryNum, Number(pen.maxEntryNum || 0));
        readMs = Math.max(readMs, Number(pen.latestMsgMs || 0));
      }
      return { maxEntryNum, readMs, count: list.length };
    }

    function cancelOpenReadSyncTimer() {
      if (openReadSyncTimer) {
        clearTimeout(openReadSyncTimer);
        openReadSyncTimer = null;
      }
      openReadSyncPending = null;
    }

    function clearOpenUnreadHighlights() {
      if (currentView && currentView.opts && currentView.opts.highlightUnreadIds) {
        currentView.opts.highlightUnreadIds = null;
      }
      if (penDomState && penDomState.feed) {
        const children = Array.from(penDomState.feed.children || []);
        for (const ch of children) {
          if (!ch || !ch.classList) continue;
          if (ch.classList.contains("unread-divider")) {
            if (typeof ch.remove === "function") ch.remove();
          } else if (ch.classList.contains("msg-unread-pulse")) {
            ch.classList.remove("msg-unread-pulse");
          }
        }
      }
    }

    function syncTopicReadAction(penKey, pen, cursor, opts) {
      if (!actions || typeof actions.markTopicRead !== "function") return null;
      const k = String(penKey || "").trim();
      if (!k) return null;
      const rootId = String(
        (opts && (opts.rootId || opts.root_id))
        || (pen && (pen.rootId || pen.root_id))
        || ""
      ).trim();
      if (k === "__free__" && !rootId) return null;
      const curEn = Math.max(
        0,
        Math.floor(Number(cursor && cursor.maxEntryNum) || 0),
        Math.floor(Number(opts && opts.maxEntryNum) || 0)
      );
      if (curEn <= 0) return null;
      const curMs = Math.max(0, Number(cursor && cursor.readMs) || 0);
      const title = String((pen && pen.title) || k).trim();
      const topicKeys = [];
      if (title && title !== "__free__") topicKeys.push(title);
      if (k && k !== "__free__" && k !== title) topicKeys.push(k);
      if (rootId && !topicKeys.includes(rootId)) topicKeys.push(rootId);
      if (!topicKeys.length) return null;
      return Promise.resolve(
        actions.markTopicRead(k, {
          maxEntryNum: curEn,
          entryId: `e${curEn}`,
          readMs: curMs,
          rootId,
          title,
          topicKeys,
          immediate: Boolean(opts && opts.immediate),
          force: Boolean(opts && opts.force),
          keepalive: Boolean(opts && opts.keepalive),
        })
      ).catch(() => null);
    }

    function syncOpenTopicReadNow(penKey, cursor, opts) {
      if (!(opts && opts.manual) && !isAutoMarkReadEnabled()) return false;
      const k = String(penKey || "").trim();
      if (!k || !store || typeof store.markTopicRead !== "function") return false;
      const curEn = Math.max(0, Math.floor(Number(cursor && cursor.maxEntryNum) || 0));
      const curMs = Math.max(0, Number(cursor && cursor.readMs) || 0);
      const model = typeof store.getModel === "function" ? store.getModel() : null;
      const pen = model && Array.isArray(model.allPens) ? model.allPens.find((p) => p.key === k) : null;
      const hasUnread = Boolean(pen && pen.hasUnread);
      const syncedEn = (penDomState && penDomState.penKey === k) ? Number(penDomState.lastSyncedEntryNum || 0) : 0;
      const syncedMs = (penDomState && penDomState.penKey === k) ? Number(penDomState.lastSyncedMsgMs || 0) : 0;
      if (!hasUnread && curEn <= syncedEn && curMs <= syncedMs) {
        if (opts && (opts.manual || opts.forceSyncHub) && curEn > 0) {
          syncTopicReadAction(k, pen, { maxEntryNum: curEn, readMs: curMs }, opts);
        }
        return false;
      }
      if (penDomState && penDomState.penKey === k) {
        penDomState.lastSyncedEntryNum = Math.max(syncedEn, curEn);
        penDomState.lastSyncedMsgMs = Math.max(syncedMs, curMs);
      }
      const changed = store.markTopicRead(k, curMs || undefined, {
        maxEntryNum: curEn,
        readMs: curMs,
        clampToExplicit: true,
      });
      if (changed || (opts && (opts.manual || opts.forceSyncHub))) {
        syncTopicReadAction(k, pen, { maxEntryNum: curEn, readMs: curMs }, opts);
      }
      return changed;
    }

    function scheduleOpenTopicReadSync(penKey, cursor, opts) {
      if (!(opts && opts.manual) && !isAutoMarkReadEnabled()) return false;
      const k = String(penKey || "").trim();
      if (!k || !currentView || (currentView.type !== "topic" && currentView.type !== "pen") || currentView.id !== k) {
        return false;
      }
      const curEn = Math.max(0, Math.floor(Number(cursor && cursor.maxEntryNum) || 0));
      const curMs = Math.max(0, Number(cursor && cursor.readMs) || 0);
      if (openReadSyncPending && openReadSyncPending.penKey === k) {
        openReadSyncPending.maxEntryNum = Math.max(openReadSyncPending.maxEntryNum, curEn);
        openReadSyncPending.readMs = Math.max(openReadSyncPending.readMs, curMs);
      } else {
        openReadSyncPending = { penKey: k, maxEntryNum: curEn, readMs: curMs };
      }
      if (opts && opts.immediate) {
        const snap = openReadSyncPending;
        cancelOpenReadSyncTimer();
        return syncOpenTopicReadNow(snap.penKey, snap);
      }
      if (openReadSyncTimer) clearTimeout(openReadSyncTimer);
      openReadSyncTimer = setTimeout(() => {
        openReadSyncTimer = null;
        const snap = openReadSyncPending;
        openReadSyncPending = null;
        if (!snap || !currentView || (currentView.type !== "topic" && currentView.type !== "pen") || currentView.id !== snap.penKey) {
          return;
        }
        syncOpenTopicReadNow(snap.penKey, snap);
      }, OPEN_READ_SYNC_DEBOUNCE_MS);
      return true;
    }

    function flushOpenTopicReadSync() {
      const pending = openReadSyncPending;
      cancelOpenReadSyncTimer();
      if (!currentView || (currentView.type !== "topic" && currentView.type !== "pen") || !currentView.id) {
        return false;
      }
      const k = currentView.id;
      let maxEntryNum = 0;
      let readMs = 0;
      if (penDomState && penDomState.penKey === k) {
        maxEntryNum = Math.max(maxEntryNum, Number(penDomState.lastDisplayedEntryNum || 0));
        readMs = Math.max(readMs, Number(penDomState.lastDisplayedMsgMs || 0));
      }
      if (pending && pending.penKey === k) {
        maxEntryNum = Math.max(maxEntryNum, Number(pending.maxEntryNum || 0));
        readMs = Math.max(readMs, Number(pending.readMs || 0));
      }
      if (maxEntryNum <= 0 && readMs <= 0) {
        const model = store && typeof store.getModel === "function" ? store.getModel() : null;
        const pen = model && Array.isArray(model.allPens) ? model.allPens.find((p) => p.key === k) : null;
        if (!pen || !pen.hasUnread) return false;
      }
      return syncOpenTopicReadNow(k, { maxEntryNum, readMs }, { immediate: true });
    }

    function syncStickToBottomOnScroll() {
      if (selQuotePop?.classList?.contains("is-open")) {
        hideSelectionQuotePop();
        selQuoteActiveTarget = null;
      }
      if (!bodyEl || !penDomState) return;
      if (typeof penDomState.syncPendingFloatBar === "function") {
        penDomState.syncPendingFloatBar();
      }
      if (typeof penDomState.syncTopicSuggestUI === "function") {
        penDomState.syncTopicSuggestUI();
      }
      if (Date.now() < programmaticScrollGuard) return;
      const scrollTop = Number(bodyEl.scrollTop || 0);
      const scrollHeight = Number(bodyEl.scrollHeight || 0);
      const clientHeight = Number(bodyEl.clientHeight || 0);
      const distFromBottom = scrollHeight - scrollTop - clientHeight;
      penDomState.stickToBottom = distFromBottom < 48;
      if (
        penDomState.stickToBottom
        && currentView
        && (currentView.type === "topic" || currentView.type === "pen")
        && currentView.id === penDomState.penKey
        && (
          Number(penDomState.lastDisplayedEntryNum || 0) > Number(penDomState.lastSyncedEntryNum || 0)
          || Number(penDomState.lastDisplayedMsgMs || 0) > Number(penDomState.lastSyncedMsgMs || 0)
        )
      ) {
        scheduleOpenTopicReadSync(penDomState.penKey, {
          maxEntryNum: penDomState.lastDisplayedEntryNum,
          readMs: penDomState.lastDisplayedMsgMs,
        });
      }
      if (
        scrollHeight > clientHeight + 20
        && scrollTop <= TOPIC_HISTORY_AUTO_LOAD_PX
        && !penDomState.stickToBottom
        && typeof penDomState.scheduleAutoLoadOlder === "function"
      ) {
        penDomState.scheduleAutoLoadOlder();
      }
    }

    if (typeof document !== "undefined") {
      addDrawerListener(document, "visibilitychange", () => {
        if (!document.hidden && currentView && (currentView.type === "topic" || currentView.type === "pen") && penDomState && penDomState.penKey === currentView.id && penDomState.stickToBottom) {
          scheduleOpenTopicReadSync(penDomState.penKey, {
            maxEntryNum: penDomState.lastDisplayedEntryNum,
            readMs: penDomState.lastDisplayedMsgMs,
          });
        }
      });
    }

    if (bodyEl && typeof bodyEl.addEventListener === "function") {
      bodyEl.addEventListener("scroll", syncStickToBottomOnScroll, { passive: true });
      bodyEl.addEventListener("scrollend", () => {
        if (penDomState && typeof penDomState.onScrollEnd === "function") {
          penDomState.onScrollEnd();
        }
      }, { passive: true });
      bodyEl.addEventListener("wheel", (ev) => {
        if (penDomState && ev && ev.deltaY < 0) {
          programmaticScrollGuard = 0;
        }
      }, { passive: true });
    }

    function toggleWide() {
      if (!currentView || !isWidenableViewType(currentView.type)) return false;
      hideSelectionQuoteAll();
      const { viewW } = getStageMetrics();
      const shouldStickBottom = Boolean(penDomState && penDomState.stickToBottom);
      widthPref = savePopoverWidthPref(togglePopoverWidthPref(widthPref, viewW), storage);
      applyPopoverWidth({ animate: true });
      reposition({ skipWidthSync: true });
      if (shouldStickBottom) scrollBodyToBottom({ settle: true });
      return resolvePopoverWidth(widthPref, viewW).isExpanded;
    }

    function setPopoverWidth(nextWidthPx) {
      const { viewW } = getStageMetrics();
      const bounds = getPopoverWidthBounds(viewW);
      const clamped = Math.round(Math.max(bounds.minW, Math.min(bounds.maxW, Number(nextWidthPx) || bounds.defaultW)));
      const nextPref = Math.abs(clamped - bounds.defaultW) <= 8
        ? { mode: "default", customWidth: null }
        : { mode: "custom", customWidth: clamped };
      widthPref = savePopoverWidthPref(nextPref, storage);
      if (currentView && isWidenableViewType(currentView.type)) {
        applyPopoverWidth({ animate: false });
        reposition({ skipWidthSync: true });
      }
      return clamped;
    }

    function endResizeDrag(commit) {
      if (!activeResize) return;
      const drag = activeResize;
      activeResize = null;
      if (drag.handleEl) drag.handleEl.classList.remove("active");
      if (root) root.classList.remove("resizing");
      if (typeof document !== "undefined" && document.body) {
        document.body.classList.remove("popover-resizing");
      }
      if (commit && Number.isFinite(drag.lastWidth)) {
        const { viewW } = getStageMetrics();
        const bounds = getPopoverWidthBounds(viewW);
        const nextPref = Math.abs(drag.lastWidth - bounds.defaultW) <= 8
          ? { mode: "default", customWidth: null }
          : { mode: "custom", customWidth: drag.lastWidth };
        widthPref = savePopoverWidthPref(nextPref, storage);
        const resolved = resolvePopoverWidth(widthPref, viewW);
        appliedWidthPx = resolved.width;
        syncWidthControls(true, resolved.isExpanded, resolved.width);
      }
      if (drag.stickToBottom && penDomState && penDomState.stickToBottom) {
        scrollBodyToBottom({ settle: true });
      }
    }

    function handleResizeMove(ev) {
      if (!activeResize || !root) return;
      if (typeof ev.buttons === "number" && (ev.buttons & 1) === 0) {
        endResizeDrag(true);
        return;
      }
      ev.preventDefault();
      ev.stopPropagation();
      const { viewW } = getStageMetrics();
      const geom = computeDragResizeGeometry({
        edge: activeResize.edge,
        startLeft: activeResize.startLeft,
        startWidth: activeResize.startWidth,
        deltaX: ev.clientX - activeResize.startClientX,
        viewW,
      });
      activeResize.lastWidth = geom.width;
      appliedWidthPx = geom.width;
      root.style.width = `${geom.width}px`;
      root.style.left = `${geom.left}px`;
      if (customPosition) {
        customPosition = { left: geom.left, top: customPosition.top };
      }
      syncWidthControls(true, geom.isExpanded, geom.width);
      // Keep vertical top & arrow aligned cleanly while dragging width without flipping sides mid-drag
      if (arrowEl && currentAnchor) {
        const placement = root.dataset.placement;
        if (placement === "top" || placement === "bottom") {
          const arrowX = Math.round(Math.max(20, Math.min(Math.max(20, geom.width - 32), currentAnchor.x - geom.left - 6)));
          arrowEl.style.left = `${arrowX}px`;
        }
      }
    }

    function startResizeDrag(edge, handleEl, ev) {
      if (!currentView || !isWidenableViewType(currentView.type) || !root) return;
      if (ev.button !== undefined && ev.button !== 0) return;
      hideSelectionQuoteAll();
      ev.preventDefault();
      ev.stopPropagation();
      clearTimeout(widthAnimTimer);
      root.classList.remove("popover-width-anim");
      const { pRect } = getStageMetrics();
      const rect = typeof root.getBoundingClientRect === "function"
        ? root.getBoundingClientRect()
        : { left: parseFloat(root.style.left) || 12, width: appliedWidthPx };
      const startLeft = Number.isFinite(rect.left) ? (rect.left - pRect.left) : (parseFloat(root.style.left) || 12);
      const startWidth = rect.width || root.offsetWidth || appliedWidthPx;
      activeResize = {
        edge,
        handleEl,
        startClientX: ev.clientX,
        startLeft,
        startWidth,
        lastWidth: Math.round(startWidth),
        stickToBottom: Boolean(penDomState && penDomState.stickToBottom),
      };
      if (handleEl) handleEl.classList.add("active");
      root.classList.add("resizing");
      if (typeof document !== "undefined" && document.body) {
        document.body.classList.add("popover-resizing");
      }
    }

    function resetCustomPosition() {
      customPosition = null;
      if (root) {
        root.classList.remove("is-dragged", "dragging");
        if (root.dataset) delete root.dataset.dragged;
      }
    }

    function syncMinimapDimming(left, top, popW, popH) {
      const minimapWrap = typeof document !== "undefined" ? document.getElementById("minimap-wrap") : null;
      if (!minimapWrap) return false;
      if (!minimapWrap.classList.contains("visible")) {
        minimapWrap.classList.remove("dimmed");
        return false;
      }
      const { pRect } = getStageMetrics();
      const mr = minimapWrap.getBoundingClientRect();
      const miniLeft = mr.left - pRect.left;
      const miniTop = mr.top - pRect.top;
      const miniRight = mr.right - pRect.left;
      const miniBottom = mr.bottom - pRect.top;
      const overlaps = !(left + popW <= miniLeft - 6 || left >= miniRight + 6 || top + popH <= miniTop - 6 || top >= miniBottom + 6);
      minimapWrap.classList.toggle("dimmed", overlaps);
      return overlaps;
    }

    function endPopoverDrag(commit) {
      if (!activeDrag) return;
      const drag = activeDrag;
      activeDrag = null;
      if (
        drag.captured
        && resolvedHeadEl
        && typeof resolvedHeadEl.releasePointerCapture === "function"
        && drag.pointerId !== undefined
        && drag.pointerId !== null
      ) {
        try { resolvedHeadEl.releasePointerCapture(drag.pointerId); } catch (_) {}
      }
      if (root) root.classList.remove("dragging");
      if (typeof document !== "undefined" && document.body) {
        document.body.classList.remove("popover-dragging");
      }
      if (!commit && drag.moved) {
        if (drag.prevCustomPosition) {
          customPosition = { ...drag.prevCustomPosition };
        } else {
          resetCustomPosition();
        }
      }
    }

    function handlePopoverDragStart(ev) {
      if (!currentView || !root || !resolvedHeadEl) return;
      if (currentView.type === "whistle") return;
      if (activeResize) return;
      if (ev.pointerType === "mouse" || ev.pointerType === undefined) {
        if (ev.button !== undefined && ev.button !== 0) return;
      }
      if (isPopoverDragExcludedTarget(ev.target, resolvedHeadEl)) return;
      hideSelectionQuoteAll();
      clearTimeout(widthAnimTimer);
      root.classList.remove("popover-width-anim");
      const { pRect } = getStageMetrics();
      const rect = typeof root.getBoundingClientRect === "function"
        ? root.getBoundingClientRect()
        : null;
      const styleLeft = parseFloat(root.style.left);
      const styleTop = parseFloat(root.style.top);
      const startLeft = Number.isFinite(styleLeft)
        ? styleLeft
        : (rect && Number.isFinite(rect.left) ? (rect.left - pRect.left) : 12);
      const startTop = Number.isFinite(styleTop)
        ? styleTop
        : (rect && Number.isFinite(rect.top) ? (rect.top - pRect.top) : 54);
      let captured = false;
      if (ev.pointerId !== undefined && ev.pointerId !== null && typeof resolvedHeadEl.setPointerCapture === "function") {
        try {
          resolvedHeadEl.setPointerCapture(ev.pointerId);
          captured = true;
        } catch (_) {}
      }
      activeDrag = {
        pointerId: ev.pointerId,
        startClientX: Number(ev.clientX) || 0,
        startClientY: Number(ev.clientY) || 0,
        startLeft,
        startTop,
        moved: false,
        captured,
        prevCustomPosition: customPosition ? { ...customPosition } : null,
      };
    }

    function handlePopoverDragMove(ev) {
      if (!activeDrag || !root) return;
      if (
        activeDrag.pointerId !== undefined
        && activeDrag.pointerId !== null
        && ev.pointerId !== undefined
        && ev.pointerId !== null
        && ev.pointerId !== activeDrag.pointerId
      ) {
        return;
      }
      if ((ev.pointerType === "mouse" || ev.pointerType === undefined) && typeof ev.buttons === "number" && (ev.buttons & 1) === 0) {
        endPopoverDrag(true);
        return;
      }
      const dx = (Number(ev.clientX) || 0) - activeDrag.startClientX;
      const dy = (Number(ev.clientY) || 0) - activeDrag.startClientY;
      if (!activeDrag.moved) {
        if (Math.hypot(dx, dy) < POPOVER_DRAG_THRESHOLD_PX) return;
        activeDrag.moved = true;
        root.classList.add("dragging", "is-dragged");
        if (root.dataset) root.dataset.dragged = "1";
        if (typeof document !== "undefined" && document.body) {
          document.body.classList.add("popover-dragging");
        }
      }
      if (typeof ev.preventDefault === "function") ev.preventDefault();
      if (typeof ev.stopPropagation === "function") ev.stopPropagation();
      const { viewW, viewH } = getStageMetrics();
      const popW = appliedWidthPx || root.offsetWidth || Math.min(POPOVER_DEFAULT_WIDTH, viewW - 24);
      const popH = root.offsetHeight || Math.min(420, viewH - 120);
      const pos = computePopoverDragPosition({
        startLeft: activeDrag.startLeft,
        startTop: activeDrag.startTop,
        deltaX: dx,
        deltaY: dy,
        popW,
        popH,
        viewW,
        viewH,
      });
      customPosition = { left: pos.left, top: pos.top };
      root.dataset.placement = "center";
      root.style.left = `${pos.left}px`;
      root.style.top = `${pos.top}px`;
      if (arrowEl) {
        arrowEl.style.top = "";
        arrowEl.style.left = "";
      }
      syncMinimapDimming(pos.left, pos.top, popW, popH);
    }

    function handlePopoverDragEnd(ev) {
      if (!activeDrag) return;
      if (
        ev
        && activeDrag.pointerId !== undefined
        && activeDrag.pointerId !== null
        && ev.pointerId !== undefined
        && ev.pointerId !== null
        && ev.pointerId !== activeDrag.pointerId
      ) {
        return;
      }
      endPopoverDrag(true);
    }

    if (resolvedHeadEl && typeof resolvedHeadEl.addEventListener === "function") {
      resolvedHeadEl.addEventListener("pointerdown", handlePopoverDragStart);
      resolvedHeadEl.addEventListener("pointermove", handlePopoverDragMove);
      resolvedHeadEl.addEventListener("pointerup", handlePopoverDragEnd);
      resolvedHeadEl.addEventListener("pointercancel", handlePopoverDragEnd);
      resolvedHeadEl.addEventListener("lostpointercapture", () => endPopoverDrag(true));
    }

    if (resolvedWidenBtn && typeof resolvedWidenBtn.addEventListener === "function") {
      resolvedWidenBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        toggleWide();
      });
    }
    if (resolvedPinBtn && typeof resolvedPinBtn.addEventListener === "function") {
      resolvedPinBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (isPinnedInstance) {
          if (typeof _onRequestUnpin === "function") _onRequestUnpin();
        } else {
          pinCurrentTopic();
        }
      });
    }
    if (root && typeof root.addEventListener === "function") {
      const notifyFocus = () => {
        if (isPinnedInstance) {
          if (typeof _onFocus === "function") _onFocus();
        } else {
          focusedPinnedKey = "";
          bumpDrawerZ(root);
        }
      };
      root.addEventListener("pointerdown", notifyFocus);
      root.addEventListener("focusin", notifyFocus);
    }
    for (const h of resizeHandles) {
      const edge = h.dataset && h.dataset.resizeEdge === "left" ? "left" : "right";
      h.addEventListener("mousedown", (ev) => startResizeDrag(edge, h, ev));
      h.addEventListener("dblclick", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        toggleWide();
      });
    }
    if (typeof window !== "undefined") {
      addDrawerListener(window, "mousemove", handleResizeMove, true);
      addDrawerListener(window, "mouseup", () => endResizeDrag(true), true);
      addDrawerListener(window, "pointermove", handlePopoverDragMove, true);
      addDrawerListener(window, "pointerup", handlePopoverDragEnd, true);
      addDrawerListener(window, "pointercancel", () => {
        endResizeDrag(true);
        endPopoverDrag(true);
      }, true);
      addDrawerListener(window, "blur", () => {
        endResizeDrag(true);
        endPopoverDrag(true);
      });
    }

    async function hydratePendingEntriesIfNeeded(cards, opts) {
      if (!actions || typeof actions.fetchEntryById !== "function") return false;
      const force = Boolean(opts && opts.force);
      const now = Date.now();
      const missingIds = [];
      const seen = new Set();
      for (const c of (Array.isArray(cards) ? cards : [])) {
        if (!c || c.hasFullEntry) continue;
        const eid = String(c.entryId || c.id || "").trim();
        if (!eid || seen.has(eid)) continue;
        seen.add(eid);
        if (entryHydrateInFlight.has(eid)) continue;
        const missedAt = entryHydrateMissAt.get(eid) || 0;
        if (!force && missedAt && (now - missedAt) < ENTRY_HYDRATE_MISS_TTL_MS) continue;
        missingIds.push(eid);
      }
      if (!missingIds.length) return false;

      for (const eid of missingIds) {
        entryHydrateInFlight.add(eid);
        if (force) entryHydrateMissAt.delete(eid);
      }
      // Show subtle loading hint while on-demand fetch runs
      if (currentView && store && typeof store.getModel === "function") {
        const m = store.getModel();
        if (m && (currentView.type === "topic" || currentView.type === "pen")) {
          updatePenIncremental(m, currentView.id);
        }
      }

      const collected = [];
      await Promise.all(
        missingIds.map(async (eid) => {
          try {
            const res = await actions.fetchEntryById(eid);
            if (res && res.entry) {
              collected.push(res.entry);
              entryHydrateMissAt.delete(eid);
            } else {
              entryHydrateMissAt.set(eid, Date.now());
            }
          } catch (_) {
            entryHydrateMissAt.set(eid, Date.now());
          } finally {
            entryHydrateInFlight.delete(eid);
          }
        })
      );

      if (collected.length > 0 && store && typeof store.setHydratedEntries === "function") {
        store.setHydratedEntries(collected);
        if (currentView && (currentView.type === "topic" || currentView.type === "pen")) {
          reposition();
          if (penDomState && penDomState.stickToBottom) scrollBodyToBottom({ settle: true });
        }
        return true;
      }
      // Clear any loading hint even when entry was not found
      if (currentView && store && typeof store.getModel === "function") {
        const m = store.getModel();
        if (m && (currentView.type === "topic" || currentView.type === "pen")) {
          updatePenIncremental(m, currentView.id);
        } else if (m && currentView.type === "decision") {
          lastRenderedViewSig = "";
          render();
          reposition();
        }
      }
      return false;
    }

    function resolvePenForView(model, penKey, viewOpts) {
      const k = String(penKey || "").trim();
      if (!k) return null;
      const livePen = model && Array.isArray(model.allPens)
        ? model.allPens.find((p) => p.key === k || p.title === k)
        : null;
      if (livePen) return livePen;
      if (viewOpts && viewOpts.archiveTopic) {
        return buildArchiveTopicPen(k, viewOpts.archiveTopic, store);
      }
      const archiveHit = model && Array.isArray(model.barnTopics)
        ? model.barnTopics.find((p) => p && p.isArchive && (p.key === k || p.title === k))
        : null;
      if (archiveHit) {
        return buildArchiveTopicPen(k, archiveHit, store);
      }
      return null;
    }

    function pendingCardsForPen(penKey) {
      const m = store && typeof store.getModel === "function" ? store.getModel() : null;
      const p = resolvePenForView(m, penKey, currentView && currentView.id === penKey ? currentView.opts : null);
      return p ? [...(p.attentionCards || []), ...(p.reviewCards || [])] : [];
    }

    async function hydrateTopicIfNeeded(penKey, opts) {
      const cfg = opts || {};
      const force = Boolean(cfg.force);
      if (!penKey) return false;
      if (penKey === "__free__") {
        return hydratePendingEntriesIfNeeded(pendingCardsForPen(penKey), { force });
      }
      if (!actions || typeof actions.fetchTopicView !== "function") {
        return hydratePendingEntriesIfNeeded(pendingCardsForPen(penKey), { force });
      }
      const model = store && typeof store.getModel === "function" ? store.getModel() : null;
      const viewOpts = currentView && currentView.id === penKey ? currentView.opts : null;
      const pen = resolvePenForView(model, penKey, viewOpts);
      if (!pen || pen.isFreePasture || pen.isTimerOnly) {
        return hydratePendingEntriesIfNeeded(pendingCardsForPen(penKey), { force });
      }
      if (!force && store && typeof store.needsTopicHydration === "function" && !store.needsTopicHydration(penKey)) {
        return hydratePendingEntriesIfNeeded(pendingCardsForPen(penKey), { force: false });
      }

      const reqSeq = ++topicHydrateSeq;
      topicHydrateInFlightKey = penKey;
      let loadingNote = null;
      if (penDomState && penDomState.penKey === penKey && penDomState.feed && (!pen.entries || pen.entries.length === 0)) {
        loadingNote = penDomState.feed.querySelector(".hydrate-loading");
        if (!loadingNote) {
          loadingNote = el("div", "card-meta hydrate-loading", "正在加载完整对话…");
          penDomState.feed.appendChild(loadingNote);
        }
      }

      const applyEntries = async (entries, topicMeta) => {
        if (viewOpts && viewOpts.archiveTopic) {
          viewOpts.archiveTopic.hydrationFailed = false;
        }
        if (store && typeof store.setHydratedTopicEntries === "function") {
          store.setHydratedTopicEntries(penKey, entries, (topicMeta && topicMeta.latest_at) || pen.latestAt, topicMeta || null);
          updatePenIncremental(typeof store.getModel === "function" ? store.getModel() : model, penKey);
        } else {
          pen.entries = entries.slice(-24);
          updatePenIncremental(model, penKey);
        }
        if (
          isAutoMarkReadEnabled()
          && currentView
          && (currentView.type === "topic" || currentView.type === "pen")
          && currentView.id === penKey
        ) {
          const hydratedModel = store && typeof store.getModel === "function" ? store.getModel() : model;
          const hydratedPen = resolvePenForView(hydratedModel, penKey, viewOpts) || pen;
          const hydratedCursor = extractDisplayedTopicCursor(hydratedPen, entries);
          const hydratedRootId = String((topicMeta && topicMeta.root_id) || hydratedPen.rootId || pen.rootId || "").trim();
          if (hydratedCursor.maxEntryNum > 0) {
            syncOpenTopicReadNow(penKey, hydratedCursor, {
              rootId: hydratedRootId,
              forceSyncHub: true,
            });
          }
        }
        reposition();
        if (penDomState && penDomState.stickToBottom) {
          scrollBodyToBottom({ settle: true });
        }
        // If any pending card still lies outside the topic view window, fetch its full entry on demand!
        await hydratePendingEntriesIfNeeded(pendingCardsForPen(penKey), { force });
        if (penDomState && penDomState.stickToBottom) {
          reposition();
          scrollBodyToBottom({ settle: true });
        }
        if (cfg.showToast && typeof toast === "function") toast(`已刷新「${pen.title}」`);
        return true;
      };

      const tryArchiveFallback = async () => {
        if (!pen.isArchive || !Array.isArray(pen.hits) || !pen.hits.length) return false;
        if (typeof actions.fetchTopicViewByEntry === "function") {
          const latestHit = [...pen.hits].reverse().find((h) => h && h.id && /^e\d+$/i.test(String(h.id)));
          if (latestHit) {
            try {
              const fbData = await actions.fetchTopicViewByEntry(latestHit.id);
              if (reqSeq !== topicHydrateSeq || !currentView || (currentView.type !== "topic" && currentView.type !== "pen") || currentView.id !== penKey) {
                return false;
              }
              if (fbData && Array.isArray(fbData.entries) && fbData.entries.length > 0) {
                return applyEntries(fbData.entries, fbData.topic || null);
              }
            } catch (_) { /* fall back to search hit snippets below */ }
          }
        }
        if (reqSeq !== topicHydrateSeq || !currentView || (currentView.type !== "topic" && currentView.type !== "pen") || currentView.id !== penKey) {
          return false;
        }
        if (viewOpts && viewOpts.archiveTopic) {
          viewOpts.archiveTopic.hydrationFailed = true;
        }
        updatePenIncremental(store ? store.getModel() : model, penKey);
        reposition();
        if (penDomState && penDomState.stickToBottom) {
          scrollBodyToBottom({ settle: true });
        }
        return false;
      };

      try {
        const viewData = await actions.fetchTopicView(pen.title);
        if (reqSeq === topicHydrateSeq) topicHydrateInFlightKey = "";
        // Race guard: ignore response if user closed drawer or switched to another sheep
        if (reqSeq !== topicHydrateSeq || !currentView || (currentView.type !== "topic" && currentView.type !== "pen") || currentView.id !== penKey) {
          return false;
        }
        if (loadingNote && loadingNote.parentNode) loadingNote.remove();
        if (viewData && Array.isArray(viewData.entries) && (viewData.entries.length > 0 || !pen.isArchive)) {
          return applyEntries(viewData.entries, viewData.topic || null);
        }
        if (pen.isArchive) {
          return tryArchiveFallback();
        }
        if (force && store && typeof store.recompute === "function") {
          store.recompute("topic-refresh");
        }
        await hydratePendingEntriesIfNeeded(pendingCardsForPen(penKey), { force });
        if (cfg.showToast && typeof toast === "function") toast(`已刷新「${pen.title}」`);
        return false;
      } catch (err) {
        if (reqSeq === topicHydrateSeq) topicHydrateInFlightKey = "";
        if (loadingNote && loadingNote.parentNode) loadingNote.remove();
        if (pen.isArchive) {
          const recovered = await tryArchiveFallback();
          if (recovered) return true;
        }
        await hydratePendingEntriesIfNeeded(pendingCardsForPen(penKey), { force });
        if (cfg.showToast && typeof toast === "function") {
          toast((err && err.message) || "刷新话题失败", true);
        }
        return false;
      }
    }

    /**
     * Locate, render (even if older or activity-hidden), scroll to, and pulse-highlight
     * a specific message entry inside the currently open topic drawer.
     */
    async function locateTopicEntry(penKey, targetEntryId, opts) {
      const cleanId = String(targetEntryId || "").trim();
      const cfg = opts || {};
      if (!penKey || !cleanId) return false;
      const reqSeq = ++locateEntrySeq;
      const isSameOpenTopic = () => Boolean(
        reqSeq === locateEntrySeq
        && currentView
        && (currentView.type === "topic" || currentView.type === "pen")
        && currentView.id === penKey
        && penDomState
        && penDomState.penKey === penKey
      );
      if (!isSameOpenTopic()) return false;

      if (!(penDomState.pinnedLocateIds instanceof Set)) {
        penDomState.pinnedLocateIds = new Set();
      }
      penDomState.pinnedLocateIds.add(cleanId);
      penDomState.stickToBottom = false;

      const findRenderedNode = () => {
        if (!penDomState || !penDomState.feed) return null;
        return Array.from(penDomState.feed.querySelectorAll(".chat-msg[data-entry-id]")).find(
          (n) => n && n.dataset && n.dataset.entryId === cleanId
        ) || null;
      };

      const scrollAndPulse = (node) => {
        if (!node || !isSameOpenTopic()) return false;
        penDomState.stickToBottom = false;
        programmaticScrollGuard = Date.now() + 360;
        const scrollerRect = bodyEl && typeof bodyEl.getBoundingClientRect === "function"
          ? bodyEl.getBoundingClientRect()
          : null;
        const targetRect = typeof node.getBoundingClientRect === "function"
          ? node.getBoundingClientRect()
          : null;
        const sHeight = scrollerRect ? Number(scrollerRect.height || (scrollerRect.bottom - scrollerRect.top) || 0) : 0;
        const tHeight = targetRect ? Number(targetRect.height || (targetRect.bottom - targetRect.top) || 0) : 0;
        const block = sHeight > 0 && tHeight > sHeight - 24 ? "end" : "center";
        if (typeof node.scrollIntoView === "function") {
          node.scrollIntoView({ behavior: "smooth", block });
        }
        pulseLocateTarget(node, "msg-locate-pulse");
        return true;
      };

      const tryRevealAndScroll = () => {
        if (!isSameOpenTopic()) return false;
        let node = findRenderedNode();
        if (node) return scrollAndPulse(node);
        const curModel = store && typeof store.getModel === "function" ? store.getModel() : null;
        const curPen = resolvePenForView(curModel, penKey, currentView.opts);
        const entries = Array.isArray(curPen?.entries) ? curPen.entries : [];
        const idx = entries.findIndex((e) => e && String(e.id || "").trim() === cleanId);
        if (idx >= 0) {
          const neededFromEnd = entries.length - idx;
          if (neededFromEnd > (Number(penDomState.visibleLimit) || TOPIC_INITIAL_VISIBLE_LIMIT) && neededFromEnd <= 80) {
            penDomState.visibleLimit = neededFromEnd;
            penDomState.hasExpandedHistory = true;
          }
          updatePenIncremental(curModel, penKey);
          node = findRenderedNode();
          if (node) return scrollAndPulse(node);
        }
        return false;
      };

      // 1. Immediate hit if entry is already loaded in store/DOM
      if (tryRevealAndScroll()) return true;

      // 2. Wait for topic hydration (/api/super/topics/view) if in flight
      if (cfg.hydratePromise && typeof cfg.hydratePromise.then === "function") {
        try { await cfg.hydratePromise; } catch (_) {}
        if (!isSameOpenTopic()) return false;
        if (tryRevealAndScroll()) return true;
      }

      // 3. On-demand anchor window fetch (/api/super/earlier?anchor=<id>&win=4 or topics/view?entry=<id>)
      if (actions && typeof actions.fetchEntryById === "function") {
        try {
          const fetched = await actions.fetchEntryById(cleanId);
          if (!isSameOpenTopic()) return false;
          const curModel = store && typeof store.getModel === "function" ? store.getModel() : null;
          const curPen = resolvePenForView(curModel, penKey, currentView.opts);
          const topicTitle = curPen && !curPen.isFreePasture ? String(curPen.title || curPen.key || "").trim() : "";
          const toMerge = [];
          const seen = new Set();
          const pushEntry = (e) => {
            if (!e || typeof e !== "object") return;
            const eid = String(e.id || "").trim();
            if (!eid || seen.has(eid)) return;
            seen.add(eid);
            toMerge.push(e);
          };
          if (fetched && fetched.entry) pushEntry(fetched.entry);
          if (fetched && Array.isArray(fetched.entries)) {
            for (const e of fetched.entries) {
              if (!e || typeof e !== "object") continue;
              const et = String(e.topic || "").trim();
              if (!topicTitle && !et) pushEntry(e);
              else if (topicTitle && et && et === topicTitle) pushEntry(e);
            }
          }
          if (toMerge.length > 0) {
            if (store && typeof store.prependTopicHistoryEntries === "function") {
              store.prependTopicHistoryEntries(penKey, toMerge, { hasMore: true });
            } else if (curPen) {
              const existing = Array.isArray(curPen.entries) ? curPen.entries : [];
              curPen.entries = [...toMerge, ...existing];
            }
            const nextModel = store && typeof store.getModel === "function" ? store.getModel() : curModel;
            updatePenIncremental(nextModel, penKey);
            if (tryRevealAndScroll()) return true;
          }
        } catch (_) {
          if (!isSameOpenTopic()) return false;
        }
      }

      // 4. Graceful fallback for cold archive / unavailable entry using search hit snippet
      if (cfg.fallbackEntry && currentView && currentView.opts && currentView.opts.archiveTopic) {
        const arch = currentView.opts.archiveTopic;
        const hits = Array.isArray(arch.hits) ? arch.hits : [];
        if (!hits.some((h) => h && String(h.id || "").trim() === cleanId)) {
          arch.hits = [...hits, {
            id: cleanId,
            role: String(cfg.fallbackEntry.role || "collie"),
            at: String(cfg.fallbackEntry.at || ""),
            text: String(cfg.fallbackEntry.snippet || cfg.fallbackEntry.text || ""),
            topic: String(cfg.fallbackEntry.topic || penKey),
          }];
        }
        arch.hydrationFailed = true;
        updatePenIncremental(store ? store.getModel() : null, penKey);
        if (tryRevealAndScroll()) return true;
      }

      return false;
    }

    function getPetName(model) {
      return (model && model.identity && model.identity.displayName) || "Collie";
    }

    // Lightbox for full-size image, inline SVG & output document preview (zero inline handlers / zero inline styles)
    const lightboxEl = document.getElementById("lightbox");
    const lightboxCard = document.getElementById("lightbox-card") || (lightboxEl && typeof lightboxEl.querySelector === "function" ? lightboxEl.querySelector(".lightbox-card") : null);
    const lightboxBody = document.getElementById("lightbox-body") || (lightboxEl && typeof lightboxEl.querySelector === "function" ? lightboxEl.querySelector(".lightbox-body") : null);
    const lightboxImg = document.getElementById("lightbox-img");
    const lightboxSvg = document.getElementById("lightbox-svg");
    const lightboxDoc = document.getElementById("lightbox-doc");
    const lightboxTitle = document.getElementById("lightbox-title");
    const lightboxBadge = document.getElementById("lightbox-badge");
    const lightboxMeta = document.getElementById("lightbox-meta");
    const lightboxModeSeg = document.getElementById("lightbox-mode-seg");
    const lightboxModeRender = document.getElementById("lightbox-mode-render");
    const lightboxModeRaw = document.getElementById("lightbox-mode-raw");
    const lightboxCopy = document.getElementById("lightbox-copy");
    const lightboxDownload = document.getElementById("lightbox-download");
    const lightboxOpenNative = document.getElementById("lightbox-open-native");
    const lightboxClose = document.getElementById("lightbox-close");

    let lightboxReqSeq = 0;
    let lightboxAbortCtrl = null;
    let lightboxDocState = null;
    let lightboxCopyTimer = 0;

    function abortPendingDocPreview() {
      if (lightboxAbortCtrl) {
        try { lightboxAbortCtrl.abort(); } catch (_) {}
        lightboxAbortCtrl = null;
      }
    }

    function resetLightboxDocChrome() {
      abortPendingDocPreview();
      lightboxDocState = null;
      if (lightboxCopyTimer) {
        clearTimeout(lightboxCopyTimer);
        lightboxCopyTimer = 0;
      }
      if (lightboxCard && lightboxCard.classList) lightboxCard.classList.remove("is-doc");
      if (lightboxBody && lightboxBody.classList) lightboxBody.classList.remove("is-doc");
      if (lightboxDoc) {
        lightboxDoc.replaceChildren();
        lightboxDoc.hidden = true;
      }
      if (lightboxBadge) {
        lightboxBadge.textContent = "";
        lightboxBadge.hidden = true;
      }
      if (lightboxMeta) {
        lightboxMeta.textContent = "";
        lightboxMeta.title = "";
        lightboxMeta.hidden = true;
      }
      if (lightboxModeSeg) lightboxModeSeg.hidden = true;
      if (lightboxCopy) {
        lightboxCopy.hidden = true;
        lightboxCopy.disabled = false;
        lightboxCopy.textContent = "复制";
        if (lightboxCopy.classList) lightboxCopy.classList.remove("is-done");
      }
      if (lightboxDownload) {
        lightboxDownload.hidden = true;
        lightboxDownload.setAttribute("href", "#");
        lightboxDownload.removeAttribute("download");
      }
      if (lightboxOpenNative) {
        lightboxOpenNative.hidden = true;
        lightboxOpenNative.setAttribute("href", "#");
      }
    }

    function closeLightbox() {
      lightboxReqSeq++;
      resetLightboxDocChrome();
      if (!lightboxEl) return;
      lightboxEl.classList.remove("open");
      lightboxEl.setAttribute("aria-hidden", "true");
      if (lightboxImg) {
        lightboxImg.removeAttribute("src");
        lightboxImg.hidden = false;
      }
      if (lightboxSvg) {
        lightboxSvg.replaceChildren();
        lightboxSvg.hidden = true;
      }
    }

    function openLightbox(src, name) {
      if (isPinnedInstance && typeof _onOpenLightbox === "function") {
        _onOpenLightbox(src, name);
        return;
      }
      if (!lightboxEl || !lightboxImg || !src) return;
      lightboxReqSeq++;
      hideSelectionQuoteAll();
      resetLightboxDocChrome();
      if (lightboxSvg) {
        lightboxSvg.replaceChildren();
        lightboxSvg.hidden = true;
      }
      lightboxImg.hidden = false;
      lightboxImg.src = src;
      lightboxImg.alt = name || "图片预览";
      if (lightboxTitle) lightboxTitle.textContent = name || "图片预览";
      lightboxEl.classList.add("open");
      lightboxEl.setAttribute("aria-hidden", "false");
    }

    function rescopeClonedSvgIds(rootSvg, prefix) {
      if (!rootSvg || typeof rootSvg.querySelectorAll !== "function") return;
      const scope = (typeof rootSvg.getAttribute === "function" && rootSvg.getAttribute("data-svg-scope")) || "";
      if (!scope) return;
      const idMap = new Map();
      const allNodes = [rootSvg, ...Array.from(rootSvg.querySelectorAll("*"))];
      for (const n of allNodes) {
        const oldId = typeof n.getAttribute === "function" ? n.getAttribute("id") : null;
        if (oldId && oldId.startsWith(scope + "_")) {
          const nextId = prefix + oldId;
          idMap.set(oldId, nextId);
          n.setAttribute("id", nextId);
        }
      }
      if (!idMap.size) return;
      const urlRefAttrs = ["fill", "stroke", "filter", "clip-path", "mask", "marker-start", "marker-mid", "marker-end"];
      const hashRefAttrs = ["href", "xlink:href"];
      const idListAttrs = ["aria-labelledby", "aria-describedby"];
      for (const n of allNodes) {
        if (typeof n.getAttribute !== "function") continue;
        for (const attr of urlRefAttrs) {
          const val = n.getAttribute(attr);
          if (!val || !val.includes(scope + "_")) continue;
          const updated = val.replace(/url\(\s*#([A-Za-z_][A-Za-z0-9_.:-]*)\s*\)/g, (m, id) => {
            const next = idMap.get(id);
            return next ? `url(#${next})` : m;
          });
          if (updated !== val) n.setAttribute(attr, updated);
        }
        for (const attr of hashRefAttrs) {
          const val = n.getAttribute(attr);
          if (!val || !val.startsWith("#")) continue;
          const next = idMap.get(val.slice(1));
          if (next) n.setAttribute(attr, "#" + next);
        }
        for (const attr of idListAttrs) {
          const val = n.getAttribute(attr);
          if (!val || !val.includes(scope + "_")) continue;
          const updated = val.split(/\s+/).map((id) => idMap.get(id) || id).join(" ");
          if (updated !== val) n.setAttribute(attr, updated);
        }
      }
    }

    function openSvgLightbox(svgEl, name) {
      if (isPinnedInstance && typeof _onOpenSvgLightbox === "function") {
        _onOpenSvgLightbox(svgEl, name);
        return;
      }
      if (!lightboxEl || !lightboxSvg || !svgEl) return;
      lightboxReqSeq++;
      hideSelectionQuoteAll();
      resetLightboxDocChrome();
      if (lightboxImg) {
        lightboxImg.removeAttribute("src");
        lightboxImg.hidden = true;
      }
      const cloned = typeof svgEl.cloneNode === "function" ? svgEl.cloneNode(true) : null;
      if (!cloned) return;
      rescopeClonedSvgIds(cloned, "lb_");
      if (cloned.classList) {
        cloned.classList.remove("is-wide", "is-xwide");
      }
      lightboxSvg.replaceChildren(cloned);
      lightboxSvg.hidden = false;
      if (lightboxTitle) lightboxTitle.textContent = name || "SVG 图表预览";
      lightboxEl.classList.add("open");
      lightboxEl.setAttribute("aria-hidden", "false");
    }

    async function copyTextWithFallback(text) {
      const str = String(text ?? "");
      const nav = typeof navigator !== "undefined" ? navigator : null;
      if (nav && nav.clipboard && typeof nav.clipboard.writeText === "function") {
        try {
          await nav.clipboard.writeText(str);
          return true;
        } catch (_) {}
      }
      if (typeof document !== "undefined" && document.body && typeof document.createElement === "function" && typeof document.execCommand === "function") {
        const ta = document.createElement("textarea");
        ta.value = str;
        ta.className = "sr-only-copy";
        ta.setAttribute("readonly", "readonly");
        document.body.appendChild(ta);
        try {
          ta.select();
          return Boolean(document.execCommand("copy"));
        } catch (_) {
          return false;
        } finally {
          ta.remove();
        }
      }
      return false;
    }

    function syncDocModeButtons(mode) {
      const isRendered = mode !== "raw";
      if (lightboxModeRender) {
        if (lightboxModeRender.classList) lightboxModeRender.classList.toggle("is-active", isRendered);
        lightboxModeRender.setAttribute("aria-pressed", isRendered ? "true" : "false");
      }
      if (lightboxModeRaw) {
        if (lightboxModeRaw.classList) lightboxModeRaw.classList.toggle("is-active", !isRendered);
        lightboxModeRaw.setAttribute("aria-pressed", !isRendered ? "true" : "false");
      }
    }

    function renderDocPreviewBody(state) {
      if (!lightboxDoc || !state) return;
      lightboxDoc.replaceChildren();
      if (lightboxBody) lightboxBody.scrollTop = 0;

      if (state.kind !== "text") {
        const card = el("div", "lightbox-doc-status");
        const sizeNote = state.size ? `（${formatFileBytes(state.size)}）` : "";
        card.append(
          el("div", "lightbox-doc-status-title", `非文本文件${sizeNote}，暂不支持弹窗内直接预览`),
          el("div", "lightbox-doc-status-sub", state.downloadable
            ? "可点击右上角「下载」保存原件，或点击「新标签」在 Collie 宽屏阅读器中查看。"
            : "该文件体积超过 100 MB 网页直下上限，请在所在主机直接查看。")
        );
        lightboxDoc.append(card);
        return;
      }

      const mdMod = global.ColliePastureMarkdown;
      if (state.isMarkdown && state.mode !== "raw" && mdMod && typeof mdMod.renderMarkdownInto === "function") {
        const renderedWrap = el("article", "lightbox-doc-md");
        const curModel = (store && typeof store.getModel === "function") ? store.getModel() : null;
        mdMod.renderMarkdownInto(renderedWrap, state.text || "", {
          workers: collectKnownWorkersMap(curModel, null),
          fetchImageBlobUrl: (p) => actions.fetchImageBlobUrl(p, state.machine),
          onOpenImage: (url, name) => openLightbox(url, name),
          onOpenFile: (fp, fOpts) => openFilePreview(fp, { ...(fOpts || {}), machine: state.machine || fOpts?.machine }),
        });
        lightboxDoc.append(renderedWrap);
      } else {
        const pre = el("pre", "lightbox-doc-pre");
        const code = el("code", "lightbox-doc-code", state.text || "");
        pre.append(code);
        lightboxDoc.append(pre);
      }

      if (state.truncated) {
        const note = el(
          "div",
          "lightbox-doc-note",
          `文件共 ${formatFileBytes(state.size)}，当前仅预览前 1 MB（点击右上角「下载」可获取完整原件）。`
        );
        lightboxDoc.append(note);
      }
    }

    async function openFilePreview(rawPath, opts) {
      if (isPinnedInstance && typeof _onOpenFilePreview === "function") {
        return _onOpenFilePreview(rawPath, opts);
      }
      const cleanPath = String(rawPath || "").trim();
      if (!cleanPath || !lightboxEl) return;
      const o = opts && typeof opts === "object" ? opts : {};
      const meta = detectFilePreviewMeta(cleanPath);
      const displayName = String(o.name || meta.name || cleanPath).trim() || meta.name;

      // Local image file links open directly in the full-size image lightbox
      if ((o.isImage || meta.isImage) && actions && typeof actions.fetchImageBlobUrl === "function") {
        const blobUrl = await actions.fetchImageBlobUrl(cleanPath, o.machine);
        if (blobUrl) {
          openLightbox(blobUrl, displayName);
          return;
        }
      }

      if (!lightboxDoc || !actions || typeof actions.fetchFileContent !== "function") return;

      const seq = ++lightboxReqSeq;
      hideSelectionQuoteAll();
      resetLightboxDocChrome();
      if (lightboxImg) {
        lightboxImg.removeAttribute("src");
        lightboxImg.hidden = true;
      }
      if (lightboxSvg) {
        lightboxSvg.replaceChildren();
        lightboxSvg.hidden = true;
      }
      if (lightboxCard && lightboxCard.classList) lightboxCard.classList.add("is-doc");
      if (lightboxBody && lightboxBody.classList) lightboxBody.classList.add("is-doc");
      lightboxDoc.hidden = false;

      if (lightboxTitle) lightboxTitle.textContent = displayName;
      if (lightboxBadge) {
        lightboxBadge.textContent = meta.label;
        lightboxBadge.hidden = !meta.label;
      }
      if (lightboxMeta) {
        lightboxMeta.textContent = cleanPath;
        lightboxMeta.title = cleanPath;
        lightboxMeta.hidden = false;
      }

      const loading = el("div", "lightbox-doc-status");
      loading.append(el("div", "lightbox-doc-status-title", "正在读取文档…"));
      lightboxDoc.replaceChildren(loading);
      lightboxEl.classList.add("open");
      lightboxEl.setAttribute("aria-hidden", "false");

      const ctrl = typeof AbortController === "function" ? new AbortController() : null;
      lightboxAbortCtrl = ctrl;
      const curModel = (store && typeof store.getModel === "function") ? store.getModel() : null;
      const machines = curModel && Array.isArray(curModel.machines) ? curModel.machines : [];

      try {
        const file = await actions.fetchFileContent(cleanPath, {
          machine: o.machine,
          machines,
          signal: ctrl ? ctrl.signal : undefined,
        });
        if (seq !== lightboxReqSeq) return;
        lightboxAbortCtrl = null;

        const finalMeta = detectFilePreviewMeta(file.path || file.reqPath || cleanPath);
        const finalName = finalMeta.name || displayName;
        if (lightboxTitle) lightboxTitle.textContent = finalName;
        if (lightboxBadge) {
          lightboxBadge.textContent = finalMeta.label;
          lightboxBadge.hidden = !finalMeta.label;
        }
        if (lightboxMeta) {
          const machineObj = file.machine ? machines.find((m) => m && m.id === file.machine) : null;
          const machineLabel = machineObj ? (machineObj.name || machineObj.id) : (file.machine || "");
          const metaParts = [machineLabel, file.path || cleanPath, formatFileBytes(file.size)].filter(Boolean);
          lightboxMeta.textContent = metaParts.join(" · ");
          lightboxMeta.title = file.path || cleanPath;
          lightboxMeta.hidden = false;
        }

        const dlUrl = typeof actions.buildFileDownloadUrl === "function"
          ? actions.buildFileDownloadUrl(file.reqPath, file.machine)
          : "";
        if (lightboxDownload && file.downloadable && dlUrl) {
          lightboxDownload.setAttribute("href", dlUrl);
          lightboxDownload.setAttribute("download", finalName);
          lightboxDownload.hidden = false;
        }

        const wideUrl = finalMeta.isHtml && typeof actions.buildFileApiUrl === "function"
          ? actions.buildFileApiUrl(file.reqPath, { machine: file.machine, as: "html" })
          : (typeof actions.buildCollieWideFileUrl === "function" ? actions.buildCollieWideFileUrl(file.reqPath, file.machine) : "");
        if (lightboxOpenNative && wideUrl) {
          lightboxOpenNative.setAttribute("href", wideUrl);
          lightboxOpenNative.title = finalMeta.isHtml ? "在新标签预览 HTML" : "在 Collie 新标签宽屏阅读";
          lightboxOpenNative.setAttribute("aria-label", lightboxOpenNative.title);
          lightboxOpenNative.hidden = false;
        }

        lightboxDocState = {
          ...file,
          name: finalName,
          isMarkdown: finalMeta.isMarkdown,
          mode: finalMeta.isMarkdown ? "rendered" : "raw",
        };

        if (file.kind === "text") {
          if (lightboxCopy) {
            lightboxCopy.hidden = false;
            lightboxCopy.textContent = "复制";
            lightboxCopy.title = finalMeta.isMarkdown ? "复制 Markdown 源码" : "复制全文";
            lightboxCopy.setAttribute("aria-label", lightboxCopy.title);
          }
          if (lightboxModeSeg) {
            lightboxModeSeg.hidden = !finalMeta.isMarkdown;
            if (finalMeta.isMarkdown) syncDocModeButtons("rendered");
          }
        }
        renderDocPreviewBody(lightboxDocState);
      } catch (err) {
        if (seq !== lightboxReqSeq) return;
        lightboxAbortCtrl = null;
        if (err && err.name === "AbortError") return;

        const errWrap = el("div", "lightbox-doc-status is-error");
        errWrap.append(
          el("div", "lightbox-doc-status-title", "无法预览该文档"),
          el("div", "lightbox-doc-status-sub", (err && err.message) ? String(err.message) : "读取文件失败，请稍后重试。"),
          el("div", "lightbox-doc-status-path", cleanPath)
        );
        const retryBtn = el("button", "lightbox-act-btn lightbox-retry-btn", "重试");
        retryBtn.type = "button";
        retryBtn.addEventListener("click", () => { openFilePreview(cleanPath, o); });
        errWrap.append(retryBtn);
        lightboxDoc.replaceChildren(errWrap);
      }
    }

    if (!isPinnedInstance) {
      if (lightboxClose) lightboxClose.addEventListener("click", closeLightbox);
      if (lightboxEl) {
        lightboxEl.addEventListener("click", (ev) => {
          if (ev.target === lightboxEl) closeLightbox();
        });
      }
      if (lightboxModeRender) {
        lightboxModeRender.addEventListener("click", () => {
          if (!lightboxDocState || !lightboxDocState.isMarkdown || lightboxDocState.mode === "rendered") return;
          lightboxDocState.mode = "rendered";
          syncDocModeButtons("rendered");
          renderDocPreviewBody(lightboxDocState);
        });
      }
      if (lightboxModeRaw) {
        lightboxModeRaw.addEventListener("click", () => {
          if (!lightboxDocState || !lightboxDocState.isMarkdown || lightboxDocState.mode === "raw") return;
          lightboxDocState.mode = "raw";
          syncDocModeButtons("raw");
          renderDocPreviewBody(lightboxDocState);
        });
      }
      if (lightboxCopy) {
        lightboxCopy.addEventListener("click", async () => {
          if (!lightboxDocState || lightboxDocState.kind !== "text") return;
          const st = lightboxDocState;
          let textToCopy = st.text || "";
          if (st.truncated && actions && typeof actions.fetchFullFileText === "function") {
            const copyMax = Number(actions.FILE_COPY_MAX) || (20 * 1024 * 1024);
            if (st.size > copyMax) {
              if (toast) toast("文件超过 20 MB，请点击「下载」保存原件", true);
              return;
            }
            lightboxCopy.disabled = true;
            lightboxCopy.textContent = "读取中…";
            try {
              textToCopy = await actions.fetchFullFileText(st.reqPath, { machine: st.machine });
              st.text = textToCopy;
              st.truncated = false;
            } catch (err) {
              lightboxCopy.disabled = false;
              lightboxCopy.textContent = "复制";
              if (toast) toast((err && err.message) ? err.message : "拉取完整原文失败", true);
              return;
            }
            lightboxCopy.disabled = false;
          }
          const ok = await copyTextWithFallback(textToCopy);
          if (lightboxCopyTimer) clearTimeout(lightboxCopyTimer);
          if (ok) {
            lightboxCopy.textContent = "已复制";
            if (lightboxCopy.classList) lightboxCopy.classList.add("is-done");
            if (toast) toast(`已复制「${st.name}」全文`);
          } else {
            lightboxCopy.textContent = "复制失败";
            if (toast) toast("剪贴板不可用，请手动选中复制或下载原件", true);
          }
          lightboxCopyTimer = setTimeout(() => {
            lightboxCopyTimer = 0;
            if (lightboxCopy) {
              lightboxCopy.textContent = "复制";
              if (lightboxCopy.classList) lightboxCopy.classList.remove("is-done");
            }
          }, 1500);
        });
      }
    }

    function collectKnownWorkersMap(model, focusPen) {
      const map = new Map();
      const addRec = (w, fallbackStatus) => {
        if (!w) return;
        if (typeof w === "string") {
          const name = w.trim();
          if (!name || name === "router" || map.has(name)) return;
          map.set(name, { name, label: name, status: fallbackStatus || "ended", ended: true, paneId: "" });
          return;
        }
        const name = String(w.name || "").trim();
        if (!name || name === "router") return;
        const ended = Boolean(w.ended || w.isEnded || w.state === "barn");
        const rec = {
          name,
          label: String(w.label || name).trim() || name,
          status: w.status || w.state || fallbackStatus || "idle",
          state: w.state || "",
          ended,
          paneId: String(w.paneId || w.pane_id || "").trim(),
        };
        const prev = map.get(name);
        if (!prev || (prev.ended && !rec.ended)) {
          map.set(name, rec);
        }
      };
      if (model) {
        for (const a of (Array.isArray(model.liveAgents) ? model.liveAgents : [])) addRec(a);
        for (const a of (Array.isArray(model.barnAgents) ? model.barnAgents : [])) addRec(a, "ended");
        for (const p of (Array.isArray(model.allPens) ? model.allPens : [])) {
          if (!p) continue;
          for (const a of (Array.isArray(p.agents) ? p.agents : [])) addRec(a);
          for (const a of (Array.isArray(p.topicBarnAgents) ? p.topicBarnAgents : [])) addRec(a, "ended");
          for (const wn of (Array.isArray(p.workerNames) ? p.workerNames : [])) addRec(wn, "ended");
        }
      }
      if (focusPen) {
        for (const a of (Array.isArray(focusPen.agents) ? focusPen.agents : [])) addRec(a);
        for (const a of (Array.isArray(focusPen.topicBarnAgents) ? focusPen.topicBarnAgents : [])) addRec(a, "ended");
        for (const wn of (Array.isArray(focusPen.workerNames) ? focusPen.workerNames : [])) addRec(wn, "ended");
      }
      return map;
    }

    function findEntryForCite(model, focusPen, eid) {
      if (!eid) return null;
      const scan = (list) => {
        if (!Array.isArray(list)) return null;
        for (let i = list.length - 1; i >= 0; i--) {
          const item = list[i];
          if (item && String(item.id || "").trim() === eid) return item;
        }
        return null;
      };
      if (focusPen) {
        const hit = scan(focusPen.entries);
        if (hit) return { entry: hit, penKey: focusPen.key || "" };
      }
      if (model && Array.isArray(model.allPens)) {
        for (const p of model.allPens) {
          if (!p || (focusPen && p.key === focusPen.key)) continue;
          const hit = scan(p.entries);
          if (hit) return { entry: hit, penKey: p.key || "" };
        }
      }
      return null;
    }

    function resolveCiteMeta(model, focusPen, eid, labelRaw) {
      const hit = findEntryForCite(model, focusPen, eid);
      const entry = hit ? hit.entry : null;
      const s = global.ColliePastureStore;
      const isPending = Boolean(
        model && Array.isArray(model.attentionCards) &&
        model.attentionCards.some((c) => String(c?.entryId || c?.entry_id || c?.id || "").trim() === eid)
      );
      const when = entry && entry.at && s && typeof s.formatDuration === "function"
        ? `${s.formatDuration(entry.at)}前`
        : "";
      const summary = entry && entry.text
        ? String(entry.text).replace(/```[\s\S]*?```/g, " ").replace(/[*`~#>]+/g, "").replace(/\s+/g, " ").trim().slice(0, 48)
        : "";
      const tip = [when, summary].filter(Boolean).join(" · ") || "跳转到历史消息";
      const aria = isPending
        ? `${labelRaw}（待拍板），跳转到历史消息`
        : `${labelRaw}，跳转到历史消息`;
      return { tip, aria, isPending };
    }

    function syncWorkerChipsInDom(rootEl, model, focusPen) {
      const mdMod = global.ColliePastureMarkdown;
      if (!rootEl || typeof rootEl.querySelectorAll !== "function" || !mdMod || typeof mdMod.normalizeWorkerChipStatus !== "function") {
        return;
      }
      const chips = rootEl.querySelectorAll("a.md-worker-chip[data-open-worker]");
      if (!chips || !chips.length) return;
      const workers = collectKnownWorkersMap(model, focusPen);
      for (const chip of chips) {
        const wName = (chip.dataset && chip.dataset.openWorker) || (typeof chip.getAttribute === "function" ? chip.getAttribute("data-open-worker") : "") || "";
        const rec = workers.get(wName);
        if (!rec) continue;
        const nextStatus = mdMod.normalizeWorkerChipStatus(rec);
        if (chip.dataset) chip.dataset.workerStatus = nextStatus;
        else if (typeof chip.setAttribute === "function") chip.setAttribute("data-worker-status", nextStatus);
      }
    }

    function renderRichText(container, text, files, extraOpts) {
      const mdMod = global.ColliePastureMarkdown;
      if (mdMod && typeof mdMod.renderMarkdownInto === "function") {
        const o = extraOpts || {};
        const allowLocalMedia = o.allowLocalMedia !== false;
        const curModel = (store && typeof store.getModel === "function") ? store.getModel() : null;
        const focusPen = o.pen || null;
        const workers = collectKnownWorkersMap(curModel, focusPen);
        mdMod.renderMarkdownInto(container, text, {
          files: allowLocalMedia ? files : undefined,
          allowLocalMedia,
          workers,
          resolveCite: (eid, labelRaw) => resolveCiteMeta(curModel, focusPen, eid, labelRaw),
          onOpenWorker: (workerName) => {
            if (penDomState && typeof penDomState.openWorkerByName === "function" && penDomState.openWorkerByName(workerName)) {
              return;
            }
            open("agent", workerName);
          },
          onCiteClick: (eid) => {
            if (penDomState && penDomState.feed && typeof penDomState.feed.querySelectorAll === "function") {
              const target = Array.from(penDomState.feed.querySelectorAll(".chat-msg[data-entry-id]")).find(
                (n) => n.dataset && n.dataset.entryId === eid
              );
              if (target && typeof target.scrollIntoView === "function") {
                target.scrollIntoView({ behavior: "smooth", block: "center" });
                pulseLocateTarget(target, "msg-locate-pulse");
                return;
              }
            }
            const latestM = (store && typeof store.getModel === "function") ? store.getModel() : curModel;
            const found = findEntryForCite(latestM, focusPen, eid);
            if (found && found.penKey) {
              open("topic", found.penKey, { locateEntryId: eid });
            }
          },
          fetchImageBlobUrl: allowLocalMedia ? ((p) => actions.fetchImageBlobUrl(p)) : undefined,
          onOpenImage: allowLocalMedia ? ((url, name) => openLightbox(url, name)) : undefined,
          onOpenSvg: (svgEl, name) => openSvgLightbox(svgEl, name),
          onOpenFile: allowLocalMedia ? ((filePath, fileOpts) => openFilePreview(filePath, fileOpts)) : undefined,
          onMediaLoaded: () => {
            if (currentView && (currentView.type === "topic" || currentView.type === "pen")) {
              reposition();
              if (penDomState && penDomState.stickToBottom) {
                scrollBodyToBottom({ settle: true });
              }
            } else if (currentView && (currentView.type === "pending" || currentView.type === "peer")) {
              reposition();
            }
          },
        });
      } else {
        container.textContent = String(text || "");
      }
    }

    function closePaneStream() {
      if (paneEs) {
        try { paneEs.close(); } catch (_) {}
        paneEs = null;
      }
    }

    function cleanupBarnSearch() {
      if (barnHistorySearch) {
        try { barnHistorySearch.cancel({ silent: true }); } catch (_) {}
        barnHistorySearch = null;
      }
    }

    function reposition(opts) {
      if (!currentView || !root) return;
      const cfg = opts || {};
      if (cfg.resetCustomPosition) {
        resetCustomPosition();
      }
      const { pRect, viewW, viewH } = getStageMetrics();
      if (!cfg.skipWidthSync && !activeResize) {
        applyPopoverWidth({ animate: false });
      }
      if (currentView.type === "whistle") {
        const isSpawn = (currentView.opts && currentView.opts.tab) === "spawn";
        let footReserve = 0;
        if (typeof document !== "undefined" && typeof document.querySelector === "function") {
          const footBar = document.querySelector(".foot-float");
          if (footBar && typeof footBar.getBoundingClientRect === "function") {
            const fr = footBar.getBoundingClientRect();
            if (fr && fr.height > 0 && pRect && Number.isFinite(pRect.bottom) && Number.isFinite(fr.top)) {
              footReserve = Math.max(0, pRect.bottom - fr.top);
            }
          }
        }
        const popHMeasured = root.offsetHeight || (isSpawn ? 360 : 108);
        const wPos = computeWhistleBottomCenterPosition({
          popH: popHMeasured,
          viewW,
          viewH,
          footHeight: footReserve,
          maxWidth: isSpawn ? WHISTLE_SPAWN_MAX_WIDTH : WHISTLE_POPOVER_MAX_WIDTH,
        });
        appliedWidthPx = wPos.width;
        root.dataset.placement = wPos.placement;
        root.style.width = `${wPos.width}px`;
        root.style.left = `${wPos.left}px`;
        root.style.top = "auto";
        root.style.bottom = `calc(${wPos.bottomOffset}px + env(safe-area-inset-bottom, 0px))`;
        root.style.maxHeight = `min(${wPos.maxHeight}px, calc(100% - ${wPos.topSafe + wPos.bottomOffset}px - env(safe-area-inset-bottom, 0px)))`;
        if (arrowEl) {
          arrowEl.style.top = "";
          arrowEl.style.left = "";
        }
        syncMinimapDimming(wPos.left, wPos.top, wPos.width, Math.min(popHMeasured, wPos.maxHeight));
        return;
      }

      root.style.bottom = "";
      root.style.maxHeight = "";
      const popW = appliedWidthPx || root.offsetWidth || Math.min(POPOVER_DEFAULT_WIDTH, viewW - 24);
      const popH = root.offsetHeight || Math.min(420, viewH - 120);

      if (customPosition) {
        const clamped = clampPopoverPosition({
          left: customPosition.left,
          top: customPosition.top,
          popW,
          popH,
          viewW,
          viewH,
        });
        customPosition = { left: clamped.left, top: clamped.top };
        root.dataset.placement = "center";
        root.style.left = `${clamped.left}px`;
        root.style.top = `${clamped.top}px`;
        if (arrowEl) {
          arrowEl.style.top = "";
          arrowEl.style.left = "";
        }
        syncMinimapDimming(clamped.left, clamped.top, popW, popH);
        if (penDomState && typeof penDomState.syncPendingFloatBar === "function") {
          penDomState.syncPendingFloatBar();
        }
        return;
      }

      const anchor = currentAnchor || { x: viewW * 0.5, y: viewH * 0.45 };

      const pos = computePopoverPosition({
        anchorX: anchor.x,
        anchorY: anchor.y,
        anchorBox: currentAnchorBox,
        anchorClearance: currentClearance,
        popW,
        popH,
        viewW,
        viewH,
      });

      // Avoid bottom-right minimap when visible (nudge upward if room, else softly dim minimap)
      const minimapWrap = typeof document !== "undefined" ? document.getElementById("minimap-wrap") : null;
      let finalTop = pos.top;
      let overlapsMini = false;
      if (minimapWrap && minimapWrap.classList.contains("visible")) {
        const mr = minimapWrap.getBoundingClientRect();
        const miniLeft = mr.left - pRect.left;
        const miniTop = mr.top - pRect.top;
        const miniRight = mr.right - pRect.left;
        const miniBottom = mr.bottom - pRect.top;
        const hitsMini = (t) => !(pos.left + popW <= miniLeft - 6 || pos.left >= miniRight + 6 || t + popH <= miniTop - 6 || t >= miniBottom + 6);
        if (hitsMini(finalTop)) {
          const nudgedTop = Math.max(54, miniTop - popH - 10);
          if (!hitsMini(nudgedTop)) {
            finalTop = Math.round(nudgedTop);
          } else {
            overlapsMini = true;
          }
        }
        minimapWrap.classList.toggle("dimmed", overlapsMini);
      } else if (minimapWrap) {
        minimapWrap.classList.remove("dimmed");
      }

      root.dataset.placement = pos.placement;
      root.style.left = `${pos.left}px`;
      root.style.top = `${finalTop}px`;

      if (arrowEl) {
        arrowEl.style.top = "";
        arrowEl.style.left = "";
        if (pos.placement === "right" || pos.placement === "left") {
          const adjArrowY = Math.round(Math.max(18, Math.min(Math.max(18, popH - 30), anchor.y - finalTop - 6)));
          arrowEl.style.top = `${adjArrowY}px`;
        } else if (pos.placement === "top" || pos.placement === "bottom") {
          arrowEl.style.left = `${pos.arrowX}px`;
        }
      }
      if (penDomState && typeof penDomState.syncPendingFloatBar === "function") {
        penDomState.syncPendingFloatBar();
      }
    }

    function cancelWhistleAutoJump(reason) {
      if (store && typeof store.cancelWhistleAutoJump === "function") {
        return Boolean(store.cancelWhistleAutoJump(reason));
      }
      return false;
    }

    function canExecuteWhistleAutoJump(pending, model) {
      if (!pending || !model) return { ok: false, cancel: false };
      if (!currentView || currentView.type !== "whistle") return { ok: false, cancel: true };
      if (!whistleDomState || (pending.modeTab && whistleDomState.modeTab !== pending.modeTab)) {
        return { ok: false, cancel: true };
      }
      const curText = String(whistleDomState.taskArea?.value || "").trim();
      const curFiles = Array.isArray(whistleDomState.pendingWhistleFiles) ? whistleDomState.pendingWhistleFiles.length : 0;
      if (curText !== "" || curFiles > 0) {
        return { ok: false, cancel: true };
      }
      const targetKey = String(pending.resolvedTopicKey || "").trim();
      if (!targetKey) return { ok: false, cancel: false };
      if (!resolvePenForView(model, targetKey, null)) {
        return { ok: false, cancel: false };
      }
      return { ok: true, cancel: false, targetKey };
    }

    function tryCompleteWhistleAutoJump(model) {
      if (!store || typeof store.getPendingWhistleAutoJump !== "function") return false;
      const pending = store.getPendingWhistleAutoJump();
      if (!pending) return false;
      const check = canExecuteWhistleAutoJump(pending, model);
      if (!check.ok) {
        if (check.cancel) cancelWhistleAutoJump("guard-blocked");
        return false;
      }
      if (typeof store.consumePendingWhistleAutoJump === "function") {
        const consumed = store.consumePendingWhistleAutoJump(pending.id);
        if (!consumed) return false;
      } else {
        cancelWhistleAutoJump("consumed");
      }
      if (typeof onFlyToTopic === "function") {
        onFlyToTopic(check.targetKey);
      } else {
        open("topic", check.targetKey);
      }
      return true;
    }

    let stageFlyTimer = null;
    function cancelStageFlyIn() {
      if (stageFlyTimer) {
        clearTimeout(stageFlyTimer);
        stageFlyTimer = null;
      }
      if (root && root.classList) root.classList.remove("is-stage-flying");
      if (root && root.style) {
        root.style.transition = "";
        root.style.transform = "";
        root.style.opacity = "";
        root.style.transformOrigin = "";
      }
    }

    function playStageFlyIn(sourceRect) {
      cancelStageFlyIn();
      if (!sourceRect || !root || typeof root.getBoundingClientRect !== "function") return;
      if (typeof document !== "undefined" && document.documentElement && document.documentElement.dataset && document.documentElement.dataset.ecoMode === "1") {
        return;
      }
      if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
        try {
          if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
        } catch (_) {}
      }
      const dest = root.getBoundingClientRect();
      if (!dest || dest.width <= 0 || dest.height <= 0 || !sourceRect.width || !sourceRect.height) return;
      const dx = (sourceRect.left + sourceRect.width * 0.5) - (dest.left + dest.width * 0.5);
      const dy = (sourceRect.top + sourceRect.height * 0.5) - (dest.top + dest.height * 0.5);
      const sx = Math.max(0.28, Math.min(0.85, sourceRect.width / dest.width));
      const sy = Math.max(0.18, Math.min(0.85, sourceRect.height / dest.height));

      root.classList.add("is-stage-flying");
      root.style.transformOrigin = "center center";
      root.style.transition = "none";
      root.style.transform = `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0) scale(${sx.toFixed(3)}, ${sy.toFixed(3)})`;
      root.style.opacity = "0.72";
      // Force layout flush so the transition starts cleanly from the source thumbnail rect
      void root.offsetWidth;
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => {
          if (!root.classList.contains("is-stage-flying")) return;
          root.style.transition = "transform 260ms cubic-bezier(0.2, 0.9, 0.25, 1), opacity 200ms ease";
          root.style.transform = "translate3d(0, 0, 0) scale(1, 1)";
          root.style.opacity = "1";
        });
      }
      stageFlyTimer = setTimeout(() => {
        cancelStageFlyIn();
      }, 310);
    }

    function close() {
      cancelStageFlyIn();
      // Fallback read-cursor sync for all messages already displayed while the topic drawer was open
      flushOpenTopicReadSync();
      cancelWhistleAutoJump("close");
      if (whistleDomState && whistleDomState.dispatchBar) whistleDomState.dispatchBar.destroy();
      whistleDomState = null;
      locateEntrySeq += 1;
      endResizeDrag(false);
      endPopoverDrag(false);
      resetCustomPosition();
      closePaneStream();
      cleanupBarnSearch();
      selQuoteDismissedKey = "";
      hideSelectionQuoteAll();
      clearReplyQuote({ reposition: false });
      currentView = null;
      lastRenderedViewSig = "";
      if (penDomState && typeof penDomState.cleanupPendingFloat === "function") {
        penDomState.cleanupPendingFloat();
      }
      if (penDomState && penDomState.dispatchBar) penDomState.dispatchBar.destroy();
      penDomState = null;
      peerDmState = null;
      openInlineDecisionId = null;
      if (!isPinnedInstance) {
        if (store && typeof store.setOpenTopicKey === "function") {
          store.setOpenTopicKey("");
        }
      }
      root.classList.remove("open", "popover-width-anim", "resizing", "popover-whistle", "popover-whistle-say");
      root.style.bottom = "";
      root.style.maxHeight = "";
      root.setAttribute("aria-hidden", "true");
      syncPinButton(false, false);
      clearAgentsSlot();
      footEl.classList.add("hidden");
      footEl.replaceChildren();
      const minimapWrap = typeof document !== "undefined" ? document.getElementById("minimap-wrap") : null;
      if (minimapWrap) minimapWrap.classList.remove("dimmed");
      if (isPinnedInstance && typeof _onRequestClose === "function") {
        _onRequestClose();
      } else {
        if (onClose) onClose();
        notifyDrawerStateChange();
      }
    }

    // ---- Multi-Open Pinned Drawers Manager (owned strictly by primary drawer instance) ----
    const pinnedDrawers = isPinnedInstance ? null : new Map(); // topicKey -> { key, root, instance, slotIdx }
    // Keep all drawers strictly within 40..47 so they never occlude overlays/modals
    // (.weather-popover=48, .topic-context-menu=52, .toast=65, .sel-quote-pop=75, .pasture-search=76, .lightbox/.settings-backdrop=80).
    const DRAWER_Z_BASE = 40;
    const DRAWER_Z_MAX = 47;
    let zCounter = DRAWER_Z_BASE;
    let focusedPinnedKey = "";

    function getActiveDrawerRoots(includeRoot) {
      const roots = [];
      const seen = new Set();
      const pushRoot = (r) => {
        if (r && r.style && !seen.has(r)) {
          seen.add(r);
          roots.push(r);
        }
      };
      if (root && root.style && (currentView || (root.classList && root.classList.contains("open")) || includeRoot === root)) {
        pushRoot(root);
      }
      if (pinnedDrawers) {
        for (const item of pinnedDrawers.values()) {
          if (item && item.root) pushRoot(item.root);
        }
      }
      if (includeRoot) pushRoot(includeRoot);
      return roots;
    }

    function parseDrawerZ(r) {
      const n = Number.parseInt(r && r.style ? r.style.zIndex || "" : "", 10);
      return Number.isFinite(n) ? n : DRAWER_Z_BASE;
    }

    function bumpDrawerZ(targetRoot) {
      if (!targetRoot || !targetRoot.style) return;
      const activeRoots = getActiveDrawerRoots(targetRoot);
      const curTargetZ = Number.parseInt(targetRoot.style.zIndex || "", 10);
      const others = activeRoots.filter((r) => r !== targetRoot);

      // Skip bumping when targetRoot already has an in-band z-index strictly above every other active drawer.
      if (
        Number.isFinite(curTargetZ)
        && curTargetZ >= DRAWER_Z_BASE
        && curTargetZ <= DRAWER_Z_MAX
        && others.every((r) => parseDrawerZ(r) < curTargetZ)
      ) {
        if (curTargetZ > zCounter) zCounter = curTargetZ;
        return;
      }

      // Rebase active drawer roots back to DRAWER_Z_BASE.. whenever zCounter reaches the upper bound,
      // preserving relative z-order among other drawers and placing targetRoot strictly on top.
      if (zCounter >= DRAWER_Z_MAX) {
        const sortedOthers = others
          .map((r, idx) => ({ r, z: parseDrawerZ(r), idx }))
          .sort((a, b) => (a.z - b.z) || (a.idx - b.idx));
        let nextZ = DRAWER_Z_BASE;
        for (const item of sortedOthers) {
          const clamped = Math.min(nextZ, DRAWER_Z_MAX - 1);
          item.r.style.zIndex = String(clamped);
          nextZ = clamped + 1;
        }
        const targetZ = Math.min(nextZ, DRAWER_Z_MAX);
        targetRoot.style.zIndex = String(targetZ);
        zCounter = targetZ;
        return;
      }

      zCounter += 1;
      targetRoot.style.zIndex = String(zCounter);
    }

    function getDraftSnapshot() {
      const text = penDomState && penDomState.replyInput ? String(penDomState.replyInput.value || "") : "";
      const quote = activeReplyQuote ? { ...activeReplyQuote } : null;
      return { text, quote };
    }

    function applyDraftSnapshot(snap) {
      if (!snap || typeof snap !== "object") return;
      if (snap.text && penDomState && penDomState.replyInput) {
        penDomState.replyInput.value = snap.text;
        if (typeof penDomState.syncTopicSuggestUI === "function") penDomState.syncTopicSuggestUI();
      }
      if (snap.quote && snap.quote.entry) {
        setReplyQuote({
          entryId: snap.quote.entry,
          role: snap.quote.role,
          who: snap.quote.who,
          text: snap.quote.text,
          excerpt: snap.quote.excerpt ? snap.quote.text : false,
          topic: snap.quote.topic,
        }, { focus: false });
      }
    }

    function setFixedPosition(left, top) {
      customPosition = { left: Number(left) || 12, top: Number(top) || 58 };
      reposition({ skipWidthSync: false });
    }

    function pulseFocusHighlight(opts) {
      if (root && root.classList) {
        root.classList.remove("popover-focus-pulse");
        root.classList.add("popover-focus-pulse");
        setTimeout(() => {
          if (root && root.classList) root.classList.remove("popover-focus-pulse");
        }, 460);
      }
      if (!opts || opts.focusInput !== false) {
        focusTopicReplyInput();
      }
    }

    function buildPinnedPopoverDom(topicKey) {
      const pRoot = el("div", "popover is-pinned");
      pRoot.setAttribute("role", "dialog");
      pRoot.setAttribute("aria-label", `固定话题抽屉：${topicKey}`);
      pRoot.setAttribute("aria-hidden", "true");
      if (pRoot.dataset) pRoot.dataset.pinnedTopic = topicKey;

      const pArrow = el("div", "popover-arrow");
      pArrow.setAttribute("aria-hidden", "true");

      const pHead = el("div", "popover-head");
      const pTitleWrap = el("div", "popover-title-wrap");
      const pTitle = el("h2", "popover-title", "详情");
      const pSub = el("div", "popover-sub");
      pTitleWrap.append(pTitle, pSub);

      const pActions = el("div", "popover-actions");
      const pExtra = el("span", "popover-head-extra");

      const pPin = el("button", "popover-pin is-pinned");
      pPin.type = "button";
      pPin.setAttribute("aria-label", "取消固定抽屉");
      pPin.setAttribute("aria-pressed", "true");
      pPin.title = "取消固定抽屉（恢复单抽屉模式）";
      const makePinSvg = (cls, filled) => {
        const s = document.createElementNS(SVG_NS, "svg");
        s.setAttribute("class", cls);
        s.setAttribute("width", "13");
        s.setAttribute("height", "13");
        s.setAttribute("viewBox", "0 0 24 24");
        s.setAttribute("fill", filled ? "currentColor" : "none");
        s.setAttribute("stroke", "currentColor");
        s.setAttribute("stroke-width", filled ? "1.8" : "2");
        s.setAttribute("stroke-linecap", "round");
        s.setAttribute("stroke-linejoin", "round");
        s.setAttribute("aria-hidden", "true");
        const p1 = document.createElementNS(SVG_NS, "path");
        p1.setAttribute("d", "M12 17v5");
        if (filled) p1.setAttribute("fill", "none");
        const p2 = document.createElementNS(SVG_NS, "path");
        p2.setAttribute("d", "M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z");
        s.append(p1, p2);
        return s;
      };
      pPin.append(makePinSvg("popover-pin-icon-off hidden", false), makePinSvg("popover-pin-icon-on", true));

      const pWide = el("button", "popover-widen hidden");
      pWide.type = "button";
      pWide.setAttribute("aria-label", "加宽显示");
      pWide.setAttribute("aria-pressed", "false");
      pWide.textContent = "↔";

      const pClose = el("button", "popover-close", "×");
      pClose.type = "button";
      pClose.setAttribute("aria-label", "关闭固定抽屉");
      pClose.title = "关闭抽屉";

      pActions.append(pExtra, pPin, pWide, pClose);
      pHead.append(pTitleWrap, pActions);

      const pAgents = el("div", "popover-agents hidden");
      pAgents.hidden = true;
      pAgents.setAttribute("aria-label", "话题关联 Agent");

      const pBody = el("div", "popover-body");
      const pFoot = el("div", "popover-foot hidden");

      const pResL = el("div", "popover-resize-handle popover-resize-left hidden");
      if (pResL.dataset) pResL.dataset.resizeEdge = "left";
      const pResR = el("div", "popover-resize-handle popover-resize-right hidden");
      if (pResR.dataset) pResR.dataset.resizeEdge = "right";

      pRoot.append(pArrow, pHead, pAgents, pBody, pFoot, pResL, pResR);
      const container = (root && root.parentElement) || (root && root.parentNode) || (typeof document !== "undefined" ? document.body : null);
      if (container && typeof container.appendChild === "function") {
        container.appendChild(pRoot);
      }
      return { pRoot, pArrow, pHead, pTitle, pSub, pExtra, pPin, pWide, pClose, pAgents, pBody, pFoot };
    }

    function layoutPinnedDrawers() {
      if (isPinnedInstance || !pinnedDrawers || pinnedDrawers.size === 0) return;
      const { viewW, viewH } = getStageMetrics();
      const entries = Array.from(pinnedDrawers.values());
      const total = entries.length;
      const bounds = getPopoverWidthBounds(viewW);
      const defaultW = Math.min(bounds.defaultW, Math.max(300, Math.floor((viewW - 24 - (total - 1) * 12) / total)));
      entries.forEach((item, idx) => {
        item.slotIdx = idx;
        const wasDragged = Boolean(item.root && item.root.dataset && item.root.dataset.dragged === "1");
        if (wasDragged) {
          item.instance.reposition();
          return;
        }
        const popW = item.root?.offsetWidth || defaultW || POPOVER_DEFAULT_WIDTH;
        const popH = item.root?.offsetHeight || Math.min(520, viewH - 120);
        const pos = computePinnedDrawerPosition({
          slotIdx: idx,
          totalPinned: total,
          popW,
          popH,
          viewW,
          viewH,
        });
        item.instance.setFixedPosition(pos.left, pos.top);
      });
    }

    function focusPinnedDrawer(topicKey, opts) {
      if (isPinnedInstance || !pinnedDrawers || !pinnedDrawers.has(topicKey)) return false;
      const item = pinnedDrawers.get(topicKey);
      focusedPinnedKey = topicKey;
      bumpDrawerZ(item.root);
      if (opts && opts.pulse) {
        item.instance.pulseFocusHighlight({ focusInput: opts.focusInput !== false });
      } else if (opts && opts.focusInput) {
        item.instance.focusReplyInput();
      }
      notifyDrawerStateChange();
      return true;
    }

    function destroyPinnedEntry(topicKey, opts) {
      if (isPinnedInstance || !pinnedDrawers || !pinnedDrawers.has(topicKey)) return null;
      const item = pinnedDrawers.get(topicKey);
      const draft = opts && opts.captureDraft ? item.instance.getDraftSnapshot() : null;
      pinnedDrawers.delete(topicKey);
      if (focusedPinnedKey === topicKey) {
        const remaining = Array.from(pinnedDrawers.keys());
        focusedPinnedKey = remaining.length ? remaining[remaining.length - 1] : "";
      }
      if (!opts || !opts.alreadyClosed) {
        item.closingSelf = true;
        try { item.instance.close(); } catch (_) {}
      }
      if (item.instance && typeof item.instance.destroy === "function") {
        try { item.instance.destroy(); } catch (_) {}
      }
      if (item.root && typeof item.root.remove === "function") {
        item.root.remove();
      }
      layoutPinnedDrawers();
      notifyDrawerStateChange();
      return draft;
    }

    function closePinnedTopic(topicKey) {
      if (isPinnedInstance || !pinnedDrawers || !pinnedDrawers.has(topicKey)) return false;
      destroyPinnedEntry(topicKey, { captureDraft: false, alreadyClosed: false });
      return true;
    }

    function unpinTopic(topicKey) {
      if (isPinnedInstance || !pinnedDrawers || !pinnedDrawers.has(topicKey)) return false;
      const draft = destroyPinnedEntry(topicKey, { captureDraft: true, alreadyClosed: false });
      if (!currentView) {
        open("topic", topicKey, { autoFocus: true });
        if (draft) applyDraftSnapshot(draft);
      }
      if (toast) toast(`已取消固定「${topicKey}」`);
      return true;
    }

    function migratePinnedTopicKey(oldKey, newKey) {
      if (isPinnedInstance || !pinnedDrawers || !oldKey || !newKey || oldKey === newKey) return;
      const item = pinnedDrawers.get(oldKey);
      if (!item) return;
      pinnedDrawers.delete(oldKey);
      item.key = newKey;
      if (item.root && item.root.dataset) item.root.dataset.pinnedTopic = newKey;
      pinnedDrawers.set(newKey, item);
      if (focusedPinnedKey === oldKey) focusedPinnedKey = newKey;
    }

    function pinCurrentTopic() {
      if (isPinnedInstance || !pinnedDrawers) return false;
      if (!currentView || (currentView.type !== "topic" && currentView.type !== "pen") || !currentView.id) {
        return false;
      }
      const topicKey = String(currentView.id);
      if (pinnedDrawers.has(topicKey)) {
        close();
        focusPinnedDrawer(topicKey, { pulse: true, focusInput: true });
        return true;
      }
      const { viewW } = getStageMetrics();
      const maxPinned = resolveMaxPinnedDrawers(viewW);
      if (pinnedDrawers.size >= maxPinned) {
        if (toast) toast(`当前画幅最多同时固定 ${maxPinned} 个抽屉，请先取消固定或关闭一个`, true);
        return false;
      }
      const draft = getDraftSnapshot();
      const openOptsCopy = currentView.opts ? { ...currentView.opts } : {};
      close();

      const dom = buildPinnedPopoverDom(topicKey);
      const entryRef = { key: topicKey, root: dom.pRoot, instance: null, slotIdx: pinnedDrawers.size, closingSelf: false };
      const childInstance = createDrawer({
        ...primaryDrawerOpts,
        root: dom.pRoot,
        headEl: dom.pHead,
        arrowEl: dom.pArrow,
        titleEl: dom.pTitle,
        subEl: dom.pSub,
        extraEl: dom.pExtra,
        agentsEl: dom.pAgents,
        bodyEl: dom.pBody,
        footEl: dom.pFoot,
        pinBtn: dom.pPin,
        widenBtn: dom.pWide,
        closeBtn: dom.pClose,
        _isPinnedInstance: true,
        _onRequestUnpin: () => unpinTopic(entryRef.key),
        _onRequestClose: () => {
          if (entryRef.closingSelf) return;
          destroyPinnedEntry(entryRef.key, { captureDraft: false, alreadyClosed: true });
        },
        _onFocus: () => {
          focusedPinnedKey = entryRef.key;
          bumpDrawerZ(dom.pRoot);
          notifyDrawerStateChange();
        },
        _onTopicRenamed: (oldK, newK) => migratePinnedTopicKey(oldK, newK),
        _onOpenLightbox: (src, name) => openLightbox(src, name),
        _onOpenSvgLightbox: (svgEl, name) => openSvgLightbox(svgEl, name),
        _onOpenFilePreview: (filePath, fileOpts) => openFilePreview(filePath, fileOpts),
      });
      entryRef.instance = childInstance;
      pinnedDrawers.set(topicKey, entryRef);
      childInstance.open("topic", topicKey, { ...openOptsCopy, autoFocus: true });
      if (draft) childInstance.applyDraftSnapshot(draft);
      layoutPinnedDrawers();
      focusPinnedDrawer(topicKey, { pulse: false, focusInput: true });
      if (toast) toast(`已固定「${topicKey}」抽屉，可继续打开其他话题并排查看`);
      notifyDrawerStateChange();
      return true;
    }

    function pinTopic(topicKey, opts) {
      if (isPinnedInstance || !pinnedDrawers) return false;
      const k = String(topicKey || "").trim();
      if (!k) return false;
      if (pinnedDrawers.has(k)) {
        focusPinnedDrawer(k, { pulse: true, focusInput: !(opts && opts.autoFocus === false) });
        return true;
      }
      if (currentView && (currentView.type === "topic" || currentView.type === "pen") && currentView.id === k) {
        return pinCurrentTopic();
      }
      const { viewW } = getStageMetrics();
      const maxPinned = resolveMaxPinnedDrawers(viewW);
      if (pinnedDrawers.size >= maxPinned) {
        if (toast) toast(`当前画幅最多同时固定 ${maxPinned} 个抽屉，请先取消固定或关闭一个`, true);
        return false;
      }
      const dom = buildPinnedPopoverDom(k);
      const entryRef = { key: k, root: dom.pRoot, instance: null, slotIdx: pinnedDrawers.size, closingSelf: false };
      const childInstance = createDrawer({
        ...primaryDrawerOpts,
        root: dom.pRoot,
        headEl: dom.pHead,
        arrowEl: dom.pArrow,
        titleEl: dom.pTitle,
        subEl: dom.pSub,
        extraEl: dom.pExtra,
        agentsEl: dom.pAgents,
        bodyEl: dom.pBody,
        footEl: dom.pFoot,
        pinBtn: dom.pPin,
        widenBtn: dom.pWide,
        closeBtn: dom.pClose,
        _isPinnedInstance: true,
        _onRequestUnpin: () => unpinTopic(entryRef.key),
        _onRequestClose: () => {
          if (entryRef.closingSelf) return;
          destroyPinnedEntry(entryRef.key, { captureDraft: false, alreadyClosed: true });
        },
        _onFocus: () => {
          focusedPinnedKey = entryRef.key;
          bumpDrawerZ(dom.pRoot);
          notifyDrawerStateChange();
        },
        _onTopicRenamed: (oldK, newK) => migratePinnedTopicKey(oldK, newK),
        _onOpenLightbox: (src, name) => openLightbox(src, name),
        _onOpenSvgLightbox: (svgEl, name) => openSvgLightbox(svgEl, name),
        _onOpenFilePreview: (filePath, fileOpts) => openFilePreview(filePath, fileOpts),
      });
      entryRef.instance = childInstance;
      pinnedDrawers.set(k, entryRef);
      childInstance.open("topic", k, { ...(opts || {}), autoFocus: !(opts && opts.autoFocus === false) });
      layoutPinnedDrawers();
      focusPinnedDrawer(k, { pulse: false, focusInput: !(opts && opts.autoFocus === false) });
      if (toast) toast(`已固定「${k}」抽屉，可继续打开其他话题并排查看`);
      notifyDrawerStateChange();
      return true;
    }

    if (closeBtn && typeof closeBtn.addEventListener === "function") {
      closeBtn.addEventListener("click", close);
    }
    if (typeof window !== "undefined") {
      addDrawerListener(window, "resize", () => {
        reposition();
        if (!isPinnedInstance) layoutPinnedDrawers();
      });
    }

    function setHeader(title, sub, extraNode, iconName) {
      titleEl.replaceChildren();
      if (iconName) titleEl.append(svgIcon(iconName, 15));
      titleEl.append(document.createTextNode(String(title || "")));
      subEl.textContent = sub || "";
      extraEl.replaceChildren();
      if (extraNode) extraEl.appendChild(extraNode);
    }

    function focusTopicReplyInput() {
      if (!currentView || (currentView.type !== "topic" && currentView.type !== "pen")) return false;
      if (activeDrag || activeResize) return false;
      const input = penDomState && penDomState.replyInput;
      if (!input || input.disabled || typeof input.focus !== "function") return false;
      try {
        input.focus({ preventScroll: true });
      } catch (_) {
        input.focus();
      }
      return true;
    }

    function open(type, id, opts) {
      // If opening a topic that is already open in a pinned drawer, focus & highlight it instead of duplicating!
      if (!isPinnedInstance && pinnedDrawers && (type === "topic" || type === "pen") && id && pinnedDrawers.has(id)) {
        const pinnedItem = pinnedDrawers.get(id);
        focusPinnedDrawer(id, { pulse: true, focusInput: !(opts && opts.autoFocus === false) });
        const locId = String((opts && opts.locateEntryId) || "").trim();
        if (locId && pinnedItem && pinnedItem.instance) {
          if (typeof pinnedItem.instance.locateTopicEntry === "function") {
            pinnedItem.instance.locateTopicEntry(id, locId, opts && opts.locateFallbackEntry);
          } else if (typeof pinnedItem.instance.locateEntry === "function") {
            pinnedItem.instance.locateEntry(locId, { fallbackEntry: opts && opts.locateFallbackEntry });
          }
        }
        return;
      }
      if (!isPinnedInstance) {
        focusedPinnedKey = "";
        bumpDrawerZ(root);
      }
      // Flush read-cursor of any previously open topic drawer before switching views
      flushOpenTopicReadSync();
      cancelWhistleAutoJump("open");
      if (whistleDomState && whistleDomState.dispatchBar) whistleDomState.dispatchBar.destroy();
      whistleDomState = null;
      endResizeDrag(false);
      endPopoverDrag(false);
      resetCustomPosition();
      closePaneStream();
      cleanupBarnSearch();
      selQuoteDismissedKey = "";
      hideSelectionQuoteAll();
      clearReplyQuote({ reposition: false });
      lastRenderedViewSig = "";
      if (penDomState && typeof penDomState.cleanupPendingFloat === "function") {
        penDomState.cleanupPendingFloat();
      }
      if (penDomState && penDomState.dispatchBar) penDomState.dispatchBar.destroy();
      penDomState = null;
      peerDmState = null;
      openInlineDecisionId = null;
      const nextOpts = opts ? { ...opts } : {};
      if (nextOpts.anchor && Number.isFinite(nextOpts.anchor.x) && Number.isFinite(nextOpts.anchor.y)) {
        currentAnchor = { x: nextOpts.anchor.x, y: nextOpts.anchor.y };
        currentAnchorBox = nextOpts.anchorBox || null;
        currentClearance = Number(nextOpts.anchorClearance || 16);
      }
      if ((type === "topic" || type === "pen") && id) {
        // Snapshot unread entry IDs BEFORE marking topic read so newly arrived messages pulse with warm highlight!
        const prevModel = store && typeof store.getModel === "function" ? store.getModel() : null;
        const prevPen = prevModel && Array.isArray(prevModel.allPens) ? prevModel.allPens.find((p) => p.key === id) : null;
        if (prevPen && Array.isArray(prevPen.unreadEntryIds) && prevPen.unreadEntryIds.length > 0) {
          nextOpts.highlightUnreadIds = new Set(prevPen.unreadEntryIds.map((x) => String(x)));
        }
        currentView = { type, id: id || "", opts: nextOpts };
        if (store && typeof store.setOpenTopicKey === "function") {
          store.setOpenTopicKey(id);
        }
        if (isAutoMarkReadEnabled() && prevPen && store && typeof store.markTopicRead === "function") {
          store.markTopicRead(id);
          if (Number(prevPen.maxEntryNum || 0) > 0) {
            syncTopicReadAction(id, prevPen, {
              maxEntryNum: Number(prevPen.maxEntryNum || 0),
              readMs: Number(prevPen.latestMsgMs || 0) || Date.now(),
            });
          }
        }
      } else {
        currentView = { type, id: id || "", opts: nextOpts };
        if (store && typeof store.setOpenTopicKey === "function") {
          store.setOpenTopicKey("");
        }
      }
      cancelStageFlyIn();
      const isWhistleOpen = type === "whistle";
      const isWhistleSayOpen = isWhistleOpen && ((nextOpts.tab || "say") === "say");
      root.classList.remove("popover-width-anim", "resizing");
      root.classList.toggle("popover-whistle", isWhistleOpen);
      root.classList.toggle("popover-whistle-say", isWhistleSayOpen);
      if (!isWhistleOpen) {
        root.style.bottom = "";
        root.style.maxHeight = "";
      }
      applyPopoverWidth({ animate: false });
      syncPinButton(type === "topic" || type === "pen", isPinnedInstance);
      root.classList.add("open");
      root.setAttribute("aria-hidden", "false");
      notifyDrawerStateChange();
      footEl.classList.add("hidden");
      footEl.replaceChildren();
      render();
      reposition({ skipWidthSync: true });
      if (nextOpts.stageFromRect && !isPinnedInstance) {
        playStageFlyIn(nextOpts.stageFromRect);
      }
      const locateEntryId = String(nextOpts.locateEntryId || "").trim();
      if (currentView && (currentView.type === "topic" || currentView.type === "pen") && !locateEntryId) {
        scrollBodyToBottom({ settle: true });
      }
      const shouldAutoFocusTopic = (type === "topic" || type === "pen") && nextOpts.autoFocus !== false;
      const expectedTopicInput = shouldAutoFocusTopic && penDomState ? penDomState.replyInput : null;
      if (shouldAutoFocusTopic) {
        focusTopicReplyInput();
      }
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => {
          reposition({ skipWidthSync: true });
          if (currentView && (currentView.type === "topic" || currentView.type === "pen") && (!penDomState || penDomState.stickToBottom)) {
            scrollBodyToBottom({ settle: true });
          }
          if (
            shouldAutoFocusTopic
            && currentView
            && (currentView.type === "topic" || currentView.type === "pen")
            && currentView.id === id
            && penDomState
            && penDomState.replyInput === expectedTopicInput
            && !activeDrag
            && !activeResize
          ) {
            const ae = typeof document !== "undefined" ? document.activeElement : null;
            if (!ae || !root.contains(ae) || ae === document.body) {
              focusTopicReplyInput();
            }
          }
        });
      }
      if ((type === "topic" || type === "pen") && id) {
        const hydratePromise = hydrateTopicIfNeeded(id, { force: false });
        if (locateEntryId) {
          locateTopicEntry(id, locateEntryId, {
            hydratePromise,
            fallbackEntry: nextOpts.locateFallbackEntry || null,
          });
        }
      } else if (type === "peer" && id) {
        if (store && typeof store.markPeerRead === "function") {
          store.markPeerRead(id);
        }
        loadPeerMessages(id, { before: "" });
      } else if (type === "barn") {
        if (store && typeof store.loadAllTopics === "function") {
          store.loadAllTopics(false);
        }
      } else if (type === "decision") {
        const m = store && typeof store.getModel === "function" ? store.getModel() : null;
        if (m) {
          const allCards = [...(m.attentionCards || []), ...(m.reviewCards || [])];
          hydratePendingEntriesIfNeeded(allCards, { force: false });
        }
      }
    }

    function computeViewSignature(model, view) {
      if (!model || !view) return "";
      const { type, id, opts } = view;
      if (type === "decision") {
        const cards = [...(model.attentionCards || []), ...(model.reviewCards || [])];
        return `dec:${id}:${cards.map((c) => {
          const eid = String(c.entryId || c.id || "");
          return `${c.id}:${c.kind}:${c.options.length}:${c.hasFullEntry ? 1 : 0}:${(c.fullText || "").length}:${entryHydrateInFlight.has(eid) ? 1 : 0}`;
        }).join(",")}`;
      }
      if (type === "silo") {
        const t = model.tokens || {};
        return `silo:${t.todayTokens}:${t.weekTokens}:${model.counts.meadowTopics}:${model.counts.barn}:${model.counts.working}:${(t.hourlyTurns || []).join(",")}`;
      }
      if (type === "trough") {
        const q = model.quota || {};
        const qp = q.prefs || {};
        const cs = q.costSummary || {};
        return `trough:${q.available}:${q.primaryKind || ""}:${q.fallbackActive ? 1 : 0}:${q.level}:${q.w5h?.remaining_pct}:${q.w7d?.remaining_pct}:${q.updatedAt}:${(q.providers || []).map((p) => p.kind).join(",")}:${qp.primaryProvider || "auto"}:${qp.showCost24h ? 1 : 0}:${qp.showCost7d ? 1 : 0}:${qp.hideCost ? 1 : 0}:${cs.available ? 1 : 0}:${cs.updatedAt || ""}:${cs.entry24h?.amount ?? ""}:${cs.entry7d?.amount ?? ""}`;
      }
      if (type === "barn") {
        const tab = (opts && opts.tab) || ((model.barnTopics || []).length > 0 ? "topics" : "agents");
        const tr = (opts && opts.timeRange) || "all";
        const apMs = store && typeof store.getAutoPenIdleMs === "function" ? store.getAutoPenIdleMs() : model.autoPenIdleMs;
        const apCustom = opts && opts.customAutoPenOpen ? 1 : 0;
        const bTopics = Array.isArray(model.barnTopics) ? model.barnTopics : [];
        return `barn:${tab}:${tr}:${apMs}:${apCustom}:${bTopics.length}:${bTopics.slice(0, 20).map((p) => p.key).join(",")}:${(model.barnAgents || []).length}`;
      }
      if (type === "island") {
        const m = (model.machines || []).find((x) => x.id === id);
        const ags = (model.liveAgents || []).filter((a) => a.machine === id);
        return `isl:${id}:${m?.online}:${ags.map((a) => `${a.name}:${a.state}`).join(",")}`;
      }
      if (type === "peer") {
        const p = (model.peers || []).find((x) => x.id === id);
        const dm = peerDmState && peerDmState.peerId === id ? peerDmState : null;
        return `peer:${id}:${p?.online ? 1 : 0}:${p?.status || ""}:${p?.name || ""}:${dm ? dm.messages.length : 0}:${dm?.loading ? 1 : 0}:${dm?.sending ? 1 : 0}`;
      }
      return "";
    }

    function render() {
      if (!currentView) return;
      const model = store.getModel();
      if (!model) return;
      const { type, id, opts } = currentView;
      if (type !== "topic" && type !== "pen") clearAgentsSlot();
      if (type === "whistle") renderWhistle(model, opts);
      else if (type === "agent") renderAgent(model, id, opts);
      else if (type === "decision") renderDecision(model, id, opts);
      else if (type === "topic" || type === "pen") renderPen(model, id);
      else if (type === "island") renderIsland(model, id);
      else if (type === "barn") renderBarn(model, opts);
      else if (type === "windmill") renderWindmill(model);
      else if (type === "trough") renderTrough(model);
      else if (type === "silo") renderSilo(model);
      else if (type === "peer") renderPeer(model, id);
    }

    function peerModeLabel(mode) {
      const m = String(mode || "").toLowerCase();
      if (m === "notify") return "仅提醒";
      if (m === "propose") return "可提议";
      return "可建议";
    }

    function peerKindLabel(kind) {
      const k = String(kind || "").toLowerCase();
      if (k === "ask") return "询问";
      if (k === "assist") return "协助";
      if (k === "handoff") return "交接";
      if (k === "reply") return "回复";
      if (k === "ack") return "回执";
      return "私信";
    }

    function peerDeliveryBadge(msg) {
      if (!msg || msg.direction !== "out") return null;
      const st = String(msg.status || "").toLowerCase();
      if (st === "delivered" || st === "sent" || st === "ok") return { cls: "is-ok", text: "已送达" };
      if (st === "queued" || st === "pending") return { cls: "is-wait", text: "待上线送达" };
      if (st === "expired") return { cls: "is-warn", text: "已过期" };
      if (st === "failed" || st === "rejected" || st === "error") return { cls: "is-err", text: "未送达" };
      return null;
    }

    function formatPeerTime(iso) {
      const ts = iso ? Date.parse(iso) : NaN;
      if (!Number.isFinite(ts) || ts <= 0) return { day: "", hhmm: "" };
      const d = new Date(ts);
      const pad = (n) => String(n).padStart(2, "0");
      return {
        day: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
        hhmm: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
      };
    }

    function ensurePeerDmState(peerId) {
      if (!peerDmState || peerDmState.peerId !== peerId) {
        peerDmState = {
          peerId,
          peer: null,
          messages: [],
          total: 0,
          hasMore: false,
          nextBefore: "",
          loading: false,
          loadingMore: false,
          err: "",
          sendErr: "",
          sendNotice: "",
          sending: false,
          seq: 0,
          draft: "",
        };
      }
      return peerDmState;
    }

    async function loadPeerMessages(peerId, opts) {
      const cleanId = String(peerId || "").trim();
      if (!cleanId || !actions || typeof actions.fetchPeerMessages !== "function") return;
      const dm = ensurePeerDmState(cleanId);
      const before = opts && opts.before ? String(opts.before).trim() : "";
      const isMore = Boolean(before);
      const seq = ++dm.seq;
      if (isMore) dm.loadingMore = true;
      else {
        dm.loading = true;
        dm.err = "";
      }
      if (currentView && currentView.type === "peer" && currentView.id === cleanId) {
        renderPeerBody(store.getModel(), cleanId);
      }
      try {
        const res = await actions.fetchPeerMessages(cleanId, { limit: 40, before });
        if (!currentView || currentView.type !== "peer" || currentView.id !== cleanId || peerDmState !== dm || dm.seq !== seq) {
          return;
        }
        if (res && res.peer) dm.peer = res.peer;
        const incoming = Array.isArray(res?.messages) ? res.messages : [];
        if (isMore) {
          const seen = new Set(dm.messages.map((m) => String(m?.msg_id || "")));
          for (const m of incoming) {
            const mid = String(m?.msg_id || "");
            if (!mid || !seen.has(mid)) {
              dm.messages.push(m);
              if (mid) seen.add(mid);
            }
          }
        } else {
          dm.messages = incoming;
          if (incoming.length > 0 && store && typeof store.recordPeerLatestMessage === "function") {
            store.recordPeerLatestMessage(cleanId, incoming[0]);
          }
          if (store && typeof store.markPeerRead === "function") {
            store.markPeerRead(cleanId);
          }
        }
        dm.total = Number(res?.total) || dm.messages.length;
        dm.hasMore = Boolean(res?.has_more);
        dm.nextBefore = String(res?.next_before || "");
        dm.loading = false;
        dm.loadingMore = false;
        dm.err = "";
        renderPeerBody(store.getModel(), cleanId);
        reposition({ skipWidthSync: true });
        if (!isMore) scrollBodyToBottom({ settle: true });
      } catch (err) {
        if (!currentView || currentView.type !== "peer" || currentView.id !== cleanId || peerDmState !== dm || dm.seq !== seq) {
          return;
        }
        dm.loading = false;
        dm.loadingMore = false;
        if (!isMore) dm.err = (err && err.message) ? err.message : "暂时无法加载狗友私信记录";
        else if (toast) toast((err && err.message) ? err.message : "加载更早往来失败", true);
        renderPeerBody(store.getModel(), cleanId);
      }
    }

    function renderPeerBody(model, peerId) {
      const dm = ensurePeerDmState(peerId);
      const livePeer = (model?.peers || []).find((x) => x.id === peerId) || dm.peer || null;
      const peerName = livePeer?.name || peerId;
      const selfName = model?.peersHubName || getPetName(model) || "我的 Collie";

      bodyEl.replaceChildren();

      const toolbar = el("div", "peer-dm-toolbar");
      const metaSpan = el("span", "peer-dm-count", dm.total > 0 ? `共 ${dm.total} 条往来` : "双人私信往来");
      const refreshBtn = el("button", "btn sm ghost", "↻ 刷新");
      refreshBtn.type = "button";
      refreshBtn.disabled = dm.loading;
      refreshBtn.addEventListener("click", () => loadPeerMessages(peerId, { before: "" }));
      toolbar.append(metaSpan, refreshBtn);
      bodyEl.append(toolbar);

      const appendPeerStatusBanners = () => {
        if (dm.sendNotice) {
          bodyEl.append(el("div", "peer-dm-notice", dm.sendNotice));
        }
        if (dm.sendErr) {
          bodyEl.append(el("div", "peer-dm-alert", dm.sendErr));
        }
      };

      if (dm.loading && !dm.messages.length) {
        bodyEl.append(el("div", "peer-dm-state", "正在加载与狗友的往来私信…"));
        appendPeerStatusBanners();
        return;
      }
      if (dm.err && !dm.messages.length) {
        const errBox = el("div", "peer-dm-state is-err");
        errBox.append(el("p", "", dm.err));
        const retryBtn = el("button", "btn sm", "重试");
        retryBtn.type = "button";
        retryBtn.addEventListener("click", () => loadPeerMessages(peerId, { before: "" }));
        errBox.append(retryBtn);
        bodyEl.append(errBox);
        appendPeerStatusBanners();
        return;
      }
      if (!dm.messages.length) {
        const emptyBox = el("div", "peer-dm-empty");
        emptyBox.append(
          el("div", "peer-dm-empty-title", `还没有与「${peerName}」的私信记录`),
          el("div", "peer-dm-empty-desc", "往来私信仅保存在双人通道中。你可以在下方手动发起私信，经 Collie 确认卡片拍板后发出。")
        );
        bodyEl.append(emptyBox);
        appendPeerStatusBanners();
        return;
      }

      if (dm.hasMore) {
        const moreWrap = el("div", "peer-dm-more");
        const moreBtn = el("button", "btn sm ghost", dm.loadingMore ? "正在加载更早记录…" : "加载更早往来");
        moreBtn.type = "button";
        moreBtn.disabled = dm.loadingMore;
        moreBtn.addEventListener("click", () => {
          if (!dm.loadingMore && dm.nextBefore) loadPeerMessages(peerId, { before: dm.nextBefore });
        });
        moreWrap.append(moreBtn);
        bodyEl.append(moreWrap);
      }

      const listEl = el("div", "peer-dm-list");
      const chrono = [...dm.messages].sort((a, b) => (Date.parse(a?.created_at || "") || 0) - (Date.parse(b?.created_at || "") || 0));
      let lastDay = "";
      for (const m of chrono) {
        if (!m || typeof m !== "object") continue;
        const t = formatPeerTime(m.created_at);
        if (t.day && t.day !== lastDay) {
          lastDay = t.day;
          const sep = el("div", "peer-dm-day");
          sep.append(el("span", "", t.day));
          listEl.append(sep);
        }
        const isOut = String(m.direction || "") === "out";
        const row = el("article", `peer-dm-row ${isOut ? "is-out" : "is-in"}`);
        if (m.msg_id) row.dataset.msgId = String(m.msg_id);

        const who = el("div", "peer-dm-who");
        who.append(
          el("span", "peer-dm-speaker", isOut ? selfName : peerName),
          el("span", "peer-dm-kind", peerKindLabel(m.kind))
        );

        const bubble = el("div", "peer-dm-bubble");
        const rawTitle = String(m.title || m.subject || "").trim();
        const rawBody = String(m.body || "").trim();
        const showTitle = Boolean(rawTitle && rawBody && !rawBody.startsWith(rawTitle));
        if (showTitle) {
          bubble.append(el("div", "peer-dm-subj", rawTitle));
        }
        const contentWrap = el("div", "peer-dm-text");
        renderRichText(contentWrap, rawBody || rawTitle || "（空消息）", undefined, { allowLocalMedia: false });
        bubble.append(contentWrap);

        const meta = el("div", "peer-dm-meta");
        if (t.hhmm) meta.append(el("span", "peer-dm-time", t.hhmm));
        const stInfo = peerDeliveryBadge(m);
        if (stInfo) meta.append(el("span", `peer-dm-status ${stInfo.cls}`, stInfo.text));

        row.append(who, bubble, meta);
        listEl.append(row);
      }
      bodyEl.append(listEl);
      appendPeerStatusBanners();
    }

    function renderPeer(model, peerId) {
      const dm = ensurePeerDmState(peerId);
      const livePeer = (model?.peers || []).find((x) => x.id === peerId) || dm.peer || null;
      const peerName = livePeer?.name || peerId;
      const isOnline = Boolean(livePeer?.online);
      const isPaused = String(livePeer?.status || "") === "paused";
      const isRevoked = String(livePeer?.status || "") === "revoked_by_peer";
      const statusText = isOnline
        ? "在线串门中"
        : (isRevoked ? "连接已解除" : (isPaused ? "已暂停接待" : "离线 · 栅栏边小憩"));
      const subParts = [statusText];
      if (livePeer?.mode) subParts.push(peerModeLabel(livePeer.mode));
      if (livePeer?.note) subParts.push(livePeer.note);

      setHeader(
        `狗友私信 · ${peerName}`,
        subParts.join(" · "),
        el("span", `badge ${isOnline ? "working" : "idle"}`, isOnline ? "在线" : "离线"),
        "mail"
      );

      renderPeerBody(model, peerId);

      // Build manual-only DM composer footer
      footEl.classList.remove("hidden");
      footEl.replaceChildren();
      const wrap = el("div", "peer-dm-composer");
      const row = el("div", "peer-dm-composer-row");
      const ta = markNonCredentialField(el("textarea", "peer-dm-input"), "peer_message");
      ta.rows = 2;
      ta.value = dm.draft || "";
      ta.placeholder = isRevoked
        ? "对方已解除连接，无法发送私信"
        : `给「${peerName}」发一条私信…（Enter 发送，Shift+Enter 换行）`;
      ta.disabled = isRevoked || dm.sending;
      ta.setAttribute("aria-label", `给狗友 ${peerName} 发送私信`);

      const sendBtn = el("button", "btn primary peer-dm-send", dm.sending ? "发送中…" : "发送");
      sendBtn.type = "button";
      sendBtn.disabled = isRevoked || dm.sending || !ta.value.trim();

      const syncBtn = () => {
        dm.draft = ta.value;
        sendBtn.disabled = isRevoked || dm.sending || !ta.value.trim();
      };
      ta.addEventListener("input", syncBtn);

      const handleManualSend = async (ev) => {
        if (!ev || ev.isTrusted !== true) return;
        const text = ta.value.trim();
        if (!text || dm.sending || isRevoked) return;
        if (!actions || typeof actions.sendPeerMessage !== "function") return;
        const isStillThisPeer = () =>
          Boolean(currentView && currentView.type === "peer" && currentView.id === peerId && peerDmState === dm);
        dm.sending = true;
        dm.sendErr = "";
        dm.sendNotice = "";
        ta.disabled = true;
        sendBtn.disabled = true;
        sendBtn.textContent = "发送中…";
        try {
          const res = await actions.sendPeerMessage(ev, peerId, text, { peerName });
          dm.draft = "";
          const isApprovalHandoff = !(res && typeof res === "object" && res.msg_id) || res.mode === "collie_approval";
          if (isApprovalHandoff) {
            dm.sendNotice = `已转交 Collie 处理发往「${peerName}」的私信，请在待拍板卡片中确认发送。`;
            if (store && typeof store.markPeerRead === "function") {
              store.markPeerRead(peerId);
            }
            if (toast) toast(dm.sendNotice);
          } else {
            const sentMsg = {
              msg_id: res.msg_id,
              peer_id: peerId,
              direction: "out",
              kind: res.kind || "fyi",
              body: text,
              status: res.status || "delivered",
              created_at: res.created_at || new Date().toISOString(),
            };
            dm.messages = [sentMsg, ...dm.messages];
            dm.total = Math.max(dm.total + 1, dm.messages.length);
            if (store && typeof store.recordPeerLatestMessage === "function") {
              store.recordPeerLatestMessage(peerId, sentMsg);
            }
            if (store && typeof store.markPeerRead === "function") {
              store.markPeerRead(peerId);
            }
            if (toast) {
              toast(sentMsg.status === "queued" ? "对方离线，私信已入队待上线送达" : `已向「${peerName}」发送私信`);
            }
          }
          dm.sending = false;
          if (!isStillThisPeer()) return;
          ta.value = "";
          ta.disabled = isRevoked;
          sendBtn.textContent = "发送";
          syncBtn();
          renderPeerBody(store.getModel(), peerId);
          scrollBodyToBottom({ settle: true });
          if (!isApprovalHandoff) {
            // Refresh authoritative server messages quietly
            loadPeerMessages(peerId, { before: "" });
          }
        } catch (err) {
          dm.sending = false;
          dm.sendNotice = "";
          dm.sendErr = (err && err.message) ? err.message : "发送私信失败，请稍后重试";
          if (toast) toast(dm.sendErr, true);
          if (!isStillThisPeer()) return;
          ta.disabled = isRevoked;
          sendBtn.textContent = "发送";
          syncBtn();
          renderPeerBody(store.getModel(), peerId);
          scrollBodyToBottom({ settle: true });
        }
      };

      sendBtn.addEventListener("click", handleManualSend);
      ta.addEventListener("keydown", (ev) => {
        if (shouldSubmitComposerKey(ev)) {
          ev.preventDefault();
          handleManualSend(ev);
        }
      });

      row.append(ta, sendBtn);
      const hint = el("div", "peer-dm-privacy-hint", "发送后将转交 Collie 生成外发确认卡片，经你拍板后才会真正发出，绝不自动回复");
      wrap.append(row, hint);
      footEl.append(wrap);
    }

    /**
     * Reusable 1:1 Collie native `#t-bar` composer dispatch toolbar
     * (`派活 · 默认 v` -> inline 机器 / Agent 引擎 / 模型 / 思考强度 + `恢复默认`).
     * Dynamically backed by Hub GET /api/settings, GET /api/models, GET /api/agent-plugins & model.machines.
     */
    function createDispatchBar({ initialModel, initialMachine, initialKind, onLayoutChange } = {}) {
      let curModel = initialModel || (store && typeof store.getModel === "function" ? store.getModel() : null);
      const savedMachineSetting = (settings && typeof settings.get === "function")
        ? String(settings.get("defaultDispatchMachine") || "").trim()
        : "";
      const savedKindSetting = (settings && typeof settings.get === "function")
        ? normModelKind(settings.get("defaultDispatchKind") || "")
        : "";
      const initMachineList = Array.isArray(curModel && curModel.machines) ? curModel.machines : [];
      const defaultLocalMachine = initMachineList.find((m) => m && m.local) || initMachineList[0] || null;
      const defaultLocalId = defaultLocalMachine ? String(defaultLocalMachine.id || "") : "";

      let targetDefault = {
        machine: "",
        kind: "claude",
        model: "",
        effort: "",
      };
      let target = null; // null = default; object holds user overrides { machine?, kind?, model?, effort? }
      const expMach = String(initialMachine || "").trim();
      const expKind = normModelKind(initialKind || "");
      if (expMach || expKind) {
        target = {};
        if (expMach) target.machine = expMach;
        if (expKind) target.kind = expKind;
      }

      let expanded = Boolean(expMach || expKind);
      let currentModelInfo = null;
      let currentPlugins = [];
      let catalogSeq = 0;
      let destroyed = false;

      const bar = el("div", "whistle-chips dispatch-bar" + (expanded ? "" : " is-collapsed"));
      const toggleBtn = el("button", "whistle-dispatch-pill dispatch-pill");
      toggleBtn.type = "button";
      toggleBtn.setAttribute("aria-expanded", expanded ? "true" : "false");
      toggleBtn.title = "按记忆偏好优先；点击可临时指定本次派活的机器、Agent 引擎与模型";
      const pillLbl = el("span", "dp-lbl", "派活 · 默认");
      const pillChev = svgIcon("chevDown", 12);
      pillChev.classList.add("dp-chev");
      toggleBtn.append(pillLbl, pillChev);

      const controls = el("div", "whistle-dispatch-controls dispatch-controls");
      controls.hidden = !expanded;

      function makeChipSelect(cls, fieldName, title, ariaLabel) {
        const wrap = el("span", "dispatch-chip-wrap");
        const sel = markNonCredentialField(el("select", "dispatch-chip-select " + cls), fieldName);
        sel.title = title;
        sel.setAttribute("aria-label", ariaLabel);
        const chev = svgIcon("chevDown", 12);
        chev.classList.add("dispatch-chip-chev");
        wrap.append(sel, chev);
        return { wrap, sel };
      }

      const mChip = makeChipSelect("dispatch-machine", "dispatch_machine", "这次在哪台电脑上做", "目标机器");
      const kChip = makeChipSelect("dispatch-kind", "dispatch_kind", "这次派哪个 Agent 引擎", "Agent 引擎");
      const modChip = makeChipSelect("dispatch-model", "dispatch_model", "这次用哪个模型", "模型");
      const effChip = makeChipSelect("dispatch-effort", "dispatch_effort", "思考强度", "思考强度");
      effChip.wrap.hidden = true;
      effChip.sel.disabled = true;

      controls.append(mChip.wrap, kChip.wrap, modChip.wrap, effChip.wrap);

      const resetBtn = el("button", "whistle-dispatch-reset dispatch-reset", "恢复默认");
      resetBtn.type = "button";
      resetBtn.title = "恢复默认派活";
      resetBtn.setAttribute("aria-label", "恢复默认派活");
      resetBtn.hidden = true;

      bar.append(toggleBtn, controls, resetBtn);

      function getVisibleMachines(selMachine) {
        const raw = Array.isArray(curModel && curModel.machines) ? curModel.machines : [];
        const filtered = raw.filter((m) => m && !m.hub && (m.local || m.online || String(m.id || "") === selMachine));
        if (filtered.length > 0) return filtered;
        return [{ id: "", rawId: "local", name: "本机", local: true, hub: false, online: true, agents: [] }];
      }

      function machineDisplayName(m) {
        if (!m) return "本机";
        const n = String(m.alias || m.name || "").trim();
        if (m.local) return n && n !== "本机 Hub" ? n : "本机";
        return n || String(m.id || "远端节点");
      }

      function effectiveTarget() {
        const d = targetDefault;
        const t = { ...d };
        if (target) {
          for (const [k, v] of Object.entries(target)) {
            if (v !== undefined) t[k] = v;
          }
          if ("kind" in target && t.kind !== d.kind) {
            t.model = target.model !== undefined ? target.model : "";
            t.effort = target.effort !== undefined ? target.effort : "";
          }
        }
        return t;
      }

      function resolveKindLabel(k) {
        const norm = normModelKind(k);
        const plug = currentPlugins.find((p) => p && p.id === k);
        if (plug && plug.label) return String(plug.label);
        const hit = BUILTIN_AGENT_KINDS.find(([id]) => id === norm);
        return hit ? hit[1] : (k || "Claude");
      }

      function renderSelectsAndPill() {
        if (destroyed || typeof document === "undefined" || !document || typeof document.createElement !== "function") {
          return;
        }
        const t = effectiveTarget();
        const ms = getVisibleMachines(t.machine);
        const curMachObj = ms.find((m) => String(m.id || "") === String(t.machine || "")) || ms[0];
        const curMachId = curMachObj ? String(curMachObj.id || "") : "";
        const haveAgents = Array.isArray(curMachObj && curMachObj.agents) && curMachObj.agents.length > 0
          ? curMachObj.agents.map((a) => normModelKind(a))
          : null;

        // 1. Machine select
        mChip.sel.replaceChildren();
        for (const m of ms) {
          const op = document.createElement("option");
          const val = String(m.id || "");
          op.value = val;
          const baseName = machineDisplayName(m);
          const suffix = !m.local && !m.online ? " (离线)" : "";
          op.textContent = `${baseName}${suffix}`;
          if (!m.local && !m.online && val !== curMachId) op.disabled = true;
          if (val === curMachId) op.selected = true;
          mChip.sel.appendChild(op);
        }
        mChip.sel.value = curMachId;
        mChip.wrap.classList.toggle("changed", curMachId !== targetDefault.machine);

        // 2. Agent kind select (built-ins + standalone ACP plugins from /api/agent-plugins)
        kChip.sel.replaceChildren();
        const standalonePlugins = currentPlugins.filter((p) => p && p.id && !p.builtin_override);
        for (const [kId, kLbl] of BUILTIN_AGENT_KINDS) {
          const missing = Boolean(haveAgents && !haveAgents.includes(kId));
          const op = document.createElement("option");
          op.value = kId;
          op.textContent = missing ? `${kLbl}（未安装）` : kLbl;
          if (missing && kId !== t.kind) op.disabled = true;
          if (kId === t.kind) op.selected = true;
          kChip.sel.appendChild(op);
        }
        for (const p of standalonePlugins) {
          const missing = p.installed === false;
          const op = document.createElement("option");
          op.value = String(p.id);
          op.textContent = missing ? `${p.label || p.id}（未安装）` : String(p.label || p.id);
          if (missing && p.id !== t.kind) op.disabled = true;
          if (p.id === t.kind) op.selected = true;
          kChip.sel.appendChild(op);
        }
        kChip.sel.value = t.kind;
        kChip.wrap.classList.toggle("changed", t.kind !== targetDefault.kind);

        // 3. Model select (strictly from /api/models — zero hardcoded model list)
        const info = currentModelInfo;
        const kindChanged = t.kind !== targetDefault.kind;
        const defModelForKind = kindChanged ? "" : targetDefault.model;
        const defEffortForKind = kindChanged ? "" : targetDefault.effort;
        const list = Array.isArray(info && info.models) ? [...info.models] : [];
        if (t.model && !list.some((m) => m && m.id === t.model)) {
          list.unshift({ id: t.model });
        }
        const defaultCatalogName = info && info.default ? friendlyModelLabel({ id: info.default }) : "";

        modChip.sel.replaceChildren();
        if (!defModelForKind) {
          const defOp = document.createElement("option");
          defOp.value = "";
          defOp.textContent = defaultCatalogName ? `默认 · ${defaultCatalogName}` : "默认模型";
          if (!t.model) defOp.selected = true;
          modChip.sel.appendChild(defOp);
        }
        for (const m of list) {
          if (!m || !m.id) continue;
          const op = document.createElement("option");
          op.value = String(m.id);
          op.textContent = friendlyModelLabel(m);
          if (String(m.id) === t.model) op.selected = true;
          modChip.sel.appendChild(op);
        }
        modChip.sel.value = t.model || "";
        modChip.wrap.classList.toggle("changed", (t.model || "") !== (defModelForKind || ""));

        // 4. Effort select (dynamic from effortsFor)
        const effs = effortsFor(info, t.kind, t.model);
        const eff = effs.includes(t.effort) ? t.effort : "";
        const defOwn = effs.includes(defEffortForKind) ? defEffortForKind : "";
        const defE = defOwn || (info && effs.includes(info.default_effort) ? info.default_effort : "") || "";
        const hideEff = effs.length === 0;
        effChip.sel.replaceChildren();
        const eDefOp = document.createElement("option");
        eDefOp.value = "";
        eDefOp.textContent = `思考 · ${EFFORT_LABELS[defE] || defE || "默认"}`;
        if (!eff || eff === defOwn) eDefOp.selected = true;
        effChip.sel.appendChild(eDefOp);
        for (const eVal of effs) {
          const op = document.createElement("option");
          op.value = eVal;
          op.textContent = `思考 · ${EFFORT_LABELS[eVal] || eVal}`;
          if (eVal === eff && eff !== defOwn) op.selected = true;
          effChip.sel.appendChild(op);
        }
        effChip.sel.value = eff && eff !== defOwn ? eff : "";
        effChip.wrap.hidden = hideEff;
        effChip.sel.disabled = hideEff;
        effChip.wrap.classList.toggle("changed", !hideEff && eff !== defOwn && eff !== "");

        // 5. Pill label & reset button (1:1 Collie updateDispatchBar)
        const pickedModelObj = list.find((m) => m && m.id === t.model);
        const pillState = formatWhistleDispatchPill({
          expanded,
          defaultMachineId: targetDefault.machine,
          machineId: curMachId,
          machineName: machineDisplayName(curMachObj),
          kind: t.kind,
          defaultKind: targetDefault.kind,
          kindLabel: resolveKindLabel(t.kind),
          model: t.model,
          defaultModel: targetDefault.model,
          modelLabel: t.model ? friendlyModelLabel(pickedModelObj || t.model) : "",
          effort: hideEff ? "" : eff,
          defaultEffort: hideEff ? "" : defOwn,
        });
        bar.classList.toggle("is-collapsed", !expanded);
        controls.hidden = !expanded;
        toggleBtn.setAttribute("aria-expanded", expanded ? "true" : "false");
        toggleBtn.classList.toggle("is-override", pillState.hasOverride);
        resetBtn.hidden = !pillState.hasOverride;
        pillLbl.textContent = pillState.label;
      }

      async function loadCatalogForCurrent({ refresh } = {}) {
        if (destroyed || typeof document === "undefined" || !document) return;
        const seq = ++catalogSeq;
        const t = effectiveTarget();
        const tasks = [];
        if (actions && typeof actions.fetchModelsCatalog === "function") {
          tasks.push(actions.fetchModelsCatalog(t.kind, t.machine, { refresh }).catch(() => null));
        } else {
          tasks.push(Promise.resolve(null));
        }
        if (actions && typeof actions.fetchAgentPlugins === "function") {
          tasks.push(actions.fetchAgentPlugins(t.machine).catch(() => null));
        } else {
          tasks.push(Promise.resolve(null));
        }
        const [mInfo, pData] = await Promise.all(tasks);
        if (destroyed || seq !== catalogSeq || typeof document === "undefined" || !document) return;
        currentModelInfo = mInfo;
        currentPlugins = Array.isArray(pData && pData.plugins) ? pData.plugins : [];
        renderSelectsAndPill();
        if (typeof onLayoutChange === "function") onLayoutChange();
      }

      async function hydrateDefaults() {
        if (destroyed || typeof document === "undefined" || !document) return;
        if (actions && typeof actions.fetchHubSettings === "function") {
          try {
            const res = await actions.fetchHubSettings();
            if (destroyed || typeof document === "undefined" || !document) return;
            const sObj = (res && res.settings && typeof res.settings === "object") ? res.settings : {};
            const hubMachine = String(sObj.worker_machine || "").trim();
            const hubKind = normModelKind(sObj.worker_kind || "") || "claude";
            const hubModel = String(sObj.worker_model || "").trim();
            const hubEffort = String(sObj.worker_effort || "").trim();
            targetDefault = {
              machine: hubMachine,
              kind: hubKind,
              model: hubModel,
              effort: hubEffort,
            };
            renderSelectsAndPill();
          } catch (_) {}
        }
        if (destroyed || typeof document === "undefined" || !document) return;
        await loadCatalogForCurrent();
      }

      toggleBtn.addEventListener("click", () => {
        expanded = !expanded;
        renderSelectsAndPill();
        if (expanded) {
          void loadCatalogForCurrent();
        }
        if (typeof onLayoutChange === "function") onLayoutChange();
      });

      resetBtn.addEventListener("click", () => {
        target = null;
        expanded = false;
        renderSelectsAndPill();
        void loadCatalogForCurrent();
        if (typeof onLayoutChange === "function") onLayoutChange();
      });

      mChip.sel.addEventListener("change", () => {
        target = { ...(target || {}), machine: mChip.sel.value };
        renderSelectsAndPill();
        void loadCatalogForCurrent();
        if (typeof onLayoutChange === "function") onLayoutChange();
      });

      kChip.sel.addEventListener("change", () => {
        target = { ...(target || {}), kind: kChip.sel.value, model: undefined, effort: undefined };
        renderSelectsAndPill();
        void loadCatalogForCurrent();
        if (typeof onLayoutChange === "function") onLayoutChange();
      });

      modChip.sel.addEventListener("change", () => {
        target = { ...(target || {}), model: modChip.sel.value, effort: undefined };
        renderSelectsAndPill();
        if (typeof onLayoutChange === "function") onLayoutChange();
      });

      effChip.sel.addEventListener("change", () => {
        target = { ...(target || {}), effort: effChip.sel.value || undefined };
        renderSelectsAndPill();
        if (typeof onLayoutChange === "function") onLayoutChange();
      });

      // Synchronous initial paint + async Hub settings/models/plugins hydration
      renderSelectsAndPill();
      void hydrateDefaults();

      return {
        el: bar,
        isExpanded: () => expanded,
        collapse: () => {
          if (!expanded) return false;
          expanded = false;
          renderSelectsAndPill();
          if (typeof onLayoutChange === "function") onLayoutChange();
          return true;
        },
        refresh: (nextModel) => {
          if (destroyed) return;
          if (nextModel) curModel = nextModel;
          renderSelectsAndPill();
        },
        resolvePayload: () => {
          const fbMach = (savedMachineSetting && savedMachineSetting !== defaultLocalId) ? savedMachineSetting : "";
          return resolveDispatchPayload({
            target,
            targetDefault,
            modelInfo: currentModelInfo,
            fallbackMachine: fbMach,
            fallbackKind: savedKindSetting,
          });
        },
        destroy: () => {
          destroyed = true;
        },
      };
    }

    /* ---------------- 1. Whistle / Collie Floating Bottom-Center Composer (1:1 Collie #super-composer) ---------------- */
    function renderWhistle(model, opts) {
      const modeTab = opts.tab || "say"; // "say" (default: bottom-center Collie composer) | "spawn" (explicit direct-spawn entry)
      const r = model.router;
      const petName = getPetName(model);

      if (root && root.classList) {
        root.classList.toggle("popover-whistle", true);
        root.classList.toggle("popover-whistle-say", modeTab === "say");
      }

      setHeader(
        modeTab === "spawn" ? "直派单个 Agent" : `${petName} · 发起新话题`,
        `${r.alive ? r.status : "离线"} · ${r.kind}${r.model ? " / " + r.model : ""}`,
        el("span", "badge " + (r.fallbackActive ? "attention" : r.alive ? "working" : "danger"),
          r.fallbackActive ? "备用引擎" : `Context ${r.contextPct}%`),
        "spark"
      );
      bodyEl.replaceChildren();

      const machines = Array.isArray(model.machines) ? model.machines : [];
      const defaultMachineObj = machines.find((m) => m && m.local) || machines[0] || null;
      const defaultMachineId = defaultMachineObj ? String(defaultMachineObj.id || "") : "";
      const savedMachineSetting = (settings && typeof settings.get === "function")
        ? String(settings.get("defaultDispatchMachine") || "").trim()
        : "";
      const savedKindSetting = (settings && typeof settings.get === "function")
        ? String(settings.get("defaultDispatchKind") || "").trim()
        : "";

      const explicitMachineOpt = (opts.machine !== undefined && opts.machine !== null)
        ? String(opts.machine).trim()
        : "";
      const explicitKindOpt = (opts.kind !== undefined && opts.kind !== null)
        ? String(opts.kind).trim()
        : "";
      const explicitTopicOpt = (opts.topic !== undefined && opts.topic !== null)
        ? String(opts.topic).trim()
        : "";

      // Native image paste / drag-drop / picker support for new topic creation
      const pendingWhistleFiles = [];
      let wFileSeq = 0;
      let wKeyTrusted = false;
      const wThumbsWrap = el("div", "reply-thumbs hidden");
      const wFileInput = document.createElement("input");
      wFileInput.type = "file";
      wFileInput.accept = "image/*";
      wFileInput.multiple = true;
      wFileInput.className = "reply-file-input";
      wFileInput.setAttribute("aria-label", "添加图片附件");

      const statusMsg = el("div", "card-meta whistle-status-msg");
      statusMsg.hidden = true;
      const setWhistleStatus = (msg) => {
        const txt = String(msg || "").trim();
        statusMsg.textContent = txt;
        statusMsg.hidden = !txt;
      };

      const taskArea = markNonCredentialField(
        el("textarea", modeTab === "say" ? "whistle-textarea" : "reply-textarea"),
        "task"
      );
      taskArea.rows = modeTab === "say" ? 1 : 2;
      taskArea.setAttribute("enterkeyhint", "send");
      taskArea.setAttribute("aria-label", modeTab === "say" ? `告诉 ${petName} 你要做什么` : "给 Agent 的任务简报");
      taskArea.placeholder = modeTab === "say"
        ? `告诉 ${petName} 你要做什么…`
        : "写明仓库路径、目标和验证要求…";
      whistleDomState = {
        modeTab,
        taskArea,
        pendingWhistleFiles,
        setWhistleStatus,
        dispatchBar: null,
      };
      function autoResizeTask() {
        taskArea.style.height = "auto";
        const minH = modeTab === "say" ? 44 : 46;
        const maxH = modeTab === "say" ? 220 : 104;
        const sh = Number(taskArea.scrollHeight || 0);
        if (sh > 0) taskArea.style.height = `${Math.min(maxH, Math.max(minH, sh))}px`;
      }

      let composer;
      let submitBtn;
      let wAttachBtn = null;
      let whistleDispatchBar = null;
      let machineSel = null;
      let kindSel = null;
      let spawnModelSel = null;
      let spawnEffortSel = null;
      let topicInput = null;
      let cwdInput = null;
      let labelInput = null;

      const syncWhistleSendDisabled = () => {
        if (!submitBtn) return;
        if (modeTab === "say") {
          submitBtn.disabled = !String(taskArea.value || "").trim() && pendingWhistleFiles.length === 0;
        } else {
          submitBtn.disabled = false;
        }
      };

      if (modeTab === "say") {
        // 1:1 Collie #super-composer .cbox floating at bottom-center (zero system settings / zero topic counters)
        composer = markComposerGroup(el("div", "whistle-composer"), "吹哨输入区");
        const cbox = el("div", "whistle-cbox");

        const wCloseBtn = el("button", "whistle-close-btn", "×");
        wCloseBtn.type = "button";
        wCloseBtn.title = "关闭 (Esc)";
        wCloseBtn.setAttribute("aria-label", "关闭输入框");
        wCloseBtn.addEventListener("click", () => close());

        const cbar = el("div", "whistle-cbar");
        wAttachBtn = el("button", "whistle-attach-btn");
        wAttachBtn.type = "button";
        wAttachBtn.title = "添加图片或文件（也支持 Ctrl/Cmd+V 粘贴或拖入）";
        wAttachBtn.setAttribute("aria-label", "添加图片或文件");
        wAttachBtn.append(svgIcon("plus", 18));

        whistleDispatchBar = createDispatchBar({
          initialModel: model,
          initialMachine: explicitMachineOpt,
          initialKind: explicitKindOpt,
          onLayoutChange: () => {
            if (typeof requestAnimationFrame === "function") {
              requestAnimationFrame(() => reposition({ skipWidthSync: true }));
            }
          },
        });
        whistleDomState.dispatchBar = whistleDispatchBar;

        const spacer = el("span", "whistle-cbar-spacer");

        submitBtn = el("button", "whistle-send-btn");
        submitBtn.type = "button";
        submitBtn.title = "发送 (Enter)";
        submitBtn.setAttribute("aria-label", "发送");
        submitBtn.disabled = true;
        submitBtn.append(svgIcon("sendUp", 17));
        submitBtn.addEventListener("mousedown", (ev) => {
          if (typeof document !== "undefined" && document.activeElement === taskArea) {
            ev.preventDefault();
          }
        });

        cbar.append(wFileInput, wAttachBtn, whistleDispatchBar.el, spacer, submitBtn);
        cbox.append(wCloseBtn, wThumbsWrap, taskArea, cbar);

        // Native drag-and-drop image support on .whistle-cbox
        cbox.addEventListener("dragover", (ev) => {
          ev.preventDefault();
          cbox.classList.add("is-drop");
        });
        cbox.addEventListener("dragleave", () => {
          cbox.classList.remove("is-drop");
        });
        cbox.addEventListener("drop", (ev) => {
          ev.preventDefault();
          cbox.classList.remove("is-drop");
          const files = ev.dataTransfer && ev.dataTransfer.files;
          if (files && files.length) enqueueWhistleImages(files);
        });

        composer.append(cbox, statusMsg);
      } else {
        // Explicit Direct Spawn form (opened from Topic drawer "+ 直派 Agent" or Machine island "直派 Agent")
        const initialMachineId = explicitMachineOpt || savedMachineSetting || defaultMachineId;
        const datalist = document.createElement("datalist");
        datalist.id = "pasture-topics-datalist";
        for (const p of (model.allPens || [])) {
          if (!p.isFreePasture) {
            const op = document.createElement("option");
            op.value = p.title;
            datalist.appendChild(op);
          }
        }

        machineSel = markNonCredentialField(el("select", "select"), "spawn_machine");
        machineSel.title = "这次在哪台电脑上做";
        machineSel.setAttribute("aria-label", "目标机器");
        const visibleMachines = machines.filter((m) => m && !m.hub);
        for (const m of (visibleMachines.length ? visibleMachines : machines)) {
          const op = document.createElement("option");
          op.value = m.id;
          op.textContent = m.local ? `${m.name}（本机）` : `${m.name}${m.online ? "" : " (离线)"}`;
          if (String(m.id) === initialMachineId) op.selected = true;
          machineSel.appendChild(op);
        }

        kindSel = markNonCredentialField(el("select", "select"), "spawn_kind");
        kindSel.title = "这次派哪个 Agent 引擎";
        kindSel.setAttribute("aria-label", "Agent 引擎");
        const initialKind = normModelKind(explicitKindOpt || savedKindSetting || "claude") || "claude";
        for (const [val, lbl] of BUILTIN_AGENT_KINDS) {
          const op = document.createElement("option");
          op.value = val;
          op.textContent = lbl;
          if (val === initialKind) op.selected = true;
          kindSel.appendChild(op);
        }

        spawnModelSel = markNonCredentialField(el("select", "select"), "spawn_model");
        spawnModelSel.title = "这次用哪个模型";
        spawnModelSel.setAttribute("aria-label", "模型");
        const defModOp = document.createElement("option");
        defModOp.value = "";
        defModOp.textContent = "默认模型";
        spawnModelSel.appendChild(defModOp);

        spawnEffortSel = markNonCredentialField(el("select", "select"), "spawn_effort");
        spawnEffortSel.title = "思考强度";
        spawnEffortSel.setAttribute("aria-label", "思考强度");
        const defEffOp = document.createElement("option");
        defEffOp.value = "";
        defEffOp.textContent = "默认";
        spawnEffortSel.appendChild(defEffOp);

        let spawnModelInfo = null;
        let spawnCatalogSeq = 0;
        const syncSpawnEfforts = () => {
          if (typeof document === "undefined" || !document || typeof document.createElement !== "function") return;
          const effs = effortsFor(spawnModelInfo, kindSel.value, spawnModelSel.value);
          const prevEff = spawnEffortSel.value;
          spawnEffortSel.replaceChildren();
          const dOp = document.createElement("option");
          dOp.value = "";
          const defE = (spawnModelInfo && effs.includes(spawnModelInfo.default_effort)) ? spawnModelInfo.default_effort : "";
          dOp.textContent = defE ? `默认（${EFFORT_LABELS[defE] || defE}）` : "默认";
          spawnEffortSel.appendChild(dOp);
          for (const eVal of effs) {
            const op = document.createElement("option");
            op.value = eVal;
            op.textContent = EFFORT_LABELS[eVal] || eVal;
            if (eVal === prevEff) op.selected = true;
            spawnEffortSel.appendChild(op);
          }
          spawnEffortSel.disabled = effs.length === 0;
        };
        const refreshSpawnModels = async () => {
          if (typeof document === "undefined" || !document) return;
          const seq = ++spawnCatalogSeq;
          if (!actions || typeof actions.fetchModelsCatalog !== "function") {
            syncSpawnEfforts();
            return;
          }
          const info = await actions.fetchModelsCatalog(kindSel.value, machineSel.value).catch(() => null);
          if (seq !== spawnCatalogSeq || typeof document === "undefined" || !document || typeof document.createElement !== "function") return;
          spawnModelInfo = info;
          const prevMod = spawnModelSel.value;
          spawnModelSel.replaceChildren();
          const dOp = document.createElement("option");
          dOp.value = "";
          const defName = info && info.default ? friendlyModelLabel({ id: info.default }) : "";
          dOp.textContent = defName ? `默认 · ${defName}` : "默认模型";
          spawnModelSel.appendChild(dOp);
          for (const m of (Array.isArray(info && info.models) ? info.models : [])) {
            if (!m || !m.id) continue;
            const op = document.createElement("option");
            op.value = String(m.id);
            op.textContent = friendlyModelLabel(m);
            if (String(m.id) === prevMod) op.selected = true;
            spawnModelSel.appendChild(op);
          }
          syncSpawnEfforts();
        };
        machineSel.addEventListener("change", () => { void refreshSpawnModels(); });
        kindSel.addEventListener("change", () => { spawnModelSel.value = ""; void refreshSpawnModels(); });
        spawnModelSel.addEventListener("change", syncSpawnEfforts);
        void refreshSpawnModels();

        topicInput = markNonCredentialField(el("input", "input"), "topic");
        topicInput.setAttribute("list", "pasture-topics-datalist");
        topicInput.placeholder = "例如：接口性能优化";
        topicInput.setAttribute("aria-label", "指定话题（可选）");
        topicInput.value = explicitTopicOpt;
        topicInput.addEventListener("input", () => {
          if (String(topicInput.value || "").trim() !== "") {
            if (cancelWhistleAutoJump("topic-input")) setWhistleStatus("");
          }
        });

        composer = markComposerGroup(el("div", "card whistle-spawn-composer"), "直派 Agent 任务表单");
        const topicField = el("div", "field");
        topicField.append(el("label", "", "所属话题（可选）"), topicInput, datalist);

        const machineField = el("div", "field");
        machineField.append(el("label", "", "目标机器"), machineSel);
        const kindField = el("div", "field");
        kindField.append(el("label", "", "Agent 引擎"), kindSel);
        const row1 = el("div", "row");
        row1.append(machineField, kindField);

        const modelField = el("div", "field");
        modelField.append(el("label", "", "模型"), spawnModelSel);
        const effortField = el("div", "field");
        effortField.append(el("label", "", "思考强度"), spawnEffortSel);
        const rowModel = el("div", "row");
        rowModel.append(modelField, effortField);

        const cwdField = el("div", "field");
        cwdField.append(el("label", "", "工作目录 cwd（可选）"));
        cwdInput = markNonCredentialField(el("input", "input"), "cwd");
        cwdInput.placeholder = "/path/to/workspace/...";
        cwdField.append(cwdInput);

        const lblField = el("div", "field");
        lblField.append(el("label", "", "Agent 短标签（可选）"));
        labelInput = markNonCredentialField(el("input", "input"), "agent_label");
        labelInput.placeholder = "例如：修单测";
        lblField.append(labelInput);

        const row2 = el("div", "row");
        row2.append(cwdField, lblField);

        const taskField = el("div", "field");
        taskField.append(el("label", "", "给 Agent 的任务简报（直启，不唤醒 Router）"));
        submitBtn = el("button", "btn primary reply-send-btn", "直派");
        submitBtn.type = "button";
        const wComposerRow = el("div", "reply-composer");
        wComposerRow.append(taskArea, submitBtn);
        taskField.append(wComposerRow);

        composer.append(topicField, row1, rowModel, row2, taskField, statusMsg);
      }

      taskArea.addEventListener("input", () => {
        if (String(taskArea.value || "").trim() !== "") {
          if (cancelWhistleAutoJump("input")) setWhistleStatus("");
        }
        autoResizeTask();
        syncWhistleSendDisabled();
        if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => reposition({ skipWidthSync: true }));
      });

      function renderWhistleThumbs() {
        wThumbsWrap.replaceChildren();
        wThumbsWrap.classList.toggle("hidden", pendingWhistleFiles.length === 0);
        for (const item of pendingWhistleFiles) {
          const card = el("div", "reply-thumb" + (item.status === "error" ? " error" : ""));
          const img = document.createElement("img");
          img.className = "reply-thumb-img";
          img.src = item.previewUrl;
          img.alt = item.name;
          img.addEventListener("click", () => openLightbox(item.previewUrl, item.name));
          card.append(img);
          if (item.status === "uploading") card.append(el("span", "reply-thumb-status", "上传中"));
          else if (item.status === "error") card.append(el("span", "reply-thumb-status", "失败"));
          const rm = el("button", "reply-thumb-rm", "×");
          rm.type = "button";
          rm.addEventListener("click", () => {
            const idx = pendingWhistleFiles.indexOf(item);
            if (idx >= 0) pendingWhistleFiles.splice(idx, 1);
            try { URL.revokeObjectURL(item.previewUrl); } catch (_) {}
            renderWhistleThumbs();
            syncWhistleSendDisabled();
            if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => reposition({ skipWidthSync: true }));
          });
          card.append(rm);
          wThumbsWrap.append(card);
        }
        syncWhistleSendDisabled();
        if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => reposition({ skipWidthSync: true }));
      }

      function enqueueWhistleImages(fileList) {
        const list = Array.from(fileList || []).filter((f) => f && ((f.type && f.type.startsWith("image/")) || /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(f.name || "")));
        if (!list.length) return false;
        if (cancelWhistleAutoJump("attach")) setWhistleStatus("");
        for (const rawFile of list) {
          const ext = (rawFile.type && rawFile.type.split("/")[1]) ? rawFile.type.split("/")[1].replace("jpeg", "jpg") : "png";
          const name = (rawFile.name && rawFile.name.trim()) ? rawFile.name.trim() : `粘贴的图片.${ext}`;
          const previewUrl = URL.createObjectURL(rawFile);
          const item = { id: ++wFileSeq, name, previewUrl, path: "", status: "uploading", err: "", uploadPromise: null };
          item.uploadPromise = actions.uploadFile(rawFile, name).then((res) => {
            item.path = res.path;
            item.status = "ready";
            renderWhistleThumbs();
            return res;
          }).catch((err) => {
            item.status = "error";
            item.err = err.message || "上传失败";
            renderWhistleThumbs();
            setWhistleStatus(`${name}：${item.err}`);
            throw err;
          });
          pendingWhistleFiles.push(item);
        }
        renderWhistleThumbs();
        return true;
      }

      if (wAttachBtn) wAttachBtn.addEventListener("click", () => wFileInput.click());
      wFileInput.addEventListener("change", () => {
        if (wFileInput.files && wFileInput.files.length) enqueueWhistleImages(wFileInput.files);
        wFileInput.value = "";
      });
      taskArea.addEventListener("paste", (ev) => {
        if (modeTab !== "say") return;
        const dt = ev.clipboardData;
        if (!dt) return;
        const pasted = [];
        for (const it of Array.from(dt.items || [])) {
          if (it.kind === "file" && (!it.type || it.type.startsWith("image/"))) {
            const f = it.getAsFile();
            if (f) pasted.push(f);
          }
        }
        if (!pasted.length) {
          for (const f of Array.from(dt.files || [])) {
            if (!f.type || f.type.startsWith("image/")) pasted.push(f);
          }
        }
        if (pasted.length) {
          ev.preventDefault();
          enqueueWhistleImages(pasted);
        }
      });
      taskArea.addEventListener("keydown", (ev) => {
        if (ev.repeat) return;
        if (isInlineNoteCancelKey(ev)) {
          ev.preventDefault();
          if (whistleDispatchBar && whistleDispatchBar.collapse()) return;
          close();
          return;
        }
        if (!shouldSubmitComposerKey(ev)) return;
        ev.preventDefault();
        if (ev.isTrusted) {
          wKeyTrusted = true;
          try {
            submitWhistle(ev);
          } finally {
            wKeyTrusted = false;
          }
        }
      });
      if (submitBtn) submitBtn.addEventListener("click", (ev) => submitWhistle(ev));

      // Independent re-entrancy lock (do NOT gate on submitBtn.disabled: tests
      // and some input paths may submit without firing an `input` event).
      let whistleSubmitting = false;
      async function submitWhistle(ev) {
        if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
        if (!ev || (!ev.isTrusted && !wKeyTrusted)) return;
        const textVal = taskArea.value.trim();
        if (modeTab === "say" && !textVal && pendingWhistleFiles.length === 0) return;
        if (whistleSubmitting) return;
        whistleSubmitting = true;
        cancelWhistleAutoJump("new-submit");
        const submitWhistleState = whistleDomState;
        submitBtn.disabled = true;
        setWhistleStatus(pendingWhistleFiles.length ? "正在上传图片并提交…" : "正在提交…");
        try {
          const trustedEv = ev.isTrusted ? ev : { isTrusted: true };
          const wasZenAtSubmit = Boolean(store && typeof store.getZenMode === "function" && store.getZenMode());
          const knownTopicsBeforeSubmit = (store && typeof store.snapshotKnownTopicKeys === "function")
            ? store.snapshotKnownTopicKeys()
            : null;
          const knownTopicLatestBeforeSubmit = (store && typeof store.snapshotKnownTopicLatestMs === "function")
            ? store.snapshotKnownTopicLatestMs()
            : null;
          const submitStartedAtMs = Date.now();
          const submittedTopic = modeTab === "say"
            ? explicitTopicOpt
            : String((topicInput && topicInput.value) || "").trim();
          let sentRes = null;
          let clientMsgId = "";
          if (modeTab === "say") {
            if (pendingWhistleFiles.length) await Promise.all(pendingWhistleFiles.map((it) => it.uploadPromise));
            const readyFiles = pendingWhistleFiles.filter((it) => it.status === "ready" && it.path);
            if (readyFiles.length !== pendingWhistleFiles.length) throw new Error("有图片上传失败，请移除后重试");
            const dispatchPayload = whistleDispatchBar
              ? whistleDispatchBar.resolvePayload()
              : { machine: "", kind: "", model: "", effort: "" };
            clientMsgId = (actions && typeof actions.newClientMsgId === "function")
              ? actions.newClientMsgId("whistle")
              : `pasture_whistle_${submitStartedAtMs.toString(36)}_${Math.random().toString(16).slice(2, 10)}`;
            sentRes = await actions.whistleSay(trustedEv, {
              text: textVal,
              files: readyFiles,
              topic: submittedTopic,
              machine: dispatchPayload.machine,
              kind: dispatchPayload.kind,
              ...(dispatchPayload.model ? { model: dispatchPayload.model } : {}),
              ...(dispatchPayload.effort ? { effort: dispatchPayload.effort } : {}),
              clientMsgId,
            });
            for (const it of pendingWhistleFiles) { try { URL.revokeObjectURL(it.previewUrl); } catch (_) {} }
            pendingWhistleFiles.length = 0;
            renderWhistleThumbs();
          } else {
            sentRes = await actions.directSpawn(trustedEv, {
              task: textVal,
              topic: submittedTopic,
              machine: machineSel ? machineSel.value : "",
              kind: kindSel ? kindSel.value : "",
              model: spawnModelSel ? spawnModelSel.value : "",
              effort: (spawnEffortSel && !spawnEffortSel.disabled) ? spawnEffortSel.value : "",
              cwd: cwdInput ? cwdInput.value : "",
              label: labelInput ? labelInput.value : "",
            });
          }
          const submitElapsedMs = Math.max(0, Date.now() - submitStartedAtMs);
          const interactedWhistleTopic = String(
            submittedTopic
            || (sentRes && typeof sentRes === "object" ? (sentRes.topic || sentRes.entry?.topic || "") : "")
          ).trim();
          if (interactedWhistleTopic && store && typeof store.recordTopicInteraction === "function") {
            store.recordTopicInteraction(interactedWhistleTopic, Date.now());
          }
          let zenEnrollRes = null;
          if (wasZenAtSubmit && store && typeof store.registerZenTopicCreation === "function") {
            zenEnrollRes = store.registerZenTopicCreation({
              explicitTopic: submittedTopic,
              clientMsgId,
              sentRes,
              text: textVal,
              knownTopicKeys: knownTopicsBeforeSubmit,
              elapsedMs: submitElapsedMs,
            });
          }
          taskArea.value = "";
          autoResizeTask();
          syncWhistleSendDisabled();
          const stillOnSameWhistle = Boolean(
            currentView
            && currentView.type === "whistle"
            && whistleDomState === submitWhistleState
            && String(taskArea.value || "").trim() === ""
            && pendingWhistleFiles.length === 0
          );
          if (stillOnSameWhistle && store && typeof store.registerWhistleAutoJump === "function") {
            store.registerWhistleAutoJump({
              modeTab,
              explicitTopic: submittedTopic,
              clientMsgId,
              sentRes,
              text: textVal,
              knownTopicKeys: knownTopicsBeforeSubmit,
              knownTopicLatestMs: knownTopicLatestBeforeSubmit,
              elapsedMs: submitElapsedMs,
            });
          }
          const skinCopy = getSkinCopy();
          if (wasZenAtSubmit) {
            const enrolledNow = Boolean(zenEnrollRes && zenEnrollRes.enrolledTopicKey);
            setWhistleStatus(modeTab === "say"
              ? (enrolledNow
                ? `已发送，新${skinCopy.unit}已自动加入 Zen 专注空间，归类完成后将自动跳转至对应话题。`
                : `已发送，归类完成后将自动加入 Zen 专注空间并自动跳转至对应话题。`)
              : (enrolledNow
                ? `已直派 Agent，话题已自动加入 Zen 专注空间，归类完成后将自动跳转至对应话题。`
                : `已直派 Agent，归类完成后将自动加入 Zen 专注空间并自动跳转至对应话题。`));
          } else {
            setWhistleStatus(modeTab === "say"
              ? `已发送，归类完成后将自动跳转至对应话题。`
              : `已直派 Agent，归类完成后将自动跳转至对应话题。`);
          }
          if (stillOnSameWhistle && tryCompleteWhistleAutoJump(store.getModel())) {
            return;
          }
          if (typeof taskArea.focus === "function") {
            try { taskArea.focus({ preventScroll: true }); } catch (_) { taskArea.focus(); }
          }
        } catch (err) {
          setWhistleStatus(err.message || "发送失败");
          toast(err.message || "发送失败", true);
        } finally {
          syncWhistleSendDisabled();
          whistleSubmitting = false;
        }
      }
      bodyEl.appendChild(composer);

      // Auto-focus main composer textarea immediately on whistle open (sync for gesture activation + next-frame guard)
      const focusWhistleInput = () => {
        if (!currentView || currentView.type !== "whistle") return;
        if (typeof taskArea.focus === "function") {
          try { taskArea.focus({ preventScroll: true }); } catch (_) { taskArea.focus(); }
        }
      };
      focusWhistleInput();
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => {
          if (!currentView || currentView.type !== "whistle") return;
          const ae = typeof document !== "undefined" ? document.activeElement : null;
          if (!ae || !root.contains(ae) || ae === document.body) {
            focusWhistleInput();
          }
        });
      }
    }

    /* ---------------- 2. Agent Live Drawer (Terminal SSE + Ask + Send + Stop) ---------------- */
    function renderAgent(model, agentName, opts) {
      const ag = model.liveAgents.find(a => a.name === agentName) || model.barnAgents.find(a => a.name === agentName);
      if (!ag) {
        setHeader("Agent 已离场", agentName);
        const sc = getSkinCopy();
        bodyEl.replaceChildren(el("div", "card-meta", `该 Agent 已休眠或归仓，可在右侧「${sc.barn}」查阅历史并唤回。`));
        return;
      }

      const tab = opts.tab || "log"; // "log" | "screen" | "detail"
      const headControls = el("div", "row-wrap");
      if (opts.backTopic) {
        const backBtn = el("button", "btn sm", "← 话题");
        backBtn.type = "button";
        backBtn.addEventListener("click", () => open("topic", opts.backTopic));
        headControls.append(backBtn);
      }
      const nativeLink = el("a", "btn sm", "↗ 原生");
      nativeLink.href = `../../#/w/${encodeURIComponent(ag.name)}`;
      nativeLink.title = "在 Collie 原界面打开该 Agent";
      headControls.append(nativeLink);

      setHeader(
        `⚙ ${ag.label}`,
        `${ag.engine.label}${ag.model ? " / " + ag.model : ""}${ag.effort ? " · " + ag.effort : ""}${ag.machine ? " @ " + ag.machine : " · 本机"}`,
        headControls
      );
      bodyEl.replaceChildren();

      // Status & metadata card
      const metaCard = el("div", "card" + (ag.state === "attention" ? " attention" : ""));
      const mHead = el("div", "card-head");
      mHead.append(
        el("span", "badge " + ag.state, ag.silencedBlocked ? "处理中（宽限缓冲）" : ag.stateLabel),
        el("span", "card-meta", `运行时长 ${ag.uptime || "--"}${ag.topic ? " · " + ag.topic : ""}`)
      );
      metaCard.append(mHead);
      if (ag.cwd) metaCard.append(el("div", "card-meta", `cwd: ${ag.cwd}`));
      if (ag.todo && ag.todo.total > 0) {
        metaCard.append(el("div", "card-meta", `Todo 进度：${ag.todo.done}/${ag.todo.total}${ag.todo.current ? " · " + ag.todo.current : ""}`));
      }
      bodyEl.appendChild(metaCard);

      // Real blocked approval bar (ONLY when status==="blocked" && !askSilenced)
      if (ag.state === "attention" && ag.status === "blocked" && !ag.askSilenced && ag.paneId) {
        const askCard = el("div", "card attention");
        const askHead = el("div", "card-head");
        askHead.append(labelWithIcon("warn", "终端弹窗待答（直连回复，不唤醒 Router）", 14));
        askCard.append(askHead);
        const askBody = el("div", "card-meta", "正在读取终端审批选项…");
        askCard.append(askBody);
        bodyEl.appendChild(askCard);

        actions.fetchPaneAsk(ag.paneId).then((res) => {
          if (!currentView || currentView.id !== agentName) return;
          askBody.replaceChildren();
          if (!res || !res.asking || !res.approval) {
            askBody.textContent = "终端当前未检测到结构化选项，可在实时日志查看或直接追问。";
            return;
          }
          const ap = res.approval;
          if (ap.question || ap.title) askBody.append(el("div", "card-text", ap.question || ap.title));
          const btnRow = el("div", "row-wrap decision-opt-row");
          btnRow.style.marginTop = "6px";
          const choices = Array.isArray(ap.choices) ? ap.choices : [];
          choices.forEach((ch, idx) => {
            const b = el("button", "btn decision-opt-btn" + (idx === 0 ? " attn" : ""), `${idx + 1}. ${ch.label}`);
            b.type = "button";
            b.addEventListener("click", async (ev) => {
              if (!ev.isTrusted) return;
              b.disabled = true;
              try {
                await actions.answerAgent(ev, ag.name, String(idx + 1));
                if (ag.topic && store && typeof store.recordTopicInteraction === "function") {
                  store.recordTopicInteraction(ag.topic, Date.now());
                }
                toast(`已向 ${ag.label} 回复选项 ${idx + 1}`);
              } catch (err) {
                toast(err.message || "回答失败", true);
                b.disabled = false;
              }
            });
            btnRow.append(b);
          });
          const escBtn = el("button", "btn decision-opt-btn decision-dismiss-btn", "发送 Esc");
          escBtn.type = "button";
          escBtn.addEventListener("click", async (ev) => {
            if (!ev.isTrusted) return;
            escBtn.disabled = true;
            try {
              await actions.answerAgent(ev, ag.name, "esc");
              if (ag.topic && store && typeof store.recordTopicInteraction === "function") {
                store.recordTopicInteraction(ag.topic, Date.now());
              }
              toast(`已向 ${ag.label} 发送 Esc`);
            } catch (err) {
              toast(err.message || "发送 Esc 失败", true);
              escBtn.disabled = false;
            }
          });
          btnRow.append(escBtn);
          askBody.append(btnRow);
        }).catch(() => {
          askBody.textContent = "未能拉取终端选项，请在日志中核对。";
        });
      }

      // Tabs: Live Log / ANSI Screen / Task & Report
      const tabs = el("div", "tabs");
      for (const [k, label] of [["log", "实时日志"], ["screen", "终端原屏"], ["detail", "任务与汇报"]]) {
        const b = el("button", "tab-btn" + (tab === k ? " active" : ""), label);
        b.type = "button";
        b.addEventListener("click", () => {
          currentView.opts.tab = k;
          closePaneStream();
          render();
        });
        tabs.append(b);
      }
      bodyEl.appendChild(tabs);

      if (tab === "log" || tab === "screen") {
        const tMeta = el("div", "term-meta");
        const streamStatus = el("span", "", ag.paneId ? "按需连线中（关闭抽屉即断连）" : "该 Agent 当前无活跃终端 Pane");
        const autoFollowChk = el("span", "", "自动滚底：开");
        tMeta.append(streamStatus, autoFollowChk);
        const term = el("pre", "term-box", "加载终端快照中…");
        bodyEl.append(tMeta, term);

        let followBottom = true;
        term.addEventListener("scroll", () => {
          const atBottom = term.scrollHeight - term.scrollTop - term.clientHeight < 28;
          followBottom = atBottom;
          autoFollowChk.textContent = followBottom ? "自动滚底：开" : "自动滚底：暂停";
        });

        // Instant first-frame preview via super/show
        if (tab === "log" && ag.state !== "barn") {
          actions.fetchWorkerScreen(ag.name).then((txt) => {
            if (!currentView || currentView.id !== agentName || currentView.opts.tab === "detail") return;
            if (typeof txt === "string" && txt.trim()) {
              term.textContent = txt;
              if (followBottom) term.scrollTop = term.scrollHeight;
            }
          }).catch(() => {});
        }

        // On-demand single SSE stream (closed immediately on close or tab switch)
        if (ag.paneId && ag.state !== "barn") {
          const mode = tab === "screen" ? "screen" : "log";
          paneEs = new EventSource(`../../api/panes/${encodeURIComponent(ag.paneId)}/stream?mode=${mode}`);
          paneEs.addEventListener("open", () => {
            streamStatus.textContent = mode === "screen" ? "● 终端原屏实时流已连" : "● 实时日志流已连";
          });
          paneEs.addEventListener("frame", (ev) => {
            try {
              const frame = JSON.parse(ev.data);
              if (mode === "screen") renderAnsiToNode(term, frame.text || "");
              else term.textContent = frame.text || "(暂无输出)";
              if (followBottom) term.scrollTop = term.scrollHeight;
            } catch (_) {}
          });
          paneEs.addEventListener("gone", () => {
            streamStatus.textContent = "终端会话已结束";
            closePaneStream();
          });
          paneEs.addEventListener("error", () => {
            streamStatus.textContent = "终端流重连中…";
          });
        }
      } else {
        // Detail tab: fetch unclipped full worker record
        const detailWrap = el("div", "card");
        detailWrap.append(el("div", "card-meta", "正在加载完整任务与汇报…"));
        bodyEl.appendChild(detailWrap);
        actions.fetchWorkerDetail(ag.name).then((full) => {
          if (!currentView || currentView.id !== agentName) return;
          detailWrap.replaceChildren();
          const w = full?.worker || full || ag;
          detailWrap.append(el("div", "card-head", "任务简报"));
          detailWrap.append(el("div", "card-text", w.task || "(无)"));
          if (w.last_report) {
            detailWrap.append(el("div", "card-head", "最新汇报"));
            detailWrap.append(el("div", "card-text", w.last_report));
          }
          if (w.last_error) {
            detailWrap.append(el("div", "warn-box", `最近错误：${w.last_error}`));
          }
        }).catch(() => {
          detailWrap.replaceChildren(
            el("div", "card-head", "任务简报"),
            el("div", "card-text", ag.task || "(无)"),
            ...(ag.lastReport ? [el("div", "card-head", "最新汇报"), el("div", "card-text", ag.lastReport)] : [])
          );
        });
      }

      // Footer controls for live Agent: direct follow-up + graceful stop
      if (ag.state !== "barn") {
        footEl.classList.remove("hidden");
        footEl.replaceChildren();
        const followRow = markComposerGroup(el("div", "row"), "直接追问 Agent");
        const inp = markNonCredentialField(el("input", "input"), "agent_followup");
        inp.placeholder = `直接追问 ${ag.label}（不唤醒 Router）…`;
        const sendBtn = el("button", "btn primary sm", "发送");
        sendBtn.type = "button";
        sendBtn.style.flex = "0 0 auto";
        followRow.append(inp, sendBtn);
        let followSubmitting = false;
        const submitFollow = async (ev) => {
          ev.preventDefault();
          if (!ev.isTrusted || !inp.value.trim()) return;
          // Independent re-entrancy lock: a disabled button no longer blocks
          // repeated Enter keydown once the composer is a plain div.
          if (followSubmitting) return;
          followSubmitting = true;
          sendBtn.disabled = true;
          try {
            await actions.sendToAgent(ev, ag.name, inp.value);
            if (ag.topic && store && typeof store.recordTopicInteraction === "function") {
              store.recordTopicInteraction(ag.topic, Date.now());
            }
            inp.value = "";
            toast(`已直接发送给 ${ag.label}`);
          } catch (err) {
            toast(err.message || "发送失败", true);
          } finally {
            sendBtn.disabled = false;
            followSubmitting = false;
          }
        };
        sendBtn.addEventListener("click", submitFollow);
        inp.addEventListener("keydown", (ev) => {
          if (ev.repeat) return;
          if (shouldSubmitComposerKey(ev)) {
            ev.preventDefault();
            submitFollow(ev);
          }
        });

        const ctrlRow = el("div", "row-wrap");
        ctrlRow.style.justifyContent = "space-between";
        let confirmArmed = false;
        const stopBtn = el("button", "btn danger sm");
        stopBtn.append(labelWithIcon("stop", "停机归仓（保留 Session）", 12));
        stopBtn.type = "button";
        stopBtn.addEventListener("click", async (ev) => {
          if (!ev.isTrusted) return;
          if (!confirmArmed) {
            confirmArmed = true;
            stopBtn.textContent = "再次点击确认停机归仓";
            setTimeout(() => {
              if (confirmArmed) { confirmArmed = false; stopBtn.replaceChildren(labelWithIcon("stop", "停机归仓（保留 Session）", 12)); }
            }, 4000);
            return;
          }
          stopBtn.disabled = true;
          try {
            await actions.stopAgent(ev, ag.name, false);
            toast(`${ag.label} 已优雅停机并收入${getSkinCopy().barn}`);
            close();
          } catch (err) {
            toast(err.message || "停机失败", true);
            stopBtn.disabled = false;
          }
        });
        ctrlRow.append(el("span", "card-meta", `保留上下文，可从${getSkinCopy().barn}随时唤回`), stopBtn);
        footEl.append(followRow, ctrlRow);
      }
    }

    /* ---------------- 3. In-place Decision Drawer (--opt / switch / --check) ---------------- */
    function handleDecisionCardResolved(cardId, focusTopicKey, choiceInfo) {
      if (store && typeof store.markCardResolved === "function") {
        store.markCardResolved(cardId, choiceInfo);
      }
      if (focusTopicKey && typeof onFocusTopic === "function") {
        onFocusTopic(focusTopicKey);
      }
      const nextModel = store ? store.getModel() : null;
      if (!currentView || currentView.type !== "decision") return;
      const remainingAll = nextModel ? [...(nextModel.attentionCards || []), ...(nextModel.reviewCards || [])] : [];
      if (!remainingAll.length) {
        close();
      } else {
        lastRenderedViewSig = computeViewSignature(nextModel, currentView);
        renderDecision(nextModel, currentView.id);
        reposition();
      }
    }

    /**
     * Build inline decision option buttons + native Collie 「补充一句」 inline input + dismiss control.
     * Shared across Topic Popover (embedded directly at the bottom of the original .chat-msg bubble),
     * unhydrated orphan fallback, and the standalone Decision Mailbox popover.
     */
    function buildInlineDecisionControls({ card, topic, onSettled }) {
      const eid = String((card && (card.entryId || card.id)) || "").trim();
      const isSwitch = card.kind === "switch";
      const wrap = el("div", "chat-msg-decision-wrap" + (isSwitch ? " is-switch" : ""));
      if (card && card.id) wrap.dataset.decisionCard = String(card.id);
      if (eid) wrap.dataset.decisionEntry = eid;

      if (card.externalApproval) {
        const warn = el("div", "warn-box");
        warn.append(labelWithIcon("lock", `涉及外部写入授权（${card.approvalAction}）：批准前请核对完整原文。`, 13));
        wrap.append(warn);
      }

      const statusLine = el("div", "card-meta decision-inline-status");
      statusLine.hidden = true;
      let busy = false;

      const setStatus = (msg) => {
        const txt = String(msg || "").trim();
        statusLine.textContent = txt;
        statusLine.hidden = !txt;
      };

      const setBusy = (nextBusy) => {
        busy = Boolean(nextBusy);
        wrap.querySelectorAll("button, textarea").forEach((ctrl) => {
          if (nextBusy) {
            ctrl.disabled = true;
          } else if (ctrl.classList && ctrl.classList.contains("decision-inline-send")) {
            const taEl = wrap.querySelector(".decision-inline-ta");
            ctrl.disabled = !String(taEl ? taEl.value : "").trim();
          } else {
            ctrl.disabled = false;
          }
        });
      };

      const clearInlineState = () => {
        if (eid) {
          inlineDecisionDrafts.delete(eid);
          if (openInlineDecisionId === eid) openInlineDecisionId = null;
        }
      };

      if (card.isAttention && Array.isArray(card.options) && card.options.length > 0) {
        const optRow = el("div", "row-wrap decision-opt-row");
        card.options.forEach((optLabel, idx) => {
          const btn = el("button", "btn decision-opt-btn" + (idx === 0 ? " attn" : ""), optLabel);
          btn.type = "button";
          btn.dataset.decisionOpt = String(optLabel);
          if (card.externalApproval) btn.title = "此选项可能授权外部写入，请先核对原文";
          btn.addEventListener("click", async (ev) => {
            if (!ev.isTrusted || busy) return;
            setBusy(true);
            setStatus("正在提交…");
            try {
              await actions.pickDecision(ev, card, idx, { topic });
              const interactedDecisionTopic = String(topic || card?.topic || "").trim();
              if (interactedDecisionTopic && store && typeof store.recordTopicInteraction === "function") {
                store.recordTopicInteraction(interactedDecisionTopic, Date.now());
              }
              clearInlineState();
              toast(`已拍板：${optLabel}`);
              if (
                penDomState
                && interactedDecisionTopic
                && penDomState.penKey === interactedDecisionTopic
                && typeof penDomState.armTopicLocalSend === "function"
                && !isAutoCloseDrawerAfterActionEnabled()
              ) {
                penDomState.armTopicLocalSend("");
              }
              // Silent submit: do not trigger whistleRally / disturb other resting sheep
              if (typeof onSettled === "function") {
                onSettled(true, { state: "picked", text: optLabel, at: new Date().toISOString() });
              }
            } catch (err) {
              setStatus(err.message || "提交失败");
              toast(err.message || "提交失败", true);
              setBusy(false);
            }
          });
          optRow.append(btn);
        });
        wrap.append(optRow);

        const auxRow = el("div", "decision-aux-row");
        if (!isSwitch) {
          const savedDraft = eid ? String(inlineDecisionDrafts.get(eid) || "") : "";
          const isOpenInitially = Boolean(eid && openInlineDecisionId === eid);
          if (isOpenInitially) wrap.classList.add("is-inline-open");

          const toggleBtn = el("button", "decision-note-toggle");
          toggleBtn.type = "button";
          if (eid) toggleBtn.dataset.toggleInline = eid;
          toggleBtn.setAttribute("aria-expanded", isOpenInitially ? "true" : "false");
          toggleBtn.hidden = isOpenInitially;
          const draftDot = el("span", "draft-dot");
          draftDot.setAttribute("aria-label", "有草稿");
          draftDot.hidden = !savedDraft.trim();
          toggleBtn.append(svgIcon("edit", 13), el("span", "", "补充一句"), draftDot);

          const inlineForm = markComposerGroup(el("div", "decision-inline-form"), "决策补充说明");
          if (eid) inlineForm.dataset.inlineBox = eid;
          inlineForm.hidden = !isOpenInitially;

          const ta = markNonCredentialField(el("textarea", "decision-inline-ta"), "decision_note");
          ta.rows = 1;
          ta.placeholder = "补充一句…";
          ta.setAttribute("aria-label", "补充一句");
          ta.setAttribute("enterkeyhint", "send");
          if (eid) ta.dataset.inlineInput = eid;
          ta.value = savedDraft;

          const growTa = () => {
            ta.style.height = "auto";
            const sh = Number(ta.scrollHeight || 0);
            if (sh > 0) {
              ta.style.height = `${Math.min(120, Math.max(24, sh))}px`;
            }
            const isMulti = String(ta.value || "").includes("\n") || sh > 34;
            inlineForm.classList.toggle("is-multiline", isMulti);
          };

          const acts = el("div", "decision-inline-acts");
          const cancelBtn = el("button", "decision-inline-cancel");
          cancelBtn.type = "button";
          if (eid) cancelBtn.dataset.inlineCancel = eid;
          cancelBtn.title = "取消 (Esc)";
          cancelBtn.setAttribute("aria-label", "取消");
          cancelBtn.append(svgIcon("close", 12));

          const sendBtn = el("button", "decision-inline-send");
          sendBtn.type = "button";
          if (eid) sendBtn.dataset.inlineSend = eid;
          sendBtn.title = "发送 (Enter)";
          sendBtn.setAttribute("aria-label", "发送");
          sendBtn.disabled = !savedDraft.trim();
          sendBtn.append(svgIcon("sendUp", 13));

          acts.append(cancelBtn, sendBtn);
          inlineForm.append(ta, acts);

          const openInline = () => {
            if (eid) openInlineDecisionId = eid;
            wrap.classList.add("is-inline-open");
            toggleBtn.hidden = true;
            toggleBtn.setAttribute("aria-expanded", "true");
            inlineForm.hidden = false;
            growTa();
            if (typeof ta.focus === "function") {
              try { ta.focus({ preventScroll: true }); } catch (_) { ta.focus(); }
            }
            if (typeof ta.setSelectionRange === "function") {
              const end = ta.value.length;
              try { ta.setSelectionRange(end, end); } catch (_) {}
            }
            if (penDomState && typeof penDomState.syncPendingFloatBar === "function") {
              penDomState.syncPendingFloatBar();
            }
          };

          const closeInline = (restoreFocus) => {
            if (eid && openInlineDecisionId === eid) openInlineDecisionId = null;
            wrap.classList.remove("is-inline-open");
            inlineForm.hidden = true;
            toggleBtn.hidden = false;
            toggleBtn.setAttribute("aria-expanded", "false");
            draftDot.hidden = !String(ta.value || "").trim();
            if (restoreFocus && typeof toggleBtn.focus === "function") {
              try { toggleBtn.focus({ preventScroll: true }); } catch (_) { toggleBtn.focus(); }
            }
          };

          const submitNote = async (ev) => {
            if (!ev || !ev.isTrusted || busy) return;
            const clean = String(ta.value || "").trim();
            if (!clean) return;
            setBusy(true);
            setStatus("正在发送补充…");
            try {
              await actions.replyDecision(ev, card, clean, { topic });
              const interactedReplyTopic = String(topic || card?.topic || "").trim();
              if (interactedReplyTopic && store && typeof store.recordTopicInteraction === "function") {
                store.recordTopicInteraction(interactedReplyTopic, Date.now());
              }
              clearInlineState();
              ta.value = "";
              toast("已补充回复");
              if (
                penDomState
                && interactedReplyTopic
                && penDomState.penKey === interactedReplyTopic
                && typeof penDomState.armTopicLocalSend === "function"
                && !isAutoCloseDrawerAfterActionEnabled()
              ) {
                penDomState.armTopicLocalSend("");
              }
              if (typeof onSettled === "function") {
                onSettled(true, { state: "custom", text: clean, at: new Date().toISOString() });
              }
            } catch (err) {
              setStatus(err.message || "发送失败");
              toast(err.message || "发送失败", true);
              setBusy(false);
            }
          };

          toggleBtn.addEventListener("click", (ev) => {
            ev.preventDefault();
            openInline();
          });
          cancelBtn.addEventListener("click", (ev) => {
            ev.preventDefault();
            closeInline(true);
          });
          ta.addEventListener("input", () => {
            if (eid) inlineDecisionDrafts.set(eid, ta.value);
            const hasVal = Boolean(String(ta.value || "").trim());
            sendBtn.disabled = !hasVal;
            draftDot.hidden = !hasVal;
            growTa();
          });
          ta.addEventListener("keydown", (ev) => {
            if (shouldSubmitComposerKey(ev)) {
              ev.preventDefault();
              if (!ev.repeat && String(ta.value || "").trim()) {
                submitNote(ev);
              }
            } else if (isInlineNoteCancelKey(ev)) {
              ev.preventDefault();
              ev.stopPropagation();
              closeInline(true);
            }
          });
          sendBtn.addEventListener("click", (ev) => submitNote(ev));

          auxRow.append(toggleBtn, inlineForm);
        }

        const dismissB = el("button", "decision-dismiss-pill", "收起");
        dismissB.type = "button";
        dismissB.title = "仅收起卡片，不唤醒 Router";
        dismissB.addEventListener("click", async (ev) => {
          if (!ev.isTrusted || busy) return;
          setBusy(true);
          try {
            await actions.dismissCard(ev, card.id);
            clearInlineState();
            toast("已收起");
            if (typeof onSettled === "function") {
              onSettled(false, { state: "dismissed", text: "" });
            }
          } catch (err) {
            toast(err.message || "收起失败", true);
            setBusy(false);
          }
        });
        auxRow.append(dismissB);
        wrap.append(auxRow);
      } else {
        const auxRow = el("div", "decision-aux-row");
        const dismissB = el("button", "btn sm", "✓ 已阅收起");
        dismissB.type = "button";
        dismissB.title = "仅收起卡片，不唤醒 Router";
        dismissB.addEventListener("click", async (ev) => {
          if (!ev.isTrusted || busy) return;
          setBusy(true);
          try {
            await actions.dismissCard(ev, card.id);
            clearInlineState();
            toast("已阅收起");
            if (typeof onSettled === "function") {
              onSettled(false, { state: "dismissed", text: "" });
            }
          } catch (err) {
            toast(err.message || "收起失败", true);
            setBusy(false);
          }
        });
        auxRow.append(dismissB);
        wrap.append(auxRow);
      }

      wrap.append(statusLine);
      return wrap;
    }

    function renderDecision(model, penKeyOrCardId) {
      const allCards = [...model.attentionCards, ...model.reviewCards];
      const filtered = penKeyOrCardId
        ? allCards.filter(c => c.id === penKeyOrCardId || (c.topic || "__free__") === penKeyOrCardId)
        : allCards;
      const cards = filtered.length ? filtered : allCards;

      setHeader(
        "原地拍板与待阅便签",
        `待拍板 ${model.attentionCards.length} 条 · 待阅便签 ${model.reviewCards.length} 条`,
        null,
        "mail"
      );
      bodyEl.replaceChildren();

      if (!cards.length) {
        bodyEl.appendChild(el("div", "card", "当前牧场没有待拍板卡片或待阅便签，一切井然有序。"));
        return;
      }

      for (const card of cards) {
        const penMatch = card.topic && Array.isArray(model.allPens)
          ? model.allPens.find((p) => p.key === card.topic || p.title === card.topic)
          : null;
        const content = resolvePendingCardContent(card, penMatch ? penMatch.entries : null);

        const box = el("div", "card" + (card.isAttention ? " attention" : ""));
        box.dataset.cardId = card.id;
        if (content.entryId) box.dataset.entryId = content.entryId;
        const head = el("div", "card-head");
        const headRight = el("div", "pending-card-head-right");
        if (card.topic && penMatch) {
          const jumpTopicBtn = el("button", "pending-locate-btn", "↗ 查看话题");
          jumpTopicBtn.type = "button";
          jumpTopicBtn.title = `打开话题「${card.topic}」完整对话`;
          jumpTopicBtn.addEventListener("click", () => open("topic", penMatch.key));
          headRight.append(jumpTopicBtn);
        }
        headRight.append(
          el("span", "badge " + (card.isAttention ? "attention" : "review"),
            card.kind === "switch" ? "额度恢复切换" : card.isAttention ? "待你拍板" : "待阅便签 (--check)")
        );
        head.append(
          el("span", "", card.topic || "主线消息"),
          headRight
        );
        box.append(head);

        // External-write safety shield warning
        if (card.externalApproval) {
          const warn = el("div", "warn-box");
          warn.append(labelWithIcon("lock", `涉及外部写入授权（${card.approvalAction}）：点击批准选项前请务必核对下方完整草稿。`, 13));
          box.append(warn);
        }

        // Full Markdown body — never truncated to summary!
        const fullBody = el("div", "card-text pending-card-body");
        renderRichText(fullBody, content.text, content.files, { pen: penMatch });
        box.append(fullBody);

        if (!content.hasFullEntry && content.entryId && entryHydrateInFlight.has(content.entryId)) {
          box.append(el("div", "card-meta pending-hydrating-hint", "正在补拉完整正文…"));
        }

        const controls = buildInlineDecisionControls({
          card: { ...card, externalApproval: false },
          topic: card.topic || "",
          onSettled: (focusTopic, choiceInfo) => {
            handleDecisionCardResolved(card.id, focusTopic ? (card.topic || "") : "", choiceInfo);
          },
        });
        box.append(controls);
        bodyEl.appendChild(box);
      }
    }

    /* ---------------- 4. Topic-first Primary Popover (Conversation + Quick Reply + Collapsed Exec Details) ---------------- */
    function renderPen(model, penKey) {
      if (penDomState && typeof penDomState.cleanupPendingFloat === "function") {
        penDomState.cleanupPendingFloat();
      }
      if (penDomState && penDomState.dispatchBar) penDomState.dispatchBar.destroy();
      penDomState = null;
      const pen = resolvePenForView(model, penKey, currentView && currentView.id === penKey ? currentView.opts : null);
      if (!pen) { close(); return; }
      const s = global.ColliePastureStore;

      const msgEntries = Array.isArray(pen.entries) ? pen.entries : [];
      const latestAtIso = (msgEntries.length && msgEntries[msgEntries.length - 1]?.at) || pen.latestAt || "";
      const subParts = [];
      if (latestAtIso) {
        const ago = s.formatDuration(latestAtIso);
        if (ago) subParts.push(`最近更新 ${ago}前`);
      }
      if (msgEntries.length > 0) subParts.push(`共 ${msgEntries.length} 条消息`);
      else if (pen.isArchive && pen.hitCount > 0) subParts.push(`命中 ${pen.hitCount} 条`);
      if (pen.workingCount > 0) subParts.push(`${pen.workingCount} 个 Agent 执行中`);
      if (pen.attentionCards.length > 0) subParts.push(`${pen.attentionCards.length} 条待拍板`);
      if (pen.attentionAgentCount > 0) subParts.push(`${pen.attentionAgentCount} 个终端待答`);
      if (pen.hasWaitingTimer) subParts.push(`定时 ${pen.timerCountdown || "等待中"}`);
      if (pen.isArchive) subParts.push("历史归档");
      if (!subParts.length) subParts.push("暂无消息记录 · 可在下方直接回复");

      const headExtra = el("div", "row-wrap");
      headExtra.style.gap = "4px";
      const svgNSHead = "http://www.w3.org/2000/svg";

      let zenBtn = null;
      function syncTopicZenBtn() {
        if (!zenBtn) return;
        const inZen = Boolean(store && typeof store.isZenTopic === "function" && store.isZenTopic(pen.key));
        zenBtn.classList.toggle("active", inZen);
        zenBtn.setAttribute("aria-pressed", String(inZen));
        zenBtn.textContent = inZen ? "Zen ✓" : "+ Zen";
        zenBtn.title = inZen
          ? "已加入 Zen 专注名单（与 Collie 原生置顶独立）· 点击移出"
          : "加入 Zen 专注名单（独立于 Collie 原生置顶，开启 Zen 模式后仅聚焦展示）";
      }

      // Subtle single-topic refresh button (GET /api/super/topics/view?topic=...)
      if (!pen.isFreePasture) {
        if (!pen.isTimerOnly && (typeof onToggleZenTopic === "function" || (store && typeof store.toggleZenTopic === "function"))) {
          zenBtn = el("button", "btn sm topic-zen-btn", "+ Zen");
          zenBtn.type = "button";
          syncTopicZenBtn();
          zenBtn.addEventListener("click", () => {
            if (typeof onToggleZenTopic === "function") {
              onToggleZenTopic(pen.key, pen.title);
            } else if (store && typeof store.toggleZenTopic === "function") {
              const nextInZen = store.toggleZenTopic(pen.key);
              toast(nextInZen ? `已将「${pen.title}」加入 Zen 专注` : `已将「${pen.title}」移出 Zen 专注`);
            }
            syncTopicZenBtn();
          });
          headExtra.append(zenBtn);
        }

        // One-click single-topic zone override selector (auto-classified by default)
        const availZones = Array.isArray(model?.zones) && model.zones.length
          ? model.zones
          : (store && typeof store.getZoneRules === "function" ? store.getZoneRules() : []);
        if (!pen.isTimerOnly && availZones.length > 0 && (typeof onSetTopicZone === "function" || (store && typeof store.setTopicZoneOverride === "function"))) {
          const zoneSel = el("select", "topic-zone-select");
          zoneSel.setAttribute("aria-label", "切换所属牧区");
          const curOverride = store && typeof store.getTopicZoneOverride === "function"
            ? store.getTopicZoneOverride(pen.key)
            : (pen.zoneManual ? String(pen.zoneId || "") : "");
          const autoLbl = pen.autoZoneLabel || pen.zoneLabel || "日常其他";
          const autoOpt = document.createElement("option");
          autoOpt.value = "__auto__";
          autoOpt.textContent = `自动·${autoLbl}`;
          if (!curOverride) autoOpt.selected = true;
          zoneSel.appendChild(autoOpt);
          for (const z of availZones) {
            const opt = document.createElement("option");
            opt.value = z.id;
            opt.textContent = z.name;
            if (curOverride === z.id) opt.selected = true;
            zoneSel.appendChild(opt);
          }
          zoneSel.value = curOverride || "__auto__";
          zoneSel.classList.toggle("is-manual", Boolean(curOverride));
          zoneSel.title = curOverride
            ? `已手动指定牧区：${pen.zoneLabel || curOverride}（点击改区或恢复自动）`
            : `自动分牧区：${autoLbl}（点击可手动覆盖单话题所属牧区）`;
          zoneSel.addEventListener("change", () => {
            const val = zoneSel.value;
            const nextId = val === "__auto__" ? null : val;
            if (typeof onSetTopicZone === "function") {
              onSetTopicZone(pen.key, nextId, pen.title);
            } else if (store && typeof store.setTopicZoneOverride === "function") {
              store.setTopicZoneOverride(pen.key, nextId);
              const matched = availZones.find((z) => z.id === nextId);
              toast(matched
                ? `已将「${pen.title}」移至牧区「${matched.name}」`
                : `已恢复「${pen.title}」自动分牧区`);
            }
            zoneSel.classList.toggle("is-manual", Boolean(nextId));
          });
          headExtra.append(zoneSel);
        }

        const refBtn = el("button", "micro-icon-btn");
        refBtn.type = "button";
        refBtn.title = "刷新本话题最新消息";
        refBtn.setAttribute("aria-label", "刷新本话题");
        const rSvg = document.createElementNS(svgNSHead, "svg");
        rSvg.setAttribute("width", "13"); rSvg.setAttribute("height", "13"); rSvg.setAttribute("viewBox", "0 0 24 24");
        rSvg.setAttribute("fill", "none"); rSvg.setAttribute("stroke", "currentColor"); rSvg.setAttribute("stroke-width", "2.1");
        rSvg.setAttribute("stroke-linecap", "round"); rSvg.setAttribute("stroke-linejoin", "round");
        const rp1 = document.createElementNS(svgNSHead, "path");
        rp1.setAttribute("d", "M21 12a9 9 0 1 1-2.64-6.36");
        const rp2 = document.createElementNS(svgNSHead, "polyline");
        rp2.setAttribute("points", "21 3 21 9 15 9");
        rSvg.append(rp1, rp2);
        refBtn.append(rSvg);

        if (!pen.isArchive) {
          // Subtle inline rename micro-button (pencil SVG)
          const renBtn = el("button", "micro-icon-btn");
          renBtn.type = "button";
          renBtn.title = "重命名话题";
          renBtn.setAttribute("aria-label", "重命名话题");
          const pSvg = document.createElementNS(svgNSHead, "svg");
          pSvg.setAttribute("width", "13"); pSvg.setAttribute("height", "13"); pSvg.setAttribute("viewBox", "0 0 24 24");
          pSvg.setAttribute("fill", "none"); pSvg.setAttribute("stroke", "currentColor"); pSvg.setAttribute("stroke-width", "2.1");
          pSvg.setAttribute("stroke-linecap", "round"); pSvg.setAttribute("stroke-linejoin", "round");
          const pp1 = document.createElementNS(svgNSHead, "path");
          pp1.setAttribute("d", "M12 20h9");
          const pp2 = document.createElementNS(svgNSHead, "path");
          pp2.setAttribute("d", "M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z");
          pSvg.append(pp1, pp2);
          renBtn.append(pSvg);

          const isOnMeadow = Array.isArray(model.meadowTopics) && model.meadowTopics.some((t) => t.key === pen.key);
          if (isOnMeadow && store && typeof store.isCharacterPinned === "function") {
            const isCharPinned = Boolean(store.isCharacterPinned(pen.key));
            const pinCharBtn = el("button", "btn sm topic-pin-char-btn" + (isCharPinned ? " primary" : ""), isCharPinned ? "已固定人物" : "固定人物");
            pinCharBtn.type = "button";
            pinCharBtn.setAttribute("aria-pressed", String(isCharPinned));
            pinCharBtn.title = isCharPinned
              ? "取消固定该人物，恢复自然走动"
              : "固定该话题人物停在当前位置不走动（不影响其他角色）";
            pinCharBtn.addEventListener("click", () => {
              const nextPinned = typeof onTogglePinCharacter === "function"
                ? Boolean(onTogglePinCharacter(pen.key, pen.title))
                : Boolean(store.togglePinCharacter && store.togglePinCharacter(pen.key));
              pinCharBtn.textContent = nextPinned ? "已固定人物" : "固定人物";
              pinCharBtn.classList.toggle("primary", nextPinned);
              pinCharBtn.setAttribute("aria-pressed", String(nextPinned));
              pinCharBtn.title = nextPinned
                ? "取消固定该人物，恢复自然走动"
                : "固定该话题人物停在当前位置不走动（不影响其他角色）";
            });
            headExtra.append(pinCharBtn);
          }
          const hasCustomPos = Boolean(
            isOnMeadow &&
            ((model.customSheepPositions && model.customSheepPositions[pen.key]) ||
              (store && typeof store.getCustomSheepPosition === "function" && store.getCustomSheepPosition(pen.key)))
          );
          if (hasCustomPos && store && typeof store.clearCustomSheepPosition === "function") {
            const resetPosBtn = el("button", "btn sm", "复位位置");
            resetPosBtn.type = "button";
            resetPosBtn.title = "取消自定义摆放，恢复自动排布";
            resetPosBtn.addEventListener("click", () => {
              if (store.clearCustomSheepPosition(pen.key)) {
                toast(`已恢复「${pen.title}」自动排布`);
                render();
              }
            });
            headExtra.append(resetPosBtn);
          }
          if (isOnMeadow && pen.state !== "working" && pen.state !== "attention") {
            const sc = getSkinCopy();
            const toPenBtn = el("button", "btn sm", `收进${sc.barn}`);
            toPenBtn.type = "button";
            toPenBtn.title = `将该话题收进${sc.barn}（随时可在${sc.barn}放回${sc.scene}）`;
            toPenBtn.addEventListener("click", () => {
              close();
              if (typeof onSendToPen === "function") onSendToPen(pen.key, pen.title);
              else if (store && typeof store.sendTopicToPen === "function") store.sendTopicToPen(pen.key);
            });
            headExtra.append(toPenBtn);
          } else if (!isOnMeadow) {
            const sc = getSkinCopy();
            const toMeadowBtn = el("button", "btn sm primary", `放回${sc.scene}`);
            toMeadowBtn.type = "button";
            toMeadowBtn.title = sc.releaseTooltip(pen.title);
            toMeadowBtn.addEventListener("click", () => {
              const meta = pen.isArchive ? pen : undefined;
              if (typeof onReleaseToMeadow === "function") onReleaseToMeadow(pen.key, pen.title, meta);
              else if (store && typeof store.releaseTopicToMeadow === "function") store.releaseTopicToMeadow(pen.key, undefined, meta);
            });
            headExtra.append(toMeadowBtn);
          }

          headExtra.append(renBtn);

          renBtn.addEventListener("click", () => {
            const existing = bodyEl.querySelector(".rename-bar");
            if (existing) { existing.remove(); requestAnimationFrame(reposition); return; }
            const bar = markComposerGroup(el("div", "rename-bar"), "重命名话题");
            const row = el("div", "rename-bar-row");
            const nameInp = markNonCredentialField(el("input", "input"), "topic_name");
            nameInp.value = pen.title;
            nameInp.placeholder = "输入新话题名…";
            nameInp.maxLength = 80;
            const saveB = el("button", "btn sm primary", "保存");
            saveB.type = "button";
            const cancelB = el("button", "btn sm", "取消");
            cancelB.type = "button";
            row.append(nameInp, saveB, cancelB);
            const hint = el("div", "card-meta");
            const mergeRow = el("div", "row-wrap");
            mergeRow.style.display = "none";
            bar.append(row, hint, mergeRow);

            cancelB.addEventListener("click", () => { bar.remove(); requestAnimationFrame(reposition); });

            let renameSubmitting = false;
            async function commitRename(ev, confirmMerge) {
              const nextTitle = nameInp.value.trim();
              if (!nextTitle) { hint.textContent = "请输入有效的新话题名"; return; }
              if (nextTitle === pen.title) { bar.remove(); return; }

              const collides = model.allPens.some((p) => !p.isFreePasture && p.key !== pen.key && p.title === nextTitle);
              if (collides && !confirmMerge) {
                hint.textContent = `话题「${nextTitle}」已存在，确认将两个话题合并吗？`;
                mergeRow.style.display = "flex";
                mergeRow.replaceChildren();
                const confirmB = el("button", "btn sm attn", "确认合并");
                confirmB.type = "button";
                confirmB.addEventListener("click", (cev) => {
                  if (!cev.isTrusted) return;
                  commitRename(cev, true);
                });
                const abortB = el("button", "btn sm", "取消");
                abortB.type = "button";
                abortB.addEventListener("click", () => { mergeRow.style.display = "none"; hint.textContent = ""; });
                mergeRow.append(confirmB, abortB);
                requestAnimationFrame(reposition);
                return;
              }

              if (renameSubmitting) return;
              renameSubmitting = true;
              saveB.disabled = true;
              hint.textContent = confirmMerge ? "正在合并话题…" : "正在保存新名称…";
              try {
                const prevKey = pen.key;
                await actions.renameTopic(ev, pen.title, nextTitle, { confirmMerge });
                if (store && typeof store.renameZenTopic === "function") {
                  store.renameZenTopic(prevKey, nextTitle);
                }
                if (store && typeof store.renameTopicZoneOverride === "function") {
                  store.renameTopicZoneOverride(prevKey, nextTitle);
                }
                if (store && typeof store.renameTopicInteraction === "function") {
                  store.renameTopicInteraction(prevKey, nextTitle);
                }
                if (store && typeof store.renamePinnedCharacter === "function") {
                  store.renamePinnedCharacter(prevKey, nextTitle);
                }
                pen.title = nextTitle;
                pen.key = nextTitle;
                if (currentView) currentView.id = nextTitle;
                if (isPinnedInstance && typeof _onTopicRenamed === "function") {
                  _onTopicRenamed(prevKey, nextTitle);
                }
                toast(confirmMerge ? `已合并至「${nextTitle}」` : `已重命名为「${nextTitle}」`);
                renderPen(model, nextTitle);
                reposition();
              } catch (err) {
                if (err && err.status === 409 && !confirmMerge) {
                  hint.textContent = `目标话题「${nextTitle}」已存在（409），是否确认合并？`;
                  mergeRow.style.display = "flex";
                  mergeRow.replaceChildren();
                  const confirmB = el("button", "btn sm attn", "确认合并");
                  confirmB.type = "button";
                  confirmB.addEventListener("click", (cev) => {
                    if (!cev.isTrusted) return;
                    commitRename(cev, true);
                  });
                  mergeRow.append(confirmB);
                } else {
                  hint.textContent = err.message || "重命名失败";
                  toast(err.message || "重命名失败", true);
                }
              } finally {
                saveB.disabled = false;
                renameSubmitting = false;
              }
            }

            saveB.addEventListener("click", (ev) => {
              if (ev.isTrusted) commitRename(ev, false);
            });
            nameInp.addEventListener("keydown", (ev) => {
              if (ev.repeat) return;
              if (shouldSubmitComposerKey(ev)) {
                ev.preventDefault();
                if (ev.isTrusted) commitRename(ev, false);
              }
            });
            bodyEl.prepend(bar);
            nameInp.focus();
            nameInp.select();
            requestAnimationFrame(reposition);
          });
        }

        headExtra.append(refBtn);

        refBtn.addEventListener("click", async () => {
          refBtn.disabled = true;
          try {
            await hydrateTopicIfNeeded(pen.key, { force: true, showToast: true });
          } finally {
            refBtn.disabled = false;
          }
        });
      }

      const manualReadBtn = el("button", "btn sm topic-mark-read-btn", "标为已读");
      manualReadBtn.type = "button";
      manualReadBtn.title = "手动将该话题标记为已读";
      const showManualReadBtn = Boolean(!isAutoMarkReadEnabled() && pen.hasUnread);
      manualReadBtn.hidden = !showManualReadBtn;
      manualReadBtn.classList.toggle("hidden", !showManualReadBtn);
      manualReadBtn.addEventListener("click", () => {
        const curModel = store && typeof store.getModel === "function" ? store.getModel() : model;
        const curPen = resolvePenForView(curModel, penKey, currentView && currentView.id === penKey ? currentView.opts : null) || pen;
        const curEntries = Array.isArray(curPen?.entries) ? curPen.entries : [];
        const curCursor = extractDisplayedTopicCursor(curPen, curEntries);
        clearOpenUnreadHighlights();
        syncOpenTopicReadNow(penKey, curCursor, { manual: true, immediate: true, forceSyncHub: true });
        if (store && typeof store.markTopicRead === "function") {
          store.markTopicRead(penKey);
        }
        manualReadBtn.hidden = true;
        manualReadBtn.classList.add("hidden");
        toast("已标为已读");
      });
      headExtra.append(manualReadBtn);

      const stateBadge = el("span", "badge " + (pen.state || ""), pen.stateLabel || "近期活跃");
      headExtra.append(stateBadge);
      const petName = getPetName(model);
      setHeader(
        `${pen.pinned ? "★ " : ""}${pen.title}`,
        subParts.join(" · "),
        headExtra
      );
      bodyEl.replaceChildren();

      const sessionResolvedIds = new Set();

      function activePendingMap(curPen) {
        const map = new Map();
        for (const c of [...(curPen?.attentionCards || []), ...(curPen?.reviewCards || [])]) {
          if (!c) continue;
          const eid = String(c.entryId || "").trim();
          const cid = String(c.id || "").trim();
          if (eid) map.set(eid, c);
          if (cid && !map.has(cid)) map.set(cid, c);
        }
        return map;
      }

      function activePendingSet(curPen) {
        return new Set(activePendingMap(curPen).keys());
      }

      function resolvedChoicesMap() {
        return (store && typeof store.getResolvedChoices === "function") ? store.getResolvedChoices() : null;
      }

      function buildEntryKey(e, idx, allEntries, pendingIds, pendingMap) {
        const base = String(e.id || `${e.at || ""}:${e.role || ""}:${String(e.text || "").slice(0, 32)}:${idx}`);
        const eid = e && e.id ? String(e.id).trim() : "";
        const card = (eid && pendingMap && pendingMap.get(eid)) || null;
        const isPending = Boolean(card || (eid && pendingIds && pendingIds.has(eid)));
        const optsSig = card && Array.isArray(card.options) ? card.options.join("\x1f") : "";
        const dec = resolveEntryDecision(e, allEntries, resolvedChoicesMap(), pendingIds);
        return `${base}|p:${isPending ? 1 : 0}${optsSig ? `|o:${optsSig}` : ""}${dec ? `|d:${dec.state}:${dec.text}` : ""}`;
      }

      function settleInlineEntryDecision(card, entryId, focusTopic, choiceInfo) {
        const eid = String(entryId || card?.entryId || card?.id || "").trim();
        if (eid) sessionResolvedIds.add(eid);
        if (card && card.id) sessionResolvedIds.add(String(card.id));
        if (store && typeof store.markCardResolved === "function") {
          store.markCardResolved(card.id, choiceInfo);
        }
        if (focusTopic && typeof onFocusTopic === "function") onFocusTopic(penKey);
        const submittedDecision = Boolean(
          choiceInfo && (choiceInfo.state === "picked" || choiceInfo.state === "custom")
        );
        if (submittedDecision) {
          clearOpenUnreadHighlights();
          if (isAutoMarkReadEnabled()) {
            const nowMs = Date.now();
            const curEn = Math.max(
              Number(penDomState && penDomState.penKey === penKey ? penDomState.lastDisplayedEntryNum : 0),
              s && typeof s.entryIdNum === "function" ? s.entryIdNum(eid) : 0
            );
            const curMs = Math.max(
              Number(penDomState && penDomState.penKey === penKey ? penDomState.lastDisplayedMsgMs : 0),
              nowMs
            );
            if (penDomState && penDomState.penKey === penKey) {
              penDomState.lastDisplayedEntryNum = curEn;
              penDomState.lastDisplayedMsgMs = curMs;
            }
            cancelOpenReadSyncTimer();
            syncOpenTopicReadNow(penKey, { maxEntryNum: curEn, readMs: curMs });
          }
        }
        if (
          submittedDecision
          && isAutoCloseDrawerAfterActionEnabled()
          && currentView
          && (currentView.type === "topic" || currentView.type === "pen")
          && currentView.id === penKey
        ) {
          close();
          return;
        }
        const latestModel = store && typeof store.getModel === "function" ? store.getModel() : null;
        if (latestModel && penDomState && penDomState.penKey === penKey) {
          updatePenIncremental(latestModel, penKey);
        }
        if (penDomState && typeof penDomState.syncPendingFloatBar === "function") {
          penDomState.syncPendingFloatBar();
        }
        if (typeof requestAnimationFrame === "function") requestAnimationFrame(reposition);
      }

      function buildWorkerLookupMap(curModel, curPen) {
        const map = new Map();
        const put = (w) => {
          if (!w || !w.name) return;
          if (!map.has(w.name)) map.set(w.name, w);
        };
        for (const a of (curPen?.agents || [])) put(a);
        for (const a of (curModel?.liveAgents || [])) put(a);
        for (const a of (curPen?.barnAgents || [])) put(a);
        for (const a of (curModel?.barnAgents || [])) put(a);
        return map;
      }

      function buildSourceBadgeNode(entry) {
        const resolved = resolveEntrySourceBadge(entry);
        if (!resolved) return null;
        const isChannel = resolved.kind === "channel";
        const tag = resolved.href ? "a" : "span";
        const node = el(tag, "src-badge" + (isChannel ? " is-channel" : "") + (resolved.href ? " is-link" : ""));
        if (resolved.href) {
          node.href = resolved.href;
          const isNative = !/^https?:\/\//i.test(resolved.href);
          node.target = isNative ? "_self" : "_blank";
          node.rel = isNative ? "noreferrer" : "noopener noreferrer";
          node.title = `${resolved.label} — 打开原消息`;
          node.setAttribute("aria-label", `${resolved.label} · 打开原消息`);
        } else {
          node.title = resolved.label;
        }
        const ico = document.createElementNS(SVG_NS, "svg");
        ico.setAttribute("class", "src-badge-ico");
        ico.setAttribute("viewBox", "0 0 16 16");
        ico.setAttribute("fill", "none");
        ico.setAttribute("stroke", "currentColor");
        ico.setAttribute("stroke-width", "1.5");
        ico.setAttribute("stroke-linecap", "round");
        ico.setAttribute("stroke-linejoin", "round");
        ico.setAttribute("aria-hidden", "true");
        const c = document.createElementNS(SVG_NS, "circle");
        c.setAttribute("cx", "8"); c.setAttribute("cy", "8"); c.setAttribute("r", "1.6");
        c.setAttribute("fill", "currentColor"); c.setAttribute("stroke", "none");
        const p = document.createElementNS(SVG_NS, "path");
        p.setAttribute("d", "M5.1 10.9a4.1 4.1 0 0 1 0-5.8M10.9 5.1a4.1 4.1 0 0 1 0 5.8");
        ico.append(c, p);
        node.append(ico, el("span", "src-badge-lbl", resolved.label));
        if (resolved.href) {
          const ext = document.createElementNS(SVG_NS, "svg");
          ext.setAttribute("class", "src-badge-ext");
          ext.setAttribute("viewBox", "0 0 16 16");
          ext.setAttribute("fill", "none");
          ext.setAttribute("stroke", "currentColor");
          ext.setAttribute("stroke-width", "1.6");
          ext.setAttribute("stroke-linecap", "round");
          ext.setAttribute("stroke-linejoin", "round");
          ext.setAttribute("aria-hidden", "true");
          const ep = document.createElementNS(SVG_NS, "path");
          ep.setAttribute("d", "M5.5 10.5 11 5M6.5 5H11v4.5");
          ext.appendChild(ep);
          node.appendChild(ext);
        }
        return node;
      }

      function buildAttachedWorkersBlock(workersList) {
        if (!Array.isArray(workersList) || !workersList.length) return null;
        const wrap = el("div", "msg-workers");
        wrap.setAttribute("role", "group");
        wrap.setAttribute("aria-label", "关联任务");
        wrap.dataset.workersSig = workersList.map((w) => w.sig).join("\x1f");
        for (const w of workersList) {
          const row = el("button", `msg-worker-row state-${w.dState}`);
          row.type = "button";
          if (w.id) row.dataset.id = w.id;
          if (w.ref) {
            row.dataset.ref = w.ref;
            row.dataset.openWorker = w.ref;
          }
          row.title = w.ref && w.dlLabel !== w.ref ? `${w.dlLabel} (${w.ref})` : w.dlLabel;

          const ind = el("span", "wk-ind");
          ind.setAttribute("aria-hidden", "true");
          if (w.isSpinning) {
            ind.appendChild(el("span", "dl-spin" + (w.dState === "retrying" ? " is-attn" : "")));
          } else {
            ind.appendChild(el("span", "dl-dot" + w.dlDotTone));
          }
          const lbl = el("span", "dl-label", w.dlLabel);
          const sep = el("span", "dl-sep", "·");
          sep.setAttribute("aria-hidden", "true");
          const st = el("span", "dl-state" + w.dlStateCls, w.dlStateText);
          const chev = document.createElementNS(SVG_NS, "svg");
          chev.setAttribute("class", "dl-chev");
          chev.setAttribute("viewBox", "0 0 16 16");
          chev.setAttribute("aria-hidden", "true");
          const cp = document.createElementNS(SVG_NS, "path");
          cp.setAttribute("d", "M6 3.75L10.25 8 6 12.25");
          chev.appendChild(cp);

          row.append(ind, lbl, sep, st, chev);
          row.addEventListener("click", (ev) => {
            if (ev) { ev.preventDefault(); ev.stopPropagation(); }
            if (!w.ref) return;
            if (penDomState && typeof penDomState.openWorkerByName === "function" && penDomState.openWorkerByName(w.ref)) {
              return;
            }
            open("agent", w.ref, { backTopic: penKey });
          });
          wrap.appendChild(row);
        }
        return wrap;
      }

      function syncAttachedWorkersInFeed(curModel, curPen) {
        if (!penDomState || !penDomState.feed) return;
        const curEntries = Array.isArray(curPen?.entries) ? curPen.entries : [];
        if (!curEntries.length) return;
        const workerMap = buildWorkerLookupMap(curModel, curPen);
        const byId = new Map();
        for (const e of curEntries) {
          const eid = String(e?.id || "").trim();
          if (eid) byId.set(eid, e);
        }
        for (const node of Array.from(penDomState.feed.children || [])) {
          if (!node || !node.dataset || !node.dataset.entryId || node.dataset.entryRole !== "collie") continue;
          const entry = byId.get(node.dataset.entryId);
          if (!entry) continue;
          const workersList = collectMessageAttachedWorkers(entry, curEntries, workerMap);
          const nextSig = workersList.map((w) => w.sig).join("\x1f");
          const existing = Array.from(node.children || []).find(
            (ch) => ch && ch.classList && ch.classList.contains("msg-workers")
          );
          if (!workersList.length) {
            if (existing) existing.remove();
            continue;
          }
          if (existing && existing.dataset?.workersSig === nextSig) continue;
          const fresh = buildAttachedWorkersBlock(workersList);
          if (!fresh) continue;
          if (existing) {
            node.replaceChild(fresh, existing);
          } else {
            const beforeEl = Array.from(node.children || []).find(
              (ch) => ch && ch.classList && (ch.classList.contains("chat-msg-decision-wrap") || ch.classList.contains("msg-suggest-row") || ch.classList.contains("decision-receipt"))
            );
            if (beforeEl && typeof node.insertBefore === "function") node.insertBefore(fresh, beforeEl);
            else node.appendChild(fresh);
          }
        }
      }

      function buildChatMsgNode(e, idx, curPetName, allEntries, pendingIds, pendingMap) {
        const isUser = e.role === "user";
        const eid = e && e.id ? String(e.id).trim() : "";
        const pendingCard = (eid && pendingMap && pendingMap.get(eid)) || null;
        const isPending = Boolean(pendingCard || (eid && pendingIds && pendingIds.has(eid)));
        const isActivity = isDrawerActivityEntry(e, pendingIds);
        const isQuotingThis = Boolean(activeReplyQuote && eid && activeReplyQuote.entry === eid);
        const msg = el("div", "chat-msg" + (isUser ? " user" : "") + (isActivity ? " chat-msg-activity" : "") + (isPending ? " chat-msg-pending-ref" : "") + (isQuotingThis ? " is-quoting" : ""));
        msg.dataset.entryKey = buildEntryKey(e, idx, allEntries, pendingIds, pendingMap);
        msg.dataset.entryKind = isActivity ? "activity" : "dialogue";
        if (eid) msg.dataset.entryId = eid;
        if (e && e.role) msg.dataset.entryRole = String(e.role);
        if (pendingCard) {
          msg.dataset.pendingCard = String(pendingCard.id || eid);
          msg.dataset.pendingKind = pendingCard.isAttention ? "attention" : "review";
        }
        const mh = el("div", "chat-msg-head");
        const workerSender = String(e.worker || e.from || e.agent || "").trim();
        const whoLabel = isUser
          ? "我"
          : e.role === "collie"
            ? curPetName
            : (workerSender ? `Agent · ${workerSender}` : "动态");
        const whoSpan = el("span", "chat-msg-who", whoLabel);
        const headRight = el("div", "chat-msg-head-right");
        if (canQuoteMessageEntry(e)) {
          const acts = el("div", "chat-msg-acts");
          const reBtn = el("button", "chat-msg-act re-btn" + (isQuotingThis ? " is-active" : ""));
          reBtn.type = "button";
          reBtn.dataset.re = eid;
          reBtn.title = "引用回复";
          reBtn.setAttribute("aria-label", "引用回复");
          reBtn.setAttribute("aria-pressed", isQuotingThis ? "true" : "false");
          reBtn.append(svgIcon("quote", 12), el("span", "", "引用"));
          reBtn.addEventListener("click", (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            hideSelectionQuoteAll();
            setReplyQuote({
              entryId: eid,
              entry: e,
              role: e.role,
              who: curPetName,
              text: e.text,
              files: e.files,
              excerpt: false,
              topic: pen.isFreePasture ? "" : pen.title,
            }, { focus: true });
          });
          acts.append(reBtn);
          headRight.append(acts);
        }
        const timeSpan = el("span", "chat-msg-time", e.at ? s.formatDuration(e.at) + "前" : "");
        headRight.append(timeSpan);
        mh.append(whoSpan, headRight);
        msg.append(mh);

        // Source origin badge (e.g. "Swarm 协作台 ↗" or channel badge), aligned with Collie main app
        const srcBadgeNode = buildSourceBadgeNode(e);
        if (srcBadgeNode) msg.append(srcBadgeNode);

        // Render compact native-style quote reference badge (both selection-excerpt & whole-message quote)
        if (e && e.re && typeof e.re === "object") {
          const isExcerptRe = Boolean(e.re.excerpt);
          const reText = isExcerptRe
            ? cleanSelectionQuoteText(e.re.text || "")
            : cleanSelectionQuoteText(plainLine(e.re.text || ""));
          if (reText) {
            const reEntryId = String(e.re.entry || "").trim();
            const rawReWho = String(e.re.who || "").trim();
            const reWho = (rawReWho === "Collie" || rawReWho === "collie")
              ? curPetName
              : (rawReWho === "user" ? "你" : rawReWho);
            const reTag = reEntryId ? "button" : "div";
            const reBox = el(reTag, "chat-msg-re" + (isExcerptRe ? " is-excerpt" : ""));
            if (reTag === "button") reBox.type = "button";
            reBox.title = reText;
            if (reWho) reBox.append(el("span", "re-who", reWho));
            reBox.append(el("span", "re-snip", isExcerptRe ? formatExcerptQuotes(reText) : reText));
            if (reEntryId) {
              const tail = el("span", "re-tail");
              tail.setAttribute("aria-hidden", "true");
              const tailSvg = document.createElementNS(SVG_NS, "svg");
              tailSvg.setAttribute("viewBox", "0 0 16 16");
              tailSvg.setAttribute("aria-hidden", "true");
              const tailPath = document.createElementNS(SVG_NS, "path");
              tailPath.setAttribute("d", "M6 3.75L10.25 8 6 12.25");
              tailSvg.appendChild(tailPath);
              tail.appendChild(tailSvg);
              reBox.append(tail);
              reBox.dataset.gotoEntry = reEntryId;
              reBox.addEventListener("click", () => {
                const feedEl = penDomState && penDomState.feed;
                if (!feedEl) return;
                const target = Array.from(feedEl.querySelectorAll(".chat-msg[data-entry-id]")).find(
                  (n) => n.dataset.entryId === reEntryId
                );
                if (target && typeof target.scrollIntoView === "function") {
                  target.scrollIntoView({ behavior: "smooth", block: "center" });
                  pulseLocateTarget(target, "msg-locate-pulse");
                }
              });
            }
            msg.append(reBox);
          }
        }

        const contentEl = el("div", "chat-msg-body");
        renderRichText(contentEl, String(e.text || "").trim(), Array.isArray(e.files) ? e.files : null, { pen });
        msg.append(contentEl);

        // Inline attached subagent / worker status rows (e.g. Swarm members), aligned with Collie .msg-workers
        if (String(e.role || "").toLowerCase() === "collie") {
          const curModelNow = store && typeof store.getModel === "function" ? store.getModel() : model;
          const workerMap = buildWorkerLookupMap(curModelNow, pen);
          const attached = collectMessageAttachedWorkers(e, allEntries, workerMap);
          const workersBlock = buildAttachedWorkersBlock(attached);
          if (workersBlock) msg.append(workersBlock);
        }

        // Option 1 (Complete Deduplication): embed decision options + native 「补充一句」 directly at bottom of original bubble!
        if (pendingCard) {
          const inlineControls = buildInlineDecisionControls({
            card: pendingCard,
            topic: pen.isFreePasture ? "" : pen.title,
            onSettled: (focusTopic, choiceInfo) => {
              settleInlineEntryDecision(pendingCard, eid, focusTopic, choiceInfo);
            },
          });
          msg.append(inlineControls);
        } else {
          const dec = resolveEntryDecision(e, allEntries, resolvedChoicesMap(), pendingIds);
          if (dec) {
            const receipt = buildDecisionReceiptEl(dec);
            if (receipt) msg.append(receipt);
          }
        }
        return msg;
      }

      function buildPendingSig(curPen) {
        const curEntries = Array.isArray(curPen?.entries) ? curPen.entries : [];
        const pIds = activePendingSet(curPen);
        const curLimit = penDomState && penDomState.penKey === penKey
          ? penDomState.visibleLimit
          : TOPIC_INITIAL_VISIBLE_LIMIT;
        const visibleEntries = filterTopicEntriesForDisplay(curEntries, {
          hideActivity: isHideDrawerActivityEnabled(),
          pendingIds: pIds,
        });
        const shownIds = new Set(
          selectShownTopicEntries(visibleEntries, pIds, curLimit, sessionResolvedIds)
            .map((e) => String(e?.id || "").trim())
            .filter(Boolean)
        );
        return [...(curPen?.attentionCards || []), ...(curPen?.reviewCards || [])]
          .map((c) => {
            const content = resolvePendingCardContent(c, curEntries);
            const eid = content.entryId;
            const inFeed = eid && shownIds.has(eid) ? 1 : 0;
            const loading = eid && entryHydrateInFlight.has(eid) ? 1 : 0;
            return `${c.id}:${c.options.length}:${content.hasFullEntry ? 1 : 0}:${content.text.length}:${inFeed}:${loading}`;
          })
          .join(",");
      }

      function buildTopicPendingCards(targetWrap, curPen) {
        // Option 1 (Complete Deduplication): NEVER duplicate any pending card whose original message
        // is already rendered in the chat feed! Only render genuine orphan/unhydrated cards not yet in feed.
        const preservedReceipts = Array.from(targetWrap.querySelectorAll(".card.is-resolved-receipt"));
        targetWrap.replaceChildren();
        for (const r of preservedReceipts) targetWrap.appendChild(r);
        const cards = [...(curPen.attentionCards || []), ...(curPen.reviewCards || [])];
        const curEntries = Array.isArray(curPen.entries) ? curPen.entries : [];
        const pIds = activePendingSet(curPen);
        const curLimit = penDomState && penDomState.penKey === penKey
          ? penDomState.visibleLimit
          : TOPIC_INITIAL_VISIBLE_LIMIT;
        const visibleEntries = filterTopicEntriesForDisplay(curEntries, {
          hideActivity: isHideDrawerActivityEnabled(),
          pendingIds: pIds,
        });
        const shownEntryIdSet = new Set(
          selectShownTopicEntries(visibleEntries, pIds, curLimit, sessionResolvedIds)
            .map((e) => String(e?.id || "").trim())
            .filter(Boolean)
        );
        const orphanCards = cards.filter((card) => {
          const content = resolvePendingCardContent(card, curEntries);
          const eid = String(content.entryId || card.entryId || card.id || "").trim();
          return !eid || !shownEntryIdSet.has(eid);
        });
        targetWrap.classList.toggle("hidden", orphanCards.length === 0 && preservedReceipts.length === 0);
        for (const card of orphanCards) {
          const content = resolvePendingCardContent(card, curEntries);
          const box = el("div", "card" + (card.isAttention ? " attention" : ""));
          box.dataset.cardId = card.id;
          if (content.entryId) box.dataset.entryId = content.entryId;
          const head = el("div", "card-head");
          const headRight = el("div", "pending-card-head-right");
          headRight.append(
            el("span", "badge " + (card.isAttention ? "attention" : "review"), card.kind === "switch" ? "额度切换" : card.isAttention ? "待确认" : "--check")
          );
          head.append(
            labelWithIcon(card.isAttention ? "mail" : "note", card.isAttention ? "待你拍板" : "待阅便签", 13),
            headRight
          );
          box.append(head);
          const bodyNode = el("div", "card-text pending-card-body");
          renderRichText(bodyNode, content.text, content.files, { pen: curPen });
          box.append(bodyNode);
          if (!content.hasFullEntry && content.entryId && entryHydrateInFlight.has(content.entryId)) {
            box.append(el("div", "card-meta pending-hydrating-hint", "正在补拉完整正文…"));
          }

          const controls = buildInlineDecisionControls({
            card,
            topic: curPen.isFreePasture ? "" : curPen.title,
            onSettled: (focusTopic, choiceInfo) => {
              if (choiceInfo && (choiceInfo.state === "picked" || choiceInfo.state === "custom") && choiceInfo.text) {
                box.className = "card is-resolved-receipt";
                box.replaceChildren();
                const rHead = el("div", "card-head");
                rHead.append(labelWithIcon("mail", "已拍板", 13), el("span", "badge working", "已处理"));
                const rSum = el("div", "card-text pending-card-body");
                renderRichText(rSum, content.text, content.files, { pen: curPen });
                const receipt = buildDecisionReceiptEl(choiceInfo);
                box.append(rHead, rSum);
                if (receipt) box.append(receipt);
                targetWrap.classList.remove("hidden");
              } else {
                box.remove();
                if (!targetWrap.children.length) targetWrap.classList.add("hidden");
              }
              settleInlineEntryDecision(card, content.entryId, focusTopic, choiceInfo);
            },
          });
          box.append(controls);
          targetWrap.appendChild(box);
        }
      }

      // 1. Live progress / metadata strip (topic-level, no raw worker names)
      const activeTodos = pen.agents.filter(a => a.todo && a.todo.total > 0);
      if (activeTodos.length || pen.hasWaitingTimer || (pen.usage && pen.usage.total_tokens)) {
        const strip = el("div", "card");
        for (const ag of activeTodos.slice(0, 2)) {
          const tMeta = el("div", "card-meta");
          tMeta.append(labelWithIcon("pin", `进度 ${ag.todo.done}/${ag.todo.total}${ag.todo.current ? " · " + ag.todo.current : ""}`, 12));
          strip.append(tMeta);
        }
        if (pen.hasWaitingTimer) {
          strip.append(el("div", "badge scheduled", `⏱ 定时触发：${pen.timerCountdown || "等待中"}`));
        }
        if (pen.usage && pen.usage.total_tokens) {
          const u = el("div", "card-meta", `本话题累计 Token：${s.formatTokenShort(pen.usage.total_tokens)}`);
          u.title = `精确值：${s.formatTokenExact(pen.usage.total_tokens)} tokens`;
          strip.append(u);
        }
        bodyEl.appendChild(strip);
      }

      // 2. Collie-aligned Topic Agents Compact Summary Bar + Collapsible Pill Strip + Inline Output Viewer
      // Mounted in pinned #popover-agents slot ABOVE scrollable #popover-body (matches Collie #td-workers)
      const TOPIC_AGENT_POLL_MS = 3500;
      const agentsSection = el("div", "topic-agents-section hidden");
      agentsSection.hidden = true;
      const agentsHead = el("div", "topic-agents-head");
      const agentsSummaryEl = el("div", "topic-agents-summary");
      agentsSummaryEl.setAttribute("role", "button");
      agentsSummaryEl.setAttribute("tabindex", "0");
      agentsSummaryEl.setAttribute("aria-expanded", "false");
      agentsSummaryEl.dataset.action = "toggle-agents-summary";
      const agentsActions = el("div", "topic-agents-actions");
      const agentsToggleBtn = el("button", "topic-agents-toggle-btn hidden", "展开 ▾");
      agentsToggleBtn.type = "button";
      agentsToggleBtn.hidden = true;
      agentsToggleBtn.dataset.action = "toggle-agents-expand";
      agentsToggleBtn.setAttribute("aria-expanded", "false");
      const agentsSpawnBtn = el("button", "topic-agents-spawn-btn", "+ 直派 Agent");
      agentsSpawnBtn.type = "button";
      agentsSpawnBtn.title = "在此话题下直派一个新 Agent";
      agentsSpawnBtn.addEventListener("click", () => open("whistle", "", { tab: "spawn", topic: pen.isFreePasture ? "" : pen.title }));
      agentsActions.append(agentsToggleBtn, agentsSpawnBtn);
      agentsHead.append(agentsSummaryEl, agentsActions);
      const agentsStrip = el("div", "topic-agents-strip hidden");
      agentsStrip.hidden = true;
      agentsStrip.setAttribute("role", "region");
      agentsStrip.setAttribute("aria-label", "话题关联 Agent");
      const agentPanel = el("div", "topic-agent-panel hidden");
      agentPanel.hidden = true;
      agentsSection.append(agentsHead, agentsStrip, agentPanel);
      if (resolvedAgentsSlot) {
        resolvedAgentsSlot.replaceChildren(agentsSection);
      } else {
        bodyEl.appendChild(agentsSection);
      }

      let topicAgentsList = collectTopicAgents(pen);
      let lastAgentsStripSig = "";
      let agentsExpanded = false;
      let selectedAgentName = "";

      function syncAgentsExpandUI(count) {
        const total = Number(count || 0);
        const isExp = total > 0 && agentsExpanded;
        const showToggle = total > 0;
        agentsSection.classList.toggle("is-expanded", isExp);
        agentsStrip.hidden = !isExp;
        agentsStrip.classList.toggle("hidden", !isExp);
        agentsStrip.classList.toggle("is-expanded", isExp);
        agentsSummaryEl.setAttribute("aria-expanded", isExp ? "true" : "false");
        agentsSummaryEl.title = isExp
          ? "点击收起关联 Agent 列表"
          : `点击展开查看全部 ${total} 个关联 Agent`;
        agentsToggleBtn.hidden = !showToggle;
        agentsToggleBtn.classList.toggle("hidden", !showToggle);
        agentsToggleBtn.setAttribute("aria-expanded", isExp ? "true" : "false");
        agentsToggleBtn.textContent = isExp ? "收起 ▴" : "展开 ▾";
        agentsToggleBtn.title = isExp
          ? "收起关联 Agent 列表"
          : `展开查看全部 ${total} 个关联 Agent`;
      }

      function toggleAgentsExpanded() {
        if (!topicAgentsList.length) return;
        agentsExpanded = !agentsExpanded;
        syncAgentsExpandUI(topicAgentsList.length);
        if (typeof requestAnimationFrame === "function") {
          requestAnimationFrame(() => reposition());
        }
      }

      agentsToggleBtn.addEventListener("click", toggleAgentsExpanded);
      agentsSummaryEl.addEventListener("click", toggleAgentsExpanded);
      agentsSummaryEl.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          toggleAgentsExpanded();
        }
      });
      let selectedAgentTab = "log"; // "log" | "screen" | "detail"
      let inlinePaneEs = null;
      let inlinePollTimer = null;
      let inlineReqSeq = 0;
      let inlineFollowBottom = true;
      let inlineTermEl = null;
      let inlineStreamStatusEl = null;
      let inlineAutoFollowEl = null;
      let inlineBottomBtn = null;
      let inlinePanelDotEl = null;
      let inlinePanelSubEl = null;
      let inlinePanelWasLive = false;

      function stopInlineAgentStream() {
        if (inlinePaneEs) {
          try { inlinePaneEs.close(); } catch (_) {}
          inlinePaneEs = null;
        }
        if (inlinePollTimer) {
          clearInterval(inlinePollTimer);
          inlinePollTimer = null;
        }
      }

      function cleanupTopicAgentViewer() {
        inlineReqSeq += 1;
        stopInlineAgentStream();
        selectedAgentName = "";
        inlineTermEl = null;
        inlineStreamStatusEl = null;
        inlineAutoFollowEl = null;
        inlineBottomBtn = null;
        inlinePanelDotEl = null;
        inlinePanelSubEl = null;
        inlinePanelWasLive = false;
      }

      function renderInlineTermContent(termNode, rawText, mode) {
        if (!termNode) return;
        const prevH = root ? root.offsetHeight : 0;
        const txt = String(rawText || "");
        if (!txt.trim()) {
          termNode.textContent = "(暂无输出)";
          return;
        }
        if (mode === "screen" || /\x1b\[[0-9;]*m/.test(txt)) {
          renderAnsiToNode(termNode, txt);
        } else {
          termNode.textContent = stripAnsiAndControl(txt);
        }
        if (inlineFollowBottom) {
          termNode.scrollTop = termNode.scrollHeight;
        }
        if (root && root.offsetHeight !== prevH && typeof requestAnimationFrame === "function") {
          requestAnimationFrame(() => reposition());
        }
      }

      function syncInlineFollowUI() {
        if (inlineAutoFollowEl) {
          inlineAutoFollowEl.textContent = inlineFollowBottom ? "自动滚底：开" : "自动滚底：暂停";
        }
        if (inlineBottomBtn) {
          inlineBottomBtn.hidden = inlineFollowBottom;
          inlineBottomBtn.classList.toggle("hidden", inlineFollowBottom);
        }
      }

      function startInlineFallbackPoll(ag, mode, seq) {
        if (inlinePollTimer || !ag || ag.isEnded) return;
        inlinePollTimer = setInterval(() => {
          if (seq !== inlineReqSeq || !selectedAgentName || selectedAgentName !== ag.name) {
            stopInlineAgentStream();
            return;
          }
          if (typeof document !== "undefined" && document.hidden) return;
          if (!actions || typeof actions.fetchWorkerScreen !== "function") return;
          const src = mode === "screen" ? "visible" : "recent-unwrapped";
          actions.fetchWorkerScreen(ag.name, { source: src, lines: 160 }).then((txt) => {
            if (seq !== inlineReqSeq || selectedAgentName !== ag.name || !inlineTermEl) return;
            if (typeof txt === "string") {
              renderInlineTermContent(inlineTermEl, txt, mode);
            }
          }).catch((err) => {
            if (seq !== inlineReqSeq) return;
            if (err && (err.status === 409 || err.status === 404)) {
              stopInlineAgentStream();
              if (inlineStreamStatusEl) inlineStreamStatusEl.textContent = "Agent 运行已结束";
            }
          });
        }, TOPIC_AGENT_POLL_MS);
      }

      function loadInlineAgentDetail(ag, detailContainer, seq) {
        if (!detailContainer) return;
        detailContainer.replaceChildren(el("div", "card-meta", "正在加载 Agent 任务与汇报…"));
        const renderFallback = (w) => {
          detailContainer.replaceChildren();
          const taskText = String(w?.task || ag.task || "").trim();
          const reportText = String(w?.last_report || ag.lastReport || "").trim();
          const errText = String(w?.last_error || ag.lastError || "").trim();
          if (errText) {
            detailContainer.append(el("div", "warn-box", `最近错误：${errText}`));
          }
          if (reportText) {
            detailContainer.append(el("div", "topic-agent-detail-lbl", "最新汇报 / 输出摘要"));
            const repBody = el("div", "card-text topic-agent-detail-text");
            renderRichText(repBody, reportText);
            detailContainer.append(repBody);
          }
          if (taskText) {
            detailContainer.append(el("div", "topic-agent-detail-lbl", "任务简报"));
            detailContainer.append(el("div", "card-text topic-agent-detail-text", taskText));
          }
          if (!taskText && !reportText && !errText) {
            detailContainer.append(el("div", "card-meta", ag.isEnded ? "该 Agent 已结束，暂无更多输出记录。" : "暂无详细汇报，可切换「日志」查看实时输出。"));
          }
          if (typeof requestAnimationFrame === "function") {
            requestAnimationFrame(() => reposition());
          }
        };
        if (!actions || typeof actions.fetchWorkerDetail !== "function") {
          renderFallback(ag);
          return;
        }
        actions.fetchWorkerDetail(ag.name).then((full) => {
          if (seq !== inlineReqSeq || selectedAgentName !== ag.name) return;
          const w = (full && full.worker) || full || ag;
          renderFallback(w);
          if (inlineStreamStatusEl) {
            inlineStreamStatusEl.textContent = ag.isEnded ? "已结束 · 最近汇报" : "任务与最新汇报";
          }
        }).catch(() => {
          if (seq !== inlineReqSeq || selectedAgentName !== ag.name) return;
          renderFallback(ag);
        });
      }

      function openInlineAgentOutput(ag, tabOverride) {
        if (!ag || !ag.name) {
          collapseInlineAgentOutput();
          return;
        }
        stopInlineAgentStream();
        const seq = ++inlineReqSeq;
        selectedAgentName = ag.name;
        const desiredTab = tabOverride || (ag.hasLivePane ? selectedAgentTab : "detail");
        selectedAgentTab = (!ag.hasLivePane && desiredTab !== "detail") ? "detail" : desiredTab;
        inlineFollowBottom = true;
        inlinePanelWasLive = Boolean(ag.hasLivePane);

        agentPanel.hidden = false;
        agentPanel.classList.remove("hidden");
        agentPanel.dataset.agentName = ag.name;
        agentPanel.dataset.mode = selectedAgentTab;
        agentPanel.replaceChildren();

        // Panel Header
        const pHead = el("div", "topic-agent-panel-head");
        const pTitle = el("div", "topic-agent-panel-title");
        const pDot = el("span", "dot " + ag.dotStatus);
        pDot.setAttribute("aria-hidden", "true");
        inlinePanelDotEl = pDot;
        const pName = el("span", "topic-agent-panel-name", ag.label || ag.name);
        const engineLabel = (ag.engine?.label && ag.engine.label !== "其他") ? ag.engine.label : "";
        const rawNameHint = (ag.label && ag.label !== ag.name) ? ag.name : "";
        const activeTimeText = !ag.isEnded
          ? (ag.uptime || "")
          : (ag.lastActive && s && typeof s.formatDuration === "function" ? s.formatDuration(new Date(ag.lastActive).toISOString()) + "前" : "");
        const pSubText = [
          rawNameHint,
          ag.statusText,
          engineLabel,
          ag.model || "",
          activeTimeText,
        ].filter(Boolean).join(" · ");
        const pSub = el("span", "topic-agent-panel-sub", pSubText);
        inlinePanelSubEl = pSub;
        pTitle.append(pDot, pName, pSub);

        const pControls = el("div", "topic-agent-panel-actions");
        if (ag.hasLivePane) {
          const modeGroup = el("div", "topic-agent-mode-group");
          for (const [mk, mlbl] of [["log", "日志"], ["screen", "原屏"], ["detail", "详情"]]) {
            const mb = el("button", "topic-agent-mode-btn" + (selectedAgentTab === mk ? " active" : ""), mlbl);
            mb.type = "button";
            mb.dataset.mode = mk;
            mb.addEventListener("click", () => {
              if (selectedAgentTab === mk) return;
              const cur = topicAgentsList.find((x) => x.name === ag.name) || ag;
              openInlineAgentOutput(cur, mk);
            });
            modeGroup.append(mb);
          }
          pControls.append(modeGroup);
        }

        const refreshBtn = el("button", "topic-agent-act-btn", "刷新");
        refreshBtn.type = "button";
        refreshBtn.dataset.action = "refresh";
        refreshBtn.title = "立即刷新 Agent 输出";

        const bottomBtn = el("button", "topic-agent-act-btn topic-agent-bottom-btn hidden", "回到底部");
        bottomBtn.type = "button";
        bottomBtn.dataset.action = "bottom";
        bottomBtn.hidden = true;
        bottomBtn.title = "滚动到最新输出并恢复自动跟随";
        inlineBottomBtn = bottomBtn;

        const fullBtn = el("button", "topic-agent-act-btn", "完整");
        fullBtn.type = "button";
        fullBtn.dataset.action = "full";
        fullBtn.title = "打开完整 Agent 视图（支持追问、审批与停机）";
        fullBtn.addEventListener("click", () => {
          open("agent", ag.name, { tab: selectedAgentTab, backTopic: pen.key });
        });

        const closePanelBtn = el("button", "topic-agent-act-btn topic-agent-close-btn", "×");
        closePanelBtn.type = "button";
        closePanelBtn.dataset.action = "close";
        closePanelBtn.title = "收起 Agent 输出";
        closePanelBtn.setAttribute("aria-label", "收起 Agent 输出");
        closePanelBtn.addEventListener("click", () => collapseInlineAgentOutput());

        pControls.append(bottomBtn, refreshBtn, fullBtn, closePanelBtn);
        pHead.append(pTitle, pControls);
        agentPanel.append(pHead);

        const metaBar = el("div", "topic-agent-term-meta");
        const streamSt = el("span", "topic-agent-stream-status",
          selectedAgentTab === "detail"
            ? (ag.isEnded ? "已结束 · 最近汇报" : "任务与最新汇报")
            : (ag.hasLivePane ? "正在连接实时输出…" : "该 Agent 无活跃终端"));
        const followSt = el("span", "topic-agent-follow-status", selectedAgentTab === "detail" ? "" : "自动滚底：开");
        inlineStreamStatusEl = streamSt;
        inlineAutoFollowEl = selectedAgentTab === "detail" ? null : followSt;
        metaBar.append(streamSt, followSt);
        agentPanel.append(metaBar);

        if (selectedAgentTab === "detail" || !ag.hasLivePane) {
          inlineTermEl = null;
          const detailBox = el("div", "topic-agent-detail-box");
          agentPanel.append(detailBox);
          loadInlineAgentDetail(ag, detailBox, seq);
          refreshBtn.addEventListener("click", () => {
            const cur = topicAgentsList.find((x) => x.name === ag.name) || ag;
            loadInlineAgentDetail(cur, detailBox, inlineReqSeq);
          });
        } else {
          const mode = selectedAgentTab === "screen" ? "screen" : "log";
          const term = el("pre", "term-box topic-agent-term-box", "正在加载 Agent 输出…");
          term.setAttribute("tabindex", "0");
          term.setAttribute("aria-label", `${ag.label || ag.name} 运行输出`);
          inlineTermEl = term;
          agentPanel.append(term);

          term.addEventListener("scroll", () => {
            const atBottom = (term.scrollHeight - term.scrollTop - term.clientHeight) < 28;
            if (atBottom !== inlineFollowBottom) {
              inlineFollowBottom = atBottom;
              syncInlineFollowUI();
            }
          });

          bottomBtn.addEventListener("click", () => {
            inlineFollowBottom = true;
            term.scrollTop = term.scrollHeight;
            syncInlineFollowUI();
          });

          const fetchSnapshotOnce = (fromManualRefresh) => {
            if (!actions || typeof actions.fetchWorkerScreen !== "function") return;
            const src = mode === "screen" ? "visible" : "recent-unwrapped";
            actions.fetchWorkerScreen(ag.name, { source: src, lines: 160 }).then((txt) => {
              if (seq !== inlineReqSeq || selectedAgentName !== ag.name) return;
              if (typeof txt === "string" && (txt.trim() || fromManualRefresh)) {
                renderInlineTermContent(term, txt, mode);
              } else if (!txt.trim() && term.textContent === "正在加载 Agent 输出…") {
                term.textContent = "等待 Agent 输出…";
              }
            }).catch((err) => {
              if (seq !== inlineReqSeq || selectedAgentName !== ag.name) return;
              if (err && (err.status === 409 || err.status === 404)) {
                stopInlineAgentStream();
                streamSt.textContent = "Agent 已结束，已切换为最近汇报";
                const detailFallback = el("div", "topic-agent-detail-box");
                term.replaceWith(detailFallback);
                inlineTermEl = null;
                loadInlineAgentDetail({ ...ag, isEnded: true, hasLivePane: false }, detailFallback, seq);
              } else if (fromManualRefresh) {
                streamSt.textContent = err?.message || "刷新失败，请稍后重试";
              }
            });
          };

          refreshBtn.addEventListener("click", () => fetchSnapshotOnce(true));
          fetchSnapshotOnce(false);

          if (typeof EventSource === "function" && ag.paneId) {
            try {
              inlinePaneEs = new EventSource(`../../api/panes/${encodeURIComponent(ag.paneId)}/stream?mode=${mode}`);
              inlinePaneEs.addEventListener("open", () => {
                if (seq !== inlineReqSeq) return;
                if (inlinePollTimer) { clearInterval(inlinePollTimer); inlinePollTimer = null; }
                streamSt.textContent = mode === "screen" ? "● 终端原屏实时流" : "● 实时输出中";
              });
              inlinePaneEs.addEventListener("frame", (ev) => {
                if (seq !== inlineReqSeq) return;
                try {
                  const frame = JSON.parse(ev.data);
                  renderInlineTermContent(term, frame?.text || "", mode);
                } catch (_) {}
              });
              inlinePaneEs.addEventListener("gone", () => {
                if (seq !== inlineReqSeq) return;
                stopInlineAgentStream();
                streamSt.textContent = "Agent 运行已结束";
              });
              inlinePaneEs.addEventListener("error", () => {
                if (seq !== inlineReqSeq) return;
                streamSt.textContent = "实时流重连中（定时刷新兜底）";
                startInlineFallbackPoll(ag, mode, seq);
              });
            } catch (_) {
              streamSt.textContent = "定时刷新中";
              startInlineFallbackPoll(ag, mode, seq);
            }
          } else {
            streamSt.textContent = "定时刷新中";
            startInlineFallbackPoll(ag, mode, seq);
          }
        }

        renderTopicAgentsStrip(topicAgentsList, { force: true });
        if (typeof requestAnimationFrame === "function") requestAnimationFrame(reposition);
      }

      function collapseInlineAgentOutput(opts) {
        inlineReqSeq += 1;
        stopInlineAgentStream();
        selectedAgentName = "";
        inlineTermEl = null;
        inlineStreamStatusEl = null;
        inlineAutoFollowEl = null;
        inlineBottomBtn = null;
        inlinePanelDotEl = null;
        inlinePanelSubEl = null;
        inlinePanelWasLive = false;
        agentPanel.hidden = true;
        agentPanel.classList.add("hidden");
        agentPanel.replaceChildren();
        delete agentPanel.dataset.agentName;
        if (!opts || !opts.skipStripRerender) {
          renderTopicAgentsStrip(topicAgentsList, { force: true });
        }
        if (typeof requestAnimationFrame === "function") requestAnimationFrame(reposition);
      }

      function renderTopicAgentsStrip(agents, opts) {
        const list = Array.isArray(agents) ? agents : [];
        topicAgentsList = list;
        if (!list.length) {
          if (!agentsSection.hidden || lastAgentsStripSig !== "") {
            collapseInlineAgentOutput({ skipStripRerender: true });
            agentsExpanded = false;
            syncAgentsExpandUI(0);
            agentsSection.hidden = true;
            agentsSection.classList.add("hidden");
            if (resolvedAgentsSlot) {
              resolvedAgentsSlot.hidden = true;
              resolvedAgentsSlot.classList.add("hidden");
            }
            agentsSummaryEl.replaceChildren();
            agentsStrip.replaceChildren();
            lastAgentsStripSig = "";
          }
          return;
        }
        const sig = list.map((a) => `${a.name}:${a.label}:${a.engine?.label || ""}:${a.model || ""}:${a.dotStatus}:${a.statusText}:${a.isEnded ? 1 : 0}:${a.hasLivePane ? 1 : 0}`).join("|") + `#sel:${selectedAgentName}`;
        if (!opts?.force && sig === lastAgentsStripSig && !agentsSection.hidden) return;
        lastAgentsStripSig = sig;

        if (resolvedAgentsSlot) {
          resolvedAgentsSlot.hidden = false;
          resolvedAgentsSlot.classList.remove("hidden");
        }
        agentsSection.hidden = false;
        agentsSection.classList.remove("hidden");

        // Update concise single-line status summary in header
        let cntBlocked = 0;
        let cntWorking = 0;
        let cntWaiting = 0;
        let cntEnded = 0;
        for (const a of list) {
          if (a.isEnded) cntEnded += 1;
          else if (a.dotStatus === "blocked" || a.dotStatus === "error" || a.dotStatus === "retrying") cntBlocked += 1;
          else if (a.dotStatus === "working") cntWorking += 1;
          else if (a.dotStatus === "waiting") cntWaiting += 1;
          else cntEnded += 1;
        }
        const hasLiveActive = cntBlocked > 0 || cntWorking > 0;
        agentsSection.classList.toggle("has-live", hasLiveActive);
        agentsSection.classList.toggle("has-attn", cntBlocked > 0);
        const sumFrag = document.createDocumentFragment();
        if (hasLiveActive) {
          const liveDot = el("span", "dot " + (cntBlocked > 0 ? "blocked" : "working"));
          liveDot.setAttribute("aria-hidden", "true");
          sumFrag.appendChild(liveDot);
        }
        sumFrag.appendChild(el("span", "topic-agents-title", `关联 Agent · 共 ${list.length} 个`));
        if (cntBlocked > 0) sumFrag.appendChild(el("span", "topic-agents-cnt is-attn", `待答 ${cntBlocked}`));
        if (cntWorking > 0) sumFrag.appendChild(el("span", "topic-agents-cnt is-working", `运行中 ${cntWorking}`));
        if (cntWaiting > 0) sumFrag.appendChild(el("span", "topic-agents-cnt is-waiting", `等待 ${cntWaiting}`));
        if (cntEnded > 0) sumFrag.appendChild(el("span", "topic-agents-cnt is-ended", `已结束 ${cntEnded}`));
        agentsSummaryEl.replaceChildren(sumFrag);

        const frag = document.createDocumentFragment();
        for (const ag of list) {
          const isSelected = selectedAgentName === ag.name;
          const cls = [
            "topic-agent-pill",
            ag.isEnded ? "is-ended" : "",
            ag.dotStatus === "error" ? "is-error" : "",
            ag.dotStatus === "retrying" || ag.dotStatus === "blocked" ? "is-retrying" : "",
            isSelected ? "is-selected" : "",
          ].filter(Boolean).join(" ");
          const btn = el("button", cls);
          btn.type = "button";
          btn.dataset.agentName = ag.name;
          btn.dataset.agentStatus = ag.dotStatus;
          btn.setAttribute("aria-expanded", isSelected ? "true" : "false");
          const engineLabel = (ag.engine?.label && ag.engine.label !== "其他") ? ag.engine.label : "";
          const modelShort = String(ag.model || "").trim();
          const engineModelText = engineLabel && modelShort
            ? `${engineLabel}/${modelShort}`
            : (engineLabel || modelShort);
          const tipParts = [ag.label || ag.name];
          if (ag.label && ag.label !== ag.name) tipParts.push(ag.name);
          if (engineModelText) tipParts.push(engineModelText);
          tipParts.push(ag.statusText);
          if (ag.lastActive && s && typeof s.formatDuration === "function") {
            const ago = s.formatDuration(new Date(ag.lastActive).toISOString());
            if (ago) tipParts.push(`${ago}前`);
          }
          if (ag.lastError) tipParts.push(ag.lastError);
          else if (ag.task) tipParts.push(String(ag.task).slice(0, 80));
          btn.title = tipParts.join(" · ");

          const dot = el("span", "dot " + ag.dotStatus);
          dot.setAttribute("aria-hidden", "true");
          const nameSpan = el("span", "topic-agent-name", ag.label || ag.name);
          btn.append(dot, nameSpan);
          if (engineModelText) {
            btn.append(el("span", "topic-agent-meta", engineModelText));
          }
          const stSpan = el("span", "topic-agent-st", ag.statusText);
          btn.append(stSpan);
          btn.addEventListener("click", () => {
            if (selectedAgentName === ag.name) {
              collapseInlineAgentOutput();
            } else {
              const latest = topicAgentsList.find((x) => x.name === ag.name) || ag;
              openInlineAgentOutput(latest);
            }
          });
          frag.appendChild(btn);
        }
        const prevStripScrollTop = agentsStrip.scrollTop;
        agentsStrip.replaceChildren(frag);
        agentsStrip.scrollTop = prevStripScrollTop;
        syncAgentsExpandUI(list.length);
        if (typeof requestAnimationFrame === "function") {
          requestAnimationFrame(() => {
            if (!agentsSection.hidden) syncAgentsExpandUI(topicAgentsList.length);
          });
        }
      }

      function syncTopicAgents(curPen) {
        const nextList = collectTopicAgents(curPen);
        renderTopicAgentsStrip(nextList);
        if (selectedAgentName) {
          const curAg = nextList.find((x) => x.name === selectedAgentName);
          if (!curAg) {
            collapseInlineAgentOutput();
          } else {
            if (inlinePanelDotEl) inlinePanelDotEl.className = "dot " + curAg.dotStatus;
            if (inlinePanelSubEl) {
              const curEngine = (curAg.engine?.label && curAg.engine.label !== "其他") ? curAg.engine.label : "";
              const curRawName = (curAg.label && curAg.label !== curAg.name) ? curAg.name : "";
              const curActiveTime = !curAg.isEnded
                ? (curAg.uptime || "")
                : (curAg.lastActive && s && typeof s.formatDuration === "function" ? s.formatDuration(new Date(curAg.lastActive).toISOString()) + "前" : "");
              inlinePanelSubEl.textContent = [
                curRawName,
                curAg.statusText,
                curEngine,
                curAg.model || "",
                curActiveTime,
              ].filter(Boolean).join(" · ");
            }
            if (inlinePanelWasLive && !curAg.hasLivePane) {
              inlinePanelWasLive = false;
              stopInlineAgentStream();
              if (inlineStreamStatusEl) inlineStreamStatusEl.textContent = "Agent 运行已结束";
            }
          }
        }
      }

      renderTopicAgentsStrip(topicAgentsList, { force: true });

      // 3. Main View: Topic Conversation (oldest -> newest at bottom, incremental DOM diff preserving decoded images!)
      const historyBar = el("div", "history-load-bar hidden");
      historyBar.hidden = true;
      historyBar.setAttribute("role", "status");
      historyBar.setAttribute("aria-live", "polite");
      bodyEl.appendChild(historyBar);

      const feed = el("div", "chat-feed");
      const entries = Array.isArray(pen.entries) ? pen.entries : [];
      const initialPendingMap = activePendingMap(pen);
      const initialPendingIds = new Set(initialPendingMap.keys());
      const pinnedLocateIds = new Set();
      const initialLocateId = String((currentView && currentView.id === penKey && currentView.opts && currentView.opts.locateEntryId) || "").trim();
      if (initialLocateId) pinnedLocateIds.add(initialLocateId);
      const initialKeepIds = new Set([...sessionResolvedIds, ...pinnedLocateIds]);
      const hideActivityInit = isHideDrawerActivityEnabled();
      const visibleEntriesInit = filterTopicEntriesForDisplay(entries, {
        hideActivity: hideActivityInit,
        pendingIds: initialPendingIds,
        keepIds: pinnedLocateIds,
      });
      const hiddenActivityCountInit = Math.max(0, entries.length - visibleEntriesInit.length);
      const shownEntries = selectShownTopicEntries(visibleEntriesInit, initialPendingIds, TOPIC_INITIAL_VISIBLE_LIMIT, initialKeepIds);
      const renderedEntryKeys = [];
      const highlightUnreadIds = currentView && currentView.opts && currentView.opts.highlightUnreadIds instanceof Set
        ? currentView.opts.highlightUnreadIds
        : null;
      let insertedUnreadDivider = false;
      if (shownEntries.length) {
        shownEntries.forEach((e, idx) => {
          const node = buildChatMsgNode(e, idx, petName, entries, initialPendingIds, initialPendingMap);
          const eid = String(e.id || `${e.at}:${e.text}`);
          const isUnreadHighlight = Boolean(highlightUnreadIds && (highlightUnreadIds.has(eid) || highlightUnreadIds.has(node.dataset.entryKey)));
          if (isUnreadHighlight) {
            if (!insertedUnreadDivider) {
              insertedUnreadDivider = true;
              const div = el("div", "unread-divider");
              div.append(el("span", "", "以下为新消息"));
              feed.append(div);
            }
            node.classList.add("msg-unread-pulse");
          }
          renderedEntryKeys.push(node.dataset.entryKey);
          feed.append(node);
        });
      } else if (hideActivityInit && hiddenActivityCountInit > 0) {
        const hint = el("div", "card-meta chat-msg-activity-hidden-hint", `已隐藏 ${hiddenActivityCountInit} 条动态记录（可在右上角 ⚙ 设置中关闭「抽屉里隐藏动态」恢复显示）`);
        hint.dataset.entryKey = "__activity_hidden__";
        feed.append(hint);
      } else if (pen.latestSummary || pen.preview) {
        const msg = el("div", "chat-msg");
        msg.dataset.entryKey = "__preview__";
        const mh = el("div", "chat-msg-head");
        mh.append(el("span", "", "最新进展"), el("span", "", pen.latestAt ? s.formatDuration(pen.latestAt) + "前" : ""));
        const contentEl = el("div", "");
        renderRichText(contentEl, pen.latestSummary || pen.preview);
        msg.append(mh, contentEl);
        feed.append(msg);
      } else {
        const emp = el("div", "card-meta", "暂无最新对话摘录，可在下方直接向该话题发送回复。");
        emp.dataset.entryKey = "__empty__";
        feed.append(emp);
      }
      bodyEl.appendChild(feed);

      // 4. Fallback container ONLY for rare orphan/unhydrated pending cards not yet present in chat feed (zero duplication!)
      // 1:1 Collie Thread Drawer iMessage 3-dot typing indicator row
      const typingRow = el("div", "topic-typing-row td-working");
      typingRow.hidden = true;
      typingRow.setAttribute("role", "status");
      typingRow.setAttribute("aria-live", "polite");
      typingRow.setAttribute("aria-atomic", "true");
      bodyEl.appendChild(typingRow);

      let topicLocalSend = null;
      let typingHealthTickTimer = null;
      let lastTypingSig = "";

      function clearTypingHealthTick() {
        if (typingHealthTickTimer) {
          clearTimeout(typingHealthTickTimer);
          typingHealthTickTimer = null;
        }
      }

      function clearTopicLocalSend() {
        if (topicLocalSend && topicLocalSend.timer) {
          clearTimeout(topicLocalSend.timer);
        }
        topicLocalSend = null;
      }

      function armTopicLocalSend(sentEntryId) {
        clearTopicLocalSend();
        const latestModel = (store && typeof store.getModel === "function" ? store.getModel() : null) || model;
        const latestPen = resolvePenForView(latestModel, penKey, currentView && currentView.id === penKey ? currentView.opts : null) || pen;
        const curEntries = Array.isArray(latestPen && latestPen.entries) ? latestPen.entries : [];
        const baseCollieId = latestTopicCollieEntryId(curEntries);
        const afterNum = Math.max(
          s && typeof s.entryIdNum === "function" ? s.entryIdNum(sentEntryId) : 0,
          s && typeof s.entryIdNum === "function" ? s.entryIdNum(baseCollieId) : 0
        );
        const nextLs = {
          penKey,
          atMs: Date.now(),
          entryId: String(sentEntryId || ""),
          baseCollieId,
          afterNum,
          timer: null,
        };
        nextLs.timer = setTimeout(() => {
          if (topicLocalSend === nextLs) {
            topicLocalSend = null;
            if (typeof document === "undefined" || !document) return;
            if (penDomState && penDomState.penKey === penKey) {
              const mNow = (store && typeof store.getModel === "function" ? store.getModel() : null) || model;
              const pNow = resolvePenForView(mNow, penKey, currentView && currentView.id === penKey ? currentView.opts : null);
              if (pNow) syncTopicTypingRow(mNow, pNow, { allowAutoScroll: false });
            }
          }
        }, TOPIC_TYPING_LOCAL_SEND_TTL_MS + 40);
        if (nextLs.timer && typeof nextLs.timer.unref === "function") nextLs.timer.unref();
        topicLocalSend = nextLs;
        syncTopicTypingRow(latestModel, latestPen, { allowAutoScroll: true });
      }

      function buildTypingDotsEl(extraCls) {
        const dots = el("span", "im-dots" + (extraCls ? " " + extraCls : ""));
        dots.setAttribute("aria-hidden", "true");
        dots.append(el("span"), el("span"), el("span"));
        return dots;
      }

      function scheduleTypingHealthTick() {
        if (typingHealthTickTimer) return;
        if (typeof document !== "undefined" && document.hidden) return;
        typingHealthTickTimer = setTimeout(() => {
          typingHealthTickTimer = null;
          if (typeof document === "undefined" || !document) return;
          if (!penDomState || penDomState.penKey !== penKey || typingRow.hidden) return;
          const mNow = (store && typeof store.getModel === "function" ? store.getModel() : null) || model;
          const pNow = resolvePenForView(mNow, penKey, currentView && currentView.id === penKey ? currentView.opts : null);
          if (pNow) syncTopicTypingRow(mNow, pNow, { allowAutoScroll: false });
        }, TOPIC_TYPING_HEALTH_TICK_MS);
        if (typingHealthTickTimer && typeof typingHealthTickTimer.unref === "function") typingHealthTickTimer.unref();
      }

      function syncTopicTypingRow(curModel, curPen, syncOpts) {
        if (typeof document === "undefined" || !document) return false;
        const targetModel = curModel || (store && typeof store.getModel === "function" ? store.getModel() : null) || model;
        const targetPen = curPen || resolvePenForView(targetModel, penKey, currentView && currentView.id === penKey ? currentView.opts : null) || pen;
        if (topicLocalSend && targetPen && hasTopicLocalSendReply(targetPen.entries, topicLocalSend)) {
          clearTopicLocalSend();
        }
        const st = resolveTopicTypingState(targetPen, targetModel, { localSend: topicLocalSend });
        const wasHidden = Boolean(typingRow.hidden);
        if (!st) {
          clearTypingHealthTick();
          if (!wasHidden || lastTypingSig) {
            typingRow.hidden = true;
            typingRow.className = "topic-typing-row td-working";
            typingRow.replaceChildren();
            lastTypingSig = "";
          }
          return false;
        }
        const whoName = getPetName(targetModel);
        const elapsedBucket = st.elapsedMs >= 1000 ? formatTypingCompactDuration(st.elapsedMs) : "";
        const silentBucket = st.silentMs >= 60000 ? formatTypingCompactDuration(st.silentMs, { short: true }) : "";
        const sig = [
          whoName,
          st.phase,
          st.offline ? 1 : 0,
          st.health || "",
          st.source || "",
          st.hasRecentProgress ? 1 : 0,
          st.isRetrying ? 1 : 0,
          st.nudged ? 1 : 0,
          st.paneId || "",
          st.busyTopicCount || 0,
          elapsedBucket,
          silentBucket,
        ].join("|");

        if (sig !== lastTypingSig || wasHidden) {
          lastTypingSig = sig;
          const compact = isCompactTopicTypingState(st);
          const toneCls = st.offline ? "offline" : (st.phase === "working" ? (st.health || "active") : st.phase);
          typingRow.className = `topic-typing-row td-working is-${toneCls}${compact ? " is-compact" : ""}`;

          const rail = el("div", "td-rail");
          const av = el("span", "td-av collie");
          av.setAttribute("aria-hidden", "true");
          av.append(svgIcon("spark", 12));
          rail.appendChild(av);

          const content = el("div", "td-content");
          if (!compact) {
            const top = el("div", "td-node-top td-wk-top");
            top.appendChild(el("span", "td-who", whoName));
            content.appendChild(top);
          }

          if (st.offline) {
            const bubble = el("div", "im-bubble is-offline");
            const mainRow = el("div", "im-main");
            const sdot = el("span", "im-static-dot");
            sdot.setAttribute("aria-hidden", "true");
            mainRow.append(sdot, el("span", "im-text", `连接已断开，重连后同步 ${whoName} 状态`));
            bubble.appendChild(mainRow);
            content.appendChild(bubble);
          } else if (st.phase === "waking" || st.phase === "queued") {
            const base = st.phase === "waking"
              ? `${whoName} 正在醒来…`
              : `排队等待 ${whoName} 接手…`;
            const tip = elapsedBucket ? `${base} · ${elapsedBucket}` : base;
            const bubble = el("div", "im-bubble is-queued is-compact");
            bubble.title = tip;
            bubble.setAttribute("aria-label", tip);
            bubble.appendChild(buildTypingDotsEl("is-queued"));
            content.appendChild(bubble);
          } else if (st.health === "stuck") {
            const silentStr = silentBucket || "1m";
            const txt = st.nudged
              ? `${whoName} 疑似卡住 · 自动续跑后仍无新输出`
              : `${whoName} 疑似卡住 · ${silentStr} 无新输出`;
            const bubble = el("div", "im-bubble is-stuck");
            const mainRow = el("div", "im-main");
            const ico = el("span", "im-alert-ico", "!");
            ico.setAttribute("aria-hidden", "true");
            mainRow.append(ico, el("span", "im-text", txt), el("span", "im-meta-tag is-stuck", "动效已暂停"));
            bubble.appendChild(mainRow);
            if (st.paneId) {
              const acts = el("div", "im-actions");
              const termLink = el("a", "im-act is-term", "查看终端");
              termLink.href = `../../#/p/${encodeURIComponent(st.paneId)}`;
              termLink.target = "_blank";
              termLink.rel = "noopener noreferrer";
              acts.appendChild(termLink);
              bubble.appendChild(acts);
            }
            content.appendChild(bubble);
          } else if (st.health === "slow") {
            const txt = st.isRetrying
              ? `${whoName} 正在自动重试…`
              : st.hasRecentProgress
                ? `${whoName} 仍在执行 · 终端有活动`
                : `${whoName} 处理较久 · 暂无新输出`;
            const meta = (!st.hasRecentProgress && silentBucket)
              ? `已 ${elapsedBucket || silentBucket} · 静默 ${silentBucket}`
              : (elapsedBucket ? `已 ${elapsedBucket}` : "");
            const bubble = el("div", "im-bubble is-slow");
            const mainRow = el("div", "im-main");
            mainRow.append(buildTypingDotsEl("is-slow"), el("span", "im-text", txt));
            if (meta) mainRow.appendChild(el("span", "im-meta-tag is-slow", meta));
            bubble.appendChild(mainRow);
            content.appendChild(bubble);
            if (st.busyTopicCount > 1) {
              content.appendChild(el("div", "td-wk-note", `正并行处理 ${st.busyTopicCount} 个话题`));
            }
          } else {
            const base = st.source === "worker"
              ? `${whoName} 正在整理后台汇报…`
              : st.source === "timer"
                ? `${whoName} 正在处理定时任务…`
                : `${whoName} 正在处理…`;
            const parts = [base];
            if (elapsedBucket) parts.push(elapsedBucket);
            if (st.busyTopicCount > 1) parts.push(`正并行处理 ${st.busyTopicCount} 个话题`);
            const tip = parts.join(" · ");
            const bubble = el("div", "im-bubble is-active is-compact");
            bubble.title = tip;
            bubble.setAttribute("aria-label", tip);
            bubble.appendChild(buildTypingDotsEl(""));
            content.appendChild(bubble);
          }

          typingRow.replaceChildren(rail, content);
          typingRow.hidden = false;
          if (syncOpts && syncOpts.allowAutoScroll && wasHidden) {
            scrollBodyToBottom({ settle: true });
          }
        }

        if (!st.offline && (st.phase === "working" || st.phase === "queued" || st.phase === "waking")) {
          scheduleTypingHealthTick();
        } else {
          clearTypingHealthTick();
        }
        return true;
      }

      const pendingWrap = el("div", "topic-pending-wrap");
      pendingWrap.style.display = "flex";
      pendingWrap.style.flexDirection = "column";
      pendingWrap.style.gap = "8px";
      buildTopicPendingCards(pendingWrap, pen);
      bodyEl.appendChild(pendingWrap);

      // Independent non-overlapping strip inside popover footer above composer when a pending bubble scrolls out of viewport
      const pendingFloatBar = el("div", "pending-float-bar hidden");
      pendingFloatBar.hidden = true;
      pendingFloatBar.setAttribute("role", "status");
      pendingFloatBar.setAttribute("aria-live", "polite");
      const pendingFloatJump = el("button", "pending-float-jump");
      pendingFloatJump.type = "button";
      const pendingFloatIconSlot = el("span", "pending-float-icon");
      pendingFloatIconSlot.append(svgIcon("mail", 13));
      const pendingFloatLabel = el("span", "pending-float-label");
      pendingFloatJump.append(pendingFloatIconSlot, pendingFloatLabel);
      const pendingFloatClose = el("button", "pending-float-close");
      pendingFloatClose.type = "button";
      pendingFloatClose.title = "本次会话隐藏提示条";
      pendingFloatClose.setAttribute("aria-label", "隐藏提示条");
      pendingFloatClose.append(svgIcon("close", 11));
      pendingFloatBar.append(pendingFloatJump, pendingFloatClose);

      let pendingFloatTargetId = "";
      let pendingFloatOffscreenIds = [];
      let pendingFloatIconKind = "mail";
      let locatingEntryId = "";
      let locatingUntil = 0;
      let pendingFloatSettleTimer = null;
      const dismissedFloatEntryIds = new Set();

      function clearPendingFloatTimer() {
        if (pendingFloatSettleTimer) {
          clearTimeout(pendingFloatSettleTimer);
          pendingFloatSettleTimer = null;
        }
      }

      function syncPendingFloatBar() {
        if (!bodyEl || !feed || !pendingFloatBar) return;
        const wasHidden = pendingFloatBar.hidden || pendingFloatBar.classList.contains("hidden");
        const scrollerRect = typeof bodyEl.getBoundingClientRect === "function" ? bodyEl.getBoundingClientRect() : null;
        const now = Date.now();
        if (locatingEntryId && now >= locatingUntil) {
          locatingEntryId = "";
          locatingUntil = 0;
        }
        const msgNodes = Array.from(feed.children || []).filter(
          (n) => n && n.dataset && n.dataset.entryId && n.classList && n.classList.contains("chat-msg-pending-ref")
        );
        const targets = [];
        for (const node of msgNodes) {
          const entryId = String(node.dataset.entryId || "");
          if (!entryId || dismissedFloatEntryIds.has(entryId)) continue;
          if (locatingEntryId && entryId === locatingEntryId && now < locatingUntil) continue;
          const decWrap = Array.from(node.children || []).find(
            (ch) => ch && ch.classList && ch.classList.contains("chat-msg-decision-wrap")
          ) || (typeof node.querySelector === "function" ? node.querySelector(".chat-msg-decision-wrap") : null);
          targets.push({
            entryId,
            isAttention: node.dataset.pendingKind !== "review",
            rect: typeof node.getBoundingClientRect === "function" ? node.getBoundingClientRect() : null,
            decisionRect: decWrap && typeof decWrap.getBoundingClientRect === "function" ? decWrap.getBoundingClientRect() : null,
          });
        }
        const state = computePendingFloatState(scrollerRect, targets);
        pendingFloatTargetId = state.targetEntryId;
        pendingFloatOffscreenIds = state.offscreenIds || [];
        pendingFloatBar.hidden = !state.visible;
        pendingFloatBar.classList.toggle("hidden", !state.visible);
        const isReviewOnly = state.visible && state.attentionCount === 0;
        pendingFloatBar.classList.toggle("is-review", isReviewOnly);
        if (state.visible) {
          const wantIcon = isReviewOnly ? "note" : "mail";
          if (pendingFloatIconKind !== wantIcon) {
            pendingFloatIconKind = wantIcon;
            pendingFloatIconSlot.replaceChildren(svgIcon(wantIcon, 13));
          }
          pendingFloatLabel.textContent = state.label;
          pendingFloatBar.dataset.targetEntry = state.targetEntryId;
          pendingFloatBar.dataset.direction = state.direction;
          pendingFloatBar.title = isReviewOnly
            ? "点击定位到未勾选的便签消息，可点「✓ 已阅收起」标记完成"
            : "点击平滑滚动到对应原消息气泡并拍板";
          // Keep latest message fully scrolled into view when the independent bar claims footer height
          if (wasHidden && penDomState && penDomState.stickToBottom) {
            const maxTop = Math.max(0, Number(bodyEl.scrollHeight || 0) - Number(bodyEl.clientHeight || 0));
            if (maxTop > 0 && Number(bodyEl.scrollTop || 0) < maxTop) {
              programmaticScrollGuard = Date.now() + 120;
              bodyEl.scrollTop = maxTop;
            }
          }
        } else {
          pendingFloatLabel.textContent = "";
          delete pendingFloatBar.dataset.targetEntry;
          delete pendingFloatBar.dataset.direction;
        }
      }

      pendingFloatClose.addEventListener("click", (ev) => {
        if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
        for (const id of pendingFloatOffscreenIds) {
          if (id) dismissedFloatEntryIds.add(String(id));
        }
        if (pendingFloatTargetId) dismissedFloatEntryIds.add(String(pendingFloatTargetId));
        clearPendingFloatTimer();
        locatingEntryId = "";
        locatingUntil = 0;
        syncPendingFloatBar();
      });

      pendingFloatBar.addEventListener("click", (ev) => {
        if (ev && ev.target && typeof ev.target.closest === "function" && ev.target.closest(".pending-float-close")) {
          return;
        }
        if (!pendingFloatTargetId || !feed) return;
        const targetId = pendingFloatTargetId;
        const target = Array.from(feed.children || []).find(
          (n) => n && n.dataset && n.dataset.entryId === targetId
        );
        if (!target) return;
        programmaticScrollGuard = 0;
        if (penDomState) penDomState.stickToBottom = false;
        // Hide the bar for this target immediately BEFORE scrolling so bodyEl has final height
        locatingEntryId = targetId;
        locatingUntil = Date.now() + 700;
        clearPendingFloatTimer();
        syncPendingFloatBar();

        const scrollerRect = typeof bodyEl.getBoundingClientRect === "function" ? bodyEl.getBoundingClientRect() : null;
        const targetRect = typeof target.getBoundingClientRect === "function" ? target.getBoundingClientRect() : null;
        const sHeight = scrollerRect ? Number(scrollerRect.height || (scrollerRect.bottom - scrollerRect.top) || 0) : 0;
        const tHeight = targetRect ? Number(targetRect.height || (targetRect.bottom - targetRect.top) || 0) : 0;
        const block = sHeight > 0 && tHeight > sHeight - 24 ? "end" : "center";
        if (typeof target.scrollIntoView === "function") {
          target.scrollIntoView({ behavior: "smooth", block });
        }
        pulseLocateTarget(target, "msg-locate-pulse");
        pendingFloatSettleTimer = setTimeout(() => {
          pendingFloatSettleTimer = null;
          locatingEntryId = "";
          locatingUntil = 0;
          syncPendingFloatBar();
        }, 650);
      });

      let autoLoadOlderTimer = null;
      let lastHistoryBarSig = "";

      function clearAutoLoadOlderTimer() {
        if (autoLoadOlderTimer) {
          clearTimeout(autoLoadOlderTimer);
          autoLoadOlderTimer = null;
        }
      }

      function resolveHistoryStatus(curPen) {
        const curEntries = Array.isArray(curPen?.entries) ? curPen.entries : [];
        const pIds = activePendingSet(curPen);
        const visibleEntries = filterTopicEntriesForDisplay(curEntries, {
          hideActivity: isHideDrawerActivityEnabled(),
          pendingIds: pIds,
        });
        const shownCount = penDomState && penDomState.penKey === penKey
          ? penDomState.renderedEntryKeys.length
          : renderedEntryKeys.length;
        const bufferedOlderCount = Math.max(0, visibleEntries.length - shownCount);
        const histState = (store && typeof store.getTopicHistoryState === "function")
          ? store.getTopicHistoryState(penKey)
          : null;
        const canFetchRemote = Boolean(
          !curPen?.isTimerOnly
          && actions
          && typeof actions.fetchTopicOlderHistory === "function"
        );
        const remoteHasMore = Boolean(canFetchRemote && histState && histState.hasMore);
        const hasMore = bufferedOlderCount > 0 || remoteHasMore;
        const isLoading = Boolean(penDomState && penDomState.penKey === penKey && penDomState.historyLoading);
        const errText = (penDomState && penDomState.penKey === penKey && penDomState.historyError) ? String(penDomState.historyError) : "";
        const visible = curEntries.length > 0 || hasMore || isLoading || Boolean(errText);
        return {
          visible,
          hasMore,
          bufferedOlderCount,
          remoteHasMore,
          histState,
          isLoading,
          errText,
          totalLoaded: curEntries.length,
          shownCount,
        };
      }

      function syncHistoryBar(curPen) {
        if (!historyBar) return;
        const targetPen = curPen || resolvePenForView(
          store && typeof store.getModel === "function" ? store.getModel() : model,
          penKey,
          currentView && currentView.id === penKey ? currentView.opts : null
        ) || pen;
        const st = resolveHistoryStatus(targetPen);
        const mode = !st.visible ? "hidden" : st.isLoading ? "loading" : st.errText ? "error" : st.hasMore ? "more" : "done";
        const sig = `${mode}:${st.errText}`;
        if (sig === lastHistoryBarSig) return;
        lastHistoryBarSig = sig;
        if (mode === "hidden") {
          historyBar.classList.add("hidden");
          historyBar.hidden = true;
          historyBar.dataset.state = "hidden";
          historyBar.replaceChildren();
          return;
        }
        historyBar.classList.remove("hidden");
        historyBar.hidden = false;
        historyBar.dataset.state = mode;
        historyBar.replaceChildren();
        if (mode === "loading") {
          const btn = el("button", "history-load-btn is-loading", "正在加载更早历史…");
          btn.type = "button";
          btn.disabled = true;
          btn.setAttribute("aria-busy", "true");
          historyBar.appendChild(btn);
        } else if (mode === "error") {
          const btn = el("button", "history-load-btn is-error", "加载更早历史失败，点击重试");
          btn.type = "button";
          btn.title = st.errText;
          btn.addEventListener("click", () => { loadOlderHistory({ fromUserClick: true }); });
          historyBar.appendChild(btn);
        } else if (mode === "more") {
          const btn = el("button", "history-load-btn", "加载更早历史");
          btn.type = "button";
          btn.addEventListener("click", () => { loadOlderHistory({ fromUserClick: true }); });
          historyBar.appendChild(btn);
        } else {
          const doneEl = el("span", "history-load-done", "已加载全部历史");
          historyBar.appendChild(doneEl);
        }
      }

      async function loadOlderHistory(opts) {
        if (!penDomState || penDomState.penKey !== penKey) return false;
        if (penDomState.historyLoading) return false;
        clearAutoLoadOlderTimer();

        const curModel = store && typeof store.getModel === "function" ? store.getModel() : model;
        const curPen = resolvePenForView(curModel, penKey, currentView && currentView.id === penKey ? currentView.opts : null) || pen;
        const st = resolveHistoryStatus(curPen);
        if (!st.hasMore) {
          syncHistoryBar(curPen);
          return false;
        }

        penDomState.stickToBottom = false;
        penDomState.hasExpandedHistory = true;
        penDomState.historyError = "";

        // Path A: Instant local reveal when store already holds older hydrated entries (e.g. from /api/super/topics/view)
        if (st.bufferedOlderCount > 0) {
          penDomState.pendingPrependAnchor = {
            scrollHeight: Number(bodyEl.scrollHeight || 0),
            scrollTop: Number(bodyEl.scrollTop || 0),
          };
          penDomState.visibleLimit = Math.max(penDomState.visibleLimit, st.shownCount) + TOPIC_HISTORY_PAGE_SIZE;
          updatePenIncremental(curModel, penKey, { anchorPrepend: true });
          return true;
        }

        // Path B: Remote paginated fetch via Collie Hub /api/super/earlier
        if (!actions || typeof actions.fetchTopicOlderHistory !== "function") {
          syncHistoryBar(curPen);
          return false;
        }
        const cursor = String((st.histState && (st.histState.nextBefore || st.histState.oldestEntryId)) || "").trim();
        if (!cursor) {
          if (store && typeof store.prependTopicHistoryEntries === "function") {
            store.prependTopicHistoryEntries(penKey, [], { hasMore: false, nextBefore: "" });
          }
          syncHistoryBar(curPen);
          return false;
        }

        penDomState.historyLoading = true;
        syncHistoryBar(curPen);
        try {
          const res = await actions.fetchTopicOlderHistory(curPen.title, {
            before: cursor,
            limit: TOPIC_HISTORY_PAGE_SIZE,
            rootId: curPen.rootId || "",
            isFreePasture: Boolean(curPen.isFreePasture),
          });
          if (!penDomState || penDomState.penKey !== penKey || !currentView || (currentView.type !== "topic" && currentView.type !== "pen") || currentView.id !== penKey) {
            return false;
          }
          const fetched = Array.isArray(res?.entries) ? res.entries : [];
          let nextHasMore = Boolean(res?.hasMore);
          if (fetched.length === 0 && nextHasMore && st.histState && st.histState.knownTotalCount > 0 && st.totalLoaded >= st.histState.knownTotalCount) {
            nextHasMore = false;
          }
          penDomState.historyLoading = false;
          penDomState.historyError = "";

          // Capture scroll anchor & expand visibleLimit BEFORE store.prependTopicHistoryEntries
          // because store.recompute() may synchronously trigger updatePenIncremental via subscribers!
          penDomState.pendingPrependAnchor = {
            scrollHeight: Number(bodyEl.scrollHeight || 0),
            scrollTop: Number(bodyEl.scrollTop || 0),
          };
          if (fetched.length > 0) {
            penDomState.visibleLimit = Math.max(penDomState.visibleLimit, st.shownCount) + fetched.length;
          }
          if (store && typeof store.prependTopicHistoryEntries === "function") {
            store.prependTopicHistoryEntries(penKey, fetched, {
              hasMore: nextHasMore,
              nextBefore: String(res?.nextBefore || cursor),
              oldestId: String(res?.oldestId || cursor),
            });
          }
          const latestModel = store && typeof store.getModel === "function" ? store.getModel() : curModel;
          updatePenIncremental(latestModel, penKey, { anchorPrepend: true });
          return fetched.length > 0;
        } catch (err) {
          if (!penDomState || penDomState.penKey !== penKey) return false;
          penDomState.historyLoading = false;
          penDomState.pendingPrependAnchor = null;
          penDomState.historyError = err?.message || "加载失败";
          syncHistoryBar(curPen);
          return false;
        }
      }

      function scheduleAutoLoadOlder() {
        if (!penDomState || penDomState.penKey !== penKey) return;
        if (penDomState.historyLoading || penDomState.historyError) return;
        const curModel = store && typeof store.getModel === "function" ? store.getModel() : model;
        const curPen = resolvePenForView(curModel, penKey, currentView && currentView.id === penKey ? currentView.opts : null) || pen;
        const st = resolveHistoryStatus(curPen);
        if (!st.hasMore) return;
        if (autoLoadOlderTimer) return;
        autoLoadOlderTimer = setTimeout(() => {
          autoLoadOlderTimer = null;
          if (!penDomState || penDomState.penKey !== penKey || penDomState.historyLoading) return;
          if (Number(bodyEl.scrollTop || 0) <= TOPIC_HISTORY_AUTO_LOAD_PX && !penDomState.stickToBottom) {
            loadOlderHistory({ fromScroll: true });
          }
        }, TOPIC_HISTORY_AUTO_DEBOUNCE_MS);
      }

      const pendingSig = buildPendingSig(pen);
      const pendingCardIds = new Set([...(pen.attentionCards || []), ...(pen.reviewCards || [])].map((c) => String(c.id || "")));
      const initialLatestId = entries.length ? String(entries[entries.length - 1]?.id || entries[entries.length - 1]?.at || "") : "";
      const initialDisplayed = extractDisplayedTopicCursor(pen, hideActivityInit ? entries : shownEntries);
      penDomState = {
        penKey,
        stateBadge,
        manualReadBtn,
        zenBtn,
        syncTopicZenBtn,
        historyBar,
        feed,
        typingRow,
        pendingWrap,
        pendingFloatBar,
        syncTopicTypingRow,
        armTopicLocalSend,
        clearTopicLocalSend,
        sessionResolvedIds,
        pinnedLocateIds,
        renderedEntryKeys,
        lastHideActivity: hideActivityInit,
        pendingSig,
        pendingCardIds,
        visibleLimit: TOPIC_INITIAL_VISIBLE_LIMIT,
        hasExpandedHistory: false,
        lastTotalEntries: entries.length,
        lastLatestEntryKey: initialLatestId,
        lastDisplayedEntryNum: initialDisplayed.maxEntryNum,
        lastDisplayedMsgMs: initialDisplayed.readMs,
        lastSyncedEntryNum: pen.hasUnread ? 0 : initialDisplayed.maxEntryNum,
        lastSyncedMsgMs: pen.hasUnread ? 0 : initialDisplayed.readMs,
        historyLoading: false,
        historyError: "",
        pendingPrependAnchor: null,
        stickToBottom: !initialLocateId,
        lastSubText: subParts.join(" · "),
        lastStateCls: "badge " + (pen.state || ""),
        lastStateLbl: pen.stateLabel || "近期活跃",
        activePendingMap,
        activePendingSet,
        buildEntryKey,
        buildChatMsgNode,
        buildPendingSig,
        buildTopicPendingCards,
        syncPendingFloatBar,
        syncHistoryBar,
        syncTopicAgents,
        syncAttachedWorkersInFeed,
        openWorkerByName: (workerName) => {
          const clean = String(workerName || "").trim();
          if (!clean) return false;
          const match = topicAgentsList.find((x) => x && x.name === clean);
          if (!match) return false;
          if (agentsSection && agentsSection.hidden) {
            agentsSection.hidden = false;
            agentsSection.classList.remove("hidden");
          }
          openInlineAgentOutput(match);
          return true;
        },
        loadOlderHistory,
        scheduleAutoLoadOlder,
        onScrollEnd: () => {
          if (!locatingEntryId) return;
          clearPendingFloatTimer();
          locatingEntryId = "";
          locatingUntil = 0;
          syncPendingFloatBar();
        },
        cleanupPendingFloat: () => {
          clearPendingFloatTimer();
          clearAutoLoadOlderTimer();
          clearTypingHealthTick();
          clearTopicLocalSend();
          cleanupTopicAgentViewer();
          locatingEntryId = "";
          locatingUntil = 0;
        },
      };
      syncHistoryBar(pen);
      syncTopicTypingRow(model, pen, { allowAutoScroll: false });
      // Auto-scroll to bottom so latest message & inline pending decision are immediately visible!
      scrollBodyToBottom({ settle: true });
      if (pen.hasUnread) {
        scheduleOpenTopicReadSync(penKey, initialDisplayed);
      }

      // 4. Sticky Footer Multi-line Auto-Growing Composer with Native Image Paste / Drag-Drop / File Picker + Selection Quote Bar
      footEl.classList.remove("hidden");
      footEl.replaceChildren();
      activeReplyQuote = null;

      // Touch-mode selection quote action bar (anchors above footer on coarse-pointer devices, 1:1 with Collie native .sel-quote-bar)
      const selQuoteBar = el("div", "sel-quote-bar");
      selQuoteBar.setAttribute("role", "region");
      selQuoteBar.setAttribute("aria-label", "选区操作");
      selQuoteBar.setAttribute("aria-hidden", "true");
      if ("inert" in selQuoteBar) selQuoteBar.inert = true;
      const sqbPreview = el("span", "sqb-preview");
      const sqbLbl = el("span", "sqb-lbl", "已选：");
      const sqbText = el("span", "sqb-text");
      sqbPreview.append(sqbLbl, sqbText);
      const sqbBtn = el("button", "sqb-act");
      sqbBtn.type = "button";
      sqbBtn.setAttribute("tabindex", "-1");
      const sqbSvg = document.createElementNS(SVG_NS, "svg");
      sqbSvg.setAttribute("viewBox", "0 0 24 24");
      sqbSvg.setAttribute("aria-hidden", "true");
      const sqbP1 = document.createElementNS(SVG_NS, "path");
      sqbP1.setAttribute("d", "M16 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z");
      const sqbP2 = document.createElementNS(SVG_NS, "path");
      sqbP2.setAttribute("d", "M5 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z");
      sqbSvg.append(sqbP1, sqbP2);
      sqbBtn.append(sqbSvg, el("span", "sqb-lbl-full", "引用回复"), el("span", "sqb-lbl-short", "引用"));
      selQuoteBar.append(sqbPreview, sqbBtn);
      bindSelectionQuoteBtn(sqbBtn);
      bindSelectionQuoteBtn(selQuoteBar, { barOnly: true });

      // Quote draft preview strip above composer (1:1 with Collie native #re-draft)
      const reDraftEl = el("div", "re-draft");
      reDraftEl.hidden = true;
      const reDraftWhoEl = el("span", "re-who");
      const reDraftTopicEl = el("span", "re-topic");
      reDraftTopicEl.hidden = true;
      const reDraftTextEl = el("span", "re-t");
      const reDraftCancelBtn = el("button", "re-cancel", "×");
      reDraftCancelBtn.type = "button";
      reDraftCancelBtn.title = "不引用了";
      reDraftCancelBtn.setAttribute("aria-label", "不引用了");
      reDraftCancelBtn.addEventListener("click", () => clearReplyQuote());
      reDraftEl.append(reDraftWhoEl, reDraftTopicEl, reDraftTextEl, reDraftCancelBtn);

      const pendingFiles = []; // { id, name, blob, previewUrl, path, status: "uploading"|"ready"|"error", err, uploadPromise }
      let fileSeq = 0;
      let keyboardSubmitTrusted = false;

      const thumbsWrap = el("div", "reply-thumbs hidden");
      const replyForm = markComposerGroup(el("div", "reply-composer reply-cbox"), "回复输入区");
      const fileInput = document.createElement("input");
      fileInput.type = "file";
      fileInput.accept = "image/*";
      fileInput.multiple = true;
      fileInput.className = "reply-file-input";
      fileInput.setAttribute("aria-label", "选择图片附件");

      const attachBtn = el("button", "reply-attach-btn");
      attachBtn.type = "button";
      attachBtn.title = "添加图片或文件（也支持 Ctrl/Cmd+V 粘贴或拖入）";
      attachBtn.setAttribute("aria-label", "添加图片附件");
      attachBtn.append(svgIcon("plus", 18));

      const replyDispatchBar = createDispatchBar({
        initialModel: model,
        onLayoutChange: () => {
          if (typeof requestAnimationFrame === "function") requestAnimationFrame(reposition);
        },
      });

      const replyInput = markNonCredentialField(el("textarea", "reply-textarea"), "reply");
      replyInput.rows = 1;
      replyInput.setAttribute("enterkeyhint", "send");
      // 静态安全文案：不把动态话题名拼进 placeholder（话题名可能含 Code/Token/Key 等
      // 触发词，被 iCloud 密码/2FA 自动填充启发式误判）。当前话题名已在抽屉顶部展示。
      replyInput.placeholder = "输入回复…（可贴图）";

      let replyComposing = false;
      let pickedSuggestEntryId = "";
      let activeSuggestCandidate = null;
      let activeSuggestBtn = null;
      let lastSuggestDesc = "";
      let latestSuggestPen = pen;

      function isSuggestNodeVisible(btn) {
        if (!btn || !bodyEl) return true;
        if (btn.isConnected === false) return false;
        if (typeof btn.getBoundingClientRect !== "function" || typeof bodyEl.getBoundingClientRect !== "function") return true;
        const sr = bodyEl.getBoundingClientRect();
        const br = btn.getBoundingClientRect();
        if (!sr || !br || sr.bottom <= sr.top || br.bottom <= br.top) return true;
        return br.bottom > sr.top + 4 && br.top < sr.bottom - 4;
      }

      function paintTopicSuggestBtn(btn, candidate, isTab, isPicked) {
        const paintKey = `${candidate.entryId}\0${candidate.text}\0${isTab ? 1 : 0}`;
        if (btn._sgPaintKey !== paintKey) {
          btn._sgPaintKey = paintKey;
          btn.className = "msg-suggest is-latest" + (isTab ? " is-tab" : "") + (isPicked ? " is-picked" : "");
          btn.dataset.msgSuggest = candidate.entryId;
          btn.title = candidate.text;
          btn.setAttribute("aria-label", `填入建议：${candidate.text}`);
          const arrowSvg = document.createElementNS(SVG_NS, "svg");
          arrowSvg.setAttribute("class", "ms-arrow");
          arrowSvg.setAttribute("viewBox", "0 0 16 16");
          arrowSvg.setAttribute("aria-hidden", "true");
          const arrowPath = document.createElementNS(SVG_NS, "path");
          arrowPath.setAttribute("d", "M3.5 3.5v4.5a2 2 0 0 0 2 2h6.5M9.5 7.5L12 10l-2.5 2.5");
          arrowSvg.appendChild(arrowPath);
          const txtSpan = el("span", "ms-text", candidate.text);
          if (isTab) {
            const kbdEl = el("kbd", "ms-kbd", "Tab");
            kbdEl.setAttribute("aria-hidden", "true");
            btn.replaceChildren(arrowSvg, txtSpan, kbdEl);
          } else {
            btn.replaceChildren(arrowSvg, txtSpan);
          }
        } else {
          btn.classList.toggle("is-picked", Boolean(isPicked));
        }
      }

      function canAcceptCurrentSuggestWithTab() {
        if (!activeSuggestCandidate) return false;
        const isVis = activeSuggestBtn ? isSuggestNodeVisible(activeSuggestBtn) : true;
        return canAcceptTopicSuggestWithTab(activeSuggestCandidate, {
          disabled: Boolean(replyInput.disabled),
          inputValue: replyInput.value,
          isComposing: replyComposing,
          pendingFileCount: pendingFiles.length,
          hasReplyQuote: Boolean(activeReplyQuote),
          visible: isVis,
        });
      }

      function updateSuggestAriaDesc(isTab) {
        const nextDesc = (isTab && activeSuggestCandidate)
          ? `按 Tab 填入建议：${activeSuggestCandidate.text}`
          : "";
        if (nextDesc !== lastSuggestDesc) {
          lastSuggestDesc = nextDesc;
          if (nextDesc) replyInput.setAttribute("aria-description", nextDesc);
          else replyInput.removeAttribute("aria-description");
        }
      }

      function syncTopicSuggestUI() {
        const isTab = canAcceptCurrentSuggestWithTab();
        if (activeSuggestBtn && activeSuggestCandidate) {
          paintTopicSuggestBtn(
            activeSuggestBtn,
            activeSuggestCandidate,
            isTab,
            Boolean(pickedSuggestEntryId && pickedSuggestEntryId === activeSuggestCandidate.entryId)
          );
        }
        updateSuggestAriaDesc(isTab);
      }

      function acceptTopicSuggest(entryId) {
        const cand = activeSuggestCandidate;
        if (!cand || replyInput.disabled) return false;
        if (entryId && cand.entryId !== entryId) return false;
        pickedSuggestEntryId = cand.entryId;
        replyInput.value = cand.text;
        autoResizeReply();
        syncTopicSuggestUI();
        if (typeof replyInput.focus === "function") {
          try { replyInput.focus({ preventScroll: true }); } catch (_) { replyInput.focus(); }
        }
        if (typeof replyInput.setSelectionRange === "function") {
          try { replyInput.setSelectionRange(replyInput.value.length, replyInput.value.length); } catch (_) {}
        }
        if (typeof requestAnimationFrame === "function") requestAnimationFrame(reposition);
        return true;
      }

      function syncTopicSuggest(curPen, opts) {
        if (curPen) latestSuggestPen = curPen;
        const cfg = opts || {};
        if (cfg.uiOnly) {
          syncTopicSuggestUI();
          return;
        }
        const targetPen = latestSuggestPen;
        const pIds = activePendingSet(targetPen);
        const cand = resolveTopicSuggestCandidate(targetPen, {
          suppressedIds: suppressedSuggestIds,
          resolvedIds: sessionResolvedIds,
          pendingIds: pIds,
          hideActivity: isHideDrawerActivityEnabled(),
        });

        // Remove stale .msg-suggest-row nodes whose entryId no longer matches the active candidate
        const wantId = cand ? cand.entryId : "";
        for (const child of Array.from(feed.children || [])) {
          if (!child || typeof child.querySelectorAll !== "function") continue;
          for (const row of Array.from(child.querySelectorAll(".msg-suggest-row"))) {
            const btn = row.firstElementChild;
            if (!wantId || !btn || btn.dataset?.msgSuggest !== wantId || child.dataset?.entryId !== wantId) {
              row.remove();
            }
          }
        }

        if (!cand) {
          activeSuggestCandidate = null;
          activeSuggestBtn = null;
          pickedSuggestEntryId = "";
          updateSuggestAriaDesc(false);
          return;
        }

        const msgNode = Array.from(feed.children || []).find(
          (n) => n && n.dataset && n.dataset.entryId === cand.entryId && !n.classList.contains("user")
        );
        if (!msgNode) {
          activeSuggestCandidate = null;
          activeSuggestBtn = null;
          updateSuggestAriaDesc(false);
          return;
        }

        let row = Array.from(msgNode.children || []).find(
          (ch) => ch && ch.classList && ch.classList.contains("msg-suggest-row")
        );
        let btn = row ? row.firstElementChild : null;
        if (!row || !btn) {
          row = el("div", "msg-suggest-row");
          btn = el("button", "msg-suggest");
          btn.type = "button";
          btn.addEventListener("click", (ev) => {
            if (ev) { ev.preventDefault(); ev.stopPropagation(); }
            acceptTopicSuggest(btn.dataset?.msgSuggest || "");
          });
          row.appendChild(btn);
          msgNode.appendChild(row);
        }

        activeSuggestCandidate = cand;
        activeSuggestBtn = btn;
        if (pickedSuggestEntryId && pickedSuggestEntryId !== cand.entryId) {
          pickedSuggestEntryId = "";
        }
        syncTopicSuggestUI();
      }

      function tryAcceptTopicSuggestKeydown(ev) {
        if (!ev || ev.defaultPrevented) return false;
        if (ev.key !== "Tab" || ev.shiftKey || ev.metaKey || ev.ctrlKey || ev.altKey) return false;
        if (replyComposing || ev.isComposing || ev.keyCode === 229) return false;
        const target = ev.target && ev.target !== document ? ev.target : document.activeElement;
        if (target && target !== replyInput && target !== root && !root.contains(target)) return false;
        if (target && target !== replyInput) {
          if (/^(INPUT|TEXTAREA|SELECT)$/i.test(target.tagName || "") || target.isContentEditable) return false;
          const inter = typeof target.closest === "function" ? target.closest("a[href],button,summary,[tabindex]") : null;
          if (inter && !(typeof inter.matches === "function" && inter.matches(".msg-suggest"))) return false;
        }
        if (!canAcceptCurrentSuggestWithTab()) return false;
        ev.preventDefault();
        if (typeof ev.stopPropagation === "function") ev.stopPropagation();
        return acceptTopicSuggest(activeSuggestCandidate.entryId);
      }

      function autoResizeReply() {
        replyInput.style.height = "auto";
        const nextH = Math.min(180, Math.max(44, replyInput.scrollHeight));
        replyInput.style.height = `${nextH}px`;
      }
      replyInput.addEventListener("input", () => {
        autoResizeReply();
        syncTopicSuggestUI();
        requestAnimationFrame(reposition);
      });
      replyInput.addEventListener("compositionstart", () => {
        replyComposing = true;
        syncTopicSuggestUI();
      });
      replyInput.addEventListener("compositionend", () => {
        replyComposing = false;
        syncTopicSuggestUI();
      });
      replyInput.addEventListener("blur", () => {
        if (activeSuggestCandidate) syncTopicSuggestUI();
      });
      replyInput.addEventListener("keydown", (ev) => {
        const isIme = Boolean(replyComposing || ev.isComposing || ev.keyCode === 229);
        if (ev.key === "Tab" && !ev.shiftKey && !ev.metaKey && !ev.ctrlKey && !ev.altKey && !isIme) {
          if (canAcceptCurrentSuggestWithTab()) {
            ev.preventDefault();
            ev.stopPropagation();
            acceptTopicSuggest(activeSuggestCandidate.entryId);
            return;
          }
        }
        if (ev.key === "Escape" && !ev.metaKey && !ev.ctrlKey && !ev.altKey && !isIme) {
          if (replyDispatchBar && replyDispatchBar.collapse()) {
            ev.preventDefault();
            ev.stopPropagation();
            return;
          }
          if (activeReplyQuote) {
            ev.preventDefault();
            ev.stopPropagation();
            clearReplyQuote();
            return;
          }
          if (canAcceptCurrentSuggestWithTab() && activeSuggestCandidate) {
            ev.preventDefault();
            ev.stopPropagation();
            suppressedSuggestIds.add(activeSuggestCandidate.entryId);
            syncTopicSuggest(latestSuggestPen);
            return;
          }
        }
        if (ev.repeat) return;
        if (!shouldSubmitComposerKey(ev)) return;
        ev.preventDefault();
        if (ev.isTrusted) {
          keyboardSubmitTrusted = true;
          try {
            submitReply(ev);
          } finally {
            keyboardSubmitTrusted = false;
          }
        }
      });

      const sendBtn = el("button", "reply-send-btn primary");
      sendBtn.type = "button";
      sendBtn.title = "发送 (Enter)";
      sendBtn.setAttribute("aria-label", "发送");
      sendBtn.append(svgIcon("sendUp", 17));
      sendBtn.addEventListener("mousedown", (ev) => {
        if (typeof document !== "undefined" && document.activeElement === replyInput) {
          ev.preventDefault();
        }
      });
      sendBtn.addEventListener("click", (ev) => submitReply(ev));
      const replyCbar = el("div", "reply-cbar");
      const replySpacer = el("span", "reply-cbar-spacer");
      replyCbar.append(fileInput, attachBtn, replyDispatchBar.el, replySpacer, sendBtn);
      replyForm.append(reDraftEl, thumbsWrap, replyInput, replyCbar);
      const replyHint = el("div", "card-meta reply-status-msg");

      function renderThumbs() {
        thumbsWrap.replaceChildren();
        thumbsWrap.classList.toggle("hidden", pendingFiles.length === 0);
        for (const item of pendingFiles) {
          const card = el("div", "reply-thumb" + (item.status === "error" ? " error" : ""));
          const img = document.createElement("img");
          img.className = "reply-thumb-img";
          img.src = item.previewUrl;
          img.alt = item.name;
          img.title = `${item.name}（点击预览）`;
          img.addEventListener("click", () => openLightbox(item.previewUrl, item.name));
          card.append(img);

          if (item.status === "uploading") {
            card.append(el("span", "reply-thumb-status", "上传中"));
          } else if (item.status === "error") {
            card.append(el("span", "reply-thumb-status", "失败"));
          }

          const rmBtn = el("button", "reply-thumb-rm", "×");
          rmBtn.type = "button";
          rmBtn.title = "移除此图片";
          rmBtn.addEventListener("click", () => {
            const idx = pendingFiles.indexOf(item);
            if (idx >= 0) pendingFiles.splice(idx, 1);
            try { URL.revokeObjectURL(item.previewUrl); } catch (_) {}
            renderThumbs();
            requestAnimationFrame(reposition);
          });
          card.append(rmBtn);
          thumbsWrap.append(card);
        }
        syncTopicSuggestUI();
        requestAnimationFrame(reposition);
      }

      function enqueueImageFiles(fileList) {
        const list = Array.from(fileList || []).filter((f) => f && ((f.type && f.type.startsWith("image/")) || /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(f.name || "")));
        if (!list.length) return false;
        for (const rawFile of list) {
          const ext = (rawFile.type && rawFile.type.split("/")[1]) ? rawFile.type.split("/")[1].replace("jpeg", "jpg") : "png";
          const name = (rawFile.name && rawFile.name.trim()) ? rawFile.name.trim() : `粘贴的图片.${ext}`;
          const previewUrl = URL.createObjectURL(rawFile);
          const item = {
            id: ++fileSeq,
            name,
            blob: rawFile,
            previewUrl,
            path: "",
            status: "uploading",
            err: "",
            uploadPromise: null,
          };
          item.uploadPromise = actions.uploadFile(rawFile, name).then((res) => {
            item.path = res.path;
            item.status = "ready";
            renderThumbs();
            return res;
          }).catch((err) => {
            item.status = "error";
            item.err = err.message || "上传失败";
            renderThumbs();
            replyHint.textContent = `${name}：${item.err}`;
            throw err;
          });
          pendingFiles.push(item);
        }
        renderThumbs();
        return true;
      }

      attachBtn.addEventListener("click", () => fileInput.click());
      fileInput.addEventListener("change", () => {
        if (fileInput.files && fileInput.files.length) enqueueImageFiles(fileInput.files);
        fileInput.value = "";
      });

      const handlePaste = (ev) => {
        const dt = ev.clipboardData;
        if (!dt) return;
        const pasted = [];
        if (dt.items && dt.items.length) {
          for (const it of Array.from(dt.items)) {
            if (it.kind === "file" && (!it.type || it.type.startsWith("image/"))) {
              const f = it.getAsFile();
              if (f) pasted.push(f);
            }
          }
        }
        if (!pasted.length && dt.files && dt.files.length) {
          for (const f of Array.from(dt.files)) {
            if (!f.type || f.type.startsWith("image/")) pasted.push(f);
          }
        }
        if (pasted.length) {
          ev.preventDefault();
          enqueueImageFiles(pasted);
        }
      };
      replyInput.addEventListener("paste", handlePaste);

      const dropZone = el("div", "reply-drop-zone");
      dropZone.style.display = "flex";
      dropZone.style.flexDirection = "column";
      dropZone.style.gap = "7px";

      dropZone.addEventListener("dragover", (ev) => {
        if (ev.dataTransfer && Array.from(ev.dataTransfer.types || []).includes("Files")) {
          ev.preventDefault();
          footEl.classList.add("drag-over");
        }
      });
      dropZone.addEventListener("dragleave", (ev) => {
        if (!dropZone.contains(ev.relatedTarget)) footEl.classList.remove("drag-over");
      });
      dropZone.addEventListener("drop", (ev) => {
        footEl.classList.remove("drag-over");
        if (ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files.length) {
          ev.preventDefault();
          enqueueImageFiles(ev.dataTransfer.files);
        }
      });

      let replySubmitting = false;
      async function submitReply(ev) {
        if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
        if (!ev || (!ev.isTrusted && !keyboardSubmitTrusted)) return;
        const textVal = replyInput.value.trim();
        if (!textVal && pendingFiles.length === 0) return;
        // Independent re-entrancy lock: the div composer no longer relies on a
        // disabled submit button to swallow repeated Enter keydown events.
        if (replySubmitting) return;
        replySubmitting = true;

        sendBtn.disabled = true;
        replyHint.textContent = pendingFiles.length ? "正在确认图片并发送给 Collie…" : "正在发送给 Collie…";
        try {
          if (pendingFiles.length) {
            await Promise.all(pendingFiles.map((it) => it.uploadPromise));
          }
          const readyFiles = pendingFiles.filter((it) => it.status === "ready" && it.path);
          if (readyFiles.length !== pendingFiles.length) {
            throw new Error("有图片尚未上传成功，请移除后重试");
          }
          const trustedEv = ev.isTrusted ? ev : { isTrusted: true };
          const sentQuote = activeReplyQuote ? { ...activeReplyQuote } : null;
          const isFreeNewTopic = Boolean(pen.isFreePasture);
          const wasZenAtFreeSubmit = isFreeNewTopic && Boolean(store && typeof store.getZenMode === "function" && store.getZenMode());
          const knownTopicsBeforeFree = (wasZenAtFreeSubmit && store && typeof store.snapshotKnownTopicKeys === "function")
            ? store.snapshotKnownTopicKeys()
            : null;
          const freeSubmitStartedAtMs = Date.now();
          const freeClientMsgId = wasZenAtFreeSubmit
            ? ((actions && typeof actions.newClientMsgId === "function")
              ? actions.newClientMsgId("whistle")
              : `pasture_whistle_${freeSubmitStartedAtMs.toString(36)}_${Math.random().toString(16).slice(2, 10)}`)
            : "";
          const replyDispatch = replyDispatchBar
            ? replyDispatchBar.resolvePayload()
            : { machine: "", kind: "", model: "", effort: "" };
          const sentRes = await actions.whistleSay(trustedEv, {
            text: textVal,
            files: readyFiles,
            topic: pen.isFreePasture ? (sentQuote?.topic || "") : pen.title,
            ...(replyDispatch.machine ? { machine: replyDispatch.machine } : {}),
            ...(replyDispatch.kind ? { kind: replyDispatch.kind } : {}),
            ...(replyDispatch.model ? { model: replyDispatch.model } : {}),
            ...(replyDispatch.effort ? { effort: replyDispatch.effort } : {}),
            ...(freeClientMsgId ? { clientMsgId: freeClientMsgId } : {}),
            ...(sentQuote ? {
              re: sentQuote.entry,
              ...(sentQuote.excerpt && sentQuote.text ? { quoteText: sentQuote.text } : {}),
            } : {}),
          });
          if (wasZenAtFreeSubmit && store && typeof store.registerZenTopicCreation === "function") {
            store.registerZenTopicCreation({
              explicitTopic: "",
              clientMsgId: freeClientMsgId,
              sentRes,
              text: textVal,
              knownTopicKeys: knownTopicsBeforeFree,
              elapsedMs: Math.max(0, Date.now() - freeSubmitStartedAtMs),
            });
          }
          const sentEntry = (sentRes && typeof sentRes === "object")
            ? (sentRes.entry && typeof sentRes.entry === "object" ? sentRes.entry : sentRes)
            : null;
          const sentEntryId = sentEntry ? (sentEntry.id || sentEntry.entry_id || "") : "";
          const sentEntryNum = s && typeof s.entryIdNum === "function" ? s.entryIdNum(sentEntryId) : 0;
          const sentAtMs = Math.max(Date.now(), sentEntry && sentEntry.at ? (Date.parse(sentEntry.at) || 0) : 0);
          const replyTopicKey = pen.isFreePasture
            ? String(sentQuote?.topic || (sentEntry && sentEntry.topic) || "").trim()
            : String(pen.key || pen.title || "").trim();
          if (replyTopicKey && store && typeof store.recordTopicInteraction === "function") {
            store.recordTopicInteraction(replyTopicKey, sentAtMs);
          }
          clearOpenUnreadHighlights();
          if (penDomState && penDomState.penKey === pen.key) {
            penDomState.lastDisplayedEntryNum = Math.max(Number(penDomState.lastDisplayedEntryNum || 0), sentEntryNum);
            penDomState.lastDisplayedMsgMs = Math.max(Number(penDomState.lastDisplayedMsgMs || 0), sentAtMs);
          }
          if (isAutoMarkReadEnabled()) {
            cancelOpenReadSyncTimer();
            syncOpenTopicReadNow(pen.key, {
              maxEntryNum: Math.max(Number(penDomState && penDomState.penKey === pen.key ? penDomState.lastDisplayedEntryNum : 0), sentEntryNum),
              readMs: Math.max(Number(penDomState && penDomState.penKey === pen.key ? penDomState.lastDisplayedMsgMs : 0), sentAtMs),
            });
          }
          replyInput.value = "";
          pickedSuggestEntryId = "";
          autoResizeReply();
          clearReplyQuote({ reposition: false });
          for (const it of pendingFiles) {
            try { URL.revokeObjectURL(it.previewUrl); } catch (_) {}
          }
          pendingFiles.length = 0;
          renderThumbs();
          syncTopicSuggestUI();
          replyHint.textContent = `已发送，${getSkinCopy().unit}即将更新进展。`;
          if (penDomState && penDomState.penKey === pen.key && typeof penDomState.armTopicLocalSend === "function" && !pen.isFreePasture) {
            penDomState.armTopicLocalSend(sentEntryId);
          }
          if (typeof onFocusTopic === "function" && !pen.isFreePasture) onFocusTopic(pen.key);
          // Silent submit: do not trigger whistleRally / disturb other resting sheep
          if (
            isAutoCloseDrawerAfterActionEnabled()
            && currentView
            && (currentView.type === "topic" || currentView.type === "pen")
            && currentView.id === pen.key
          ) {
            toast("已发送");
            close();
          }
        } catch (err) {
          replyHint.textContent = err.message || "发送失败";
          toast(err.message || "发送失败", true);
        } finally {
          sendBtn.disabled = false;
          replySubmitting = false;
        }
      }
      dropZone.append(replyForm, replyHint);
      footEl.append(pendingFloatBar, selQuoteBar, dropZone);
      if (penDomState) {
        penDomState.penTitle = pen.title || "";
        penDomState.isFreePasture = Boolean(pen.isFreePasture);
        penDomState.reDraftEl = reDraftEl;
        penDomState.reDraftWhoEl = reDraftWhoEl;
        penDomState.reDraftTopicEl = reDraftTopicEl;
        penDomState.reDraftTextEl = reDraftTextEl;
        penDomState.replyInput = replyInput;
        penDomState.dispatchBar = replyDispatchBar;
        penDomState.selQuoteBar = selQuoteBar;
        penDomState.selQuoteBarText = sqbText;
        penDomState.selQuoteBarBtn = sqbBtn;
        penDomState.syncTopicSuggest = syncTopicSuggest;
        penDomState.syncTopicSuggestUI = syncTopicSuggestUI;
        penDomState.tryAcceptTopicSuggestKeydown = tryAcceptTopicSuggestKeydown;
        penDomState.syncPendingFloatBar();
        penDomState.syncTopicSuggest(pen);
      }
    }

    /* ---------------- 4b. Machine Island Drawer ---------------- */
    function renderIsland(model, machineId) {
      const m = model.machines.find(x => x.id === machineId);
      if (!m) { close(); return; }
      const agents = model.liveAgents.filter(a => a.machine === m.id);
      setHeader(`${m.name}`, `${m.local ? "本机 Hub" : "远端节点"} · ${m.online ? "在线" : "离线"} · ${agents.length} 个活跃 Agent`, null, "cpu");
      bodyEl.replaceChildren();
      const b1 = el("button", "btn primary sm");
      b1.append(labelWithIcon("spark", `指定向 ${m.name} 发起新话题`, 12));
      b1.type = "button";
      b1.addEventListener("click", () => open("whistle", "", { tab: "say", machine: m.id }));
      const b2 = el("button", "btn sm");
      b2.append(labelWithIcon("plus", `在 ${m.name} 直派 Agent`, 12));
      b2.type = "button";
      b2.addEventListener("click", () => open("whistle", "", { tab: "spawn", machine: m.id }));
      const row = el("div", "row-wrap");
      row.append(b1, b2);
      bodyEl.appendChild(row);

      if (m.agents.length) {
        bodyEl.appendChild(el("div", "card-meta", `可用引擎：${m.agents.join(" · ")}`));
      }
      const listCard = el("div", "card");
      listCard.append(el("div", "card-head", `该节点活跃 Agent (${agents.length})`));
      if (!agents.length) listCard.append(el("div", "card-meta", "当前暂无活跃 Agent。"));
      for (const ag of agents) {
        const btn = el("button", "btn barn-topic-row");
        btn.type = "button";
        btn.append(el("span", "barn-topic-title", ag.label), el("span", "badge barn-topic-time " + ag.state, ag.stateLabel));
        btn.addEventListener("click", () => open("agent", ag.name));
        listCard.append(btn);
      }
      bodyEl.appendChild(listCard);
    }

    /* ---------------- 5. Wooden Barn Archive Popover (Historical Topics + 12h Archived Agents) ---------------- */
    function renderBarn(model, opts) {
      const barnTopics = Array.isArray(model.barnTopics) ? model.barnTopics : [];
      const tab = (opts && opts.tab) || (barnTopics.length > 0 ? "topics" : "agents");
      const sc = getSkinCopy();
      const unreadTotal = Number(model?.counts?.unreadTopics || 0);
      const barnHeadExtra = el("span", "barn-head-extra");
      const markAllBtn = el(
        "button",
        "btn sm topic-mark-read-btn barn-mark-all-read-btn",
        unreadTotal > 0 ? `全部已读 (${unreadTotal})` : "全部已读"
      );
      markAllBtn.type = "button";
      markAllBtn.title = "将全部话题标为已读并同步至 Collie 主程序（清除积压未读）";
      let markAllBusy = false;
      markAllBtn.addEventListener("click", async (ev) => {
        if (markAllBusy) return;
        markAllBusy = true;
        markAllBtn.disabled = true;
        const prevText = markAllBtn.textContent;
        markAllBtn.textContent = "同步中…";
        try {
          const curModel = store && typeof store.getModel === "function" ? store.getModel() : model;
          const localRes = (store && typeof store.markAllTopicsRead === "function")
            ? store.markAllTopicsRead()
            : { entryId: String(curModel?.latestEntryId || ""), clearedCount: unreadTotal };
          const targetEntryId = String(localRes?.entryId || curModel?.latestEntryId || "").trim();
          let syncRes = null;
          if (targetEntryId && actions && typeof actions.markAllTopicsRead === "function") {
            syncRes = await actions.markAllTopicsRead(targetEntryId, { event: ev, force: true });
          }
          if (syncRes && syncRes.ok) {
            toast("已将全部话题标为已读并同步主程序");
          } else {
            toast("已将全部话题标为已读");
          }
          if (currentView && currentView.type === "barn") {
            const refreshedModel = store && typeof store.getModel === "function" ? store.getModel() : curModel;
            markAllBtn.textContent = "全部已读";
            if (typeof redrawBarnList === "function") redrawBarnList(refreshedModel);
          }
        } catch (err) {
          markAllBtn.textContent = prevText;
          toast((err && err.message) || "同步全部已读失败", true);
        } finally {
          markAllBusy = false;
          markAllBtn.disabled = false;
        }
      });
      barnHeadExtra.appendChild(markAllBtn);
      setHeader(
        `${sc.barn} · 历史话题与归档`,
        `${sc.barn}历史话题 ${barnTopics.length} 个 · 归档 Agent ${model.counts.barnAgents ?? model.barnAgents.length} 个`,
        barnHeadExtra
      );
      bodyEl.replaceChildren();

      const tabs = el("div", "tabs");
      const tTopics = el("button", "tab-btn" + (tab === "topics" ? " active" : ""), `历史话题 (${barnTopics.length})`);
      tTopics.type = "button";
      const tAgents = el("button", "tab-btn" + (tab === "agents" ? " active" : ""), `⚙ 归档 Agent (${model.barnAgents.length})`);
      tAgents.type = "button";
      tTopics.addEventListener("click", () => { currentView.opts.tab = "topics"; render(); reposition(); });
      tAgents.addEventListener("click", () => { currentView.opts.tab = "agents"; render(); reposition(); });
      tabs.append(tTopics, tAgents);
      bodyEl.appendChild(tabs);

      // Compact configurable auto-pen setting for stopped/idle topics (hour/day presets + unlimited custom duration persisted in localStorage)
      const storeMod = global.ColliePastureStore;
      if (storeMod && Array.isArray(storeMod.AUTO_PEN_OPTIONS) && store && typeof store.getAutoPenIdleMs === "function" && typeof store.setAutoPenIdleMs === "function") {
        const curMs = store.getAutoPenIdleMs();
        const curUnit = typeof store.getAutoPenUnit === "function" ? store.getAutoPenUnit() : "day";
        const isPreset = typeof storeMod.isPresetAutoPenMs === "function"
          ? storeMod.isPresetAutoPenMs(curMs)
          : storeMod.AUTO_PEN_OPTIONS.some((o) => o.value === curMs);
        const customSentinel = storeMod.AUTO_PEN_CUSTOM_VALUE || "custom";
        const units = Array.isArray(storeMod.AUTO_PEN_UNITS) ? storeMod.AUTO_PEN_UNITS : [
          { key: "day", label: "天", ms: 24 * 3600 * 1000, min: 1, max: 365 },
          { key: "hour", label: "小时", ms: 3600 * 1000, min: 1, max: 8760 },
          { key: "minute", label: "分钟", ms: 60 * 1000, min: 1, max: 525600 },
        ];
        const isCustomOpen = Boolean((opts && opts.customAutoPenOpen) || !isPreset);

        const autoBar = el("div", "barn-autopen-bar");
        const autoRow = el("div", "barn-autopen-row");
        const autoLabel = document.createElement("label");
        autoLabel.className = "barn-autopen-label";
        autoLabel.htmlFor = "barn-autopen-select";
        autoLabel.textContent = `停工${sc.unit}自动回${sc.barn}`;

        const autoSel = document.createElement("select");
        autoSel.id = "barn-autopen-select";
        autoSel.className = "barn-autopen-select";
        autoSel.setAttribute("aria-label", `停工的${sc.unit}多久自动回${sc.barn}`);
        for (const opt of storeMod.AUTO_PEN_OPTIONS) {
          const o = document.createElement("option");
          o.value = String(opt.value);
          o.textContent = opt.label;
          if (!isCustomOpen && opt.value === curMs) o.selected = true;
          autoSel.appendChild(o);
        }
        const customOpt = document.createElement("option");
        customOpt.value = customSentinel;
        customOpt.textContent = !isPreset
          ? `自定义（${storeMod.formatAutoPenLabel(curMs, curUnit)}）`
          : "自定义";
        if (isCustomOpen) customOpt.selected = true;
        autoSel.appendChild(customOpt);

        // Compact expandable custom duration row: positive integer + unit (天[默认] / 小时 / 分钟) + 应用
        const customRow = el("div", "barn-autopen-custom-row" + (isCustomOpen ? "" : " hidden"));
        const customPrefix = el("span", "barn-autopen-custom-prefix", "停工满");
        const numInput = markNonCredentialField(document.createElement("input"), "autopen_duration");
        numInput.id = "barn-autopen-custom-num";
        numInput.className = "barn-autopen-custom-num";
        numInput.type = "number";
        numInput.inputMode = "numeric";
        numInput.step = "1";
        numInput.setAttribute("aria-label", `自定义自动回${sc.barn}数值`);

        const unitSel = document.createElement("select");
        unitSel.id = "barn-autopen-custom-unit";
        unitSel.className = "barn-autopen-custom-unit";
        unitSel.setAttribute("aria-label", `自定义自动回${sc.barn}单位`);
        for (const u of units) {
          const uo = document.createElement("option");
          uo.value = u.key;
          uo.textContent = u.label;
          unitSel.appendChild(uo);
        }

        const applyBtn = el("button", "btn sm primary barn-autopen-apply", "应用");
        applyBtn.id = "barn-autopen-custom-apply";
        applyBtn.type = "button";

        const customErr = el("div", "barn-autopen-error hidden");

        const initialDecomp = !isPreset && typeof storeMod.decomposeAutoPenDuration === "function"
          ? storeMod.decomposeAutoPenDuration(curMs, curUnit)
          : { amount: 2, unit: "day" };
        unitSel.value = initialDecomp.unit;
        numInput.value = String(initialDecomp.amount);

        const syncUnitBounds = () => {
          const uObj = units.find((u) => u.key === unitSel.value) || units[0];
          numInput.min = String(uObj.min);
          numInput.max = String(uObj.max);
          numInput.placeholder = `${uObj.min}~${uObj.max}`;
        };
        syncUnitBounds();

        const syncBarnCountAfterChange = () => {
          if (autoBar.isConnected === false) return;
          const nextModel = store.getModel();
          if (!nextModel) return;
          const nextBarnTopics = Array.isArray(nextModel.barnTopics) ? nextModel.barnTopics : [];
          subEl.textContent = `${sc.barn}历史话题 ${nextBarnTopics.length} 个 · 归档 Agent ${nextModel.counts.barnAgents ?? nextModel.barnAgents.length} 个`;
          tTopics.textContent = `历史话题 (${nextBarnTopics.length})`;
          if (typeof redrawBarnList === "function") redrawBarnList(nextModel);
          lastRenderedViewSig = computeViewSignature(nextModel, currentView);
          requestAnimationFrame(reposition);
        };

        const applyCustom = (source) => {
          const parsed = typeof storeMod.parseCustomAutoPenInput === "function"
            ? storeMod.parseCustomAutoPenInput(numInput.value, unitSel.value)
            : { ok: false, error: "请输入正整数" };
          if (!parsed.ok) {
            customErr.textContent = parsed.error || "请输入正整数";
            customErr.classList.remove("hidden");
            numInput.classList.add("is-invalid");
            return false;
          }
          customErr.textContent = "";
          customErr.classList.add("hidden");
          numInput.classList.remove("is-invalid");
          numInput.value = String(parsed.amount);
          const prevMs = store.getAutoPenIdleMs();
          const prevUnit = typeof store.getAutoPenUnit === "function" ? store.getAutoPenUnit() : "day";
          if (currentView && currentView.opts) {
            if (!currentView.opts.tab) currentView.opts.tab = tab;
            currentView.opts.customAutoPenOpen = true;
          }
          const saved = store.setAutoPenIdleMs(parsed.ms, parsed.unit);
          const lbl = storeMod.formatAutoPenLabel(saved, parsed.unit);
          customOpt.textContent = `自定义（${lbl}）`;
          autoSel.value = customSentinel;
          if (typeof toast === "function" && (saved !== prevMs || parsed.unit !== prevUnit || source === "click" || source === "enter")) {
            toast(`已设为停工 ${lbl} 后自动回${sc.barn}`);
          }
          syncBarnCountAfterChange();
          return true;
        };

        autoSel.addEventListener("change", () => {
          if (autoSel.value === customSentinel) {
            if (currentView && currentView.opts) {
            if (!currentView.opts.tab) currentView.opts.tab = tab;
            currentView.opts.customAutoPenOpen = true;
          }
            customRow.classList.remove("hidden");
            customErr.classList.add("hidden");
            numInput.classList.remove("is-invalid");
            const latestMs = store.getAutoPenIdleMs();
            const latestUnit = typeof store.getAutoPenUnit === "function" ? store.getAutoPenUnit() : "day";
            const latestIsPreset = typeof storeMod.isPresetAutoPenMs === "function"
              ? storeMod.isPresetAutoPenMs(latestMs)
              : false;
            if (latestIsPreset) {
              unitSel.value = "day";
              numInput.value = "2";
            } else if (typeof storeMod.decomposeAutoPenDuration === "function") {
              const dec = storeMod.decomposeAutoPenDuration(latestMs, latestUnit);
              unitSel.value = dec.unit;
              numInput.value = String(dec.amount);
            }
            syncUnitBounds();
            lastRenderedViewSig = computeViewSignature(store.getModel(), currentView);
            reposition();
            if (typeof numInput.focus === "function") numInput.focus();
            if (typeof numInput.select === "function") numInput.select();
            return;
          }
          const nextMs = Number(autoSel.value);
          if (currentView && currentView.opts) {
            if (!currentView.opts.tab) currentView.opts.tab = tab;
            currentView.opts.customAutoPenOpen = false;
          }
          autoSel.blur();
          const saved = store.setAutoPenIdleMs(nextMs);
          customOpt.textContent = "自定义";
          customRow.classList.add("hidden");
          customErr.classList.add("hidden");
          numInput.classList.remove("is-invalid");
          if (typeof toast === "function") {
            toast(saved === 0
              ? `已设为「不自动」，停工${sc.unit}将持续留在${sc.scene}`
              : `已设为停工 ${storeMod.formatAutoPenLabel(saved)} 后自动回${sc.barn}`);
          }
          syncBarnCountAfterChange();
        });

        numInput.addEventListener("input", () => {
          customErr.classList.add("hidden");
          numInput.classList.remove("is-invalid");
        });
        numInput.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter") {
            ev.preventDefault();
            applyCustom("enter");
          }
        });
        numInput.addEventListener("blur", (ev) => {
          if (ev && ev.relatedTarget && customRow.contains(ev.relatedTarget)) return;
          applyCustom("blur");
        });
        unitSel.addEventListener("change", () => {
          syncUnitBounds();
          applyCustom("unit");
        });
        applyBtn.addEventListener("click", () => {
          applyCustom("click");
        });

        autoRow.append(autoLabel, autoSel);
        customRow.append(customPrefix, numInput, unitSel, applyBtn);
        const autoHint = el("div", "barn-autopen-hint", `仅对停工空闲且未打开对话的${sc.unit}生效；手动放回${sc.scene}将重新计时`);
        autoBar.append(autoRow, customRow, customErr, autoHint);
        bodyEl.appendChild(autoBar);
      }

      cleanupBarnSearch();
      const filterInput = markNonCredentialField(el("input", "input barn-filter-input"), "barn_filter");
      filterInput.placeholder = tab === "topics" ? `搜索${sc.barn}及全库历史话题…` : "按标签、话题或引擎筛选历史 Agent…";
      if (opts && typeof opts.filterText === "string" && opts.filterText) {
        filterInput.value = opts.filterText;
      }

      const BARN_PAGE_SIZE = 50;
      let activeTimeRange = (opts && typeof opts.timeRange === "string" && opts.timeRange) ? opts.timeRange : "all";
      let visibleLimit = (opts && Number.isFinite(Number(opts.visibleLimit)) && Number(opts.visibleLimit) >= BARN_PAGE_SIZE)
        ? Number(opts.visibleLimit)
        : BARN_PAGE_SIZE;

      let rangeBar = null;
      let summaryEl = null;
      const rangeButtons = new Map();
      if (tab === "topics") {
        const ranges = (storeMod && Array.isArray(storeMod.BARN_TIME_RANGES))
          ? storeMod.BARN_TIME_RANGES
          : [
              { key: "all", label: "全部" },
              { key: "24h", label: "24小时" },
              { key: "7d", label: "7天" },
              { key: "30d", label: "30天" },
              { key: "older", label: "更早" },
            ];
        rangeBar = el("div", "barn-range-bar");
        rangeBar.setAttribute("role", "group");
        rangeBar.setAttribute("aria-label", `按活跃时间筛选${sc.barn}话题`);
        for (const r of ranges) {
          const btn = el("button", "barn-range-pill" + (activeTimeRange === r.key ? " active" : ""), r.label);
          btn.type = "button";
          btn.dataset.range = r.key;
          btn.setAttribute("aria-pressed", activeTimeRange === r.key ? "true" : "false");
          btn.addEventListener("click", () => {
            if (activeTimeRange === r.key) return;
            activeTimeRange = r.key;
            visibleLimit = BARN_PAGE_SIZE;
            if (currentView && currentView.opts) {
              currentView.opts.timeRange = activeTimeRange;
              currentView.opts.visibleLimit = visibleLimit;
            }
            for (const [k, b] of rangeButtons.entries()) {
              const isAct = k === activeTimeRange;
              b.classList.toggle("active", isAct);
              b.setAttribute("aria-pressed", isAct ? "true" : "false");
            }
            redrawBarnList(store.getModel() || model);
            lastRenderedViewSig = computeViewSignature(store.getModel() || model, currentView);
            requestAnimationFrame(reposition);
          });
          rangeButtons.set(r.key, btn);
          rangeBar.appendChild(btn);
        }
        summaryEl = el("div", "barn-list-summary");
      }

      const listWrap = el("div", "barn-list-wrap");
      if (rangeBar && summaryEl) {
        bodyEl.append(filterInput, rangeBar, summaryEl, listWrap);
      } else {
        bodyEl.append(filterInput, listWrap);
      }

      if (tab === "topics" && storeMod && typeof storeMod.createHistorySearchController === "function" && actions && typeof actions.searchSuperHistory === "function") {
        barnHistorySearch = storeMod.createHistorySearchController({
          searchFn: (q, signal) => actions.searchSuperHistory(q, { signal, limit: 50 }),
          debounceMs: storeMod.HISTORY_SEARCH_DEBOUNCE_MS || 260,
          onUpdate: () => {
            if (!currentView || currentView.type !== "barn" || filterInput.isConnected === false) return;
            redrawBarnList(store.getModel() || model);
            requestAnimationFrame(reposition);
          },
        });
      }

      var redrawBarnList = (nextModel) => {
        const activeModel = nextModel || model;
        const curBarnTopics = Array.isArray(activeModel.barnTopics) ? activeModel.barnTopics : [];
        const rawQ = filterInput.value.trim();
        const q = rawQ.toLowerCase();
        listWrap.replaceChildren();
        if (tab === "topics") {
          const rangeFiltered = (storeMod && typeof storeMod.filterBarnTopicsByRange === "function")
            ? storeMod.filterBarnTopicsByRange(curBarnTopics, activeTimeRange, activeModel.now)
            : curBarnTopics;
          const items = rangeFiltered.filter((p) => {
            if (!q) return true;
            return `${p.title || ""} ${p.preview || ""} ${p.latestSummary || ""}`.toLowerCase().includes(q);
          });

          const hs = (rawQ && barnHistorySearch) ? barnHistorySearch.getState() : null;
          let archiveItems = [];
          if (rawQ && hs && storeMod && typeof storeMod.aggregateSearchHistoryTopics === "function") {
            const matchedKeys = new Set(items.map((p) => p.key));
            if (hs.query === rawQ && hs.status === "done") {
              archiveItems = storeMod.aggregateSearchHistoryTopics(hs.rawData, activeModel, rawQ, { maxItems: 20, excludeKeys: matchedKeys });
              if (archiveItems.length > 0 && activeTimeRange !== "all" && typeof storeMod.filterBarnTopicsByRange === "function") {
                archiveItems = storeMod.filterBarnTopicsByRange(archiveItems, activeTimeRange, activeModel.now);
              }
            }
          }

          if (summaryEl) {
            const recentCnt = activeModel.counts?.barnRecentTopics ?? curBarnTopics.filter((p) => !p.isArchive).length;
            const archiveCnt = activeModel.counts?.barnArchiveTopics ?? curBarnTopics.filter((p) => p.isArchive).length;
            if (rawQ && archiveItems.length > 0) {
              summaryEl.textContent = `当前筛选命中 ${items.length + archiveItems.length} 个话题（已加载 ${items.length} / ${curBarnTopics.length} · 全库正文 ${archiveItems.length}）`;
            } else if (rawQ || activeTimeRange !== "all") {
              summaryEl.textContent = `当前筛选命中 ${items.length} / ${curBarnTopics.length} 个话题`;
            } else if (archiveCnt > 0) {
              summaryEl.textContent = `共 ${curBarnTopics.length} 个历史话题（近期 ${recentCnt} · 历史归档 ${archiveCnt}）`;
            } else {
              summaryEl.textContent = `共 ${curBarnTopics.length} 个历史话题`;
            }
          }

          const pageItems = items.slice(0, visibleLimit);
          for (const p of pageItems) {
            if (p.isArchive) {
              const itemWrap = el("div", "barn-topic-item");
              const row = el("button", "btn barn-archive-row");
              row.type = "button";
              const top = el("div", "barn-archive-row-top");
              const titleSpan = el("span", "barn-topic-title", p.title);
              titleSpan.title = p.title;
              top.appendChild(titleSpan);
              if (p.pinned) {
                top.appendChild(el("span", "badge barn-topic-pin", "置顶"));
              }
              top.appendChild(el("span", "badge barn-topic-time archive", "历史归档"));

              const ago = p.latestAt && storeMod ? storeMod.formatDuration(p.latestAt, activeModel.now) : "";
              const metaParts = [];
              if (p.entryCount > 0) metaParts.push(`${p.entryCount} 条对话`);
              if (ago) metaParts.push(`${ago}前`);
              if (p.workerCount > 0) metaParts.push(`${p.workerCount} 个 Agent`);
              if (p.latestSummary) metaParts.push(p.latestSummary);
              const metaText = metaParts.length ? metaParts.join(" · ") : "点击加载完整历史对话";
              const metaSpan = el("div", "barn-archive-row-meta", metaText);
              metaSpan.title = p.latestSummary || p.title;

              row.append(top, metaSpan);
              row.addEventListener("click", () => open("topic", p.key, { archiveTopic: p }));

              const releaseBtn = el("button", "btn sm barn-release-btn", `放回${sc.scene}`);
              releaseBtn.type = "button";
              releaseBtn.title = sc.releaseTooltip(p.title);
              releaseBtn.addEventListener("click", (ev) => {
                ev.stopPropagation();
                close();
                if (typeof onReleaseToMeadow === "function") {
                  onReleaseToMeadow(p.key, p.title, p);
                } else if (store && typeof store.releaseTopicToMeadow === "function") {
                  store.releaseTopicToMeadow(p.key, undefined, p);
                  if (typeof onFlyToTopic === "function") onFlyToTopic(p.key);
                }
              });

              itemWrap.append(row, releaseBtn);
              listWrap.appendChild(itemWrap);
              continue;
            }

            const itemWrap = el("div", "barn-topic-item");
            const row = el("button", "btn barn-topic-row");
            row.type = "button";
            const titleSpan = el("span", "barn-topic-title", `• ${p.title}`);
            titleSpan.title = p.title;
            row.appendChild(titleSpan);
            if (p.hasUnread) {
              const dot = el("span", "barn-topic-unread-dot", "");
              dot.title = `有 ${p.unreadCount || 1} 条未读`;
              row.appendChild(dot);
            }
            if (p.pinned) {
              row.appendChild(el("span", "badge barn-topic-pin", "置顶"));
            }
            const timeLabel = p.latestAt && storeMod ? storeMod.formatDuration(p.latestAt, activeModel.now) + "前" : "近期";
            const timeSpan = el("span", "badge barn-topic-time", timeLabel);
            row.appendChild(timeSpan);
            row.addEventListener("click", () => open("topic", p.key));

            const releaseBtn = el("button", "btn sm barn-release-btn", `放回${sc.scene}`);
            releaseBtn.type = "button";
            releaseBtn.title = sc.releaseTooltip(p.title);
            releaseBtn.addEventListener("click", (ev) => {
              ev.stopPropagation();
              close();
              if (typeof onReleaseToMeadow === "function") {
                onReleaseToMeadow(p.key, p.title);
              } else if (store && typeof store.releaseTopicToMeadow === "function") {
                store.releaseTopicToMeadow(p.key);
                if (typeof onFlyToTopic === "function") onFlyToTopic(p.key);
              }
            });

            itemWrap.append(row, releaseBtn);
            listWrap.appendChild(itemWrap);
          }

          if (items.length > visibleLimit) {
            const remaining = items.length - visibleLimit;
            const moreBar = el("div", "barn-more-bar");
            const moreBtn = el("button", "btn sm barn-more-btn", `显示更多（还有 ${remaining} 个）`);
            moreBtn.type = "button";
            moreBtn.addEventListener("click", () => {
              visibleLimit += BARN_PAGE_SIZE;
              if (currentView && currentView.opts) currentView.opts.visibleLimit = visibleLimit;
              redrawBarnList(store.getModel() || activeModel);
              requestAnimationFrame(reposition);
            });
            moreBar.appendChild(moreBtn);
            if (remaining > BARN_PAGE_SIZE && items.length <= 500) {
              const allBtn = el("button", "btn sm", `全部展开 (${items.length})`);
              allBtn.type = "button";
              allBtn.addEventListener("click", () => {
                visibleLimit = items.length;
                if (currentView && currentView.opts) currentView.opts.visibleLimit = visibleLimit;
                redrawBarnList(store.getModel() || activeModel);
                requestAnimationFrame(reposition);
              });
              moreBar.appendChild(allBtn);
            }
            listWrap.appendChild(moreBar);
          }

          if (rawQ && barnHistorySearch && storeMod && typeof storeMod.aggregateSearchHistoryTopics === "function") {
            if (archiveItems.length > 0) {
              listWrap.appendChild(el("div", "barn-archive-section-head", `全库正文历史归档 (${archiveItems.length})`));
              for (const tp of archiveItems) {
                const itemWrap = el("div", "barn-topic-item");
                const row = el("button", "btn barn-archive-row");
                row.type = "button";
                const top = el("div", "barn-archive-row-top");
                const titleSpan = el("span", "barn-topic-title", tp.title);
                titleSpan.title = tp.title;
                const badgeSpan = el("span", "badge barn-topic-time archive", "历史归档");
                top.append(titleSpan, badgeSpan);

                const ago = tp.latestAt ? storeMod.formatDuration(tp.latestAt, activeModel.now) : "";
                const metaParts = [`命中 ${tp.hitCount} 条`];
                if (ago) metaParts.push(`${ago}前`);
                if (tp.latestSummary) metaParts.push(tp.latestSummary);
                const metaSpan = el("div", "barn-archive-row-meta", metaParts.join(" · "));
                metaSpan.title = tp.latestSummary || tp.title;

                row.append(top, metaSpan);
                row.addEventListener("click", () => open("topic", tp.key, { archiveTopic: tp }));

                const releaseBtn = el("button", "btn sm barn-release-btn", `放回${sc.scene}`);
                releaseBtn.type = "button";
                releaseBtn.title = sc.releaseTooltip(tp.title);
                releaseBtn.addEventListener("click", (ev) => {
                  ev.stopPropagation();
                  close();
                  if (typeof onReleaseToMeadow === "function") {
                    onReleaseToMeadow(tp.key, tp.title, tp);
                  } else if (store && typeof store.releaseTopicToMeadow === "function") {
                    store.releaseTopicToMeadow(tp.key, undefined, tp);
                    if (typeof onFlyToTopic === "function") onFlyToTopic(tp.key);
                  }
                });

                itemWrap.append(row, releaseBtn);
                listWrap.appendChild(itemWrap);
              }
            }

            if (hs.query === rawQ && hs.status === "loading") {
              listWrap.appendChild(el("div", "search-drop-status", "正在检索全库历史正文…"));
              return;
            }
            if (hs.query === rawQ && hs.status === "error") {
              if (!items.length) {
                listWrap.appendChild(el("div", "card-meta", `本地${sc.barn}未找到「${rawQ}」，全库检索暂不可用。`));
              } else {
                listWrap.appendChild(el("div", "search-drop-status", `全库历史检索暂不可用，当前仅显示已加载的${sc.barn}话题`));
              }
              return;
            }
            if (!items.length && !archiveItems.length) {
              listWrap.appendChild(el("div", "card-meta", `未找到包含「${rawQ}」的历史话题。`));
            }
            return;
          }

          if (!items.length) {
            listWrap.appendChild(el("div", "card-meta", rawQ
              ? `未找到包含「${rawQ}」的历史话题。`
              : (activeTimeRange !== "all"
                ? "当前时间范围内暂无历史话题，可切换「全部」浏览。"
                : `当前所有活跃话题都在${sc.scene}，${sc.barn}里暂无更多历史话题。`)));
          }
          return;
        }
        const items = activeModel.barnAgents.filter(a => !q || `${a.name} ${a.label} ${a.topic} ${a.kind}`.toLowerCase().includes(q));
        if (!items.length) {
          listWrap.appendChild(el("div", "card-meta", "暂无匹配的历史 Agent。"));
          return;
        }
        for (const ag of items.slice(0, 50)) {
          const card = el("div", "card");
          const h = el("div", "card-head");
          h.append(
            el("span", "", `⚙ ${ag.label}`),
            el("span", "badge", `${ag.engine.label} · ${ag.hibernating ? "已休眠" : ag.status}`)
          );
          const meta = el("div", "card-meta", `所属话题：${ag.topic || "未归类"}`);
          const btns = el("div", "row-wrap");

          const resumeBtn = el("button", "btn sm primary");
          resumeBtn.append(labelWithIcon("play", "唤回执行 (--resume)", 12));
          resumeBtn.type = "button";
          resumeBtn.addEventListener("click", async (ev) => {
            if (!ev.isTrusted) return;
            resumeBtn.disabled = true;
            try {
              await actions.directSpawn(ev, { resume: ag.name, topic: ag.topic });
              if (ag.topic && store && typeof store.recordTopicInteraction === "function") {
                store.recordTopicInteraction(ag.topic, Date.now());
              }
              toast(`已将 ${ag.label} 唤回执行`);
              // Silent submit: do not trigger whistleRally / disturb other resting sheep
              close();
            } catch (err) {
              toast(err.message || "唤回失败", true);
              resumeBtn.disabled = false;
            }
          });

          const viewBtn = el("button", "btn sm", "查看完整汇报");
          viewBtn.type = "button";
          const reportBox = el("div", "card-text");
          reportBox.style.display = "none";
          viewBtn.addEventListener("click", async () => {
            if (reportBox.style.display !== "none") { reportBox.style.display = "none"; return; }
            reportBox.style.display = "block";
            reportBox.textContent = "加载中…";
            try {
              const d = await actions.fetchWorkerDetail(ag.name);
              const w = d?.worker || d || {};
              reportBox.textContent = w.last_report || w.task || "(无汇报记录)";
            } catch (_) {
              reportBox.textContent = ag.lastReport || "(未能加载完整汇报)";
            }
            requestAnimationFrame(reposition);
          });

          btns.append(resumeBtn, viewBtn);
          card.append(h, meta, btns, reportBox);
          listWrap.appendChild(card);
        }
      };
      filterInput.addEventListener("input", () => {
        visibleLimit = BARN_PAGE_SIZE;
        if (currentView && currentView.opts) {
          currentView.opts.filterText = filterInput.value;
          currentView.opts.visibleLimit = visibleLimit;
        }
        if (barnHistorySearch) barnHistorySearch.schedule(filterInput.value);
        redrawBarnList(store.getModel() || model);
      });
      if (filterInput.value.trim() && barnHistorySearch) {
        barnHistorySearch.schedule(filterInput.value);
      }
      redrawBarnList(model);
    }

    /* ---------------- 6. Windmill Timers Drawer ---------------- */
    function renderWindmill(model) {
      const s = global.ColliePastureStore;
      setHeader("主风车塔 · 定时与例行", `启用中定时 ${model.counts.timers} 个 · 不唤醒 Router`, null, "wind");
      bodyEl.replaceChildren();

      const content = el("div", "");
      content.style.display = "flex";
      content.style.flexDirection = "column";
      content.style.gap = "10px";
      content.append(el("div", "card-meta", "正在读取定时列表…"));
      bodyEl.appendChild(content);

      // Add custom timer composer (JS-only; no <form> to avoid credential heuristics)
      const group = markComposerGroup(el("div", "card"), "新建自定义定时");
      const formHead = el("div", "card-head");
      formHead.append(labelWithIcon("plus", "新建自定义定时", 13));
      group.append(formHead);
      const specIn = markNonCredentialField(el("input", "input"), "timer_spec");
      specIn.placeholder = "触发规则，如 in 30m / 09:00 / every 2h";
      const topicIn = markNonCredentialField(el("input", "input"), "timer_topic");
      topicIn.placeholder = "关联话题（可选）";
      const textIn = markNonCredentialField(el("input", "input"), "timer_text");
      textIn.placeholder = "到点执行的提醒或自检说明";
      const addBtn = el("button", "btn sm primary", "添加定时风车");
      addBtn.type = "button";
      const r1 = el("div", "row");
      r1.append(specIn, topicIn);
      group.append(r1, textIn, addBtn);
      let timerSubmitting = false;
      const submitTimer = async (ev) => {
        ev.preventDefault();
        if (!ev.isTrusted) return;
        if (timerSubmitting) return;
        timerSubmitting = true;
        addBtn.disabled = true;
        try {
          await actions.addTimer(ev, { spec: specIn.value, topic: topicIn.value, text: textIn.value });
          specIn.value = ""; textIn.value = "";
          toast("已新增定时任务");
          store.loadTimers();
          render();
        } catch (err) {
          toast(err.message || "添加定时失败", true);
        } finally {
          addBtn.disabled = false;
          timerSubmitting = false;
        }
      };
      addBtn.addEventListener("click", submitTimer);
      group.addEventListener("keydown", (ev) => {
        if (ev.repeat) return;
        const tag = ev.target && ev.target.tagName;
        if ((tag === "INPUT" || tag === "TEXTAREA") && shouldSubmitComposerKey(ev)) {
          ev.preventDefault();
          submitTimer(ev);
        }
      });
      bodyEl.appendChild(group);

      actions.fetchTimers().then((data) => {
        if (!currentView || currentView.type !== "windmill") return;
        content.replaceChildren();
        if (model.follow && model.follow.next) {
          const fc = el("div", "card");
          const fHead = el("div", "card-head");
          fHead.append(labelWithIcon("spark", `${getPetName(model)} 下次自检 · ${s.formatCountdown(model.follow.next)}`, 13));
          fc.append(
            fHead,
            el("div", "card-meta", model.follow.next_text || "")
          );
          content.appendChild(fc);
        }
        const timers = (data?.timers || []).filter(t => t.enabled);
        const tc = el("div", "card");
        tc.append(el("div", "card-head", `自定义启用中定时 (${timers.length})`));
        if (!timers.length) tc.append(el("div", "card-meta", "当前暂无自定义启用中定时。"));
        for (const t of timers) {
          const row = el("div", "row");
          row.style.alignItems = "flex-start";
          const info = el("div", "");
          info.append(
            el("div", "card-text", `${t.topic ? "[" + t.topic + "] " : ""}${t.text || t.spec}`),
            el("div", "card-meta", `规则: ${t.spec} · 下次: ${s.formatCountdown(t.next_run)} · 目标: ${t.target || "Collie"}`)
          );
          const del = el("button", "btn sm danger", "删除");
          del.type = "button";
          del.style.flex = "0 0 auto";
          del.addEventListener("click", async (ev) => {
            if (!ev.isTrusted) return;
            del.disabled = true;
            try {
              await actions.deleteTimer(ev, t.id);
              toast("已删除定时任务");
              store.loadTimers();
              render();
            } catch (err) {
              toast(err.message || "删除失败", true);
              del.disabled = false;
            }
          });
          row.append(info, del);
          tc.append(row);
        }
        content.appendChild(tc);

        const builtins = Object.values(data?.builtin_timers || {}).filter(Boolean);
        if (builtins.length) {
          const bc = el("div", "card");
          bc.append(el("div", "card-head", `内置例行任务 (${builtins.length})`));
          for (const bt of builtins) {
            bc.append(el("div", "card-meta", `${bt.id || bt.text || "例行"} · ${bt.enabled ? "已开启" : "已关闭"} · 下次 ${s.formatCountdown(bt.next_run) || "--"}`));
          }
          content.appendChild(bc);
        }
      }).catch(() => {
        content.replaceChildren(el("div", "card-meta", "未能拉取定时列表。"));
      });
    }

    /* ---------------- 7. Stone Water Trough (5h / 7d Dual Water-Level Quota + Provider Pref + Cost Summary) ---------------- */
    function formatQuotaPct(val) {
      const n = Math.max(0, Math.min(100, Number(val ?? 0)));
      const r = Math.round(n * 10) / 10;
      return Number.isInteger(r) ? `${r}%` : `${r.toFixed(1)}%`;
    }

    function formatShortLocalTime(isoStr) {
      if (!isoStr) return "";
      const ms = Date.parse(isoStr);
      if (!Number.isFinite(ms)) return "";
      const d = new Date(ms);
      const pad2 = (n) => String(n).padStart(2, "0");
      return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    }

    function renderTrough(model) {
      const s = global.ColliePastureStore;
      const q = model.quota || {};
      const prefs = q.prefs || (s && typeof s.normalizeQuotaPrefs === "function"
        ? s.normalizeQuotaPrefs(null)
        : { primaryProvider: "auto", showCost24h: true, showCost7d: true, hideCost: false });
      const providers = Array.isArray(q.providers) ? q.providers : [];
      const costSummary = q.costSummary || { available: false };
      const maskText = (s && s.COST_MASK_TEXT) || "¥••••";

      const updatePrefs = (patch, toastMsg) => {
        if (store && typeof store.setQuotaPrefs === "function") {
          store.setQuotaPrefs(patch);
        }
        if (toastMsg) toast(toastMsg);
        if (currentView && currentView.type === "trough") {
          const nextModel = store && typeof store.getModel === "function" ? store.getModel() : model;
          if (nextModel) {
            lastRenderedViewSig = computeViewSignature(nextModel, currentView);
            renderTrough(nextModel);
          }
        }
      };

      const refreshBtn = el("button", "btn sm");
      refreshBtn.append(labelWithIcon("refresh", "刷新", 12));
      refreshBtn.type = "button";
      refreshBtn.addEventListener("click", async (ev) => {
        if (!ev.isTrusted) return;
        refreshBtn.disabled = true;
        try {
          await actions.refreshQuota(ev);
          toast("已触发额度刷新");
        } catch (err) {
          toast(err.message || "刷新冷却中或失败", true);
        } finally {
          refreshBtn.disabled = false;
        }
      });

      const scTrough = getSkinCopy();
      const subTitle = q.available
        ? `主显示：${q.primaryName} · ${scTrough.troughDesc}`
        : costSummary.available
          ? "仅检测到费用摘要 · 滚动额度未接入"
          : "未接入滚动额度监控";
      setHeader(scTrough.troughTooltip, subTitle, refreshBtn, "silo");
      bodyEl.replaceChildren();

      const hasAnyQuotaOrCost = Boolean(q.available || (q.agents && q.agents.length) || costSummary.available);
      if (!hasAnyQuotaOrCost) {
        const emptyCard = el("div", "card");
        emptyCard.append(
          el("div", "card-head", "暂未接入滚动额度监控"),
          el("div", "card-meta", `配置 Collie 原生额度监控插件或各 Provider 额度后，${scTrough.troughDesc} 及可选的 24H/7d 费用摘要将自动展示。`)
        );
        bodyEl.appendChild(emptyCard);
        return;
      }

      // 1. Display Settings Card (Primary Provider selector + optional 24H / 7d / Privacy Mask toggles)
      const settingsCard = el("div", "card quota-settings-card");
      settingsCard.append(el("div", "card-head", "显示设置"));

      const provRow = el("div", "quota-pref-row");
      const provLabel = el("label", "quota-pref-label", "主要显示 Provider");
      provLabel.htmlFor = "quota-primary-provider";
      const provSelect = document.createElement("select");
      provSelect.id = "quota-primary-provider";
      provSelect.className = "quota-pref-select";
      provSelect.setAttribute("aria-label", "主要显示的 Provider");

      const autoOpt = document.createElement("option");
      autoOpt.value = "auto";
      autoOpt.textContent = "自动选择（默认）";
      provSelect.appendChild(autoOpt);

      const seenKinds = new Set(["auto"]);
      for (const p of providers) {
        const val = String(p.normKind || p.kind || "").toLowerCase();
        if (!val || seenKinds.has(val)) continue;
        seenKinds.add(val);
        const opt = document.createElement("option");
        opt.value = val;
        opt.textContent = p.hasWindows ? `${p.name}` : `${p.name}（暂无窗口）`;
        provSelect.appendChild(opt);
      }
      if (prefs.primaryProvider !== "auto" && !seenKinds.has(prefs.primaryProvider)) {
        const missingOpt = document.createElement("option");
        missingOpt.value = prefs.primaryProvider;
        missingOpt.textContent = `${prefs.primaryProvider}（当前未检测到）`;
        provSelect.appendChild(missingOpt);
      }
      provSelect.value = prefs.primaryProvider;
      provSelect.addEventListener("change", () => {
        const nextVal = String(provSelect.value || "auto");
        const matched = providers.find((p) => p.normKind === nextVal);
        const label = nextVal === "auto" ? "自动选择" : (matched ? matched.name : nextVal);
        updatePrefs({ primaryProvider: nextVal }, `主显示 Provider 已切换为：${label}`);
      });
      provRow.append(provLabel, provSelect);
      settingsCard.append(provRow);

      if (q.fallbackActive && q.missingPreferredProvider) {
        settingsCard.append(
          el("div", "card-meta quota-fallback-note", `已选「${q.missingPreferredProvider}」当前暂不可用，已自动回退显示 ${q.primaryName}。`)
        );
      }

      if (costSummary.available) {
        const feeRow = el("div", "quota-pref-row quota-pref-row-wrap");
        feeRow.append(el("span", "quota-pref-label", "费用摘要"));
        const toggleGroup = el("div", "quota-toggle-row");

        const makeToggleChip = (id, text, checked, onToggle, isPrivacy) => {
          const btn = el("button", "quota-toggle-chip" + (checked ? " active" : "") + (isPrivacy ? " is-privacy" : ""));
          btn.type = "button";
          btn.id = id;
          btn.setAttribute("aria-pressed", String(Boolean(checked)));
          if (isPrivacy) {
            btn.append(labelWithIcon(checked ? "eyeOff" : "eye", text, 12));
          } else {
            btn.textContent = text;
          }
          btn.addEventListener("click", () => onToggle(!checked));
          return btn;
        };

        toggleGroup.append(
          makeToggleChip("quota-toggle-cost-24h", "24H 费用", prefs.showCost24h, (next) => {
            updatePrefs({ showCost24h: next }, next ? "已开启 24H 费用显示" : "已关闭 24H 费用显示");
          }, false),
          makeToggleChip("quota-toggle-cost-7d", "7d 费用", prefs.showCost7d, (next) => {
            updatePrefs({ showCost7d: next }, next ? "已开启 7d 费用显示" : "已关闭 7d 费用显示");
          }, false),
          makeToggleChip("quota-toggle-hide-cost", prefs.hideCost ? "金额已隐藏" : "隐藏金额", prefs.hideCost, (next) => {
            updatePrefs({ hideCost: next }, next ? "已开启费用金额隐私隐藏" : "已恢复显示费用金额");
          }, true)
        );
        feeRow.append(toggleGroup);
        settingsCard.append(feeRow);
      }
      bodyEl.appendChild(settingsCard);

      // 2. Prominent Primary Dual Water-Level Gauges (5h & 7d)
      const primaryWins = [q.w5h, q.w7d].filter(Boolean);
      if (primaryWins.length) {
        const dualCard = el("div", "card");
        const dualHead = el("div", "card-head");
        dualHead.append(el("span", "", `主水位总览 · ${q.primaryName || "默认池"}`));
        if (q.primaryPlan) {
          dualHead.append(el("span", "badge quota-primary-badge", q.primaryPlan));
        }
        dualCard.append(dualHead);
        for (const w of primaryWins) {
          const pct = Math.max(0, Math.min(100, Number(w.remaining_pct ?? 0)));
          const lvl = (w.over || pct < 15) ? "danger" : pct <= 30 ? "warn" : "ok";
          const gauge = el("div", "water-gauge");
          const gHead = el("div", "water-gauge-head");
          gHead.append(
            el("span", "", `${w.label || w.id} 剩余水位`),
            el("span", `water-pct ${lvl}`, `${formatQuotaPct(pct)}${w.over ? " (超限)" : w.enforcing ? " (限流)" : ""}`)
          );
          const bar = el("div", "meter-bar");
          const fill = el("div", "meter-fill " + (lvl === "ok" ? "" : lvl));
          fill.style.width = `${pct}%`;
          bar.append(fill);
          const resetIso = w.resets_at || w.reset_at || "";
          const resetText = resetIso
            ? `重置倒计时：${s.formatCountdown(resetIso, model.now)}`
            : "实时滚动窗口";
          gauge.append(gHead, bar, el("div", "card-meta", resetText));
          dualCard.append(gauge);
        }
        bodyEl.appendChild(dualCard);
      }

      // 3. Optional 24H / 7d Fee Card (gracefully shown when Hub quota provider reports cost notes & respects privacy mask)
      if (costSummary.available) {
        const costCard = el("div", "card quota-cost-card");
        const cHead = el("div", "card-head");
        cHead.append(el("span", "", `费用摘要（${costSummary.currency || "CNY"}）`));
        costCard.append(cHead);

        const tiles = [];
        if (prefs.showCost24h && costSummary.entry24h) {
          tiles.push({ key: "24h", label: "近 24H 费用", entry: costSummary.entry24h });
        }
        if (prefs.showCost7d && costSummary.entry7d) {
          tiles.push({ key: "7d", label: "近 7d 费用", entry: costSummary.entry7d });
        }

        if (!tiles.length) {
          costCard.append(el("div", "card-meta", "24H 与 7d 费用均已关闭，可在上方显示设置中重新开启。"));
        } else {
          const grid = el("div", tiles.length === 1 ? "kv-grid quota-cost-grid-single" : "kv-grid");
          for (const t of tiles) {
            const box = el("div", "kv quota-cost-kv");
            const valEl = el("div", "kv-val quota-cost-val" + (prefs.hideCost ? " is-masked" : ""), prefs.hideCost ? maskText : t.entry.formatted);
            let metaLine = "";
            if (prefs.hideCost) {
              metaLine = "金额已隐私隐藏";
              box.title = `${t.label}：已隐藏`;
            } else {
              const parts = [];
              if (t.entry.requests > 0) parts.push(`${t.entry.requests.toLocaleString("en-US")} 请求`);
              if (t.entry.totalTokens > 0 && s && typeof s.formatTokenShort === "function") {
                parts.push(`${s.formatTokenShort(t.entry.totalTokens)} tok`);
              }
              if (t.entry.costStatus === "partial") parts.push("部分计价");
              metaLine = parts.join(" · ") || "已计价";
              box.title = `${t.label}：${t.entry.formatted}${t.entry.costStatus === "partial" ? "（含未计价请求）" : ""}`;
            }
            box.append(el("div", "kv-label", t.label), valEl, el("div", "quota-cost-sub", metaLine));
            grid.append(box);
          }
          costCard.append(grid);
          const updatedLabel = formatShortLocalTime(costSummary.updatedAt);
          const footParts = [];
          if (updatedLabel) footParts.push(`更新 ${updatedLabel}`);
          footParts.push("来源：额度卡摘要");
          if (prefs.hideCost) footParts.push("隐私掩码开启中");
          costCard.append(el("div", "card-meta", footParts.join(" · ")));
        }
        bodyEl.appendChild(costCard);
      }

      // 4. Full per-provider / per-pool details when >=2 pools or >=2 providers exist (or primary gauges absent)
      const showAllProviders = !primaryWins.length || shouldShowQuotaPoolDetails(q) || (q.agents || []).length >= 2;
      if (showAllProviders) {
        for (const ag of (q.agents || [])) {
          const pools = ag.pools || [];
          const agNormKind = String(ag.kind || ag.name || "").trim().toLowerCase();
          const isPrimary = Boolean(q.available && agNormKind && agNormKind === q.primaryNormKind);
          const hasWins = pools.some((p) => Array.isArray(p?.windows) && p.windows.length > 0);
          const card = el("div", "card" + (isPrimary ? " quota-card-primary" : ""));
          const head = el("div", "card-head");
          head.append(el("span", "", `${ag.name || ag.kind}${ag.plan ? " · " + ag.plan : ""}`));
          if (isPrimary) {
            head.append(el("span", "badge working quota-primary-badge", "主显示"));
          } else if (hasWins && agNormKind) {
            const pickBtn = el("button", "btn sm quota-set-primary-btn", "设为主显示");
            pickBtn.type = "button";
            pickBtn.addEventListener("click", () => {
              updatePrefs({ primaryProvider: agNormKind }, `已将「${ag.name || ag.kind}」设为主要显示 Provider`);
            });
            head.append(pickBtn);
          }
          card.append(head);

          const safeNote = ag.note
            ? (s && typeof s.redactCostNote === "function" ? s.redactCostNote(ag.note, prefs.hideCost) : ag.note)
            : "";
          if (!pools.length) {
            card.append(el("div", "card-meta", safeNote || `状态：${ag.status}`));
          }
          for (const pool of pools) {
            for (const w of (pool.windows || [])) {
              const pct = Math.max(0, Math.min(100, Number(w.remaining_pct || 0)));
              const lvl = (w.over || pct < 15) ? "danger" : pct <= 30 ? "warn" : "";
              const row = el("div", "");
              const top = el("div", "card-head");
              top.append(
                el("span", "", `${pool.group ? pool.group + " · " : ""}${w.label || w.id}`),
                el("span", "", `${formatQuotaPct(pct)}${w.over ? " (超限)" : w.enforcing ? " (限流中)" : ""}`)
              );
              const bar = el("div", "meter-bar");
              const fill = el("div", "meter-fill " + lvl);
              fill.style.width = `${pct}%`;
              bar.append(fill);
              const resetIso = w.resets_at || w.reset_at || "";
              const sub = el("div", "card-meta", resetIso ? `重置倒计时：${s.formatCountdown(resetIso, model.now)}` : "");
              row.append(top, bar, sub);
              card.append(row);
            }
          }
          if (pools.length && safeNote) {
            card.append(el("div", "card-meta", safeNote));
          }
          bodyEl.appendChild(card);
        }
      }
    }

    /* ---------------- 8. Silo "Today's Pasture Harvest Ledger" (M/B Tokens + Pure SVG 24h + Top 3 Fly-To) ---------------- */
    function renderSilo(model) {
      const s = global.ColliePastureStore;
      const t = model.tokens;
      const scSilo = getSkinCopy();
      setHeader(
        scSilo.isDefaultPasture ? "谷仓 · 今日牧场收成账本" : scSilo.siloTooltip,
        "数据源：Collie Hub 原生统计",
        null,
        "silo"
      );
      bodyEl.replaceChildren();

      // 1. Token Yield KPI grid (strict M/B display + exact comma-formatted integer on hover title!)
      const grid = el("div", "kv-grid");
      const addKv = (label, val, title) => {
        const box = el("div", "kv");
        box.title = title;
        box.append(el("div", "kv-label", label), el("div", "kv-val", val));
        grid.append(box);
      };
      addKv(
        "今日 Token 产量",
        s.formatTokenShort(t.todayTokens),
        t.todayTokens
          ? `精确值：${s.formatTokenExact(t.todayTokens)} tokens` +
            (t.todayInput ? `\n输入 ${s.formatTokenExact(t.todayInput)} / 缓存读 ${s.formatTokenExact(t.todayCache)} / 输出 ${s.formatTokenExact(t.todayOutput)}` : "")
          : "暂无今日记录"
      );
      addKv(
        "近 7 日 Token 产量",
        s.formatTokenShort(t.weekTokens),
        t.weekTokens
          ? `精确值：${s.formatTokenExact(t.weekTokens)} tokens` +
            (t.weekInput ? `\n输入 ${s.formatTokenExact(t.weekInput)} / 缓存读 ${s.formatTokenExact(t.weekCache)} / 输出 ${s.formatTokenExact(t.weekOutput)}` : "")
          : "暂无近 7 日记录"
      );
      if (t.workerOkPct !== null && t.workerOkPct !== undefined) {
        addKv("Agent 完工率", `${t.workerOkPct}%`, "近 7 日 Agent 任务完成率");
      }
      if (t.workerP50Sec !== null && t.workerP50Sec !== undefined) {
        addKv("任务中位耗时", `${Math.round(t.workerP50Sec)}s`, `近 7 日中位耗时 ${t.workerP50Sec} 秒`);
      }
      bodyEl.appendChild(grid);

      // 2. Today's Harvest Summary (Active Topics / Archived Topics / Working Agents)
      const harvestCard = el("div", "card");
      harvestCard.append(el("div", "card-head", `今日${scSilo.silo}收成`));
      const hStats = el("div", "kv-grid-3");
      const addMiniStat = (label, val) => {
        const b = el("div", "kv");
        b.append(el("div", "kv-label", label), el("div", "kv-val", String(val)));
        hStats.append(b);
      };
      addMiniStat(`${scSilo.scene}活跃话题`, model.counts.meadowTopics ?? (model.meadowTopics || []).length);
      addMiniStat(`${scSilo.barn}历史话题`, model.counts.barn ?? (model.barnTopics || []).length);
      addMiniStat("正在执行 Agent", model.counts.working ?? 0);
      harvestCard.append(hStats);

      // Top 3 most active topics (clickable -> fly camera straight to that Topic Sheep!)
      const topTopics = [...(model.meadowTopics || [])]
        .sort((a, b) => {
          const score = (p) => (p.workingCount || 0) * 20 + (p.attentionTotal || 0) * 15 + (p.entries?.length || 0) * 3 + (p.usage?.total_tokens ? 5 : 0);
          return score(b) - score(a);
        })
        .slice(0, 3);
      if (topTopics.length) {
        harvestCard.append(el("div", "card-meta", "最活跃话题 Top 3（点击飞镜跳至草地对应羊）"));
        for (let idx = 0; idx < topTopics.length; idx++) {
          const tp = topTopics[idx];
          const row = el("button", "btn sm barn-topic-row");
          row.type = "button";
          const titleSp = el("span", "barn-topic-title", `${idx + 1}. ${tp.title}`);
          titleSp.title = tp.title;
          const tagTxt = tp.workingCount > 0
            ? `执行×${tp.workingCount}`
            : tp.attentionTotal > 0
              ? `待拍 ${tp.attentionTotal}`
              : tp.usage?.total_tokens
                ? s.formatTokenShort(tp.usage.total_tokens)
                : `${tp.entries?.length || 0} 条`;
          row.append(titleSp, el("span", "badge barn-topic-time " + (tp.state || ""), tagTxt));
          row.addEventListener("click", () => {
            if (typeof onFlyToTopic === "function") onFlyToTopic(tp.key);
            else open("topic", tp.key);
          });
          harvestCard.append(row);
        }
      }
      bodyEl.appendChild(harvestCard);

      // 3. Script-free Inline SVG 24h Activity Bar Sparkline (with hover hour detail)
      const hCard = el("div", "card");
      const hHead = el("div", "card-head");
      const hoverDetail = el("span", "card-meta", t.peakWindow ? `峰值 ${t.peakWindow}` : "悬停柱子看时段");
      hHead.append(el("span", "", "24h 活跃柱状图"), hoverDetail);
      hCard.append(hHead);

      const hours = Array.isArray(t.hourlyTurns) && t.hourlyTurns.length === 24
        ? t.hourlyTurns
        : new Array(24).fill(0);
      const maxH = Math.max(1, ...hours);
      const svg = document.createElementNS(SVG_NS, "svg");
      svg.setAttribute("class", "spark-svg");
      svg.setAttribute("viewBox", "0 0 360 94");
      svg.setAttribute("role", "img");
      svg.setAttribute("aria-label", "24小时牧场活跃度柱状图");

      // Subtle reference horizontal lines
      for (const gy of [16, 44, 72]) {
        const ln = document.createElementNS(SVG_NS, "line");
        ln.setAttribute("x1", "6"); ln.setAttribute("x2", "354");
        ln.setAttribute("y1", String(gy)); ln.setAttribute("y2", String(gy));
        ln.setAttribute("class", "spark-grid");
        svg.appendChild(ln);
      }

      const barSpan = 348 / 24;
      const barW = Math.max(6, barSpan - 4);
      hours.forEach((cnt, hr) => {
        const val = Number(cnt || 0);
        const hPx = val > 0 ? Math.max(6, Math.round((val / maxH) * 58)) : 3;
        const x = 6 + hr * barSpan + 2;
        const y = 72 - hPx;
        const rect = document.createElementNS(SVG_NS, "rect");
        rect.setAttribute("x", x.toFixed(1));
        rect.setAttribute("y", String(y));
        rect.setAttribute("width", barW.toFixed(1));
        rect.setAttribute("height", String(hPx));
        rect.setAttribute("rx", "2.5");
        rect.setAttribute("class", "spark-bar" + (val === 0 ? " zero" : val === maxH ? " peak" : ""));
        const hh = String(hr).padStart(2, "0");
        const tip = `${hh}:00 — ${val} 轮交互`;
        const titleNode = document.createElementNS(SVG_NS, "title");
        titleNode.textContent = tip;
        rect.appendChild(titleNode);
        rect.addEventListener("mouseenter", () => { hoverDetail.textContent = tip; });
        svg.appendChild(rect);
      });

      // Crisp 00h / 06h / 12h / 18h / 23h axis markers
      for (const [hr, lbl] of [[0, "00h"], [6, "06h"], [12, "12h"], [18, "18h"], [23, "23h"]]) {
        const tx = document.createElementNS(SVG_NS, "text");
        tx.setAttribute("x", (6 + hr * barSpan + barW * 0.5).toFixed(1));
        tx.setAttribute("y", "88");
        tx.setAttribute("text-anchor", hr === 0 ? "start" : hr === 23 ? "end" : "middle");
        tx.setAttribute("class", "spark-axis");
        tx.textContent = lbl;
        svg.appendChild(tx);
      }
      hCard.append(svg);
      bodyEl.appendChild(hCard);

      // 4. Secondary 14-day trend & Model distribution collapsed by default (clean initial card with zero clipped bottom text!)
      if (t.daily14.length) {
        const dDet = document.createElement("details");
        dDet.className = "exec-details";
        const dSum = document.createElement("summary");
        dSum.textContent = `近 14 天单机产量趋势 (${t.daily14.length} 天)`;
        dDet.appendChild(dSum);
        const dBars = el("div", "bars-14");
        dBars.style.marginTop = "8px";
        const maxD = Math.max(1, ...t.daily14.map(d => d.total_tokens || 0));
        for (const d of t.daily14) {
          const col = el("div", "bar-col" + (d.total_tokens === maxD && maxD > 0 ? " peak" : ""));
          col.style.height = `${Math.max(4, Math.round(((d.total_tokens || 0) / maxD) * 100))}%`;
          col.title = `${d.date} (${d.weekday})\n总计：${s.formatTokenShort(d.total_tokens)} (${s.formatTokenExact(d.total_tokens)} tokens)\n轮次：${d.turns} · 峰值并发：${d.peak}`;
          dBars.append(col);
        }
        dDet.appendChild(dBars);
        dDet.addEventListener("toggle", () => requestAnimationFrame(reposition));
        bodyEl.appendChild(dDet);
      }

      if (t.models.length) {
        const mDet = document.createElement("details");
        mDet.className = "exec-details";
        const mSum = document.createElement("summary");
        mSum.textContent = `近 7 日模型分布 (${Math.min(6, t.models.length)} 个模型)`;
        mDet.appendChild(mSum);
        const mList = el("div", "exec-details-list");
        for (const m of t.models.slice(0, 6)) {
          const totalM = (m.input_tokens || 0) + (m.output_tokens || 0) + (m.cache_read_tokens || 0);
          const row = el("div", "");
          const top = el("div", "card-head");
          const valSpan = el("span", "", `${m.pct}% · ${s.formatTokenShort(totalM)}`);
          valSpan.title = `精确值：${s.formatTokenExact(totalM)} tokens`;
          top.append(el("span", "", m.name), valSpan);
          const bar = el("div", "meter-bar");
          const fill = el("div", "meter-fill");
          fill.style.width = `${Math.min(100, m.pct)}%`;
          bar.append(fill);
          row.append(top, bar);
          mList.append(row);
        }
        mDet.appendChild(mList);
        mDet.addEventListener("toggle", () => requestAnimationFrame(reposition));
        bodyEl.appendChild(mDet);
      }
    }

    function updatePenIncremental(model, penKey, opts) {
      if (!penDomState || penDomState.penKey !== penKey) return;
      const pen = resolvePenForView(model, penKey, currentView && currentView.id === penKey ? currentView.opts : null);
      if (!pen) return;
      const s = global.ColliePastureStore;
      const curPetName = getPetName(model);
      const cfg = opts || {};

      // 1. Update header subtitle & badge ONLY when changed
      const msgEntries = Array.isArray(pen.entries) ? pen.entries : [];
      const latestAtIso = (msgEntries.length && msgEntries[msgEntries.length - 1]?.at) || pen.latestAt || "";
      const subParts = [];
      if (latestAtIso) {
        const ago = s.formatDuration(latestAtIso);
        if (ago) subParts.push(`最近更新 ${ago}前`);
      }
      if (msgEntries.length > 0) subParts.push(`共 ${msgEntries.length} 条消息`);
      else if (pen.isArchive && pen.hitCount > 0) subParts.push(`命中 ${pen.hitCount} 条`);
      if (pen.workingCount > 0) subParts.push(`${pen.workingCount} 个 Agent 执行中`);
      if (pen.attentionCards.length > 0) subParts.push(`${pen.attentionCards.length} 条待拍板`);
      if (pen.attentionAgentCount > 0) subParts.push(`${pen.attentionAgentCount} 个终端待答`);
      if (pen.hasWaitingTimer) subParts.push(`定时 ${pen.timerCountdown || "等待中"}`);
      if (pen.isArchive) subParts.push("历史归档");
      if (!subParts.length) subParts.push("暂无消息记录 · 可在下方直接回复");
      const nextSub = subParts.join(" · ");
      if (nextSub !== penDomState.lastSubText) {
        penDomState.lastSubText = nextSub;
        subEl.textContent = nextSub;
      }
      const nextCls = "badge " + (pen.state || "");
      const nextLbl = pen.stateLabel || "近期活跃";
      if (nextCls !== penDomState.lastStateCls) {
        penDomState.lastStateCls = nextCls;
        penDomState.stateBadge.className = nextCls;
      }
      if (nextLbl !== penDomState.lastStateLbl) {
        penDomState.lastStateLbl = nextLbl;
        penDomState.stateBadge.textContent = nextLbl;
      }

      // 2. Incrementally diff chat messages by entryKey (preserves existing DOM, inline 「补充一句」 draft, composer draft, scroll & unread pulse!)
      const prependAnchor = penDomState.pendingPrependAnchor || (cfg.anchorPrepend ? {
        scrollHeight: Number(bodyEl.scrollHeight || 0),
        scrollTop: Number(bodyEl.scrollTop || 0),
      } : null);
      penDomState.pendingPrependAnchor = null;

      const wasNearBottom = !prependAnchor && (
        Boolean(penDomState.stickToBottom)
        || (Number(bodyEl.scrollHeight || 0) - Number(bodyEl.scrollTop || 0) - Number(bodyEl.clientHeight || 0)) < 48
      );

      // Preserve already-loaded older history when new SSE/polling messages arrive at the tail!
      const nextLatestKey = msgEntries.length ? String(msgEntries[msgEntries.length - 1]?.id || msgEntries[msgEntries.length - 1]?.at || "") : "";
      if (!prependAnchor && (penDomState.hasExpandedHistory || !wasNearBottom) && nextLatestKey && penDomState.lastLatestEntryKey && nextLatestKey !== penDomState.lastLatestEntryKey) {
        const prevIdx = msgEntries.findIndex((e) => String(e?.id || e?.at || "") === penDomState.lastLatestEntryKey);
        if (prevIdx >= 0) {
          const tailAdded = msgEntries.length - 1 - prevIdx;
          if (tailAdded > 0) {
            penDomState.visibleLimit = (Number(penDomState.visibleLimit) || TOPIC_INITIAL_VISIBLE_LIMIT) + tailAdded;
          }
        }
      }
      penDomState.lastTotalEntries = msgEntries.length;
      if (nextLatestKey) penDomState.lastLatestEntryKey = nextLatestKey;

      if (penDomState.manualReadBtn) {
        const showManualRead = Boolean(!isAutoMarkReadEnabled() && pen.hasUnread);
        penDomState.manualReadBtn.hidden = !showManualRead;
        penDomState.manualReadBtn.classList.toggle("hidden", !showManualRead);
      }
      if (typeof penDomState.syncTopicZenBtn === "function") {
        penDomState.syncTopicZenBtn();
      }

      const curPendingMap = penDomState.activePendingMap(pen);
      const curPendingIds = new Set(curPendingMap.keys());
      const curLimit = Number(penDomState.visibleLimit) || TOPIC_INITIAL_VISIBLE_LIMIT;
      const hideActivityNow = isHideDrawerActivityEnabled();
      const curPinnedLocate = penDomState.pinnedLocateIds instanceof Set ? penDomState.pinnedLocateIds : null;
      const curKeepIds = curPinnedLocate && curPinnedLocate.size
        ? new Set([...(penDomState.sessionResolvedIds || []), ...curPinnedLocate])
        : penDomState.sessionResolvedIds;
      const visibleEntries = filterTopicEntriesForDisplay(msgEntries, {
        hideActivity: hideActivityNow,
        pendingIds: curPendingIds,
        keepIds: curPinnedLocate,
      });
      const hiddenActivityCount = Math.max(0, msgEntries.length - visibleEntries.length);
      const shownEntries = selectShownTopicEntries(visibleEntries, curPendingIds, curLimit, curKeepIds);
      const nextKeys = shownEntries.map((e, idx) => penDomState.buildEntryKey(e, idx, msgEntries, curPendingIds, curPendingMap));
      const hideModeChanged = Boolean(penDomState.lastHideActivity) !== hideActivityNow;
      penDomState.lastHideActivity = hideActivityNow;
      const keysChanged =
        hideModeChanged ||
        nextKeys.length !== penDomState.renderedEntryKeys.length ||
        nextKeys.some((k, i) => k !== penDomState.renderedEntryKeys[i]);
      let appendedNew = false;

      if (keysChanged) {
        if (shownEntries.length > 0) {
          const existingMap = new Map();
          for (const child of Array.from(penDomState.feed.children)) {
            if (child.dataset && child.dataset.entryKey) {
              existingMap.set(child.dataset.entryKey, child);
            }
          }
          const highlightUnreadIds = currentView && currentView.opts && currentView.opts.highlightUnreadIds instanceof Set
            ? currentView.opts.highlightUnreadIds
            : null;
          // Rebuild feed children in exact chronological order while reusing existing DOM nodes (0 image re-decode & 0 inline-input teardown!)
          const frag = document.createDocumentFragment();
          let insertedUnreadDivider = false;
          shownEntries.forEach((e, idx) => {
            const k = nextKeys[idx];
            const eid = String(e.id || `${e.at}:${e.text}`);
            const isUnread = Boolean(highlightUnreadIds && (highlightUnreadIds.has(eid) || highlightUnreadIds.has(k)));
            if (isUnread && !insertedUnreadDivider) {
              insertedUnreadDivider = true;
              const div = el("div", "unread-divider");
              div.append(el("span", "", "以下为新消息"));
              frag.appendChild(div);
            }
            let node = existingMap.get(k);
            if (!node) {
              node = penDomState.buildChatMsgNode(e, idx, curPetName, msgEntries, curPendingIds, curPendingMap);
              if (isUnread) node.classList.add("msg-unread-pulse");
              appendedNew = true;
            }
            frag.appendChild(node);
          });
          penDomState.feed.replaceChildren(frag);
          penDomState.renderedEntryKeys = nextKeys;
        } else if (hideActivityNow && hiddenActivityCount > 0) {
          const hint = el("div", "card-meta chat-msg-activity-hidden-hint", `已隐藏 ${hiddenActivityCount} 条动态记录（可在右上角 ⚙ 设置中关闭「抽屉里隐藏动态」恢复显示）`);
          hint.dataset.entryKey = "__activity_hidden__";
          penDomState.feed.replaceChildren(hint);
          penDomState.renderedEntryKeys = [];
        } else if (hideModeChanged && msgEntries.length === 0) {
          const emp = el("div", "card-meta", "暂无最新对话摘录，可在下方直接向该话题发送回复。");
          emp.dataset.entryKey = "__empty__";
          penDomState.feed.replaceChildren(emp);
          penDomState.renderedEntryKeys = [];
        }
      }

      if (typeof penDomState.syncHistoryBar === "function") {
        penDomState.syncHistoryBar(pen);
      }
      if (typeof penDomState.syncTopicAgents === "function") {
        penDomState.syncTopicAgents(pen);
      }
      if (typeof penDomState.syncTopicTypingRow === "function") {
        penDomState.syncTopicTypingRow(model, pen, { allowAutoScroll: !prependAnchor && wasNearBottom });
      }
      if (typeof penDomState.syncAttachedWorkersInFeed === "function") {
        penDomState.syncAttachedWorkersInFeed(model, pen);
      }
      syncWorkerChipsInDom(penDomState.feed, model, pen);
      syncWorkerChipsInDom(penDomState.pendingWrap, model, pen);

      // Compensate scrollTop by exact scrollHeight delta when prepending older history
      // so the message the user is reading stays pinned in place without jumping!
      if (prependAnchor && bodyEl) {
        const nextScrollHeight = Number(bodyEl.scrollHeight || 0);
        const delta = nextScrollHeight - prependAnchor.scrollHeight;
        programmaticScrollGuard = Date.now() + 260;
        bodyEl.scrollTop = Math.max(0, prependAnchor.scrollTop + delta);
      }

      // 3. Incrementally update orphan pending fallback container (empty whenever original message is in feed)
      const allPendingCards = [...(pen.attentionCards || []), ...(pen.reviewCards || [])];
      const nextPendingSig = penDomState.buildPendingSig(pen);
      const nextCardIds = new Set(allPendingCards.map((c) => String(c.id || "")));
      const prevCardIds = penDomState.pendingCardIds || new Set();
      let pendingAdded = false;
      for (const cid of nextCardIds) {
        if (cid && !prevCardIds.has(cid)) { pendingAdded = true; break; }
      }
      let pendingUpdated = false;
      if (nextPendingSig !== penDomState.pendingSig) {
        penDomState.pendingSig = nextPendingSig;
        penDomState.pendingCardIds = nextCardIds;
        penDomState.buildTopicPendingCards(penDomState.pendingWrap, pen);
        pendingUpdated = true;
      }

      // If any live-arriving pending card still lacks its full entry body (and topic/entry hydration isn't already running), hydrate on demand
      if (topicHydrateInFlightKey !== penKey) {
        const needHydrate = allPendingCards.filter((c) => {
          if (!c || c.hasFullEntry) return false;
          const eid = String(c.entryId || c.id || "").trim();
          return Boolean(eid && !entryHydrateInFlight.has(eid));
        });
        if (needHydrate.length > 0) {
          hydratePendingEntriesIfNeeded(needHydrate, { force: false });
        }
      }

      if (!prependAnchor && ((appendedNew && wasNearBottom) || (pendingAdded && wasNearBottom) || (pendingUpdated && wasNearBottom) || (keysChanged && wasNearBottom))) {
        reposition();
        scrollBodyToBottom({ settle: true });
      }
      // Track latest displayed entry in the open drawer & auto-advance read_cursor (debounced) when viewing new arrivals
      const displayedCursor = extractDisplayedTopicCursor(pen, hideActivityNow ? msgEntries : shownEntries);
      const prevDisplayedEn = Number(penDomState.lastDisplayedEntryNum || 0);
      const prevDisplayedMs = Number(penDomState.lastDisplayedMsgMs || 0);
      penDomState.lastDisplayedEntryNum = Math.max(prevDisplayedEn, displayedCursor.maxEntryNum);
      penDomState.lastDisplayedMsgMs = Math.max(prevDisplayedMs, displayedCursor.readMs);
      const hasNewerDisplayed = (
        penDomState.lastDisplayedEntryNum > Number(penDomState.lastSyncedEntryNum || 0)
        || penDomState.lastDisplayedMsgMs > Number(penDomState.lastSyncedMsgMs || 0)
        || Boolean(pen.hasUnread)
      );
      const pageVisible = (typeof document === "undefined" || !document.hidden);
      if (!prependAnchor && hasNewerDisplayed && pageVisible && (wasNearBottom || penDomState.stickToBottom)) {
        scheduleOpenTopicReadSync(penKey, {
          maxEntryNum: penDomState.lastDisplayedEntryNum,
          readMs: penDomState.lastDisplayedMsgMs,
        });
      }
      if (typeof penDomState.syncPendingFloatBar === "function") {
        penDomState.syncPendingFloatBar();
      }
      if (typeof penDomState.syncTopicSuggest === "function") {
        penDomState.syncTopicSuggest(pen);
      }
      if (activeReplyQuote) {
        penDomState.penTitle = pen.title || "";
        penDomState.isFreePasture = Boolean(pen.isFreePasture);
        if (activeReplyQuote.role !== "user" && curPetName) {
          activeReplyQuote.who = curPetName;
        }
        syncReplyQuoteDraftUI();
      }
    }

    if (global) {
      addDrawerListener(global, "collie:skin", () => {
        if (currentView && ["barn", "trough", "silo"].includes(currentView.type)) {
          render();
          reposition();
        }
      });
    }

    return {
      open,
      close,
      reposition,
      openFilePreview,
      closeLightbox,
      toggleWide,
      setPopoverWidth,
      scrollToBottom: () => scrollBodyToBottom({ settle: true }),
      locateEntry: (entryId, locateOpts) => (
        currentView && (currentView.type === "topic" || currentView.type === "pen")
          ? locateTopicEntry(currentView.id, entryId, locateOpts)
          : Promise.resolve(false)
      ),
      locateTopicEntry: (topicKey, entryId, fallbackEntry) => locateTopicEntry(topicKey, entryId, { fallbackEntry }),
      loadOlderHistory: () => (penDomState && typeof penDomState.loadOlderHistory === "function" ? penDomState.loadOlderHistory({ fromApi: true }) : Promise.resolve(false)),
      isWide: () => {
        const { viewW } = getStageMetrics();
        return Boolean(currentView && isWidenableViewType(currentView.type) && resolvePopoverWidth(widthPref, viewW).isExpanded);
      },
      getWidthState: () => {
        const { viewW } = getStageMetrics();
        const allowWiden = Boolean(currentView && isWidenableViewType(currentView.type));
        const resolved = allowWiden
          ? resolvePopoverWidth(widthPref, viewW)
          : resolvePopoverWidth({ mode: "default", customWidth: null }, viewW);
        return {
          allowWiden,
          width: resolved.width,
          isExpanded: allowWiden && resolved.isExpanded,
          pref: { ...widthPref },
          bounds: resolved.bounds,
        };
      },
      isLightboxOpen: () => Boolean(lightboxEl && lightboxEl.classList.contains("open")),
      isOpen: () => Boolean(currentView),
      isAnyOpen: () => Boolean(currentView) || Boolean(pinnedDrawers && pinnedDrawers.size > 0),
      isPinned: () => isPinnedInstance,
      pinCurrentTopic: () => pinCurrentTopic(),
      pinTopic: (topicKey, opts) => pinTopic(topicKey, opts),
      unpinTopic: (topicKey) => unpinTopic(topicKey),
      closePinnedTopic: (topicKey) => closePinnedTopic(topicKey),
      getPinnedTopicKeys: () => (pinnedDrawers ? Array.from(pinnedDrawers.keys()) : []),
      getPinnedCount: () => (pinnedDrawers ? pinnedDrawers.size : 0),
      getFocusedPinnedKey: () => focusedPinnedKey,
      getPrimaryTopicKey: () => {
        if (currentView && (currentView.type === "topic" || currentView.type === "pen") && currentView.id) return String(currentView.id);
        return "";
      },
      getActiveTopicKey: () => {
        if (focusedPinnedKey && pinnedDrawers && pinnedDrawers.has(focusedPinnedKey)) return focusedPinnedKey;
        if (currentView && (currentView.type === "topic" || currentView.type === "pen") && currentView.id) return String(currentView.id);
        return "";
      },
      closeFocusedOrPrimary: () => {
        if (isPinnedInstance) {
          if (currentView) { close(); return true; }
          return false;
        }
        const ae = typeof document !== "undefined" ? document.activeElement : null;
        if (pinnedDrawers && pinnedDrawers.size > 0) {
          // If focus is explicitly inside a pinned drawer, close ONLY that pinned drawer
          if (ae) {
            for (const [pk, item] of pinnedDrawers.entries()) {
              if (item.root && typeof item.root.contains === "function" && item.root.contains(ae)) {
                closePinnedTopic(pk);
                return true;
              }
            }
          }
          // If primary drawer is NOT open, close the last-focused pinned drawer
          if (!currentView && focusedPinnedKey && pinnedDrawers.has(focusedPinnedKey)) {
            closePinnedTopic(focusedPinnedKey);
            return true;
          }
        }
        if (currentView) {
          close();
          return true;
        }
        return false;
      },
      setFixedPosition,
      getDraftSnapshot,
      applyDraftSnapshot,
      pulseFocusHighlight,
      focusReplyInput: () => focusTopicReplyInput(),
      getCurrentView: () => (currentView ? { type: currentView.type, id: currentView.id, tab: currentView.opts?.tab || "" } : null),
      getAnchor: () => currentAnchor ? { ...currentAnchor } : null,
      getCustomPosition: () => customPosition ? { ...customPosition } : null,
      resetPosition: () => reposition({ resetCustomPosition: true }),
      getReplyQuote: () => activeReplyQuote ? { ...activeReplyQuote } : null,
      setReplyQuote: (target, opts) => setReplyQuote(target, opts),
      clearReplyQuote: (opts) => clearReplyQuote(opts),
      hasOpenSelectionQuote: () => isSelectionQuoteOpen(),
      dismissSelectionQuote: () => dismissSelectionQuote(),
      destroy: () => {
        cleanupSelectionQuoteListeners();
        cleanupDrawerListeners();
        if (currentView) close();
      },
      tryAcceptTopicSuggest: (ev) => {
        if (!isPinnedInstance && pinnedDrawers && pinnedDrawers.size > 0) {
          const target = ev && ev.target && ev.target !== document
            ? ev.target
            : (typeof document !== "undefined" ? document.activeElement : null);
          if (target) {
            for (const item of pinnedDrawers.values()) {
              if (item.root && typeof item.root.contains === "function" && item.root.contains(target)) {
                return Boolean(item.instance && item.instance.tryAcceptTopicSuggest(ev));
              }
            }
          }
          if (target && root && typeof root.contains === "function" && !root.contains(target)) {
            return false;
          }
        }
        return Boolean(
          currentView
          && (currentView.type === "topic" || currentView.type === "pen")
          && penDomState
          && typeof penDomState.tryAcceptTopicSuggestKeydown === "function"
          && penDomState.tryAcceptTopicSuggestKeydown(ev)
        );
      },
      applySettings() {
        if (!isPinnedInstance && pinnedDrawers) {
          for (const item of pinnedDrawers.values()) {
            try { item.instance.applySettings(); } catch (_) {}
          }
        }
        if (!currentView) return;
        const model = store.getModel();
        if (!model) return;
        if (currentView.type === "topic" || currentView.type === "pen") {
          updatePenIncremental(model, currentView.id);
        }
      },
      refreshIfOpen() {
        if (!isPinnedInstance && pinnedDrawers) {
          for (const item of pinnedDrawers.values()) {
            try { item.instance.refreshIfOpen(); } catch (_) {}
          }
        }
        if (!currentView) return;
        const model = store.getModel();
        if (!model) return;
        // Topic / Pen popover: safe incremental update that NEVER touches footer composer or rebuilds existing messages/images!
        if (currentView.type === "topic" || currentView.type === "pen") {
          updatePenIncremental(model, currentView.id);
          if (penDomState && penDomState.dispatchBar) penDomState.dispatchBar.refresh(model);
          return;
        }
        // Whistle popover: auto-jump to classified topic when all anti-interruption guardrails hold (even while empty textarea holds focus)
        if (currentView.type === "whistle") {
          if (whistleDomState && whistleDomState.dispatchBar) whistleDomState.dispatchBar.refresh(model);
          tryCompleteWhistleAutoJump(model);
          return;
        }
        if (currentView.type === "peer") {
          const p = (model.peers || []).find((x) => x.id === currentView.id);
          if (p) {
            const isOnline = Boolean(p.online);
            const statusText = isOnline ? "在线串门中" : (p.status === "paused" ? "已暂停接待" : "离线 · 栅栏边小憩");
            const subParts = [statusText];
            if (p.mode) subParts.push(peerModeLabel(p.mode));
            if (p.note) subParts.push(p.note);
            setHeader(
              `狗友私信 · ${p.name}`,
              subParts.join(" · "),
              el("span", `badge ${isOnline ? "working" : "idle"}`, isOnline ? "在线" : "离线"),
              "mail"
            );
          } else {
            const peerName = (peerDmState && peerDmState.peer && peerDmState.peer.name) || currentView.id;
            if (peerDmState) {
              peerDmState.peer = { ...(peerDmState.peer || { id: currentView.id, name: peerName }), status: "revoked_by_peer", online: false };
            }
            setHeader(
              `狗友私信 · ${peerName}`,
              "连接已解除或已移除 · 无法继续发送私信",
              el("span", "badge idle", "已解除"),
              "mail"
            );
            const ta = footEl && typeof footEl.querySelector === "function" ? footEl.querySelector(".peer-dm-input") : null;
            const sendBtn = footEl && typeof footEl.querySelector === "function" ? footEl.querySelector(".peer-dm-send") : null;
            if (ta) {
              ta.disabled = true;
              ta.placeholder = "对方已解除连接，无法发送私信";
            }
            if (sendBtn) {
              sendBtn.disabled = true;
            }
          }
          return;
        }
        // Never tear down live typing or active terminal SSE while user is interacting with inputs or streams
        const ae = document.activeElement;
        if (ae && root.contains(ae) && (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA" || ae.tagName === "SELECT" || ae.isContentEditable)) {
          return;
        }
        if (["whistle", "agent", "windmill"].includes(currentView.type)) {
          return;
        }
        // Decision popover: auto-close cleanly when 0 pending cards remain, or refresh only when card set changed!
        if (currentView.type === "decision") {
          const remaining = [...(model.attentionCards || []), ...(model.reviewCards || [])];
          if (!remaining.length) {
            close();
            return;
          }
        }
        const sig = computeViewSignature(model, currentView);
        if (sig && sig === lastRenderedViewSig) return;
        lastRenderedViewSig = sig;
        render();
        reposition();
      },
    };
  }

  const api = Object.freeze({
    POPOVER_WIDTH_STORAGE_KEY,
    POPOVER_DEFAULT_WIDTH,
    POPOVER_MIN_WIDTH,
    POPOVER_WIDE_TARGET,
    POPOVER_DRAG_THRESHOLD_PX,
    POPOVER_DRAG_EXCLUDE_SEL,
    WHISTLE_POPOVER_MAX_WIDTH,
    WHISTLE_SPAWN_MAX_WIDTH,
    WHISTLE_POPOVER_GAP_ABOVE_FOOT,
    computeWhistleBottomCenterPosition,
    clampPopoverPosition,
    computePopoverDragPosition,
    isPopoverDragExcludedTarget,
    SEL_QUOTE_MAX_RUNES,
    SEL_QUOTE_MIN_RUNES,
    SEL_EXCLUDE_SEL,
    plainLine,
    canQuoteMessageEntry,
    formatWholeReplyQuoteText,
    cleanSelectionQuoteText,
    formatExcerptQuotes,
    effectiveRangeBoundaryNode,
    resolveSelectionQuoteTarget,
    computeSelectionPopPosition,
    isWidenableViewType,
    getPopoverWidthBounds,
    loadPopoverWidthPref,
    savePopoverWidthPref,
    resolvePopoverWidth,
    togglePopoverWidthPref,
    computeDragResizeGeometry,
    computePopoverPosition,
    resolveMaxPinnedDrawers,
    computePinnedDrawerPosition,
    cleanSourceBadgeLabel,
    parseSafeSourceUrl,
    resolveEntrySourceBadge,
    collectMessageAttachedWorkers,
    normalizeSuggestText,
    resolveTopicSuggestCandidate,
    canAcceptTopicSuggestWithTab,
    shouldSubmitComposerKey,
    isInlineNoteCancelKey,
    TOPIC_TYPING_LOCAL_SEND_TTL_MS,
    formatTypingCompactDuration,
    resolveTopicTypingHealth,
    isCompactTopicTypingState,
    resolveTopicTypingState,
    BUILTIN_AGENT_KINDS,
    EFFORT_LABELS,
    normModelKind,
    effortsFor,
    friendlyModelLabel,
    resolveDispatchPayload,
    formatWhistleDispatchPill,
    shouldShowQuotaPoolDetails,
    resolveEntryDecision,
    buildDecisionReceiptEl,
    isDrawerActivityEntry,
    filterTopicEntriesForDisplay,
    selectShownTopicEntries,
    computePendingFloatState,
    resolvePendingCardContent,
    buildArchiveTopicPen,
    resolveWhistlePetControlMode,
    resolveSkinTopicUnitLabel,
    stripAnsiAndControl,
    renderAnsiToNode,
    collectTopicAgents,
    detectFilePreviewMeta,
    formatFileBytes,
    createDrawer,
  });
  global.ColliePastureDrawer = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);

/* Collie Pasture — Zero-Chrome macOS Stage Manager Floating 3D Micro-Window Stack (台前调度). */
(function (global) {
  "use strict";

  const STORAGE_STAGE_STRIP_COLLAPSED = "collie.pasture.stageStripCollapsed";
  const STORAGE_STAGE_STRIP_MAX_CARDS = "collie.pasture.stageStripMaxCards";
  const STAGE_STRIP_NARROW_BREAKPOINT = 1100;
  const STAGE_CAP_MIN = 4;
  const STAGE_CAP_DEFAULT = 5;
  const STAGE_CAP_MAX = 6;
  const STAGE_MANUAL_MIN = 3;
  const STAGE_MANUAL_MAX = 10;
  const STAGE_MAX_CARDS_PRESETS = Object.freeze(["auto", "3", "4", "5", "6", "8", "10"]);
  const STAGE_CARD_SPACIOUS_1_H = 140;
  const STAGE_CARD_SPACIOUS_1_W = 240;
  const STAGE_CARD_SPACIOUS_2_H = 124;
  const STAGE_CARD_SPACIOUS_2_W = 216;
  const STAGE_CARD_COMFORT_3_H = 112;
  const STAGE_CARD_COMFORT_3_W = 192;
  const STAGE_CARD_COMFORT_4_H = 100;
  const STAGE_CARD_COMFORT_4_W = 168;
  const STAGE_CARD_STD_H = 86;
  const STAGE_CARD_STD_W = 144;
  const STAGE_CARD_COMPACT_H = 76;
  const STAGE_CARD_COMPACT_W = 136;
  const STAGE_CARD_MIN_H = 54;
  const STAGE_CARD_DENSE_W = 132;
  const STAGE_CARD_MAX_W = 248;
  const STAGE_CARD_MAX_H = 144;
  const STAGE_CARD_NARROW_MAX_W = 192;
  const SVG_NS = "http://www.w3.org/2000/svg";

  function getAttentionTotal(topic) {
    if (!topic || typeof topic !== "object") return 0;
    const direct = Number(topic.attentionTotal || 0);
    if (direct > 0) return direct;
    const cards = Array.isArray(topic.attentionCards) ? topic.attentionCards.length : 0;
    const agents = Number(topic.attentionAgentCount || 0);
    return cards + (cards === 0 ? agents : 0);
  }

  function isStageTopicAttention(topic) {
    if (!topic || typeof topic !== "object") return false;
    const st = String(topic.state || "idle");
    return st === "attention" || getAttentionTotal(topic) > 0 || Number(topic.attentionAgentCount || 0) > 0;
  }

  function isStageTopicWorking(topic) {
    if (!topic || typeof topic !== "object") return false;
    const st = String(topic.state || "idle");
    return st === "working" || Number(topic.workingCount || 0) > 0 || Boolean(topic.routerBusy);
  }

  function isStageTopicScheduled(topic) {
    if (!topic || typeof topic !== "object") return false;
    const st = String(topic.state || "idle");
    return st === "scheduled" || Boolean(topic.hasWaitingTimer) || Boolean(topic.isTimerOnly);
  }

  function hasStageTopicUnread(topic) {
    if (!topic || typeof topic !== "object") return false;
    return Boolean(topic.hasUnread || Number(topic.unreadCount || 0) > 0);
  }

  /**
   * Resolve real conversation / interaction recency timestamp (ms) for a topic.
   * Uses only real message / dialogue interaction timestamps (`lastInteractMs`, `latestMsgMs`, `latestAt`),
   * strictly decoupled from merely opening, switching, closing, or marking-read a drawer.
   */
  function getStageTopicRecencyMs(topic) {
    if (!topic || typeof topic !== "object") return 0;
    const msgMs = Number(topic.latestMsgMs || 0) || (topic.latestAt ? (Date.parse(topic.latestAt) || 0) : 0);
    const interactMs = Number(topic.lastInteractMs || 0);
    const validMsg = Number.isFinite(msgMs) && msgMs > 0 ? msgMs : 0;
    const validInteract = Number.isFinite(interactMs) && interactMs > 0 ? interactMs : 0;
    return Math.max(validMsg, validInteract);
  }

  /**
   * Compute strict 5-tier base Stage Manager priority (Pin 固定 sits above as tier 6 in display ordering):
   *   4: attention (待拍板 / 审批卡 / 终端待答)
   *   3: unread    (有未读消息，优先于运行中)
   *   2: working   (运行中 Agent / Router 忙碌，无未读)
   *   1: recent    (最近交流过 / 真实对话互动时间倒序)
   *   0: scheduled (纯等待定时，排在最后)
   */
  function computeStageTopicPriority(topic) {
    if (!topic || typeof topic !== "object") return 0;
    if (isStageTopicAttention(topic)) return 4;
    if (hasStageTopicUnread(topic)) return 3;
    if (isStageTopicWorking(topic)) return 2;
    if (isStageTopicScheduled(topic)) return 0;
    return 1;
  }

  /**
   * Sort topics for the Stage Manager stack:
   *   待拍板 > 未读消息 > 运行中 Agent > 最近交流 > 纯等待定时,
   * with per-tier tie-breakers (attentionTotal / workingCount -> real conversation recency desc -> title asc).
   */
  function sortStageTopics(topics) {
    const arr = Array.isArray(topics) ? topics.filter((t) => t && t.key) : [];
    return arr.slice().sort((a, b) => {
      const pa = computeStageTopicPriority(a);
      const pb = computeStageTopicPriority(b);
      if (pb !== pa) return pb - pa;
      if (pa === 4) {
        const aa = getAttentionTotal(a);
        const ab = getAttentionTotal(b);
        if (ab !== aa) return ab - aa;
      } else if (pa === 2) {
        const wa = Number(a.workingCount || 0);
        const wb = Number(b.workingCount || 0);
        if (wb !== wa) return wb - wa;
      }
      const ta = getStageTopicRecencyMs(a);
      const tb = getStageTopicRecencyMs(b);
      if (tb !== ta) return tb - ta;
      if (pa === 3) {
        const ua = Number(a.unreadCount || 0);
        const ub = Number(b.unreadCount || 0);
        if (ub !== ua) return ub - ua;
      }
      return String(a.title || a.key || "").localeCompare(String(b.title || b.key || ""));
    });
  }

  /**
   * Normalize configured Stage Manager card count preference:
   * - "auto" (default): height-adaptive 4–6 cards
   * - "3".."10": explicit manual card count (clamped to [3, 10])
   */
  function normalizeStageMaxCards(raw) {
    if (raw === null || raw === undefined || raw === "") return "auto";
    const s = String(raw).trim().toLowerCase();
    if (!s || s === "auto" || s === "0") return "auto";
    const n = Number(s);
    if (!Number.isFinite(n)) return "auto";
    return String(Math.max(STAGE_MANUAL_MIN, Math.min(STAGE_MANUAL_MAX, Math.round(n))));
  }

  function formatStageMaxCardsPill(pref, layout) {
    const norm = normalizeStageMaxCards(pref);
    if (norm === "auto") return "自动";
    if (layout && layout.clampedByViewport && layout.effectiveCap < layout.requestedCap) {
      return `${layout.effectiveCap}/${norm}张`;
    }
    return `${norm}张`;
  }

  function nextStageMaxCardsPreset(currentPref) {
    const norm = normalizeStageMaxCards(currentPref);
    const idx = STAGE_MAX_CARDS_PRESETS.indexOf(norm);
    if (idx < 0) return "auto";
    return STAGE_MAX_CARDS_PRESETS[(idx + 1) % STAGE_MAX_CARDS_PRESETS.length];
  }

  /**
   * Height-adaptive auto card cap (4–6 cards) to keep Stage Manager airy and restrained.
   */
  function resolveStageVisibleCap(viewportHeight, maxCardsPref) {
    const norm = normalizeStageMaxCards(maxCardsPref);
    if (norm !== "auto") {
      return resolveStageLayoutMetrics(viewportHeight, norm).effectiveCap;
    }
    const vh = Number.isFinite(Number(viewportHeight)) && Number(viewportHeight) > 0
      ? Number(viewportHeight)
      : 820;
    if (vh >= 900) return STAGE_CAP_MAX;
    if (vh < 760) return STAGE_CAP_MIN;
    return STAGE_CAP_DEFAULT;
  }

  /**
   * Resolve safe card count, adaptive dimensions, gap & density for any viewport size,
   * user preference, and actual visible card count:
   * - 1–2 visible cards: `spacious` (clearly enlarged: 240×140 / 216×124 on desktop; scaled cleanly on 1024px+ & short laptop viewports)
   * - 3–4 visible cards: `comfortable` (moderately expanded: 192×112 / 168×100 on 1024px+ desktop)
   * - 5–6 visible cards: `normal` (144×86)
   * - short/narrow viewports or 7–8 cards: `compact` (136×76)
   * - high-density 8–10 cards or tight vertical budget: `dense` (132×54..65)
   * Strictly gated by actual vertical budget `availH` (never arbitrary vh thresholds that block laptop viewports)
   * and safe viewport-proportional width caps.
   */
  function resolveStageLayoutMetrics(viewportHeight, maxCardsPref, opts) {
    const cfg = opts && typeof opts === "object" ? opts : {};
    const vh = Number.isFinite(Number(viewportHeight)) && Number(viewportHeight) > 0
      ? Number(viewportHeight)
      : 820;
    const vw = Number.isFinite(Number(cfg.viewportWidth)) && Number(cfg.viewportWidth) > 0
      ? Number(cfg.viewportWidth)
      : 1440;
    const pref = normalizeStageMaxCards(maxCardsPref);
    const autoCap = vh >= 900 ? STAGE_CAP_MAX : (vh < 760 ? STAGE_CAP_MIN : STAGE_CAP_DEFAULT);
    const requestedCap = pref === "auto" ? autoCap : Number(pref);

    // Reserve top HUD + zone bar (~84px), bottom footer (~42px), hover controls + overflow + margins (~90px)
    const availH = Math.max(168, vh - 216);
    const minGap = 5;
    const safeFitCap = Math.max(2, Math.floor((availH + minGap) / (STAGE_CARD_MIN_H + minGap)));
    const effectiveCap = Math.min(requestedCap, safeFitCap);
    const clampedByViewport = effectiveCap < requestedCap;

    const rawVisible = Number(cfg.visibleCount);
    const activeCount = (Number.isFinite(rawVisible) && rawVisible >= 1)
      ? Math.max(1, Math.min(effectiveCap, Math.floor(rawVisible)))
      : effectiveCap;

    const isCompactNarrow = vw < 1024;
    const maxCardWidth = vw >= 1280
      ? STAGE_CARD_MAX_W
      : (vw >= 1024
        ? Math.min(STAGE_CARD_MAX_W, Math.round(vw * 0.215))
        : (vw >= 800
          ? Math.min(STAGE_CARD_NARROW_MAX_W, Math.round(vw * 0.20))
          : Math.max(STAGE_CARD_DENSE_W, Math.min(160, Math.round(vw * 0.22)))));

    const fitsStack = (count, h, g) => (count * h + Math.max(0, count - 1) * g) <= availH;

    let cardHeight = STAGE_CARD_STD_H;
    let cardWidth = Math.min(STAGE_CARD_STD_W, maxCardWidth);
    let gap = 10;
    let density = "normal";

    const spH = isCompactNarrow
      ? (activeCount === 1 ? 124 : 112)
      : (activeCount === 1 ? STAGE_CARD_SPACIOUS_1_H : STAGE_CARD_SPACIOUS_2_H);
    const spW = activeCount === 1 ? STAGE_CARD_SPACIOUS_1_W : STAGE_CARD_SPACIOUS_2_W;
    const spGap = activeCount === 1 ? 14 : 12;

    const cmfH = activeCount <= 3 ? STAGE_CARD_COMFORT_3_H : STAGE_CARD_COMFORT_4_H;
    const cmfW = activeCount <= 3 ? STAGE_CARD_COMFORT_3_W : STAGE_CARD_COMFORT_4_W;
    const cmfGap = activeCount <= 3 ? 12 : 10;

    if (activeCount <= 2 && vw >= 760 && fitsStack(activeCount, spH, spGap)) {
      cardHeight = spH;
      cardWidth = Math.min(spW, maxCardWidth);
      gap = spGap;
      density = "spacious";
    } else if (activeCount <= 4 && !isCompactNarrow && fitsStack(activeCount, cmfH, cmfGap)) {
      cardHeight = cmfH;
      cardWidth = Math.min(cmfW, maxCardWidth);
      gap = cmfGap;
      density = "comfortable";
    } else if (isCompactNarrow && activeCount === 3 && vw >= 800 && fitsStack(3, 98, 10)) {
      cardHeight = 98;
      cardWidth = Math.min(168, maxCardWidth);
      gap = 10;
      density = "comfortable";
    } else if (!isCompactNarrow && fitsStack(activeCount, STAGE_CARD_STD_H, 10)) {
      cardHeight = STAGE_CARD_STD_H;
      cardWidth = Math.min(STAGE_CARD_STD_W, maxCardWidth);
      gap = 10;
      density = "normal";
    } else if (fitsStack(activeCount, STAGE_CARD_COMPACT_H, 8)) {
      cardHeight = STAGE_CARD_COMPACT_H;
      cardWidth = Math.min(STAGE_CARD_COMPACT_W, maxCardWidth);
      gap = 8;
      density = "compact";
    } else {
      gap = activeCount >= 9 ? 5 : 6;
      const rawH = Math.floor((availH - Math.max(0, activeCount - 1) * gap) / Math.max(1, activeCount));
      cardHeight = Math.max(STAGE_CARD_MIN_H, Math.min(STAGE_CARD_COMPACT_H, rawH));
      if (cardHeight < 66) {
        density = "dense";
        cardWidth = STAGE_CARD_DENSE_W;
      } else {
        density = "compact";
        cardWidth = Math.min(STAGE_CARD_COMPACT_W, maxCardWidth);
      }
    }

    return {
      pref,
      requestedCap,
      effectiveCap,
      activeCount,
      safeFitCap,
      clampedByViewport,
      cardHeight,
      cardWidth,
      maxCardWidth,
      gap,
      density,
      availH,
    };
  }

  /**
   * Whether a topic should display a subtle stacked rear micro-window card
   * (multi-Agent execution or multiple pending attention cards).
   */
  function isStageTopicStacked(topic) {
    if (!topic || typeof topic !== "object") return false;
    return Number(topic.workingCount || 0) >= 2 || getAttentionTotal(topic) >= 2;
  }

  /**
   * Build the concise status copy & visual kind for a Stage Manager micro-window.
   * Uses native Collie "Agent" terminology consistently.
   */
  function formatStageTopicStatus(topic, opts) {
    const cfg = opts || {};
    const fmtDur = typeof cfg.formatDuration === "function"
      ? cfg.formatDuration
      : (global.ColliePastureStore && typeof global.ColliePastureStore.formatDuration === "function"
        ? global.ColliePastureStore.formatDuration
        : () => "");
    if (isStageTopicAttention(topic)) {
      const total = Math.max(1, getAttentionTotal(topic));
      return {
        kind: "attention",
        dotClass: "is-attn",
        color: "#e37e22",
        count: total,
        label: total > 1 ? `${total} 项待拍板` : "待拍板",
      };
    }
    if (isStageTopicWorking(topic)) {
      const wCnt = Number(topic?.workingCount || 0);
      const hasUnread = hasStageTopicUnread(topic);
      const baseLabel = wCnt > 0 ? `${wCnt} Agent 运行中` : "Agent 执行中";
      return {
        kind: "working",
        dotClass: hasUnread ? "is-unread" : "is-working",
        color: "#2a8c57",
        count: wCnt,
        label: hasUnread ? `${baseLabel} · 未读` : baseLabel,
      };
    }
    if (isStageTopicScheduled(topic)) {
      const cd = String(topic?.timerCountdown || "").trim();
      const baseLabel = cd && cd !== "等待中" ? `定时 · ${cd}` : "等待定时";
      const unreadCnt = Number(topic?.unreadCount || 0);
      const hasUnread = hasStageTopicUnread(topic);
      return {
        kind: "scheduled",
        dotClass: hasUnread ? "is-unread" : "is-scheduled",
        color: hasUnread ? "#d97706" : "#3f7196",
        count: hasUnread ? (unreadCnt || 1) : 0,
        label: hasUnread ? `${baseLabel} · 未读` : baseLabel,
      };
    }
    const unreadCnt = Number(topic?.unreadCount || 0);
    const hasUnread = Boolean(topic?.hasUnread || unreadCnt > 0);
    const latestAtIso = topic?.latestAt ? String(topic.latestAt) : "";
    const latestAtMs = latestAtIso ? (Date.parse(latestAtIso) || 0) : 0;
    const interactMs = Number(topic?.lastInteractMs || 0);
    const displayIso = (Number.isFinite(interactMs) && interactMs > latestAtMs && interactMs > 0)
      ? new Date(interactMs).toISOString()
      : latestAtIso;
    const ago = displayIso ? String(fmtDur(displayIso) || "").trim() : "";
    if (hasUnread) {
      return {
        kind: "unread",
        dotClass: "is-unread",
        color: "#d97706",
        count: unreadCnt || 1,
        label: unreadCnt > 1 ? `${unreadCnt} 条未读` : (ago ? `未读 · ${ago}前` : "有新回复"),
      };
    }
    return {
      kind: "idle",
      dotClass: "is-idle",
      color: "#6b7c72",
      count: 0,
      label: ago ? `${ago}前` : "近期活跃",
    };
  }

  /**
   * Build the ordered, Stage-Swapped, height-capped slice of topics to render on the left rail:
   * - Excludes the topic currently open in the primary floating drawer (`primaryTopicKey`)
   *   unless it is pinned, realizing macOS Stage Manager's Stage Swap metaphor.
   * - Keeps pinned multi-open drawers visible at the top with a subtle pin indicator.
   * - Orders strictly by 6-tier priority (Pin > attention > unread > working > recent > scheduled)
   *   using real conversation/interaction timestamps; merely opening/closing a drawer NEVER promotes a topic.
   * - Caps visible thumbnails to 4–6 items based on viewport height, with clean paging metadata.
   */
  function buildStageDisplayItems({
    topics,
    primaryTopicKey,
    pinnedTopicKeys,
    viewportHeight,
    viewportWidth,
    maxCardsPref,
    pageOffset,
  }) {
    const pinnedSet = pinnedTopicKeys instanceof Set
      ? pinnedTopicKeys
      : new Set(Array.isArray(pinnedTopicKeys) ? pinnedTopicKeys : []);
    const primaryKey = String(primaryTopicKey || "");

    const sortedAll = sortStageTopics(topics);
    const eligible = [];
    for (const tp of sortedAll) {
      // Stage Swap: primary open floating drawer leaves the left stack until swapped back
      if (primaryKey && tp.key === primaryKey && !pinnedSet.has(tp.key)) {
        continue;
      }
      eligible.push(tp);
    }

    // Order eligible items strictly by 6-tier priority:
    //   Pin 固定 (5) > 待拍板 (4) > 未读消息 (3) > 运行中 Agent (2)
    //   > 最近交流（严格按真实对话/互动时间倒序，绝不因仅打开/关闭抽屉而前置）(1)
    //   > 纯等待定时 (0)
    const resolveBand = (tp) => {
      if (pinnedSet.has(tp.key)) return 5;
      return computeStageTopicPriority(tp);
    };
    const baseIndex = new Map();
    eligible.forEach((tp, idx) => baseIndex.set(tp.key, idx));

    const ordered = eligible.slice().sort((a, b) => {
      const ba = resolveBand(a);
      const bb = resolveBand(b);
      if (bb !== ba) return bb - ba;
      return (baseIndex.get(a.key) ?? 0) - (baseIndex.get(b.key) ?? 0);
    });

    const baseLayout = resolveStageLayoutMetrics(viewportHeight, maxCardsPref, { viewportWidth });
    const cap = baseLayout.effectiveCap;
    const totalEligible = ordered.length;
    const maxOffset = Math.max(0, totalEligible - cap);
    const clampedOffset = Math.max(0, Math.min(maxOffset, Math.floor(Number(pageOffset) || 0)));
    const visible = ordered.slice(clampedOffset, clampedOffset + cap);
    const layout = (visible.length > 0 && visible.length !== baseLayout.activeCount)
      ? resolveStageLayoutMetrics(viewportHeight, maxCardsPref, { viewportWidth, visibleCount: visible.length })
      : baseLayout;
    const overflowCount = Math.max(0, totalEligible - cap);
    const remainingBelow = Math.max(0, totalEligible - (clampedOffset + visible.length));

    return {
      sortedAll,
      allEligible: ordered,
      visible,
      totalEligible,
      cap,
      layout,
      pageOffset: clampedOffset,
      maxOffset,
      overflowCount,
      remainingBelow,
    };
  }

  /**
   * Resolve expanded/collapsed visibility of the Stage Manager rail:
   * - Hidden during active mini-game mode.
   * - Narrow screens (< 1100px): auto-collapsed by default so left thumbnails never crowd canvas
   *   against drawers; user can still expand on demand via toggle pill.
   * - Wide screens (>= 1100px): expanded by default unless user explicitly collapsed it.
   */
  function resolveStageStripVisibility({ viewportWidth, userCollapsed, narrowExpanded, gameModeActive }) {
    if (gameModeActive) {
      return { visible: false, expanded: false, isNarrow: false, showToggle: false };
    }
    const vw = Number.isFinite(Number(viewportWidth)) ? Number(viewportWidth) : 1440;
    const isNarrow = vw < STAGE_STRIP_NARROW_BREAKPOINT;
    const expanded = isNarrow ? Boolean(narrowExpanded) : !Boolean(userCollapsed);
    return {
      visible: true,
      expanded,
      isNarrow,
      showToggle: !expanded,
    };
  }

  /**
   * Resolve miniature avatar render specification for a topic character in the active skin.
   */
  function resolveTopicAvatarSpec(skinId, topicKey, spritesMod) {
    const mod = spritesMod || global.ColliePastureSprites;
    if (mod && typeof mod.resolveSkinSheepCharacter === "function") {
      try {
        const ch = mod.resolveSkinSheepCharacter(skinId || "pasture", topicKey);
        if (ch && ch.src) {
          const isSheet = ch.sheetLayout !== "single";
          return {
            type: "sprite",
            src: String(ch.src),
            isSheet,
            cols: Number(ch.cols || 4),
            rows: Number(ch.rows || 2),
            label: String(ch.name || ""),
          };
        }
      } catch (_) {}
    }
    return { type: "sheep-svg" };
  }

  function makePinSvg(filled) {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("width", "10");
    svg.setAttribute("height", "10");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", filled ? "currentColor" : "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", filled ? "1.9" : "2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    const p1 = document.createElementNS(SVG_NS, "path");
    p1.setAttribute("d", "M12 17v5");
    if (filled) p1.setAttribute("fill", "none");
    const p2 = document.createElementNS(SVG_NS, "path");
    p2.setAttribute("d", "M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z");
    svg.append(p1, p2);
    return svg;
  }

  function makeSheepAvatarSvg() {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "stage-avatar-svg");
    svg.setAttribute("width", "11");
    svg.setAttribute("height", "11");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.9");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    const body = document.createElementNS(SVG_NS, "path");
    body.setAttribute("d", "M7 15a4 4 0 0 1-.5-7.97A4.5 4.5 0 0 1 15 6a4 4 0 0 1 3.5 5.95A3.5 3.5 0 0 1 17 18H8.5A3 3 0 0 1 7 15Z");
    const eye = document.createElementNS(SVG_NS, "circle");
    eye.setAttribute("cx", "14.5");
    eye.setAttribute("cy", "12");
    eye.setAttribute("r", "1");
    eye.setAttribute("fill", "currentColor");
    svg.append(body, eye);
    return svg;
  }

  function makeClockSvg() {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "stage-skel-clock");
    svg.setAttribute("width", "10");
    svg.setAttribute("height", "10");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2.1");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    const c = document.createElementNS(SVG_NS, "circle");
    c.setAttribute("cx", "12");
    c.setAttribute("cy", "12");
    c.setAttribute("r", "9");
    const h = document.createElementNS(SVG_NS, "polyline");
    h.setAttribute("points", "12 7 12 12 15.5 14");
    svg.append(c, h);
    return svg;
  }

  /**
   * Extract short, clean micro-window skeleton hints from a topic's existing client fields.
   */
  function extractAttentionPillLabels(topic) {
    const cards = Array.isArray(topic?.attentionCards) ? topic.attentionCards : [];
    const first = cards[0];
    const opts = Array.isArray(first?.options) ? first.options : [];
    const out = [];
    for (const o of opts) {
      const txt = String(typeof o === "string" ? o : (o?.label || o?.text || "")).trim();
      if (txt) out.push(txt.slice(0, 6));
      if (out.length >= 2) break;
    }
    if (out.length === 0) return ["去拍板", "查看"];
    if (out.length === 1) return [out[0], "详情"];
    return out;
  }

  function resolveRecentBubbleSides(topic) {
    const entries = Array.isArray(topic?.entries) ? topic.entries : [];
    const sides = [];
    for (let i = entries.length - 1; i >= 0 && sides.length < 2; i--) {
      const r = String(entries[i]?.role || "").toLowerCase();
      if (r === "user" || r === "collie") {
        sides.unshift(r === "user" ? "right" : "left");
      }
    }
    if (sides.length === 0) return ["right", "left"];
    if (sides.length === 1) return [sides[0] === "right" ? "left" : "right", sides[0]];
    return sides;
  }

  function extractStageTopicExcerpt(topic, maxChars) {
    if (!topic || typeof topic !== "object") return "";
    const raw = String(topic.latestSummary || topic.preview || "").replace(/\s+/g, " ").trim();
    if (!raw) return "";
    const limit = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0 ? Number(maxChars) : 48;
    return raw.length > limit ? `${raw.slice(0, limit - 1)}…` : raw;
  }

  /**
   * Build the miniature window canvas inside `.stage-win-body`.
   * - `spacious` (1–2 cards): renders readable 2–3 line topic excerpt alongside micro controls when available.
   * - `comfortable` (3–4 cards): renders a crisp 2-line (3 cards) or 1-line (4 cards) topic excerpt when available.
   * - `normal` / `compact` / `dense` (5+ cards): stays clean visual window silhouettes.
   */
  function buildMiniWindowBody(topic, st, layout) {
    const density = (layout && layout.density) || "normal";
    const activeCount = Number(layout && layout.activeCount) || 5;
    const isSpacious = density === "spacious";
    const isComfortable = density === "comfortable";
    const excerptLimit = isSpacious ? (activeCount === 1 ? 92 : 72) : (activeCount <= 3 ? 52 : 34);
    const excerpt = (isSpacious || isComfortable)
      ? extractStageTopicExcerpt(topic, excerptLimit)
      : "";
    const excerptMode = isSpacious
      ? (activeCount === 1 ? "is-three-line" : "is-two-line")
      : (activeCount <= 3 ? "is-two-line" : "is-single-line");
    const makeExcerptEl = () => {
      const ex = document.createElement("div");
      ex.className = `stage-card-excerpt ${excerptMode}`;
      ex.textContent = excerpt;
      return ex;
    };

    const body = document.createElement("div");
    body.className = `stage-win-body is-${st.kind}`;

    if (st.kind === "attention") {
      if (excerpt) {
        body.appendChild(makeExcerptEl());
      } else {
        const line1 = document.createElement("div");
        line1.className = "stage-skel-line w-68";
        const line2 = document.createElement("div");
        line2.className = "stage-skel-line w-86";
        body.append(line1, line2);
      }
      const attnBar = document.createElement("div");
      attnBar.className = "stage-skel-attn-bar";
      const [p1Text, p2Text] = extractAttentionPillLabels(topic);
      const pill1 = document.createElement("span");
      pill1.className = "stage-skel-pill is-primary";
      pill1.textContent = p1Text;
      const pill2 = document.createElement("span");
      pill2.className = "stage-skel-pill is-secondary";
      pill2.textContent = p2Text;
      attnBar.append(pill1, pill2);
      if (st.count > 1) {
        const cnt = document.createElement("span");
        cnt.className = "stage-skel-attn-cnt";
        cnt.textContent = `!${st.count}`;
        attnBar.appendChild(cnt);
      }
      body.appendChild(attnBar);
      return body;
    }

    if (st.kind === "working") {
      if (excerpt) {
        const workBubble = document.createElement("div");
        workBubble.className = "stage-skel-bubble is-left is-working is-excerpt";
        workBubble.appendChild(makeExcerptEl());
        body.appendChild(workBubble);
      } else {
        const b1 = document.createElement("div");
        b1.className = "stage-skel-bubble is-right";
        const b1l = document.createElement("span");
        b1l.className = "stage-skel-bline w-72";
        b1.appendChild(b1l);

        const b2 = document.createElement("div");
        b2.className = "stage-skel-bubble is-left is-working";
        const b2l1 = document.createElement("span");
        b2l1.className = "stage-skel-bline w-84";
        const b2l2 = document.createElement("span");
        b2l2.className = "stage-skel-bline w-56";
        b2.append(b2l1, b2l2);
        body.append(b1, b2);
      }

      const strip = document.createElement("div");
      strip.className = "stage-skel-work-bar";
      const sDot = document.createElement("span");
      sDot.className = "stage-skel-work-dot";
      const sLbl = document.createElement("span");
      sLbl.className = "stage-card-status is-working";
      sLbl.textContent = st.label;
      const sTrack = document.createElement("span");
      sTrack.className = "stage-skel-progress";
      const sFill = document.createElement("span");
      sFill.className = "stage-skel-progress-fill";
      sTrack.appendChild(sFill);
      strip.append(sDot, sLbl, sTrack);

      body.appendChild(strip);
      return body;
    }

    if (st.kind === "scheduled") {
      const badge = document.createElement("div");
      badge.className = "stage-skel-sched-pill";
      badge.appendChild(makeClockSvg());
      const lbl = document.createElement("span");
      lbl.className = "stage-card-status is-scheduled";
      lbl.textContent = st.label;
      badge.appendChild(lbl);

      body.appendChild(badge);
      if (excerpt) {
        body.appendChild(makeExcerptEl());
      } else {
        const l1 = document.createElement("div");
        l1.className = "stage-skel-line w-84";
        const l2 = document.createElement("div");
        l2.className = "stage-skel-line w-60";
        body.append(l1, l2);
      }
      return body;
    }

    // unread / idle: recent conversation bubble silhouettes (or crisp excerpt in spacious/comfortable) + quiet status footer
    const sides = resolveRecentBubbleSides(topic);
    const topBubble = document.createElement("div");
    if (excerpt) {
      topBubble.className = `stage-skel-bubble is-${sides[0]} is-excerpt`;
      topBubble.appendChild(makeExcerptEl());
    } else {
      topBubble.className = `stage-skel-bubble is-${sides[0]} is-compact`;
      const topLine = document.createElement("span");
      topLine.className = "stage-skel-bline w-76";
      topBubble.appendChild(topLine);
    }

    const botBubble = document.createElement("div");
    botBubble.className = `stage-skel-bubble is-${sides[1]} is-compact` + (st.kind === "unread" ? " is-unread" : "");
    const statusEl = document.createElement("span");
    statusEl.className = `stage-card-status ${st.dotClass}`;
    statusEl.textContent = st.label;
    botBubble.appendChild(statusEl);

    body.append(topBubble, botBubble);
    return body;
  }

  function createStageStrip(opts) {
    const cfg = opts || {};
    const stripEl = cfg.stripEl || null;
    const listEl = cfg.listEl || null;
    const countEl = cfg.countEl || null;
    const collapseBtn = cfg.collapseBtn || null;
    const countPrefBtn = cfg.countPrefBtn || null;
    const overflowBtn = cfg.overflowBtn || null;
    const toggleBtn = cfg.toggleBtn || null;
    const toggleBadgeEl = cfg.toggleBadgeEl || null;
    const storage = cfg.storage !== undefined
      ? cfg.storage
      : (typeof localStorage !== "undefined" ? localStorage : null);
    const getViewportWidth = typeof cfg.getViewportWidth === "function"
      ? cfg.getViewportWidth
      : () => (typeof window !== "undefined" ? Number(window.innerWidth || 1440) : 1440);
    const getViewportHeight = typeof cfg.getViewportHeight === "function"
      ? cfg.getViewportHeight
      : () => (typeof window !== "undefined" ? Number(window.innerHeight || 820) : 820);
    const getSkinId = typeof cfg.getSkinId === "function" ? cfg.getSkinId : () => "pasture";
    const spritesMod = cfg.spritesMod || global.ColliePastureSprites;
    const formatDuration = cfg.formatDuration
      || (global.ColliePastureStore && global.ColliePastureStore.formatDuration)
      || (() => "");
    const onSelectTopic = typeof cfg.onSelectTopic === "function" ? cfg.onSelectTopic : () => {};
    const onHoverTopic = typeof cfg.onHoverTopic === "function" ? cfg.onHoverTopic : () => {};
    const onTogglePinDrawer = typeof cfg.onTogglePinDrawer === "function" ? cfg.onTogglePinDrawer : () => {};
    const onOverflowClick = typeof cfg.onOverflowClick === "function" ? cfg.onOverflowClick : null;
    const onMaxCardsChange = typeof cfg.onMaxCardsChange === "function" ? cfg.onMaxCardsChange : null;
    const onOpenSettings = typeof cfg.onOpenSettings === "function" ? cfg.onOpenSettings : null;

    let userCollapsed = false;
    let maxCardsPref = "auto";
    try {
      if (storage) {
        const raw = storage.getItem(STORAGE_STAGE_STRIP_COLLAPSED);
        userCollapsed = raw === "1" || raw === "true";
        const rawCap = storage.getItem(STORAGE_STAGE_STRIP_MAX_CARDS);
        if (rawCap !== null && rawCap !== "") maxCardsPref = normalizeStageMaxCards(rawCap);
      }
    } catch (_) {
      userCollapsed = false;
    }
    if (cfg.initialMaxCards !== undefined && cfg.initialMaxCards !== null && cfg.initialMaxCards !== "") {
      maxCardsPref = normalizeStageMaxCards(cfg.initialMaxCards);
    }
    let narrowExpanded = false;
    let lastGameModeActive = false;
    let lastTopics = [];
    let lastActiveKey = "";
    let lastPrimaryKey = "";
    let lastPinnedKeys = new Set();
    let justReturnedKey = "";
    let pageOffset = 0;
    let lastRenderSig = "";
    let lastDisplayState = null;

    function persistCollapsed() {
      try {
        if (storage) storage.setItem(STORAGE_STAGE_STRIP_COLLAPSED, userCollapsed ? "1" : "0");
      } catch (_) {}
    }

    function persistMaxCards() {
      try {
        if (storage) storage.setItem(STORAGE_STAGE_STRIP_MAX_CARDS, maxCardsPref);
      } catch (_) {}
    }

    function setMaxCards(nextPref, opts) {
      const norm = normalizeStageMaxCards(nextPref);
      const notify = !(opts && opts.silent);
      if (norm === maxCardsPref) {
        syncCountPrefBtn(lastDisplayState ? lastDisplayState.layout : null);
        return maxCardsPref;
      }
      maxCardsPref = norm;
      pageOffset = 0;
      lastRenderSig = "";
      persistMaxCards();
      renderCurrent();
      if (notify && onMaxCardsChange) {
        try { onMaxCardsChange(maxCardsPref); } catch (_) {}
      }
      return maxCardsPref;
    }

    function syncCountPrefBtn(layout) {
      if (!countPrefBtn) return;
      const pillText = formatStageMaxCardsPill(maxCardsPref, layout);
      countPrefBtn.textContent = pillText;
      const modeDesc = maxCardsPref === "auto"
        ? `自动（当前视口 ${layout ? layout.effectiveCap : "4–6"} 张）`
        : (layout && layout.clampedByViewport
          ? `配置 ${maxCardsPref} 张（当前视口安全展示 ${layout.effectiveCap} 张）`
          : `${maxCardsPref} 张`);
      countPrefBtn.title = `台前调度数量：${modeDesc} · 点击切换预设，Shift+点击或右键打开设置`;
      countPrefBtn.setAttribute("aria-label", `台前调度卡片数量：${modeDesc}`);
      countPrefBtn.classList.toggle("is-custom", maxCardsPref !== "auto");
    }

    function syncVisibility() {
      const vis = resolveStageStripVisibility({
        viewportWidth: getViewportWidth(),
        userCollapsed,
        narrowExpanded,
        gameModeActive: lastGameModeActive,
      });
      if (stripEl) {
        stripEl.classList.toggle("hidden", !vis.visible || !vis.expanded);
        stripEl.classList.toggle("is-narrow-overlay", Boolean(vis.isNarrow && vis.expanded));
        stripEl.setAttribute("aria-hidden", String(!vis.visible || !vis.expanded));
      }
      if (toggleBtn) {
        toggleBtn.classList.toggle("hidden", !vis.visible || !vis.showToggle);
        toggleBtn.setAttribute("aria-expanded", String(Boolean(vis.expanded)));
      }
      return vis;
    }

    function setCollapsed(nextCollapsed) {
      const isNarrow = getViewportWidth() < STAGE_STRIP_NARROW_BREAKPOINT;
      if (isNarrow) {
        narrowExpanded = !Boolean(nextCollapsed);
      } else {
        userCollapsed = Boolean(nextCollapsed);
        persistCollapsed();
      }
      return syncVisibility();
    }

    function toggle() {
      const vis = resolveStageStripVisibility({
        viewportWidth: getViewportWidth(),
        userCollapsed,
        narrowExpanded,
        gameModeActive: lastGameModeActive,
      });
      return setCollapsed(vis.expanded);
    }

    function stepPage(delta) {
      if (!lastDisplayState || lastDisplayState.maxOffset <= 0) return false;
      const next = Math.max(0, Math.min(lastDisplayState.maxOffset, pageOffset + delta));
      if (next === pageOffset) return false;
      pageOffset = next;
      lastRenderSig = "";
      renderCurrent();
      return true;
    }

    if (collapseBtn && typeof collapseBtn.addEventListener === "function") {
      collapseBtn.addEventListener("click", (ev) => {
        if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
        setCollapsed(true);
      });
    }
    if (countPrefBtn && typeof countPrefBtn.addEventListener === "function") {
      countPrefBtn.addEventListener("click", (ev) => {
        if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
        if (ev && ev.shiftKey && onOpenSettings) {
          onOpenSettings();
          return;
        }
        setMaxCards(nextStageMaxCardsPreset(maxCardsPref));
      });
      countPrefBtn.addEventListener("contextmenu", (ev) => {
        if (!onOpenSettings) return;
        if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
        if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
        onOpenSettings();
      });
    }
    if (toggleBtn && typeof toggleBtn.addEventListener === "function") {
      toggleBtn.addEventListener("click", (ev) => {
        if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
        setCollapsed(false);
      });
    }
    if (listEl && typeof listEl.addEventListener === "function") {
      listEl.addEventListener("wheel", (ev) => {
        if (!lastDisplayState || lastDisplayState.maxOffset <= 0) return;
        const dy = Number(ev && ev.deltaY) || 0;
        if (Math.abs(dy) < 4) return;
        if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
        if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
        stepPage(dy > 0 ? 1 : -1);
      }, { passive: false });
    }
    if (overflowBtn && typeof overflowBtn.addEventListener === "function") {
      overflowBtn.addEventListener("click", (ev) => {
        if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
        if (onOverflowClick) {
          onOverflowClick({
            totalEligible: lastDisplayState ? lastDisplayState.totalEligible : 0,
            overflowCount: lastDisplayState ? lastDisplayState.overflowCount : 0,
          });
          return;
        }
        // Fallback if no search callback is wired: cycle through overflow stack
        if (lastDisplayState && lastDisplayState.remainingBelow > 0) {
          stepPage(1);
        } else if (pageOffset > 0) {
          pageOffset = 0;
          lastRenderSig = "";
          renderCurrent();
        }
      });
    }

    function renderCurrent() {
      const display = buildStageDisplayItems({
        topics: lastTopics,
        primaryTopicKey: lastPrimaryKey,
        pinnedTopicKeys: lastPinnedKeys,
        viewportHeight: getViewportHeight(),
        viewportWidth: getViewportWidth(),
        maxCardsPref,
        pageOffset,
      });
      pageOffset = display.pageOffset;
      lastDisplayState = display;

      let attnCount = 0;
      let workingCount = 0;
      for (const tp of display.sortedAll) {
        if (isStageTopicAttention(tp)) attnCount += 1;
        else if (isStageTopicWorking(tp)) workingCount += 1;
      }

      if (countEl) countEl.textContent = String(display.sortedAll.length);
      if (toggleBadgeEl) {
        if (attnCount > 0) {
          toggleBadgeEl.textContent = `!${attnCount}`;
          toggleBadgeEl.className = "stage-toggle-badge is-attn";
        } else if (workingCount > 0) {
          toggleBadgeEl.textContent = `${workingCount}`;
          toggleBadgeEl.className = "stage-toggle-badge is-working";
        } else if (display.sortedAll.length > 0) {
          toggleBadgeEl.textContent = String(display.sortedAll.length);
          toggleBadgeEl.className = "stage-toggle-badge is-idle";
        } else {
          toggleBadgeEl.textContent = "";
          toggleBadgeEl.className = "stage-toggle-badge hidden";
        }
      }

      if (stripEl) {
        const density = display.layout.density;
        stripEl.classList.toggle("is-empty", display.visible.length === 0);
        stripEl.classList.toggle("is-spacious", density === "spacious");
        stripEl.classList.toggle("is-comfortable", density === "comfortable");
        stripEl.classList.toggle("is-compact", density === "compact" || density === "dense");
        stripEl.classList.toggle("is-dense", density === "dense");
        if (stripEl.dataset) {
          stripEl.dataset.cardDensity = density;
          stripEl.dataset.cardCount = String(display.visible.length);
        }
        if (typeof stripEl.setAttribute === "function") {
          stripEl.setAttribute("data-card-density", density);
          stripEl.setAttribute("data-card-count", String(display.visible.length));
        }
        if (stripEl.style && typeof stripEl.style.setProperty === "function") {
          stripEl.style.setProperty("--stage-card-h", `${display.layout.cardHeight}px`);
          stripEl.style.setProperty("--stage-card-w", `${display.layout.cardWidth}px`);
          stripEl.style.setProperty("--stage-card-max-w", `${display.layout.maxCardWidth}px`);
          stripEl.style.setProperty("--stage-card-gap", `${display.layout.gap}px`);
        } else if (stripEl.style) {
          stripEl.style["--stage-card-h"] = `${display.layout.cardHeight}px`;
          stripEl.style["--stage-card-w"] = `${display.layout.cardWidth}px`;
          stripEl.style["--stage-card-max-w"] = `${display.layout.maxCardWidth}px`;
          stripEl.style["--stage-card-gap"] = `${display.layout.gap}px`;
        }
      }
      syncCountPrefBtn(display.layout);

      if (overflowBtn) {
        if (display.overflowCount > 0) {
          overflowBtn.classList.remove("hidden");
          if (display.remainingBelow > 0) {
            overflowBtn.textContent = `还有 ${display.remainingBelow} 个话题 ▾`;
          } else {
            overflowBtn.textContent = `前 ${display.pageOffset} 个话题 ▴`;
          }
        } else {
          overflowBtn.classList.add("hidden");
          overflowBtn.textContent = "";
        }
      }

      const vis = syncVisibility();
      if (!listEl) return { sorted: display.sortedAll, visible: display.visible, display, vis };

      const skinId = String(getSkinId() || "pasture");
      const sig = `${skinId}|${lastActiveKey}|${lastPrimaryKey}|${display.cap}|${display.pageOffset}|${display.layout.density}:${display.layout.activeCount}:${display.layout.cardWidth}x${display.layout.cardHeight}|${justReturnedKey}|${Array.from(lastPinnedKeys).join(",")}|`
        + display.visible.map((tp) => {
          const st = formatStageTopicStatus(tp, { formatDuration });
          const ex = (display.layout.density === "spacious" || display.layout.density === "comfortable")
            ? extractStageTopicExcerpt(tp, 92)
            : "";
          return `${tp.key}:${tp.title}:${st.kind}:${st.label}:${isStageTopicStacked(tp) ? 1 : 0}:${ex}`;
        }).join("|");

      if (sig === lastRenderSig) {
        return { sorted: display.sortedAll, visible: display.visible, display, vis };
      }
      lastRenderSig = sig;

      listEl.replaceChildren();
      const returningKeyNow = justReturnedKey;
      justReturnedKey = "";

      for (const tp of display.visible) {
        const st = formatStageTopicStatus(tp, { formatDuration });
        const isActive = Boolean(lastActiveKey && tp.key === lastActiveKey);
        const isPinned = lastPinnedKeys.has(tp.key);
        const isStacked = isStageTopicStacked(tp);
        const isReturning = Boolean(returningKeyNow && tp.key === returningKeyNow);

        const card = document.createElement("div");
        card.className = "stage-card"
          + (isActive ? " is-active" : "")
          + (isPinned ? " is-pinned" : "")
          + (isStacked ? " is-stacked" : "")
          + (isReturning ? " is-returning" : "")
          + ` is-${st.kind}`;
        card.dataset.topicKey = tp.key;
        card.setAttribute("role", "button");
        card.setAttribute("tabindex", "0");
        card.setAttribute("aria-current", isActive ? "true" : "false");
        card.setAttribute("aria-label", `${tp.title || tp.key}，${st.label}${isPinned ? "，已固定在主舞台" : ""}`);
        card.title = `${tp.title || tp.key} · ${st.label}`;

        // Stacked rear window hint (multi-Agent or multi-attention)
        if (isStacked) {
          const back = document.createElement("div");
          back.className = "stage-card-stack-back";
          back.setAttribute("aria-hidden", "true");
          card.appendChild(back);
        }

        // Miniature window surface
        const win = document.createElement("div");
        win.className = "stage-win";

        // Micro window titlebar (16px sheep/skin avatar + short title + hover Pin + status dot)
        const head = document.createElement("div");
        head.className = "stage-win-head";

        const av = document.createElement("div");
        av.className = "stage-card-avatar";
        const avSpec = resolveTopicAvatarSpec(skinId, tp.key, spritesMod);
        if (avSpec.type === "sprite") {
          if (avSpec.isSheet) {
            av.classList.add("is-sheet");
            av.style.backgroundImage = `url("${avSpec.src.replace(/"/g, '\\"')}")`;
            av.style.backgroundSize = `${avSpec.cols * 100}% ${avSpec.rows * 100}%`;
            av.style.backgroundPosition = "0% 0%";
          } else {
            const img = document.createElement("img");
            img.className = "stage-avatar-img";
            img.src = avSpec.src;
            img.alt = "";
            img.loading = "lazy";
            av.appendChild(img);
          }
        } else {
          av.appendChild(makeSheepAvatarSvg());
        }

        const titleEl = document.createElement("div");
        titleEl.className = "stage-card-title";
        titleEl.textContent = String(tp.title || tp.key);

        const pinBtn = document.createElement("button");
        pinBtn.type = "button";
        pinBtn.className = "stage-card-pin-btn" + (isPinned ? " is-pinned" : "");
        pinBtn.setAttribute("aria-label", isPinned ? `移出固定抽屉：${tp.title || tp.key}` : `固定抽屉：${tp.title || tp.key}`);
        pinBtn.setAttribute("aria-pressed", String(isPinned));
        pinBtn.title = isPinned ? "点击移出固定多开抽屉" : "一键加入固定多开抽屉";
        pinBtn.appendChild(makePinSvg(isPinned));
        pinBtn.addEventListener("click", (ev) => {
          if (ev) { ev.preventDefault(); ev.stopPropagation(); }
          onTogglePinDrawer(tp.key, tp);
        });

        const dot = document.createElement("span");
        dot.className = `stage-card-dot ${st.dotClass}`;
        dot.setAttribute("aria-hidden", "true");

        head.append(av, titleEl, pinBtn, dot);

        // Micro window body (rich excerpt in spacious/comfortable, clean skeleton in normal/compact/dense)
        const body = buildMiniWindowBody(tp, st, display.layout);

        win.append(head, body);
        card.appendChild(win);

        const triggerSelect = () => {
          let sourceRect = null;
          if (typeof win.getBoundingClientRect === "function") {
            try {
              const r = win.getBoundingClientRect();
              if (r && r.width > 0 && r.height > 0) {
                sourceRect = { left: r.left, top: r.top, width: r.width, height: r.height };
              }
            } catch (_) {}
          }
          onSelectTopic(tp.key, tp, st, { sourceRect });
        };

        card.addEventListener("click", (ev) => {
          if (ev && ev.target && typeof ev.target.closest === "function" && ev.target.closest(".stage-card-pin-btn")) {
            return;
          }
          triggerSelect();
        });
        card.addEventListener("keydown", (ev) => {
          if (ev && ev.target && typeof ev.target.closest === "function" && ev.target.closest(".stage-card-pin-btn")) {
            return;
          }
          if (ev && (ev.key === "Enter" || ev.key === " ")) {
            ev.preventDefault();
            triggerSelect();
          }
        });
        card.addEventListener("mouseenter", () => {
          onHoverTopic(tp.key, tp, st);
        });
        card.addEventListener("mouseleave", () => {
          onHoverTopic(null, null, null);
        });

        listEl.appendChild(card);
      }

      return { sorted: display.sortedAll, visible: display.visible, display, vis };
    }

    function update({ topics, activeTopicKey, primaryTopicKey, pinnedTopicKeys, gameModeActive }) {
      const prevPrimary = lastPrimaryKey;
      lastTopics = Array.isArray(topics) ? topics : [];
      lastPinnedKeys = pinnedTopicKeys instanceof Set
        ? pinnedTopicKeys
        : new Set(Array.isArray(pinnedTopicKeys) ? pinnedTopicKeys : []);
      lastActiveKey = String(activeTopicKey || "");
      // If caller did not pass primaryTopicKey explicitly, infer it when activeTopicKey isn't pinned
      const resolvedPrimary = primaryTopicKey !== undefined
        ? String(primaryTopicKey || "")
        : (lastActiveKey && !lastPinnedKeys.has(lastActiveKey) ? lastActiveKey : "");
      lastPrimaryKey = resolvedPrimary;
      if (gameModeActive !== undefined) lastGameModeActive = Boolean(gameModeActive);

      // Detect Stage Swap return: keep purely visual `.is-returning` transition only;
      // merely opening/closing/switching drawers NEVER changes "最近交流" ranking or pageOffset.
      if (prevPrimary && prevPrimary !== lastPrimaryKey && !lastPinnedKeys.has(prevPrimary)) {
        justReturnedKey = prevPrimary;
      }

      return renderCurrent();
    }

    function handleResize() {
      const vw = getViewportWidth();
      if (vw >= STAGE_STRIP_NARROW_BREAKPOINT) narrowExpanded = false;
      const res = renderCurrent();
      return res.vis;
    }

    return {
      update,
      setCollapsed,
      toggle,
      stepPage,
      setMaxCards,
      getMaxCards: () => maxCardsPref,
      handleResize,
      isUserCollapsed: () => userCollapsed,
      getPageOffset: () => pageOffset,
      getDisplayState: () => lastDisplayState,
      getVisibility: () => resolveStageStripVisibility({
        viewportWidth: getViewportWidth(),
        userCollapsed,
        narrowExpanded,
        gameModeActive: lastGameModeActive,
      }),
    };
  }

  const api = Object.freeze({
    STORAGE_STAGE_STRIP_COLLAPSED,
    STORAGE_STAGE_STRIP_MAX_CARDS,
    STAGE_STRIP_NARROW_BREAKPOINT,
    STAGE_CAP_MIN,
    STAGE_CAP_DEFAULT,
    STAGE_CAP_MAX,
    STAGE_MANUAL_MIN,
    STAGE_MANUAL_MAX,
    STAGE_MAX_CARDS_PRESETS,
    STAGE_CARD_MAX_W,
    STAGE_CARD_MAX_H,
    STAGE_CARD_MIN_H,
    getStageTopicRecencyMs,
    computeStageTopicPriority,
    sortStageTopics,
    normalizeStageMaxCards,
    formatStageMaxCardsPill,
    nextStageMaxCardsPreset,
    resolveStageVisibleCap,
    resolveStageLayoutMetrics,
    isStageTopicStacked,
    formatStageTopicStatus,
    buildStageDisplayItems,
    resolveStageStripVisibility,
    resolveTopicAvatarSpec,
    createStageStrip,
  });

  global.ColliePastureStageStrip = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);

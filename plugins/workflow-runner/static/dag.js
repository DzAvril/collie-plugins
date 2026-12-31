/* Pure-DOM topological DAG auto-layout & interactive SVG/HTML canvas renderer with node dragging, edge wiring & touch/trackpad support. */
"use strict";

(() => {
  const SVG_NS = "http://www.w3.org/2000/svg";
  const NODE_W = 244;
  const NODE_H_BASE = 104;
  const NODE_H_RUN = 128;
  const COL_GAP = 48;
  const ROW_GAP = 76;
  const PAD_X = 64;
  const PAD_Y = 56;
  const NODE_DRAG_THRESHOLD_PX = 5;
  const PORT_SNAP_RADIUS_PX = 28;
  const CARD_HIT_PADDING_PX = 10;
  const MOBILE_VIEWPORT_MAX_W = 560;
  const MOBILE_WINDOW_MAX_W = 860;
  const MOBILE_MIN_READABLE_SCALE = 0.72;

  function isMobileCanvasViewport(rectWidth, windowWidth = null) {
    if (typeof windowWidth === "number" && Number.isFinite(windowWidth) && windowWidth > 0) {
      return windowWidth <= MOBILE_WINDOW_MAX_W;
    }
    return Number(rectWidth) <= MOBILE_VIEWPORT_MAX_W;
  }

  const STATUS_META = {
    completed: { label: "已完成", cls: "st-completed" },
    running: { label: "运行中", cls: "st-running" },
    waiting_gate: { label: "待拍板", cls: "st-waiting_gate" },
    failed: { label: "失败", cls: "st-failed" },
    skipped: { label: "已跳过", cls: "st-skipped" },
    cancelled: { label: "已取消", cls: "st-cancelled" },
    pending: { label: "待执行", cls: "st-pending" },
    ready: { label: "就绪", cls: "st-running" },
  };

  const SAFETY_SHORT_LABELS = {
    read_only: "只读",
    local_write: "本地写入",
    prod_write: "线上写入",
    external_send: "外发消息",
  };

  const STEP_TYPE_META = {
    shell: { code: "SHELL", label: "SHELL · 脚本", cls: "type-shell", zeroToken: true },
    http: { code: "HTTP", label: "HTTP · 请求", cls: "type-http", zeroToken: true },
    gate: { code: "GATE", label: "GATE · 人工卡点", cls: "type-gate", zeroToken: false },
    agent: { code: "AGENT", label: "AGENT · 智能体", cls: "type-agent type-auto", zeroToken: false },
    auto: { code: "AGENT", label: "AGENT · 智能体", cls: "type-agent type-auto", zeroToken: false },
  };

  const DIFF_STATUS_META = {
    added: { label: "+ 新增", cls: "diff-added" },
    modified: { label: "~ 修改", cls: "diff-modified" },
    removed: { label: "- 待删", cls: "diff-removed" },
  };

  function getStepTypeMeta(stepType) {
    const key = String(stepType || "auto").trim().toLowerCase();
    return STEP_TYPE_META[key] || STEP_TYPE_META.auto;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function svgEl(tag, attrs) {
    const node = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (k === "style") continue;
        node.setAttribute(k, String(v));
      }
    }
    return node;
  }

  function truncate(str, maxLen) {
    const s = String(str || "");
    return s.length > maxLen ? s.slice(0, maxLen - 1) + "…" : s;
  }

  function estimateTextWidth(str) {
    let w = 0;
    for (const ch of String(str || "")) {
      w += ch.charCodeAt(0) > 127 ? 11.4 : 6.7;
    }
    return Math.ceil(w);
  }

  function formatDuration(sec) {
    if (sec === null || sec === undefined || Number.isNaN(Number(sec))) return "";
    const n = Math.max(0, Math.round(Number(sec)));
    if (n < 60) return `${n}s`;
    const m = Math.floor(n / 60);
    const s = n % 60;
    if (m < 60) return `${m}m ${s}s`;
    const h = Math.floor(m / 60);
    return `${h}h ${m % 60}m`;
  }

  function formatConditionPill(whenExpr) {
    const clean = String(whenExpr || "")
      .replace(/^\{\{\s*/, "")
      .replace(/\s*\}\}$/, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!clean) return "";

    const choiceEq = /^steps\.[A-Za-z0-9_-]+\.choice\s*(==|!=)\s*(['"])(.*?)\2$/.exec(clean);
    if (choiceEq) {
      const sym = choiceEq[1] === "==" ? "=" : "≠";
      const val = truncate(choiceEq[3], 18);
      return `条件：${sym}「${val}」`;
    }

    const choiceIn = /^steps\.[A-Za-z0-9_-]+\.choice\s+(not\s+in|in)\s+\[(.*)\]$/.exec(clean);
    if (choiceIn) {
      const sym = choiceIn[1].startsWith("not") ? "∉" : "∈";
      const inner = truncate(choiceIn[2].replace(/['"]/g, "").trim(), 16);
      return `条件：${sym} [${inner}]`;
    }

    const statusEq = /^steps\.[A-Za-z0-9_-]+\.status\s*(==|!=)\s*(['"])(.*?)\2$/.exec(clean);
    if (statusEq) {
      const sym = statusEq[1] === "==" ? "=" : "≠";
      const stLabel = (STATUS_META[statusEq[3]] && STATUS_META[statusEq[3]].label) || statusEq[3];
      return `状态：${sym} ${stLabel}`;
    }

    const inputEq = /^inputs\.([A-Za-z0-9_-]+)\s*(==|!=)\s*(['"]?)(.*?)\3$/.exec(clean);
    if (inputEq) {
      const sym = inputEq[2] === "==" ? "=" : "≠";
      return `入参：${inputEq[1]} ${sym} ${truncate(inputEq[4], 14)}`;
    }

    const simplified = clean.replace(/\bsteps\.[A-Za-z0-9_-]+\./g, "");
    return `条件：${truncate(simplified, 26)}`;
  }

  // ---- Pure DAG Graph Editing & DFS Cycle Detection Helpers ----

  function hasDirectedPath(steps, startId, targetId) {
    if (!startId || !targetId) return false;
    if (startId === targetId) return true;
    const list = Array.isArray(steps) ? steps : [];
    const children = new Map();
    for (const s of list) {
      if (s && s.id) children.set(s.id, []);
    }
    if (!children.has(startId) || !children.has(targetId)) return false;
    for (const s of list) {
      if (!s || !s.id) continue;
      for (const dep of Array.isArray(s.needs) ? s.needs : []) {
        if (children.has(dep)) children.get(dep).push(s.id);
      }
    }
    const visited = new Set();
    const stack = [startId];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (cur === targetId) return true;
      if (visited.has(cur)) continue;
      visited.add(cur);
      for (const nxt of children.get(cur) || []) {
        if (!visited.has(nxt)) stack.push(nxt);
      }
    }
    return false;
  }

  function canAddEdge(steps, fromId, toId) {
    const list = Array.isArray(steps) ? steps : [];
    const byId = new Map(list.map((s) => [s.id, s]));
    if (!fromId || !toId || !byId.has(fromId) || !byId.has(toId)) {
      return { ok: false, code: "missing_node", reason: "源节点或目标节点不存在" };
    }
    if (fromId === toId) {
      return { ok: false, code: "self_loop", reason: "不能将节点连接到自身" };
    }
    const toStep = byId.get(toId);
    const existingNeeds = Array.isArray(toStep.needs) ? toStep.needs : [];
    if (existingNeeds.includes(fromId)) {
      return { ok: false, code: "duplicate", reason: `依赖 ${fromId} → ${toId} 已存在` };
    }
    // Adding fromId -> toId forms a directed cycle iff there is already a path toId ->* fromId
    if (hasDirectedPath(list, toId, fromId)) {
      return {
        ok: false,
        code: "cycle",
        reason: `连接 ${fromId} → ${toId} 会形成有向环，已阻止`,
      };
    }
    return { ok: true, code: "ok", reason: "" };
  }

  function addDependencyEdge(steps, fromId, toId) {
    const check = canAddEdge(steps, fromId, toId);
    if (!check.ok) {
      return { ...check, changed: false };
    }
    const toStep = steps.find((s) => s.id === toId);
    toStep.needs = [...(Array.isArray(toStep.needs) ? toStep.needs : []), fromId];
    return { ok: true, changed: true, code: "ok", reason: "" };
  }

  function removeDependencyEdge(steps, fromId, toId) {
    const list = Array.isArray(steps) ? steps : [];
    const toStep = list.find((s) => s.id === toId);
    if (!toStep || !Array.isArray(toStep.needs) || !toStep.needs.includes(fromId)) {
      return { ok: false, changed: false };
    }
    toStep.needs = toStep.needs.filter((d) => d !== fromId);
    return { ok: true, changed: true };
  }

  function hasValidCoord(step) {
    return (
      Boolean(step) &&
      typeof step.x === "number" &&
      typeof step.y === "number" &&
      Number.isFinite(step.x) &&
      Number.isFinite(step.y)
    );
  }

  function cubicBezierPoint(t, x1, y1, cx1, cy1, cx2, cy2, x2, y2) {
    const u = 1 - t;
    const tt = t * t;
    const uu = u * u;
    const uuu = uu * u;
    const ttt = tt * t;
    return {
      x: uuu * x1 + 3 * uu * t * cx1 + 3 * u * tt * cx2 + ttt * x2,
      y: uuu * y1 + 3 * uu * t * cy1 + 3 * u * tt * cy2 + ttt * y2,
    };
  }

  function computeEdgeGeometry(a, b, { fromHeight = null, toHeight = null } = {}) {
    const ah = fromHeight || a.h;
    const bh = toHeight || b.h;
    const aCenterY = a.y + ah / 2;
    const bCenterY = b.y + bh / 2;
    const horizontalForward = b.x >= a.x + a.w + 16 && Math.abs(bCenterY - aCenterY) < Math.max(ah, bh) * 0.9;

    let x1;
    let y1;
    let x2;
    let y2;
    let cx1;
    let cy1;
    let cx2;
    let cy2;
    let orientation;

    if (horizontalForward) {
      orientation = "horizontal";
      x1 = a.x + a.w;
      y1 = aCenterY;
      x2 = b.x - 2;
      y2 = bCenterY;
      const dx = Math.max(36, Math.min(160, (x2 - x1) * 0.5));
      cx1 = x1 + dx;
      cy1 = y1;
      cx2 = x2 - dx;
      cy2 = y2;
    } else {
      orientation = "vertical";
      x1 = a.x + a.w / 2;
      y1 = a.y + ah;
      x2 = b.x + b.w / 2;
      y2 = b.y - 2;
      const rawDy = y2 - y1;
      const cp = rawDy >= 0
        ? Math.max(28, Math.min(150, rawDy * 0.5))
        : Math.max(56, Math.min(160, Math.abs(rawDy) * 0.45 + 48));
      cx1 = x1;
      cy1 = y1 + cp;
      cx2 = x2;
      cy2 = y2 - cp;
    }

    const mid = cubicBezierPoint(0.5, x1, y1, cx1, cy1, cx2, cy2, x2, y2);
    const early = cubicBezierPoint(0.32, x1, y1, cx1, cy1, cx2, cy2, x2, y2);
    const d = `M ${x1} ${y1} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${x2} ${y2}`;
    return {
      x1,
      y1,
      cx1,
      cy1,
      cx2,
      cy2,
      x2,
      y2,
      mx: mid.x,
      my: mid.y,
      earlyX: early.x,
      earlyY: early.y,
      d,
      orientation,
    };
  }

  function computePreviewBezier(x1, y1, x2, y2, fromSide, toSide) {
    let cx1 = x1;
    let cy1 = y1;
    let cx2 = x2;
    let cy2 = y2;
    const dist = Math.hypot(x2 - x1, y2 - y1);
    const pull = Math.max(36, Math.min(150, dist * 0.45));

    if (fromSide === "right") cx1 = x1 + pull;
    else cy1 = y1 + pull;

    if (toSide === "left") cx2 = x2 - pull;
    else if (toSide === "top") cy2 = y2 - pull;
    else if (fromSide === "right") cx2 = x2 - pull;
    else cy2 = y2 - pull;

    const mid = cubicBezierPoint(0.5, x1, y1, cx1, cy1, cx2, cy2, x2, y2);
    return {
      d: `M ${x1} ${y1} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${x2} ${y2}`,
      mx: mid.x,
      my: mid.y,
    };
  }

  function computeReopenBackEdgeGeometry(
    fromPos,
    toPos,
    { fromHeight = null, toHeight = null, laneIndex = 0, outerRightX = null } = {}
  ) {
    const fh = fromHeight || fromPos.h;
    const th = toHeight || toPos.h;
    const x1 = fromPos.x + fromPos.w;
    const y1 = fromPos.y + fh * 0.5;
    const x2 = toPos.x + toPos.w + 2;
    const y2 = toPos.y + th * 0.5;
    const baseRight = Math.max(
      fromPos.x + fromPos.w,
      toPos.x + toPos.w,
      typeof outerRightX === "number" && Number.isFinite(outerRightX) ? outerRightX : 0
    );
    const arcX = baseRight + 58 + laneIndex * 34;
    const cx1 = arcX;
    const cy1 = y1;
    const cx2 = arcX;
    const cy2 = y2;
    const mid = cubicBezierPoint(0.5, x1, y1, cx1, cy1, cx2, cy2, x2, y2);
    return {
      x1,
      y1,
      cx1,
      cy1,
      cx2,
      cy2,
      x2,
      y2,
      mx: mid.x,
      my: mid.y,
      arcX,
      d: `M ${x1} ${y1} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${x2} ${y2}`,
    };
  }

  function computeBounds(positions, measuredHeights = null) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const [sid, pos] of positions.entries()) {
      const h = (measuredHeights && measuredHeights.get(sid)) || pos.h;
      if (pos.x < minX) minX = pos.x;
      if (pos.y < minY) minY = pos.y;
      if (pos.x + pos.w > maxX) maxX = pos.x + pos.w;
      if (pos.y + h > maxY) maxY = pos.y + h;
    }
    if (!Number.isFinite(minX)) {
      return { minX: 0, minY: 0, maxX: NODE_W, maxY: NODE_H_BASE };
    }
    return { minX, minY, maxX, maxY };
  }

  function computeFitViewport(
    bounds,
    rect,
    {
      focusPos = null,
      isMobile = false,
      minScale = 0.3,
      maxScale = 1.05,
      mobileMinScale = MOBILE_MIN_READABLE_SCALE,
    } = {}
  ) {
    const contentW = Math.max(NODE_W, bounds.maxX - bounds.minX + PAD_X * 2);
    const contentH = Math.max(NODE_H_BASE, bounds.maxY - bounds.minY + PAD_Y * 2);
    const availW = Math.max(180, rect.width - (isMobile ? 20 : 32));
    const availH = Math.max(180, rect.height - (isMobile ? 116 : 96));
    const sx = availW / contentW;
    const sy = availH / contentH;
    const fitScale = Math.min(sx, sy);

    if (isMobile && fitScale < mobileMinScale) {
      const scale = Math.max(mobileMinScale, Math.min(maxScale, fitScale));
      const anchorX = focusPos ? focusPos.x + focusPos.w / 2 : (bounds.minX + bounds.maxX) / 2;
      const anchorY = focusPos ? focusPos.y : bounds.minY;
      const tx = rect.width / 2 - anchorX * scale;
      const ty = 24 - anchorY * scale;
      return { scale, tx, ty, focused: true };
    }

    const scale = Math.max(minScale, Math.min(maxScale, fitScale));
    const centerX = (bounds.minX + bounds.maxX) / 2;
    const centerY = (bounds.minY + bounds.maxY) / 2;
    const tx = rect.width / 2 - centerX * scale;
    const ty = (rect.height - 64) / 2 - centerY * scale;
    return { scale, tx, ty, focused: false };
  }

  function computeLayeredPositions(steps, { isRunMode = false, ignoreCustomCoords = false } = {}) {
    const nodeH = isRunMode ? NODE_H_RUN : NODE_H_BASE;
    const idSet = new Set(steps.map((s) => s.id));
    const inDeg = new Map();
    const adj = new Map();
    for (const s of steps) {
      inDeg.set(s.id, 0);
      adj.set(s.id, []);
    }
    for (const s of steps) {
      const needs = Array.isArray(s.needs) ? s.needs : [];
      for (const dep of needs) {
        if (dep !== s.id && idSet.has(dep)) {
          adj.get(dep).push(s.id);
          inDeg.set(s.id, (inDeg.get(s.id) || 0) + 1);
        }
      }
    }

    const queue = [];
    for (const s of steps) {
      if ((inDeg.get(s.id) || 0) === 0) queue.push(s.id);
    }

    const topo = [];
    while (queue.length > 0) {
      const cur = queue.shift();
      topo.push(cur);
      for (const nxt of adj.get(cur) || []) {
        const d = (inDeg.get(nxt) || 0) - 1;
        inDeg.set(nxt, d);
        if (d === 0) queue.push(nxt);
      }
    }

    const hasCycle = topo.length !== steps.length;
    if (hasCycle) {
      const seen = new Set(topo);
      for (const s of steps) {
        if (!seen.has(s.id)) topo.push(s.id);
      }
    }

    const stepMap = new Map(steps.map((s) => [s.id, s]));
    const layerOf = new Map();
    for (const sid of topo) {
      const st = stepMap.get(sid);
      const validNeeds = (Array.isArray(st.needs) ? st.needs : []).filter(
        (d) => d !== sid && layerOf.has(d)
      );
      if (validNeeds.length === 0) {
        layerOf.set(sid, 0);
      } else {
        let maxL = 0;
        for (const d of validNeeds) {
          maxL = Math.max(maxL, layerOf.get(d));
        }
        layerOf.set(sid, maxL + 1);
      }
    }

    const maxLayer = Math.max(0, ...layerOf.values());
    const layers = Array.from({ length: maxLayer + 1 }, () => []);
    for (const s of steps) {
      layers[layerOf.get(s.id) || 0].push(s);
    }

    const maxRowWidth = Math.max(
      NODE_W,
      ...layers.map((row) => row.length * NODE_W + Math.max(0, row.length - 1) * COL_GAP)
    );
    const autoWidth = maxRowWidth + PAD_X * 2;
    const autoHeight =
      layers.length * nodeH + Math.max(0, layers.length - 1) * ROW_GAP + PAD_Y * 2;

    const autoPositions = new Map();
    layers.forEach((row, layerIdx) => {
      const rowW = row.length * NODE_W + Math.max(0, row.length - 1) * COL_GAP;
      const startX = (autoWidth - rowW) / 2;
      const y = PAD_Y + layerIdx * (nodeH + ROW_GAP);
      row.forEach((step, colIdx) => {
        autoPositions.set(step.id, {
          x: Math.round(startX + colIdx * (NODE_W + COL_GAP)),
          y: Math.round(y),
          w: NODE_W,
          h: nodeH,
          layer: layerIdx,
          custom: false,
        });
      });
    });

    const positions = new Map();
    const anyCustom = !ignoreCustomCoords && steps.some((s) => hasValidCoord(s));
    if (!anyCustom) {
      for (const [sid, pos] of autoPositions.entries()) {
        positions.set(sid, pos);
      }
    } else {
      // Place nodes that have explicit custom coordinates first
      for (const s of steps) {
        if (hasValidCoord(s)) {
          positions.set(s.id, {
            x: Math.round(s.x),
            y: Math.round(s.y),
            w: NODE_W,
            h: nodeH,
            layer: layerOf.get(s.id) || 0,
            custom: true,
          });
        }
      }
      // Place any newly added / unpositioned nodes neatly below parents without overlapping
      const collides = (cx, cy) => {
        for (const p of positions.values()) {
          if (Math.abs(cx - p.x) < NODE_W - 12 && Math.abs(cy - p.y) < nodeH - 12) {
            return true;
          }
        }
        return false;
      };
      for (const s of steps) {
        if (positions.has(s.id)) continue;
        const autoP = autoPositions.get(s.id);
        let cx = autoP ? autoP.x : PAD_X;
        let cy = autoP ? autoP.y : PAD_Y;
        const parentPos = (Array.isArray(s.needs) ? s.needs : [])
          .map((d) => positions.get(d))
          .filter(Boolean);
        if (parentPos.length > 0) {
          cx = Math.round(parentPos.reduce((acc, p) => acc + p.x, 0) / parentPos.length);
          cy = Math.round(Math.max(...parentPos.map((p) => p.y + p.h)) + ROW_GAP);
        }
        let guard = 0;
        while (collides(cx, cy) && guard < 20) {
          cx += NODE_W + COL_GAP;
          guard += 1;
        }
        positions.set(s.id, {
          x: cx,
          y: cy,
          w: NODE_W,
          h: nodeH,
          layer: layerOf.get(s.id) || 0,
          custom: false,
        });
      }
    }

    const bounds = computeBounds(positions);
    const totalWidth = Math.max(autoWidth, bounds.maxX - Math.min(0, bounds.minX) + PAD_X);
    const totalHeight = Math.max(autoHeight, bounds.maxY - Math.min(0, bounds.minY) + PAD_Y);

    const edges = [];
    for (const s of steps) {
      const needs = Array.isArray(s.needs) ? s.needs : [];
      for (const dep of needs) {
        if (positions.has(dep) && positions.has(s.id)) {
          edges.push({
            from: dep,
            to: s.id,
            when: s.when || null,
            conditional: Boolean(s.when && String(s.when).trim()),
          });
        }
      }
    }

    return {
      positions,
      edges,
      bounds,
      totalWidth,
      totalHeight,
      layers,
      hasCycle,
      hasCustomCoords: anyCustom,
    };
  }

  class DagCanvas {
    constructor({
      viewportEl,
      worldEl,
      edgesEl,
      nodesEl,
      emptyEl,
      zoomLabelEl,
      onSelectStep,
      onSelectConditionEdge,
      onSelectEdge,
      onNodeDragEnd,
      onConnectEdge,
      onConnectRejected,
      onInputPortDragAttempt,
      onDeleteEdge,
    }) {
      this.viewportEl = viewportEl;
      this.worldEl = worldEl;
      this.edgesEl = edgesEl;
      this.nodesEl = nodesEl;
      this.emptyEl = emptyEl;
      this.zoomLabelEl = zoomLabelEl;
      this.onSelectStep = onSelectStep;
      this.onSelectConditionEdge = onSelectConditionEdge || null;
      this.onSelectEdge = onSelectEdge || null;
      this.onNodeDragEnd = onNodeDragEnd || null;
      this.onConnectEdge = onConnectEdge || null;
      this.onConnectRejected = onConnectRejected || null;
      this.onInputPortDragAttempt = onInputPortDragAttempt || null;
      this.onDeleteEdge = onDeleteEdge || null;

      this.tx = 0;
      this.ty = 0;
      this.scale = 1;
      this.userTransformed = false;
      this._lastViewportSize = null;
      this._resizeTimer = null;
      this._resizeObserver = null;
      this.layout = null;
      this.currentSteps = [];
      this.renderSteps = [];
      this.isEditMode = true;
      this.canEditTopology = true;
      this.reviewMode = false;
      this.dragLocked = false;
      this.diffMap = null;
      this.selectedStepId = null;
      this.selectedEdge = null;
      this.runStepMap = null;
      this.cardEls = new Map();
      this.measuredHeights = new Map();
      this.wirePreviewLayer = null;

      // Unified Pointer Events state:
      // - empty canvas drag -> pan
      // - 2-finger pinch -> zoom
      // - edit mode node drag -> move node smoothly (1 undo entry on pointerup)
      // - edit mode output port drag -> interactive Bezier wire with real-time cycle check
      // - run mode node drag > threshold -> pan canvas
      this.activePointers = new Map();
      this.isPanning = false;
      this.panPointerId = null;
      this.panStart = null;
      this.panMoved = false;
      this.pendingNodePan = null;
      this.nodeDrag = null;
      this.wiring = null;
      this.suppressNextNodeClick = false;
      this.pinchStartDist = null;
      this.pinchStartScale = 1;

      this._bindInteractions();
      this._bindResizeObserver();
    }

    _clampViewportToBounds(rect) {
      if (!this.layout || !rect || rect.width <= 0 || rect.height <= 0) return;
      const bounds = computeBounds(this.layout.positions, this.measuredHeights);
      const minLeft = bounds.minX * this.scale + this.tx;
      const maxRight = bounds.maxX * this.scale + this.tx;
      const minTop = bounds.minY * this.scale + this.ty;
      const maxBottom = bounds.maxY * this.scale + this.ty;
      const margin = 64;
      let changed = false;
      if (maxRight < margin) {
        this.tx += margin - maxRight;
        changed = true;
      } else if (minLeft > rect.width - margin) {
        this.tx -= minLeft - (rect.width - margin);
        changed = true;
      }
      if (maxBottom < margin) {
        this.ty += margin - maxBottom;
        changed = true;
      } else if (minTop > rect.height - margin) {
        this.ty -= minTop - (rect.height - margin);
        changed = true;
      }
      if (changed) this._applyTransform();
    }

    _handleViewportResize() {
      if (!this.layout || !this.viewportEl) return;
      const rect = this.viewportEl.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const prev = this._lastViewportSize;
      if (prev && Math.abs(prev.w - rect.width) < 4 && Math.abs(prev.h - rect.height) < 4) {
        return;
      }
      this._lastViewportSize = { w: rect.width, h: rect.height };
      if (!this.userTransformed) {
        this.fitToView();
      } else {
        this._clampViewportToBounds(rect);
      }
    }

    _bindResizeObserver() {
      const schedule = () => {
        clearTimeout(this._resizeTimer);
        this._resizeTimer = setTimeout(() => this._handleViewportResize(), 110);
      };
      if (typeof ResizeObserver !== "undefined" && this.viewportEl) {
        this._resizeObserver = new ResizeObserver(schedule);
        this._resizeObserver.observe(this.viewportEl);
      }
      if (typeof window !== "undefined") {
        window.addEventListener("resize", schedule);
      }
    }

    _clientToWorld(clientX, clientY) {
      const rect = this.viewportEl.getBoundingClientRect();
      return {
        x: (clientX - rect.left - this.tx) / this.scale,
        y: (clientY - rect.top - this.ty) / this.scale,
      };
    }

    _getPortWorldPos(stepId, side) {
      if (!this.layout) return null;
      const pos = this.layout.positions.get(stepId);
      if (!pos) return null;
      const h = this.measuredHeights.get(stepId) || pos.h;
      if (side === "top") return { x: pos.x + pos.w / 2, y: pos.y };
      if (side === "bottom") return { x: pos.x + pos.w / 2, y: pos.y + h };
      if (side === "left") return { x: pos.x, y: pos.y + h / 2 };
      if (side === "right") return { x: pos.x + pos.w, y: pos.y + h / 2 };
      return { x: pos.x + pos.w / 2, y: pos.y + h / 2 };
    }

    _findWireTarget(worldX, worldY) {
      if (!this.layout) return null;
      let bestPortMatch = null;
      let bestPortDist = Infinity;

      // 1. Prefer direct snap to any node's input port (top or left)
      for (const [sid, pos] of this.layout.positions.entries()) {
        const h = this.measuredHeights.get(sid) || pos.h;
        const ports = [
          { side: "top", x: pos.x + pos.w / 2, y: pos.y },
          { side: "left", x: pos.x, y: pos.y + h / 2 },
        ];
        for (const pt of ports) {
          const d = Math.hypot(worldX - pt.x, worldY - pt.y);
          if (d <= PORT_SNAP_RADIUS_PX && d < bestPortDist) {
            bestPortDist = d;
            bestPortMatch = { stepId: sid, side: pt.side, x: pt.x, y: pt.y };
          }
        }
      }
      if (bestPortMatch) return bestPortMatch;

      // 2. Otherwise check if cursor is inside a node card bounding box (generous drop target)
      for (const [sid, pos] of this.layout.positions.entries()) {
        const h = this.measuredHeights.get(sid) || pos.h;
        if (
          worldX >= pos.x - CARD_HIT_PADDING_PX &&
          worldX <= pos.x + pos.w + CARD_HIT_PADDING_PX &&
          worldY >= pos.y - CARD_HIT_PADDING_PX &&
          worldY <= pos.y + h + CARD_HIT_PADDING_PX
        ) {
          const topPt = { side: "top", x: pos.x + pos.w / 2, y: pos.y };
          const leftPt = { side: "left", x: pos.x, y: pos.y + h / 2 };
          const dTop = Math.hypot(worldX - topPt.x, worldY - topPt.y);
          const dLeft = Math.hypot(worldX - leftPt.x, worldY - leftPt.y);
          const chosen = dLeft < dTop ? leftPt : topPt;
          return { stepId: sid, side: chosen.side, x: chosen.x, y: chosen.y };
        }
      }
      return null;
    }

    _clearWiringHighlights() {
      this.viewportEl.classList.remove("wiring-active");
      for (const card of this.cardEls.values()) {
        card.classList.remove("wire-target-valid", "wire-target-invalid", "wire-source");
      }
      this.nodesEl.querySelectorAll(".dag-port.port-active").forEach((p) => {
        p.classList.remove("port-active");
      });
      if (this.wirePreviewLayer) {
        this.wirePreviewLayer.replaceChildren();
      }
    }

    _updateWirePreview() {
      if (!this.wiring || !this.wirePreviewLayer) return;
      const w = this.wiring;
      this.wirePreviewLayer.replaceChildren();

      for (const [sid, card] of this.cardEls.entries()) {
        card.classList.remove("wire-target-valid", "wire-target-invalid");
        card.classList.toggle("wire-source", sid === w.fromId);
      }

      const target = this._findWireTarget(w.curWorldX, w.curWorldY);
      w.hoverTarget = target;
      let endX = w.curWorldX;
      let endY = w.curWorldY;
      let toSide = null;
      let statusCls = "neutral";
      let marker = "url(#dag-arrow-preview)";
      let hintText = "";

      if (target) {
        const check = canAddEdge(this.currentSteps, w.fromId, target.stepId);
        w.check = check;
        endX = target.x;
        endY = target.y;
        toSide = target.side;
        const targetCard = this.cardEls.get(target.stepId);
        if (check.ok) {
          statusCls = "valid";
          marker = "url(#dag-arrow-valid)";
          hintText = `+ 添加依赖：${w.fromId} → ${target.stepId}`;
          if (targetCard) targetCard.classList.add("wire-target-valid");
        } else {
          statusCls = "invalid";
          marker = "url(#dag-arrow-invalid)";
          hintText = `✕ ${check.reason}`;
          if (targetCard) targetCard.classList.add("wire-target-invalid");
        }
      } else {
        w.check = null;
      }

      const geom = computePreviewBezier(w.startX, w.startY, endX, endY, w.fromSide, toSide);
      this.wirePreviewLayer.appendChild(
        svgEl("path", {
          d: geom.d,
          class: `dag-edge-preview ${statusCls}`,
          "marker-end": marker,
        })
      );

      if (hintText) {
        const approxW = Math.min(340, Math.max(120, estimateTextWidth(hintText) + 24));
        const pillX = geom.mx;
        const pillY = geom.my - 18;
        const g = svgEl("g", { class: `dag-wire-hint ${statusCls}` });
        g.appendChild(
          svgEl("rect", {
            x: pillX - approxW / 2,
            y: pillY - 12,
            width: approxW,
            height: 24,
            rx: 12,
            class: "dag-wire-hint-bg",
          })
        );
        const txt = svgEl("text", {
          x: pillX,
          y: pillY + 4,
          "text-anchor": "middle",
          class: "dag-wire-hint-text",
        });
        txt.textContent = hintText;
        g.appendChild(txt);
        this.wirePreviewLayer.appendChild(g);
      }
    }

    cancelWiring() {
      if (!this.wiring) return;
      this.wiring = null;
      this._clearWiringHighlights();
    }

    _bindInteractions() {
      const vp = this.viewportEl;

      vp.addEventListener("pointerdown", (ev) => {
        if (ev.pointerType === "mouse" && ev.button !== 0) return;
        if (
          ev.target.closest(".dag-edge-pill") ||
          ev.target.closest(".dag-edge-delete-btn") ||
          ev.target.closest(".dag-edge-hit")
        ) {
          return;
        }

        this.activePointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });

        // 2-finger pinch zoom overrides single-pointer drag/wire/pan
        if (this.activePointers.size === 2) {
          this.pendingNodePan = null;
          if (this.nodeDrag) {
            this.nodeDrag.cardEl.classList.remove("dragging");
            vp.classList.remove("node-dragging");
            this.nodeDrag = null;
          }
          this.cancelWiring();
          this.isPanning = false;
          this.panPointerId = null;
          vp.classList.remove("panning");
          const pts = Array.from(this.activePointers.values());
          this.pinchStartDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) || 1;
          this.pinchStartScale = this.scale;
          try {
            vp.setPointerCapture(ev.pointerId);
          } catch (_) {
            /* ignore */
          }
          return;
        }

        // 1. Edit mode (unlocked): Output port drag -> interactive edge wiring
        const portEl = ev.target.closest(".dag-port");
        if (portEl && this.canEditTopology && this.activePointers.size === 1) {
          ev.stopPropagation();
          const role = portEl.dataset.portRole;
          const stepId = portEl.dataset.stepId;
          const side = portEl.dataset.portSide || "bottom";
          if (role === "out" && stepId) {
            const startPt = this._getPortWorldPos(stepId, side);
            if (startPt) {
              this.wiring = {
                pointerId: ev.pointerId,
                fromId: stepId,
                fromSide: side,
                startX: startPt.x,
                startY: startPt.y,
                curWorldX: startPt.x,
                curWorldY: startPt.y,
                hoverTarget: null,
                check: null,
              };
              vp.classList.add("wiring-active");
              portEl.classList.add("port-active");
              try {
                vp.setPointerCapture(ev.pointerId);
              } catch (_) {
                /* ignore */
              }
              this._updateWirePreview();
            }
          } else if (role === "in" && stepId) {
            portEl.classList.add("port-in-blocked");
            setTimeout(() => portEl.classList.remove("port-in-blocked"), 420);
            if (this.onInputPortDragAttempt) {
              this.onInputPortDragAttempt(stepId, side);
            }
          }
          return;
        }

        // 2. Pointer down on a node card
        const nodeEl = ev.target.closest(".dag-node");
        if (nodeEl && this.activePointers.size === 1) {
          const stepId = nodeEl.dataset.stepId;
          if (
            this.canEditTopology &&
            !nodeEl.classList.contains("diff-removed") &&
            stepId &&
            this.layout &&
            this.layout.positions.has(stepId)
          ) {
            const pos = this.layout.positions.get(stepId);
            this.nodeDrag = {
              pointerId: ev.pointerId,
              stepId,
              cardEl: nodeEl,
              startClientX: ev.clientX,
              startClientY: ev.clientY,
              origX: pos.x,
              origY: pos.y,
              curX: pos.x,
              curY: pos.y,
              moved: false,
            };
          } else {
            // Run mode: defer panning until pointer moves beyond threshold so taps still select cleanly
            this.pendingNodePan = {
              pointerId: ev.pointerId,
              startX: ev.clientX,
              startY: ev.clientY,
            };
          }
          return;
        }

        // 3. Pointer down on empty canvas -> pan
        try {
          vp.setPointerCapture(ev.pointerId);
        } catch (_) {
          /* ignore synthetic events without active pointer */
        }

        if (this.activePointers.size === 1) {
          this.isPanning = true;
          this.panPointerId = ev.pointerId;
          this.panMoved = false;
          vp.classList.add("panning");
          this.panStart = {
            x: ev.clientX - this.tx,
            y: ev.clientY - this.ty,
            clientX: ev.clientX,
            clientY: ev.clientY,
          };
        }
      });

      vp.addEventListener("pointermove", (ev) => {
        if (!this.activePointers.has(ev.pointerId)) return;
        this.activePointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });

        // 2-finger pinch zoom
        if (this.activePointers.size === 2 && this.pinchStartDist) {
          const pts = Array.from(this.activePointers.values());
          const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
          const rect = vp.getBoundingClientRect();
          const cx = (pts[0].x + pts[1].x) / 2 - rect.left;
          const cy = (pts[0].y + pts[1].y) / 2 - rect.top;
          const nextScale = this.pinchStartScale * (dist / this.pinchStartDist);
          this.zoomAt(nextScale, cx, cy);
          return;
        }

        // Active edge wiring
        if (this.wiring && ev.pointerId === this.wiring.pointerId) {
          const worldPt = this._clientToWorld(ev.clientX, ev.clientY);
          this.wiring.curWorldX = worldPt.x;
          this.wiring.curWorldY = worldPt.y;
          this._updateWirePreview();
          return;
        }

        // Edit mode node dragging
        if (this.nodeDrag && ev.pointerId === this.nodeDrag.pointerId) {
          const nd = this.nodeDrag;
          if (!nd.moved) {
            const dist = Math.hypot(ev.clientX - nd.startClientX, ev.clientY - nd.startClientY);
            if (dist <= NODE_DRAG_THRESHOLD_PX) return;
            nd.moved = true;
            this.suppressNextNodeClick = true;
            nd.cardEl.classList.add("dragging");
            vp.classList.add("node-dragging");
            try {
              vp.setPointerCapture(ev.pointerId);
            } catch (_) {
              /* ignore */
            }
          }
          const dx = (ev.clientX - nd.startClientX) / this.scale;
          const dy = (ev.clientY - nd.startClientY) / this.scale;
          const nextX = Math.round(nd.origX + dx);
          const nextY = Math.round(nd.origY + dy);
          if (nextX !== nd.curX || nextY !== nd.curY) {
            nd.curX = nextX;
            nd.curY = nextY;
            nd.cardEl.style.left = `${nextX}px`;
            nd.cardEl.style.top = `${nextY}px`;
            if (this.layout && this.layout.positions.has(nd.stepId)) {
              const pos = this.layout.positions.get(nd.stepId);
              pos.x = nextX;
              pos.y = nextY;
              pos.custom = true;
              this.layout.bounds = computeBounds(this.layout.positions, this.measuredHeights);
              this._renderEdges(this.layout, {
                selectedStepId: this.selectedStepId,
                selectedEdge: this.selectedEdge,
                runStepMap: this.runStepMap,
                measuredHeights: this.measuredHeights,
              });
            }
          }
          return;
        }

        // Run mode deferred node-pan
        if (this.pendingNodePan && ev.pointerId === this.pendingNodePan.pointerId) {
          const dist = Math.hypot(
            ev.clientX - this.pendingNodePan.startX,
            ev.clientY - this.pendingNodePan.startY
          );
          if (dist > NODE_DRAG_THRESHOLD_PX) {
            this.isPanning = true;
            this.panPointerId = ev.pointerId;
            this.panMoved = true;
            this.panStart = {
              x: this.pendingNodePan.startX - this.tx,
              y: this.pendingNodePan.startY - this.ty,
              clientX: this.pendingNodePan.startX,
              clientY: this.pendingNodePan.startY,
            };
            this.pendingNodePan = null;
            this.suppressNextNodeClick = true;
            vp.classList.add("panning");
            try {
              vp.setPointerCapture(ev.pointerId);
            } catch (_) {
              /* ignore */
            }
          } else {
            return;
          }
        }

        // Canvas panning
        if (this.isPanning && ev.pointerId === this.panPointerId && this.panStart) {
          if (
            !this.panMoved &&
            Math.hypot(ev.clientX - this.panStart.clientX, ev.clientY - this.panStart.clientY) > 4
          ) {
            this.panMoved = true;
          }
          if (this.panMoved) this.userTransformed = true;
          this.tx = ev.clientX - this.panStart.x;
          this.ty = ev.clientY - this.panStart.y;
          this._applyTransform();
        }
      });

      const endPointer = (ev) => {
        const isCancel = ev.type === "pointercancel";
        this.activePointers.delete(ev.pointerId);

        // Complete or cancel edge wiring
        if (this.wiring && ev.pointerId === this.wiring.pointerId) {
          const w = this.wiring;
          this.wiring = null;
          this._clearWiringHighlights();
          if (!isCancel && w.hoverTarget) {
            const check = canAddEdge(this.currentSteps, w.fromId, w.hoverTarget.stepId);
            if (check.ok) {
              if (this.onConnectEdge) this.onConnectEdge(w.fromId, w.hoverTarget.stepId);
            } else if (this.onConnectRejected) {
              this.onConnectRejected(w.fromId, w.hoverTarget.stepId, check);
            }
          }
          return;
        }

        // Complete or cancel node dragging
        if (this.nodeDrag && ev.pointerId === this.nodeDrag.pointerId) {
          const nd = this.nodeDrag;
          this.nodeDrag = null;
          nd.cardEl.classList.remove("dragging");
          vp.classList.remove("node-dragging");
          if (nd.moved) {
            setTimeout(() => {
              this.suppressNextNodeClick = false;
            }, 40);
            if (isCancel) {
              // Restore visual position on cancel
              nd.cardEl.style.left = `${nd.origX}px`;
              nd.cardEl.style.top = `${nd.origY}px`;
              if (this.layout && this.layout.positions.has(nd.stepId)) {
                const pos = this.layout.positions.get(nd.stepId);
                pos.x = nd.origX;
                pos.y = nd.origY;
                this._renderEdges(this.layout, {
                  selectedStepId: this.selectedStepId,
                  selectedEdge: this.selectedEdge,
                  runStepMap: this.runStepMap,
                  measuredHeights: this.measuredHeights,
                });
              }
            } else if (nd.curX !== nd.origX || nd.curY !== nd.origY) {
              if (this.onNodeDragEnd) {
                this.onNodeDragEnd(
                  nd.stepId,
                  { x: nd.curX, y: nd.curY },
                  { x: nd.origX, y: nd.origY }
                );
              }
            }
          }
          return;
        }

        if (this.pendingNodePan && ev.pointerId === this.pendingNodePan.pointerId) {
          this.pendingNodePan = null;
        }

        if (ev.pointerId === this.panPointerId) {
          const wasClickOnEmpty = !isCancel && !this.panMoved;
          this.isPanning = false;
          this.panPointerId = null;
          this.panStart = null;
          this.panMoved = false;
          vp.classList.remove("panning");
          if (this.suppressNextNodeClick) {
            setTimeout(() => {
              this.suppressNextNodeClick = false;
            }, 40);
          }
          // Clicking empty canvas clears selected edge
          if (wasClickOnEmpty && this.selectedEdge && this.onSelectEdge) {
            this.onSelectEdge(null);
          }
        }

        if (this.activePointers.size < 2) {
          this.pinchStartDist = null;
        }
        if (this.activePointers.size === 1) {
          const [remId, remPt] = Array.from(this.activePointers.entries())[0];
          this.isPanning = true;
          this.panPointerId = remId;
          this.panMoved = true;
          this.panStart = {
            x: remPt.x - this.tx,
            y: remPt.y - this.ty,
            clientX: remPt.x,
            clientY: remPt.y,
          };
        }
      };

      vp.addEventListener("pointerup", endPointer);
      vp.addEventListener("pointercancel", endPointer);

      // Double-click empty canvas fits DAG to view
      vp.addEventListener("dblclick", (ev) => {
        if (
          ev.target.closest(".dag-node") ||
          ev.target.closest(".dag-edge-pill") ||
          ev.target.closest(".dag-edge-delete-btn") ||
          ev.target.closest(".dag-edge-hit")
        ) {
          return;
        }
        this.fitToView();
      });

      vp.addEventListener(
        "wheel",
        (ev) => {
          ev.preventDefault();
          const rect = vp.getBoundingClientRect();
          const cx = ev.clientX - rect.left;
          const cy = ev.clientY - rect.top;
          const clampedY = Math.max(-120, Math.min(120, ev.deltaY));

          if (ev.ctrlKey || ev.metaKey) {
            const factor = Math.exp(-clampedY * 0.004);
            this.zoomAt(this.scale * factor, cx, cy);
            return;
          }

          const isPixelTrackpad =
            ev.deltaMode === 0 && (Math.abs(ev.deltaX) > 0 || Math.abs(ev.deltaY) < 40);
          if (isPixelTrackpad) {
            this.userTransformed = true;
            this.tx -= ev.deltaX;
            this.ty -= ev.deltaY;
            this._applyTransform();
            return;
          }

          const factor = Math.exp(-clampedY * 0.002);
          this.zoomAt(this.scale * factor, cx, cy);
        },
        { passive: false }
      );
    }

    _applyTransform() {
      this.worldEl.style.transform = `translate(${Math.round(this.tx)}px, ${Math.round(this.ty)}px) scale(${this.scale})`;
      if (this.zoomLabelEl) {
        this.zoomLabelEl.textContent = `${Math.round(this.scale * 100)}%`;
      }
    }

    zoomAt(nextScale, cx, cy) {
      this.userTransformed = true;
      const clamped = Math.max(0.3, Math.min(1.8, nextScale));
      const ratio = clamped / this.scale;
      this.tx = cx - (cx - this.tx) * ratio;
      this.ty = cy - (cy - this.ty) * ratio;
      this.scale = clamped;
      this._applyTransform();
    }

    zoomStep(delta) {
      const rect = this.viewportEl.getBoundingClientRect();
      this.zoomAt(this.scale + delta, rect.width / 2, rect.height / 2);
    }

    fitToView() {
      if (!this.layout) return;
      const rect = this.viewportEl.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      this._lastViewportSize = { w: rect.width, h: rect.height };
      this.userTransformed = false;
      const bounds = computeBounds(this.layout.positions, this.measuredHeights);
      const winW =
        typeof window !== "undefined" && typeof window.innerWidth === "number"
          ? window.innerWidth
          : null;
      const isMobile = isMobileCanvasViewport(rect.width, winW);
      let focusPos = null;
      if (isMobile) {
        if (this.selectedStepId && this.layout.positions.has(this.selectedStepId)) {
          focusPos = this.layout.positions.get(this.selectedStepId);
        } else if (this.layout.layers && this.layout.layers[0] && this.layout.layers[0][0]) {
          focusPos = this.layout.positions.get(this.layout.layers[0][0].id) || null;
        }
      }
      const fit = computeFitViewport(bounds, rect, { focusPos, isMobile });
      this.scale = fit.scale;
      this.tx = fit.tx;
      this.ty = fit.ty;
      this._applyTransform();
    }

    focusStep(stepId) {
      if (!this.layout || !stepId || !this.layout.positions.has(stepId)) return false;
      const rect = this.viewportEl.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      const pos = this.layout.positions.get(stepId);
      const h = this.measuredHeights.get(stepId) || pos.h;
      const nextScale = Math.max(this.scale, 0.85);
      this.scale = Math.min(1.2, nextScale);
      this.tx = rect.width / 2 - (pos.x + pos.w / 2) * this.scale;
      this.ty = (rect.height - 48) / 2 - (pos.y + h / 2) * this.scale;
      this.userTransformed = true;
      this._applyTransform();
      const card = this.cardEls.get(stepId);
      if (card) {
        card.classList.remove("focus-pulse");
        void card.offsetWidth;
        card.classList.add("focus-pulse");
        setTimeout(() => card.classList.remove("focus-pulse"), 900);
      }
      return true;
    }

    _appendMarker(defs, id, fillColor) {
      const mk = svgEl("marker", {
        id,
        viewBox: "0 0 10 10",
        refX: "8.5",
        refY: "5",
        markerWidth: "6",
        markerHeight: "6",
        orient: "auto-start-reverse",
      });
      mk.appendChild(svgEl("path", { d: "M 0 1.5 L 9 5 L 0 8.5 z", fill: fillColor }));
      defs.appendChild(mk);
    }

    _renderEdges(layout, { selectedStepId, selectedEdge = null, runStepMap, measuredHeights }) {
      this.edgesEl.replaceChildren();
      const defs = svgEl("defs");
      this._appendMarker(defs, "dag-arrow", "var(--collie-line-2)");
      this._appendMarker(defs, "dag-arrow-cond", "var(--collie-attn)");
      this._appendMarker(defs, "dag-arrow-done", "var(--collie-ok)");
      this._appendMarker(defs, "dag-arrow-selected", "var(--collie-info)");
      this._appendMarker(defs, "dag-arrow-preview", "var(--collie-accent)");
      this._appendMarker(defs, "dag-arrow-valid", "var(--collie-ok)");
      this._appendMarker(defs, "dag-arrow-invalid", "var(--collie-danger)");
      this._appendMarker(defs, "dag-arrow-reopen", "var(--collie-reopen)");
      this.edgesEl.appendChild(defs);

      const isEdit = Boolean(this.canEditTopology);
      const edgeGeoms = new Map();

      // Group incoming conditional edges per target so fan-in renders the condition pill only once
      const condEdgesByTarget = new Map();
      for (const edge of layout.edges) {
        if (edge.conditional && edge.when) {
          if (!condEdgesByTarget.has(edge.to)) condEdgesByTarget.set(edge.to, []);
          condEdgesByTarget.get(edge.to).push(edge);
        }
      }

      for (const edge of layout.edges) {
        const a = layout.positions.get(edge.from);
        const b = layout.positions.get(edge.to);
        if (!a || !b) continue;
        const fromH = (measuredHeights && measuredHeights.get(edge.from)) || a.h;
        const toH = (measuredHeights && measuredHeights.get(edge.to)) || b.h;
        const geom = computeEdgeGeometry(a, b, { fromHeight: fromH, toHeight: toH });
        edgeGeoms.set(`${edge.from}->${edge.to}`, geom);

        const isSelected =
          isEdit &&
          Boolean(selectedEdge) &&
          selectedEdge.from === edge.from &&
          selectedEdge.to === edge.to;

        const cls = ["dag-edge-path"];
        let marker = "url(#dag-arrow)";
        if (edge.conditional) {
          cls.push("conditional");
          marker = "url(#dag-arrow-cond)";
        }
        if (runStepMap) {
          const fromRun = runStepMap.get(edge.from);
          const toRun = runStepMap.get(edge.to);
          if (fromRun && fromRun.status === "completed" && toRun && toRun.status !== "skipped") {
            cls.push("done");
            if (!edge.conditional) marker = "url(#dag-arrow-done)";
          }
        } else if (isSelected) {
          cls.push("edge-selected");
          marker = "url(#dag-arrow-selected)";
        } else if (selectedStepId && (edge.from === selectedStepId || edge.to === selectedStepId)) {
          cls.push("active");
        }

        const g = svgEl("g", {
          class: isSelected ? "dag-edge-group selected" : "dag-edge-group",
          "data-edge-from": edge.from,
          "data-edge-to": edge.to,
        });

        if (isEdit) {
          const hit = svgEl("path", {
            d: geom.d,
            class: "dag-edge-hit",
          });
          const hitTip = svgEl("title");
          hitTip.textContent = `依赖 ${edge.from} → ${edge.to}（点击选中后点 × 或按 Delete 断开）`;
          hit.appendChild(hitTip);
          hit.addEventListener("click", (ev) => {
            ev.stopPropagation();
            if (this.onSelectEdge) {
              this.onSelectEdge({ from: edge.from, to: edge.to });
            }
          });
          g.appendChild(hit);
        }

        g.appendChild(
          svgEl("path", {
            d: geom.d,
            class: cls.join(" "),
            "marker-end": marker,
          })
        );

        this.edgesEl.appendChild(g);
      }

      // Render one semantic, clickable condition pill per conditional target step
      const occupiedPillCenters = [];
      for (const [targetId, edges] of condEdgesByTarget.entries()) {
        const b = layout.positions.get(targetId);
        const midEdge = edges[Math.floor(edges.length / 2)];
        const geom = edgeGeoms.get(`${midEdge.from}->${midEdge.to}`);
        if (!b || !geom) continue;
        const mx = edges.length > 1 ? b.x + b.w / 2 : geom.mx;
        const my = edges.length > 1 ? b.y - 24 : geom.my;
        occupiedPillCenters.push({ targetId, x: mx, y: my });

        const label = formatConditionPill(midEdge.when);
        const approxW = Math.min(300, Math.max(112, estimateTextWidth(label) + 22));
        const g = svgEl("g", {
          class: "dag-edge-pill",
          role: "button",
          tabindex: "0",
          "data-target-step": targetId,
          "aria-label": `${label}（${midEdge.when}）`,
        });
        g.appendChild(
          svgEl("rect", {
            x: mx - approxW / 2,
            y: my - 11.5,
            width: approxW,
            height: 23,
            rx: 11.5,
            class: "dag-edge-label-bg",
          })
        );
        const txt = svgEl("text", {
          x: mx,
          y: my + 3.5,
          "text-anchor": "middle",
          class: "dag-edge-label-text",
        });
        txt.textContent = label;
        g.appendChild(txt);
        const title = svgEl("title");
        title.textContent = `点击查看或编辑条件：${midEdge.when}`;
        g.appendChild(title);

        const activatePill = (ev) => {
          ev.stopPropagation();
          if (this.onSelectConditionEdge) {
            this.onSelectConditionEdge(targetId, midEdge);
          } else if (this.onSelectStep) {
            this.onSelectStep(targetId);
          }
        };
        g.addEventListener("click", activatePill);
        g.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            activatePill(ev);
          }
        });
        this.edgesEl.appendChild(g);
      }

      // Render disconnect button at midpoint of selected edge (edit mode only)
      if (isEdit && selectedEdge && selectedEdge.from && selectedEdge.to) {
        const geom = edgeGeoms.get(`${selectedEdge.from}->${selectedEdge.to}`);
        if (geom) {
          let bx = geom.mx;
          let by = geom.my;
          const overlapsPill = occupiedPillCenters.some(
            (p) => Math.hypot(p.x - bx, p.y - by) < 28
          );
          if (overlapsPill) {
            bx = geom.earlyX;
            by = geom.earlyY;
          }
          const delBtn = svgEl("g", {
            class: "dag-edge-delete-btn",
            role: "button",
            tabindex: "0",
            "data-edge-from": selectedEdge.from,
            "data-edge-to": selectedEdge.to,
            "aria-label": `断开依赖 ${selectedEdge.from} → ${selectedEdge.to}`,
          });
          delBtn.appendChild(
            svgEl("circle", {
              cx: bx,
              cy: by,
              r: 12,
              class: "dag-edge-delete-bg",
            })
          );
          delBtn.appendChild(
            svgEl("path", {
              d: `M ${bx - 4} ${by - 4} L ${bx + 4} ${by + 4} M ${bx + 4} ${by - 4} L ${bx - 4} ${by + 4}`,
              class: "dag-edge-delete-icon",
            })
          );
          const tip = svgEl("title");
          tip.textContent = `断开依赖 ${selectedEdge.from} → ${selectedEdge.to}（或按 Delete / Backspace）`;
          delBtn.appendChild(tip);

          const triggerDelete = (ev) => {
            ev.stopPropagation();
            if (this.onDeleteEdge) {
              this.onDeleteEdge(selectedEdge.from, selectedEdge.to);
            }
          };
          delBtn.addEventListener("click", triggerDelete);
          delBtn.addEventListener("keydown", (ev) => {
            if (ev.key === "Enter" || ev.key === " " || ev.key === "Delete" || ev.key === "Backspace") {
              ev.preventDefault();
              triggerDelete(ev);
            }
          });
          this.edgesEl.appendChild(delBtn);
        }
      }

      // Render dashed back-edge arcs for bounded `reopen_on` self-healing loops
      const reopenSteps = (this.renderSteps || []).filter(
        (s) =>
          s &&
          s.reopen_on &&
          s.reopen_on.target &&
          layout.positions.has(s.id) &&
          layout.positions.has(s.reopen_on.target)
      );
      if (reopenSteps.length > 0) {
        const boundsNow = computeBounds(layout.positions, measuredHeights);
        reopenSteps.forEach((step, idx) => {
          const fromPos = layout.positions.get(step.id);
          const toPos = layout.positions.get(step.reopen_on.target);
          const fromH = (measuredHeights && measuredHeights.get(step.id)) || fromPos.h;
          const toH = (measuredHeights && measuredHeights.get(step.reopen_on.target)) || toPos.h;
          const backGeom = computeReopenBackEdgeGeometry(fromPos, toPos, {
            fromHeight: fromH,
            toHeight: toH,
            laneIndex: idx,
            outerRightX: boundsNow.maxX,
          });
          const runInfo = runStepMap ? runStepMap.get(step.id) : null;
          const maxLoops = Number(step.reopen_on.max_loops) || 1;
          const loopCount = runInfo && typeof runInfo.loop_count === "number" ? runInfo.loop_count : 0;
          const loopLabel =
            runInfo && loopCount > 0
              ? `↺ 返工 ${loopCount}/${maxLoops} 轮`
              : `↺ 返工最多 ${maxLoops} 轮`;

          const rg = svgEl("g", {
            class: "dag-reopen-edge-group",
            "data-reopen-from": step.id,
            "data-reopen-to": step.reopen_on.target,
          });
          rg.appendChild(
            svgEl("path", {
              d: backGeom.d,
              class: `dag-edge-path reopen-back${loopCount > 0 ? " reopen-active" : ""}`,
              "marker-end": "url(#dag-arrow-reopen)",
            })
          );

          const approxW = Math.min(200, Math.max(96, estimateTextWidth(loopLabel) + 20));
          const pillG = svgEl("g", {
            class: "dag-reopen-pill",
            role: "button",
            tabindex: "0",
            "data-step-id": step.id,
            "aria-label": `${step.id} 自动返工至 ${step.reopen_on.target}，${loopLabel}`,
          });
          pillG.appendChild(
            svgEl("rect", {
              x: backGeom.mx - approxW / 2,
              y: backGeom.my - 11.5,
              width: approxW,
              height: 23,
              rx: 11.5,
              class: "dag-reopen-pill-bg",
            })
          );
          const txt = svgEl("text", {
            x: backGeom.mx,
            y: backGeom.my + 3.5,
            "text-anchor": "middle",
            class: "dag-reopen-pill-text",
          });
          txt.textContent = loopLabel;
          pillG.appendChild(txt);
          const tip = svgEl("title");
          tip.textContent = `自动返工循环：${step.id} → ${step.reopen_on.target}（最多 ${maxLoops} 轮，条件：${step.reopen_on.when || ""}）`;
          pillG.appendChild(tip);

          const activateReopenPill = (ev) => {
            ev.stopPropagation();
            if (this.onSelectStep) this.onSelectStep(step.id);
          };
          pillG.addEventListener("click", activateReopenPill);
          pillG.addEventListener("keydown", (ev) => {
            if (ev.key === "Enter" || ev.key === " ") {
              ev.preventDefault();
              activateReopenPill(ev);
            }
          });
          rg.appendChild(pillG);
          this.edgesEl.appendChild(rg);
        });
      }

      // Dedicated top layer for live edge wiring preview
      this.wirePreviewLayer = svgEl("g", { class: "dag-wire-preview-layer" });
      this.edgesEl.appendChild(this.wirePreviewLayer);
    }

    _appendPorts(card, stepId) {
      const specs = [
        { role: "in", side: "top", tip: "输入端口：接收上游依赖连线" },
        { role: "in", side: "left", tip: "输入端口：接收上游依赖连线" },
        { role: "out", side: "bottom", tip: "输出端口：按住拖出连接到下游节点" },
        { role: "out", side: "right", tip: "输出端口：按住拖出连接到下游节点" },
      ];
      for (const spec of specs) {
        const port = el("div", `dag-port dag-port-${spec.role} dag-port-${spec.side}`);
        port.dataset.portRole = spec.role;
        port.dataset.portSide = spec.side;
        port.dataset.stepId = stepId;
        port.title = spec.tip;
        port.setAttribute("aria-label", `${stepId} ${spec.tip}`);
        port.addEventListener("click", (ev) => ev.stopPropagation());
        card.appendChild(port);
      }
    }

    render({
      steps,
      selectedStepId,
      selectedEdge = null,
      runStepMap = null,
      diffMap = null,
      removedSteps = null,
      reviewMode = false,
      dragLocked = false,
      autoFit = false,
    }) {
      const list = Array.isArray(steps) ? steps : [];
      const activeIds = new Set(list.map((s) => s.id));
      const ghostRemoved = Array.isArray(removedSteps)
        ? removedSteps
            .filter((s) => s && s.id && !activeIds.has(s.id))
            .map((s) => ({ ...s, _diffRemoved: true }))
        : [];
      const renderList = ghostRemoved.length > 0 ? [...list, ...ghostRemoved] : list;

      this.currentSteps = list;
      this.renderSteps = renderList;
      this.isEditMode = !runStepMap;
      this.reviewMode = Boolean(reviewMode);
      this.dragLocked = Boolean(dragLocked);
      this.canEditTopology = Boolean(!runStepMap && !dragLocked);
      this.diffMap = diffMap || null;
      this.selectedStepId = selectedStepId || null;
      this.selectedEdge = this.canEditTopology ? selectedEdge : null;
      this.runStepMap = runStepMap || null;

      this.cancelWiring();
      this.nodesEl.replaceChildren();
      this.edgesEl.replaceChildren();
      this.cardEls.clear();
      this.measuredHeights.clear();
      this.viewportEl.classList.toggle("edit-mode", this.canEditTopology);
      this.viewportEl.classList.toggle("review-mode", this.reviewMode);
      this.viewportEl.classList.toggle("drag-locked", this.dragLocked);

      if (renderList.length === 0) {
        this.layout = null;
        this.emptyEl.classList.remove("hidden");
        return;
      }
      this.emptyEl.classList.add("hidden");

      const layout = computeLayeredPositions(renderList, { isRunMode: Boolean(runStepMap) });
      this.layout = layout;
      this.worldEl.style.width = `${layout.totalWidth}px`;
      this.worldEl.style.height = `${layout.totalHeight}px`;
      this.edgesEl.setAttribute("width", String(layout.totalWidth));
      this.edgesEl.setAttribute("height", String(layout.totalHeight));

      // Render nodes first so we can measure actual card heights for crisp edge connections
      for (const step of renderList) {
        const pos = layout.positions.get(step.id);
        if (!pos) continue;
        const runInfo = runStepMap ? runStepMap.get(step.id) : null;
        const isGate = step.type === "gate";
        const typeMeta = getStepTypeMeta(step.type);
        const diffEntry = step._diffRemoved
          ? { status: "removed" }
          : this.diffMap && typeof this.diffMap.get === "function"
            ? this.diffMap.get(step.id)
            : null;
        const diffMeta = diffEntry && DIFF_STATUS_META[diffEntry.status];

        const classes = ["dag-node", ...typeMeta.cls.split(" ")];
        if (this.canEditTopology && !step._diffRemoved) classes.push("draggable");
        if (step.id === selectedStepId) classes.push("selected");
        if (diffMeta) classes.push(diffMeta.cls);
        if (runInfo) {
          classes.push(`run-${runInfo.status}`);
        }

        const card = el("div", classes.join(" "));
        card.style.left = `${pos.x}px`;
        card.style.top = `${pos.y}px`;
        card.dataset.stepId = step.id;
        card.dataset.stepType = String(step.type || "auto").toLowerCase();
        if (diffEntry && diffEntry.status) card.dataset.diffStatus = diffEntry.status;
        card.setAttribute("role", "button");
        card.setAttribute("tabindex", "0");

        if (this.canEditTopology && !step._diffRemoved) {
          this._appendPorts(card, step.id);
        }

        const head = el("div", "node-head");
        head.appendChild(el("span", `node-kind kind-${typeMeta.code.toLowerCase()}`, typeMeta.label));

        const headRight = el("div", "node-head-right");
        if (diffMeta) {
          headRight.appendChild(el("span", `node-diff-badge ${diffMeta.cls}`, diffMeta.label));
        }

        if (runInfo) {
          const effectiveStatus =
            runInfo.status === "pending" && runInfo.ready ? "ready" : runInfo.status;
          const sm = STATUS_META[effectiveStatus] || STATUS_META.pending;
          const badge = el("span", `status-pill ${sm.cls}`);
          badge.appendChild(el("span", "dot"));
          badge.appendChild(document.createTextNode(sm.label));
          headRight.appendChild(badge);
        } else {
          const safetyCode = step.safety || "read_only";
          const safetyTag = el(
            "span",
            `node-tag safety-${safetyCode}`,
            SAFETY_SHORT_LABELS[safetyCode] || safetyCode
          );
          safetyTag.title = `安全级别：${SAFETY_SHORT_LABELS[safetyCode] || safetyCode} (${safetyCode})`;
          headRight.appendChild(safetyTag);
        }
        head.appendChild(headRight);
        card.appendChild(head);

        const titleEl = el("div", "node-title", step.title || step.id);
        titleEl.title = step.title || step.id;
        card.appendChild(titleEl);
        card.appendChild(el("div", "node-id", step.id));

        const foot = el("div", "node-foot");
        const tags = el("div", "node-tags");
        const stNorm = String(step.type || "auto").toLowerCase();
        if (isGate) {
          const optCount = Array.isArray(step.options) ? step.options.length : 0;
          tags.appendChild(el("span", "node-tag", `${optCount} 选项`));
        } else if (stNorm === "shell") {
          tags.appendChild(el("span", "node-tag node-tag-zero-token", "0 Token"));
          if (step.parse_json) tags.appendChild(el("span", "node-tag", "JSON"));
          if (step.max_retries > 0) tags.appendChild(el("span", "node-tag", `retry×${step.max_retries}`));
        } else if (stNorm === "http") {
          tags.appendChild(el("span", "node-tag node-tag-zero-token", "0 Token"));
          if (step.method) tags.appendChild(el("span", "node-tag", String(step.method).toUpperCase()));
          if (step.max_retries > 0) tags.appendChild(el("span", "node-tag", `retry×${step.max_retries}`));
        } else {
          if (step.worker_kind) {
            const execTag = step.model
              ? `${step.worker_kind} · ${step.model}`
              : step.worker_kind;
            const wkEl = el("span", "node-tag node-tag-exec", execTag);
            wkEl.title = step.model ? `${step.worker_kind} / ${step.model}` : step.worker_kind;
            tags.appendChild(wkEl);
          }
          const sk = Array.isArray(step.skills) ? step.skills.length : 0;
          if (sk > 0) tags.appendChild(el("span", "node-tag", `${sk} skills`));
          if (step.max_retries > 0) tags.appendChild(el("span", "node-tag", `retry×${step.max_retries}`));
        }
        if (runInfo && step.safety && step.safety !== "read_only") {
          tags.appendChild(
            el("span", `node-tag safety-${step.safety}`, SAFETY_SHORT_LABELS[step.safety] || step.safety)
          );
        }
        if (runInfo && step.reopen_on && step.reopen_on.max_loops) {
          const lc = typeof runInfo.loop_count === "number" ? runInfo.loop_count : 0;
          tags.appendChild(el("span", "node-tag node-tag-loop", `↺ ${lc}/${step.reopen_on.max_loops}`));
        }
        foot.appendChild(tags);

        if (runInfo && runInfo.elapsed_sec !== null && runInfo.elapsed_sec !== undefined) {
          const durText = formatDuration(runInfo.elapsed_sec) + (runInfo.currently_timed_out ? " ⚠" : "");
          const durEl = el("span", "mono node-duration", durText);
          if (runInfo.status === "running" && runInfo.started_at) {
            durEl.dataset.liveElapsedStep = step.id;
            durEl.dataset.startedAt = runInfo.started_at;
            if (runInfo.timeout_sec !== null && runInfo.timeout_sec !== undefined) {
              durEl.dataset.timeoutSec = String(runInfo.timeout_sec);
            }
          }
          foot.appendChild(durEl);
        } else if (step.timeout_sec) {
          foot.appendChild(el("span", "mono muted node-duration", `${step.timeout_sec}s`));
        }
        card.appendChild(foot);

        if (runInfo) {
          let lineText = "";
          if (runInfo.status === "waiting_gate") {
            lineText = "等待人工拍板 → 点击右侧操作";
          } else if (runInfo.choice) {
            lineText = `拍板: ${runInfo.choice}`;
          } else if (runInfo.error) {
            lineText = `错误: ${runInfo.error}`;
          } else if (runInfo.summary) {
            lineText = runInfo.summary;
          }
          if (lineText) {
            const lineEl = el("div", "node-run-line", truncate(lineText, 38));
            lineEl.title = lineText;
            card.appendChild(lineEl);
          }
        }

        const selectHandler = (ev) => {
          ev.stopPropagation();
          if (this.suppressNextNodeClick) return;
          if (this.onSelectStep) this.onSelectStep(step.id);
        };
        card.addEventListener("click", selectHandler);
        card.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            if (this.onSelectStep) this.onSelectStep(step.id);
          }
        });

        this.nodesEl.appendChild(card);
        this.cardEls.set(step.id, card);
      }

      // Measure actual rendered heights to prevent edges clipping inside cards
      for (const [sid, card] of this.cardEls.entries()) {
        const h = card.offsetHeight;
        if (h > 0) this.measuredHeights.set(sid, h);
      }
    // Expand bounds slightly rightward if any reopen_on back-edge arcs exist so fitToView includes them
      const reopenCount = (this.renderSteps || []).filter(
        (s) =>
          s &&
          s.reopen_on &&
          s.reopen_on.target &&
          layout.positions.has(s.id) &&
          layout.positions.has(s.reopen_on.target)
      ).length;
      this.layout.bounds = computeBounds(this.layout.positions, this.measuredHeights);
      if (reopenCount > 0) {
        this.layout.bounds.maxX += 96 + (reopenCount - 1) * 34;
      }
      this._renderEdges(layout, {
        selectedStepId: this.selectedStepId,
        selectedEdge: this.selectedEdge,
        runStepMap,
        measuredHeights: this.measuredHeights,
      });

      if (autoFit) {
        requestAnimationFrame(() => this.fitToView());
      } else {
        this._applyTransform();
      }
    }
  }

  const exported = Object.freeze({
    DagCanvas,
    computeLayeredPositions,
    computeEdgeGeometry,
    computePreviewBezier,
    computeReopenBackEdgeGeometry,
    computeFitViewport,
    isMobileCanvasViewport,
    MOBILE_VIEWPORT_MAX_W,
    MOBILE_WINDOW_MAX_W,
    MOBILE_MIN_READABLE_SCALE,
    hasDirectedPath,
    canAddEdge,
    addDependencyEdge,
    removeDependencyEdge,
    hasValidCoord,
    STATUS_META,
    SAFETY_SHORT_LABELS,
    STEP_TYPE_META,
    DIFF_STATUS_META,
    getStepTypeMeta,
    formatDuration,
    formatConditionPill,
  });

  if (typeof window !== "undefined") {
    window.WorkflowDag = exported;
  }
  if (typeof module !== "undefined" && module.exports) {
    module.exports = exported;
  }
})();

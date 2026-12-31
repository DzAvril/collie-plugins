/* Collie Workflow Runner v0.4.0 — Visual Review Workbench, DAG Editor & Autonomous Run Monitor (CSP-clean). */
"use strict";

(() => {
  const IS_BROWSER = typeof window !== "undefined" && typeof document !== "undefined";
  const dagApi = IS_BROWSER && window.WorkflowDag ? window.WorkflowDag : {};
  const reviewApi = IS_BROWSER && window.WorkflowReview ? window.WorkflowReview : {};
  const DagCanvas = dagApi.DagCanvas;
  const canAddEdgeFn = dagApi.canAddEdge || null;
  const addDependencyEdgeFn = dagApi.addDependencyEdge || null;
  const removeDependencyEdgeFn = dagApi.removeDependencyEdge || null;
  const hasValidCoordFn =
    dagApi.hasValidCoord ||
    ((s) => Boolean(s) && typeof s.x === "number" && typeof s.y === "number" && Number.isFinite(s.x) && Number.isFinite(s.y));
  const STATUS_META = dagApi.STATUS_META || {
    completed: { label: "已完成", cls: "st-completed" },
    running: { label: "运行中", cls: "st-running" },
    waiting_gate: { label: "待拍板", cls: "st-waiting_gate" },
    failed: { label: "失败", cls: "st-failed" },
    skipped: { label: "已跳过", cls: "st-skipped" },
    cancelled: { label: "已取消", cls: "st-cancelled" },
    pending: { label: "待执行", cls: "st-pending" },
    ready: { label: "就绪", cls: "st-running" },
  };
  const formatDuration =
    dagApi.formatDuration ||
    ((sec) => {
      if (sec === null || sec === undefined || Number.isNaN(Number(sec))) return "";
      const n = Math.max(0, Math.round(Number(sec)));
      if (n < 60) return `${n}s`;
      const m = Math.floor(n / 60);
      const s = n % 60;
      return m < 60 ? `${m}m ${s}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
    });

  const SAFETY_LEVELS = ["read_only", "local_write", "prod_write", "external_send"];
  const SAFETY_LABELS = {
    read_only: "只读 (read_only)",
    local_write: "本地写入 (local_write)",
    prod_write: "线上写入 (prod_write)",
    external_send: "外发消息 (external_send)",
  };
  const SAFETY_SHORT = {
    read_only: "只读",
    local_write: "本地写入",
    prod_write: "线上写入",
    external_send: "外发消息",
  };

  const INPUT_TYPES = ["string", "integer", "number", "boolean"];
  const EFFORTS = ["low", "medium", "high"];
  const DEFAULT_FALLBACK_ENGINES = [
    { kind: "claude", label: "Claude Code", installed: true },
    { kind: "codex", label: "Codex", installed: true },
    { kind: "antigravity", label: "Antigravity", installed: true },
  ];
  const MAX_VISIBLE_TOASTS = 2;
  const TERMINAL_RUN_STATUSES = new Set(["completed", "failed", "cancelled"]);
  const REDACTED_EVENT_KEYS = new Set(["claim_id", "provided_claim_id", "request_id"]);
  const LONG_TEXT_INPUT_RE = /(?:summary|description|notes|context|detail|symptom|message|reason)/i;

  const ENUM_VALUE_LABELS = {
    quick: "快速 (quick)",
    standard: "标准 (standard)",
    strict: "严格 (strict)",
    sev1: "SEV1 · 严重故障 (sev1)",
    sev2: "SEV2 · 重要故障 (sev2)",
    sev3: "SEV3 · 一般异常 (sev3)",
    staging: "预发环境 (staging)",
    canary: "灰度环境 (canary)",
    production: "生产环境 (production)",
    prod: "线上环境 (prod)",
    dev: "开发环境 (dev)",
    all: "全面评审 (all)",
    architecture: "架构设计 (architecture)",
    security: "安全边界 (security)",
    performance: "性能扩展 (performance)",
    migration: "迁移兼容 (migration)",
  };

  const RUN_STATUS_LABELS = {
    running: "运行中",
    waiting_gate: "待拍板",
    paused: "已暂停",
    completed: "已完成",
    failed: "失败",
    cancelled: "已取消",
  };

  const EVENT_TYPE_LABELS = {
    run_created: "创建运行",
    step_started: "开始执行步骤",
    step_completed: "步骤执行完成",
    step_failed: "步骤执行失败",
    step_retry_scheduled: "安排自动重试",
    step_skipped: "条件跳过步骤",
    gate_waiting: "进入人工卡点",
    gate_decided: "人工卡点已拍板",
    step_reopened: "发起级联返工",
    step_reopen_triggered: "自动触发返工循环",
    step_reopen_limit_reached: "达到返工轮次上限",
    run_paused: "运行已暂停",
    run_resumed: "运行已恢复",
    run_cancelled: "运行已取消",
    run_completed: "运行全部完成",
    run_failed: "运行执行失败",
    step_timed_out: "步骤执行超时",
  };

  // ---- Pure Exportable Logic Helpers (unit-tested in Node) ----
  function shouldIgnoreWorkflowSelect({ mode, activeWorkflowId, targetWorkflowId, force = false }) {
    return !force && mode === "edit" && Boolean(activeWorkflowId) && targetWorkflowId === activeWorkflowId;
  }

  function sanitizeEventPayload(payload) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return {};
    const out = {};
    for (const [k, v] of Object.entries(payload)) {
      if (REDACTED_EVENT_KEYS.has(k)) continue;
      if (v === undefined || v === null || v === "") continue;
      out[k] = v;
    }
    return out;
  }

  function formatEventSummary(ev) {
    const type = (ev && ev.event_type) || "";
    const p = sanitizeEventPayload(ev && ev.payload);
    switch (type) {
      case "run_created":
        return `已发起工作流运行${p.workflow_id ? `（${p.workflow_id}）` : ""}`;
      case "step_started": {
        const parts = [];
        if (p.worker) parts.push(`执行器 ${p.worker}`);
        if (p.attempt) parts.push(`第 ${p.attempt} 次尝试`);
        return `已启动步骤${parts.length ? `（${parts.join("，")}）` : ""}`;
      }
      case "step_completed":
        return p.summary ? `已完成：${p.summary}` : "步骤已顺利完成";
      case "step_failed":
        return p.error ? `失败原因：${p.error}` : "步骤执行失败";
      case "step_retry_scheduled":
        return `准备第 ${p.next_attempt || (p.attempt ? p.attempt + 1 : 2)} 次重试${p.error ? `（上次错误：${p.error}）` : ""}`;
      case "step_skipped":
        return p.reason ? `已跳过：${p.reason}` : "条件不满足，已跳过该步骤";
      case "gate_waiting":
        return "等待人工审阅产物并拍板";
      case "gate_decided":
        return `拍板结论：「${p.choice || ""}」${p.note ? ` · 备注：${p.note}` : ""}`;
      case "step_reopened": {
        const cnt = Array.isArray(p.reset_steps) ? p.reset_steps.length : null;
        return `已级联返工${cnt ? `（重置 ${cnt} 步）` : ""}${p.reason ? ` · 原因：${p.reason}` : ""}`;
      }
      case "step_reopen_triggered": {
        const lc = p.loop_count ?? 1;
        const ml = p.max_loops ?? "?";
        return `自动返工至 ${p.target || "上游步骤"}（第 ${lc}/${ml} 轮）`;
      }
      case "step_reopen_limit_reached": {
        const lc = p.loop_count ?? "?";
        const ml = p.max_loops ?? "?";
        return `已达自动返工上限（${lc}/${ml} 轮），继续流转下游`;
      }
      case "run_paused":
        return `运行已暂停${p.reason ? `（${p.reason}）` : ""}`;
      case "run_resumed":
        return "运行已恢复推进";
      case "run_cancelled":
        return `运行已取消${p.reason ? `（${p.reason}）` : ""}`;
      case "run_completed":
        return "全部步骤执行完毕，运行结案";
      case "run_failed":
        return p.error ? `运行失败：${p.error}` : "存在失败步骤，运行终止";
      default:
        return "";
    }
  }

  function parseErrorLocation(errMsg, stepIds = []) {
    const text = String(errMsg || "");
    let line = null;
    // Extract the LAST line number (PyYAML lists block start first and true offending line last)
    const lineRe = /\bline\s+(\d+)|第\s*(\d+)\s*行/gi;
    let m;
    while ((m = lineRe.exec(text)) !== null) {
      const n = parseInt(m[1] || m[2], 10);
      if (n > 0) line = n;
    }
    let stepId = null;
    const stepQuoted = /步骤\s*['"`]([a-z0-9][a-z0-9_-]{0,63})['"`]/i.exec(text);
    if (stepQuoted) {
      stepId = stepQuoted[1];
    } else {
      const stepDot = /\bsteps\.([a-z0-9][a-z0-9_-]{0,63})\b/.exec(text);
      if (stepDot) stepId = stepDot[1];
    }
    if (!stepId && Array.isArray(stepIds) && stepIds.length > 0) {
      for (const sid of stepIds) {
        if (sid && text.includes(sid)) {
          stepId = sid;
          break;
        }
      }
    }
    return { line, stepId };
  }

  function formatValidationError(errMsg) {
    const raw = String(errMsg || "").trim();
    if (!raw) return "";
    const hasPyYamlTrace =
      /in\s+"<(?:unicode\s+)?string>"/i.test(raw) ||
      (/\bline\s+\d+,\s*column\s+\d+/i.test(raw) && raw.includes("\n"));
    if (!hasPyYamlTrace) {
      return raw.replace(/\s+/g, " ");
    }

    let prefix = "YAML 语法错误";
    let body = raw;
    const prefixMatch = /^(YAML[^:：\n]{0,24})[:：]\s*/i.exec(raw);
    if (prefixMatch) {
      prefix = prefixMatch[1].trim();
      body = raw.slice(prefixMatch[0].length);
    }

    let lastLine = null;
    let lastCol = null;
    const locRe = /\bline\s+(\d+)(?:,\s*column\s+(\d+))?/gi;
    let lm;
    while ((lm = locRe.exec(raw)) !== null) {
      const ln = parseInt(lm[1], 10);
      if (ln > 0) {
        lastLine = ln;
        lastCol = lm[2] ? parseInt(lm[2], 10) : null;
      }
    }

    const lines = body.split(/\r?\n/);
    const reasons = [];
    let skipSnippet = false;
    for (const ln of lines) {
      const trimmed = ln.trim();
      if (!trimmed) {
        skipSnippet = false;
        continue;
      }
      if (/^in\s+"[^"]+",\s*line\s+\d+/i.test(trimmed)) {
        skipSnippet = true;
        continue;
      }
      if (/^\^+$/.test(trimmed)) {
        skipSnippet = false;
        continue;
      }
      if (skipSnippet) {
        if (/^\s{2,}/.test(ln)) continue;
        skipSnippet = false;
      }
      reasons.push(trimmed);
    }

    const detail =
      reasons.length > 0
        ? reasons[reasons.length - 1]
        : body.replace(/in\s+"[^"]+",\s*line\s+\d+(?:,\s*column\s+\d+)?:?/gi, "").replace(/\s+/g, " ").trim();
    const locStr =
      lastLine !== null
        ? `（第 ${lastLine} 行${lastCol !== null ? ` 第 ${lastCol} 列` : ""}）`
        : "";
    return `${prefix}${locStr}：${detail}`;
  }

  function capVisibleToastQueue(items, nextItem, max = MAX_VISIBLE_TOASTS) {
    const cap = Math.max(1, Number(max) || MAX_VISIBLE_TOASTS);
    const list = Array.isArray(items) ? items.slice() : [];
    list.push(nextItem);
    while (list.length > cap) {
      list.shift();
    }
    return list;
  }

  function formatMiddleEllipsis(filename, maxLen = 22) {
    const str = String(filename || "");
    const limit = Math.max(8, Number(maxLen) || 22);
    if (str.length <= limit) return str;
    const prefixLen = Math.max(4, Math.floor((limit - 1) * 0.3));
    const suffixLen = Math.max(4, limit - 1 - prefixLen);
    return `${str.slice(0, prefixLen)}…${str.slice(str.length - suffixLen)}`;
  }

  function buildWorkerKindOptions(engines, currentValue = "", { includeInherit = false } = {}) {
    const rawList = Array.isArray(engines) ? engines : [];
    const valid = rawList.filter((e) => e && typeof e.kind === "string" && e.kind.trim());
    const installed = valid.filter((e) => e.installed !== false);
    const source =
      installed.length > 0 ? installed : valid.length > 0 ? valid : DEFAULT_FALLBACK_ENGINES;

    const options = [];
    const seen = new Set();
    if (includeInherit) {
      options.push({ value: "", label: "跟随全局默认（不指定）", custom: false });
      seen.add("");
    }
    for (const eng of source) {
      const kind = eng.kind.trim();
      if (seen.has(kind)) continue;
      seen.add(kind);
      const lbl = eng.label && String(eng.label).trim();
      options.push({
        value: kind,
        label: lbl && lbl !== kind ? `${lbl} (${kind})` : kind,
        custom: false,
      });
    }
    const cur = String(currentValue || "").trim();
    if (cur && !seen.has(cur)) {
      options.push({
        value: cur,
        label: `${cur}（自定义/未安装）`,
        custom: true,
      });
    }
    return options;
  }

  function applyOptionalStringField(targetObj, key, rawValue) {
    if (!targetObj || typeof targetObj !== "object") return undefined;
    const trimmed = String(rawValue === null || rawValue === undefined ? "" : rawValue).trim();
    if (trimmed) {
      targetObj[key] = trimmed;
      return trimmed;
    }
    delete targetObj[key];
    return undefined;
  }

  function getAvailableUpstreamSteps(steps, targetStepId) {
    const list = Array.isArray(steps) ? steps : [];
    const target = list.find((s) => s && s.id === targetStepId);
    if (!target) return [];
    const existingNeeds = new Set(Array.isArray(target.needs) ? target.needs : []);
    // Adding dep -> targetStepId creates a cycle iff dep is targetStepId or already downstream of targetStepId
    const downstreamSet = new Set(computeDownstreamIds(list, targetStepId));
    return list.filter(
      (s) => s && s.id && s.id !== targetStepId && !existingNeeds.has(s.id) && !downstreamSet.has(s.id)
    );
  }

  function shouldShowStepAttempts(step) {
    return Boolean(step && step.type !== "gate");
  }

  function shouldShowArtifactsCard(step, artifacts) {
    if (step && step.type === "gate") {
      return Array.isArray(artifacts) && artifacts.length > 0;
    }
    return true;
  }

  function isYamlInspectorHidden({ mode, view } = {}) {
    return mode === "edit" && view === "yaml";
  }

  function formatStepTypeLabel(stepType) {
    const norm = String(stepType || "auto").trim().toLowerCase();
    if (norm === "shell") return "Shell 脚本 · 0 Token";
    if (norm === "http") return "HTTP 请求 · 0 Token";
    if (norm === "gate") return "人工卡点";
    return "Agent 智能体";
  }

  function formatLoopProgress(step) {
    if (!step) return "";
    const ro = step.reopen_on && typeof step.reopen_on === "object" ? step.reopen_on : null;
    const lc = typeof step.loop_count === "number" ? step.loop_count : 0;
    if (ro && ro.max_loops) {
      return `${lc} / ${ro.max_loops} 轮（目标：${ro.target || "-"}）`;
    }
    if (lc > 0) {
      return `已循环 ${lc} 轮`;
    }
    return "";
  }

  function applyBlockIndent(value, selectionStart, selectionEnd, isShift) {
    const text = String(value || "");
    const isMultiLine = text.slice(selectionStart, selectionEnd).includes("\n");
    if (!isMultiLine && !isShift) {
      const next = text.slice(0, selectionStart) + "  " + text.slice(selectionEnd);
      return { value: next, selectionStart: selectionStart + 2, selectionEnd: selectionStart + 2 };
    }

    const lineStart = text.lastIndexOf("\n", Math.max(0, selectionStart - 1)) + 1;
    let lineEnd = text.indexOf("\n", selectionEnd);
    if (lineEnd === -1) lineEnd = text.length;
    if (selectionEnd > selectionStart && text[selectionEnd - 1] === "\n") {
      lineEnd = selectionEnd - 1;
    }

    const block = text.slice(lineStart, lineEnd);
    const lines = block.split("\n");
    let firstDelta = 0;
    let totalDelta = 0;

    const updatedLines = lines.map((ln, idx) => {
      if (isShift) {
        let removed = 0;
        if (ln.startsWith("  ")) removed = 2;
        else if (ln.startsWith("\t") || ln.startsWith(" ")) removed = 1;
        if (idx === 0) firstDelta = -removed;
        totalDelta -= removed;
        return ln.slice(removed);
      }
      if (idx === 0) firstDelta = 2;
      totalDelta += 2;
      return "  " + ln;
    });

    const nextBlock = updatedLines.join("\n");
    const nextValue = text.slice(0, lineStart) + nextBlock + text.slice(lineEnd);
    const nextStart = Math.max(lineStart, selectionStart + firstDelta);
    const nextEnd = Math.max(nextStart, selectionEnd + totalDelta);
    return { value: nextValue, selectionStart: nextStart, selectionEnd: nextEnd };
  }

  function buildGateDecisionPayload({ choice, note = "", requestId = null, expectedGeneration = 0 }) {
    const genNum = Number(expectedGeneration);
    const payload = {
      choice: String(choice || "").trim(),
      note: String(note || "").trim(),
      expected_generation: Number.isInteger(genNum) && genNum >= 0 ? genNum : 0,
    };
    if (requestId) {
      payload.request_id = String(requestId);
    }
    return payload;
  }

  function buildGatePreviewPayload({ choice, note = "", expectedGeneration = 0 }) {
    const genNum = Number(expectedGeneration);
    return {
      choice: String(choice || "").trim(),
      note: String(note || "").trim(),
      expected_generation: Number.isInteger(genNum) && genNum >= 0 ? genNum : 0,
    };
  }

  function buildStartRunPayload({ workflowId, inputs = {}, expectedEtag = null }) {
    const payload = {
      workflow_id: String(workflowId || "").trim(),
      inputs: inputs && typeof inputs === "object" ? inputs : {},
    };
    if (typeof expectedEtag === "string" && expectedEtag.trim()) {
      payload.expected_etag = expectedEtag.trim();
    }
    return payload;
  }

  function resolveChoiceAliases(gateStep, choice) {
    const aliases = new Set();
    if (choice === null || choice === undefined) return aliases;
    const raw = String(choice).trim();
    if (!raw) return aliases;
    aliases.add(raw);
    const opts = gateStep && Array.isArray(gateStep.options) ? gateStep.options : [];
    for (const opt of opts) {
      if (typeof opt === "string") {
        if (opt.trim() === raw) aliases.add(opt.trim());
      } else if (opt && typeof opt === "object") {
        const lbl = typeof opt.label === "string" ? opt.label.trim() : "";
        const val = typeof opt.value === "string" ? opt.value.trim() : "";
        if ((lbl && raw === lbl) || (val && raw === val)) {
          if (lbl) aliases.add(lbl);
          if (val) aliases.add(val);
        }
      }
    }
    return aliases;
  }

  function unescapeDslStringLiteral(rawQuoted) {
    const s = String(rawQuoted || "");
    if (s.length < 2) return s;
    const inner = s.slice(1, -1);
    const out = [];
    for (let i = 0; i < inner.length; i += 1) {
      if (inner[i] === "\\" && i + 1 < inner.length) {
        const nxt = inner[i + 1];
        if (nxt === "n") out.push("\n");
        else if (nxt === "t") out.push("\t");
        else if (nxt === "r") out.push("\r");
        else out.push(nxt);
        i += 1;
      } else {
        out.push(inner[i]);
      }
    }
    return out.join("");
  }

  function parseDslStringList(rawListInner) {
    const items = [];
    const s = String(rawListInner || "").trim();
    if (!s) return items;
    let i = 0;
    while (i < s.length) {
      while (i < s.length && /\s/.test(s[i])) i += 1;
      if (i >= s.length) break;
      const q = s[i];
      if (q !== "'" && q !== '"') return null;
      let j = i + 1;
      while (j < s.length) {
        if (s[j] === "\\" && j + 1 < s.length) {
          j += 2;
          continue;
        }
        if (s[j] === q) break;
        j += 1;
      }
      if (j >= s.length || s[j] !== q) return null;
      items.push(unescapeDslStringLiteral(s.slice(i, j + 1)));
      i = j + 1;
      while (i < s.length && /\s/.test(s[i])) i += 1;
      if (i < s.length) {
        if (s[i] !== ",") return null;
        i += 1;
      }
    }
    return items;
  }

  function predictDownstreamForChoice(snapSteps, gateStepId, choice) {
    const steps = Array.isArray(snapSteps) ? snapSteps : [];
    const downstreamIds = computeDownstreamIds(steps, gateStepId).filter((id) => id !== gateStepId);
    const byId = new Map(steps.map((s) => [s.id, s]));
    const gateStep = byId.get(gateStepId) || null;
    const choiceAliases = resolveChoiceAliases(gateStep, choice);
    const willRun = [];
    const willSkip = [];
    const uncertain = [];
    const outcomeById = new Map();
    const escId = gateStepId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const attrPattern = `(?:choice|choice_value|output\\.choice|output\\.choice_value)`;
    const strPattern = `('(?:\\\\.|[^'\\\\])*'|"(?:\\\\.|[^"\\\\])*")`;
    const eqRe = new RegExp(`^steps\\.${escId}\\.${attrPattern}\\s*(==|!=)\\s*${strPattern}$`);
    const revEqRe = new RegExp(`^${strPattern}\\s*(==|!=)\\s*steps\\.${escId}\\.${attrPattern}$`);
    const inRe = new RegExp(`^steps\\.${escId}\\.${attrPattern}\\s+(not\\s+in|in)\\s+\\[(.*)\\]$`);

    for (const sid of downstreamIds) {
      const st = byId.get(sid);
      if (!st) continue;
      const depStates = (st.needs || []).map((dep) => outcomeById.get(dep) || "known");
      const when = String(st.when || "")
        .replace(/^\{\{\s*/, "")
        .replace(/\s*\}\}$/, "")
        .trim();
      let outcome = "will_run";

      if (!when) {
        if (depStates.includes("will_skip")) outcome = "will_skip";
        else if (depStates.includes("uncertain")) outcome = "uncertain";
        else outcome = "will_run";
      } else if (choiceAliases.size > 0) {
        const m = eqRe.exec(when);
        const rm = !m ? revEqRe.exec(when) : null;
        if (m) {
          const decoded = unescapeDslStringLiteral(m[2]);
          const hit = choiceAliases.has(decoded);
          outcome = (m[1] === "==" ? hit : !hit) ? "will_run" : "will_skip";
        } else if (rm) {
          const decoded = unescapeDslStringLiteral(rm[1]);
          const hit = choiceAliases.has(decoded);
          outcome = (rm[2] === "==" ? hit : !hit) ? "will_run" : "will_skip";
        } else {
          const im = inRe.exec(when);
          const listItems = im ? parseDslStringList(im[2]) : null;
          if (im && listItems !== null) {
            const hit = listItems.some((v) => choiceAliases.has(v));
            outcome = (im[1].startsWith("not") ? !hit : hit) ? "will_run" : "will_skip";
          } else {
            outcome = "uncertain";
          }
        }
        if (outcome === "will_run" && depStates.includes("uncertain")) {
          outcome = "uncertain";
        }
      } else {
        outcome = "uncertain";
      }

      outcomeById.set(sid, outcome);
      if (outcome === "will_run") willRun.push(st);
      else if (outcome === "will_skip") willSkip.push(st);
      else uncertain.push(st);
    }
    return { willRun, willSkip, uncertain };
  }

  function shouldApplyRunMutationResponse(currentState, targetRunId, returnedRun) {
    if (!currentState || !targetRunId || !returnedRun) return false;
    return (
      currentState.mode === "run" &&
      currentState.activeRunId === targetRunId &&
      returnedRun.run_id === targetRunId
    );
  }

  function resolveVisibleRunId(currentState) {
    if (!currentState || currentState.mode !== "run") return null;
    if (currentState.activeRun && currentState.activeRun.run_id) {
      if (currentState.activeRunId && currentState.activeRun.run_id !== currentState.activeRunId) {
        return null;
      }
      return currentState.activeRun.run_id;
    }
    return currentState.activeRunId || null;
  }

  function isSafeHttpUrl(rawUrl) {
    const s = String(rawUrl || "").trim();
    return /^https?:\/\/[^\s<>"]+$/i.test(s);
  }

  function computeDownstreamIds(steps, startId) {
    const children = new Map();
    for (const s of steps) children.set(s.id, []);
    for (const s of steps) {
      for (const dep of s.needs || []) {
        if (children.has(dep)) children.get(dep).push(s.id);
      }
    }
    const visited = new Set();
    const queue = [startId];
    while (queue.length > 0) {
      const cur = queue.shift();
      if (visited.has(cur)) continue;
      visited.add(cur);
      for (const nxt of children.get(cur) || []) {
        if (!visited.has(nxt)) queue.push(nxt);
      }
    }
    return steps.map((s) => s.id).filter((id) => visited.has(id));
  }

  // ---- Pure Immutable Undo / Redo Edit History & Keyboard Guard ----
  function deepClone(obj) {
    if (obj === null || obj === undefined) return obj;
    return JSON.parse(JSON.stringify(obj));
  }

  function clearCustomCoords(steps) {
    let cleared = false;
    for (const s of Array.isArray(steps) ? steps : []) {
      if (!s || typeof s !== "object") continue;
      if ("x" in s || "y" in s) {
        if (s.x !== undefined || s.y !== undefined) cleared = true;
        delete s.x;
        delete s.y;
      }
    }
    return cleared;
  }

  function snapshotSignature(model, yamlText, yamlDirtyFromText) {
    if (yamlDirtyFromText || !model) {
      return `Y:${String(yamlText || "")}`;
    }
    return `M:${JSON.stringify(model)}`;
  }

  class EditHistory {
    constructor({ maxSize = 80, mergeWindowMs = 800 } = {}) {
      this.maxSize = Math.max(2, Number(maxSize) || 80);
      this.mergeWindowMs = Math.max(0, Number(mergeWindowMs) || 800);
      this.entries = [];
      this.index = -1;
      this.savedSig = null;
    }

    _makeEntry(snapshot, { label = "", mergeKey = null, now = Date.now() } = {}) {
      const model = snapshot && snapshot.model ? deepClone(snapshot.model) : null;
      const yamlText = String((snapshot && snapshot.yamlText) || "");
      const yamlDirtyFromText = Boolean(snapshot && snapshot.yamlDirtyFromText);
      const selectedStepId = (snapshot && snapshot.selectedStepId) || null;
      const selectedEdge =
        snapshot && snapshot.selectedEdge && snapshot.selectedEdge.from && snapshot.selectedEdge.to
          ? { from: String(snapshot.selectedEdge.from), to: String(snapshot.selectedEdge.to) }
          : null;
      return {
        model,
        yamlText,
        yamlDirtyFromText,
        selectedStepId,
        selectedEdge,
        label: String(label || ""),
        mergeKey: mergeKey ? String(mergeKey) : null,
        timestamp: Number(now),
        sig: snapshotSignature(model, yamlText, yamlDirtyFromText),
      };
    }

    _cloneOut(entry) {
      if (!entry) return null;
      return {
        model: entry.model ? deepClone(entry.model) : null,
        yamlText: entry.yamlText,
        yamlDirtyFromText: entry.yamlDirtyFromText,
        selectedStepId: entry.selectedStepId,
        selectedEdge: entry.selectedEdge ? { ...entry.selectedEdge } : null,
        label: entry.label,
        sig: entry.sig,
      };
    }

    reset(snapshot, { markSaved = true, label = "初始状态", now = Date.now() } = {}) {
      if (!snapshot) {
        this.entries = [];
        this.index = -1;
        this.savedSig = null;
        return;
      }
      const entry = this._makeEntry(snapshot, { label, mergeKey: null, now });
      this.entries = [entry];
      this.index = 0;
      this.savedSig = markSaved ? entry.sig : null;
    }

    record(snapshot, { label = "", mergeKey = null, now = Date.now() } = {}) {
      const next = this._makeEntry(snapshot, { label, mergeKey, now });
      if (this.index < 0 || this.entries.length === 0) {
        this.entries = [next];
        this.index = 0;
        return true;
      }
      const cur = this.entries[this.index];
      if (next.sig === cur.sig) {
        return false;
      }
      if (this.index < this.entries.length - 1) {
        this.entries = this.entries.slice(0, this.index + 1);
      }
      if (
        mergeKey &&
        this.index > 0 &&
        cur.mergeKey === next.mergeKey &&
        cur.sig !== this.savedSig &&
        next.timestamp - cur.timestamp <= this.mergeWindowMs
      ) {
        this.entries[this.index] = next;
        return true;
      }
      this.entries.push(next);
      this.index = this.entries.length - 1;
      if (this.entries.length > this.maxSize) {
        const excess = this.entries.length - this.maxSize;
        this.entries.splice(0, excess);
        this.index -= excess;
      }
      return true;
    }

    markSaved(snapshot = null, { now = Date.now() } = {}) {
      if (snapshot) {
        const entry = this._makeEntry(snapshot, { label: "保存工作流", mergeKey: null, now });
        if (this.index < 0 || this.entries.length === 0) {
          this.entries = [entry];
          this.index = 0;
        } else if (this.entries[this.index].sig !== entry.sig) {
          if (this.index < this.entries.length - 1) {
            this.entries = this.entries.slice(0, this.index + 1);
          }
          this.entries.push(entry);
          this.index = this.entries.length - 1;
          if (this.entries.length > this.maxSize) {
            const excess = this.entries.length - this.maxSize;
            this.entries.splice(0, excess);
            this.index -= excess;
          }
        } else {
          // Keep current entry's model/yaml refreshed with canonical saved copy
          this.entries[this.index] = { ...entry, label: this.entries[this.index].label };
        }
        this.savedSig = entry.sig;
        return;
      }
      if (this.index >= 0 && this.entries[this.index]) {
        this.savedSig = this.entries[this.index].sig;
      }
    }

    canUndo() {
      return this.index > 0;
    }

    canRedo() {
      return this.index >= 0 && this.index < this.entries.length - 1;
    }

    undo() {
      if (!this.canUndo()) return null;
      const undoneLabel = this.entries[this.index].label;
      this.index -= 1;
      const snap = this._cloneOut(this.entries[this.index]);
      snap.actionLabel = undoneLabel;
      return snap;
    }

    redo() {
      if (!this.canRedo()) return null;
      this.index += 1;
      const snap = this._cloneOut(this.entries[this.index]);
      snap.actionLabel = this.entries[this.index].label;
      return snap;
    }

    current() {
      return this.index >= 0 ? this._cloneOut(this.entries[this.index]) : null;
    }

    peekUndoLabel() {
      return this.canUndo() ? this.entries[this.index].label : "";
    }

    peekRedoLabel() {
      return this.canRedo() ? this.entries[this.index + 1].label : "";
    }

    isDirty() {
      if (this.index < 0 || !this.entries[this.index]) return false;
      if (this.savedSig === null) return true;
      return this.entries[this.index].sig !== this.savedSig;
    }

    size() {
      return this.entries.length;
    }
  }

  function isEditableElement(target) {
    if (!target) return false;
    const tag = String(target.tagName || "").toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select") return true;
    if (target.isContentEditable) return true;
    return false;
  }

  function classifyEditorShortcut(ev, { mode, view, modalOpen, hasSelectedEdge, activeElement } = {}) {
    if (mode !== "edit" || modalOpen) return null;
    const target = activeElement || (ev && ev.target) || null;
    if (isEditableElement(target)) return null;

    const key = String((ev && ev.key) || "").toLowerCase();
    const mod = Boolean(ev && (ev.metaKey || ev.ctrlKey)) && !ev.altKey;
    if (mod) {
      if (key === "z" && !ev.shiftKey) return "undo";
      if ((key === "z" && ev.shiftKey) || (key === "y" && !ev.shiftKey)) return "redo";
      return null;
    }
    if (view === "dag" && hasSelectedEdge && (key === "delete" || key === "backspace")) {
      return "delete_edge";
    }
    return null;
  }

  // ---- Safe Zero-Raw-HTML Markdown Renderer (works with real DOM or test mock document) ----
  function makeNode(doc, tag, attrs, ...children) {
    const node = doc.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === "style") continue;
        if (k === "className") node.className = String(v);
        else if (k === "text") node.textContent = String(v);
        else if (k === "value") node.value = String(v);
        else if (k === "checked") node.checked = Boolean(v);
        else if (k === "disabled") node.disabled = Boolean(v);
        else if (k.startsWith("on") && typeof v === "function") {
          node.addEventListener(k.slice(2).toLowerCase(), v);
        } else {
          node.setAttribute(k, String(v));
        }
      }
    }
    for (const child of children) {
      if (child === undefined || child === null || child === false) continue;
      if (typeof child === "string" || typeof child === "number") {
        node.appendChild(doc.createTextNode(String(child)));
      } else {
        node.appendChild(child);
      }
    }
    return node;
  }

  function appendInlineMarkdown(parent, text, doc = document) {
    const src = String(text || "");
    // Token precedence: inline code > link > bold (supports nested code/italic/link) > strike > italic
    const tokenRe =
      /(`[^`\n]+`|\[([^\]\n]+)\]\(([^)\s]+)\)|\*\*((?:[^*]|\*(?!\*))+?)\*\*|~~([^~\n]+)~~|\*([^*\n]+)\*)/g;
    let last = 0;
    let m;
    while ((m = tokenRe.exec(src)) !== null) {
      if (m.index > last) {
        parent.appendChild(doc.createTextNode(src.slice(last, m.index)));
      }
      const tok = m[0];
      if (tok.startsWith("`")) {
        parent.appendChild(makeNode(doc, "code", { text: tok.slice(1, -1) }));
      } else if (m[2] !== undefined && m[3] !== undefined) {
        const label = m[2];
        const href = m[3];
        if (isSafeHttpUrl(href)) {
          const a = makeNode(doc, "a", {
            href,
            target: "_blank",
            rel: "noopener noreferrer",
          });
          appendInlineMarkdown(a, label, doc);
          parent.appendChild(a);
        } else {
          parent.appendChild(doc.createTextNode(tok));
        }
      } else if (m[4] !== undefined) {
        const strong = makeNode(doc, "strong");
        appendInlineMarkdown(strong, m[4], doc);
        parent.appendChild(strong);
      } else if (m[5] !== undefined) {
        const del = makeNode(doc, "del");
        appendInlineMarkdown(del, m[5], doc);
        parent.appendChild(del);
      } else if (m[6] !== undefined) {
        const em = makeNode(doc, "em");
        appendInlineMarkdown(em, m[6], doc);
        parent.appendChild(em);
      }
      last = tokenRe.lastIndex;
    }
    if (last < src.length) {
      parent.appendChild(doc.createTextNode(src.slice(last)));
    }
  }

  function _measureIndent(line) {
    let spaces = 0;
    for (const ch of line) {
      if (ch === " ") spaces += 1;
      else if (ch === "\t") spaces += 2;
      else break;
    }
    return spaces;
  }

  function _parseListLine(line) {
    const ulMatch = /^([ \t]*)[-*+]\s+(.*)$/.exec(line);
    if (ulMatch) {
      return { tag: "ul", indent: _measureIndent(ulMatch[1]), content: ulMatch[2] };
    }
    const olMatch = /^([ \t]*)\d+\.\s+(.*)$/.exec(line);
    if (olMatch) {
      return { tag: "ol", indent: _measureIndent(olMatch[1]), content: olMatch[2] };
    }
    return null;
  }

  function renderSafeMarkdown(rawText, { compact = false, doc = document } = {}) {
    const root = makeNode(doc, "div", { className: compact ? "md-preview md-compact" : "md-preview" });
    const lines = String(rawText || "").replace(/\r\n/g, "\n").split("\n");
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      // Fenced code block
      if (line.trim().startsWith("```")) {
        const codeLines = [];
        i += 1;
        while (i < lines.length && !lines[i].trim().startsWith("```")) {
          codeLines.push(lines[i]);
          i += 1;
        }
        i += 1;
        root.appendChild(makeNode(doc, "pre", {}, makeNode(doc, "code", { text: codeLines.join("\n") })));
        continue;
      }

      if (!line.trim()) {
        i += 1;
        continue;
      }

      // Horizontal rule
      if (/^([-*_])\1{2,}\s*$/.test(line.trim())) {
        root.appendChild(makeNode(doc, "hr"));
        i += 1;
        continue;
      }

      // Headings h1..h6
      const hm = /^(#{1,6})\s+(.*)$/.exec(line);
      if (hm) {
        const tag = `h${hm[1].length}`;
        const h = makeNode(doc, tag);
        appendInlineMarkdown(h, hm[2].trim(), doc);
        root.appendChild(h);
        i += 1;
        continue;
      }

      // Blockquote (preserve per-line breaks & blank paragraph splits)
      if (line.trim().startsWith(">")) {
        const bq = makeNode(doc, "blockquote");
        let paraLines = [];
        const flushBqPara = () => {
          if (paraLines.length === 0) return;
          const p = makeNode(doc, "p");
          paraLines.forEach((bLine, idx) => {
            if (idx > 0) p.appendChild(makeNode(doc, "br"));
            appendInlineMarkdown(p, bLine, doc);
          });
          bq.appendChild(p);
          paraLines = [];
        };
        while (i < lines.length && lines[i].trim().startsWith(">")) {
          const stripped = lines[i].trim().replace(/^>\s?/, "");
          if (!stripped.trim()) {
            flushBqPara();
          } else {
            paraLines.push(stripped);
          }
          i += 1;
        }
        flushBqPara();
        root.appendChild(bq);
        continue;
      }

      // Pipe table wrapped in scrollable container
      if (
        line.includes("|") &&
        i + 1 < lines.length &&
        /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])
      ) {
        const parseRow = (rowStr) =>
          rowStr
            .trim()
            .replace(/^\|/, "")
            .replace(/\|$/, "")
            .split("|")
            .map((c) => c.trim());
        const headers = parseRow(line);
        i += 2;
        const thead = makeNode(
          doc,
          "thead",
          {},
          makeNode(
            doc,
            "tr",
            {},
            ...headers.map((hText) => {
              const th = makeNode(doc, "th");
              appendInlineMarkdown(th, hText, doc);
              return th;
            })
          )
        );
        const tbody = makeNode(doc, "tbody");
        while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
          const cells = parseRow(lines[i]);
          const tr = makeNode(doc, "tr");
          for (let ci = 0; ci < headers.length; ci++) {
            const td = makeNode(doc, "td");
            appendInlineMarkdown(td, cells[ci] || "", doc);
            tr.appendChild(td);
          }
          tbody.appendChild(tr);
          i += 1;
        }
        const wrap = makeNode(doc, "div", { className: "md-table-wrap" }, makeNode(doc, "table", {}, thead, tbody));
        root.appendChild(wrap);
        continue;
      }

      // Nested lists (ul / ol by indentation)
      const firstList = _parseListLine(line);
      if (firstList) {
        const rootList = makeNode(doc, firstList.tag);
        const stack = [{ indent: firstList.indent, tag: firstList.tag, listEl: rootList, lastLi: null }];
        while (i < lines.length) {
          const parsed = _parseListLine(lines[i]);
          if (!parsed) break;

          // Pop back to matching or lower indentation level
          while (stack.length > 1 && parsed.indent < stack[stack.length - 1].indent) {
            stack.pop();
          }

          let top = stack[stack.length - 1];
          if (parsed.indent > top.indent && top.lastLi) {
            const subList = makeNode(doc, parsed.tag);
            top.lastLi.appendChild(subList);
            top = { indent: parsed.indent, tag: parsed.tag, listEl: subList, lastLi: null };
            stack.push(top);
          } else if (parsed.tag !== top.tag && stack.length === 1) {
            // Switch top-level list type cleanly
            break;
          }

          const li = makeNode(doc, "li");
          appendInlineMarkdown(li, parsed.content, doc);
          top.listEl.appendChild(li);
          top.lastLi = li;
          i += 1;
        }
        root.appendChild(rootList);
        continue;
      }

      // Paragraph
      const pLines = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !lines[i].trim().startsWith("```") &&
        !/^#{1,6}\s+/.test(lines[i]) &&
        !_parseListLine(lines[i]) &&
        !lines[i].trim().startsWith(">") &&
        !/^([-*_])\1{2,}\s*$/.test(lines[i].trim())
      ) {
        pLines.push(lines[i]);
        i += 1;
      }
      const p = makeNode(doc, "p");
      appendInlineMarkdown(p, pLines.join(" "), doc);
      root.appendChild(p);
    }

    return root;
  }

  function buildRunListQuery(statusFilter, workflowFilter, limit = 50) {
    const params = [];
    const st = String(statusFilter || "").trim();
    if (st && st !== "all") {
      params.push(`status=${encodeURIComponent(st)}`);
    }
    const wf = String(workflowFilter || "").trim();
    if (wf && wf !== "all") {
      params.push(`workflow_id=${encodeURIComponent(wf)}`);
    }
    const lim = Math.max(1, Math.min(200, Number(limit) || 50));
    params.push(`limit=${lim}`);
    return `api/runs?${params.join("&")}`;
  }

  function buildWorkflowFilterOptions(workflows, runs, activeWorkflowFilter = "") {
    const out = [{ value: "", label: "全部工作流" }];
    const seen = new Set();
    for (const wf of Array.isArray(workflows) ? workflows : []) {
      const id = String((wf && wf.id) || "").trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const name = String((wf && wf.name) || "").trim();
      const label = name && name !== id ? `${name} (${id})` : id;
      out.push({ value: id, label });
    }
    for (const run of Array.isArray(runs) ? runs : []) {
      const id = String((run && run.workflow_id) || "").trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const name = String((run && run.workflow_name) || "").trim();
      const label = name && name !== id ? `${name} (${id})` : id;
      out.push({ value: id, label });
    }
    const active = String(activeWorkflowFilter || "").trim();
    if (active && active !== "all" && !seen.has(active)) {
      out.push({ value: active, label: active });
    }
    return out;
  }

  /**
   * Compute DAG inspector timeout input bounds & placeholder matching backend schema rules:
   * - shell: positive integer only (default 120s)
   * - http: positive integer only (default 30s)
   * - agent/auto: 0 = explicit unlimited; inherits workflow defaults -> plugin default ->
   *   router_managed fallback (900s) or autonomous unlimited.
   */
  function describeStepTimeoutInput(step, workflowModel, meta) {
    const stype = String((step && step.type) || "auto").trim().toLowerCase();
    if (stype === "shell") {
      return {
        min: "1",
        allowZero: false,
        defaultSec: 120,
        placeholder: "默认 120s（正整数）",
      };
    }
    if (stype === "http") {
      return {
        min: "1",
        allowZero: false,
        defaultSec: 30,
        placeholder: "默认 30s（正整数）",
      };
    }
    const execMode = String((workflowModel && workflowModel.execution_mode) || "autonomous")
      .trim()
      .toLowerCase();
    const hasWfDefault = Boolean(
      workflowModel &&
        workflowModel.defaults &&
        Object.prototype.hasOwnProperty.call(workflowModel.defaults, "timeout_sec")
    );
    if (hasWfDefault) {
      const wfRaw = workflowModel.defaults.timeout_sec;
      const wfDef = typeof wfRaw === "number" && wfRaw > 0 ? wfRaw : 0;
      return {
        min: "0",
        allowZero: true,
        defaultSec: wfDef,
        placeholder: wfDef > 0 ? `默认 ${wfDef}s（0 为不限）` : "不限（0，默认）",
      };
    }
    const metaDef =
      meta && typeof meta.default_timeout_sec === "number" && meta.default_timeout_sec > 0
        ? meta.default_timeout_sec
        : 0;
    if (metaDef > 0) {
      return {
        min: "0",
        allowZero: true,
        defaultSec: metaDef,
        placeholder: `默认 ${metaDef}s（0 为不限）`,
      };
    }
    if (execMode === "router_managed") {
      return {
        min: "0",
        allowZero: true,
        defaultSec: 900,
        placeholder: "Router 托管默认 900s（0 为不限）",
      };
    }
    return {
      min: "0",
      allowZero: true,
      defaultSec: 0,
      placeholder: "不限（0，默认）",
    };
  }

  const pureHelpers = Object.freeze({
    shouldIgnoreWorkflowSelect,
    buildRunListQuery,
    buildWorkflowFilterOptions,
    describeStepTimeoutInput,
    sanitizeEventPayload,
    formatEventSummary,
    parseErrorLocation,
    formatValidationError,
    capVisibleToastQueue,
    formatMiddleEllipsis,
    buildWorkerKindOptions,
    applyOptionalStringField,
    getAvailableUpstreamSteps,
    shouldShowStepAttempts,
    shouldShowArtifactsCard,
    isYamlInspectorHidden,
    formatStepTypeLabel,
    formatLoopProgress,
    MAX_VISIBLE_TOASTS,
    DEFAULT_FALLBACK_ENGINES,
    applyBlockIndent,
    buildGateDecisionPayload,
    buildGatePreviewPayload,
    buildStartRunPayload,
    unescapeDslStringLiteral,
    predictDownstreamForChoice,
    shouldApplyRunMutationResponse,
    resolveVisibleRunId,
    computeDownstreamIds,
    isSafeHttpUrl,
    appendInlineMarkdown,
    renderSafeMarkdown,
    EditHistory,
    clearCustomCoords,
    isEditableElement,
    classifyEditorShortcut,
    SAFETY_LABELS,
    SAFETY_SHORT,
    EVENT_TYPE_LABELS,
    ENUM_VALUE_LABELS,
  });

  if (typeof module !== "undefined" && module.exports) {
    module.exports = pureHelpers;
  }
  if (!IS_BROWSER) {
    return;
  }
  window.WorkflowAppHelpers = pureHelpers;

  // ---- Browser Application State ----
  const state = {
    meta: null,
    engines: DEFAULT_FALLBACK_ENGINES.slice(),
    defaultWorkerKind: "claude",
    currentEngine: "",
    templates: [],
    drafts: [],
    invalidDrafts: [],
    workflows: [],
    invalidWorkflows: [],
    runs: [],
    waitingGateRuns: [],
    runFilter: "all",
    runWorkflowFilter: "",
    lastWorkflowFilterSig: "",

    mode: "edit", // 'edit' | 'review' | 'run'
    view: "dag", // 'dag' | 'yaml'
    editTab: "node", // 'node' | 'workflow'
    reviewTab: "overview", // 'overview' | 'tune'
    runTab: "step", // 'step' | 'events'
    eventsScope: "step", // 'step' | 'all'
    mobilePane: "canvas",

    activeDraftId: null,
    activeDraft: null,
    activeDraftEtag: null,
    draftBusy: false,
    reviewDragLocked: true,

    activeWorkflowId: null,
    activeWorkflowEtag: null,
    sourcePath: "",
    workflowModel: null,
    yamlText: "",
    yamlDirtyFromText: false,
    yamlSyncedWithErrors: false,
    dirty: false,
    selectedStepId: null,
    selectedEdge: null,
    validationOk: null,
    validationErrors: [],
    validationDrawerOpen: false,

    activeRunId: null,
    activeRun: null,
    // Keyed by `${runId}:${stepId}:${generation}` -> { choice, note, submitting, requestId }
    gateDrafts: {},

    authBlocked: false,

    pollTimer: null,
    liveElapsedTimer: null,
    pollingInFlight: false,
    lastDraftListSig: "",
    lastRunListSig: "",
    lastActiveRunSig: "",
    draftFetchSeq: 0,
    runFetchSeq: 0,
    wfFetchSeq: 0,
    validateDebounce: null,
  };

  const $ = (id) => document.getElementById(id);
  const el = (tag, attrs, ...children) => makeNode(document, tag, attrs, ...children);

  function makeReqId() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") {
      return window.crypto.randomUUID();
    }
    return `req-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
  }

  function getDirectToken() {
    try {
      let found = "";
      const url = new URL(window.location.href);
      let modified = false;

      if (url.searchParams.has("token")) {
        const qTok = (url.searchParams.get("token") || "").trim();
        if (/^[A-Za-z0-9._-]+$/.test(qTok)) {
          found = qTok;
        }
        url.searchParams.delete("token");
        modified = true;
      }

      const rawHash = url.hash ? url.hash.slice(1) : "";
      if (rawHash) {
        const hm = /(?:^|&)token=([A-Za-z0-9._-]+)/.exec(rawHash);
        if (hm) {
          if (!found) found = hm[1];
          const remaining = rawHash
            .split("&")
            .filter((part) => part && !part.startsWith("token="))
            .join("&");
          url.hash = remaining ? `#${remaining}` : "";
          modified = true;
        }
      }

      if (found) {
        sessionStorage.setItem("collie-wf-token", found);
      }
      if (modified && window.history && typeof window.history.replaceState === "function") {
        window.history.replaceState(null, "", url.pathname + url.search + url.hash);
      }
      return found || sessionStorage.getItem("collie-wf-token") || "";
    } catch (_) {
      return "";
    }
  }

  function saveDirectToken(tok) {
    try {
      if (tok) sessionStorage.setItem("collie-wf-token", tok);
      else sessionStorage.removeItem("collie-wf-token");
    } catch (_) {
      /* ignore unavailable storage */
    }
  }

  async function api(path, options = {}) {
    const clean = path.replace(/^\/+/, "");
    const method = (options.method || "GET").toUpperCase();
    const headers = {
      Accept: "application/json",
      "X-Workflow-Runner": "1",
      ...(options.headers || {}),
    };
    const tok = getDirectToken();
    if (tok) headers["X-Workflow-Token"] = tok;
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    const resp = await fetch(`./${clean}`, {
      method,
      credentials: "same-origin",
      mode: "same-origin",
      cache: "no-store",
      redirect: "error",
      referrer: "",
      referrerPolicy: "same-origin",
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    let data;
    try {
      data = await resp.json();
    } catch (_) {
      if (resp.ok) {
        throw new Error("服务端返回了不可解析的响应（协议错误）");
      }
      data = { error: `HTTP ${resp.status}` };
    }
    if (!resp.ok) {
      let message = (data && data.error) || `请求失败 (${resp.status})`;
      if (resp.status === 403 && String(message).toLowerCase().includes("cross-origin")) {
        message =
          "Hub 拒绝了跨源写请求（cross-origin request rejected）：请确认端口转发保留了原 Host/Origin，或直接从本机 Hub 地址打开后再试。";
      }
      const err = new Error(message);
      err.status = resp.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  const toastTimers = new WeakMap();

  function dismissToastElement(toastEl) {
    if (!toastEl) return;
    const timer = toastTimers.get(toastEl);
    if (timer) {
      clearTimeout(timer);
      toastTimers.delete(toastEl);
    }
    toastEl.remove();
  }

  function showToast(message, kind = "", { actionLabel = null, onAction = null, durationMs = 3600 } = {}) {
    const root = $("toast-root");
    if (!root) return;
    while (root.children.length >= MAX_VISIBLE_TOASTS) {
      dismissToastElement(root.firstElementChild);
    }
    const t = el("div", { className: `toast ${kind}`, role: "status", title: "点击关闭提示" });
    const children = [el("span", { className: "toast-msg", text: message })];
    if (actionLabel && typeof onAction === "function") {
      children.push(
        el("button", {
          type: "button",
          className: "toast-action",
          text: actionLabel,
          onClick: (ev) => {
            ev.stopPropagation();
            dismissToastElement(t);
            onAction();
          },
        })
      );
    }
    children.push(
      el("button", {
        type: "button",
        className: "toast-close",
        text: "×",
        "aria-label": "关闭提示",
        onClick: (ev) => {
          ev.stopPropagation();
          dismissToastElement(t);
        },
      })
    );
    t.addEventListener("click", () => dismissToastElement(t));
    t.replaceChildren(...children);
    root.appendChild(t);
    const timer = setTimeout(() => dismissToastElement(t), durationMs);
    toastTimers.set(t, timer);
  }

  function showHookToast(prefix, hook, runId = "") {
    if (!hook) {
      showToast(prefix, "ok");
      return;
    }
    if (hook.dispatched) {
      showToast(`${prefix}，已通知 Router 自动推进执行`, "ok");
    } else if (hook.error) {
      showToast(`${prefix}（未能自动唤醒 Router：${hook.error}）`, "err", { durationMs: 5200 });
    } else if (hook.ignored || hook.skipped) {
      const reason = hook.reason || (hook.ignored ? "Hub 忽略了通知" : "未配置 Hub 钩子");
      const cmdHint = runId ? `collie-wf next ${runId}` : "/wf";
      showToast(
        `${prefix}，但未能自动唤醒 Collie Router（${reason}），可在对话发送 /wf 或终端运行 ${cmdHint} 推进`,
        "warn",
        { durationMs: 6000 }
      );
    } else {
      showToast(prefix, "ok");
    }
  }

  function showErrorBanner(msg, { showAllBtn = false } = {}) {
    const banner = $("error-banner");
    const text = $("error-banner-text");
    const allBtn = $("btn-show-all-errors");
    if (!msg) {
      banner.classList.add("hidden");
      text.textContent = "";
      if (allBtn) allBtn.classList.add("hidden");
      return;
    }
    text.textContent = msg;
    if (allBtn) allBtn.classList.toggle("hidden", !showAllBtn);
    banner.classList.remove("hidden");
  }

  function closeValidationDrawer() {
    state.validationDrawerOpen = false;
    const drawer = $("validation-drawer");
    const pill = $("validation-pill");
    if (drawer) drawer.classList.add("hidden");
    if (pill) pill.setAttribute("aria-expanded", "false");
  }

  function jumpToValidationError(errMsg) {
    const stepIds = ((state.workflowModel && state.workflowModel.steps) || []).map((s) => s.id);
    const loc = parseErrorLocation(errMsg, stepIds);
    closeValidationDrawer();

    if (loc.line !== null) {
      const focusYamlLine = () => {
        const ta = $("yaml-textarea");
        if (!ta) return;
        const lines = ta.value.split("\n");
        const targetIdx = Math.max(0, Math.min(lines.length - 1, loc.line - 1));
        let offset = 0;
        for (let i = 0; i < targetIdx; i++) offset += lines[i].length + 1;
        ta.focus();
        ta.setSelectionRange(offset, offset + (lines[targetIdx] || "").length);
        const lineHeight = 20;
        ta.scrollTop = Math.max(0, targetIdx * lineHeight - ta.clientHeight / 3);
        $("yaml-gutter").scrollTop = ta.scrollTop;
      };
      if (state.view !== "yaml" && state.mode === "edit") {
        switchView("yaml").then(() => setTimeout(focusYamlLine, 30));
      } else {
        focusYamlLine();
      }
      return;
    }

    if (loc.stepId && state.mode === "edit") {
      if (state.view === "yaml") {
        const ta = $("yaml-textarea");
        const idx = ta.value.indexOf(loc.stepId);
        if (idx >= 0) {
          ta.focus();
          ta.setSelectionRange(idx, idx + loc.stepId.length);
          const beforeLines = ta.value.slice(0, idx).split("\n").length - 1;
          ta.scrollTop = Math.max(0, beforeLines * 20 - ta.clientHeight / 3);
          $("yaml-gutter").scrollTop = ta.scrollTop;
          return;
        }
      }
      if (state.workflowModel && (state.workflowModel.steps || []).some((s) => s.id === loc.stepId)) {
        state.selectedStepId = loc.stepId;
        state.editTab = "node";
        renderAll();
        if (isMobileViewport()) setMobilePane("detail");
      }
    }
  }

  function renderValidationDrawer() {
    const drawer = $("validation-drawer");
    if (!drawer) return;
    if (!state.validationDrawerOpen || state.validationErrors.length === 0) {
      drawer.classList.add("hidden");
      return;
    }
    const stepIds = ((state.workflowModel && state.workflowModel.steps) || []).map((s) => s.id);
    const items = [
      el(
        "div",
        { className: "card-row" },
        el("strong", { text: `全部校验错误（${state.validationErrors.length} 条）` }),
        el("button", { type: "button", className: "btn-link", text: "收起", onClick: closeValidationDrawer })
      ),
    ];
    state.validationErrors.forEach((msg, idx) => {
      const loc = parseErrorLocation(msg, stepIds);
      const cleanMsg = formatValidationError(msg);
      const locParts = [];
      if (loc.line !== null) locParts.push(`第 ${loc.line} 行`);
      if (loc.stepId) locParts.push(`步骤 ${loc.stepId}`);
      items.push(
        el(
          "button",
          {
            type: "button",
            className: "validation-err-item",
            title: msg,
            onClick: () => jumpToValidationError(msg),
          },
          el("span", { text: `${idx + 1}. ${cleanMsg}` }),
          locParts.length > 0
            ? el("span", { className: "validation-err-loc", text: `点击定位 → ${locParts.join(" · ")}` })
            : null
        )
      );
    });
    drawer.replaceChildren(...items);
    drawer.classList.remove("hidden");
  }

  function toggleValidationDrawer() {
    if (state.validationErrors.length === 0) return;
    state.validationDrawerOpen = !state.validationDrawerOpen;
    $("validation-pill").setAttribute("aria-expanded", String(state.validationDrawerOpen));
    renderValidationDrawer();
  }

  function setValidationBadge(ok, errors = []) {
    state.validationOk = ok;
    state.validationErrors = errors;
    const pill = $("validation-pill");
    if (ok === null || state.mode === "run") {
      pill.classList.add("hidden");
      closeValidationDrawer();
      return;
    }
    pill.classList.remove("hidden", "ok", "err", "clickable");
    if (ok) {
      pill.classList.add("ok");
      pill.textContent = "✓ 校验通过";
      pill.title = "Schema、静态引用与 DAG 均通过校验";
      closeValidationDrawer();
      showErrorBanner("");
    } else {
      pill.classList.add("err", "clickable");
      pill.textContent = `✕ ${errors.length || 1} 处错误`;
      pill.title = "点击展开全部校验错误并定位";
      if (errors.length > 0) {
        const cleanErrors = errors.map((e) => formatValidationError(e));
        const preview =
          cleanErrors.length === 1
            ? cleanErrors[0]
            : `共 ${cleanErrors.length} 处校验错误：${cleanErrors.slice(0, 2).join(" ｜ ")}${cleanErrors.length > 2 ? `（其余 ${cleanErrors.length - 2} 处点击查看全部）` : ""}`;
        showErrorBanner(preview, { showAllBtn: errors.length > 1 });
      }
      if (state.validationDrawerOpen) renderValidationDrawer();
    }
  }

  async function copyText(text, okMsg = "已复制到剪贴板") {
    try {
      await navigator.clipboard.writeText(text);
      showToast(okMsg, "ok");
    } catch (_) {
      const ta = el("textarea", { className: "sr-copy-buffer", value: text });
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
      showToast(okMsg, "ok");
    }
  }

  function setMobilePane(pane) {
    state.mobilePane = pane;
    const ws = $("workspace");
    if (ws) ws.dataset.mobilePane = pane;
    const shell = $("app-shell");
    if (shell) shell.dataset.mobilePane = pane;
    document.querySelectorAll("[data-mobile-tab]").forEach((btn) => {
      const active = btn.dataset.mobileTab === pane;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", String(active));
    });
    if (pane === "canvas" && dagCanvas && state.view === "dag") {
      requestAnimationFrame(() => dagCanvas.fitToView());
    }
  }

  function isMobileViewport() {
    return window.matchMedia && window.matchMedia("(max-width: 860px)").matches;
  }

  function buildWfCommand(spec, customInputs = null) {
    if (!spec) return "/wf";
    const parts = ["/wf", spec.id];
    const inputs = spec.inputs || {};
    for (const [key, ispec] of Object.entries(inputs)) {
      let val;
      if (customInputs && customInputs[key] !== undefined && customInputs[key] !== "") {
        val = customInputs[key];
      } else if (ispec.default !== undefined && ispec.default !== null) {
        val = ispec.default;
      } else if (ispec.required) {
        val = `<${key}>`;
      } else {
        continue;
      }
      const s = String(val);
      const formatted = /\s/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s;
      parts.push(`${key}=${formatted}`);
    }
    return parts.join(" ");
  }

  function formatRelativeTime(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    const diffSec = Math.max(0, Math.round((Date.now() - d.getTime()) / 1000));
    if (diffSec < 60) return "刚刚";
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m 前`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h 前`;
    return `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }

  function formatBytes(size) {
    const n = Number(size || 0);
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function draftListFingerprint(drafts) {
    return (drafts || [])
      .map((d) => `${d.id}|${d.etag}|${d.updated_at}|${d.base_drift}|${d.diff_summary}`)
      .join(";");
  }

  function runListFingerprint(runs) {
    return (runs || [])
      .map((r) => `${r.run_id}|${r.status}|${r.progress}|${r.updated_at}|${r.waiting_gates}`)
      .join(";");
  }

  function runDetailFingerprint(run) {
    if (!run) return "";
    const stepSig = (run.steps || [])
      .map((s) => {
        const arts = (s.artifacts || []).map((a) => `${a.name}:${a.size}:${a.mtime}`).join(",");
        return `${s.step_id}:${s.status}:${s.ready}:${s.attempt}:${s.generation || 0}:${s.loop_count || 0}:${s.timed_out}:${s.currently_timed_out}:${s.choice || ""}:${s.summary || ""}:${s.error || ""}:${arts}`;
      })
      .join("|");
    const evLen = (run.events || []).length;
    const lastEvId = evLen > 0 ? run.events[evLen - 1].event_id : 0;
    return `${run.run_id}|${run.status}|${run.execution_mode || ""}|${run.updated_at}|${run.error || ""}|${evLen}:${lastEvId}|${stepSig}`;
  }

  function getGateDraft(runId, stepId, generation = 0) {
    const key = `${runId}:${stepId}:${generation || 0}`;
    if (!state.gateDrafts[key]) {
      state.gateDrafts[key] = {
        choice: null, // H3: never pre-select a write action by default
        note: "",
        submitting: false,
        requestId: makeReqId(),
      };
    }
    return state.gateDrafts[key];
  }

  function clearGateDraft(runId, stepId) {
    const prefix = `${runId}:${stepId}:`;
    for (const k of Object.keys(state.gateDrafts)) {
      if (k === `${runId}:${stepId}` || k.startsWith(prefix)) {
        delete state.gateDrafts[k];
      }
    }
  }

  // ---- Modal Helper with Enter Submit, Auto-Focus, Focus Trap & Focus Restoration (M9) ----
  let modalState = {
    open: false,
    previousActiveElement: null,
    onSubmit: null,
    onClose: null,
  };

  function getFocusableInModal() {
    const card = $("modal-card");
    if (!card) return [];
    return Array.from(
      card.querySelectorAll(
        'button:not([disabled]):not(.hidden), input:not([disabled]):not(.hidden), select:not([disabled]):not(.hidden), textarea:not([disabled]):not(.hidden), [tabindex]:not([tabindex="-1"]):not(.hidden)'
      )
    ).filter((n) => n.offsetParent !== null);
  }

  function openModal({ title, bodyNodes, footNodes, wide = false, onSubmit = null, onClose = null }) {
    if (state.authBlocked) return;
    if (!modalState.open) {
      modalState.previousActiveElement = document.activeElement;
    }
    modalState.open = true;
    modalState.onSubmit = onSubmit;
    modalState.onClose = onClose;

    const card = $("modal-card");
    card.classList.toggle("modal-wide", Boolean(wide));
    card.classList.remove("modal-fullscreen");
    const fsBtn = $("btn-modal-fullscreen");
    if (fsBtn) {
      fsBtn.classList.toggle("hidden", !wide);
      fsBtn.textContent = "⤢ 全屏";
    }

    $("modal-title").textContent = title;
    $("modal-body").replaceChildren(...bodyNodes);
    $("modal-foot").replaceChildren(...footNodes);
    $("modal-backdrop").classList.remove("hidden");

    requestAnimationFrame(() => {
      const bodyFocus = $("modal-body").querySelector(
        "input:not([disabled]), textarea:not([disabled]), select:not([disabled])"
      );
      if (bodyFocus) {
        bodyFocus.focus();
      } else {
        const primary = $("modal-foot").querySelector(".btn-primary:not([disabled]), .btn-danger:not([disabled])");
        if (primary) primary.focus();
      }
    });
  }

  function closeModal({ invokeOnClose = true } = {}) {
    if (!modalState.open) return;
    modalState.open = false;
    const prevEl = modalState.previousActiveElement;
    const onCloseCb = modalState.onClose;
    modalState.previousActiveElement = null;
    modalState.onSubmit = null;
    modalState.onClose = null;

    $("modal-backdrop").classList.add("hidden");
    $("modal-card").classList.remove("modal-wide", "modal-fullscreen");
    if (invokeOnClose && typeof onCloseCb === "function") {
      onCloseCb();
    }
    if (prevEl && typeof prevEl.focus === "function" && document.contains(prevEl)) {
      try {
        prevEl.focus({ preventScroll: true });
      } catch (_) {
        /* ignore */
      }
    }
  }

  function confirmModal({
    title,
    message,
    detailNodes = [],
    confirmText = "确认",
    cancelText = "取消",
    danger = false,
  }) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        closeModal({ invokeOnClose: false });
        resolve(val);
      };
      openModal({
        title,
        bodyNodes: [
          el("div", { className: "muted", text: message }),
          ...detailNodes,
        ],
        footNodes: [
          el("button", { type: "button", className: "btn btn-ghost", text: cancelText, onClick: () => done(false) }),
          el("button", {
            type: "button",
            className: danger ? "btn btn-danger" : "btn btn-primary",
            text: confirmText,
            onClick: () => done(true),
          }),
        ],
        onSubmit: () => done(true),
        onClose: () => done(false),
      });
    });
  }

  // ---- Direct 401 Auth Guidance View (H7) ----
  function setAuthLockedChrome(locked) {
    const shell = $("app-shell");
    if (shell) shell.classList.toggle("auth-locked", Boolean(locked));
    const lockTargets = [
      document.querySelector(".topbar"),
      document.querySelector(".sidebar-left"),
      document.querySelector(".sidebar-right"),
      $("mobile-nav"),
    ];
    for (const node of lockTargets) {
      if (!node) continue;
      node.inert = Boolean(locked);
      if (locked) node.setAttribute("aria-hidden", "true");
      else node.removeAttribute("aria-hidden");
    }
    const actionIds = ["btn-new-workflow", "btn-save", "btn-run", "btn-validate", "btn-more-menu"];
    for (const id of actionIds) {
      const btn = $(id);
      if (!btn) continue;
      if (locked) btn.disabled = true;
      else if (id === "btn-new-workflow" || id === "btn-more-menu") btn.disabled = false;
    }
    const dot = $("poll-indicator");
    if (dot) {
      dot.classList.toggle("inactive", Boolean(locked));
      if (locked) {
        dot.classList.remove("pulse");
        dot.title = "等待本地鉴权后开启只读自动刷新";
      } else {
        dot.title = "只读自动刷新中（不唤醒 Router）";
      }
    }
    if (locked) {
      clearInterval(state.pollTimer);
      clearInterval(state.liveElapsedTimer);
      state.pollTimer = null;
      state.liveElapsedTimer = null;
      closeMoreMenu();
      closeValidationDrawer();
      closeModal({ invokeOnClose: false });
    }
  }

  function renderAuthGateStage(errMessage = "") {
    state.authBlocked = true;
    setAuthLockedChrome(true);
    renderDraftList();
    renderWorkflowList();
    renderRunList();
    renderOnboardingCard();
    const host = $("auth-gate-stage");
    if (!host) return;
    const tokInput = el("input", {
      type: "password",
      className: "input mono",
      placeholder: "粘贴 runtime.json 中的 api_token",
      autocomplete: "off",
    });
    const errLine = el("div", { className: "field-error", text: errMessage || "" });
    const connectBtn = el("button", { type: "button", className: "btn btn-primary", text: "验证并加载" });

    const tryConnect = async () => {
      const tok = tokInput.value.trim();
      if (!tok) {
        errLine.textContent = "请输入本地访问 Token，或从 Collie 主界面左下侧栏打开本插件。";
        return;
      }
      connectBtn.disabled = true;
      connectBtn.textContent = "验证中…";
      errLine.textContent = "";
      saveDirectToken(tok);
      const ok = await bootLoadData();
      if (!ok) {
        saveDirectToken("");
        connectBtn.disabled = false;
        connectBtn.textContent = "验证并加载";
        errLine.textContent = "Token 校验未通过（401），请确认后重试或通过 Collie 侧栏访问。";
      }
    };

    connectBtn.addEventListener("click", tryConnect);
    tokInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        tryConnect();
      }
    });

    host.replaceChildren(
      el(
        "div",
        { className: "auth-gate-card" },
        el("h3", { className: "auth-gate-title", text: "需要本地鉴权才能直连访问" }),
        el("p", {
          className: "auth-gate-desc",
          text: "当前直接访问了插件回环端口。为保护本机工作流与运行产物，直连 /api/* 接口默认开启本地鉴权。",
        }),
        el("p", {
          className: "auth-gate-desc",
          text: "推荐方式：打开 Collie 主界面，从左下侧栏点击「Workflow Runner」进入（自动经由受信任代理鉴权，无需手动输入凭据）。",
        }),
        el(
          "p",
          { className: "auth-gate-desc" },
          "Token 获取位置：打开 ",
          el("code", { className: "auth-gate-path", text: "~/.collie/workflow-runner/runtime.json" }),
          " 复制其中的 ",
          el("code", { className: "auth-gate-path", text: "api_token" }),
          " 字段（或使用 ",
          el("code", { className: "auth-gate-path", text: "~/.collie/token" }),
          "）。"
        ),
        el(
          "div",
          { className: "field" },
          el("label", { className: "field-label", text: "输入本地 api_token 继续直连（仅存当前会话 sessionStorage）" }),
          tokInput
        ),
        errLine,
        el("div", { className: "card-row" }, el("span", { className: "field-hint", text: "Token 绝不会写入地址栏 URL" }), connectBtn)
      )
    );
    host.classList.remove("hidden");
    showErrorBanner("");
    if (isMobileViewport()) setMobilePane("canvas");
  }

  function hideAuthGateStage() {
    state.authBlocked = false;
    setAuthLockedChrome(false);
    const host = $("auth-gate-stage");
    if (host) {
      host.classList.add("hidden");
      host.replaceChildren();
    }
  }

  // ---- Initialize DAG Canvas & Edit History ----
  let dagCanvas = null;
  const editHistory = new EditHistory({ maxSize: 80, mergeWindowMs: 800 });

  function captureEditorSnapshot() {
    return {
      model: state.workflowModel,
      yamlText: state.yamlText,
      yamlDirtyFromText: state.yamlDirtyFromText,
      selectedStepId: state.selectedStepId,
      selectedEdge: state.selectedEdge,
    };
  }

  function renderHistoryButtons() {
    const undoBtn = $("btn-undo");
    const redoBtn = $("btn-redo");
    if (!undoBtn || !redoBtn) return;
    const isEdit = state.mode === "edit" && Boolean(state.activeWorkflowId);
    const canU = isEdit && editHistory.canUndo();
    const canR = isEdit && editHistory.canRedo();
    undoBtn.disabled = !canU;
    redoBtn.disabled = !canR;
    const uLabel = editHistory.peekUndoLabel();
    const rLabel = editHistory.peekRedoLabel();
    undoBtn.title = canU
      ? `撤销：${uLabel || "上一步操作"} (Ctrl/Cmd+Z)`
      : "暂无可撤销操作 (Ctrl/Cmd+Z)";
    redoBtn.title = canR
      ? `重做：${rLabel || "下一步操作"} (Ctrl/Cmd+Shift+Z / Ctrl+Y)`
      : "暂无可重做操作 (Ctrl/Cmd+Shift+Z / Ctrl+Y)";
  }

  async function applyHistorySnapshot(snap, toastPrefix) {
    if (!snap) return;
    state.workflowModel = snap.model;
    state.yamlText = snap.yamlText || "";
    state.yamlDirtyFromText = Boolean(snap.yamlDirtyFromText);
    state.selectedStepId = snap.selectedStepId || null;
    state.selectedEdge = snap.selectedEdge || null;
    if (
      state.workflowModel &&
      Array.isArray(state.workflowModel.steps) &&
      state.workflowModel.steps.length > 0
    ) {
      if (!state.workflowModel.steps.some((s) => s.id === state.selectedStepId)) {
        state.selectedStepId = state.workflowModel.steps[0].id;
      }
      if (state.selectedEdge) {
        const edgeStillExists = state.workflowModel.steps.some(
          (s) =>
            s.id === state.selectedEdge.to &&
            Array.isArray(s.needs) &&
            s.needs.includes(state.selectedEdge.from)
        );
        if (!edgeStillExists) state.selectedEdge = null;
      }
    } else {
      state.selectedEdge = null;
    }

    state.dirty = editHistory.isDirty();
    if (state.view === "yaml") {
      if (state.workflowModel && !state.yamlDirtyFromText) {
        await syncModelToYaml();
      } else {
        syncYamlTextarea(state.yamlText);
      }
    } else {
      syncYamlTextarea(state.yamlText);
    }
    renderAll();
    scheduleModelValidation();
    const detail = snap.actionLabel ? `：${snap.actionLabel}` : "";
    showToast(`${toastPrefix}${detail}`);
  }

  async function performUndo() {
    if (state.mode !== "edit") return;
    if (!editHistory.canUndo()) {
      showToast("没有可撤销的编辑操作");
      return;
    }
    const snap = editHistory.undo();
    await applyHistorySnapshot(snap, "已撤销");
  }

  async function performRedo() {
    if (state.mode !== "edit") return;
    if (!editHistory.canRedo()) {
      showToast("没有可重做的编辑操作");
      return;
    }
    const snap = editHistory.redo();
    await applyHistorySnapshot(snap, "已重做");
  }

  function commitModelMutation({
    label = "编辑工作流",
    mergeKey = null,
    redrawDag = true,
    refreshInspector = false,
    autoFit = false,
  } = {}) {
    state.yamlDirtyFromText = false;
    editHistory.record(captureEditorSnapshot(), { label, mergeKey });
    state.dirty = editHistory.isDirty();
    renderTopbar();
    renderHistoryButtons();
    if (redrawDag) renderDag({ autoFit });
    if (refreshInspector) renderEditInspector();
    scheduleModelValidation();
  }

  function handleConnectEdge(fromId, toId) {
    if (state.mode === "review" && !state.reviewDragLocked && state.activeDraftId) {
      patchActiveDraft(
        [{ op: "rewire", add: [[fromId, toId]] }],
        `连接 ${fromId} → ${toId}`
      );
      return;
    }
    if (state.mode !== "edit" || !state.workflowModel || !Array.isArray(state.workflowModel.steps)) return;
    if (!addDependencyEdgeFn) return;
    const res = addDependencyEdgeFn(state.workflowModel.steps, fromId, toId);
    if (!res.ok) {
      showToast(res.reason || "无法建立该依赖连接", "err");
      return;
    }
    state.selectedEdge = { from: fromId, to: toId };
    state.selectedStepId = toId;
    commitModelMutation({
      label: `连接 ${fromId} → ${toId}`,
      redrawDag: true,
      refreshInspector: true,
    });
    showToast(`已建立依赖：${fromId} → ${toId}`, "ok");
  }

  function handleDeleteEdge(fromId, toId) {
    if (state.mode === "review" && !state.reviewDragLocked && state.activeDraftId) {
      state.selectedEdge = null;
      patchActiveDraft(
        [{ op: "rewire", remove: [[fromId, toId]] }],
        `断开 ${fromId} → ${toId}`
      );
      return;
    }
    if (state.mode !== "edit" || !state.workflowModel || !Array.isArray(state.workflowModel.steps)) return;
    if (!removeDependencyEdgeFn) return;
    const res = removeDependencyEdgeFn(state.workflowModel.steps, fromId, toId);
    if (!res.changed) return;
    if (state.selectedEdge && state.selectedEdge.from === fromId && state.selectedEdge.to === toId) {
      state.selectedEdge = null;
    }
    commitModelMutation({
      label: `断开 ${fromId} → ${toId}`,
      redrawDag: true,
      refreshInspector: true,
    });
    showToast(`已断开依赖：${fromId} → ${toId}`);
  }

  function handleAutoLayout() {
    if (!dagCanvas) return;
    if (state.mode !== "edit" || !state.workflowModel || !Array.isArray(state.workflowModel.steps)) {
      renderDag({ autoFit: true });
      showToast("已按拓扑分层居中适配");
      return;
    }
    const hadCustom = state.workflowModel.steps.some((s) => hasValidCoordFn(s));
    if (hadCustom) {
      clearCustomCoords(state.workflowModel.steps);
      commitModelMutation({
        label: "自动排版",
        redrawDag: true,
        autoFit: true,
      });
      showToast("已按拓扑分层重新排版（可撤销）", "ok");
    } else {
      renderDag({ autoFit: true });
      showToast("已按拓扑分层居中适配");
    }
  }

  function initCanvas() {
    dagCanvas = new DagCanvas({
      viewportEl: $("dag-viewport"),
      worldEl: $("dag-world"),
      edgesEl: $("dag-edges"),
      nodesEl: $("dag-nodes"),
      emptyEl: $("dag-empty"),
      zoomLabelEl: $("zoom-label"),
      onSelectStep: (stepId) => {
        state.selectedStepId = stepId;
        state.selectedEdge = null;
        if (state.mode === "edit") {
          state.editTab = "node";
        } else if (state.mode === "review") {
          state.reviewTab = "tune";
        }
        renderAll();
        if (isMobileViewport()) {
          setMobilePane("detail");
        }
      },
      onSelectEdge: (edge) => {
        if (state.mode !== "edit" && !(state.mode === "review" && !state.reviewDragLocked)) return;
        state.selectedEdge = edge;
        renderDag({ autoFit: false });
      },
      onNodeDragEnd: (stepId, nextPos) => {
        if (state.mode === "review" && !state.reviewDragLocked && state.activeDraftId) {
          patchActiveDraft(
            [{ op: "update_step", step_id: stepId, fields: { x: nextPos.x, y: nextPos.y } }],
            `调整节点坐标 ${stepId}`,
            { silentToast: true }
          );
          return;
        }
        if (state.mode !== "edit" || !state.workflowModel) return;
        const step = (state.workflowModel.steps || []).find((s) => s.id === stepId);
        if (!step) return;
        step.x = nextPos.x;
        step.y = nextPos.y;
        commitModelMutation({
          label: `移动节点 ${stepId}`,
          redrawDag: false,
        });
      },
      onConnectEdge: (fromId, toId) => {
        handleConnectEdge(fromId, toId);
      },
      onConnectRejected: (_fromId, _toId, check) => {
        showToast((check && check.reason) || "该连接非法，已阻止", "err");
      },
      onInputPortDragAttempt: () => {
        showToast("请从节点底部或右侧的输出端口拖出连线", "warn", { durationMs: 2800 });
      },
      onDeleteEdge: (fromId, toId) => {
        handleDeleteEdge(fromId, toId);
      },
      onSelectConditionEdge: (targetId, edge) => {
        state.selectedStepId = targetId;
        state.selectedEdge = null;
        if (state.mode === "edit") {
          state.editTab = "node";
          renderAll();
          if (isMobileViewport()) setMobilePane("detail");
          requestAnimationFrame(() => {
            const whenInput = $("field-step-when");
            if (whenInput) {
              whenInput.focus();
              whenInput.select();
            }
          });
        } else if (state.mode === "review") {
          state.reviewTab = "tune";
          renderAll();
          if (isMobileViewport()) setMobilePane("detail");
        } else {
          state.runTab = "step";
          renderAll();
          if (isMobileViewport()) setMobilePane("detail");
          if (edge && edge.when) {
            showToast(`条件表达式：${edge.when}`);
          }
        }
      },
    });
  }

  // ---- Data Loading (Strictly Read-Only GET) ----
  async function loadMeta() {
    state.meta = await api("api/meta");
    $("meta-version").textContent = `v${state.meta.version || "0.4.0"}`;
  }

  function syncLocationQuery({ wf = null, mode = null, run = null } = {}) {
    try {
      if (!window.history || typeof window.history.replaceState !== "function") return;
      const url = new URL(window.location.href);
      url.searchParams.delete("wf");
      url.searchParams.delete("mode");
      url.searchParams.delete("run");
      if (run) {
        url.searchParams.set("run", run);
      } else if (wf) {
        url.searchParams.set("wf", wf);
        if (mode === "review") url.searchParams.set("mode", "review");
      }
      window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    } catch (_) {
      /* ignore */
    }
  }

  async function loadDraftList({ incremental = false } = {}) {
    try {
      const data = await api("api/drafts");
      const nextDrafts = data.drafts || [];
      const nextInvalid = data.invalid || [];
      const nextSig = draftListFingerprint(nextDrafts) + "|" + nextInvalid.map((i) => i.id).join(",");
      state.drafts = nextDrafts;
      state.invalidDrafts = nextInvalid;
      if (!incremental || nextSig !== state.lastDraftListSig) {
        state.lastDraftListSig = nextSig;
        renderDraftList();
      }
    } catch (_) {
      if (!incremental) {
        state.drafts = [];
        state.invalidDrafts = [];
        renderDraftList();
      }
    }
  }

  async function selectDraft(wfId, { autoFit = true, fallbackToWorkflow = false } = {}) {
    if (state.dirty && state.mode === "edit") {
      const ok = await confirmModal({
        title: "存在未保存的工作流改动",
        message: "切换到审阅台查看草案将保留你的编辑态选择，但若后续操作可能覆盖，建议先保存或放弃。确定继续进入审阅台吗？",
        confirmText: "继续进入审阅台",
      });
      if (!ok) return false;
    }

    const seq = ++state.draftFetchSeq;
    try {
      const data = await api(`api/drafts/${encodeURIComponent(wfId)}`);
      if (seq !== state.draftFetchSeq) return false;
      state.mode = "review";
      state.view = "dag";
      state.activeRunId = null;
      state.activeRun = null;
      state.lastActiveRunSig = "";
      state.activeDraftId = data.id;
      state.activeDraft = data;
      state.activeDraftEtag = data.etag || null;
      state.reviewDragLocked = true;
      state.reviewTab = "overview";
      state.selectedStepId = null;
      state.selectedEdge = null;
      closeValidationDrawer();
      showErrorBanner("");
      syncLocationQuery({ wf: data.id, mode: "review" });
      renderAll({ autoFit });
      if (isMobileViewport()) setMobilePane("canvas");
      return true;
    } catch (err) {
      if (err && err.status === 404 && fallbackToWorkflow) {
        const hasActive = state.workflows.some((w) => w.id === wfId);
        if (hasActive) {
          showToast(`草案「${wfId}」已批准或不存在，已打开正式工作流`, "warn");
          await selectWorkflow(wfId, { force: true });
          return false;
        }
      }
      showErrorBanner(`加载待审草案失败: ${(err && err.message) || err}`);
      return false;
    }
  }

  function openDraftConflictModal(wfId, code, errMessage, { onForceApprove = null } = {}) {
    const isDrift = code === "base_drift";
    const footNodes = [
      el("button", { type: "button", className: "btn btn-ghost", text: "取消", onClick: closeModal }),
      el("button", {
        type: "button",
        className: "btn btn-secondary",
        text: "刷新最新草案",
        onClick: async () => {
          closeModal({ invokeOnClose: false });
          await loadDraftList();
          await selectDraft(wfId, { autoFit: false });
          showToast("已刷新最新草案版本", "ok");
        },
      }),
    ];
    if (isDrift && typeof onForceApprove === "function") {
      footNodes.push(
        el("button", {
          type: "button",
          className: "btn btn-danger",
          text: "忽略基线漂移并强制批准",
          onClick: async () => {
            closeModal({ invokeOnClose: false });
            await onForceApprove();
          },
        })
      );
    }
    openModal({
      title: isDrift ? "线上基线已变更 (409 base_drift)" : "草案版本冲突 (409 ETag)",
      bodyNodes: [
        el("div", { className: "muted", text: errMessage }),
        el("div", {
          className: "muted",
          text: isDrift
            ? "线上 active 工作流在草案创建后已被修改。请核对语义 Diff，或点击「忽略基线漂移并强制批准」覆盖上线（旧版仍会自动备份至 revisions/）。"
            : "该草案已在其他会话（如 Collie Router）中被更新。请刷新获取最新草案后再提交微调或批准。",
        }),
      ],
      footNodes,
    });
  }

  async function patchActiveDraft(ops, label = "微调草案", { silentToast = false } = {}) {
    if (state.mode !== "review" || !state.activeDraftId || state.draftBusy) return false;
    const wfId = state.activeDraftId;
    state.draftBusy = true;
    renderReviewUI();
    try {
      const updated = await api(`api/drafts/${encodeURIComponent(wfId)}`, {
        method: "PATCH",
        body: {
          ops,
          expected_etag: state.activeDraftEtag,
          updated_by: "human",
        },
      });
      state.activeDraft = updated;
      state.activeDraftEtag = updated.etag || null;
      showErrorBanner("");
      closeValidationDrawer();
      await loadDraftList();
      renderAll({ autoFit: false });
      if (!silentToast) {
        showToast(`已保存微调：${label} · Diff 已刷新`, "ok");
      }
      return true;
    } catch (err) {
      const code = err.data && err.data.code;
      if (err.status === 409) {
        openDraftConflictModal(wfId, code || "etag_conflict", err.message);
      } else {
        const errs = (err.data && Array.isArray(err.data.details) && err.data.details) || [err.message];
        state.validationErrors = errs;
        showErrorBanner(`微调校验未通过：${errs.map((e) => formatValidationError(e)).join(" ｜ ")}`, {
          showAllBtn: errs.length > 1,
        });
        showToast(`保存微调失败：${err.message}`, "err");
      }
      return false;
    } finally {
      state.draftBusy = false;
      renderReviewUI();
    }
  }

  async function patchDraftInputDefault(inputName, ispec, nextDefault) {
    const specPayload = {
      type: (ispec && ispec.type) || "string",
      required: Boolean(ispec && ispec.required),
      default: nextDefault,
    };
    if (ispec && ispec.description) specPayload.description = ispec.description;
    if (ispec && Array.isArray(ispec.enum) && ispec.enum.length > 0) specPayload.enum = ispec.enum;
    await patchActiveDraft(
      [{ op: "upsert_input", name: inputName, spec: specPayload }],
      `更新入参 ${inputName} 默认值`
    );
  }

  function openReviewTextModal({ title, value, placeholder = "", onSave }) {
    const ta = el("textarea", {
      className: "textarea mono code-block-lg",
      rows: "14",
      value: value || "",
      placeholder,
    });
    const doSave = () => {
      closeModal({ invokeOnClose: false });
      if (typeof onSave === "function") onSave(ta.value);
    };
    openModal({
      title,
      wide: true,
      bodyNodes: [
        ta,
        el("div", { className: "field-hint", text: "快捷键 Ctrl/Cmd + Enter 保存并写回草案" }),
      ],
      footNodes: [
        el("button", { type: "button", className: "btn btn-ghost", text: "取消", onClick: closeModal }),
        el("button", { type: "button", className: "btn btn-primary", text: "保存并刷新 Diff", onClick: doSave }),
      ],
      onSubmit: doSave,
    });
  }

  function openDraftYamlModal() {
    if (!state.activeDraft || !state.activeDraft.draft) return;
    const rawYaml = state.activeDraft.draft.yaml || "";
    const unified = state.activeDraft.unified_diff || "";
    const host = el("div");
    let tab = "yaml";
    const renderBody = () => {
      if (tab === "diff" && unified) {
        const lines = reviewApi.parseUnifiedDiffLines ? reviewApi.parseUnifiedDiffLines(unified) : [];
        host.replaceChildren(
          el(
            "div",
            { className: "unified-diff-box mono code-block-lg" },
            ...lines.map((ln) => el("div", { className: `udiff-line udiff-${ln.kind}`, text: ln.text || " " }))
          )
        );
      } else {
        host.replaceChildren(el("pre", { className: "code-block code-block-lg", text: rawYaml }));
      }
    };
    renderBody();

    const btnYaml = el("button", { type: "button", className: "seg-btn active", text: "草案 YAML 源码" });
    const btnDiff = el("button", {
      type: "button",
      className: "seg-btn",
      text: "Unified Diff",
      disabled: !unified,
    });
    btnYaml.addEventListener("click", () => {
      tab = "yaml";
      btnYaml.classList.add("active");
      btnDiff.classList.remove("active");
      renderBody();
    });
    btnDiff.addEventListener("click", () => {
      tab = "diff";
      btnDiff.classList.add("active");
      btnYaml.classList.remove("active");
      renderBody();
    });

    openModal({
      title: `高级视图 · ${state.activeDraftId} 草案 YAML`,
      wide: true,
      bodyNodes: [
        el(
          "div",
          { className: "card-row" },
          el("span", { className: "field-hint mono", text: state.activeDraft.source_path || "" }),
          el("div", { className: "segmented" }, btnYaml, btnDiff)
        ),
        host,
      ],
      footNodes: [
        el("button", {
          type: "button",
          className: "btn btn-secondary",
          text: "复制 YAML",
          onClick: () => copyText(rawYaml, "已复制草案 YAML 源码"),
        }),
        el("button", { type: "button", className: "btn btn-primary", text: "关闭", onClick: closeModal }),
      ],
    });
  }

  async function approveActiveDraft({ startAfter = false, inputs = null, bump = null, force = false } = {}) {
    if (state.mode !== "review" || !state.activeDraftId || state.draftBusy) return false;
    const wfId = state.activeDraftId;
    state.draftBusy = true;
    renderReviewUI();
    try {
      const body = {
        expected_etag: state.activeDraftEtag,
        start_after: Boolean(startAfter),
        force: Boolean(force),
      };
      if (bump) body.bump = bump;
      if (startAfter && inputs) body.inputs = inputs;

      const res = await api(`api/drafts/${encodeURIComponent(wfId)}/approve`, {
        method: "POST",
        body,
      });

      state.activeDraftId = null;
      state.activeDraft = null;
      state.activeDraftEtag = null;
      await Promise.all([loadDraftList(), loadWorkflowList()]);

      if (startAfter && res.started && res.started.run_id) {
        await loadRunList();
        await selectRun(res.started.run_id, { autoFit: true });
        showHookToast(
          `已批准启用「${res.name || res.id}」v${res.version} 并启动试跑 ${res.started.run_id}`,
          res.hook,
          res.started.run_id
        );
      } else if (startAfter && res.start_failed) {
        await selectWorkflow(res.id, { force: true });
        const startErrMsg = res.start_error || "启动试跑失败";
        showToast(`已批准启用「${res.name || res.id}」v${res.version}，但启动试跑失败：${startErrMsg}`, "err");
        showErrorBanner(`草案已批准上线，但试跑启动失败：${startErrMsg}`);
      } else {
        await selectWorkflow(res.id, { force: true });
        showToast(`已批准启用工作流「${res.name || res.id}」v${res.version}`, "ok");
      }
      return true;
    } catch (err) {
      const code = err.data && err.data.code;
      if (err.status === 409) {
        openDraftConflictModal(wfId, code || "etag_conflict", err.message, {
          onForceApprove:
            code === "base_drift"
              ? () => approveActiveDraft({ startAfter, inputs, bump, force: true })
              : null,
        });
      } else {
        showToast(`批准失败：${err.message}`, "err");
        showErrorBanner(`批准草案失败：${err.message}`);
      }
      return false;
    } finally {
      state.draftBusy = false;
      renderReviewUI();
    }
  }

  function openApproveAndRunModal() {
    if (!state.activeDraft || !state.activeDraft.draft || !state.activeDraft.draft.spec) return;
    const spec = state.activeDraft.draft.spec;
    const inputsSchema = spec.inputs || {};
    const inputValues = {};
    const fields = [];
    const errBox = el("div", { className: "field-error" });

    const bumpSel = el(
      "select",
      { className: "select" },
      el("option", { value: "", text: `保持当前版本 (v${spec.version || "0.1.0"})` }),
      el("option", { value: "patch", text: "递增修订号 (+patch)" }),
      el("option", { value: "minor", text: "递增次版本号 (+minor)" })
    );

    const keys = Object.keys(inputsSchema);
    if (keys.length === 0) {
      fields.push(el("div", { className: "muted", text: "该工作流无需填写额外入参，批准后将立即启动试跑。" }));
    } else {
      for (const key of keys) {
        const ispec = inputsSchema[key];
        const initial =
          ispec.default !== undefined && ispec.default !== null ? String(ispec.default) : "";
        inputValues[key] = initial;
        let ctrl;
        if (Array.isArray(ispec.enum) && ispec.enum.length > 0) {
          ctrl = el("select", { className: "select" });
          if (!ispec.required) ctrl.appendChild(el("option", { value: "", text: "-- 可选 --" }));
          for (const opt of ispec.enum) {
            const rawOpt = String(opt);
            const o = el("option", { value: rawOpt, text: ENUM_VALUE_LABELS[rawOpt] || rawOpt });
            if (rawOpt === initial) o.selected = true;
            ctrl.appendChild(o);
          }
          inputValues[key] = ctrl.value;
          ctrl.addEventListener("change", () => {
            inputValues[key] = ctrl.value;
          });
        } else if (ispec.type === "boolean") {
          ctrl = el("select", { className: "select" });
          if (!ispec.required && initial === "") {
            ctrl.appendChild(el("option", { value: "", text: "-- 未设置 --" }));
          }
          ctrl.appendChild(el("option", { value: "true", text: "是 (true)" }));
          ctrl.appendChild(el("option", { value: "false", text: "否 (false)" }));
          ctrl.value = initial === "true" || initial === "false" ? initial : ispec.required ? "false" : "";
          inputValues[key] = ctrl.value;
          ctrl.addEventListener("change", () => {
            inputValues[key] = ctrl.value;
          });
        } else {
          ctrl = el("input", {
            className: "input mono",
            type: ispec.type === "integer" || ispec.type === "number" ? "number" : "text",
            value: initial,
            placeholder: ispec.description || `输入 ${key}`,
          });
          ctrl.addEventListener("input", () => {
            inputValues[key] = ctrl.value;
          });
        }
        const primaryText = ispec.description
          ? `${ispec.description}${ispec.required ? " *" : ""}`
          : `${key}${ispec.required ? " *" : ""}`;
        fields.push(
          el(
            "div",
            { className: "field" },
            el(
              "label",
              { className: "field-label" },
              el("span", { text: primaryText }),
              el("span", { className: "field-hint mono", text: `${key} · ${ispec.type}` })
            ),
            ctrl
          )
        );
      }
    }

    const doApproveRun = async () => {
      errBox.textContent = "";
      for (const [key, ispec] of Object.entries(inputsSchema)) {
        const val = inputValues[key];
        if (ispec.required && ispec.type === "string" && (!val || !String(val).trim())) {
          errBox.textContent = `必填项「${ispec.description || key}」(${key}) 不能为空`;
          return;
        }
      }
      const payloadInputs = {};
      for (const [k, v] of Object.entries(inputValues)) {
        if (v !== "" && v !== undefined && v !== null) payloadInputs[k] = v;
      }
      closeModal({ invokeOnClose: false });
      await approveActiveDraft({
        startAfter: true,
        inputs: payloadInputs,
        bump: bumpSel.value || null,
      });
    };

    openModal({
      title: `批准并试跑 · ${spec.name || spec.id}`,
      bodyNodes: [
        ...fields,
        el("div", { className: "field" }, el("label", { className: "field-label", text: "版本号策略" }), bumpSel),
        errBox,
      ],
      footNodes: [
        el("button", { type: "button", className: "btn btn-ghost", text: "取消", onClick: closeModal }),
        el("button", { type: "button", className: "btn btn-primary", text: "▶ 批准并立即试跑", onClick: doApproveRun }),
      ],
      onSubmit: doApproveRun,
    });
  }

  function openRejectDraftModal(prefillStepId = null, prefillComment = "") {
    if (!state.activeDraft || !state.activeDraft.draft || !state.activeDraft.draft.spec) return;
    const spec = state.activeDraft.draft.spec;
    const steps = Array.isArray(spec.steps) ? spec.steps : [];

    const stepSel = el(
      "select",
      { className: "select" },
      el("option", { value: "", text: "整个工作流草案（不限定单步）" }),
      ...steps.map((s) => el("option", { value: s.id, text: `${s.title || s.id} (${s.id})` }))
    );
    if (prefillStepId && steps.some((s) => s.id === prefillStepId)) {
      stepSel.value = prefillStepId;
    }

    const commentIn = el("textarea", {
      className: "textarea textarea-sm",
      rows: "3",
      value: prefillComment || "",
      placeholder: "例如：请把 independent_review 改成只读，且把 auto_fix 放在单测失败后再触发",
    });
    const notifyChk = el("input", { type: "checkbox", checked: true });
    const errBox = el("div", { className: "field-error" });

    let submitBtn = null;
    const doReject = async () => {
      const comment = commentIn.value.trim();
      if (!comment) {
        errBox.textContent = "请填写具体修改意见，便于 Collie Router 精准 patch 草案";
        return;
      }
      errBox.textContent = "";
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = "提交中…";
      }
      try {
        const res = await api(`api/drafts/${encodeURIComponent(state.activeDraftId)}/reject`, {
          method: "POST",
          body: {
            comment,
            step_id: stepSel.value || null,
            notify_router: notifyChk.checked,
          },
        });
        state.activeDraft = res;
        state.activeDraftEtag = res.etag || null;
        closeModal({ invokeOnClose: false });
        await loadDraftList();
        renderAll({ autoFit: false });
        showHookToast("已记录批注并退回 Router 修改", res.hook);
      } catch (err) {
        errBox.textContent = err.message;
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = "↩ 退回 Router 修改";
        }
      }
    };

    submitBtn = el("button", {
      type: "button",
      className: "btn btn-primary",
      text: "↩ 退回 Router 修改",
      onClick: doReject,
    });

    openModal({
      title: `退回 Router 修改 · ${spec.name || spec.id}`,
      bodyNodes: [
        el("div", { className: "field" }, el("label", { className: "field-label", text: "关联步骤（可选）" }), stepSel),
        el("div", { className: "field" }, el("label", { className: "field-label", text: "修改批注（必填）" }), commentIn),
        el("label", { className: "checkbox-label" }, notifyChk, "立即通过 Hook 唤醒 Collie Router 按批注 patch 草案"),
        errBox,
      ],
      footNodes: [
        el("button", { type: "button", className: "btn btn-ghost", text: "取消", onClick: closeModal }),
        submitBtn,
      ],
      onSubmit: doReject,
    });
  }

  async function discardActiveDraft() {
    if (state.mode !== "review" || !state.activeDraftId || state.draftBusy) return;
    const wfId = state.activeDraftId;
    const ok = await confirmModal({
      title: `丢弃待审草案「${wfId}」`,
      message: "确定删除该旁路草案吗？此操作不会影响任何已上线的 active 工作流。",
      confirmText: "确认丢弃草案",
      danger: true,
    });
    if (!ok) return;

    state.draftBusy = true;
    renderReviewUI();
    try {
      await api(`api/drafts/${encodeURIComponent(wfId)}`, {
        method: "DELETE",
        body: { expected_etag: state.activeDraftEtag },
      });
      state.activeDraftId = null;
      state.activeDraft = null;
      state.activeDraftEtag = null;
      await loadDraftList();
      showToast(`已丢弃草案 ${wfId}`, "ok");
      if (state.drafts.length > 0) {
        await selectDraft(state.drafts[0].id, { autoFit: true });
      } else if (state.workflows.length > 0) {
        await selectWorkflow(state.workflows[0].id, { force: true });
      } else {
        state.mode = "edit";
        syncLocationQuery({});
        renderAll();
      }
    } catch (err) {
      if (err.status === 409) {
        openDraftConflictModal(wfId, (err.data && err.data.code) || "etag_conflict", err.message);
      } else {
        showToast(`丢弃草案失败：${err.message}`, "err");
      }
    } finally {
      state.draftBusy = false;
      renderReviewUI();
    }
  }

  async function createRevisionDraftFromActive() {
    if (!state.activeWorkflowId) return;
    const wfId = state.activeWorkflowId;
    if (state.drafts.some((d) => d.id === wfId)) {
      await selectDraft(wfId, { autoFit: true });
      showToast(`已打开既有待审草案「${wfId}」`);
      return;
    }
    try {
      const res = await api("api/drafts", {
        method: "POST",
        body: {
          id: wfId,
          from_active: true,
          change_note: "从线上工作流创建的修订草案",
          updated_by: "human",
        },
      });
      await loadDraftList();
      await selectDraft(res.id, { autoFit: true });
      showToast(`已为「${wfId}」创建修订草案，进入 30 秒审阅台`, "ok");
    } catch (err) {
      if (err.status === 409) {
        await loadDraftList();
        await selectDraft(wfId, { autoFit: true });
      } else {
        showToast(`创建修订草案失败：${err.message}`, "err");
      }
    }
  }

  function toggleReviewDragLock() {
    if (state.mode !== "review") return;
    state.reviewDragLocked = !state.reviewDragLocked;
    state.selectedEdge = null;
    renderAll({ autoFit: false });
    showToast(
      state.reviewDragLocked
        ? "已锁定画布（防止点选节点时误拖或断边）"
        : "已解锁高级拓扑编辑（可拖动节点或拖拽端口调整连线）",
      state.reviewDragLocked ? "" : "warn"
    );
  }

  async function loadEngines() {
    try {
      const data = await api("api/engines");
      const list = Array.isArray(data && data.engines) ? data.engines : [];
      state.engines = list.length > 0 ? list : DEFAULT_FALLBACK_ENGINES.slice();
      state.currentEngine = String((data && data.current) || "").trim();
      state.defaultWorkerKind =
        String((data && data.default_worker_kind) || "").trim() ||
        (state.meta && state.meta.default_worker_kind) ||
        "claude";
    } catch (_) {
      state.engines = DEFAULT_FALLBACK_ENGINES.slice();
      state.defaultWorkerKind = (state.meta && state.meta.default_worker_kind) || "claude";
    }
  }

  async function loadTemplates() {
    try {
      const data = await api("api/templates");
      state.templates = data.templates || [];
    } catch (_) {
      state.templates = [];
    }
  }

  function renderRunWorkflowFilter() {
    const sel = $("run-workflow-filter");
    if (!sel) return;
    const opts = buildWorkflowFilterOptions(state.workflows, state.runs, state.runWorkflowFilter);
    const sig = opts.map((o) => `${o.value}\t${o.label}`).join("\n");
    if (sig !== state.lastWorkflowFilterSig) {
      state.lastWorkflowFilterSig = sig;
      const nodes = opts.map((o) => {
        const opt = document.createElement("option");
        opt.value = o.value;
        opt.textContent = o.label;
        return opt;
      });
      sel.replaceChildren(...nodes);
    }
    if (sel.value !== (state.runWorkflowFilter || "")) {
      sel.value = state.runWorkflowFilter || "";
    }
  }

  async function loadWorkflowList() {
    const data = await api("api/workflows");
    state.workflows = data.workflows || [];
    state.invalidWorkflows = data.invalid || [];
    renderWorkflowList();
    renderRunWorkflowFilter();
  }

  async function loadWaitingGateSummary() {
    try {
      const data = await api("api/runs?status=waiting_gate&limit=50");
      state.waitingGateRuns = data.runs || [];
    } catch (_) {
      state.waitingGateRuns = (state.runs || []).filter((r) => r.status === "waiting_gate");
    }
    renderPendingGateIndicators();
  }

  async function loadRunList({ incremental = false } = {}) {
    const query = buildRunListQuery(state.runFilter, state.runWorkflowFilter, 50);
    const data = await api(query);
    const nextRuns = data.runs || [];
    const nextSig = runListFingerprint(nextRuns);
    state.runs = nextRuns;
    renderRunWorkflowFilter();

    if (state.runFilter === "all" && !state.runWorkflowFilter) {
      state.waitingGateRuns = nextRuns.filter((r) => r.status === "waiting_gate");
      renderPendingGateIndicators();
    } else if (state.runFilter === "waiting_gate" && !state.runWorkflowFilter) {
      state.waitingGateRuns = nextRuns;
      renderPendingGateIndicators();
    } else {
      await loadWaitingGateSummary();
    }

    if (!incremental || nextSig !== state.lastRunListSig) {
      state.lastRunListSig = nextSig;
      renderRunList();
    }
    renderOnboardingCard();
  }

  async function selectWorkflow(wfId, { force = false } = {}) {
    // H1: Clicking the currently active workflow in edit mode must NEVER silently reload & wipe unsaved edits
    if (
      shouldIgnoreWorkflowSelect({
        mode: state.mode,
        activeWorkflowId: state.activeWorkflowId,
        targetWorkflowId: wfId,
        force,
      })
    ) {
      if (isMobileViewport()) setMobilePane("canvas");
      return;
    }

    if (!force && state.dirty && wfId !== state.activeWorkflowId) {
      const ok = await confirmModal({
        title: "存在未保存的工作流改动",
        message: "切换工作流将放弃当前未保存的修改，确定继续吗？",
        confirmText: "放弃改动并切换",
        danger: true,
      });
      if (!ok) return;
    } else if (!force && state.dirty && state.mode === "run" && wfId === state.activeWorkflowId) {
      // Returning to edit mode for the same workflow with unsaved draft: preserve draft instead of reloading!
      backToEditMode();
      return;
    }

    const seq = ++state.wfFetchSeq;
    try {
      const data = await api(`api/workflows/${encodeURIComponent(wfId)}`);
      if (seq !== state.wfFetchSeq) return;
      state.mode = "edit";
      state.activeDraftId = null;
      state.activeDraft = null;
      state.activeDraftEtag = null;
      state.activeRunId = null;
      state.activeRun = null;
      state.lastActiveRunSig = "";
      state.activeWorkflowId = data.id;
      state.activeWorkflowEtag = data.etag || null;
      state.sourcePath = data.source_path || "";
      state.yamlText = data.yaml || "";
      state.yamlDirtyFromText = false;
      state.yamlSyncedWithErrors = false;
      state.dirty = false;
      state.selectedEdge = null;

      if (data.valid && data.spec) {
        state.workflowModel = data.spec;
        state.selectedStepId =
          data.spec.steps && data.spec.steps.length > 0 ? data.spec.steps[0].id : null;
        setValidationBadge(true, []);
      } else {
        state.workflowModel = null;
        state.selectedStepId = null;
        state.view = "yaml";
        setValidationBadge(false, data.errors || ["工作流 YAML 解析失败"]);
      }

      editHistory.reset(captureEditorSnapshot(), { markSaved: true, label: "加载工作流" });
      syncYamlTextarea(state.yamlText);
      const syncEl = $("yaml-sync-status");
      if (syncEl) {
        syncEl.classList.remove("yaml-sync-warn");
        syncEl.textContent = data.valid ? "已加载磁盘版本" : "存在校验错误";
      }
      renderAll({ autoFit: true });
      syncLocationQuery({ wf: data.id });
      if (isMobileViewport()) setMobilePane("canvas");
    } catch (err) {
      showErrorBanner(`加载工作流失败: ${err.message}`);
    }
  }

  async function reloadActiveWorkflowFromDisk() {
    if (!state.activeWorkflowId) return;
    if (state.dirty) {
      const ok = await confirmModal({
        title: "从磁盘重新加载工作流",
        message: "将放弃本地未保存的编辑草稿，并重新加载磁盘上的最新内容，确定继续吗？",
        confirmText: "放弃改动并刷新",
        danger: true,
      });
      if (!ok) return;
    }
    await selectWorkflow(state.activeWorkflowId, { force: true });
    showToast("已从磁盘重新加载最新工作流", "ok");
  }

  async function selectRun(runId, { autoFit = true } = {}) {
    const seq = ++state.runFetchSeq;
    try {
      const data = await api(`api/runs/${encodeURIComponent(runId)}`);
      if (seq !== state.runFetchSeq) return;
      const prevRunId = state.activeRunId;
      state.mode = "run";
      state.view = "dag";
      state.activeDraftId = null;
      state.activeDraft = null;
      state.activeDraftEtag = null;
      state.activeRunId = data.run_id;
      state.activeRun = data;
      state.lastActiveRunSig = runDetailFingerprint(data);

      const steps = data.steps || [];
      if (prevRunId !== runId || !steps.some((s) => s.step_id === state.selectedStepId)) {
        const focus =
          steps.find((s) => s.status === "waiting_gate") ||
          steps.find((s) => s.status === "running") ||
          steps.find((s) => s.status === "failed") ||
          steps[0];
        state.selectedStepId = focus ? focus.step_id : null;
      }
      closeValidationDrawer();
      showErrorBanner("");
      syncLocationQuery({ run: data.run_id });
      renderAll({ autoFit });
      if (isMobileViewport()) {
        const hasWaitingGate = steps.some((s) => s.status === "waiting_gate");
        setMobilePane(hasWaitingGate ? "detail" : "canvas");
      }
    } catch (err) {
      showErrorBanner(`加载运行详情失败: ${err.message}`);
    }
  }

  function backToEditMode() {
    state.mode = "edit";
    state.activeDraftId = null;
    state.activeDraft = null;
    state.activeDraftEtag = null;
    state.activeRunId = null;
    state.activeRun = null;
    state.lastActiveRunSig = "";
    if (!state.activeWorkflowId && state.workflows.length > 0) {
      selectWorkflow(state.workflows[0].id, { force: true });
      return;
    }
    if (state.workflowModel && state.workflowModel.steps && state.workflowModel.steps.length > 0) {
      if (!state.workflowModel.steps.some((s) => s.id === state.selectedStepId)) {
        state.selectedStepId = state.workflowModel.steps[0].id;
      }
    }
    syncLocationQuery({ wf: state.activeWorkflowId });
    setValidationBadge(state.validationOk, state.validationErrors);
    renderAll({ autoFit: true });
  }

  // ---- YAML <-> DAG Bidirectional Sync & Validation (H2) ----
  function syncYamlTextarea(text) {
    const ta = $("yaml-textarea");
    ta.value = text || "";
    updateYamlGutter();
  }

  function updateYamlGutter() {
    const ta = $("yaml-textarea");
    const lines = Math.max(1, (ta.value || "").split("\n").length);
    const nums = [];
    for (let i = 1; i <= lines; i++) nums.push(String(i));
    $("yaml-gutter").textContent = nums.join("\n");
  }

  async function syncModelToYaml({ canonical = false } = {}) {
    if (!state.workflowModel) return { ok: false, syncedDraft: false, errors: [] };
    try {
      const res = await api("api/workflows/validate", {
        method: "POST",
        body: { workflow: state.workflowModel },
      });
      const syncEl = $("yaml-sync-status");
      if (res.valid) {
        state.yamlText = canonical ? res.canonical_yaml : res.yaml;
        state.yamlDirtyFromText = false;
        state.yamlSyncedWithErrors = false;
        syncYamlTextarea(state.yamlText);
        setValidationBadge(true, []);
        if (syncEl) {
          syncEl.classList.remove("yaml-sync-warn");
          syncEl.textContent = "已与 DAG 同步";
        }
        return { ok: true, syncedDraft: true, errors: [] };
      }

      const errs = res.errors || ["校验失败"];
      setValidationBadge(false, errs);
      if (res.draft_yaml) {
        // H2: Sync best-effort draft YAML so YAML view never displays stale pre-edit source
        state.yamlText = res.draft_yaml;
        state.yamlDirtyFromText = true;
        state.yamlSyncedWithErrors = true;
        syncYamlTextarea(res.draft_yaml);
        if (syncEl) {
          syncEl.classList.add("yaml-sync-warn");
          syncEl.textContent = `已同步草稿（含 ${errs.length} 处未修复错误）`;
        }
        return { ok: false, syncedDraft: true, errors: errs };
      }
      if (syncEl) {
        syncEl.classList.add("yaml-sync-warn");
        syncEl.textContent = "当前模型存在校验错误";
      }
      return { ok: false, syncedDraft: false, errors: errs };
    } catch (err) {
      setValidationBadge(false, [err.message]);
      return { ok: false, syncedDraft: false, errors: [err.message] };
    }
  }

  async function validateYamlText(yamlText) {
    const res = await api("api/workflows/validate", {
      method: "POST",
      body: { yaml: yamlText },
    });
    const syncEl = $("yaml-sync-status");
    if (res.valid && res.spec) {
      state.yamlSyncedWithErrors = false;
      setValidationBadge(true, []);
      if (syncEl) {
        syncEl.classList.remove("yaml-sync-warn");
        syncEl.textContent = "YAML 语法、引用与 DAG 校验通过";
      }
      return res;
    }
    setValidationBadge(false, res.errors || ["YAML 校验失败"]);
    if (syncEl) {
      syncEl.classList.add("yaml-sync-warn");
      syncEl.textContent = `校验未通过（${(res.errors || []).length || 1} 处错误）`;
    }
    return res;
  }

  async function switchView(nextView) {
    if (state.mode === "run" && nextView === "yaml") {
      return;
    }
    if (nextView === state.view) return;

    if (nextView === "yaml") {
      if (state.workflowModel && !state.yamlDirtyFromText && (state.dirty || editHistory.size() > 1)) {
        const synced = await syncModelToYaml();
        if (!synced.ok && !synced.syncedDraft) {
          showToast("无法序列化当前 DAG 草稿，请先修复标红步骤的错误", "err");
          const stepIds = (state.workflowModel.steps || []).map((s) => s.id);
          const loc = parseErrorLocation(synced.errors[0] || "", stepIds);
          if (loc.stepId) {
            state.selectedStepId = loc.stepId;
            state.editTab = "node";
            renderAll();
          }
          return;
        }
        if (!synced.ok && synced.syncedDraft) {
          showToast("已将最新 DAG 草稿同步至 YAML 视图（含未修复校验错误）", "warn");
        }
      }
      state.view = "yaml";
      renderAll();
      return;
    }

    const currentYaml = $("yaml-textarea").value;
    state.yamlText = currentYaml;
    try {
      const res = await validateYamlText(currentYaml);
      if (!res.valid || !res.spec) {
        showToast("YAML 存在错误，修复后才能切回 DAG 视图（点击顶栏错误数可逐条定位）", "err");
        return;
      }
      state.workflowModel = res.spec;
      state.yamlDirtyFromText = false;
      state.yamlSyncedWithErrors = false;
      state.selectedEdge = null;
      if (
        !state.selectedStepId ||
        !(res.spec.steps || []).some((s) => s.id === state.selectedStepId)
      ) {
        state.selectedStepId =
          res.spec.steps && res.spec.steps.length > 0 ? res.spec.steps[0].id : null;
      }
      editHistory.record(captureEditorSnapshot(), { label: "编辑 YAML 源码" });
      state.dirty = editHistory.isDirty();
      state.view = "dag";
      renderAll({ autoFit: true });
    } catch (err) {
      showErrorBanner(`校验 YAML 失败: ${err.message}`);
    }
  }

  async function handleValidateClick() {
    if (state.mode === "run") return;
    try {
      if (state.view === "yaml") {
        const res = await validateYamlText($("yaml-textarea").value);
        if (res.valid) {
          state.workflowModel = res.spec;
          showToast("校验通过：Schema、静态引用与 DAG 无环", "ok");
        } else {
          showToast("校验未通过，点击顶栏错误胶囊可查看全部并定位", "err");
        }
      } else if (state.workflowModel) {
        const res = await syncModelToYaml();
        if (res.ok) showToast("校验通过：Schema、静态引用与 DAG 无环", "ok");
        else showToast("校验未通过，点击顶栏错误胶囊可查看全部并定位", "err");
      }
    } catch (err) {
      showErrorBanner(`校验请求失败: ${err.message}`);
    }
  }

  // ---- Save As / Clone Workflow (H6 & M5) ----
  function openSaveAsWorkflowModal({ sourceTitle = "另存为新工作流", fromCurrentDraft = true } = {}) {
    const baseId = state.activeWorkflowId || (state.workflowModel && state.workflowModel.id) || "custom-flow";
    const baseName = (state.workflowModel && state.workflowModel.name) || baseId;
    const idInput = el("input", {
      className: "input mono",
      value: `${baseId}-copy`,
      placeholder: "例如: my-workflow-v2",
    });
    const nameInput = el("input", {
      className: "input",
      value: `${baseName}（副本）`,
      placeholder: "新工作流显示名称",
    });
    const errBox = el("div", { className: "field-error" });

    const submit = async () => {
      const nextId = idInput.value.trim();
      const nextName = nameInput.value.trim() || nextId;
      if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(nextId)) {
        errBox.textContent = "ID 仅允许小写字母、数字、连字符和下划线（首字符为字母或数字）";
        return;
      }
      errBox.textContent = "";
      try {
        let payload;
        if (fromCurrentDraft && state.view === "yaml") {
          const rawYaml = $("yaml-textarea").value;
          const v = await validateYamlText(rawYaml);
          if (!v.valid || !v.spec) {
            errBox.textContent = "当前 YAML 存在校验错误，请先修复后再另存为新工作流";
            return;
          }
          const clonedSpec = JSON.parse(JSON.stringify(v.spec));
          clonedSpec.id = nextId;
          clonedSpec.name = nextName;
          payload = { workflow: clonedSpec };
        } else if (state.workflowModel) {
          const clonedSpec = JSON.parse(JSON.stringify(state.workflowModel));
          clonedSpec.id = nextId;
          clonedSpec.name = nextName;
          payload = { workflow: clonedSpec };
        } else {
          errBox.textContent = "当前无可保存的有效工作流定义";
          return;
        }
        const created = await api("api/workflows", { method: "POST", body: payload });
        closeModal();
        await loadWorkflowList();
        await selectWorkflow(created.id, { force: true });
        showToast(`已另存为新工作流「${nextName}」(${created.id})`, "ok");
      } catch (err) {
        errBox.textContent = err.message;
      }
    };

    openModal({
      title: sourceTitle,
      bodyNodes: [
        el("div", { className: "field" }, el("label", { className: "field-label", text: "新工作流 ID（写入 ~/.collie/workflows/<id>.yaml）" }), idInput),
        el("div", { className: "field" }, el("label", { className: "field-label", text: "新工作流名称" }), nameInput),
        errBox,
      ],
      footNodes: [
        el("button", { type: "button", className: "btn btn-ghost", text: "取消", onClick: closeModal }),
        el("button", { type: "button", className: "btn btn-primary", text: "确认另存为", onClick: submit }),
      ],
      onSubmit: submit,
    });
  }

  // ---- H6: ETag / Deleted Conflict Resolution Dialog ----
  function openConflictResolutionModal(wfId, code, errMessage) {
    const isDeleted = code === "deleted_conflict";
    openModal({
      title: isDeleted ? "工作流文件已被外部删除" : "保存遇到版本冲突 (409)",
      bodyNodes: [
        el("div", { className: "muted", text: errMessage }),
        el("div", {
          className: "muted",
          text: isDeleted
            ? "请选择保留本地改动另存为新工作流、按当前内容重新写回原文件，或刷新列表："
            : "磁盘上的工作流已在其他会话被修改。请选择处理方式：",
        }),
      ],
      footNodes: [
        el("button", {
          type: "button",
          className: "btn btn-secondary",
          text: "另存为新工作流（保留修改）",
          onClick: () => {
            closeModal({ invokeOnClose: false });
            openSaveAsWorkflowModal({ sourceTitle: "冲突保护 · 另存为新工作流" });
          },
        }),
        el("button", {
          type: "button",
          className: "btn btn-ghost",
          text: isDeleted ? "放弃改动并刷新列表" : "放弃本地修改并加载最新",
          onClick: async () => {
            closeModal({ invokeOnClose: false });
            state.dirty = false;
            await loadWorkflowList();
            if (isDeleted) {
              state.activeWorkflowId = null;
              state.activeWorkflowEtag = null;
              state.workflowModel = null;
              if (state.workflows.length > 0) {
                await selectWorkflow(state.workflows[0].id, { force: true });
              } else {
                renderAll();
              }
            } else {
              await selectWorkflow(wfId, { force: true });
            }
            showToast("已刷新为磁盘最新状态", "ok");
          },
        }),
        el("button", {
          type: "button",
          className: "btn btn-danger",
          text: isDeleted ? "重新写回原工作流" : "强制覆盖磁盘版本",
          onClick: async () => {
            closeModal({ invokeOnClose: false });
            await saveActiveWorkflow({ forceOverwrite: true });
          },
        }),
      ],
    });
  }

  async function saveActiveWorkflow({ silentToast = false, forceOverwrite = false, explicitYaml = null } = {}) {
    if (state.mode === "run") {
      if (!silentToast) showToast("运行态只读，请返回编辑态保存定义");
      return false;
    }
    const wfId = state.activeWorkflowId || (state.workflowModel && state.workflowModel.id);
    if (!wfId) {
      if (!silentToast) showToast("请先选择或新建工作流", "err");
      return false;
    }

    let body;
    if (explicitYaml !== null) {
      state.yamlText = String(explicitYaml);
      body = { yaml: state.yamlText };
    } else if (state.view === "yaml") {
      state.yamlText = $("yaml-textarea").value;
      body = { yaml: state.yamlText };
    } else if (state.workflowModel) {
      body = { workflow: state.workflowModel };
    } else {
      return false;
    }
    if (state.activeWorkflowEtag && !forceOverwrite) {
      body.expected_etag = state.activeWorkflowEtag;
    }

    try {
      const saved = await api(`api/workflows/${encodeURIComponent(wfId)}`, {
        method: "PUT",
        body,
      });
      state.activeWorkflowId = saved.id;
      state.activeWorkflowEtag = saved.etag || null;
      state.workflowModel = saved.spec;
      state.yamlText = saved.yaml;
      state.sourcePath = saved.source_path || state.sourcePath;
      state.yamlDirtyFromText = false;
      state.yamlSyncedWithErrors = false;
      editHistory.markSaved(captureEditorSnapshot());
      state.dirty = editHistory.isDirty();
      syncYamlTextarea(state.yamlText);
      setValidationBadge(true, []);
      await loadWorkflowList();
      renderAll();
      if (!silentToast) {
        const displayName = (saved.spec && saved.spec.name) || saved.id;
        showToast(`已保存工作流「${displayName}」`, "ok");
      }
      return saved;
    } catch (err) {
      const code = err.data && err.data.code;
      if (err.status === 409 && (code === "etag_conflict" || code === "deleted_conflict")) {
        openConflictResolutionModal(wfId, code, err.message);
        return null;
      }
      const errs = (err.data && Array.isArray(err.data.details) && err.data.details) || [err.message];
      setValidationBadge(false, errs);
      showToast(`保存失败：${err.message}`, "err");
      return null;
    }
  }

  async function handleSaveClick() {
    await saveActiveWorkflow({ silentToast: false });
  }

  async function handleDeleteWorkflow(wfId) {
    if (!wfId) return;
    const ok = await confirmModal({
      title: `删除工作流「${wfId}」`,
      message: "确定永久删除该工作流 YAML 定义文件吗？此操作不会删除历史 Run 运行记录。",
      confirmText: "永久删除",
      danger: true,
    });
    if (!ok) return;

    try {
      const delOpts = { method: "DELETE" };
      if (state.activeWorkflowId === wfId && state.activeWorkflowEtag) {
        delOpts.body = { expected_etag: state.activeWorkflowEtag };
      }
      await api(`api/workflows/${encodeURIComponent(wfId)}`, delOpts);
      showToast(`已删除工作流 ${wfId}`, "ok");
      state.dirty = false;
      state.activeWorkflowId = null;
      state.activeWorkflowEtag = null;
      state.workflowModel = null;
      state.selectedEdge = null;
      editHistory.reset(null);
      await loadWorkflowList();
      if (state.workflows.length > 0) {
        await selectWorkflow(state.workflows[0].id, { force: true });
      } else {
        renderAll();
      }
    } catch (err) {
      showToast(`删除失败：${err.message}`, "err");
    }
  }

  // ---- Edit Model Mutations ----
  function markDirty({ redrawDag = true, label = "编辑工作流", mergeKey = null } = {}) {
    commitModelMutation({ label, mergeKey, redrawDag });
  }

  function scheduleModelValidation() {
    clearTimeout(state.validateDebounce);
    state.validateDebounce = setTimeout(async () => {
      if (state.mode !== "edit") return;
      try {
        if (state.view === "yaml") {
          await validateYamlText($("yaml-textarea").value);
        } else if (state.workflowModel) {
          const res = await api("api/workflows/validate", {
            method: "POST",
            body: { workflow: state.workflowModel },
          });
          setValidationBadge(res.valid, res.errors || []);
          if (res.valid && res.canonical_yaml && !state.yamlDirtyFromText) {
            state.yamlText = res.canonical_yaml;
          }
        }
      } catch (_) {
        /* ignore transient errors while typing */
      }
    }, 350);
  }

  function addStepNode(type = "auto") {
    if (state.mode !== "edit" || !state.workflowModel) {
      showToast("请先在编辑态选择一个工作流");
      return;
    }
    const steps = state.workflowModel.steps || [];
    const existing = new Set(steps.map((s) => s.id));
    const base = type === "gate" ? "gate" : "step";
    let idx = steps.length + 1;
    let newId = `${base}_${idx}`;
    while (existing.has(newId)) {
      idx += 1;
      newId = `${base}_${idx}`;
    }

    const selected = steps.find((s) => s.id === state.selectedStepId);
    const defaultNeeds = selected ? [selected.id] : [];

    const newStep =
      type === "gate"
        ? {
            id: newId,
            title: `人工卡点 ${idx}`,
            type: "gate",
            needs: defaultNeeds,
            when: null,
            safety: "read_only",
            worker_kind: "claude",
            effort: "high",
            skills: [],
            timeout_sec: null,
            max_retries: 0,
            prompt: "请审核上游产物并拍板后续动作：",
            options: [
              { label: "批准继续", description: "继续执行下游步骤" },
              { label: "中止跳过", description: "跳过后续动作并结束" },
            ],
          }
        : {
            id: newId,
            title: `执行步骤 ${idx}`,
            type: "auto",
            needs: defaultNeeds,
            when: null,
            safety: "read_only",
            worker_kind:
              (state.workflowModel && state.workflowModel.defaults && state.workflowModel.defaults.worker_kind) ||
              state.defaultWorkerKind ||
              (state.meta && state.meta.default_worker_kind) ||
              "claude",
            effort: (state.meta && state.meta.default_effort) || "high",
            skills: [],
            max_retries: 0,
            prompt: `请执行本步骤任务，并将结构化结果写入 \`{{ steps.${newId}.artifact_path }}/output.json\`。`,
          };

    steps.push(newStep);
    state.workflowModel.steps = steps;
    state.selectedStepId = newId;
    state.selectedEdge = null;
    state.editTab = "node";
    commitModelMutation({
      label: `添加${type === "gate" ? "人工卡点" : "节点"} ${newId}`,
      redrawDag: false,
    });
    renderAll({ autoFit: true });
    showToast(`已添加${type === "gate" ? "人工卡点" : "自动步骤"}：${newId}`);
  }

  async function deleteStepNode(stepId) {
    if (!state.workflowModel || !Array.isArray(state.workflowModel.steps)) return;
    if (state.workflowModel.steps.length <= 1) {
      showToast("工作流至少需要保留 1 个步骤", "err");
      return;
    }

    const target = state.workflowModel.steps.find((s) => s.id === stepId);
    const dependents = state.workflowModel.steps.filter(
      (s) => s.id !== stepId && Array.isArray(s.needs) && s.needs.includes(stepId)
    );
    const detailNodes = [];
    if (dependents.length > 0) {
      detailNodes.push(
        el("div", { className: "field-hint", text: "以下下游节点对它的前置依赖将被一并解除（若 Prompt/when 引用该步骤请同步检查）：" }),
        el(
          "div",
          { className: "chip-list" },
          ...dependents.map((d) => el("span", { className: "tag-chip", text: `${d.title || d.id} (${d.id})` }))
        )
      );
    }

    const ok = await confirmModal({
      title: `删除节点「${(target && target.title) || stepId}」`,
      message: `确定删除步骤 ${stepId} 吗？删除后可通过撤销按钮或 Ctrl/Cmd+Z 恢复。`,
      detailNodes,
      confirmText: "确认删除节点",
      danger: true,
    });
    if (!ok) return;

    state.workflowModel.steps = state.workflowModel.steps.filter((s) => s.id !== stepId);
    for (const s of state.workflowModel.steps) {
      s.needs = (s.needs || []).filter((d) => d !== stepId);
    }
    state.selectedStepId = state.workflowModel.steps[0].id;
    state.selectedEdge = null;
    commitModelMutation({
      label: `删除步骤 ${stepId}`,
      redrawDag: false,
    });
    renderAll({ autoFit: true });
    showToast(`已删除步骤 ${stepId}`, "", {
      actionLabel: "撤销删除",
      durationMs: 5500,
      onAction: () => {
        performUndo();
      },
    });
  }

  // ---- Modals: New Workflow / Launch Run / Reopen / Artifact Preview ----
  async function openNewWorkflowModal() {
    if (state.authBlocked) return;
    if (state.templates.length === 0) {
      await loadTemplates();
    }
    const templates =
      state.templates.length > 0
        ? state.templates
        : [{ id: "starter", name: "空白三步基础模板", description: "采集 → 卡点 → 归档", step_count: 3, gate_count: 1 }];

    let selectedTemplate = templates[0].id;
    const idInput = el("input", {
      className: "input mono",
      placeholder: `例如: my-${selectedTemplate === "starter" ? "workflow" : selectedTemplate}`,
    });
    const nameInput = el("input", {
      className: "input",
      placeholder: "例如: PR 代码审查",
    });
    const errBox = el("div", { className: "field-error" });

    const tplCards = [];
    const tplGrid = el("div", { className: "template-grid" });
    for (const tpl of templates) {
      const card = el(
        "button",
        {
          type: "button",
          className: `template-card${tpl.id === selectedTemplate ? " selected" : ""}`,
          onClick: () => {
            selectedTemplate = tpl.id;
            tplCards.forEach((c) => c.classList.toggle("selected", c.dataset.tplId === selectedTemplate));
            if (!idInput.value.trim()) {
              idInput.placeholder = `例如: my-${tpl.id === "starter" ? "workflow" : tpl.id}`;
            }
            if (!nameInput.value.trim() && tpl.id !== "starter") {
              nameInput.placeholder = tpl.name;
            }
          },
        },
        el(
          "div",
          { className: "card-row" },
          el("span", { className: "template-card-title", text: tpl.name }),
          el("span", { className: "meta-chip", text: `${tpl.step_count || 3} 步 · ${tpl.gate_count || 1} 卡点` })
        ),
        el("div", { className: "template-card-desc", text: tpl.description || "" })
      );
      card.dataset.tplId = tpl.id;
      tplCards.push(card);
      tplGrid.appendChild(card);
    }

    const submit = async () => {
      const wfId = idInput.value.trim();
      const name = nameInput.value.trim() || wfId;
      if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(wfId)) {
        errBox.textContent = "ID 仅允许小写字母、数字、连字符和下划线（首字符为字母或数字）";
        return;
      }
      errBox.textContent = "";
      try {
        const res = await api("api/workflows", {
          method: "POST",
          body: { id: wfId, name, template: selectedTemplate },
        });
        closeModal();
        await loadWorkflowList();
        await selectWorkflow(res.id, { force: true });
        showToast(`已基于模板创建工作流「${name}」`, "ok");
      } catch (err) {
        errBox.textContent = err.message;
      }
    };

    const ideaInput = el("input", {
      className: "input",
      placeholder: "例如：本地改完代码跑单测 → Sol 独立 Review → 有 P0 自动修复最多 2 轮 → 人工交付拍板",
    });
    const promptPreview = el("pre", {
      className: "code-block",
      text: reviewApi.buildRouterPromptTemplate ? reviewApi.buildRouterPromptTemplate("") : "",
    });
    ideaInput.addEventListener("input", () => {
      if (reviewApi.buildRouterPromptTemplate) {
        promptPreview.textContent = reviewApi.buildRouterPromptTemplate(ideaInput.value);
      }
    });

    const routerFirstCard = el(
      "div",
      { className: "panel-card router-first-card" },
      el(
        "div",
        { className: "panel-card-title" },
        el("span", { text: "✦ 推荐：让 Collie Router 在对话中生成工作流草案" }),
        el("span", { className: "badge badge-draft", text: "Router-first" })
      ),
      el("div", {
        className: "muted",
        text: "无需手写 YAML 或从零拖画布。在普通对话中描述需求（或说「把刚跑通的 Topic 沉淀成工作流」），Router 会自动生成校验通过的草案并返回审阅链接。",
      }),
      el("div", { className: "field" }, el("label", { className: "field-label", text: "想沉淀什么流程？（可选，自动填入引导语）" }), ideaInput),
      promptPreview,
      el(
        "div",
        { className: "card-row" },
        el("span", { className: "field-hint", text: "复制后直接发给 Collie Router，生成后会置顶显示在「待审草案」" }),
        el("button", {
          type: "button",
          className: "btn btn-sm btn-primary",
          text: "复制 Router 引导语",
          onClick: () => copyText(promptPreview.textContent, "已复制 Router 引导语，粘贴到 Collie 对话框即可"),
        })
      )
    );

    const manualDetails = el(
      "details",
      { className: "panel-details manual-create-details" },
      el(
        "summary",
        {},
        el("span", { className: "panel-details-summary-main", text: `高级：手动基于模板 / 空白新建（共 ${templates.length} 套模板）` })
      ),
      el("div", { className: "field" }, el("label", { className: "field-label", text: "工作流 ID（写入 ~/.collie/workflows/<id>.yaml）" }), idInput),
      el("div", { className: "field" }, el("label", { className: "field-label", text: "工作流显示名称" }), nameInput),
      el("div", { className: "field" }, el("label", { className: "field-label", text: "选择初始模板" }), tplGrid),
      errBox,
      el(
        "div",
        { className: "card-row" },
        el("span", { className: "field-hint", text: "手动创建直接写入 workflows/<id>.yaml" }),
        el("button", { className: "btn btn-sm btn-secondary", type: "button", text: "手动创建并编辑", onClick: submit })
      )
    );

    openModal({
      title: "新建工作流",
      wide: templates.length >= 4,
      bodyNodes: [routerFirstCard, manualDetails],
      footNodes: [
        el("button", { className: "btn btn-ghost", type: "button", text: "关闭", onClick: closeModal }),
      ],
    });
  }

  async function openRunLaunchModal({ prefillInputs = null, modalTitle = null } = {}) {
    if (state.authBlocked) return;
    let spec =
      state.mode === "run" && state.activeRun
        ? state.activeRun.workflow_snapshot
        : state.workflowModel;
    let pinnedYaml = null;
    let pinnedWorkflowId = state.activeWorkflowId || (spec && spec.id) || null;
    let yamlEdited = false;

    if (state.mode === "edit" && state.view === "yaml") {
      const ta = $("yaml-textarea");
      if (ta) {
        const currentYaml = ta.value;
        yamlEdited = Boolean(state.yamlDirtyFromText || currentYaml !== state.yamlText || !spec);
        if (yamlEdited || state.dirty) {
          try {
            const valRes = await api("api/workflows/validate", {
              method: "POST",
              body: { yaml: currentYaml },
            });
            if (!valRes || !valRes.valid || !valRes.spec) {
              const errs = (valRes && Array.isArray(valRes.errors) && valRes.errors) || ["当前 YAML 校验失败"];
              setValidationBadge(false, errs);
              showToast(`当前 YAML 存在校验错误，请修复后再启动：${errs[0]}`, "err");
              return;
            }
            spec = valRes.spec;
            pinnedYaml = currentYaml;
            pinnedWorkflowId = state.activeWorkflowId || spec.id;
            setValidationBadge(true, []);
          } catch (err) {
            const errs = (err.data && Array.isArray(err.data.details) && err.data.details) || [err.message];
            setValidationBadge(false, errs);
            showToast(`校验当前 YAML 失败：${err.message}`, "err");
            return;
          }
        }
      }
    }

    if (!spec) {
      showToast("请先选择一个有效的工作流", "err");
      return;
    }

    const pinnedEtag =
      !specOverride && state.activeWorkflowId === (pinnedWorkflowId || spec.id) && state.activeWorkflowEtag
        ? state.activeWorkflowEtag
        : null;

    const inputValues = {};
    const fields = [];
    const cmdPreview = el("pre", { className: "code-block" });
    const errBox = el("div", { className: "field-error" });

    const refreshPreview = () => {
      cmdPreview.textContent = buildWfCommand(spec, inputValues);
    };

    const inputsSchema = spec.inputs || {};
    const keys = Object.keys(inputsSchema);
    if (keys.length === 0) {
      fields.push(el("div", { className: "muted", text: "该工作流无需填写额外入参，可直接启动 Run。" }));
    } else {
      for (const key of keys) {
        const ispec = inputsSchema[key];
        const prefillVal =
          prefillInputs && prefillInputs[key] !== undefined && prefillInputs[key] !== null
            ? String(prefillInputs[key])
            : null;
        const initial =
          prefillVal !== null
            ? prefillVal
            : ispec.default !== undefined && ispec.default !== null
              ? String(ispec.default)
              : "";
        inputValues[key] = initial;

        let ctrl;
        if (Array.isArray(ispec.enum) && ispec.enum.length > 0) {
          ctrl = el("select", { className: "select" });
          if (!ispec.required) {
            ctrl.appendChild(el("option", { value: "", text: "-- 可选 --" }));
          }
          for (const opt of ispec.enum) {
            const rawOpt = String(opt);
            const displayOpt = ENUM_VALUE_LABELS[rawOpt] || rawOpt;
            const o = el("option", { value: rawOpt, text: displayOpt });
            if (rawOpt === initial) o.selected = true;
            ctrl.appendChild(o);
          }
          inputValues[key] = ctrl.value;
          ctrl.addEventListener("change", () => {
            inputValues[key] = ctrl.value;
            refreshPreview();
          });
        } else if (ispec.type === "boolean") {
          ctrl = el("select", { className: "select" });
          if (!ispec.required && initial === "") {
            ctrl.appendChild(el("option", { value: "", text: "-- 未设置 --" }));
          }
          ctrl.appendChild(el("option", { value: "true", text: "是 (true)" }));
          ctrl.appendChild(el("option", { value: "false", text: "否 (false)" }));
          if (initial === "true" || initial === "false") {
            ctrl.value = initial;
          } else if (ispec.required) {
            ctrl.value = "false";
          } else {
            ctrl.value = "";
          }
          inputValues[key] = ctrl.value;
          ctrl.addEventListener("change", () => {
            inputValues[key] = ctrl.value;
            refreshPreview();
          });
        } else if (ispec.type === "string" && LONG_TEXT_INPUT_RE.test(key)) {
          // M5: Long text inputs (like incident_summary) use multiline textarea
          ctrl = el("textarea", {
            className: "textarea textarea-sm",
            rows: "3",
            value: initial,
            placeholder: ispec.description || `输入 ${key}（支持粘贴多行内容）`,
          });
          ctrl.addEventListener("input", () => {
            inputValues[key] = ctrl.value;
            refreshPreview();
          });
        } else {
          ctrl = el("input", {
            className: "input mono",
            type: ispec.type === "integer" || ispec.type === "number" ? "number" : "text",
            value: initial,
            placeholder: ispec.description || `输入 ${key}`,
          });
          ctrl.addEventListener("input", () => {
            inputValues[key] = ctrl.value;
            refreshPreview();
          });
        }

        // M5: Human-readable Chinese description as primary label, key + type as secondary monospace badge
        const primaryText = ispec.description ? `${ispec.description}${ispec.required ? " *" : ""}` : `${key}${ispec.required ? " *" : ""}`;
        const label = el(
          "label",
          { className: "field-label" },
          el("span", { text: primaryText }),
          el("span", { className: "field-hint mono", text: `${key} · ${ispec.type}` })
        );
        fields.push(el("div", { className: "field" }, label, ctrl));
      }
    }

    refreshPreview();

    let launchBtn = null;
    let saveAndLaunchBtn = null;

    const doLaunch = async ({ saveFirst = false } = {}) => {
      if ((launchBtn && launchBtn.disabled) || (saveAndLaunchBtn && saveAndLaunchBtn.disabled)) {
        return;
      }
      errBox.textContent = "";

      for (const [key, ispec] of Object.entries(inputsSchema)) {
        const val = inputValues[key];
        const isEmpty = val === undefined || val === null || String(val).trim() === "";
        if (ispec.required && isEmpty) {
          errBox.textContent = `必填项「${ispec.description || key}」(${key}) 不能为空`;
          return;
        }
      }

      const payloadInputs = {};
      for (const [k, v] of Object.entries(inputValues)) {
        if (v !== "" && v !== undefined && v !== null) payloadInputs[k] = v;
      }

      if (launchBtn) launchBtn.disabled = true;
      if (saveAndLaunchBtn) saveAndLaunchBtn.disabled = true;
      if (saveFirst && saveAndLaunchBtn) saveAndLaunchBtn.textContent = "保存并启动中…";
      else if (launchBtn) launchBtn.textContent = "启动中…";

      try {
          let savedRes = null;
          if (saveFirst) {
            if (pinnedYaml !== null) {
              const ta = $("yaml-textarea");
              if (ta && ta.value !== pinnedYaml) {
                errBox.textContent = "YAML 内容在弹窗打开后已被修改，请关闭并重新打开启动窗口";
                if (launchBtn) {
                  launchBtn.disabled = false;
                  launchBtn.textContent = "▶ 启动 Run";
                }
                if (saveAndLaunchBtn) {
                  saveAndLaunchBtn.disabled = false;
                  saveAndLaunchBtn.textContent = "保存并启动";
                }
                return;
              }
            }
            savedRes = await saveActiveWorkflow({
              silentToast: true,
              explicitYaml: pinnedYaml,
            });
            if (!savedRes) {
              errBox.textContent = "保存工作流失败，请先修复校验错误后再启动";
              if (launchBtn) {
                launchBtn.disabled = false;
                launchBtn.textContent = "▶ 启动 Run";
              }
              if (saveAndLaunchBtn) {
                saveAndLaunchBtn.disabled = false;
                saveAndLaunchBtn.textContent = "保存并启动";
              }
              return;
            }
          }

          const launchWfId = saveFirst
            ? ((savedRes && savedRes.id) || spec.id)
            : (pinnedWorkflowId || spec.id);
          const launchExpectedEtag = saveFirst
            ? (savedRes && savedRes.etag) || null
            : pinnedEtag;
          const res = await api("api/runs", {
            method: "POST",
            body: buildStartRunPayload({
              workflowId: launchWfId,
              inputs: payloadInputs,
              expectedEtag: launchExpectedEtag,
            }),
          });
        closeModal();
        const createdStatus = res.run && res.run.status;
        if (state.runFilter !== "all" && createdStatus && state.runFilter !== createdStatus) {
          state.runFilter = "all";
          document.querySelectorAll("[data-run-filter]").forEach((b) =>
            b.classList.toggle("active", b.dataset.runFilter === "all")
          );
        }
        if (state.runWorkflowFilter && state.runWorkflowFilter !== spec.id) {
          state.runWorkflowFilter = "";
          renderRunWorkflowFilter();
        }
        state.lastRunListSig = null;
        await loadRunList();
        await selectRun(res.started.run_id, { autoFit: true });
        showHookToast(`已启动运行 ${res.started.run_id}`, res.hook, res.started.run_id);
      } catch (err) {
        errBox.textContent = err.message;
        if (launchBtn) {
          launchBtn.disabled = false;
          launchBtn.textContent = "▶ 启动 Run";
        }
        if (saveAndLaunchBtn) {
          saveAndLaunchBtn.disabled = false;
          saveAndLaunchBtn.textContent = "保存并启动";
        }
      }
    };

    const isDirtyEdit = state.mode === "edit" && (state.dirty || yamlEdited);
    launchBtn = el("button", {
      className: isDirtyEdit ? "btn btn-secondary" : "btn btn-primary",
      type: "button",
      text: "▶ 启动 Run",
      onClick: () => doLaunch({ saveFirst: false }),
    });

    const footNodes = [
      el("button", { className: "btn btn-ghost", type: "button", text: "取消", onClick: closeModal }),
      el("button", {
        className: "btn btn-secondary",
        type: "button",
        text: "复制 /wf 指令",
        onClick: () => copyText(cmdPreview.textContent, "已复制 /wf 指令，可粘贴至 Collie 对话框发送"),
      }),
    ];

    const bodyNodes = [];
    if (isDirtyEdit) {
      bodyNodes.push(
        el("div", {
          className: "badge badge-warn",
          text: "当前工作流有未保存改动，建议点击「保存并启动」以按最新定义运行",
        })
      );
      saveAndLaunchBtn = el("button", {
        className: "btn btn-primary",
        type: "button",
        text: "保存并启动",
        onClick: () => doLaunch({ saveFirst: true }),
      });
      footNodes.push(launchBtn, saveAndLaunchBtn);
    } else {
      footNodes.push(launchBtn);
    }

    bodyNodes.push(
      ...fields,
      el("div", { className: "field" }, el("label", { className: "field-label", text: "对应 /wf 对话触发指令" }), cmdPreview),
      errBox
    );

    openModal({
      title: modalTitle || `运行工作流 · ${spec.name || spec.id}`,
      bodyNodes,
      footNodes,
      onSubmit: () => doLaunch({ saveFirst: isDirtyEdit }),
    });
  }

  function openReopenModal(stepId, { candidateStepIds = null } = {}) {
    if (state.mode !== "run" || !state.activeRun) {
      showToast("请先点击左侧某个 Run 进入运行态，再选择需要返工的步骤");
      return;
    }
    const run = state.activeRun;
    const snapSteps = (run.workflow_snapshot && run.workflow_snapshot.steps) || [];
    let targetId = stepId || state.selectedStepId || (snapSteps[0] && snapSteps[0].id);
    if (!targetId) return;

    const affectedWrap = el("div", { className: "chip-list" });
    const descEl = el("div", { className: "muted" });

    const refreshAffected = () => {
      const affected = computeDownstreamIds(snapSteps, targetId);
      descEl.textContent = `将从步骤「${targetId}」开始重置（旧产物自动归档隔离，绝不复用脏数据），以下 ${affected.length} 个步骤会级联重置为「待执行」：`;
      affectedWrap.replaceChildren(...affected.map((sid) => el("span", { className: "tag-chip", text: sid })));
    };
    refreshAffected();

    const bodyNodes = [];
    if (Array.isArray(candidateStepIds) && candidateStepIds.length > 1) {
      const targetSel = el(
        "select",
        {
          className: "select",
          onChange: (ev) => {
            targetId = ev.target.value;
            refreshAffected();
          },
        },
        ...candidateStepIds.map((cid) => {
          const s = snapSteps.find((x) => x.id === cid);
          return el("option", { value: cid, text: `${(s && s.title) || cid} (${cid})` });
        })
      );
      targetSel.value = targetId;
      bodyNodes.push(
        el("div", { className: "field" }, el("label", { className: "field-label", text: "选择要返工的上游步骤" }), targetSel)
      );
    }

    const reasonInput = el("input", {
      className: "input",
      placeholder: "可选：填写返工原因或补充排查要求（写入事件审计日志）",
    });

    let reopenBtn = null;
    const confirmReopen = async () => {
      if (reopenBtn && reopenBtn.disabled) return;
      if (reopenBtn) {
        reopenBtn.disabled = true;
        reopenBtn.textContent = "返工提交中…";
      }
      const targetRunId = run.run_id;
      try {
        const res = await api(`api/runs/${encodeURIComponent(targetRunId)}/reopen`, {
          method: "POST",
          body: { step_id: targetId, reason: reasonInput.value.trim() },
        });
        for (const sid of res.result.reset_steps || []) {
          clearGateDraft(targetRunId, sid);
        }
        if (shouldApplyRunMutationResponse(state, targetRunId, res.run)) {
          state.activeRun = res.run;
          state.lastActiveRunSig = runDetailFingerprint(res.run);
        }
        closeModal();
        await loadRunList();
        renderAll();
        showHookToast(
          `已返工 ${targetId}（重置 ${res.result.reset_steps.length} 步）`,
          res.hook,
          targetRunId
        );
      } catch (err) {
        showToast(`返工失败：${err.message}`, "err");
        if (reopenBtn) {
          reopenBtn.disabled = false;
          reopenBtn.textContent = "确认级联返工";
        }
      }
    };

    reopenBtn = el("button", { className: "btn btn-primary", type: "button", text: "确认级联返工", onClick: confirmReopen });

    bodyNodes.push(
      descEl,
      affectedWrap,
      el("div", { className: "field" }, el("label", { className: "field-label", text: "返工原因" }), reasonInput)
    );

    openModal({
      title: `级联返工 Reopen · ${targetId}`,
      bodyNodes,
      footNodes: [
        el("button", { className: "btn btn-ghost", type: "button", text: "取消", onClick: closeModal }),
        reopenBtn,
      ],
      onSubmit: confirmReopen,
    });
  }

  // ---- H3: Gate Decision Secondary Confirmation Modal ----
  async function openGateConfirmModal({ run, step, choice, note, expectedGeneration, onConfirm }) {
    const targetRunId = run.run_id;
    const pinnedGeneration = Number(
      expectedGeneration !== undefined && expectedGeneration !== null
        ? expectedGeneration
        : step.generation || 0
    );
    const snapSteps = (run.workflow_snapshot && run.workflow_snapshot.steps) || [];
    let willRun = [];
    let willSkip = [];
    let uncertain = [];
    let previewConfirmed = false;

    try {
      const previewRes = await api(
        `api/runs/${encodeURIComponent(targetRunId)}/gates/${encodeURIComponent(step.step_id)}/preview`,
        {
          method: "POST",
          body: buildGatePreviewPayload({
            choice,
            note,
            expectedGeneration: pinnedGeneration,
          }),
        }
      );
      if (state.mode !== "run" || state.activeRunId !== targetRunId) {
        return;
      }
      const pv = (previewRes && previewRes.preview) || {};
      willRun = Array.isArray(pv.will_run) ? pv.will_run : [];
      willSkip = Array.isArray(pv.will_skip) ? pv.will_skip : [];
      uncertain = Array.isArray(pv.uncertain) ? pv.uncertain : [];
      previewConfirmed = true;
    } catch (err) {
      if (state.mode !== "run" || state.activeRunId !== targetRunId) {
        return;
      }
      if (err && (err.status === 409 || /代际|冲突/.test(String(err.message || "")))) {
        showToast(`门禁代际已变更：${err.message}`, "err");
        try {
          await selectRun(targetRunId, { autoFit: false });
        } catch (_) {
          /* ignore */
        }
        return;
      }
      const fallback = predictDownstreamForChoice(snapSteps, step.step_id, choice);
      willRun = fallback.willRun;
      willSkip = fallback.willSkip;
      uncertain = fallback.uncertain;
      previewConfirmed = false;
    }

    const hasWrite = [...willRun, ...uncertain].some((s) => s.safety && s.safety !== "read_only");

    const impactNodes = [];
    if (willRun.length > 0) {
      impactNodes.push(
        el(
          "div",
          { className: "panel-card" },
          el("div", { className: "panel-card-title", text: `即将触发的下游步骤（${willRun.length} 步）` }),
          ...willRun.map((st) => {
            const safetyCode = st.safety || "read_only";
            return el(
              "div",
              { className: "card-row" },
              el("span", { text: `${st.title || st.id} (${st.id})` }),
              el("span", {
                className: `node-tag safety-${safetyCode}`,
                text: SAFETY_SHORT[safetyCode] || safetyCode,
              })
            );
          })
        )
      );
    }
    if (uncertain.length > 0) {
      impactNodes.push(
        el(
          "div",
          { className: "panel-card gate-card" },
          el("div", {
            className: "panel-card-title",
            text: `可能触发的下游步骤（条件待运行时确定，共 ${uncertain.length} 步）`,
          }),
          ...uncertain.map((st) => {
            const safetyCode = st.safety || "read_only";
            return el(
              "div",
              { className: "card-row" },
              el("span", { text: `${st.title || st.id} (${st.id})` }),
              el("span", {
                className: `node-tag safety-${safetyCode}`,
                text: SAFETY_SHORT[safetyCode] || safetyCode,
              })
            );
          })
        )
      );
    }
    if (willRun.length === 0 && uncertain.length === 0) {
      if (previewConfirmed) {
        impactNodes.push(el("div", { className: "muted", text: "服务端条件求值确认：该选项不会触发额外下游步骤，将直接收敛本次运行。" }));
      } else {
        impactNodes.push(el("div", { className: "badge badge-warn", text: "未能完成服务端分支预览，提交后可能触发下游步骤（含潜在写入），请核对后再确认。" }));
      }
    }
    if (willSkip.length > 0) {
      impactNodes.push(
        el("div", {
          className: "field-hint",
          text: `将被条件跳过的步骤：${willSkip.map((s) => s.title || s.id).join("、")}`,
        })
      );
    }

    const doSubmit = async () => {
      closeModal({ invokeOnClose: false });
      await onConfirm(pinnedGeneration);
    };

    openModal({
      title: "确认人工卡点拍板",
      bodyNodes: [
        el(
          "div",
          { className: "panel-card gate-card" },
          el(
            "div",
            { className: "card-row" },
            el("strong", { text: `卡点：${step.title || step.step_id}` }),
            el("span", { className: "muted mono", text: `gen=${pinnedGeneration}` })
          ),
          el("div", {}, "已选拍板动作：", el("strong", { text: `「${choice}」` })),
          note ? el("div", { className: "muted", text: `拍板意见：${note}` }) : null
        ),
        ...impactNodes,
      ],
      footNodes: [
        el("button", { type: "button", className: "btn btn-ghost", text: "返回修改", onClick: closeModal }),
        el("button", {
          type: "button",
          className: hasWrite ? "btn btn-primary" : "btn btn-secondary",
          text: "确认提交拍板",
          onClick: doSubmit,
        }),
      ],
      onSubmit: doSubmit,
    });
  }

  async function openArtifactPreview(runId, stepId, filename) {
    try {
      const basePath = `api/runs/${encodeURIComponent(runId)}/steps/${encodeURIComponent(stepId)}/artifacts/${encodeURIComponent(filename)}`;
      const data = await api(basePath);
      const display =
        data.json !== null && data.json !== undefined
          ? JSON.stringify(data.json, null, 2)
          : data.content || "";
      const isMd = /\.(?:md|markdown)$/i.test(filename);
      const maxKb = Math.round((data.max_bytes || 262144) / 1024);

      const contentHost = el("div");
      let viewMode = isMd ? "rendered" : "raw";

      const renderPreviewContent = () => {
        if (isMd && viewMode === "rendered") {
          contentHost.replaceChildren(renderSafeMarkdown(display));
        } else {
          contentHost.replaceChildren(
            el("pre", { className: "code-block code-block-lg", text: display })
          );
        }
      };
      renderPreviewContent();

      const headerRow = el(
        "div",
        { className: "card-row" },
        el("span", {
          className: "muted",
          text: `大小：${formatBytes(data.size)}${data.truncated ? `（预览已截断至前 ${maxKb} KB，请点击下载获取完整原文件）` : ""}`,
        })
      );

      if (isMd) {
        const btnRendered = el("button", {
          type: "button",
          className: "seg-btn active",
          text: "Markdown 渲染",
        });
        const btnRaw = el("button", {
          type: "button",
          className: "seg-btn",
          text: "原始文本",
        });
        btnRendered.addEventListener("click", () => {
          viewMode = "rendered";
          btnRendered.classList.add("active");
          btnRaw.classList.remove("active");
          renderPreviewContent();
        });
        btnRaw.addEventListener("click", () => {
          viewMode = "raw";
          btnRaw.classList.add("active");
          btnRendered.classList.remove("active");
          renderPreviewContent();
        });
        headerRow.appendChild(el("div", { className: "segmented" }, btnRendered, btnRaw));
      }

      const dlBtn = el("button", {
        className: "btn btn-secondary",
        type: "button",
        text: "↓ 下载原文件",
      });
      dlBtn.addEventListener("click", () => downloadArtifact(basePath, filename, dlBtn));

      // M7: Explicitly warn when copying truncated preview content
      const copyBtnLabel = data.truncated ? `复制已预览片段（前 ${maxKb} KB）` : "复制内容";
      const copyToastMsg = data.truncated
        ? `已复制前 ${maxKb} KB 预览内容，完整文件请点击下载`
        : "已复制产物内容";

      openModal({
        title: `产物预览 · ${stepId}/${filename}`,
        wide: true,
        bodyNodes: [headerRow, contentHost],
        footNodes: [
          dlBtn,
          el("button", {
            className: "btn btn-secondary",
            type: "button",
            text: copyBtnLabel,
            onClick: () => copyText(display, copyToastMsg),
          }),
          el("button", { className: "btn btn-primary", type: "button", text: "关闭", onClick: closeModal }),
        ],
      });
    } catch (err) {
      showToast(`无法读取产物：${err.message}`, "err");
    }
  }

  function openJsonPreviewModal(title, dataObj) {
    const pretty = JSON.stringify(dataObj, null, 2);
    openModal({
      title,
      wide: true,
      bodyNodes: [el("pre", { className: "code-block code-block-lg", text: pretty })],
      footNodes: [
        el("button", {
          type: "button",
          className: "btn btn-secondary",
          text: "复制 JSON",
          onClick: () => copyText(pretty, "已复制结构化 JSON"),
        }),
        el("button", { type: "button", className: "btn btn-primary", text: "关闭", onClick: closeModal }),
      ],
    });
  }

  async function downloadArtifact(basePath, filename, btnEl) {
    const clean = basePath.replace(/^\/+/, "");
    const headers = {
      "X-Workflow-Runner": "1",
    };
    const tok = getDirectToken();
    if (tok) headers["X-Workflow-Token"] = tok;
    const prevText = btnEl ? btnEl.textContent : "";
    if (btnEl) {
      btnEl.disabled = true;
      btnEl.textContent = "…";
    }
    try {
      const resp = await fetch(`./${clean}?download=1`, {
        method: "GET",
        credentials: "same-origin",
        mode: "same-origin",
        cache: "no-store",
        redirect: "error",
        referrer: "",
        referrerPolicy: "same-origin",
        headers,
      });
      if (!resp.ok) {
        let msg = `下载失败 (HTTP ${resp.status})`;
        try {
          const errData = await resp.json();
          if (errData && errData.error) msg = errData.error;
        } catch (_) {
          // non-JSON response
        }
        throw new Error(msg);
      }
      const blob = await resp.blob();
      const blobUrl = URL.createObjectURL(blob);
      try {
        const link = document.createElement("a");
        link.className = "hidden";
        link.href = blobUrl;
        link.download = filename;
        link.rel = "noopener";
        document.body.appendChild(link);
        link.click();
        link.remove();
      } finally {
        setTimeout(() => URL.revokeObjectURL(blobUrl), 10000);
      }
      showToast(`已开始下载 ${filename}`, "ok");
    } catch (err) {
      showToast(err.message || "下载产物失败", "err");
    } finally {
      if (btnEl) {
        btnEl.disabled = false;
        btnEl.textContent = prevText || "↓ 下载原文件";
      }
    }
  }

  // ---- Renderers ----
  function updateThemeButtonLabel() {
    const appState = window.CollieWfAppearance ? window.CollieWfAppearance.getState() : { dark: false };
    const btn = $("btn-theme");
    const moreBtn = $("more-theme");
    const tip = appState.dark ? "当前深色主题，点击切换浅色" : "当前浅色主题，点击切换深色";
    if (btn) {
      btn.textContent = appState.dark ? "☀" : "☾";
      btn.title = tip;
      btn.setAttribute("aria-label", tip);
    }
    if (moreBtn) {
      moreBtn.textContent = appState.dark ? "☀ 切换为浅色主题" : "☾ 切换为深色主题";
    }
  }

  function renderPendingGateIndicators() {
    const count = (state.waitingGateRuns || []).length;
    const topBtn = $("btn-pending-gates");
    const mobBadge = $("mobile-nav-list-badge");
    if (topBtn) {
      if (count > 0) {
        topBtn.textContent = `⚑ ${count} 个待拍板`;
        topBtn.classList.remove("hidden");
      } else {
        topBtn.classList.add("hidden");
      }
    }
    if (mobBadge) {
      if (count > 0) {
        mobBadge.textContent = String(count);
        mobBadge.classList.remove("hidden");
      } else {
        mobBadge.classList.add("hidden");
      }
    }
  }

  function renderOnboardingCard() {
    const card = $("onboarding-card");
    if (!card) return;
    let dismissed = false;
    try {
      dismissed = localStorage.getItem("collie-wf-onboarding-dismissed") === "1";
    } catch (_) {
      dismissed = false;
    }
    const shouldShow =
      !state.authBlocked &&
      !dismissed &&
      state.runFilter === "all" &&
      !state.runWorkflowFilter &&
      (state.runs || []).length === 0;
    card.classList.toggle("hidden", !shouldShow);
  }

  function renderDraftList() {
    if (typeof reviewApi.renderDraftList !== "function") return;
    reviewApi.renderDraftList($("draft-list"), {
      sectionEl: $("sidebar-drafts"),
      titleEl: $("draft-section-title"),
      countBadgeEl: $("draft-count-badge"),
      drafts: state.drafts,
      invalidDrafts: state.invalidDrafts,
      activeDraftId: state.activeDraftId,
      mode: state.mode,
      authBlocked: state.authBlocked,
      onSelectDraft: (wfId) => selectDraft(wfId, { autoFit: true }),
    });
  }

  function renderReviewUI() {
    const isReview = state.mode === "review" && Boolean(state.activeDraft);
    const bannerEl = $("review-banner");
    if (!isReview) {
      if (bannerEl) {
        bannerEl.classList.add("hidden");
        bannerEl.replaceChildren();
      }
      return;
    }
    if (typeof reviewApi.renderReviewBanner === "function") {
      reviewApi.renderReviewBanner(bannerEl, {
        draftData: state.activeDraft,
        busy: state.draftBusy,
        onApprove: () => approveActiveDraft({ startAfter: false }),
        onApproveAndRun: () => openApproveAndRunModal(),
        onReject: () => openRejectDraftModal(state.selectedStepId),
        onDiscard: () => discardActiveDraft(),
      });
    }
    renderReviewInspector();
  }

  function renderReviewInspector() {
    const ovTab = $("review-tab-overview");
    const tuTab = $("review-tab-tune");
    const ovBody = $("review-overview-body");
    const tuBody = $("review-tune-body");
    if (!ovTab || !tuTab || !ovBody || !tuBody) return;

    ovTab.classList.toggle("active", state.reviewTab === "overview");
    ovTab.setAttribute("aria-selected", String(state.reviewTab === "overview"));
    tuTab.classList.toggle("active", state.reviewTab === "tune");
    tuTab.setAttribute("aria-selected", String(state.reviewTab === "tune"));
    ovBody.classList.toggle("hidden", state.reviewTab !== "overview");
    tuBody.classList.toggle("hidden", state.reviewTab !== "tune");

    if (state.reviewTab === "overview") {
      if (typeof reviewApi.renderReviewOverview === "function") {
        reviewApi.renderReviewOverview(ovBody, {
          draftData: state.activeDraft,
          saving: state.draftBusy,
          onFocusStep: (stepId, { openTune = false } = {}) => {
            state.selectedStepId = stepId;
            if (openTune) state.reviewTab = "tune";
            renderDag({ autoFit: false });
            if (dagCanvas && typeof dagCanvas.focusStep === "function") {
              dagCanvas.focusStep(stepId);
            }
            renderReviewInspector();
          },
          onPatchInputDefault: (name, ispec, nextDef) =>
            patchDraftInputDefault(name, ispec, nextDef),
          onReloadDraft: () => state.activeDraftId && selectDraft(state.activeDraftId, { autoFit: false }),
        });
      }
    } else if (typeof reviewApi.renderReviewTuningPanel === "function") {
      reviewApi.renderReviewTuningPanel(tuBody, {
        draftData: state.activeDraft,
        stepId: state.selectedStepId,
        engines: state.engines,
        defaultWorkerKind: state.defaultWorkerKind,
        meta: state.meta,
        describeStepTimeoutInput,
        buildWorkerKindOptions,
        formatConditionPill: dagApi.formatConditionPill,
        saving: state.draftBusy,
        onPatchStep: (ops, label) => patchActiveDraft(ops, label),
        onOpenTextModal: (opts) => openReviewTextModal(opts),
        onRejectForStep: (stepId, prefillComment) => openRejectDraftModal(stepId, prefillComment),
      });
    }
  }

  function renderTopbar() {
    const ctxName = $("ctx-name");
    const dirtyBadge = $("ctx-dirty");
    const draftPill = $("ctx-draft-pill");
    const modePill = $("ctx-mode-pill");
    const isRun = state.mode === "run" && Boolean(state.activeRun);
    const isReview = state.mode === "review" && Boolean(state.activeDraft);
    const isEdit = !isRun && !isReview;
    const shell = $("app-shell");
    if (shell) {
      shell.dataset.mode = isRun ? "run" : isReview ? "review" : "edit";
      shell.dataset.view = isEdit && state.view === "yaml" ? "yaml" : "dag";
    }

    if (isRun) {
      ctxName.textContent = `${state.activeRun.workflow_name} · ${state.activeRun.run_id}`;
      // M4: Keep unsaved-edit warning visible even while browsing a Run so beforeunload is never mysterious
      dirtyBadge.classList.toggle("hidden", !state.dirty);
      dirtyBadge.textContent = state.dirty ? "编辑草稿未保存" : "未保存";
      dirtyBadge.title = "点击返回编辑态保存或查看未保存改动";
      if (draftPill) draftPill.classList.add("hidden");
      modePill.classList.remove("hidden");
    } else if (isReview) {
      const dSpec = state.activeDraft.draft && state.activeDraft.draft.spec;
      ctxName.textContent = `${(dSpec && dSpec.name) || state.activeDraftId} (${state.activeDraftId})`;
      dirtyBadge.classList.add("hidden");
      if (draftPill) draftPill.classList.remove("hidden");
      modePill.classList.add("hidden");
    } else if (state.workflowModel) {
      ctxName.textContent = `${state.workflowModel.name} (${state.workflowModel.id})`;
      dirtyBadge.classList.toggle("hidden", !state.dirty);
      dirtyBadge.textContent = "未保存";
      dirtyBadge.title = "当前工作流有未保存改动（Ctrl/Cmd+S 保存）";
      if (draftPill) draftPill.classList.add("hidden");
      modePill.classList.add("hidden");
    } else if (state.activeWorkflowId) {
      ctxName.textContent = state.activeWorkflowId;
      dirtyBadge.classList.toggle("hidden", !state.dirty);
      dirtyBadge.textContent = "未保存";
      if (draftPill) draftPill.classList.add("hidden");
      modePill.classList.add("hidden");
    } else {
      ctxName.textContent = "未选择工作流";
      dirtyBadge.classList.add("hidden");
      if (draftPill) draftPill.classList.add("hidden");
      modePill.classList.add("hidden");
    }

    // M4 & H8 & v0.4: Strictly show only mode-relevant controls in topbar; de-emphasize heavy editing in review mode
    $("view-segmented").classList.toggle("hidden", !isEdit);
    $("btn-validate").classList.toggle("hidden", !isEdit);
    $("btn-save").classList.toggle("hidden", !isEdit);
    $("btn-run").classList.toggle("hidden", !isEdit);
    $("more-validate").classList.toggle("hidden", !isEdit);

    const moreYaml = $("more-toggle-yaml");
    if (moreYaml) {
      moreYaml.classList.toggle("hidden", isRun || (!isReview && !state.activeWorkflowId));
      moreYaml.textContent = isReview
        ? "⌗ 高级：查看草案 YAML / Diff"
        : state.view === "yaml"
          ? "⌗ 切回 DAG 视图"
          : "⌗ 高级：查看 / 编辑 YAML";
    }
    const moreDragLock = $("more-toggle-drag-lock");
    if (moreDragLock) {
      moreDragLock.classList.toggle("hidden", !isReview);
      moreDragLock.textContent = state.reviewDragLocked
        ? "✎ 进入高级拓扑编辑（解锁拖拽）"
        : "✓ 锁定画布防误拖（返回审阅态）";
    }
    const moreCreateDraft = $("more-create-draft");
    if (moreCreateDraft) {
      moreCreateDraft.classList.toggle("hidden", !isEdit || !state.activeWorkflowId || !state.workflowModel);
    }
    const moreReload = $("more-reload-disk");
    if (moreReload) {
      moreReload.classList.toggle("hidden", isRun || (!isReview && !state.activeWorkflowId));
      moreReload.textContent = isReview ? "↻ 刷新最新草案" : "↻ 从磁盘重新加载";
    }

    if (isRun || isReview) {
      $("validation-pill").classList.add("hidden");
      closeValidationDrawer();
    }

    $("tab-dag").classList.toggle("active", state.view === "dag");
    $("tab-dag").setAttribute("aria-selected", String(state.view === "dag"));
    $("tab-yaml").classList.toggle("active", state.view === "yaml");
    $("tab-yaml").setAttribute("aria-selected", String(state.view === "yaml"));

    $("btn-save").disabled = !isEdit || !state.activeWorkflowId;
    $("btn-validate").disabled = !isEdit;
    $("btn-run").disabled = !state.workflowModel && !(state.activeRun && state.activeRun.workflow_snapshot);
    renderPendingGateIndicators();
    updateThemeButtonLabel();
  }

  function renderWorkflowList() {
    const titleEl = $("wf-section-title");
    const root = $("workflow-list");
    if (state.authBlocked) {
      if (titleEl) titleEl.textContent = "工作流定义";
      if (root) root.replaceChildren();
      return;
    }
    if (titleEl) {
      const total = state.workflows.length + state.invalidWorkflows.length;
      titleEl.textContent = `工作流定义 (${total})`;
    }
    const prevScroll = root.scrollTop;
    const items = [];

    const activeWfs = state.workflows.filter((w) => String(w.status || "active").toLowerCase() !== "archived");
    const archivedWfs = state.workflows.filter((w) => String(w.status || "").toLowerCase() === "archived");

    const buildWfCard = (wf) => {
      const stats = wf.stats || {};
      const selected = state.mode === "edit" && state.activeWorkflowId === wf.id;
      const metaChips = [el("span", { className: "meta-chip", text: `${stats.total_steps || 0} 步` })];
      const maxW = stats.max_layer_width || stats.max_parallelism || 0;
      if (maxW > 1) {
        metaChips.push(el("span", { className: "meta-chip", text: `${maxW} 并行` }));
      }
      if ((stats.gate_steps || 0) > 0) {
        metaChips.push(el("span", { className: "meta-chip gate", text: `${stats.gate_steps} 卡点` }));
      }
      if (state.drafts.some((d) => d.id === wf.id)) {
        metaChips.push(el("span", { className: "meta-chip diff-chip-mod", text: "有待审草案" }));
      }

      return el(
        "button",
        {
          type: "button",
          className: `list-card${selected ? " selected" : ""}`,
          role: "option",
          "aria-selected": String(selected),
          onClick: () => selectWorkflow(wf.id),
        },
        el(
          "div",
          { className: "card-row" },
          el("span", { className: "card-title", text: wf.name || wf.id }),
          el("span", { className: "card-id card-version", text: `v${wf.version || "0.1.0"}` })
        ),
        el("div", { className: "card-id", text: wf.id }),
        el("div", { className: "card-meta" }, ...metaChips)
      );
    };

    for (const wf of activeWfs) {
      items.push(buildWfCard(wf));
    }

    if (archivedWfs.length > 0) {
      items.push(
        el(
          "details",
          { className: "panel-details archived-wf-group" },
          el(
            "summary",
            {},
            el("span", {
              className: "panel-details-summary-main field-hint",
              text: `已归档工作流 (${archivedWfs.length})`,
            })
          ),
          el("div", { className: "archived-wf-list" }, ...archivedWfs.map(buildWfCard))
        )
      );
    }

    for (const bad of state.invalidWorkflows) {
      const selected = state.mode === "edit" && state.activeWorkflowId === bad.id;
      items.push(
        el(
          "button",
          {
            type: "button",
            className: `list-card invalid${selected ? " selected" : ""}`,
            onClick: () => selectWorkflow(bad.id),
          },
          el(
            "div",
            { className: "card-row" },
            el("span", { className: "card-title", text: bad.filename || bad.id }),
            el("span", { className: "badge badge-danger", text: "校验异常" })
          ),
          el("div", { className: "card-meta", text: bad.error || "YAML 无效" })
        )
      );
    }

    if (items.length === 0) {
      items.push(el("div", { className: "list-empty", text: "暂无工作流，点击上方「+ 新建」" }));
    }
    root.replaceChildren(...items);
    root.scrollTop = prevScroll;
  }

  function renderRunList() {
    const titleEl = $("run-section-title");
    const root = $("run-list");
    if (state.authBlocked) {
      if (titleEl) titleEl.textContent = "最近运行 Runs";
      if (root) root.replaceChildren();
      return;
    }
    if (titleEl) {
      titleEl.textContent = `最近运行 Runs (${state.runs.length})`;
    }
    const prevScroll = root.scrollTop;
    const items = [];
    for (const run of state.runs) {
      const selected = state.mode === "run" && state.activeRunId === run.run_id;
      const stLabel = RUN_STATUS_LABELS[run.status] || run.status;
      const curStep = run.current_step ? run.current_step.title || run.current_step.step_id : "";
      const dur = formatDuration(run.duration_sec);

      const pill = el(
        "span",
        { className: `status-pill st-${run.status}` },
        el("span", { className: "dot" }),
        stLabel
      );

      const card = el(
        "button",
        {
          type: "button",
          className: `list-card${selected ? " selected" : ""}`,
          role: "option",
          "aria-selected": String(selected),
          onClick: () => selectRun(run.run_id),
        },
        el(
          "div",
          { className: "card-row" },
          el("span", { className: "card-title", text: run.workflow_name || run.workflow_id }),
          pill
        ),
        el(
          "div",
          { className: "card-row" },
          el("span", { className: "card-id", text: run.run_id }),
          el("span", { className: "card-id card-progress", text: run.progress || "" })
        ),
        el(
          "div",
          { className: "card-meta" },
          curStep ? el("span", { text: curStep }) : null,
          dur ? el("span", { className: "mono", text: `· ${dur}` }) : null,
          el("span", { text: `· ${formatRelativeTime(run.created_at)}` })
        )
      );
      items.push(card);
    }

    if (items.length === 0) {
      items.push(el("div", { className: "list-empty", text: "暂无运行记录，点击顶部「▶ 运行」发起" }));
    }
    root.replaceChildren(...items);
    root.scrollTop = prevScroll;
  }

  function renderRunBanner() {
    const banner = $("run-banner");
    if (state.mode !== "run" || !state.activeRun) {
      banner.classList.add("hidden");
      return;
    }
    const run = state.activeRun;
    banner.classList.remove("hidden");

    const stEl = $("run-banner-status");
    stEl.className = `status-pill st-${run.status}`;
    stEl.replaceChildren(
      el("span", { className: "dot" }),
      document.createTextNode(RUN_STATUS_LABELS[run.status] || run.status)
    );
    const modeEl = $("run-banner-mode");
    if (modeEl) {
      const execMeta = reviewApi.formatExecutionModeBadge
        ? reviewApi.formatExecutionModeBadge(run.execution_mode)
        : { label: run.execution_mode === "router_managed" ? "Router 托管" : "自治执行", cls: "badge-auto-exec", desc: "" };
      modeEl.className = `badge ${execMeta.cls}`;
      modeEl.textContent = execMeta.label;
      modeEl.title = execMeta.desc || run.execution_mode || "autonomous";
    }
    $("run-banner-id").textContent = run.run_id;
    const doneCnt = (run.steps || []).filter((s) => s.status === "completed" || s.status === "skipped").length;
    let durSec = run.duration_sec;
    if (!TERMINAL_RUN_STATUSES.has(run.status) && run.created_at) {
      const startMs = Date.parse(run.created_at);
      if (!Number.isNaN(startMs)) {
        durSec = Math.max(Number(durSec || 0), Math.round((Date.now() - startMs) / 1000));
      }
    }
    const dur = formatDuration(durSec);
    const topicSuffix = run.topic ? ` · #${run.topic}` : "";
    $("run-banner-meta").textContent = `${doneCnt}/${(run.steps || []).length} 步${dur ? ` · 耗时 ${dur}` : ""}${topicSuffix}`;

    const isActive = run.status === "running" || run.status === "waiting_gate";
    const isPaused = run.status === "paused";
    $("btn-run-pause").classList.toggle("hidden", !isActive);
    $("btn-run-resume").classList.toggle("hidden", !isPaused);
    $("btn-run-cancel").classList.toggle("hidden", !(isActive || isPaused));
  }

  function renderCenterStage({ autoFit = false } = {}) {
    const isRun = state.mode === "run";
    const isReview = state.mode === "review";
    const isEdit = !isRun && !isReview;
    const isYaml = isYamlInspectorHidden({ mode: state.mode, view: state.view });
    const ws = $("workspace");
    if (ws) {
      ws.classList.toggle("yaml-mode", isYaml);
      ws.dataset.view = isYaml ? "yaml" : "dag";
    }
    document.body.classList.toggle("yaml-view-active", isYaml);
    $("dag-view").classList.toggle("hidden", isYaml);
    $("yaml-view").classList.toggle("hidden", !isYaml);

    // H8 & M4 & v0.4: Strictly hide edit-only toolbar groups in run & review modes
    $("toolbar-edit-group").classList.toggle("hidden", !isEdit);
    $("toolbar-history-sep").classList.toggle("hidden", !isEdit);
    $("toolbar-history-group").classList.toggle("hidden", !isEdit);
    $("toolbar-edit-sep").classList.toggle("hidden", !isEdit);

    const revGroup = $("toolbar-review-group");
    const revSep = $("toolbar-review-sep");
    if (revGroup) revGroup.classList.toggle("hidden", !isReview);
    if (revSep) revSep.classList.toggle("hidden", !isReview);
    const lockBtn = $("btn-review-drag-lock");
    if (lockBtn && isReview) {
      lockBtn.textContent = state.reviewDragLocked ? "✓ 画布已锁定" : "✎ 拓扑编辑已解锁";
      lockBtn.classList.toggle("btn-warn-ghost", !state.reviewDragLocked);
      lockBtn.classList.toggle("btn-ghost", state.reviewDragLocked);
    }

    $("toolbar-run-group").classList.toggle("hidden", !isRun);
    $("toolbar-run-sep").classList.toggle("hidden", !isRun);
    $("btn-reopen-toolbar").disabled = !isRun || !state.selectedStepId;
    renderHistoryButtons();

    if (isYaml) {
      $("yaml-path").textContent = state.sourcePath || `~/.collie/workflows/${state.activeWorkflowId || "new"}.yaml`;
      return;
    }
    renderDag({ autoFit });
  }

  function renderCanvasHint() {
    const hint = $("canvas-hint");
    if (!hint) return;
    if (state.mode === "review" && state.activeDraft) {
      hint.classList.remove("hidden");
      hint.classList.toggle("edge-selected", !state.reviewDragLocked);
      hint.textContent = state.reviewDragLocked
        ? "审阅模式已锁定画布防误拖 · 点击任意节点可在右侧轻调模型/超时/门禁"
        : "高级拓扑编辑已解锁 · 拖动节点或端口连线将实时写回草案";
      return;
    }
    const hasSteps =
      state.mode === "edit" &&
      state.view === "dag" &&
      state.workflowModel &&
      Array.isArray(state.workflowModel.steps) &&
      state.workflowModel.steps.length > 0;
    if (!hasSteps) {
      hint.classList.add("hidden");
      hint.classList.remove("edge-selected");
      return;
    }
    hint.classList.remove("hidden");
    if (state.selectedEdge && state.selectedEdge.from && state.selectedEdge.to) {
      hint.classList.add("edge-selected");
      hint.textContent = `已选中连线 ${state.selectedEdge.from} → ${state.selectedEdge.to} · 点击 × 或按 Delete 断开`;
    } else {
      hint.classList.remove("edge-selected");
      hint.textContent = "拖拽底部/右侧实心圆点连线 · 点击连线可删除";
    }
  }

  function renderDag({ autoFit = false } = {}) {
    if (!dagCanvas) return;
    if (state.mode === "run" && state.activeRun) {
      const snap = state.activeRun.workflow_snapshot || {};
      const steps = snap.steps || [];
      const runMap = new Map((state.activeRun.steps || []).map((sr) => [sr.step_id, sr]));
      dagCanvas.render({
        steps,
        selectedStepId: state.selectedStepId,
        runStepMap: runMap,
        reviewMode: false,
        dragLocked: false,
        autoFit,
      });
    } else if (state.mode === "review" && state.activeDraft && state.activeDraft.draft && state.activeDraft.draft.spec) {
      const draftSteps = state.activeDraft.draft.spec.steps || [];
      const sem = state.activeDraft.semantic_diff || {};
      const diffMap = reviewApi.buildDiffStepMap ? reviewApi.buildDiffStepMap(sem) : null;
      const removedIds = new Set(((sem.steps && sem.steps.removed) || []).map((r) => r.id));
      const activeSteps =
        state.activeDraft.active && state.activeDraft.active.spec && Array.isArray(state.activeDraft.active.spec.steps)
          ? state.activeDraft.active.spec.steps
          : [];
      const removedSteps = activeSteps.filter((s) => removedIds.has(s.id));
      dagCanvas.render({
        steps: draftSteps,
        selectedStepId: state.selectedStepId,
        selectedEdge: state.reviewDragLocked ? null : state.selectedEdge,
        runStepMap: null,
        diffMap,
        removedSteps,
        reviewMode: true,
        dragLocked: state.reviewDragLocked,
        autoFit,
      });
    } else if (state.workflowModel) {
      dagCanvas.render({
        steps: state.workflowModel.steps || [],
        selectedStepId: state.selectedStepId,
        selectedEdge: state.selectedEdge,
        runStepMap: null,
        reviewMode: false,
        dragLocked: false,
        autoFit,
      });
    } else {
      dagCanvas.render({ steps: [], selectedStepId: null, selectedEdge: null, runStepMap: null, autoFit: false });
    }
    renderCanvasHint();
  }

  function renderRightInspector() {
    const isRun = state.mode === "run" && Boolean(state.activeRun);
    const isReview = state.mode === "review" && Boolean(state.activeDraft);
    const isEdit = !isRun && !isReview;
    const revPane = $("inspector-review");
    if (revPane) revPane.classList.toggle("hidden", !isReview);
    $("inspector-edit").classList.toggle("hidden", !isEdit);
    $("inspector-run").classList.toggle("hidden", !isRun);

    if (isRun) {
      renderRunInspector();
    } else if (isReview) {
      renderReviewInspector();
    } else {
      renderEditInspector();
    }
  }

  // ---- Edit Mode Right Inspector ----
  function renderEditInspector() {
    $("prop-tab-node").classList.toggle("active", state.editTab === "node");
    $("prop-tab-node").setAttribute("aria-selected", String(state.editTab === "node"));
    $("prop-tab-workflow").classList.toggle("active", state.editTab === "workflow");
    $("prop-tab-workflow").setAttribute("aria-selected", String(state.editTab === "workflow"));
    $("prop-node-body").classList.toggle("hidden", state.editTab !== "node");
    $("prop-workflow-body").classList.toggle("hidden", state.editTab !== "workflow");

    if (state.editTab === "node") {
      renderNodeProperties($("prop-node-body"));
    } else {
      renderWorkflowProperties($("prop-workflow-body"));
    }
  }

  function renameStepReferences(steps, oldId, newId) {
    const escaped = oldId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const refRe = new RegExp(`(steps\\.)${escaped}(?![A-Za-z0-9_-])`, "g");
    for (const s of steps) {
      s.needs = (s.needs || []).map((d) => (d === oldId ? newId : d));
      if (typeof s.prompt === "string" && s.prompt.includes(`steps.${oldId}`)) {
        s.prompt = s.prompt.replace(refRe, `$1${newId}`);
      }
      if (typeof s.when === "string" && s.when.includes(`steps.${oldId}`)) {
        s.when = s.when.replace(refRe, `$1${newId}`);
      }
    }
  }

  function renderNodeProperties(container) {
    if (!state.workflowModel) {
      container.replaceChildren(
        el("div", { className: "list-empty", text: "请在左侧选择工作流，或先修复 YAML 语法错误。" })
      );
      return;
    }
    const steps = state.workflowModel.steps || [];
    const step = steps.find((s) => s.id === state.selectedStepId);
    if (!step) {
      container.replaceChildren(el("div", { className: "list-empty", text: "点击画布中的任意节点查看或编辑属性" }));
      return;
    }

    const nodes = [];

    const titleInput = el("input", {
      className: "input",
      value: step.title || "",
      onInput: (ev) => {
        step.title = ev.target.value;
        markDirty({ redrawDag: true, label: `修改标题 ${step.id}`, mergeKey: `step:${step.id}:title` });
      },
    });
    nodes.push(el("div", { className: "field" }, el("label", { className: "field-label", text: "节点标题 (title)" }), titleInput));

    const idInput = el("input", {
      className: "input mono",
      value: step.id || "",
      onChange: (ev) => {
        const nextId = ev.target.value.trim();
        if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(nextId)) {
          showToast("步骤 ID 仅允许小写字母、数字、连字符和下划线", "err");
          ev.target.value = step.id;
          return;
        }
        if (nextId !== step.id && steps.some((s) => s.id === nextId)) {
          showToast(`步骤 ID ${nextId} 已存在`, "err");
          ev.target.value = step.id;
          return;
        }
        const oldId = step.id;
        step.id = nextId;
        renameStepReferences(steps, oldId, nextId);
        state.selectedStepId = nextId;
        state.selectedEdge = null;
        markDirty({ label: `重命名步骤 ${oldId} → ${nextId}` });
        renderEditInspector();
      },
    });
    nodes.push(
      el(
        "div",
        { className: "field" },
        el("label", { className: "field-label" }, el("span", { text: "步骤 ID (id)" }), el("span", { className: "field-hint", text: "重命名同步更新依赖与引用" })),
        idInput
      )
    );

    const typeSelect = el(
      "select",
      {
        className: "select",
        onChange: (ev) => {
          const nextType = ev.target.value;
          step.type = nextType;
          if (nextType === "gate") {
            step.timeout_sec = null;
            delete step.reopen_on;
            delete step.command;
            delete step.argv;
            delete step.method;
            delete step.url;
            if (!Array.isArray(step.options) || step.options.length < 2) {
              step.options = [
                { label: "批准继续", description: "继续下游步骤" },
                { label: "中止跳过", description: "跳过后续动作" },
              ];
            }
          } else if (nextType === "shell") {
            delete step.options;
            delete step.method;
            delete step.url;
            if (!step.command && (!Array.isArray(step.argv) || step.argv.length === 0)) {
              step.command = "echo ok";
            }
            if (!step.timeout_sec) step.timeout_sec = 120;
            if (step.parse_json === undefined) step.parse_json = false;
          } else if (nextType === "http") {
            delete step.options;
            delete step.command;
            delete step.argv;
            if (!step.method) step.method = "GET";
            if (!step.url) step.url = "https://example.com";
            if (!Array.isArray(step.expect_status) || step.expect_status.length === 0) {
              step.expect_status = [200];
            }
            if (step.parse_json === undefined) step.parse_json = true;
            if (!step.timeout_sec) step.timeout_sec = 30;
          } else {
            delete step.options;
            delete step.command;
            delete step.argv;
            delete step.method;
            delete step.url;
            if (step.timeout_sec === null) {
              delete step.timeout_sec;
            }
            if (!step.worker_kind) {
              step.worker_kind =
                (state.workflowModel && state.workflowModel.defaults && state.workflowModel.defaults.worker_kind) ||
                state.defaultWorkerKind ||
                "claude";
            }
            if (!step.prompt) {
              step.prompt = `请执行步骤 ${step.id}，并将结果写入 \`{{ steps.${step.id}.artifact_path }}/output.json\`。`;
            }
          }
          markDirty({ label: `切换步骤类型 ${step.id}` });
          renderEditInspector();
        },
      },
      el("option", { value: "agent", text: "agent（智能体）" }),
      el("option", { value: "auto", text: "auto（自动执行 · 兼容）" }),
      el("option", { value: "shell", text: "shell（脚本 · 0 Token）" }),
      el("option", { value: "http", text: "http（探针 · 0 Token）" }),
      el("option", { value: "gate", text: "gate（人工卡点）" })
    );
    const curStepType = String(step.type || "auto").toLowerCase();
    typeSelect.value = ["agent", "auto", "shell", "http", "gate"].includes(curStepType)
      ? curStepType
      : "auto";

    const safetySelect = el(
      "select",
      {
        className: "select",
        onChange: (ev) => {
          step.safety = ev.target.value;
          markDirty({ label: `修改安全级别 ${step.id}` });
        },
      },
      ...SAFETY_LEVELS.map((lv) => el("option", { value: lv, text: SAFETY_LABELS[lv] || lv }))
    );
    safetySelect.value = step.safety || "read_only";

    nodes.push(
      el(
        "div",
        { className: "field-row" },
        el("div", { className: "field" }, el("label", { className: "field-label", text: "类型 (type)" }), typeSelect),
        el("div", { className: "field" }, el("label", { className: "field-label", text: "安全级别 (safety)" }), safetySelect)
      )
    );

    const currentNeeds = Array.isArray(step.needs) ? step.needs : [];
    const chipList = el(
      "div",
      { className: "chip-list" },
      ...(currentNeeds.length > 0
        ? currentNeeds.map((dep) =>
            el(
              "span",
              { className: "tag-chip" },
              dep,
              el("button", {
                type: "button",
                text: "×",
                title: `移除依赖 ${dep}`,
                onClick: () => {
                  handleDeleteEdge(dep, step.id);
                },
              })
            )
          )
        : [el("span", { className: "field-hint", text: "无前置依赖（入口节点）" })])
    );

    const availableDeps = getAvailableUpstreamSteps(steps, step.id);
    const depSelect = el(
      "select",
      { className: "select" },
      el("option", { value: "", text: availableDeps.length ? "+ 添加上游依赖…" : "无可添加依赖" }),
      ...availableDeps.map((s) => el("option", { value: s.id, text: `${s.id} (${s.title})` }))
    );
    const addDepBtn = el("button", {
      type: "button",
      className: "btn btn-sm btn-secondary",
      text: "添加",
      disabled: availableDeps.length === 0,
      onClick: () => {
        if (!depSelect.value) return;
        if (canAddEdgeFn) {
          const check = canAddEdgeFn(steps, depSelect.value, step.id);
          if (!check.ok) {
            showToast(check.reason, "err");
            return;
          }
        }
        handleConnectEdge(depSelect.value, step.id);
      },
    });
    nodes.push(
      el(
        "div",
        { className: "field" },
        el("label", { className: "field-label", text: "前置依赖 (needs)" }),
        chipList,
        el("div", { className: "inline-add" }, depSelect, addDepBtn)
      )
    );

    const whenInput = el("input", {
      id: "field-step-when",
      className: "input mono",
      value: step.when || "",
      placeholder: "例如: {{ steps.delivery_gate.choice != '中止不归档' }}",
      onInput: (ev) => {
        const v = ev.target.value.trim();
        step.when = v || null;
        markDirty({ label: `修改条件 ${step.id}`, mergeKey: `step:${step.id}:when` });
      },
    });
    nodes.push(
      el(
        "div",
        { className: "field" },
        el("label", { className: "field-label" }, el("span", { text: "执行条件 (when)" }), el("span", { className: "field-hint", text: "虚线边条件胶囊" })),
        whenInput
      )
    );

    const isGateType = curStepType === "gate";
    const isShellType = curStepType === "shell";
    const isHttpType = curStepType === "http";
    const isAgentType = !isGateType && !isShellType && !isHttpType;

    if (isGateType) {
      const opts = Array.isArray(step.options) ? step.options : [];
      const optRows = opts.map((opt, idx) => {
        const lblIn = el("input", {
          className: "input",
          value: opt.label || "",
          placeholder: "选项标签（必填）",
          onInput: (ev) => {
            opt.label = ev.target.value;
            markDirty({ redrawDag: false, label: `编辑卡点选项 ${step.id}`, mergeKey: `step:${step.id}:opt:${idx}:label` });
          },
        });
        const descIn = el("input", {
          className: "input",
          value: opt.description || "",
          placeholder: "选项说明（可选）",
          onInput: (ev) => {
            opt.description = ev.target.value;
            markDirty({ redrawDag: false, label: `编辑选项说明 ${step.id}`, mergeKey: `step:${step.id}:opt:${idx}:desc` });
          },
        });
        return el(
          "div",
          { className: "option-row" },
          el(
            "div",
            { className: "card-row" },
            el("span", { className: "field-hint", text: `选项 #${idx + 1}` }),
            el("button", {
              type: "button",
              className: "btn btn-xs btn-danger-ghost",
              text: "移除",
              disabled: opts.length <= 2,
              onClick: () => {
                step.options = opts.filter((_, i) => i !== idx);
                markDirty({ label: `移除卡点选项 ${step.id}` });
                renderEditInspector();
              },
            })
          ),
          lblIn,
          descIn
        );
      });

      const addOptBtn = el("button", {
        type: "button",
        className: "btn btn-xs btn-secondary",
        text: "+ 添加卡点选项",
        onClick: () => {
          step.options = [...opts, { label: `选项 ${opts.length + 1}`, description: "" }];
          markDirty({ label: `新增卡点选项 ${step.id}` });
          renderEditInspector();
        },
      });
      nodes.push(
        el(
          "div",
          { className: "panel-card gate-card" },
          el("div", { className: "panel-card-title" }, el("span", { text: "卡点选项 (gate options ≥ 2)" }), addOptBtn),
          ...optRows
        )
      );
    } else if (isShellType) {
      const hasArgv = Array.isArray(step.argv) && step.argv.length > 0;
      const cmdArea = el("textarea", {
        className: "textarea textarea-sm mono",
        value: hasArgv ? step.argv.join(" ") : step.command || "",
        placeholder: "输入 Shell 命令（支持 {{ inputs.xxx | shell_quote }}）",
        onInput: (ev) => {
          const val = ev.target.value;
          step.command = val;
          if ("argv" in step) delete step.argv;
          markDirty({ redrawDag: false, label: `编辑 Shell 命令 ${step.id}`, mergeKey: `step:${step.id}:command` });
        },
      });
      const cwdIn = el("input", {
        className: "input mono",
        value: step.cwd || "",
        placeholder: "可选工作目录，如 {{ inputs.repo_path }}",
        onInput: (ev) => {
          applyOptionalStringField(step, "cwd", ev.target.value);
          markDirty({ redrawDag: false, label: `修改工作目录 ${step.id}`, mergeKey: `step:${step.id}:cwd` });
        },
      });
      const exitCodesIn = el("input", {
        className: "input mono",
        value: Array.isArray(step.allow_exit_codes) ? step.allow_exit_codes.join(", ") : "0",
        placeholder: "0",
        onChange: (ev) => {
          const nums = ev.target.value
            .split(",")
            .map((s) => parseInt(s.trim(), 10))
            .filter((n) => !Number.isNaN(n));
          step.allow_exit_codes = nums.length > 0 ? Array.from(new Set(nums)) : [0];
          markDirty({ redrawDag: false, label: `修改允许退出码 ${step.id}` });
        },
      });
      const parseJsonChk = el("input", {
        type: "checkbox",
        checked: Boolean(step.parse_json),
        onChange: (ev) => {
          step.parse_json = ev.target.checked;
          markDirty({ redrawDag: true, label: `切换 parse_json ${step.id}` });
        },
      });

      nodes.push(
        el(
          "div",
          { className: "panel-card" },
          el("div", { className: "panel-card-title", text: "Shell 执行配置 (0 Token)" }),
          hasArgv
            ? el("div", { className: "field-hint mono", text: `当前为 argv 数组（编辑下方将切换为 command）：${JSON.stringify(step.argv)}` })
            : null,
          el("div", { className: "field" }, el("label", { className: "field-label", text: "命令 (command)" }), cmdArea),
          el("div", { className: "field" }, el("label", { className: "field-label", text: "工作目录 (cwd)" }), cwdIn),
          el("div", { className: "field" }, el("label", { className: "field-label", text: "允许退出码 (allow_exit_codes)" }), exitCodesIn),
          el("label", { className: "checkbox-label" }, parseJsonChk, "解析 stdout JSON 写入 output.json (parse_json)")
        )
      );
    } else if (isHttpType) {
      const methodSel = el(
        "select",
        {
          className: "select",
          onChange: (ev) => {
            step.method = ev.target.value;
            markDirty({ redrawDag: true, label: `修改 HTTP 方法 ${step.id}` });
          },
        },
        el("option", { value: "GET", text: "GET" }),
        el("option", { value: "POST", text: "POST" }),
        el("option", { value: "PUT", text: "PUT" })
      );
      methodSel.value = String(step.method || "GET").toUpperCase();

      const urlIn = el("input", {
        className: "input mono",
        value: step.url || "",
        placeholder: "https://example.com/api",
        onInput: (ev) => {
          step.url = ev.target.value.trim();
          markDirty({ redrawDag: false, label: `修改 HTTP URL ${step.id}`, mergeKey: `step:${step.id}:url` });
        },
      });
      const expectIn = el("input", {
        className: "input mono",
        value: Array.isArray(step.expect_status) ? step.expect_status.join(", ") : "200",
        placeholder: "200, 201",
        onChange: (ev) => {
          const nums = ev.target.value
            .split(",")
            .map((s) => parseInt(s.trim(), 10))
            .filter((n) => !Number.isNaN(n) && n >= 100 && n <= 599);
          step.expect_status = nums.length > 0 ? Array.from(new Set(nums)) : [200];
          markDirty({ redrawDag: false, label: `修改期望状态码 ${step.id}` });
        },
      });
      const parseJsonChk = el("input", {
        type: "checkbox",
        checked: step.parse_json !== false,
        onChange: (ev) => {
          step.parse_json = ev.target.checked;
          markDirty({ redrawDag: false, label: `切换 HTTP parse_json ${step.id}` });
        },
      });

      nodes.push(
        el(
          "div",
          { className: "panel-card" },
          el("div", { className: "panel-card-title", text: "HTTP 请求配置 (0 Token)" }),
          el(
            "div",
            { className: "field-row" },
            el("div", { className: "field" }, el("label", { className: "field-label", text: "方法 (method)" }), methodSel),
            el("div", { className: "field" }, el("label", { className: "field-label", text: "期望状态码" }), expectIn)
          ),
          el("div", { className: "field" }, el("label", { className: "field-label", text: "请求地址 (url)" }), urlIn),
          el("label", { className: "checkbox-label" }, parseJsonChk, "解析响应 JSON 写入 output.json (parse_json)")
        )
      );
    } else {
      const skills = Array.isArray(step.skills) ? step.skills : [];
      const skillChips = el(
        "div",
        { className: "chip-list" },
        ...(skills.length > 0
          ? skills.map((sk) =>
              el(
                "span",
                { className: "tag-chip" },
                sk,
                el("button", {
                  type: "button",
                  text: "×",
                  onClick: () => {
                    step.skills = skills.filter((x) => x !== sk);
                    markDirty({ label: `移除技能 ${sk}` });
                    renderEditInspector();
                  },
                })
              )
            )
          : [el("span", { className: "field-hint", text: "未绑定 skills" })])
      );
      const skillIn = el("input", { className: "input mono", placeholder: "输入 skill 名" });
      const addSkill = () => {
        const val = skillIn.value.trim();
        if (!val) return;
        if (!skills.includes(val)) {
          step.skills = [...skills, val];
          markDirty({ label: `添加技能 ${val}` });
          renderEditInspector();
        }
        skillIn.value = "";
      };
      skillIn.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          addSkill();
        }
      });
      nodes.push(
        el(
          "div",
          { className: "field" },
          el("label", { className: "field-label", text: "技能标签 (skills)" }),
          skillChips,
          el(
            "div",
            { className: "inline-add" },
            skillIn,
            el("button", { type: "button", className: "btn btn-sm btn-secondary", text: "添加", onClick: addSkill })
          )
        )
      );

      const currentWk =
        step.worker_kind ||
        (state.workflowModel.defaults && state.workflowModel.defaults.worker_kind) ||
        state.defaultWorkerKind ||
        "claude";
      const wkOpts = buildWorkerKindOptions(state.engines, currentWk);
      const wkSel = el(
        "select",
        {
          className: "select",
          onChange: (ev) => {
            step.worker_kind = ev.target.value;
            markDirty({ label: `修改执行器 ${step.id}` });
          },
        },
        ...wkOpts.map((opt) => el("option", { value: opt.value, text: opt.label }))
      );
      wkSel.value = currentWk;

      const efSel = el(
        "select",
        {
          className: "select",
          onChange: (ev) => {
            step.effort = ev.target.value;
            markDirty({ redrawDag: false, label: `修改思考强度 ${step.id}` });
          },
        },
        ...EFFORTS.map((e) => el("option", { value: e, text: e }))
      );
      efSel.value = step.effort || "high";

      nodes.push(
        el(
          "div",
          { className: "field-row" },
          el("div", { className: "field" }, el("label", { className: "field-label", text: "执行器 (worker)" }), wkSel),
          el("div", { className: "field" }, el("label", { className: "field-label", text: "思考强度 (effort)" }), efSel)
        )
      );

      const modelIn = el("input", {
        className: "input mono",
        value: step.model || "",
        placeholder: "可选，留空继承默认（如 claude-sonnet-4-5 / o3）",
        onInput: (ev) => {
          applyOptionalStringField(step, "model", ev.target.value);
          markDirty({ redrawDag: true, label: `修改模型 ${step.id}`, mergeKey: `step:${step.id}:model` });
        },
      });
      nodes.push(
        el(
          "div",
          { className: "field" },
          el(
            "label",
            { className: "field-label" },
            el("span", { text: "模型 (model)" }),
            el("span", { className: "field-hint", text: "留空自动省略" })
          ),
          modelIn
        )
      );

      const cwdIn = el("input", {
        className: "input mono",
        value: step.cwd || "",
        placeholder: "可选工作目录，如 {{ inputs.repo_path }}",
        onInput: (ev) => {
          applyOptionalStringField(step, "cwd", ev.target.value);
          markDirty({ redrawDag: false, label: `修改工作目录 ${step.id}`, mergeKey: `step:${step.id}:cwd` });
        },
      });
      nodes.push(
        el("div", { className: "field" }, el("label", { className: "field-label", text: "工作目录 (cwd)" }), cwdIn)
      );
    }

    if (!isGateType) {
      const retriesIn = el("input", {
        className: "input mono",
        type: "number",
        min: "0",
        max: "20",
        value: String(step.max_retries ?? 0),
        onChange: (ev) => {
          const n = parseInt(ev.target.value, 10);
          step.max_retries = Number.isNaN(n) || n < 0 ? 0 : n;
          markDirty({ label: `修改重试次数 ${step.id}` });
        },
      });
      const timeoutUi = describeStepTimeoutInput(step, state.workflowModel, state.meta);
      const timeoutIn = el("input", {
        className: "input mono",
        type: "number",
        min: timeoutUi.min,
        max: "86400",
        value:
          step.timeout_sec === 0
            ? timeoutUi.allowZero
              ? "0"
              : ""
            : step.timeout_sec !== null && step.timeout_sec !== undefined
              ? String(step.timeout_sec)
              : "",
        placeholder: timeoutUi.placeholder,
        onChange: (ev) => {
          const raw = ev.target.value.trim();
          if (!raw) {
            delete step.timeout_sec;
          } else {
            const n = parseInt(raw, 10);
            if (!timeoutUi.allowZero) {
              if (Number.isNaN(n) || n <= 0) {
                delete step.timeout_sec;
                ev.target.value = "";
              } else {
                step.timeout_sec = n;
              }
            } else if (Number.isNaN(n) || n < 0) {
              delete step.timeout_sec;
            } else if (n === 0) {
              step.timeout_sec = 0;
            } else {
              step.timeout_sec = n;
            }
          }
          markDirty({ label: `修改超时时间 ${step.id}` });
        },
      });
      nodes.push(
        el(
          "div",
          { className: "field-row" },
          el("div", { className: "field" }, el("label", { className: "field-label", text: "重试次数 (retries)" }), retriesIn),
          el("div", { className: "field" }, el("label", { className: "field-label", text: "超时秒数 (timeout)" }), timeoutIn)
        )
      );

      if (step.reopen_on && typeof step.reopen_on === "object") {
        const ro = step.reopen_on;
        const loopsSel = el(
          "select",
          {
            className: "select",
            onChange: (ev) => {
              ro.max_loops = Math.max(1, Math.min(5, parseInt(ev.target.value, 10) || 1));
              markDirty({ redrawDag: true, label: `修改返工轮次 ${step.id}` });
            },
          },
          ...[1, 2, 3, 4, 5].map((n) => el("option", { value: String(n), text: `最多 ${n} 轮` }))
        );
        loopsSel.value = String(ro.max_loops || 1);
        const roWhenIn = el("input", {
          className: "input mono",
          value: ro.when || "",
          onInput: (ev) => {
            ro.when = ev.target.value.trim();
            markDirty({ redrawDag: false, label: `修改返工条件 ${step.id}`, mergeKey: `step:${step.id}:reopen_when` });
          },
        });
        nodes.push(
          el(
            "div",
            { className: "panel-card" },
            el(
              "div",
              { className: "panel-card-title" },
              el("span", { text: `自动返工循环 (target: ${ro.target || "-"})` }),
              el("button", {
                type: "button",
                className: "btn btn-xs btn-danger-ghost",
                text: "关闭",
                onClick: () => {
                  delete step.reopen_on;
                  markDirty({ redrawDag: true, label: `关闭返工循环 ${step.id}` });
                  renderEditInspector();
                },
              })
            ),
            el("div", { className: "field" }, el("label", { className: "field-label", text: "轮次上限 (max_loops)" }), loopsSel),
            el("div", { className: "field" }, el("label", { className: "field-label", text: "触发条件 (when)" }), roWhenIn)
          )
        );
      }
    }

    if (isAgentType || isGateType) {
      const promptArea = el("textarea", {
        className: "textarea mono",
        value: step.prompt || "",
        placeholder: "支持 {{ inputs.xxx }} 与 {{ steps.prev.summary }} 模板变量",
        onInput: (ev) => {
          step.prompt = ev.target.value;
          markDirty({ redrawDag: false, label: `编辑提示词 ${step.id}`, mergeKey: `step:${step.id}:prompt` });
        },
      });
      nodes.push(
        el(
          "div",
          { className: "field" },
          el("label", { className: "field-label", text: isGateType ? "拍板说明提示词 (prompt)" : "执行提示词 (prompt)" }),
          promptArea
        )
      );
    }

    nodes.push(
      el(
        "div",
        { className: "divider-top" },
        el("button", {
          type: "button",
          className: "btn btn-sm btn-danger-ghost btn-block",
          text: `删除节点 ${step.id}`,
          onClick: () => deleteStepNode(step.id),
        })
      )
    );

    container.replaceChildren(...nodes);
  }

  function renderWorkflowProperties(container) {
    if (!state.workflowModel) {
      container.replaceChildren(el("div", { className: "list-empty", text: "未加载有效工作流模型" }));
      return;
    }
    const wf = state.workflowModel;
    const nodes = [];

    nodes.push(
      el(
        "div",
        { className: "field" },
        el("label", { className: "field-label", text: "工作流名称 (name)" }),
        el("input", {
          className: "input",
          value: wf.name || "",
          onInput: (ev) => {
            wf.name = ev.target.value;
            markDirty({ redrawDag: false, label: "修改工作流名称", mergeKey: "wf:name" });
          },
        })
      )
    );

    nodes.push(
      el(
        "div",
        { className: "field-row" },
        el(
          "div",
          { className: "field" },
          el("label", { className: "field-label", text: "ID（文件名锁定）" }),
          el("input", { className: "input mono", value: wf.id || "", disabled: true })
        ),
        el(
          "div",
          { className: "field" },
          el("label", { className: "field-label", text: "版本 (version)" }),
          el("input", {
            className: "input mono",
            value: wf.version || "0.1.0",
            onInput: (ev) => {
              wf.version = ev.target.value.trim();
              markDirty({ redrawDag: false, label: "修改工作流版本", mergeKey: "wf:version" });
            },
          })
        )
      )
    );

    nodes.push(
      el(
        "div",
        { className: "field" },
        el("label", { className: "field-label", text: "描述 (description)" }),
        el("textarea", {
          className: "textarea textarea-sm",
          value: wf.description || "",
          onInput: (ev) => {
            wf.description = ev.target.value;
            markDirty({ redrawDag: false, label: "修改工作流描述", mergeKey: "wf:description" });
          },
        })
      )
    );

    const defObj = wf.defaults && typeof wf.defaults === "object" ? wf.defaults : {};
    const ensureDefaultsObj = () => {
      if (!wf.defaults || typeof wf.defaults !== "object") wf.defaults = {};
      return wf.defaults;
    };
    const cleanupEmptyDefaults = () => {
      if (wf.defaults && Object.keys(wf.defaults).length === 0) {
        delete wf.defaults;
      }
    };
    const defWkCur = String(defObj.worker_kind || "").trim();
    const defWkOpts = buildWorkerKindOptions(state.engines, defWkCur, { includeInherit: true });
    const defWkSel = el(
      "select",
      {
        className: "select",
        onChange: (ev) => {
          const target = ensureDefaultsObj();
          applyOptionalStringField(target, "worker_kind", ev.target.value);
          cleanupEmptyDefaults();
          markDirty({ redrawDag: false, label: "修改工作流默认执行器" });
        },
      },
      ...defWkOpts.map((opt) => el("option", { value: opt.value, text: opt.label }))
    );
    defWkSel.value = defWkCur;

    const defModelIn = el("input", {
      className: "input mono",
      value: defObj.model || "",
      placeholder: "可选，留空由执行器决定（如 claude-sonnet-4-5）",
      onInput: (ev) => {
        const target = ensureDefaultsObj();
        applyOptionalStringField(target, "model", ev.target.value);
        cleanupEmptyDefaults();
        markDirty({ redrawDag: false, label: "修改工作流默认模型", mergeKey: "wf:defaults:model" });
      },
    });
    nodes.push(
      el(
        "div",
        { className: "panel-card" },
        el("div", { className: "panel-card-title", text: "默认执行配置 (defaults)" }),
        el("div", { className: "field" }, el("label", { className: "field-label", text: "默认执行器 (worker_kind)" }), defWkSel),
        el("div", { className: "field" }, el("label", { className: "field-label", text: "默认模型 (model)" }), defModelIn)
      )
    );

    wf.inputs = wf.inputs || {};
    const paramCards = [];
    for (const [pname, pspec] of Object.entries(wf.inputs)) {
      const typeSel = el(
        "select",
        {
          className: "select",
          onChange: (ev) => {
            pspec.type = ev.target.value;
            markDirty({ redrawDag: false, label: `修改入参类型 ${pname}` });
          },
        },
        ...INPUT_TYPES.map((t) => el("option", { value: t, text: t }))
      );
      typeSel.value = pspec.type || "string";

      const reqChk = el("input", {
        type: "checkbox",
        checked: Boolean(pspec.required),
        onChange: (ev) => {
          pspec.required = ev.target.checked;
          markDirty({ redrawDag: false, label: `修改入参必填 ${pname}` });
        },
      });

      const defIn = el("input", {
        className: "input mono",
        value: pspec.default !== undefined && pspec.default !== null ? String(pspec.default) : "",
        placeholder: "默认值（可选）",
        onChange: (ev) => {
          const raw = ev.target.value.trim();
          if (raw === "") delete pspec.default;
          else pspec.default = raw;
          markDirty({ redrawDag: false, label: `修改入参默认值 ${pname}` });
        },
      });

      const enumIn = el("input", {
        className: "input mono",
        value: Array.isArray(pspec.enum) ? pspec.enum.join(", ") : "",
        placeholder: "枚举值，逗号分隔（可选）",
        onChange: (ev) => {
          const parts = ev.target.value
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
          if (parts.length > 0) pspec.enum = parts;
          else delete pspec.enum;
          markDirty({ redrawDag: false, label: `修改入参枚举 ${pname}` });
        },
      });

      const descIn = el("input", {
        className: "input",
        value: pspec.description || "",
        placeholder: "参数说明",
        onInput: (ev) => {
          pspec.description = ev.target.value;
          markDirty({ redrawDag: false, label: `修改入参说明 ${pname}`, mergeKey: `wf:input:${pname}:desc` });
        },
      });

      paramCards.push(
        el(
          "div",
          { className: "param-card" },
          el(
            "div",
            { className: "card-row" },
            el("span", { className: "mono param-name", text: pname }),
            el(
              "div",
              { className: "param-actions" },
              el("label", { className: "checkbox-label" }, reqChk, "必填"),
              el("button", {
                type: "button",
                className: "btn btn-xs btn-danger-ghost",
                text: "删除",
                onClick: () => {
                  delete wf.inputs[pname];
                  markDirty({ redrawDag: false, label: `删除入参 ${pname}` });
                  renderEditInspector();
                },
              })
            )
          ),
          el("div", { className: "field-row" }, typeSel, defIn),
          enumIn,
          descIn
        )
      );
    }

    const newParamIn = el("input", { className: "input mono", placeholder: "新增入参名，如 env" });
    const addParam = () => {
      const key = newParamIn.value.trim();
      if (!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(key)) {
        showToast("入参名仅允许字母、数字、下划线和连字符", "err");
        return;
      }
      if (wf.inputs[key]) {
        showToast(`入参 ${key} 已存在`, "err");
        return;
      }
      wf.inputs[key] = { name: key, type: "string", required: false, description: "" };
      newParamIn.value = "";
      markDirty({ redrawDag: false, label: `新增入参 ${key}` });
      renderEditInspector();
    };
    newParamIn.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        addParam();
      }
    });

    nodes.push(
      el(
        "div",
        { className: "panel-card" },
        el("div", { className: "panel-card-title", text: `工作流入参 (inputs · ${Object.keys(wf.inputs).length})` }),
        ...(paramCards.length > 0 ? paramCards : [el("div", { className: "field-hint", text: "暂无入参" })]),
        el(
          "div",
          { className: "inline-add" },
          newParamIn,
          el("button", { type: "button", className: "btn btn-sm btn-secondary", text: "+ 添加", onClick: addParam })
        )
      )
    );

    // M5: Clone / Save As button + Delete Workflow button
    nodes.push(
      el(
        "div",
        { className: "divider-top field" },
        el("button", {
          type: "button",
          className: "btn btn-sm btn-secondary btn-block",
          text: "复制 / 另存为新工作流",
          onClick: () => openSaveAsWorkflowModal({ sourceTitle: `复制工作流 · ${wf.name || wf.id}` }),
        }),
        el("button", {
          type: "button",
          className: "btn btn-sm btn-danger-ghost btn-block",
          text: `删除工作流定义 (${wf.id})`,
          onClick: () => handleDeleteWorkflow(wf.id),
        })
      )
    );

    container.replaceChildren(...nodes);
  }

  // ---- Run Mode Right Monitor (M1 priority order, H3 Gate loop, M7 artifacts, M2 live elapsed) ----
  function renderRunInspector() {
    $("run-tab-step").classList.toggle("active", state.runTab === "step");
    $("run-tab-step").setAttribute("aria-selected", String(state.runTab === "step"));
    $("run-tab-events").classList.toggle("active", state.runTab === "events");
    $("run-tab-events").setAttribute("aria-selected", String(state.runTab === "events"));
    $("run-step-body").classList.toggle("hidden", state.runTab !== "step");
    $("run-events-body").classList.toggle("hidden", state.runTab !== "events");

    if (state.runTab === "step") {
      renderRunStepMonitor($("run-step-body"));
    } else {
      renderRunEvents($("run-events-body"));
    }
  }

  function renderRunStepMonitor(container) {
    const run = state.activeRun;
    if (!run) return;
    const steps = run.steps || [];
    const step = steps.find((s) => s.step_id === state.selectedStepId) || steps[0];
    if (!step) {
      container.replaceChildren(el("div", { className: "list-empty", text: "暂无步骤信息" }));
      return;
    }

    // Preserve scroll position and active gate-note textarea focus/cursor across polls
    const prevScroll = container.scrollTop;
    const activeEl = document.activeElement;
    const focusedNoteKey =
      activeEl && activeEl.dataset && activeEl.dataset.gateNoteKey
        ? activeEl.dataset.gateNoteKey
        : null;
    const selStart = focusedNoteKey ? activeEl.selectionStart : null;
    const selEnd = focusedNoteKey ? activeEl.selectionEnd : null;

    const nodes = [];
    let restoredNoteInput = null;

    // 1. PRIORITY #1 (M1 & H3): Active Waiting Gate Decision Card pinned at very top!
    if (step.type === "gate" && step.status === "waiting_gate") {
      const optDetails =
        Array.isArray(step.option_details) && step.option_details.length > 0
          ? step.option_details
          : (step.options || []).map((lbl) => ({ label: lbl, description: "" }));

      const draft = getGateDraft(run.run_id, step.step_id, step.generation || 0);
      const gateKey = `${run.run_id}:${step.step_id}`;

      // Aggregate direct upstream step artifacts for 1-click preview right inside Gate card (H3)
      const upstreamIds = Array.isArray(step.needs) ? step.needs : [];
      const upstreamArtifacts = [];
      for (const upId of upstreamIds) {
        const upStep = steps.find((s) => s.step_id === upId);
        if (!upStep || !Array.isArray(upStep.artifacts)) continue;
        for (const art of upStep.artifacts) {
          upstreamArtifacts.push({
            stepId: upId,
            stepTitle: upStep.title || upId,
            name: art.name,
            size: art.size,
            isMd: /\.(?:md|markdown)$/i.test(art.name),
          });
        }
      }
      upstreamArtifacts.sort((a, b) => Number(b.isMd) - Number(a.isMd) || a.name.localeCompare(b.name));

      const upstreamBar =
        upstreamArtifacts.length > 0
          ? el(
              "div",
              { className: "gate-upstream-bar" },
              el("div", { className: "field-label", text: `上游待审产物（直达预览 · ${upstreamArtifacts.length} 个）` }),
              el(
                "div",
                { className: "gate-upstream-list" },
                ...upstreamArtifacts.map((ua) =>
                  el(
                    "button",
                    {
                      type: "button",
                      className: `artifact-item${ua.isMd ? " artifact-md" : ""}`,
                      onClick: () => openArtifactPreview(run.run_id, ua.stepId, ua.name),
                    },
                    el("span", {
                      className: "artifact-name mono",
                      text: `${ua.isMd ? "📄 " : ""}${formatMiddleEllipsis(`${ua.stepId}/${ua.name}`, 24)}`,
                      title: `${ua.stepTitle} / ${ua.name}`,
                    }),
                    el("span", { className: "artifact-meta mono", text: `${formatBytes(ua.size)} · 预览` })
                  )
                )
              )
            )
          : null;

      // H3: Multiline textarea for approval note
      const noteInput = el("textarea", {
        className: "textarea gate-note-textarea",
        rows: "2",
        value: draft.note || "",
        disabled: draft.submitting,
        placeholder: "补充拍板意见或条件放行说明（可选，支持多行，轮询自动保留草稿）",
        onInput: (ev) => {
          draft.note = ev.target.value;
        },
      });
      noteInput.dataset.gateNoteKey = gateKey;
      restoredNoteInput = noteInput;

      let gateBtn = null;
      const optButtons = [];

      const syncGateBtnState = () => {
        if (!gateBtn) return;
        if (draft.submitting) {
          gateBtn.disabled = true;
          gateBtn.textContent = "拍板提交中…";
        } else if (!draft.choice) {
          gateBtn.disabled = true;
          gateBtn.textContent = "请先选择一个拍板选项";
        } else {
          gateBtn.disabled = false;
          gateBtn.textContent = `确认拍板：${draft.choice}`;
        }
      };

      const updateOptionSelectionInPlace = (nextLabel) => {
        if (draft.submitting) return;
        draft.choice = nextLabel;
        optButtons.forEach((btn) =>
          btn.classList.toggle("selected", btn.dataset.optionLabel === nextLabel)
        );
        syncGateBtnState();
      };

      for (const opt of optDetails) {
        const btn = el(
          "button",
          {
            type: "button",
            disabled: draft.submitting,
            className: `gate-option-btn${draft.choice === opt.label ? " selected" : ""}`,
            onClick: () => updateOptionSelectionInPlace(opt.label),
          },
          el("span", { className: "gate-option-label", text: opt.label }),
          opt.description ? el("span", { className: "gate-option-desc", text: opt.description }) : null
        );
        btn.dataset.optionLabel = opt.label;
        optButtons.push(btn);
      }

      const seenGeneration = Number(step.generation || 0);
      const targetRunId = run.run_id;
      const executeGateDecision = async (expectedGeneration = seenGeneration) => {
        if (draft.submitting || !draft.choice) return;
        draft.submitting = true;
        syncGateBtnState();
        noteInput.disabled = true;
        optButtons.forEach((b) => (b.disabled = true));

        try {
          const res = await api(
            `api/runs/${encodeURIComponent(targetRunId)}/gates/${encodeURIComponent(step.step_id)}/decide`,
            {
              method: "POST",
              body: buildGateDecisionPayload({
                choice: draft.choice,
                note: draft.note,
                requestId: draft.requestId,
                expectedGeneration,
              }),
            }
          );
          clearGateDraft(targetRunId, step.step_id);
          if (shouldApplyRunMutationResponse(state, targetRunId, res.run)) {
            state.activeRun = res.run;
            state.lastActiveRunSig = runDetailFingerprint(res.run);
          }
          await loadRunList();
          renderAll();
          showHookToast(`拍板完成：${res.result.choice}`, res.hook, targetRunId);
        } catch (err) {
          draft.submitting = false;
          showToast(`拍板失败：${err.message}`, "err");
          syncGateBtnState();
          noteInput.disabled = false;
          optButtons.forEach((b) => (b.disabled = false));
          if (
            err &&
            (err.status === 409 || /代际|冲突/.test(String(err.message || ""))) &&
            state.mode === "run" &&
            state.activeRunId === targetRunId
          ) {
            try {
              await selectRun(targetRunId, { autoFit: false });
            } catch (_) {
              /* ignore refresh error */
            }
          }
        }
      };

      gateBtn = el("button", {
        type: "button",
        className: "btn btn-primary btn-block",
        onClick: () => {
          if (draft.submitting || !draft.choice) {
            showToast("请先选择一个拍板选项", "err");
            return;
          }
          // H3: Always confirm before submitting gate decision, pinning the observed gate generation
          openGateConfirmModal({
            run,
            step,
            choice: draft.choice,
            note: (draft.note || "").trim(),
            expectedGeneration: seenGeneration,
            onConfirm: executeGateDecision,
          });
        },
      });
      syncGateBtnState();

      // H3: Quick reject & reopen upstream button
      const reopenUpstreamBtn =
        upstreamIds.length > 0
          ? el("button", {
              type: "button",
              className: "btn-link gate-reopen-link",
              text:
                upstreamIds.length === 1
                  ? `↺ 证据不足？驳回并返工上游步骤 (${upstreamIds[0]})`
                  : "↺ 证据不足？选择上游步骤发起返工 (Reopen)",
              onClick: () =>
                openReopenModal(upstreamIds[0], {
                  candidateStepIds: upstreamIds.length > 1 ? upstreamIds : null,
                }),
            })
          : null;

      nodes.push(
        el(
          "div",
          { className: "panel-card gate-card" },
          el("div", { className: "panel-card-title", text: "⚑ 人工卡点 · 审阅与拍板" }),
          upstreamBar,
          step.rendered_prompt
            ? el("div", { className: "gate-prompt-md" }, renderSafeMarkdown(step.rendered_prompt, { compact: true }))
            : null,
          ...optButtons,
          noteInput,
          gateBtn,
          reopenUpstreamBtn
        )
      );
    }

    // 2. PRIORITY #2 (M1): Step Status, Live Elapsed & Human-Readable Summary / Error
    const effStatus = step.status === "pending" && step.ready ? "ready" : step.status;
    const sm = STATUS_META[effStatus] || STATUS_META.pending;
    const stPill = el("span", { className: `status-pill ${sm.cls}` }, el("span", { className: "dot" }), sm.label);

    let timeoutSuffix = "";
    if (step.currently_timed_out || (step.status === "running" && step.timed_out)) {
      timeoutSuffix = " [已超时]";
    } else if (step.timed_out) {
      timeoutSuffix = " [曾超时]";
    }

    const elapsedSpan = el("span", {
      className: "kv-val mono",
      text:
        (step.elapsed_sec !== null && step.elapsed_sec !== undefined ? formatDuration(step.elapsed_sec) : "-") +
        timeoutSuffix,
    });
    if (step.status === "running" && step.started_at) {
      elapsedSpan.dataset.liveElapsedStep = step.step_id;
      elapsedSpan.dataset.startedAt = step.started_at;
      elapsedSpan.dataset.elapsedDetail = "1";
      if (step.timeout_sec !== null && step.timeout_sec !== undefined && step.timeout_sec > 0) {
        elapsedSpan.dataset.timeoutSec = String(step.timeout_sec);
      }
    }

    const safetyLabel = SAFETY_SHORT[step.safety] || step.safety || "-";
    const execMeta = reviewApi.formatExecutionModeBadge
      ? reviewApi.formatExecutionModeBadge(run.execution_mode)
      : { label: run.execution_mode === "router_managed" ? "Router 托管" : "自治执行", cls: "badge-auto-exec" };
    const typeMeta = reviewApi.formatStepTypeMeta
      ? reviewApi.formatStepTypeMeta(step.type)
      : { code: String(step.type || "auto").toUpperCase(), label: formatStepTypeLabel(step.type) };

    const stepKv = el(
      "div",
      { className: "kv-grid" },
      el("span", { className: "kv-key", text: "步骤 ID" }),
      el("span", { className: "kv-val mono", text: step.step_id }),
      el("span", { className: "kv-key", text: "执行模式" }),
      el("span", { className: "kv-val" }, el("span", { className: `badge ${execMeta.cls}`, text: execMeta.label })),
      el("span", { className: "kv-key", text: "类型 / 安全" }),
      el(
        "span",
        { className: "kv-val param-actions" },
        el("span", { className: `node-tag kind-${typeMeta.code.toLowerCase()}`, text: typeMeta.label }),
        el("span", { className: `node-tag safety-${step.safety || "read_only"}`, text: safetyLabel })
      )
    );
    if (shouldShowStepAttempts(step)) {
      stepKv.appendChild(el("span", { className: "kv-key", text: "尝试次数" }));
      stepKv.appendChild(
        el("span", { className: "kv-val mono", text: `${step.attempt} / ${(step.max_retries || 0) + 1}` })
      );
    }
    const loopProgress = formatLoopProgress(step);
    if (loopProgress) {
      stepKv.appendChild(el("span", { className: "kv-key", text: "自动返工" }));
      stepKv.appendChild(
        el(
          "span",
          { className: "kv-val mono" },
          el("span", { className: "node-tag node-tag-loop", text: `↺ ${loopProgress}` })
        )
      );
    }
    stepKv.appendChild(el("span", { className: "kv-key", text: "执行耗时" }));
    stepKv.appendChild(elapsedSpan);
    if (step.worker_name || step.worker_kind || step.model) {
      const workerParts = [];
      if (step.worker_name) workerParts.push(step.worker_name);
      else if (step.worker_kind && step.type !== "shell" && step.type !== "http" && step.type !== "gate") {
        workerParts.push(step.worker_kind);
      }
      if (step.model) workerParts.push(step.model);
      if (workerParts.length > 0) {
        stepKv.appendChild(el("span", { className: "kv-key", text: "执行器" }));
        stepKv.appendChild(el("span", { className: "kv-val mono", text: workerParts.join(" · ") }));
      }
    }
    if (step.when) {
      stepKv.appendChild(el("span", { className: "kv-key", text: "执行条件" }));
      stepKv.appendChild(el("span", { className: "kv-val mono", text: step.when }));
    }
    if (step.choice) {
      stepKv.appendChild(el("span", { className: "kv-key", text: "卡点拍板" }));
      stepKv.appendChild(el("span", { className: "kv-val", text: step.choice + (step.decision_note ? `（${step.decision_note}）` : "") }));
    }

    nodes.push(
      el(
        "div",
        { className: "panel-card" },
        el("div", { className: "panel-card-title" }, el("span", { text: step.title || step.step_id }), stPill),
        step.summary ? el("div", { className: "muted", text: `摘要：${step.summary}` }) : null,
        step.error ? el("div", { className: "step-error-text", text: `错误：${step.error}` }) : null,
        stepKv
      )
    );

    // 3. PRIORITY #3 (M1 & M7): Artifacts List (.md reports promoted first + direct download + copy dir path)
    const rawArtifacts = Array.isArray(step.artifacts) ? step.artifacts.slice() : [];
    rawArtifacts.sort((a, b) => {
      const amd = /\.(?:md|markdown)$/i.test(a.name) ? 1 : 0;
      const bmd = /\.(?:md|markdown)$/i.test(b.name) ? 1 : 0;
      return bmd - amd || a.name.localeCompare(b.name);
    });

    if (shouldShowArtifactsCard(step, rawArtifacts)) {
      nodes.push(
        el(
          "div",
          { className: "panel-card" },
          el(
            "div",
            { className: "panel-card-title" },
            el("span", { text: `产物文件 (${rawArtifacts.length})` }),
            step.artifact_path
              ? el("button", {
                  type: "button",
                  className: "btn btn-xs btn-ghost",
                  text: "复制目录路径",
                  title: step.artifact_path,
                  onClick: () => copyText(step.artifact_path, "已复制产物目录路径"),
                })
              : el("span", { className: "field-hint mono", text: step.step_id })
          ),
          ...(rawArtifacts.length > 0
            ? rawArtifacts.map((art) => {
                const isMd = /\.(?:md|markdown)$/i.test(art.name);
                const basePath = `api/runs/${encodeURIComponent(run.run_id)}/steps/${encodeURIComponent(step.step_id)}/artifacts/${encodeURIComponent(art.name)}`;
                const dlBtn = el("button", {
                  type: "button",
                  className: "artifact-dl-btn",
                  text: "↓",
                  title: `直接下载 ${art.name}`,
                  "aria-label": `直接下载 ${art.name}`,
                });
                dlBtn.addEventListener("click", (ev) => {
                  ev.stopPropagation();
                  downloadArtifact(basePath, art.name, dlBtn);
                });
                return el(
                  "div",
                  { className: "artifact-row" },
                  el(
                    "button",
                    {
                      type: "button",
                      className: `artifact-item${isMd ? " artifact-md" : ""}`,
                      onClick: () => openArtifactPreview(run.run_id, step.step_id, art.name),
                    },
                    el("span", {
                      className: "artifact-name mono",
                      text: `${isMd ? "📄 " : ""}${formatMiddleEllipsis(art.name, 22)}`,
                      title: art.name,
                    }),
                    el("span", { className: "artifact-meta mono", text: `${formatBytes(art.size)} · 预览` })
                  ),
                  dlBtn
                );
              })
            : [el("div", { className: "field-hint", text: "该步骤暂无落盘产物文件" })])
        )
      );
    }

    // 4. PRIORITY #4 (M1): Structured Output JSON — collapsed by default & lazy-rendered for large payloads (>4KB)
    if (step.output !== null && step.output !== undefined) {
      const rawJsonStr = JSON.stringify(step.output);
      const byteLen = rawJsonStr.length;
      const isLarge = byteLen > 4096;
      const keysPreview =
        step.output && typeof step.output === "object" && !Array.isArray(step.output)
          ? Object.keys(step.output).slice(0, 6).join(", ") +
            (Object.keys(step.output).length > 6 ? ` 等 ${Object.keys(step.output).length} 项` : "")
          : Array.isArray(step.output)
            ? `数组 (${step.output.length} 项)`
            : typeof step.output;

      const jsonHost = el("div", { className: "field" });
      let jsonExpandedRendered = false;

      const detailsEl = el(
        "details",
        { className: "panel-details" },
        el(
          "summary",
          {},
          el("span", { className: "panel-details-summary-main", text: "步骤结构化产出 (output)" }),
          el("span", { className: "field-hint mono", text: formatBytes(byteLen) })
        ),
        jsonHost
      );

      if (isLarge) {
        jsonHost.appendChild(el("div", { className: "field-hint mono", text: `顶层字段：${keysPreview}` }));
        jsonHost.appendChild(
          el(
            "div",
            { className: "card-row" },
            el("button", {
              type: "button",
              className: "btn btn-xs btn-secondary",
              text: "弹窗查看完整 JSON",
              onClick: () => openJsonPreviewModal(`结构化产出 · ${step.step_id}`, step.output),
            }),
            el("button", {
              type: "button",
              className: "btn btn-xs btn-ghost",
              text: "复制 JSON",
              onClick: () => copyText(JSON.stringify(step.output, null, 2), "已复制步骤 JSON 产出"),
            })
          )
        );
      } else {
        detailsEl.addEventListener("toggle", () => {
          if (detailsEl.open && !jsonExpandedRendered) {
            jsonExpandedRendered = true;
            jsonHost.appendChild(el("pre", { className: "code-block", text: JSON.stringify(step.output, null, 2) }));
          }
        });
      }
      nodes.push(el("div", { className: "panel-card" }, detailsEl));
    }

    // 5. PRIORITY #5 (M1): Run Inputs — collapsed by default so Gate & Reports stay above the fold
    const inputPairs = Object.entries(run.inputs || {});
    if (inputPairs.length > 0) {
      const kv = el("div", { className: "kv-grid" });
      for (const [k, v] of inputPairs) {
        kv.appendChild(el("span", { className: "kv-key mono", text: k }));
        kv.appendChild(el("span", { className: "kv-val mono", text: v === null ? "-" : String(v) }));
      }
      nodes.push(
        el(
          "div",
          { className: "panel-card" },
          el(
            "details",
            { className: "panel-details" },
            el(
              "summary",
              {},
              el("span", { className: "panel-details-summary-main", text: `本次运行入参 (${inputPairs.length} 项)` })
            ),
            kv
          )
        )
      );
    }

    // 6. PRIORITY #6 (M1): Reopen Control
    nodes.push(
      el(
        "div",
        { className: "panel-card" },
        el("div", { className: "panel-card-title", text: "返工控制 (Reopen)" }),
        el("div", { className: "field-hint", text: "重置此步骤及其所有下游依赖步骤，自动归档隔离旧产物，保留无关并行分支成果。" }),
        el("button", {
          type: "button",
          className: "btn btn-warn-ghost btn-block",
          text: `从此步返工 Reopen (${step.step_id})`,
          onClick: () => openReopenModal(step.step_id),
        })
      )
    );

    container.replaceChildren(...nodes);
    container.scrollTop = prevScroll;

    if (
      focusedNoteKey &&
      restoredNoteInput &&
      restoredNoteInput.dataset.gateNoteKey === focusedNoteKey &&
      !restoredNoteInput.disabled
    ) {
      restoredNoteInput.focus({ preventScroll: true });
      if (selStart !== null && selEnd !== null) {
        try {
          restoredNoteInput.setSelectionRange(selStart, selEnd);
        } catch (_) {
          /* ignore */
        }
      }
    }
  }

  // ---- M3: Sanitized, Human-Readable Chinese Event Timeline ----
  function renderRunEvents(container) {
    const run = state.activeRun;
    if (!run) return;
    const prevScroll = container.scrollTop;
    const allEvents = Array.isArray(run.events) ? run.events : [];
    const filtered =
      state.eventsScope === "step" && state.selectedStepId
        ? allEvents.filter((ev) => ev.step_id === state.selectedStepId || !ev.step_id)
        : allEvents;

    const totalHint =
      run.events_has_more && run.events_total
        ? `显示最新 ${filtered.length} / 共 ${run.events_total} 条事件`
        : `共 ${filtered.length} 条事件`;

    const scopeBar = el(
      "div",
      { className: "card-row" },
      el("span", { className: "field-hint", text: totalHint }),
      el(
        "div",
        { className: "segmented" },
        el("button", {
          type: "button",
          className: `seg-btn${state.eventsScope === "step" ? " active" : ""}`,
          text: "当前步骤",
          onClick: () => {
            state.eventsScope = "step";
            renderRunEvents(container);
          },
        }),
        el("button", {
          type: "button",
          className: `seg-btn${state.eventsScope === "all" ? " active" : ""}`,
          text: "全部事件",
          onClick: () => {
            state.eventsScope = "all";
            renderRunEvents(container);
          },
        })
      )
    );

    const rows = filtered
      .slice()
      .reverse()
      .map((ev) => {
        const cleanPayload = sanitizeEventPayload(ev.payload);
        const hasPayload = Object.keys(cleanPayload).length > 0;
        const label = EVENT_TYPE_LABELS[ev.event_type] || ev.event_type;
        const summary = formatEventSummary(ev);

        return el(
          "div",
          { className: "event-item" },
          el(
            "div",
            { className: "event-head" },
            el("span", { className: "event-type", text: label, title: ev.event_type }),
            el("span", { className: "event-time", text: formatRelativeTime(ev.created_at) })
          ),
          ev.step_id ? el("span", { className: "field-hint mono", text: `步骤: ${ev.step_id}` }) : null,
          summary ? el("div", { className: "event-summary", text: summary }) : null,
          hasPayload
            ? el(
                "details",
                { className: "panel-details event-raw" },
                el("summary", { text: "查看原始详情" }),
                el("pre", { className: "code-block", text: JSON.stringify(cleanPayload, null, 2) })
              )
            : null
        );
      });

    container.replaceChildren(
      scopeBar,
      ...(rows.length > 0 ? rows : [el("div", { className: "list-empty", text: "暂无事件记录" })])
    );
    container.scrollTop = prevScroll;
  }

  function renderAll({ autoFit = false } = {}) {
    renderTopbar();
    renderDraftList();
    renderWorkflowList();
    renderRunList();
    renderOnboardingCard();
    renderReviewUI();
    renderRunBanner();
    renderCenterStage({ autoFit });
    renderRightInspector();
  }

  // ---- M2: Lightweight Live Elapsed Ticker (no DOM rebuild, preserves input focus) ----
  function tickLiveElapsed() {
    if (document.hidden || state.mode !== "run" || !state.activeRun) return;
    const now = Date.now();
    document.querySelectorAll("[data-live-elapsed-step]").forEach((node) => {
      const startedAt = node.dataset.startedAt;
      if (!startedAt) return;
      const startMs = Date.parse(startedAt);
      if (Number.isNaN(startMs)) return;
      const sec = Math.max(0, Math.round((now - startMs) / 1000));
      const timeoutSec = node.dataset.timeoutSec ? Number(node.dataset.timeoutSec) : null;
      const timedOut = timeoutSec !== null && !Number.isNaN(timeoutSec) && sec > timeoutSec;
      const suffix = timedOut ? (node.dataset.elapsedDetail ? " [已超时]" : " ⚠") : "";
      node.textContent = formatDuration(sec) + suffix;
    });
    if (!TERMINAL_RUN_STATUSES.has(state.activeRun.status)) {
      renderRunBanner();
    }
  }

  // ---- Incremental Read-Only Polling (Never wakes Router, Never destroys active form state) ----
  async function pollReadOnly() {
    if (document.hidden || state.pollingInFlight || state.authBlocked) return;
    state.pollingInFlight = true;
    const dot = $("poll-indicator");
    dot.classList.add("pulse");
    try {
      await Promise.all([
        loadRunList({ incremental: true }),
        loadDraftList({ incremental: true }),
      ]);

      if (state.mode === "run" && state.activeRunId && state.activeRun) {
        const listed = state.runs.find((r) => r.run_id === state.activeRunId);
        const listChanged =
          listed &&
          (listed.status !== state.activeRun.status ||
            listed.updated_at !== state.activeRun.updated_at);
        if (!TERMINAL_RUN_STATUSES.has(state.activeRun.status) || listChanged) {
          const targetRunId = state.activeRunId;
          const seq = ++state.runFetchSeq;
          const fresh = await api(`api/runs/${encodeURIComponent(targetRunId)}`);
          if (seq !== state.runFetchSeq || state.mode !== "run" || state.activeRunId !== targetRunId) {
            return;
          }
          const nextSig = runDetailFingerprint(fresh);
          state.activeRun = fresh;
          renderRunBanner();
          if (nextSig !== state.lastActiveRunSig) {
            state.lastActiveRunSig = nextSig;
            renderDag({ autoFit: false });
            renderRightInspector();
          }
        }
      }
    } catch (_) {
      /* silent backoff on transient error */
    } finally {
      state.pollingInFlight = false;
      setTimeout(() => dot.classList.remove("pulse"), 250);
    }
  }

  function startPolling() {
    const intervalSec = (state.meta && state.meta.refresh_seconds) || 3;
    clearInterval(state.pollTimer);
    state.pollTimer = setInterval(pollReadOnly, Math.max(1, intervalSec) * 1000);
    clearInterval(state.liveElapsedTimer);
    state.liveElapsedTimer = setInterval(tickLiveElapsed, 1000);
  }

  // ---- Topbar Overflow Menu Helper ----
  function closeMoreMenu() {
    const pop = $("more-menu-popover");
    const btn = $("btn-more-menu");
    if (pop) pop.classList.add("hidden");
    if (btn) btn.setAttribute("aria-expanded", "false");
  }

  // ---- Wire Static Controls ----
  function bindEvents() {
    $("tab-dag").addEventListener("click", () => switchView("dag"));
    $("tab-yaml").addEventListener("click", () => switchView("yaml"));
    $("btn-validate").addEventListener("click", handleValidateClick);
    $("btn-save").addEventListener("click", handleSaveClick);
    $("btn-run").addEventListener("click", () => openRunLaunchModal());
    $("btn-theme").addEventListener("click", () => {
      if (window.CollieWfAppearance) window.CollieWfAppearance.toggleTheme();
      updateThemeButtonLabel();
    });
    window.addEventListener("collie:theme", updateThemeButtonLabel);

    $("ctx-dirty").addEventListener("click", () => {
      if (state.mode === "run" && state.dirty) {
        backToEditMode();
      }
    });

    // Global pending-gate jump button (M4)
    $("btn-pending-gates").addEventListener("click", () => {
      const target = (state.waitingGateRuns || [])[0];
      if (!target) return;
      selectRun(target.run_id, { autoFit: true });
    });

    // Validation pill & error banner "view all" (M6)
    $("validation-pill").addEventListener("click", (ev) => {
      ev.stopPropagation();
      toggleValidationDrawer();
    });
    $("btn-show-all-errors").addEventListener("click", (ev) => {
      ev.stopPropagation();
      state.validationDrawerOpen = true;
      $("validation-pill").setAttribute("aria-expanded", "true");
      renderValidationDrawer();
    });
    $("btn-dismiss-error").addEventListener("click", () => showErrorBanner(""));

    // Overflow "⋯" menu
    $("btn-more-menu").addEventListener("click", (ev) => {
      ev.stopPropagation();
      const pop = $("more-menu-popover");
      const open = pop.classList.toggle("hidden");
      $("btn-more-menu").setAttribute("aria-expanded", String(!open));
    });
    $("more-validate").addEventListener("click", () => {
      closeMoreMenu();
      handleValidateClick();
    });
    const moreYamlBtn = $("more-toggle-yaml");
    if (moreYamlBtn) {
      moreYamlBtn.addEventListener("click", () => {
        closeMoreMenu();
        if (state.mode === "review") {
          openDraftYamlModal();
        } else if (state.mode === "edit") {
          switchView(state.view === "yaml" ? "dag" : "yaml");
        }
      });
    }
    const moreDragBtn = $("more-toggle-drag-lock");
    if (moreDragBtn) {
      moreDragBtn.addEventListener("click", () => {
        closeMoreMenu();
        toggleReviewDragLock();
      });
    }
    const moreCreateDraftBtn = $("more-create-draft");
    if (moreCreateDraftBtn) {
      moreCreateDraftBtn.addEventListener("click", () => {
        closeMoreMenu();
        createRevisionDraftFromActive();
      });
    }
    $("more-reload-disk").addEventListener("click", () => {
      closeMoreMenu();
      if (state.mode === "review" && state.activeDraftId) {
        selectDraft(state.activeDraftId, { autoFit: false }).then((ok) => {
          if (ok) showToast("已刷新最新草案", "ok");
        });
      } else {
        reloadActiveWorkflowFromDisk();
      }
    });
    $("more-theme").addEventListener("click", () => {
      closeMoreMenu();
      if (window.CollieWfAppearance) window.CollieWfAppearance.toggleTheme();
      updateThemeButtonLabel();
    });

    const revDragLockBtn = $("btn-review-drag-lock");
    if (revDragLockBtn) {
      revDragLockBtn.addEventListener("click", toggleReviewDragLock);
    }
    const revTabOv = $("review-tab-overview");
    if (revTabOv) {
      revTabOv.addEventListener("click", () => {
        state.reviewTab = "overview";
        renderReviewInspector();
      });
    }
    const revTabTu = $("review-tab-tune");
    if (revTabTu) {
      revTabTu.addEventListener("click", () => {
        state.reviewTab = "tune";
        renderReviewInspector();
      });
    }
    document.addEventListener("click", (ev) => {
      if (!ev.target.closest(".more-menu-wrap")) closeMoreMenu();
      if (!ev.target.closest("#validation-drawer") && !ev.target.closest("#validation-pill") && !ev.target.closest("#btn-show-all-errors")) {
        closeValidationDrawer();
      }
    });

    // Onboarding card dismiss (M4)
    $("btn-dismiss-onboarding").addEventListener("click", () => {
      try {
        localStorage.setItem("collie-wf-onboarding-dismissed", "1");
      } catch (_) {
        /* ignore */
      }
      renderOnboardingCard();
    });

    $("btn-new-workflow").addEventListener("click", openNewWorkflowModal);
    $("btn-back-edit").addEventListener("click", backToEditMode);

    $("btn-add-auto").addEventListener("click", () => addStepNode("auto"));
    $("btn-add-gate").addEventListener("click", () => addStepNode("gate"));
    $("btn-undo").addEventListener("click", () => performUndo());
    $("btn-redo").addEventListener("click", () => performRedo());
    $("btn-auto-layout").addEventListener("click", handleAutoLayout);
    $("zoom-label").addEventListener("click", () => {
      if (dagCanvas) dagCanvas.fitToView();
    });
    $("btn-zoom-in").addEventListener("click", () => dagCanvas && dagCanvas.zoomStep(0.15));
    $("btn-zoom-out").addEventListener("click", () => dagCanvas && dagCanvas.zoomStep(-0.15));
    $("btn-reopen-toolbar").addEventListener("click", () => openReopenModal(state.selectedStepId));

    document.querySelectorAll("[data-mobile-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        setMobilePane(btn.dataset.mobileTab || "canvas");
      });
    });

    document.querySelectorAll("[data-run-filter]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        state.runFilter = btn.dataset.runFilter || "all";
        document.querySelectorAll("[data-run-filter]").forEach((b) =>
          b.classList.toggle("active", b === btn)
        );
        state.lastRunListSig = null;
        await loadRunList();
      });
    });

    const wfFilterEl = $("run-workflow-filter");
    if (wfFilterEl) {
      wfFilterEl.addEventListener("change", async () => {
        state.runWorkflowFilter = String(wfFilterEl.value || "").trim();
        state.lastRunListSig = null;
        await loadRunList();
      });
    }

    $("btn-run-rerun").addEventListener("click", () => {
      if (!state.activeRun) return;
      openRunLaunchModal({
        prefillInputs: state.activeRun.inputs || {},
        modalTitle: `同参重跑 · ${state.activeRun.workflow_name || state.activeRun.workflow_id}`,
      });
    });
    $("btn-run-new-params").addEventListener("click", () => {
      if (!state.activeRun) return;
      openRunLaunchModal({
        prefillInputs: null,
        modalTitle: `新参运行 · ${state.activeRun.workflow_name || state.activeRun.workflow_id}`,
      });
    });

    $("btn-run-pause").addEventListener("click", async () => {
      const targetRunId = resolveVisibleRunId(state);
      if (!targetRunId) return;
      try {
        const res = await api(`api/runs/${encodeURIComponent(targetRunId)}/pause`, { method: "POST", body: {} });
        if (shouldApplyRunMutationResponse(state, targetRunId, res.run)) {
          state.activeRun = res.run;
          state.lastActiveRunSig = runDetailFingerprint(res.run);
        }
        await loadRunList();
        renderAll();
        showToast("已暂停 Run");
      } catch (err) {
        showToast(err.message, "err");
      }
    });
    $("btn-run-resume").addEventListener("click", async () => {
      const targetRunId = resolveVisibleRunId(state);
      if (!targetRunId) return;
      try {
        const res = await api(`api/runs/${encodeURIComponent(targetRunId)}/resume`, { method: "POST", body: {} });
        if (shouldApplyRunMutationResponse(state, targetRunId, res.run)) {
          state.activeRun = res.run;
          state.lastActiveRunSig = runDetailFingerprint(res.run);
        }
        await loadRunList();
        renderAll();
        showHookToast("已恢复 Run", res.hook, targetRunId);
      } catch (err) {
        showToast(err.message, "err");
      }
    });
    $("btn-run-cancel").addEventListener("click", async () => {
      const rid = resolveVisibleRunId(state);
      if (!rid) return;
      const ok = await confirmModal({
        title: "真取消运行（终止在途执行）",
        message: `确定取消运行 ${rid} 吗？所有进行中的步骤将标记为已取消，并在后台同步终止在途 Agent Worker / 子进程。`,
        confirmText: "确认真取消",
        danger: true,
      });
      if (!ok) return;
      const btn = $("btn-run-cancel");
      if (btn) btn.disabled = true;
      try {
        const res = await api(`api/runs/${encodeURIComponent(rid)}/cancel`, { method: "POST", body: {} });
        if (shouldApplyRunMutationResponse(state, rid, res.run)) {
          state.activeRun = res.run;
          state.lastActiveRunSig = runDetailFingerprint(res.run);
        }
        await loadRunList();
        renderAll();
        const stopped = (res.result && Array.isArray(res.result.stopped_workers) && res.result.stopped_workers) || [];
        showToast(
          stopped.length > 0 ? `已真取消 Run（同步终止 ${stopped.length} 个在途 Worker）` : "已取消 Run",
          "ok"
        );
      } catch (err) {
        showToast(`取消运行失败：${err.message}`, "err");
      } finally {
        if (btn) btn.disabled = false;
      }
    });
    $("btn-run-delete").addEventListener("click", async () => {
      const rid = resolveVisibleRunId(state);
      if (!rid || !state.activeRun || state.activeRun.run_id !== rid) return;
      const isActive = !TERMINAL_RUN_STATUSES.has(state.activeRun.status);
      const stLabel = RUN_STATUS_LABELS[state.activeRun.status] || state.activeRun.status;
      const msg = isActive
        ? `运行「${rid}」仍处于活跃状态（${stLabel}），确定强制删除该 Run 及所有本地产物吗？`
        : `确定永久删除运行「${rid}」及其本地产物目录吗？`;
      const ok = await confirmModal({
        title: "删除运行记录",
        message: msg,
        confirmText: isActive ? "强制删除" : "永久删除",
        danger: true,
      });
      if (!ok) return;
      try {
        await api(`api/runs/${encodeURIComponent(rid)}${isActive ? "?force=1" : ""}`, {
          method: "DELETE",
          body: { force: isActive },
        });
        showToast(`已删除 Run ${rid}`, "ok");
        await loadRunList();
        if (state.mode === "run" && state.activeRunId === rid) {
          backToEditMode();
        } else {
          renderAll();
        }
      } catch (err) {
        showToast(`删除 Run 失败：${err.message}`, "err");
      }
    });

    $("prop-tab-node").addEventListener("click", () => {
      state.editTab = "node";
      renderEditInspector();
    });
    $("prop-tab-workflow").addEventListener("click", () => {
      state.editTab = "workflow";
      renderEditInspector();
    });
    $("run-tab-step").addEventListener("click", () => {
      state.runTab = "step";
      renderRunInspector();
    });
    $("run-tab-events").addEventListener("click", () => {
      state.runTab = "events";
      renderRunInspector();
    });

    $("btn-copy-wf-cmd").addEventListener("click", () => {
      const cmd = buildWfCommand(state.workflowModel);
      copyText(cmd, `已复制 /wf 指令，请粘贴至 Collie 对话框发送`);
    });
    $("btn-copy-steps-card").addEventListener("click", async () => {
      if (!state.activeRunId) return;
      try {
        const res = await api(`api/runs/${encodeURIComponent(state.activeRunId)}/render-steps`);
        await copyText(res.steps_markdown, "已复制 Collie steps 进度卡");
      } catch (err) {
        showToast(`获取 steps 进度卡失败：${err.message}`, "err");
      }
    });
    $("btn-copy-status-cmd").addEventListener("click", () => {
      if (!state.activeRunId) return;
      const cmd = `collie-wf status ${state.activeRunId}`;
      copyText(cmd, "已复制 collie-wf status 命令，可在终端查看");
    });

    // YAML editor bindings (multi-line Tab / Shift+Tab block indent + preserve undo via setRangeText)
    const ta = $("yaml-textarea");
    ta.addEventListener("input", () => {
      state.yamlText = ta.value;
      state.dirty = true;
      state.yamlDirtyFromText = true;
      updateYamlGutter();
      renderTopbar();
      scheduleModelValidation();
    });
    ta.addEventListener("scroll", () => {
      $("yaml-gutter").scrollTop = ta.scrollTop;
    });
    ta.addEventListener("keydown", (ev) => {
      if (ev.key === "Tab") {
        ev.preventDefault();
        const res = applyBlockIndent(ta.value, ta.selectionStart, ta.selectionEnd, ev.shiftKey);
        ta.setRangeText(res.value, 0, ta.value.length, "preserve");
        ta.setSelectionRange(res.selectionStart, res.selectionEnd);
        ta.dispatchEvent(new Event("input"));
      }
    });

    $("btn-format-yaml").addEventListener("click", async () => {
      try {
        const res = await validateYamlText(ta.value);
        if (res.valid && res.canonical_yaml) {
          state.workflowModel = res.spec;
          state.yamlText = res.canonical_yaml;
          state.yamlDirtyFromText = false;
          editHistory.record(captureEditorSnapshot(), { label: "规范化 YAML 格式" });
          state.dirty = editHistory.isDirty();
          syncYamlTextarea(res.canonical_yaml);
          renderTopbar();
          renderHistoryButtons();
          showToast("已按标准格式重新排版 YAML", "ok");
        } else {
          showToast("请先修复 YAML 语法或 Schema 错误", "err");
        }
      } catch (err) {
        showToast(err.message, "err");
      }
    });

    // Modal fullscreen toggle, close, Enter submission & Focus Trap (M9)
    $("btn-modal-fullscreen").addEventListener("click", () => {
      const card = $("modal-card");
      const isFs = card.classList.toggle("modal-fullscreen");
      $("btn-modal-fullscreen").textContent = isFs ? "⤡ 还原" : "⤢ 全屏";
    });
    $("btn-modal-close").addEventListener("click", () => closeModal());
    $("modal-backdrop").addEventListener("click", (ev) => {
      if (ev.target === $("modal-backdrop")) closeModal();
    });
    $("modal-card").addEventListener("keydown", (ev) => {
      if (!modalState.open) return;
      if (ev.key === "Tab") {
        const focusables = getFocusableInModal();
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (ev.shiftKey && document.activeElement === first) {
          ev.preventDefault();
          last.focus();
        } else if (!ev.shiftKey && document.activeElement === last) {
          ev.preventDefault();
          first.focus();
        }
        return;
      }
      if (ev.key === "Enter" && typeof modalState.onSubmit === "function") {
        const tag = ev.target && ev.target.tagName ? ev.target.tagName.toLowerCase() : "";
        if (tag === "textarea") {
          if (ev.metaKey || ev.ctrlKey) {
            ev.preventDefault();
            modalState.onSubmit();
          }
          return;
        }
        if (tag === "button") return;
        ev.preventDefault();
        modalState.onSubmit();
      }
    });

    window.addEventListener("beforeunload", (ev) => {
      if (state.dirty) {
        ev.preventDefault();
        ev.returnValue = "";
      }
    });
    window.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") {
        if (dagCanvas) dagCanvas.cancelWiring();
        if (state.selectedEdge) {
          state.selectedEdge = null;
          renderDag({ autoFit: false });
        }
        closeValidationDrawer();
        closeMoreMenu();
        closeModal();
        return;
      }
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "s") {
        ev.preventDefault();
        if (state.mode === "edit") handleSaveClick();
        return;
      }
      const action = classifyEditorShortcut(ev, {
        mode: state.mode,
        view: state.view,
        modalOpen: modalState.open,
        hasSelectedEdge: Boolean(state.selectedEdge),
        activeElement: document.activeElement,
      });
      if (action === "undo") {
        ev.preventDefault();
        performUndo();
      } else if (action === "redo") {
        ev.preventDefault();
        performRedo();
      } else if (action === "delete_edge" && state.selectedEdge) {
        ev.preventDefault();
        handleDeleteEdge(state.selectedEdge.from, state.selectedEdge.to);
      }
    });
  }

  // ---- Boot with Graceful 401 Direct-Auth Handling (H7) ----
  async function bootLoadData() {
    try {
      await loadMeta();
      await Promise.all([loadEngines(), loadDraftList(), loadWorkflowList(), loadRunList(), loadTemplates()]);
      hideAuthGateStage();

      const deepLink =
        typeof reviewApi.parseDeepLinkParams === "function"
          ? reviewApi.parseDeepLinkParams(window.location.search)
          : { wf: null, mode: null, run: null };

      let opened = false;
      if (deepLink.run) {
        await selectRun(deepLink.run, { autoFit: true });
        opened = state.mode === "run" && state.activeRunId === deepLink.run;
      } else if (deepLink.wf && deepLink.mode === "review") {
        opened = await selectDraft(deepLink.wf, { autoFit: true, fallbackToWorkflow: true });
        if (!opened && state.mode === "edit" && state.activeWorkflowId === deepLink.wf) {
          opened = true;
        }
      } else if (deepLink.wf) {
        if (state.workflows.some((w) => w.id === deepLink.wf)) {
          await selectWorkflow(deepLink.wf, { force: true });
          opened = true;
        } else if (state.drafts.some((d) => d.id === deepLink.wf)) {
          opened = await selectDraft(deepLink.wf, { autoFit: true });
        }
      }

      if (!opened) {
        if (state.workflows.length > 0) {
          const firstActive =
            state.workflows.find((w) => String(w.status || "active").toLowerCase() !== "archived") ||
            state.workflows[0];
          await selectWorkflow(firstActive.id, { force: true });
        } else if (state.drafts.length > 0) {
          await selectDraft(state.drafts[0].id, { autoFit: true });
        } else {
          renderAll();
        }
      }
      startPolling();
      return true;
    } catch (err) {
      if (err && err.status === 401) {
        renderAll();
        renderAuthGateStage("");
        return false;
      }
      renderAll();
      showErrorBanner(`初始化加载失败: ${(err && err.message) || err}`);
      return false;
    }
  }

  async function boot() {
    getDirectToken();
    const dot = $("poll-indicator");
    if (dot) dot.classList.add("inactive");
    initCanvas();
    bindEvents();
    updateThemeButtonLabel();
    await bootLoadData();
  }

  boot();
})();

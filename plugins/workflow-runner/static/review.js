/* Collie Workflow Runner v0.4.0 — 30s Review & Lightweight Tuning Workbench (CSP-clean, pure-DOM). */
"use strict";

(() => {
  const IS_BROWSER = typeof window !== "undefined" && typeof document !== "undefined";

  const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
  const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
  const VALID_SAFETY_LEVELS = ["read_only", "local_write", "prod_write", "external_send"];
  const VALID_EFFORTS = ["low", "medium", "high"];
  const VALID_HTTP_METHODS = ["GET", "POST", "PUT"];
  const MAX_REOPEN_LOOPS = 5;

  const SAFETY_LABELS = {
    read_only: "只读 (read_only)",
    local_write: "本地写入 (local_write)",
    prod_write: "线上写入 (prod_write)",
    external_send: "外发消息 (external_send)",
    allow_auto_write: "绕过前置门禁 (allow_auto_write)",
  };

  const SAFETY_SHORT = {
    read_only: "只读",
    local_write: "本地写入",
    prod_write: "线上写入",
    external_send: "外发消息",
    allow_auto_write: "绕过门禁",
  };

  const DIFF_FIELD_LABELS = {
    title: "步骤标题",
    type: "步骤类型",
    safety: "安全级别",
    allow_auto_write: "绕过前置门禁",
    worker_kind: "执行引擎",
    model: "模型",
    effort: "思考强度",
    cwd: "工作目录",
    machine: "执行机器",
    skills: "技能列表",
    timeout_sec: "超时秒数",
    max_retries: "最大重试",
    when: "执行条件",
    prompt: "提示词",
    command: "Shell 命令",
    argv: "Shell 参数数组",
    parse_json: "解析 JSON",
    allow_exit_codes: "允许退出码",
    method: "HTTP 方法",
    url: "请求 URL",
    headers: "请求头",
    body: "请求体",
    expect_status: "期望状态码",
    options: "卡点选项",
    output_schema: "输出 Schema",
    reopen_on: "自动返工循环",
  };

  // ---- Pure Helpers (exported for Node unit tests & browser) ----

  function parseDeepLinkParams(searchString) {
    const raw = String(searchString || "");
    const params = new URLSearchParams(raw.startsWith("?") ? raw.slice(1) : raw);
    const rawRun = (params.get("run") || "").trim();
    const rawWf = (params.get("wf") || "").trim();
    const rawMode = (params.get("mode") || "").trim().toLowerCase();

    const run =
      rawRun && RUN_ID_RE.test(rawRun) && !rawRun.includes("..") && !rawRun.includes("/") && !rawRun.includes("\\")
        ? rawRun
        : null;
    const wf = rawWf && ID_RE.test(rawWf) ? rawWf : null;
    const mode = rawMode === "review" || rawMode === "edit" ? rawMode : null;
    return { wf, mode, run };
  }

  function buildDiffStepMap(semanticDiff) {
    const map = new Map();
    const steps = (semanticDiff && semanticDiff.steps) || {};
    for (const item of Array.isArray(steps.added) ? steps.added : []) {
      if (item && item.id) {
        map.set(item.id, { status: "added", item, changes: [] });
      }
    }
    for (const item of Array.isArray(steps.modified) ? steps.modified : []) {
      if (item && item.id) {
        map.set(item.id, {
          status: "modified",
          item,
          changes: Array.isArray(item.changes) ? item.changes : [],
        });
      }
    }
    for (const item of Array.isArray(steps.removed) ? steps.removed : []) {
      if (item && item.id) {
        map.set(item.id, { status: "removed", item, changes: [] });
      }
    }
    return map;
  }

  function classifySafetySeverity(level) {
    const norm = String(level || "").trim().toLowerCase();
    if (norm === "prod_write" || norm === "external_send" || norm === "allow_auto_write") {
      return "high";
    }
    if (norm === "local_write") {
      return "medium";
    }
    return "low";
  }

  function summarizeSafetyEscalations(semanticDiff, draftSpec = null) {
    const rawEscalations = Array.isArray(semanticDiff && semanticDiff.safety_escalations)
      ? semanticDiff.safety_escalations
      : [];
    const items = rawEscalations.map((esc) => {
      const severity = classifySafetySeverity(esc.to);
      return {
        step_id: esc.step_id || "",
        from: esc.from || null,
        to: esc.to || "",
        reason: esc.reason || `${esc.from ? `${esc.from} → ` : ""}${esc.to || ""}`,
        severity,
        isEscalation: true,
      };
    });
    // Sort high severity first (prod_write / external_send / allow_auto_write before local_write)
    const sevOrder = { high: 0, medium: 1, low: 2 };
    items.sort((a, b) => (sevOrder[a.severity] ?? 2) - (sevOrder[b.severity] ?? 2));

    const escalatedHighSteps = new Set(
      items.filter((it) => it.severity === "high").map((it) => it.step_id)
    );
    const existingHighRiskSteps = [];
    if (draftSpec && Array.isArray(draftSpec.steps)) {
      for (const st of draftSpec.steps) {
        if (!st || !st.id) continue;
        if (
          (st.safety === "prod_write" || st.safety === "external_send" || st.allow_auto_write) &&
          !escalatedHighSteps.has(st.id)
        ) {
          existingHighRiskSteps.push({
            step_id: st.id,
            title: st.title || st.id,
            safety: st.safety || "read_only",
            allow_auto_write: Boolean(st.allow_auto_write),
            severity: "high",
          });
        }
      }
    }

    const highCount = items.filter((it) => it.severity === "high").length;
    const mediumCount = items.filter((it) => it.severity === "medium").length;
    return {
      total: items.length,
      highCount,
      mediumCount,
      items,
      existingHighRiskSteps,
      hasHighRisk: highCount > 0 || existingHighRiskSteps.length > 0,
    };
  }

  function computeUpstreamAncestors(steps, stepId) {
    const list = Array.isArray(steps) ? steps : [];
    const byId = new Map(list.filter((s) => s && s.id).map((s) => [s.id, s]));
    const target = byId.get(stepId);
    if (!target) return [];
    const ancIds = new Set();
    const queue = Array.isArray(target.needs) ? target.needs.slice() : [];
    while (queue.length > 0) {
      const cur = queue.shift();
      if (!cur || cur === stepId || ancIds.has(cur) || !byId.has(cur)) continue;
      ancIds.add(cur);
      const st = byId.get(cur);
      for (const dep of Array.isArray(st.needs) ? st.needs : []) {
        if (!ancIds.has(dep)) queue.push(dep);
      }
    }
    return list.filter((s) => s && ancIds.has(s.id));
  }

  function formatValueBrief(val) {
    if (val === null || val === undefined || val === "") return "（空）";
    if (typeof val === "boolean") return val ? "是" : "否";
    if (typeof val === "number" || typeof val === "string") {
      const s = String(val);
      return s.length > 48 ? `${s.slice(0, 47)}…` : s;
    }
    if (Array.isArray(val)) {
      if (val.length === 0) return "[]";
      const preview = val
        .slice(0, 3)
        .map((x) => (x && typeof x === "object" && x.label ? x.label : String(x)))
        .join(", ");
      return `[${preview}${val.length > 3 ? ` 等 ${val.length} 项` : ""}]`;
    }
    if (typeof val === "object") {
      if ("target" in val && "max_loops" in val) {
        return `返工→${val.target} (最多 ${val.max_loops} 轮)`;
      }
      try {
        const s = JSON.stringify(val);
        return s.length > 52 ? `${s.slice(0, 51)}…` : s;
      } catch (_) {
        return "{…}";
      }
    }
    return String(val);
  }

  function formatDiffFieldChange(change) {
    if (!change || typeof change !== "object") {
      return { field: "", label: "字段变更", summary: "" };
    }
    const field = String(change.field || "");
    const label = DIFF_FIELD_LABELS[field] || field;
    if (change.diff_lines) {
      return {
        field,
        label,
        summary: `内容改动 (${change.diff_lines})`,
      };
    }
    if (field === "safety") {
      const fromLbl = SAFETY_SHORT[change.from] || formatValueBrief(change.from);
      const toLbl = SAFETY_SHORT[change.to] || formatValueBrief(change.to);
      return { field, label, summary: `${fromLbl} → ${toLbl}` };
    }
    if (field === "reopen_on") {
      const fromTxt = change.from ? formatValueBrief(change.from) : "未启用";
      const toTxt = change.to ? formatValueBrief(change.to) : "已关闭";
      return { field, label, summary: `${fromTxt} → ${toTxt}` };
    }
    return {
      field,
      label,
      summary: `${formatValueBrief(change.from)} → ${formatValueBrief(change.to)}`,
    };
  }

  function resolveRawDraftStep(draftData, stepId) {
    if (!draftData || !draftData.draft) return null;
    const rawDoc = draftData.draft.doc;
    if (rawDoc && Array.isArray(rawDoc.steps)) {
      const hit = rawDoc.steps.find((s) => s && s.id === stepId);
      if (hit) return hit;
    }
    return null;
  }

  function describeReviewTimeoutInput(step, workflowModel, meta) {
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

  function getReviewTimeoutInputValue(step, rawStep) {
    const stype = String(((rawStep && rawStep.type) || (step && step.type) || "auto")).trim().toLowerCase();
    const isShellOrHttp = stype === "shell" || stype === "http";
    if (rawStep && typeof rawStep === "object") {
      if (Object.prototype.hasOwnProperty.call(rawStep, "timeout_sec")) {
        const rv = rawStep.timeout_sec;
        if (rv === 0) return "0";
        if (typeof rv === "number" && rv > 0) return String(rv);
        if (rv === null) return isShellOrHttp ? "" : "0";
        return "";
      }
      // Step omitted `timeout_sec` in raw draft doc -> inherited from defaults
      return "";
    }
    if (step && typeof step.timeout_sec === "number" && step.timeout_sec > 0) {
      return String(step.timeout_sec);
    }
    return "";
  }

  function buildReviewBudgetChanges({
    initialTimeoutValue = "",
    currentTimeoutValue = "",
    currentRetriesValue = "0",
  } = {}) {
    const initStr = String(initialTimeoutValue === null || initialTimeoutValue === undefined ? "" : initialTimeoutValue).trim();
    const curStr = String(currentTimeoutValue === null || currentTimeoutValue === undefined ? "" : currentTimeoutValue).trim();
    const changes = {
      max_retries: currentRetriesValue,
    };
    if (curStr !== initStr) {
      changes.timeout_sec = curStr === "" ? null : curStr;
    }
    return changes;
  }

  function cloneGateOptionsForEditor(rawOptions) {
    return (Array.isArray(rawOptions) ? rawOptions : []).map((o) => {
      if (typeof o === "string") {
        return { label: o, description: "", value: "" };
      }
      return {
        label: String((o && o.label) || ""),
        description: String((o && o.description) || ""),
        value: o && o.value !== undefined && o.value !== null ? String(o.value) : "",
      };
    });
  }

  function serializeGateOptionsForPatch(localOpts) {
    return (Array.isArray(localOpts) ? localOpts : []).map((o) => {
      const entry = {
        label: String((o && o.label) || ""),
        description: String((o && o.description) || ""),
      };
      const cleanVal = o && o.value !== undefined && o.value !== null ? String(o.value).trim() : "";
      if (cleanVal) {
        entry.value = cleanVal;
      }
      return entry;
    });
  }

  function buildTuningPatchOp(stepId, originalStep, changes) {
    const orig = originalStep && typeof originalStep === "object" ? originalStep : {};
    const raw = changes && typeof changes === "object" ? changes : {};
    const fields = {};

    for (const [k, v] of Object.entries(raw)) {
      if (k === "id") continue;
      if (k === "timeout_sec") {
        if (v === null || v === undefined || String(v).trim() === "") {
          fields.timeout_sec = null;
        } else {
          const n = parseInt(String(v), 10);
          if (!Number.isNaN(n) && n >= 0) {
            fields.timeout_sec = n;
          }
        }
      } else if (k === "max_retries") {
        const n = parseInt(String(v), 10);
        fields.max_retries = Number.isNaN(n) || n < 0 ? 0 : n;
      } else if (k === "worker_kind" || k === "effort" || k === "safety" || k === "type") {
        const s = String(v || "").trim();
        if (s) fields[k] = s;
      } else if (k === "model" || k === "cwd" || k === "machine" || k === "when") {
        const s = v === null || v === undefined ? "" : String(v).trim();
        fields[k] = s ? s : null;
      } else if (k === "prompt") {
        const s = String(v || "");
        fields.prompt = s;
        if ("gate_prompt" in orig) {
          fields.gate_prompt = null;
        }
      } else if (k === "command") {
        const s = String(v || "").trim();
        fields.command = s || null;
        if (s && orig.argv !== undefined && orig.argv !== null) {
          fields.argv = null;
        }
      } else if (k === "argv") {
        if (Array.isArray(v) && v.length > 0) {
          fields.argv = v.map((x) => String(x));
          if (orig.command !== undefined && orig.command !== null) {
            fields.command = null;
          }
        } else {
          fields.argv = null;
        }
      } else if (k === "method") {
        const m = String(v || "").trim().toUpperCase();
        if (VALID_HTTP_METHODS.includes(m)) fields.method = m;
      } else if (k === "url") {
        const s = String(v || "").trim();
        if (s) fields.url = s;
      } else if (k === "parse_json" || k === "allow_auto_write") {
        fields[k] = Boolean(v);
      } else if (k === "allow_exit_codes" || k === "expect_status") {
        if (Array.isArray(v)) {
          const nums = v
            .map((x) => parseInt(String(x), 10))
            .filter((n) => !Number.isNaN(n));
          if (nums.length > 0) fields[k] = Array.from(new Set(nums));
        }
      } else if (k === "options") {
        if (Array.isArray(v)) {
          fields.options = v
            .map((opt) => {
              const label = String((opt && opt.label) || "").trim();
              const description = String((opt && opt.description) || "").trim();
              const out = { label };
              if (description) out.description = description;
              if (opt && opt.value) out.value = String(opt.value).trim();
              return out;
            })
            .filter((opt) => opt.label);
        }
      } else if (k === "reopen_on") {
        if (v === null || v === undefined) {
          fields.reopen_on = null;
        } else if (typeof v === "object") {
          const whenStr = String(v.when || "").trim();
          const targetStr = String(v.target || "").trim();
          const parsedLoops = parseInt(String(v.max_loops ?? 1), 10);
          const maxLoops = Math.max(1, Math.min(MAX_REOPEN_LOOPS, Number.isNaN(parsedLoops) ? 1 : parsedLoops));
          fields.reopen_on = {
            when: whenStr,
            target: targetStr,
            max_loops: maxLoops,
          };
        }
      } else {
        fields[k] = v;
      }
    }

    return {
      op: "update_step",
      step_id: String(stepId || "").trim(),
      fields,
    };
  }

  function buildRouterPromptTemplate(idea = "") {
    const clean = String(idea || "").trim();
    if (clean) {
      return `请使用 collie-wf draft 为我起草一个工作流草案：${clean}。生成后返回审阅链接，我到 Web 审阅台确认并微调。`;
    }
    return "请帮我把当前这类常见流程通过 collie-wf draft 沉淀成一个工作流草案，并返回审阅台链接让我 30 秒审阅微调后启用。";
  }

  function formatExecutionModeBadge(mode) {
    const norm = String(mode || "autonomous").trim().toLowerCase();
    if (norm === "router_managed") {
      return {
        mode: "router_managed",
        label: "Router 托管",
        cls: "badge-router-exec",
        desc: "由 Collie Router 逐步调度",
      };
    }
    return {
      mode: "autonomous",
      label: "自治执行",
      cls: "badge-auto-exec",
      desc: "Daemon 自治执行，常规流转 0 唤醒 Router",
    };
  }

  function formatStepTypeMeta(type) {
    const norm = String(type || "auto").trim().toLowerCase();
    if (norm === "shell") {
      return { code: "SHELL", label: "Shell 脚本 · 0 Token", short: "SHELL", cls: "type-shell" };
    }
    if (norm === "http") {
      return { code: "HTTP", label: "HTTP 请求 · 0 Token", short: "HTTP", cls: "type-http" };
    }
    if (norm === "gate") {
      return { code: "GATE", label: "人工卡点", short: "GATE", cls: "type-gate" };
    }
    return { code: "AGENT", label: "Agent 智能体", short: "AGENT", cls: "type-agent" };
  }

  function parseUnifiedDiffLines(unifiedDiff) {
    const text = String(unifiedDiff || "");
    if (!text.trim()) return [];
    return text.split(/\r?\n/).map((line) => {
      let kind = "ctx";
      if (line.startsWith("+++") || line.startsWith("---")) kind = "meta";
      else if (line.startsWith("@@")) kind = "hunk";
      else if (line.startsWith("+")) kind = "add";
      else if (line.startsWith("-")) kind = "del";
      return { kind, text: line };
    });
  }

  // ---- Pure-DOM Helper ----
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

  function el(tag, attrs, ...children) {
    return makeNode(document, tag, attrs, ...children);
  }

  // ---- Browser UI Renderers (Pure DOM, CSP-clean) ----

  function renderDraftList(
    container,
    {
      sectionEl,
      titleEl,
      countBadgeEl,
      drafts = [],
      invalidDrafts = [],
      activeDraftId = null,
      mode = "edit",
      authBlocked = false,
      onSelectDraft,
    }
  ) {
    if (!container) return;
    if (authBlocked) {
      if (sectionEl) sectionEl.classList.add("hidden");
      container.replaceChildren();
      return;
    }
    const total = drafts.length + invalidDrafts.length;
    if (titleEl) titleEl.textContent = `待审草案 (${total})`;
    if (countBadgeEl) {
      countBadgeEl.textContent = String(total);
      countBadgeEl.classList.toggle("hidden", total === 0);
    }
    if (sectionEl) {
      sectionEl.classList.toggle("hidden", total === 0);
    }
    if (total === 0) {
      container.replaceChildren();
      return;
    }

    const prevScroll = container.scrollTop;
    const items = [];
    for (const d of drafts) {
      const selected = mode === "review" && activeDraftId === d.id;
      const counts = d.diff_counts || {};
      const chips = [];
      chips.push(
        el("span", {
          className: `meta-chip ${d.kind === "create" ? "diff-chip-add" : "diff-chip-mod"}`,
          text: d.kind === "create" ? "新建" : "修订",
        })
      );
      if (d.origin_topic) {
        chips.push(el("span", { className: "meta-chip mono", text: `#${d.origin_topic}` }));
      }
      if ((counts.safety_escalations || 0) > 0) {
        chips.push(
          el("span", {
            className: "meta-chip safety-warn-chip",
            text: `⚠ ${counts.safety_escalations} 安全变更`,
          })
        );
      }
      if (d.base_drift) {
        chips.push(el("span", { className: "meta-chip safety-danger-chip", text: "基线漂移" }));
      }

      items.push(
        el(
          "button",
          {
            type: "button",
            className: `list-card draft-card${selected ? " selected" : ""}`,
            role: "option",
            "aria-selected": String(selected),
            onClick: () => onSelectDraft && onSelectDraft(d.id),
          },
          el(
            "div",
            { className: "card-row" },
            el("span", { className: "card-title", text: d.name || d.id }),
            el("span", { className: "badge badge-draft", text: "待审" })
          ),
          d.change_note
            ? el("div", { className: "draft-card-note", text: d.change_note, title: d.change_note })
            : el("div", { className: "card-id", text: d.id }),
          el("div", { className: "card-meta" }, ...chips),
          d.diff_summary
            ? el("div", { className: "draft-card-diff", text: d.diff_summary })
            : null
        )
      );
    }

    for (const bad of invalidDrafts) {
      items.push(
        el(
          "div",
          { className: "list-card invalid" },
          el(
            "div",
            { className: "card-row" },
            el("span", { className: "card-title", text: bad.id }),
            el("span", { className: "badge badge-danger", text: "草案异常" })
          ),
          el("div", { className: "card-meta", text: bad.error || "YAML 无效" })
        )
      );
    }

    container.replaceChildren(...items);
    container.scrollTop = prevScroll;
  }

  function renderReviewBanner(
    bannerEl,
    {
      draftData,
      busy = false,
      onApprove,
      onApproveAndRun,
      onReject,
      onDiscard,
    }
  ) {
    if (!bannerEl) return;
    if (!draftData) {
      bannerEl.classList.add("hidden");
      bannerEl.replaceChildren();
      return;
    }

    const meta = draftData.draft_meta || {};
    const sem = draftData.semantic_diff || {};
    const spec = draftData.draft && draftData.draft.spec;
    const safetySum = summarizeSafetyEscalations(sem, spec);

    const leftTop = el(
      "div",
      { className: "review-banner-row" },
      el("span", { className: "badge badge-draft", text: "待审草案" }),
      meta.origin_topic
        ? el("span", { className: "badge", text: `来源 Topic：${meta.origin_topic}` })
        : null,
      draftData.base_drift
        ? el("span", {
            className: "badge badge-danger",
            text: "⚠ 基线已变更",
            title: "线上工作流在草案创建后已被其他变更修改，请核对 Diff 后决定",
          })
        : null,
      sem.summary
        ? el("span", { className: "review-diff-summary", text: sem.summary })
        : null,
      safetySum.hasHighRisk
        ? el("span", {
            className: "badge badge-danger",
            text: `⚠ 含高危写/外发 (${safetySum.highCount + safetySum.existingHighRiskSteps.length})`,
          })
        : safetySum.mediumCount > 0
          ? el("span", {
              className: "badge badge-warn",
              text: `⚠ ${safetySum.mediumCount} 项本地写入变更`,
            })
          : null
    );

    const noteLine = meta.change_note
      ? el("div", {
          className: "review-banner-note",
          text: `Router 说明：${meta.change_note}`,
          title: meta.change_note,
        })
      : null;

    const actions = el(
      "div",
      { className: "review-banner-actions" },
      el("button", {
        id: "btn-draft-approve",
        type: "button",
        className: "btn btn-xs btn-primary",
        disabled: busy,
        text: "✓ 批准启用",
        title: "原子校验并晋升为线上 active 工作流（自动备份上一版本）",
        onClick: () => onApprove && onApprove(),
      }),
      el("button", {
        id: "btn-draft-approve-run",
        type: "button",
        className: "btn btn-xs btn-secondary",
        disabled: busy,
        text: "▶ 批准并试跑",
        title: "填写入参后一次完成批准晋升并立即启动试跑",
        onClick: () => onApproveAndRun && onApproveAndRun(),
      }),
      el("button", {
        id: "btn-draft-reject",
        type: "button",
        className: "btn btn-xs btn-warn-ghost",
        disabled: busy,
        text: "↩ 退回 Router 修改",
        title: "填写批注并唤醒 Collie Router 定向修正草案",
        onClick: () => onReject && onReject(),
      }),
      el("button", {
        id: "btn-draft-discard",
        type: "button",
        className: "btn btn-xs btn-danger-ghost",
        disabled: busy,
        text: "丢弃草案",
        title: "删除旁路草案（不影响已上线的 active 工作流）",
        onClick: () => onDiscard && onDiscard(),
      })
    );

    bannerEl.replaceChildren(
      el("div", { className: "review-banner-left" }, leftTop, noteLine),
      actions
    );
    bannerEl.classList.remove("hidden");
  }

  function renderReviewOverview(
    container,
    {
      draftData,
      saving = false,
      onFocusStep,
      onPatchInputDefault,
      onReloadDraft,
    }
  ) {
    if (!container) return;
    if (!draftData || !draftData.draft || !draftData.draft.spec) {
      container.replaceChildren(el("div", { className: "list-empty", text: "请选择一条待审草案进行审阅" }));
      return;
    }

    const prevScroll = container.scrollTop;
    const spec = draftData.draft.spec;
    const meta = draftData.draft_meta || {};
    const sem = draftData.semantic_diff || {};
    const stepsDiff = sem.steps || {};
    const added = Array.isArray(stepsDiff.added) ? stepsDiff.added : [];
    const modified = Array.isArray(stepsDiff.modified) ? stepsDiff.modified : [];
    const removed = Array.isArray(stepsDiff.removed) ? stepsDiff.removed : [];
    const edgeChanges = Array.isArray(sem.edge_changes) ? sem.edge_changes : [];
    const inputsChanged = Array.isArray(sem.inputs_changed) ? sem.inputs_changed : [];
    const metaChanges = Array.isArray(sem.meta_changes) ? sem.meta_changes : [];
    const safetySum = summarizeSafetyEscalations(sem, spec);
    const execMeta = formatExecutionModeBadge(spec.execution_mode);

    const nodes = [];

    // 1. Base drift alert (if active changed underneath)
    if (draftData.base_drift) {
      nodes.push(
        el(
          "div",
          { className: "panel-card safety-card-high" },
          el(
            "div",
            { className: "panel-card-title" },
            el("span", { text: "⚠ 基线工作流已变更 (base_drift)" }),
            onReloadDraft
              ? el("button", {
                  type: "button",
                  className: "btn btn-xs btn-ghost",
                  text: "刷新",
                  onClick: onReloadDraft,
                })
              : null
          ),
          el("div", {
            className: "muted",
            text: "自此草案创建以来，线上 active 版本已被其他会话修改。请仔细核对下方语义 Diff，批准时需二次确认覆盖。",
          })
        )
      );
    }

    // 2. Safety Escalation Warning Card (High visibility!)
    if (safetySum.total > 0 || safetySum.existingHighRiskSteps.length > 0) {
      const cardCls = safetySum.hasHighRisk ? "panel-card safety-card-high" : "panel-card safety-card-medium";
      const safetyRows = [];

      for (const esc of safetySum.items) {
        const badgeCls = esc.severity === "high" ? "badge-danger" : "badge-warn";
        const fromText = esc.from ? SAFETY_SHORT[esc.from] || esc.from : "新增";
        const toText = SAFETY_SHORT[esc.to] || esc.to;
        safetyRows.push(
          el(
            "button",
            {
              type: "button",
              className: `diff-item-btn safety-row-${esc.severity}`,
              onClick: () => onFocusStep && onFocusStep(esc.step_id, { openTune: true }),
            },
            el(
              "div",
              { className: "card-row" },
              el("span", { className: "mono param-name", text: esc.step_id }),
              el("span", { className: `badge ${badgeCls}`, text: `${fromText} → ${toText}` })
            ),
            el("div", { className: "diff-item-desc", text: esc.reason })
          )
        );
      }

      for (const hr of safetySum.existingHighRiskSteps) {
        safetyRows.push(
          el(
            "button",
            {
              type: "button",
              className: "diff-item-btn safety-row-high",
              onClick: () => onFocusStep && onFocusStep(hr.step_id, { openTune: true }),
            },
            el(
              "div",
              { className: "card-row" },
              el("span", { className: "mono param-name", text: `${hr.title} (${hr.step_id})` }),
              el("span", {
                className: "badge badge-danger",
                text: SAFETY_SHORT[hr.safety] || hr.safety,
              })
            ),
            el("div", {
              className: "diff-item-desc",
              text: hr.allow_auto_write
                ? "高危写入步骤且已开启 allow_auto_write，请重点核查安全性"
                : "包含高危线上写入/外发能力，请确认前置人工门禁有效",
            })
          )
        );
      }

      nodes.push(
        el(
          "div",
          { className: cardCls },
          el(
            "div",
            { className: "panel-card-title" },
            el("span", {
              text: safetySum.hasHighRisk ? "⚠ 安全升权 / 高危预警" : "⚠ 安全级别提示",
            }),
            el("span", {
              className: `badge ${safetySum.hasHighRisk ? "badge-danger" : "badge-warn"}`,
              text: `${safetyRows.length} 项`,
            })
          ),
          ...safetyRows
        )
      );
    }

    // 3. Draft Meta Summary Card
    const metaKv = el(
      "div",
      { className: "kv-grid" },
      el("span", { className: "kv-key", text: "草案类型" }),
      el("span", {
        className: "kv-val",
        text: sem.kind === "create" ? "新建工作流" : `修订已有版本 (v${sem.base_version || "?"} → v${spec.version})`,
      }),
      el("span", { className: "kv-key", text: "执行模式" }),
      el("span", { className: "kv-val" }, el("span", { className: `badge ${execMeta.cls}`, text: execMeta.label })),
      meta.origin_topic ? el("span", { className: "kv-key", text: "来源 Topic" }) : null,
      meta.origin_topic ? el("span", { className: "kv-val mono", text: meta.origin_topic }) : null,
      el("span", { className: "kv-key", text: "最后更新" }),
      el("span", {
        className: "kv-val mono",
        text: `${meta.updated_by || "router"}${meta.updated_at ? ` · ${meta.updated_at.replace("T", " ").replace("Z", "")}` : ""}`,
      })
    );

    nodes.push(
      el(
        "div",
        { className: "panel-card" },
        el(
          "div",
          { className: "panel-card-title" },
          el("span", { text: "草案摘要" }),
          el("span", { className: "field-hint mono", text: `v${spec.version}` })
        ),
        meta.change_note ? el("div", { className: "muted", text: `变更说明：${meta.change_note}` }) : null,
        meta.review_comment
          ? el("div", {
              className: "review-comment-box",
              text: `上次审阅批注${meta.review_step_id ? ` (${meta.review_step_id})` : ""}：${meta.review_comment}`,
            })
          : null,
        metaKv
      )
    );

    // 4. Structured Semantic Diff Card (Clickable to focus nodes!)
    const diffRows = [];
    for (const st of added) {
      const tMeta = formatStepTypeMeta(st.type);
      diffRows.push(
        el(
          "button",
          {
            type: "button",
            className: "diff-item-btn diff-row-added",
            onClick: () => onFocusStep && onFocusStep(st.id, { openTune: false }),
          },
          el(
            "div",
            { className: "card-row" },
            el("span", { className: "param-name", text: `+ ${st.title || st.id}` }),
            el("span", { className: `node-tag kind-${tMeta.code.toLowerCase()}`, text: tMeta.short })
          ),
          el(
            "div",
            { className: "card-row" },
            el("span", { className: "field-hint mono", text: st.id }),
            el("span", {
              className: `node-tag safety-${st.safety || "read_only"}`,
              text: SAFETY_SHORT[st.safety || "read_only"] || st.safety,
            })
          )
        )
      );
    }

    for (const st of modified) {
      const formattedChanges = (st.changes || []).map(formatDiffFieldChange);
      diffRows.push(
        el(
          "button",
          {
            type: "button",
            className: "diff-item-btn diff-row-modified",
            onClick: () => onFocusStep && onFocusStep(st.id, { openTune: false }),
          },
          el(
            "div",
            { className: "card-row" },
            el("span", { className: "param-name", text: `~ ${st.title || st.id}` }),
            el("span", { className: "field-hint mono", text: `${formattedChanges.length} 项改动` })
          ),
          el("div", { className: "field-hint mono", text: st.id }),
          el(
            "div",
            { className: "diff-change-list" },
            ...formattedChanges.map((fc) =>
              el(
                "div",
                { className: "diff-change-line" },
                el("span", { className: "diff-change-field", text: fc.label }),
                el("span", { className: "diff-change-val mono", text: fc.summary })
              )
            )
          )
        )
      );
    }

    for (const st of removed) {
      diffRows.push(
        el(
          "button",
          {
            type: "button",
            className: "diff-item-btn diff-row-removed",
            onClick: () => onFocusStep && onFocusStep(st.id, { openTune: false }),
          },
          el(
            "div",
            { className: "card-row" },
            el("span", { className: "param-name", text: `- ${st.title || st.id}` }),
            el("span", { className: "badge badge-danger", text: "待删除" })
          ),
          el("div", { className: "field-hint mono", text: st.id })
        )
      );
    }

    for (const ec of edgeChanges) {
      const isAdd = ec.op === "added";
      diffRows.push(
        el(
          "div",
          { className: `diff-edge-row ${isAdd ? "diff-row-added" : "diff-row-removed"}` },
          el("span", { className: "mono", text: `${isAdd ? "+" : "-"} 边：${ec.from} → ${ec.to}` })
        )
      );
    }

    for (const ic of inputsChanged) {
      const opSymbol = ic.op === "added" ? "+" : ic.op === "removed" ? "-" : "~";
      const desc =
        ic.op === "modified" && Array.isArray(ic.changes)
          ? ic.changes.map((c) => `${c.field}: ${formatValueBrief(c.from)} → ${formatValueBrief(c.to)}`).join("；")
          : ic.default !== undefined
            ? `默认=${formatValueBrief(ic.default)}`
            : ic.type || "";
      diffRows.push(
        el(
          "div",
          { className: `diff-edge-row diff-row-${ic.op || "modified"}` },
          el("span", { className: "mono", text: `${opSymbol} 入参 ${ic.name}` }),
          desc ? el("span", { className: "field-hint", text: desc }) : null
        )
      );
    }

    for (const mc of metaChanges) {
      diffRows.push(
        el(
          "div",
          { className: "diff-edge-row diff-row-modified" },
          el("span", {
            className: "mono",
            text: `~ 元数据 ${mc.field}: ${formatValueBrief(mc.from)} → ${formatValueBrief(mc.to)}`,
          })
        )
      );
    }

    const diffSummaryPills = el(
      "div",
      { className: "chip-list" },
      el("span", { className: "meta-chip diff-chip-add", text: `+${added.length} 新增` }),
      el("span", { className: "meta-chip diff-chip-mod", text: `~${modified.length} 修改` }),
      el("span", { className: "meta-chip diff-chip-del", text: `-${removed.length} 删除` })
    );

    const unifiedLines = parseUnifiedDiffLines(draftData.unified_diff);
    const unifiedDetails =
      unifiedLines.length > 0
        ? el(
            "details",
            { className: "panel-details" },
            el(
              "summary",
              {},
              el("span", { className: "panel-details-summary-main", text: "展开 Unified YAML Diff（二级视图）" }),
              el("span", { className: "field-hint mono", text: `${unifiedLines.length} 行` })
            ),
            el(
              "div",
              { className: "unified-diff-box mono" },
              ...unifiedLines.map((ln) =>
                el("div", { className: `udiff-line udiff-${ln.kind}`, text: ln.text || " " })
              )
            )
          )
        : null;

    nodes.push(
      el(
        "div",
        { className: "panel-card" },
        el(
          "div",
          { className: "panel-card-title" },
          el("span", { text: "语义 Diff（点击定位节点）" })
        ),
        diffSummaryPills,
        ...(diffRows.length > 0
          ? diffRows
          : [el("div", { className: "field-hint", text: "与当前线上版本无语义差异" })]),
        unifiedDetails
      )
    );

    // 5. Workflow Inputs Quick Default Tuning
    const inputsObj = spec.inputs || {};
    const inputEntries = Object.entries(inputsObj);
    if (inputEntries.length > 0) {
      const inputRows = inputEntries.map(([name, ispec]) => {
        const curDefault =
          ispec.default !== undefined && ispec.default !== null ? String(ispec.default) : "";
        const defInput = el("input", {
          className: "input mono",
          value: curDefault,
          disabled: saving,
          placeholder: "默认值（留空清除）",
        });
        const applyBtn = el("button", {
          type: "button",
          className: "btn btn-xs btn-secondary",
          text: "更新",
          disabled: saving,
          onClick: () => {
            if (!onPatchInputDefault) return;
            const rawVal = defInput.value.trim();
            onPatchInputDefault(name, ispec, rawVal === "" ? null : rawVal);
          },
        });
        defInput.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter") {
            ev.preventDefault();
            applyBtn.click();
          }
        });
        return el(
          "div",
          { className: "param-card" },
          el(
            "div",
            { className: "card-row" },
            el("span", { className: "mono param-name", text: `${name}${ispec.required ? " *" : ""}` }),
            el("span", { className: "field-hint mono", text: ispec.type || "string" })
          ),
          ispec.description ? el("div", { className: "field-hint", text: ispec.description }) : null,
          el("div", { className: "inline-add" }, defInput, applyBtn)
        );
      });

      nodes.push(
        el(
          "div",
          { className: "panel-card" },
          el("div", { className: "panel-card-title", text: `工作流入参默认值 (${inputEntries.length})` }),
          ...inputRows
        )
      );
    }

    container.replaceChildren(...nodes);
    container.scrollTop = prevScroll;
  }

  function renderReviewTuningPanel(
    container,
    {
      draftData,
      stepId,
      engines = [],
      defaultWorkerKind = "claude",
      meta = null,
      describeStepTimeoutInput = null,
      buildWorkerKindOptions,
      formatConditionPill,
      saving = false,
      onPatchStep,
      onOpenTextModal,
      onRejectForStep,
    }
  ) {
    if (!container) return;
    if (!draftData || !draftData.draft || !draftData.draft.spec) {
      container.replaceChildren(el("div", { className: "list-empty", text: "未加载待审草案" }));
      return;
    }

    const spec = draftData.draft.spec;
    const steps = Array.isArray(spec.steps) ? spec.steps : [];
    const activeSteps =
      draftData.active && draftData.active.spec && Array.isArray(draftData.active.spec.steps)
        ? draftData.active.spec.steps
        : [];
    const step = steps.find((s) => s.id === stepId);

    if (!step) {
      const removedStep = activeSteps.find((s) => s.id === stepId);
      if (removedStep) {
        container.replaceChildren(
          el(
            "div",
            { className: "panel-card safety-card-high" },
            el(
              "div",
              { className: "panel-card-title" },
              el("span", { text: `待删除步骤：${removedStep.title || removedStep.id}` }),
              el("span", { className: "badge badge-danger", text: "已移除" })
            ),
            el("div", {
              className: "muted",
              text: "该步骤存在于线上 active 版本中，但将在批准此草案后被移除。如需保留，请点击顶部「退回 Router 修改」。",
            }),
            onRejectForStep
              ? el("button", {
                  type: "button",
                  className: "btn btn-xs btn-warn-ghost",
                  text: "↩ 要求 Router 保留此步骤",
                  onClick: () => onRejectForStep(null, `请保留被删除的步骤 ${removedStep.id}`),
                })
              : null
          )
        );
        return;
      }
      container.replaceChildren(
        el("div", {
          className: "list-empty",
          text: "点击画布中的任意步骤节点，即可原地轻调模型、超时、门禁或返工轮次",
        })
      );
      return;
    }

    const prevScroll = container.scrollTop;
    const diffMap = buildDiffStepMap(draftData.semantic_diff);
    const diffEntry = diffMap.get(step.id);
    const stType = String(step.type || "auto").toLowerCase();
    const isGate = stType === "gate";
    const isShell = stType === "shell";
    const isHttp = stType === "http";
    const isAgent = !isGate && !isShell && !isHttp;
    const tMeta = formatStepTypeMeta(stType);

    const submitPatch = (changes, descLabel) => {
      if (!onPatchStep || saving) return;
      const op = buildTuningPatchOp(step.id, step, changes);
      onPatchStep([op], descLabel || `微调步骤 ${step.id}`);
    };

    const nodes = [];

    // Header Card
    const headerBadges = [
      el("span", { className: `node-tag kind-${tMeta.code.toLowerCase()}`, text: tMeta.short }),
    ];
    if (diffEntry) {
      headerBadges.push(
        el("span", {
          className: `meta-chip ${diffEntry.status === "added" ? "diff-chip-add" : "diff-chip-mod"}`,
          text: diffEntry.status === "added" ? "+ 新增" : "~ 已改",
        })
      );
    }

    nodes.push(
      el(
        "div",
        { className: "panel-card tune-header-card" },
        el(
          "div",
          { className: "card-row" },
          el("strong", { className: "tune-step-title", text: step.title || step.id }),
          el("div", { className: "param-actions" }, ...headerBadges)
        ),
        el(
          "div",
          { className: "card-row" },
          el("span", { className: "field-hint mono", text: step.id }),
          onRejectForStep
            ? el("button", {
                type: "button",
                className: "btn-link",
                text: "针对此步退回 Router",
                onClick: () => onRejectForStep(step.id),
              })
            : null
        )
      )
    );

    // Group 1: Agent Engine & Model (agent / auto)
    if (isAgent) {
      const currentWk =
        step.worker_kind ||
        (spec.defaults && spec.defaults.worker_kind) ||
        defaultWorkerKind ||
        "claude";
      const wkOpts = buildWorkerKindOptions
        ? buildWorkerKindOptions(engines, currentWk)
        : [{ value: currentWk, label: currentWk }];

      const wkSel = el(
        "select",
        {
          className: "select",
          disabled: saving,
          onChange: (ev) => submitPatch({ worker_kind: ev.target.value }, `切换 ${step.id} 执行引擎`),
        },
        ...wkOpts.map((opt) => el("option", { value: opt.value, text: opt.label }))
      );
      wkSel.value = currentWk;

      const efSel = el(
        "select",
        {
          className: "select",
          disabled: saving,
          onChange: (ev) => submitPatch({ effort: ev.target.value }, `修改 ${step.id} 思考强度`),
        },
        ...VALID_EFFORTS.map((ef) => el("option", { value: ef, text: ef }))
      );
      efSel.value = step.effort || "high";

      const modelIn = el("input", {
        className: "input mono",
        value: step.model || "",
        disabled: saving,
        placeholder: "留空继承默认，如 claude-sonnet-4-5 / o3",
      });
      const cwdIn = el("input", {
        className: "input mono",
        value: step.cwd || "",
        disabled: saving,
        placeholder: "可选工作目录，如 {{ inputs.repo_path }}",
      });
      const saveAgentMetaBtn = el("button", {
        type: "button",
        className: "btn btn-xs btn-secondary",
        text: "应用模型/目录",
        disabled: saving,
        onClick: () =>
          submitPatch(
            { model: modelIn.value, cwd: cwdIn.value },
            `更新 ${step.id} 模型与工作目录`
          ),
      });
      [modelIn, cwdIn].forEach((inp) =>
        inp.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter") {
            ev.preventDefault();
            saveAgentMetaBtn.click();
          }
        })
      );

      nodes.push(
        el(
          "div",
          { className: "panel-card" },
          el(
            "div",
            { className: "panel-card-title" },
            el("span", { text: "1. 执行引擎与模型" }),
            saveAgentMetaBtn
          ),
          el(
            "div",
            { className: "field-row" },
            el("div", { className: "field" }, el("label", { className: "field-label", text: "执行器 (worker_kind)" }), wkSel),
            el("div", { className: "field" }, el("label", { className: "field-label", text: "思考强度 (effort)" }), efSel)
          ),
          el("div", { className: "field" }, el("label", { className: "field-label", text: "模型 (model)" }), modelIn),
          el("div", { className: "field" }, el("label", { className: "field-label", text: "工作目录 (cwd)" }), cwdIn)
        )
      );
    }

    // Group 2A: Shell command / argv
    if (isShell) {
      const hasArgv = Array.isArray(step.argv) && step.argv.length > 0;
      const cmdPreview = hasArgv ? JSON.stringify(step.argv) : step.command || "";
      const cmdInput = el("textarea", {
        className: "textarea textarea-sm mono",
        value: hasArgv ? step.argv.join(" ") : step.command || "",
        disabled: saving,
        placeholder: "输入 Shell 命令（保存时写入 command）",
      });
      const cwdIn = el("input", {
        className: "input mono",
        value: step.cwd || "",
        disabled: saving,
        placeholder: "可选 cwd，如 {{ inputs.repo_path }}",
      });
      const parseJsonChk = el("input", {
        type: "checkbox",
        checked: Boolean(step.parse_json),
        disabled: saving,
        onChange: (ev) => submitPatch({ parse_json: ev.target.checked }, `切换 ${step.id} parse_json`),
      });
      const applyShellBtn = el("button", {
        type: "button",
        className: "btn btn-xs btn-secondary",
        text: "应用命令",
        disabled: saving,
        onClick: () =>
          submitPatch(
            { command: cmdInput.value, cwd: cwdIn.value },
            `更新 ${step.id} Shell 命令`
          ),
      });

      nodes.push(
        el(
          "div",
          { className: "panel-card" },
          el(
            "div",
            { className: "panel-card-title" },
            el("span", { text: "1. Shell 命令 (0 Token)" }),
            el(
              "div",
              { className: "param-actions" },
              onOpenTextModal
                ? el("button", {
                    type: "button",
                    className: "btn btn-xs btn-ghost",
                    text: "⤢ 大框编辑",
                    disabled: saving,
                    onClick: () =>
                      onOpenTextModal({
                        title: `编辑 Shell 命令 · ${step.id}`,
                        value: hasArgv ? step.argv.join(" ") : step.command || "",
                        placeholder: "输入 Shell 命令",
                        onSave: (val) => submitPatch({ command: val }, `更新 ${step.id} Shell 命令`),
                      }),
                  })
                : null,
              applyShellBtn
            )
          ),
          hasArgv
            ? el("div", { className: "field-hint mono", text: `当前使用 argv 数组：${cmdPreview}` })
            : null,
          cmdInput,
          el("div", { className: "field" }, el("label", { className: "field-label", text: "工作目录 (cwd)" }), cwdIn),
          el("label", { className: "checkbox-label" }, parseJsonChk, "解析 stdout JSON 写入 output.json (parse_json)")
        )
      );
    }

    // Group 2B: HTTP method / url
    if (isHttp) {
      const methodSel = el(
        "select",
        {
          className: "select",
          disabled: saving,
          onChange: (ev) => submitPatch({ method: ev.target.value }, `修改 ${step.id} HTTP 方法`),
        },
        ...VALID_HTTP_METHODS.map((m) => el("option", { value: m, text: m }))
      );
      methodSel.value = String(step.method || "GET").toUpperCase();

      const urlIn = el("input", {
        className: "input mono",
        value: step.url || "",
        disabled: saving,
        placeholder: "https://example.com/api",
      });
      const expectIn = el("input", {
        className: "input mono",
        value: Array.isArray(step.expect_status) ? step.expect_status.join(", ") : "200",
        disabled: saving,
        placeholder: "200, 201",
      });
      const parseJsonChk = el("input", {
        type: "checkbox",
        checked: step.parse_json !== false,
        disabled: saving,
        onChange: (ev) => submitPatch({ parse_json: ev.target.checked }, `切换 ${step.id} parse_json`),
      });
      const applyHttpBtn = el("button", {
        type: "button",
        className: "btn btn-xs btn-secondary",
        text: "应用请求",
        disabled: saving,
        onClick: () => {
          const codes = expectIn.value
            .split(",")
            .map((s) => parseInt(s.trim(), 10))
            .filter((n) => !Number.isNaN(n) && n >= 100 && n <= 599);
          submitPatch(
            {
              method: methodSel.value,
              url: urlIn.value,
              expect_status: codes.length > 0 ? codes : [200],
            },
            `更新 ${step.id} HTTP 请求`
          );
        },
      });
      [urlIn, expectIn].forEach((inp) =>
        inp.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter") {
            ev.preventDefault();
            applyHttpBtn.click();
          }
        })
      );

      nodes.push(
        el(
          "div",
          { className: "panel-card" },
          el(
            "div",
            { className: "panel-card-title" },
            el("span", { text: "1. HTTP 探针请求 (0 Token)" }),
            applyHttpBtn
          ),
          el(
            "div",
            { className: "field-row" },
            el("div", { className: "field" }, el("label", { className: "field-label", text: "方法 (method)" }), methodSel),
            el("div", { className: "field" }, el("label", { className: "field-label", text: "期望状态码" }), expectIn)
          ),
          el("div", { className: "field" }, el("label", { className: "field-label", text: "URL" }), urlIn),
          el("label", { className: "checkbox-label" }, parseJsonChk, "解析响应 JSON (parse_json)")
        )
      );
    }

    // Group 3: Gate Options & Prompt (gate)
    if (isGate) {
      const localOpts = cloneGateOptionsForEditor(step.options);
      const optListHost = el("div", { className: "field" });

      const renderLocalOpts = () => {
        const rows = localOpts.map((opt, idx) => {
          const lblIn = el("input", {
            className: "input",
            value: opt.label,
            disabled: saving,
            placeholder: "选项标签（必填）",
            onInput: (ev) => {
              opt.label = ev.target.value;
            },
          });
          const valIn = el("input", {
            className: "input mono",
            value: opt.value,
            disabled: saving,
            placeholder: "稳定值 value（可选，供 CLI/API 与 when 条件引用）",
            onInput: (ev) => {
              opt.value = ev.target.value;
            },
          });
          const descIn = el("input", {
            className: "input",
            value: opt.description,
            disabled: saving,
            placeholder: "说明（可选）",
            onInput: (ev) => {
              opt.description = ev.target.value;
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
                disabled: saving || localOpts.length <= 2,
                onClick: () => {
                  localOpts.splice(idx, 1);
                  renderLocalOpts();
                },
              })
            ),
            lblIn,
            valIn,
            descIn
          );
        });
        optListHost.replaceChildren(...rows);
      };
      renderLocalOpts();

      nodes.push(
        el(
          "div",
          { className: "panel-card gate-card" },
          el(
            "div",
            { className: "panel-card-title" },
            el("span", { text: "1. 人工门禁选项 (options ≥ 2)" }),
            el(
              "div",
              { className: "param-actions" },
              el("button", {
                type: "button",
                className: "btn btn-xs btn-ghost",
                text: "+ 选项",
                disabled: saving,
                onClick: () => {
                  localOpts.push({ label: `选项 ${localOpts.length + 1}`, value: "", description: "" });
                  renderLocalOpts();
                },
              }),
              el("button", {
                type: "button",
                className: "btn btn-xs btn-primary",
                text: "应用选项",
                disabled: saving,
                onClick: () =>
                  submitPatch({ options: serializeGateOptionsForPatch(localOpts) }, `更新门禁选项 ${step.id}`),
              })
            )
          ),
          optListHost
        )
      );
    }

    // Group 4: Prompt Modal Editor (agent / gate)
    if (isAgent || isGate) {
      const promptText = String(step.prompt || "");
      const excerpt =
        promptText.length > 160 ? `${promptText.slice(0, 159)}…` : promptText || "（未填写提示词）";
      nodes.push(
        el(
          "div",
          { className: "panel-card" },
          el(
            "div",
            { className: "panel-card-title" },
            el("span", { text: isGate ? "2. 门禁拍板提示词" : "2. 提示词微调 (prompt)" }),
            el("button", {
              type: "button",
              className: "btn btn-xs btn-secondary",
              text: "⤢ 弹窗大框编辑",
              disabled: saving,
              onClick: () => {
                if (!onOpenTextModal) return;
                onOpenTextModal({
                  title: `微调提示词 · ${step.title || step.id}`,
                  value: promptText,
                  placeholder: "支持 {{ inputs.xxx }} 与 {{ steps.prev.summary }} 模板变量",
                  onSave: (val) => submitPatch({ prompt: val }, `微调 ${step.id} 提示词`),
                });
              },
            })
          ),
          el("pre", { className: "code-block prompt-excerpt", text: excerpt })
        )
      );
    }

    // Group 5: Risk Control, Budget & Bounded `reopen_on`
    const safetySel = el(
      "select",
      {
        className: "select",
        disabled: saving,
        onChange: (ev) => submitPatch({ safety: ev.target.value }, `调整 ${step.id} 安全级别`),
      },
      ...VALID_SAFETY_LEVELS.map((lv) => el("option", { value: lv, text: SAFETY_LABELS[lv] || lv }))
    );
    safetySel.value = step.safety || "read_only";

    const riskChildren = [
      el(
        "div",
        { className: "panel-card-title" },
        el("span", { text: "风控与执行预算" }),
        !isGate
          ? el("span", { className: "field-hint", text: "实时写回草案" })
          : null
      ),
      el("div", { className: "field" }, el("label", { className: "field-label", text: "安全级别 (safety)" }), safetySel),
    ];

    if (step.safety === "prod_write" || step.safety === "external_send") {
      riskChildren.push(
        el("div", {
          className: "field-error",
          text: "高危写/外发步骤需存在前置人工 gate（除非显式声明 allow_auto_write）",
        })
      );
    }

    if (!isGate) {
      const rawDoc = (draftData.draft && draftData.draft.doc) || spec;
      const rawStep = resolveRawDraftStep(draftData, step.id);
      const timeoutUi = (
        typeof describeStepTimeoutInput === "function"
          ? describeStepTimeoutInput
          : describeReviewTimeoutInput
      )(step, rawDoc, meta);
      const initialTimeoutVal = getReviewTimeoutInputValue(step, rawStep);

      const timeoutIn = el("input", {
        className: "input mono",
        type: "number",
        min: timeoutUi.min,
        max: "86400",
        value: initialTimeoutVal,
        disabled: saving,
        placeholder: timeoutUi.placeholder,
      });
      const retriesIn = el("input", {
        className: "input mono",
        type: "number",
        min: "0",
        max: "20",
        value: String(step.max_retries ?? 0),
        disabled: saving,
      });
      const applyBudgetBtn = el("button", {
        type: "button",
        className: "btn btn-xs btn-secondary",
        text: "应用预算",
        disabled: saving,
        onClick: () =>
          submitPatch(
            buildReviewBudgetChanges({
              initialTimeoutValue: initialTimeoutVal,
              currentTimeoutValue: timeoutIn.value,
              currentRetriesValue: retriesIn.value,
            }),
            `调整 ${step.id} 超时/重试`
          ),
      });
      [timeoutIn, retriesIn].forEach((inp) =>
        inp.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter") {
            ev.preventDefault();
            applyBudgetBtn.click();
          }
        })
      );

      riskChildren.push(
        el(
          "div",
          { className: "field-row" },
          el("div", { className: "field" }, el("label", { className: "field-label", text: "超时秒数 (timeout_sec)" }), timeoutIn),
          el("div", { className: "field" }, el("label", { className: "field-label", text: "重试次数 (max_retries)" }), retriesIn)
        ),
        el("div", { className: "card-row" }, el("span", { className: "field-hint", text: "修改后点右侧应用" }), applyBudgetBtn)
      );

      // Bounded self-healing loop: reopen_on (max_loops 1..5)
      const ancestors = computeUpstreamAncestors(steps, step.id);
      const curReopen = step.reopen_on && typeof step.reopen_on === "object" ? step.reopen_on : null;
      let reopenEnabled = Boolean(curReopen);

      const reopenBody = el("div", { className: `field${reopenEnabled ? "" : " hidden"}` });
      const targetSel = el(
        "select",
        { className: "select", disabled: saving || ancestors.length === 0 },
        ...ancestors.map((a) =>
          el("option", { value: a.id, text: `${a.title || a.id} (${a.id})` })
        )
      );
      if (curReopen && curReopen.target) {
        targetSel.value = curReopen.target;
      } else if (ancestors.length > 0) {
        targetSel.value = ancestors[ancestors.length - 1].id;
      }

      const loopsSel = el(
        "select",
        { className: "select", disabled: saving },
        ...[1, 2, 3, 4, 5].map((n) => el("option", { value: String(n), text: `最多 ${n} 轮` }))
      );
      loopsSel.value = String((curReopen && curReopen.max_loops) || 2);

      const roWhenIn = el("input", {
        className: "input mono",
        value: (curReopen && curReopen.when) || "{{ output.p0_count > 0 }}",
        disabled: saving,
        placeholder: "{{ output.p0_count > 0 }}",
      });

      const applyReopenBtn = el("button", {
        type: "button",
        className: "btn btn-xs btn-secondary",
        text: "应用返工配置",
        disabled: saving || ancestors.length === 0,
        onClick: () => {
          submitPatch(
            {
              reopen_on: {
                when: roWhenIn.value,
                target: targetSel.value,
                max_loops: parseInt(loopsSel.value, 10) || 1,
              },
            },
            `更新 ${step.id} 自动返工循环 (max_loops=${loopsSel.value})`
          );
        },
      });
      roWhenIn.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          applyReopenBtn.click();
        }
      });

      reopenBody.replaceChildren(
        el(
          "div",
          { className: "field-row" },
          el("div", { className: "field" }, el("label", { className: "field-label", text: "返工目标 (target)" }), targetSel),
          el("div", { className: "field" }, el("label", { className: "field-label", text: "轮次上限 (max_loops)" }), loopsSel)
        ),
        el("div", { className: "field" }, el("label", { className: "field-label", text: "触发条件 (reopen_on.when)" }), roWhenIn),
        el("div", { className: "card-row" }, el("span", { className: "field-hint", text: "硬上限 1–5 轮，防无限死循环" }), applyReopenBtn)
      );

      const roChk = el("input", {
        type: "checkbox",
        checked: reopenEnabled,
        disabled: saving || ancestors.length === 0,
        onChange: (ev) => {
          reopenEnabled = ev.target.checked;
          reopenBody.classList.toggle("hidden", !reopenEnabled);
          if (!reopenEnabled && curReopen) {
            submitPatch({ reopen_on: null }, `关闭 ${step.id} 自动返工循环`);
          }
        },
      });

      riskChildren.push(
        el(
          "div",
          { className: "divider-top field" },
          el(
            "label",
            { className: "checkbox-label" },
            roChk,
            "启用自动返工循环 (reopen_on)"
          ),
          ancestors.length === 0
            ? el("div", { className: "field-hint", text: "入口步骤无上游祖先，无法设置返工目标" })
            : reopenBody
        )
      );
    }

    nodes.push(el("div", { className: "panel-card" }, ...riskChildren));

    // Group 6: Conditional Branching (`when`)
    const whenIn = el("input", {
      className: "input mono",
      value: step.when || "",
      disabled: saving,
      placeholder: "留空表示无条件执行，如 {{ steps.gate.choice == '批准' }}",
    });
    const whenPreview = el("div", {
      className: "field-hint",
      text: step.when
        ? `可读解释：${formatConditionPill ? formatConditionPill(step.when) : step.when}`
        : "当前无条件约束（上游完成后即执行）",
    });
    whenIn.addEventListener("input", () => {
      const v = whenIn.value.trim();
      whenPreview.textContent = v
        ? `可读解释：${formatConditionPill ? formatConditionPill(v) : v}`
        : "当前无条件约束（上游完成后即执行）";
    });
    const applyWhenBtn = el("button", {
      type: "button",
      className: "btn btn-xs btn-secondary",
      text: "应用条件",
      disabled: saving,
      onClick: () => submitPatch({ when: whenIn.value }, `修改 ${step.id} 执行条件`),
    });
    whenIn.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        applyWhenBtn.click();
      }
    });

    nodes.push(
      el(
        "div",
        { className: "panel-card" },
        el(
          "div",
          { className: "panel-card-title" },
          el("span", { text: "条件分支 (when)" }),
          applyWhenBtn
        ),
        whenIn,
        whenPreview
      )
    );

    // Secondary Gate toggle / conversion (allows turning an agent step into a gate or vice versa)
    if (isGate || isAgent) {
      nodes.push(
        el(
          "div",
          { className: "panel-card" },
          el(
            "div",
            { className: "card-row" },
            el("span", { className: "field-hint", text: isGate ? "当前为人工门禁步骤" : "需要在此步加入人工卡点？" }),
            el("button", {
              type: "button",
              className: "btn btn-xs btn-ghost",
              disabled: saving,
              text: isGate ? "转为 Agent 步骤" : "转为人工门禁 (Gate)",
              onClick: () => {
                if (isGate) {
                  submitPatch(
                    {
                      type: "agent",
                      worker_kind: defaultWorkerKind || "claude",
                      timeout_sec: 480,
                      options: null,
                      prompt:
                        step.prompt ||
                        `请执行步骤 ${step.id}，并将结果写入 \`{{ steps.${step.id}.artifact_path }}/output.json\`。`,
                    },
                    `将 ${step.id} 转为 Agent 步骤`
                  );
                } else {
                  submitPatch(
                    {
                      type: "gate",
                      timeout_sec: null,
                      reopen_on: null,
                      prompt: step.prompt || "请审阅上游产物并拍板后续动作：",
                      options: [
                        { label: "批准继续", description: "进入下游执行" },
                        { label: "暂缓中止", description: "跳过后续动作" },
                      ],
                    },
                    `将 ${step.id} 转为人工门禁`
                  );
                }
              },
            })
          )
        )
      );
    }

    container.replaceChildren(...nodes);
    container.scrollTop = prevScroll;
  }

  const exported = Object.freeze({
    parseDeepLinkParams,
    buildDiffStepMap,
    classifySafetySeverity,
    summarizeSafetyEscalations,
    computeUpstreamAncestors,
    resolveRawDraftStep,
    describeReviewTimeoutInput,
    getReviewTimeoutInputValue,
    buildReviewBudgetChanges,
    cloneGateOptionsForEditor,
    serializeGateOptionsForPatch,
    buildTuningPatchOp,
    formatDiffFieldChange,
    buildRouterPromptTemplate,
    formatExecutionModeBadge,
    formatStepTypeMeta,
    parseUnifiedDiffLines,
    renderDraftList,
    renderReviewBanner,
    renderReviewOverview,
    renderReviewTuningPanel,
    SAFETY_LABELS,
    SAFETY_SHORT,
    DIFF_FIELD_LABELS,
    MAX_REOPEN_LOOPS,
  });

  if (typeof module !== "undefined" && module.exports) {
    module.exports = exported;
  }
  if (IS_BROWSER) {
    window.WorkflowReview = exported;
  }
})();

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const dag = require(path.resolve(__dirname, "../static/dag.js"));
const app = require(path.resolve(__dirname, "../static/app.js"));

// Minimal zero-dependency mock DOM for verifying pure-DOM zero-innerHTML Markdown rendering
function createMockDocument() {
  class MockText {
    constructor(data) {
      this.nodeType = 3;
      this.textContent = String(data);
    }
  }
  class MockElement {
    constructor(tagName) {
      this.nodeType = 1;
      this.tagName = tagName.toLowerCase();
      this.className = "";
      this.attrs = {};
      this.children = [];
      this._text = null;
    }
    set textContent(v) {
      this._text = String(v);
      this.children = [new MockText(v)];
    }
    get textContent() {
      return this.children.map((c) => c.textContent).join("");
    }
    setAttribute(k, v) {
      this.attrs[k] = String(v);
    }
    getAttribute(k) {
      return this.attrs[k];
    }
    appendChild(child) {
      this.children.push(child);
      return child;
    }
    findAll(tag) {
      const out = [];
      const walk = (n) => {
        if (n.nodeType === 1) {
          if (n.tagName === tag) out.push(n);
          for (const ch of n.children) walk(ch);
        }
      };
      walk(this);
      return out;
    }
  }
  return {
    createElement: (tag) => new MockElement(tag),
    createTextNode: (text) => new MockText(text),
  };
}

test("H1: shouldIgnoreWorkflowSelect prevents silent reload of active edit workflow", () => {
  assert.equal(
    app.shouldIgnoreWorkflowSelect({
      mode: "edit",
      activeWorkflowId: "pr-code-review",
      targetWorkflowId: "pr-code-review",
      force: false,
    }),
    true
  );
  assert.equal(
    app.shouldIgnoreWorkflowSelect({
      mode: "edit",
      activeWorkflowId: "pr-code-review",
      targetWorkflowId: "pr-code-review",
      force: true,
    }),
    false
  );
  assert.equal(
    app.shouldIgnoreWorkflowSelect({
      mode: "edit",
      activeWorkflowId: "pr-code-review",
      targetWorkflowId: "incident-rca",
      force: false,
    }),
    false
  );
  assert.equal(
    app.shouldIgnoreWorkflowSelect({
      mode: "run",
      activeWorkflowId: "pr-code-review",
      targetWorkflowId: "pr-code-review",
      force: false,
    }),
    false
  );
});

test("H3: predictDownstreamForChoice evaluates gate choice impact accurately", () => {
  const steps = [
    { id: "review_gate", type: "gate", needs: ["synth"], safety: "read_only" },
    {
      id: "generate_fix_plan",
      type: "auto",
      needs: ["review_gate"],
      when: "{{ steps.review_gate.choice == '生成修复计划与测试清单' }}",
      safety: "local_write",
    },
  ];
  const runCase = app.predictDownstreamForChoice(steps, "review_gate", "生成修复计划与测试清单");
  assert.equal(runCase.willRun.length, 1);
  assert.equal(runCase.willRun[0].id, "generate_fix_plan");
  assert.equal(runCase.willSkip.length, 0);

  const skipCase = app.predictDownstreamForChoice(steps, "review_gate", "仅保留评审报告结案");
  assert.equal(skipCase.willRun.length, 0);
  assert.equal(skipCase.willSkip.length, 1);
  assert.equal(skipCase.willSkip[0].id, "generate_fix_plan");
});

test("H4: formatConditionPill renders readable Chinese pills for all 5 built-in templates", () => {
  const samples = [
    ["{{ steps.review_gate.choice == '生成修复计划与测试清单' }}", "条件：=「生成修复计划与测试清单」"],
    ["{{ steps.mitigation_gate.choice != '暂不归档（待补充排查）' }}", "条件：≠「暂不归档（待补充排查）」"],
    ["{{ steps.rfc_decision_gate.choice == '批准方案并拆解实施任务' }}", "条件：=「批准方案并拆解实施任务」"],
    ["{{ steps.release_approval_gate.choice != '阻断发布' }}", "条件：≠「阻断发布」"],
    ["{{ steps.delivery_gate.choice != '中止不归档' }}", "条件：≠「中止不归档」"],
  ];
  for (const [expr, expected] of samples) {
    const out = dag.formatConditionPill(expr);
    assert.equal(out, expected);
    assert.ok(!out.includes("steps."), `should not leak raw steps.* prefix: ${out}`);
  }
  assert.equal(
    dag.formatConditionPill("{{ steps.g.choice in ['A', 'B'] }}"),
    "条件：∈ [A, B]"
  );
  assert.equal(
    dag.formatConditionPill("{{ steps.a.status == 'completed' }}"),
    "状态：= 已完成"
  );
  assert.equal(
    dag.formatConditionPill("{{ inputs.env == 'prod' }}"),
    "入参：env = prod"
  );
});

test("H5: renderSafeMarkdown handles bold+code, multiline blockquote, nested lists, h4-h6, safe links & scrollable tables", () => {
  const doc = createMockDocument();
  const sampleMd = [
    "# 一级标题",
    "#### 四级小节",
    "",
    "> **目标服务**：`payments-api`",
    "> **巡检窗口**：近 7 天",
    "",
    "存在 **`P0`（高危）** 与 **`--dry-run` 整改建议**，以及 *斜体* 和 ~~废弃项~~。",
    "安全链接：[Collie Docs](https://example.com/docs) 和 恶意链接：[点我](javascript:alert(1))。",
    "",
    "- 一级清单 A",
    "  - 二级缩进子项 A1",
    "  - 二级缩进子项 A2",
    "- 一级清单 B",
    "",
    "| 指标 | 现状 | 建议 |",
    "| --- | --- | --- |",
    "| **`P99`** | 120ms | 扩容 |",
  ].join("\n");

  const root = app.renderSafeMarkdown(sampleMd, { doc });

  // Headings h1 & h4
  assert.equal(root.findAll("h1").length, 1);
  assert.equal(root.findAll("h4").length, 1);
  assert.equal(root.findAll("h4")[0].textContent, "四级小节");

  // Bold wrapping inline code (no leaked raw backticks)
  const strongs = root.findAll("strong");
  const p0Strong = strongs.find((s) => s.textContent.includes("P0"));
  assert.ok(p0Strong, "expected <strong> for P0");
  assert.equal(p0Strong.findAll("code").length, 1);
  assert.equal(p0Strong.findAll("code")[0].textContent, "P0");
  assert.ok(!p0Strong.textContent.includes("`"), "must not leak raw backticks inside bold");

  // Italic & strikethrough
  assert.equal(root.findAll("em").length, 1);
  assert.equal(root.findAll("em")[0].textContent, "斜体");
  assert.equal(root.findAll("del").length, 1);
  assert.equal(root.findAll("del")[0].textContent, "废弃项");

  // Links: https allowed with noopener noreferrer; javascript: blocked
  const links = root.findAll("a");
  assert.equal(links.length, 1);
  assert.equal(links[0].getAttribute("href"), "https://example.com/docs");
  assert.equal(links[0].getAttribute("rel"), "noopener noreferrer");
  assert.equal(links[0].getAttribute("target"), "_blank");

  // Multiline blockquote preserves line break <br>
  const bqs = root.findAll("blockquote");
  assert.equal(bqs.length, 1);
  assert.equal(bqs[0].findAll("br").length, 1);

  // Nested list builds real sub-<ul> inside parent <li>
  const topUls = root.children.filter((c) => c.tagName === "ul");
  assert.equal(topUls.length, 1);
  assert.equal(topUls[0].children.length, 2, "top-level ul should have 2 li items");
  const firstLi = topUls[0].children[0];
  const nestedUls = firstLi.children.filter((c) => c.tagName === "ul");
  assert.equal(nestedUls.length, 1, "first li should contain nested ul");
  assert.equal(nestedUls[0].children.length, 2, "nested ul should contain 2 sub-items");

  // Table wrapped inside .md-table-wrap
  const wraps = root.findAll("div").filter((d) => d.className === "md-table-wrap");
  assert.equal(wraps.length, 1);
  assert.equal(wraps[0].findAll("table").length, 1);
});

test("M3: sanitizeEventPayload strips internal lock tokens & formatEventSummary produces Chinese", () => {
  const cleaned = app.sanitizeEventPayload({
    worker: "wf-fba1d7-topo",
    attempt: 1,
    claim_id: "deadbeef1234567890abcdef",
    provided_claim_id: "deadbeef1234567890abcdef",
    request_id: "req-uuid-123",
  });
  assert.deepEqual(cleaned, { worker: "wf-fba1d7-topo", attempt: 1 });

  const summary = app.formatEventSummary({
    event_type: "step_started",
    payload: {
      worker: "wf-fba1d7-topo",
      attempt: 1,
      claim_id: "deadbeef1234567890abcdef",
    },
  });
  assert.ok(summary.includes("wf-fba1d7-topo"));
  assert.ok(summary.includes("第 1 次尝试"));
  assert.ok(!summary.includes("deadbeef"));
});

test("M6: parseErrorLocation extracts line numbers/step IDs & applyBlockIndent handles multi-line Tab/Shift+Tab", () => {
  assert.deepEqual(
    app.parseErrorLocation("YAML 解析错误: line 42, column 5", []),
    { line: 42, stepId: null }
  );
  assert.deepEqual(
    app.parseErrorLocation("步骤 'risk_synthesis' 的 prompt 引用了不存在的步骤", ["topo_audit", "risk_synthesis"]),
    { line: null, stepId: "risk_synthesis" }
  );

  const yamlSrc = "steps:\n  - id: a\n    prompt: hi\n";
  const indented = app.applyBlockIndent(yamlSrc, 7, 25, false);
  assert.equal(indented.value, "steps:\n    - id: a\n      prompt: hi\n");

  const unindented = app.applyBlockIndent(indented.value, indented.selectionStart, indented.selectionEnd, true);
  assert.equal(unindented.value, yamlSrc);
});

test("P0-1: parseErrorLocation picks LAST offending line & formatValidationError strips PyYAML unicode-string noise", () => {
  const pyYamlErr = [
    "YAML 解析失败: while parsing a block mapping",
    '  in "<unicode string>", line 149, column 5:',
    "    id: archive_deliver",
    "    ^",
    "expected <block end>, but found '<block mapping start>'",
    '  in "<unicode string>", line 172, column 3:',
    "      bad_indent: true",
    "      ^",
  ].join("\n");

  const loc = app.parseErrorLocation(pyYamlErr, ["archive_deliver"]);
  assert.equal(loc.line, 172, "should extract LAST line number (172), not block start (149)");

  const cleaned = app.formatValidationError(pyYamlErr);
  assert.ok(!cleaned.includes("<unicode string>"), `should strip <unicode string>: ${cleaned}`);
  assert.ok(!cleaned.includes("^"), `should strip caret line: ${cleaned}`);
  assert.ok(cleaned.includes("第 172 行"), `should include offending line 172: ${cleaned}`);
  assert.ok(cleaned.includes("expected <block end>"), `should preserve root cause: ${cleaned}`);
  assert.equal(app.parseErrorLocation(cleaned, []).line, 172, "formatted error remains jump-parseable");

  // Single-line Chinese error passes through cleanly
  assert.equal(
    app.formatValidationError("步骤 'foo' 缺少 prompt"),
    "步骤 'foo' 缺少 prompt"
  );
});

test("P0-2: toast cap limits simultaneous visible toasts to 2 (FIFO eviction)", () => {
  assert.equal(app.MAX_VISIBLE_TOASTS, 2);
  let queue = [];
  queue = app.capVisibleToastQueue(queue, "t1");
  assert.deepEqual(queue, ["t1"]);
  queue = app.capVisibleToastQueue(queue, "t2");
  assert.deepEqual(queue, ["t1", "t2"]);
  queue = app.capVisibleToastQueue(queue, "t3");
  assert.deepEqual(queue, ["t2", "t3"]);
  queue = app.capVisibleToastQueue(queue, "t4");
  assert.deepEqual(queue, ["t3", "t4"]);
});

test("P1-5: buildWorkerKindOptions populates installed engines, falls back gracefully & preserves custom YAML worker_kind", () => {
  const engines = [
    { kind: "claude", label: "Claude Code", installed: true },
    { kind: "antigravity", label: "Antigravity", installed: true },
    { kind: "uninstalled-cli", label: "Uninstalled", installed: false },
  ];

  const opts = app.buildWorkerKindOptions(engines, "claude");
  assert.deepEqual(
    opts.map((o) => o.value),
    ["claude", "antigravity"]
  );
  assert.equal(opts[0].label, "Claude Code (claude)");

  // Preserves custom/unknown worker_kind already in loaded YAML
  const withCustom = app.buildWorkerKindOptions(engines, "custom-codex-bridge");
  assert.deepEqual(
    withCustom.map((o) => o.value),
    ["claude", "antigravity", "custom-codex-bridge"]
  );
  assert.equal(withCustom[2].custom, true);

  // Supports workflow defaults inherit option
  const defaultOpts = app.buildWorkerKindOptions(engines, "", { includeInherit: true });
  assert.equal(defaultOpts[0].value, "");

  // Fallback when /api/engines fails or returns empty
  const fallback = app.buildWorkerKindOptions([], "codex");
  assert.deepEqual(
    fallback.map((o) => o.value),
    ["claude", "codex", "antigravity"]
  );
});

test("P1-5: applyOptionalStringField serializes trimmed model and omits empty values", () => {
  const step = { id: "s1", worker_kind: "antigravity" };
  app.applyOptionalStringField(step, "model", "  claude-sonnet-4-5  ");
  assert.equal(step.model, "claude-sonnet-4-5");

  app.applyOptionalStringField(step, "model", "   ");
  assert.equal("model" in step, false, "empty model should be deleted/omitted from serialized spec");
});

test("P1-6 & P1-7: Gate hides misleading 0/2 attempts & empty artifacts, and long artifact filenames use middle-ellipsis", () => {
  const gateStep = { step_id: "delivery_gate", type: "gate", attempt: 0, max_retries: 1 };
  const autoStep = { step_id: "topo_audit", type: "auto", attempt: 1, max_retries: 1 };

  assert.equal(app.shouldShowStepAttempts(gateStep), false);
  assert.equal(app.shouldShowStepAttempts(autoStep), true);
  assert.equal(app.shouldShowArtifactsCard(gateStep, []), false);
  assert.equal(app.shouldShowArtifactsCard(gateStep, [{ name: "note.md" }]), true);
  assert.equal(app.shouldShowArtifactsCard(autoStep, []), true);

  const f1 = "20261223-212927_payments_checkout_service_v4_summary.md";
  const f2 = "20261223-212927_payments_checkout_service_v4_detail_report.md";
  const m1 = app.formatMiddleEllipsis(f1);
  const m2 = app.formatMiddleEllipsis(f2);
  assert.ok(m1.length <= 22, `expected <= 22 chars, got ${m1.length}`);
  assert.ok(m2.length <= 22, `expected <= 22 chars, got ${m2.length}`);
  assert.ok(m1.includes("…") && m1.endsWith("_summary.md"), `expected preserved suffix in ${m1}`);
  assert.ok(m2.includes("…") && m2.endsWith("report.md"), `expected preserved suffix in ${m2}`);
  assert.notEqual(m1, m2, "distinct long filenames sharing a prefix must stay visually distinct");
  assert.equal(app.formatMiddleEllipsis("short.md"), "short.md");
});

test("P1-9 & static layout invariants: YAML hides right inspector, validation drawer in-flow, runtime.json documented, zero innerHTML", () => {
  assert.equal(app.isYamlInspectorHidden({ mode: "edit", view: "yaml" }), true);
  assert.equal(app.isYamlInspectorHidden({ mode: "edit", view: "dag" }), false);
  assert.equal(app.isYamlInspectorHidden({ mode: "run", view: "yaml" }), false);

  const html = fs.readFileSync(path.resolve(__dirname, "../static/index.html"), "utf8");
  const css = fs.readFileSync(path.resolve(__dirname, "../static/style.css"), "utf8");
  const appSrc = fs.readFileSync(path.resolve(__dirname, "../static/app.js"), "utf8");
  const dagSrc = fs.readFileSync(path.resolve(__dirname, "../static/dag.js"), "utf8");

  // Validation drawer sits after #error-banner in normal flow (not floating inside topbar-right)
  const errBannerIdx = html.indexOf('id="error-banner"');
  const drawerIdx = html.indexOf('id="validation-drawer"');
  const workspaceIdx = html.indexOf('id="workspace"');
  assert.ok(errBannerIdx > 0 && drawerIdx > errBannerIdx && drawerIdx < workspaceIdx);

  // Key CSS protections exist
  assert.match(css, /\.workspace\.yaml-mode\s+\.sidebar-right\s*\{\s*display:\s*none;/);
  assert.match(css, /\.card-version[\s\S]*?flex-shrink:\s*0;/);
  assert.match(css, /\.artifact-meta[\s\S]*?white-space:\s*nowrap;[\s\S]*?flex-shrink:\s*0;/);
  assert.match(css, /\.app-shell\.auth-locked/);

  // Direct 401 guidance mentions ~/.collie/workflow-runner/runtime.json
  assert.ok(appSrc.includes("~/.collie/workflow-runner/runtime.json"));

  // Zero innerHTML regressions across owned JS files
  assert.equal(/innerHTML|outerHTML|insertAdjacentHTML/.test(appSrc), false);
  assert.equal(/innerHTML|outerHTML|insertAdjacentHTML/.test(dagSrc), false);

  // Run workflow_id filter selector exists in index.html & style.css
  assert.ok(html.includes('id="run-workflow-filter"'));
  assert.match(css, /\.run-workflow-select\s*\{/);
});

test("Run list workflow_id filter helpers build valid query and deduplicated options", () => {
  assert.equal(app.buildRunListQuery("all", ""), "api/runs?limit=50");
  assert.equal(app.buildRunListQuery("running", ""), "api/runs?status=running&limit=50");
  assert.equal(
    app.buildRunListQuery("all", "alert-triage-pipeline"),
    "api/runs?workflow_id=alert-triage-pipeline&limit=50"
  );
  assert.equal(
    app.buildRunListQuery("completed", "code-change-review-loop", 20),
    "api/runs?status=completed&workflow_id=code-change-review-loop&limit=20"
  );

  const opts = app.buildWorkflowFilterOptions(
    [
      { id: "code-change-review-loop", name: "代码改动独立 Review" },
      { id: "alert-triage-pipeline", name: "告警自动分诊排查" },
    ],
    [
      { workflow_id: "code-change-review-loop", workflow_name: "代码改动独立 Review" },
      { workflow_id: "archived-wf", workflow_name: "历史流" },
    ],
    "custom-selected"
  );
  assert.deepEqual(
    opts.map((o) => o.value),
    ["", "code-change-review-loop", "alert-triage-pipeline", "archived-wf", "custom-selected"]
  );
  assert.equal(opts[0].label, "全部工作流");
  assert.equal(opts[1].label, "代码改动独立 Review (code-change-review-loop)");
});

test("P1-5: DAG addStepNode inherits backend default timeout policy and never coerces 0 to 600", () => {
  const appSrc = fs.readFileSync(path.resolve(__dirname, "../static/app.js"), "utf8");
  assert.equal(
    /default_timeout_sec\)\s*\|\|\s*600/.test(appSrc),
    false,
    "addStepNode must not coerce default_timeout_sec=0 to 600 via || 600"
  );
  const addFnMatch = appSrc.match(/function addStepNode\([\s\S]*?\n  \}/);
  assert.ok(addFnMatch, "addStepNode should exist in static/app.js");
  // The auto branch in addStepNode should omit timeout_sec so backend resolves default_timeout_sec / execution_mode
  const autoBranch = addFnMatch[0].split("        : {")[1] || "";
  assert.equal(/timeout_sec\s*:/.test(autoBranch), false, "new auto step should omit timeout_sec to inherit backend default");
});

test("P2: describeStepTimeoutInput distinguishes shell, http, autonomous agent, router_managed agent, and defaults", () => {
  const sh = app.describeStepTimeoutInput({ id: "s1", type: "shell" }, { execution_mode: "autonomous" }, { default_timeout_sec: 0 });
  assert.equal(sh.min, "1");
  assert.equal(sh.allowZero, false);
  assert.equal(sh.defaultSec, 120);
  assert.match(sh.placeholder, /120s/);

  const ht = app.describeStepTimeoutInput({ id: "h1", type: "http" }, { execution_mode: "autonomous" }, { default_timeout_sec: 0 });
  assert.equal(ht.min, "1");
  assert.equal(ht.allowZero, false);
  assert.equal(ht.defaultSec, 30);
  assert.match(ht.placeholder, /30s/);

  const autoAgent = app.describeStepTimeoutInput({ id: "a1", type: "agent" }, { execution_mode: "autonomous" }, { default_timeout_sec: 0 });
  assert.equal(autoAgent.min, "0");
  assert.equal(autoAgent.allowZero, true);
  assert.equal(autoAgent.defaultSec, 0);
  assert.match(autoAgent.placeholder, /不限/);

  const rmAgent = app.describeStepTimeoutInput({ id: "a2", type: "auto" }, { execution_mode: "router_managed" }, { default_timeout_sec: 0 });
  assert.equal(rmAgent.min, "0");
  assert.equal(rmAgent.allowZero, true);
  assert.equal(rmAgent.defaultSec, 900);
  assert.match(rmAgent.placeholder, /900s/);
  assert.match(rmAgent.placeholder, /Router/);

  const wfDefAgent = app.describeStepTimeoutInput(
    { id: "a3", type: "agent" },
    { execution_mode: "router_managed", defaults: { timeout_sec: 240 } },
    { default_timeout_sec: 0 }
  );
  assert.equal(wfDefAgent.defaultSec, 240);
  assert.match(wfDefAgent.placeholder, /240s/);
});

test("P0-3 & P1-7: buildGateDecisionPayload pins expected_generation and predictDownstreamForChoice resolves option label/value aliases", () => {
  const payload = app.buildGateDecisionPayload({
    choice: "批准交付",
    note: "  LGTM  ",
    requestId: "req-123",
    expectedGeneration: 2,
  });
  assert.deepEqual(payload, {
    choice: "批准交付",
    note: "LGTM",
    request_id: "req-123",
    expected_generation: 2,
  });

  const steps = [
    {
      id: "g",
      type: "gate",
      needs: [],
      options: [
        { label: "批准交付", value: "approve" },
        { label: "暂缓搁置", value: "defer" },
      ],
    },
    { id: "by_val", type: "agent", needs: ["g"], when: "{{ steps.g.choice == 'approve' }}" },
    { id: "by_lbl", type: "agent", needs: ["g"], when: "{{ steps.g.choice == '批准交付' }}" },
    { id: "not_defer", type: "agent", needs: ["g"], when: "{{ steps.g.choice != 'defer' }}" },
    { id: "on_defer", type: "agent", needs: ["g"], when: "{{ steps.g.choice == 'defer' }}" },
  ];

  // Selecting by UI label ("批准交付") must match value-based conditions ('approve' / != 'defer') identically
  const viaLabel = app.predictDownstreamForChoice(steps, "g", "批准交付");
  const viaValue = app.predictDownstreamForChoice(steps, "g", "approve");
  assert.deepEqual(viaLabel.willRun.map((s) => s.id), ["by_val", "by_lbl", "not_defer"]);
  assert.deepEqual(viaLabel.willSkip.map((s) => s.id), ["on_defer"]);
  assert.deepEqual(viaValue.willRun.map((s) => s.id), viaLabel.willRun.map((s) => s.id));
  assert.deepEqual(viaValue.willSkip.map((s) => s.id), viaLabel.willSkip.map((s) => s.id));

  const rejectViaLabel = app.predictDownstreamForChoice(steps, "g", "暂缓搁置");
  const rejectViaValue = app.predictDownstreamForChoice(steps, "g", "defer");
  assert.deepEqual(rejectViaLabel.willRun.map((s) => s.id), ["on_defer"]);
  assert.deepEqual(rejectViaValue.willRun.map((s) => s.id), ["on_defer"]);
});

test("P1-13: stale run write responses cannot overwrite activeRun after switching runs", () => {
  const stateViewingB = {
    mode: "run",
    activeRunId: "wf-run-B",
    activeRun: { run_id: "wf-run-B", status: "running" },
  };
  assert.equal(
    app.shouldApplyRunMutationResponse(stateViewingB, "wf-run-A", { run_id: "wf-run-A", status: "completed" }),
    false
  );
  assert.equal(
    app.shouldApplyRunMutationResponse(stateViewingB, "wf-run-B", { run_id: "wf-run-B", status: "paused" }),
    true
  );
  assert.equal(app.resolveVisibleRunId(stateViewingB), "wf-run-B");
  assert.equal(
    app.resolveVisibleRunId({
      mode: "run",
      activeRunId: "wf-run-B",
      activeRun: { run_id: "wf-run-A", status: "running" },
    }),
    null
  );
});

test("P1-14 & P1-16: predictDownstreamForChoice decodes DSL escapes, marks uncertain branches, and YAML launch validates first", () => {
  assert.equal(app.unescapeDslStringLiteral("'It\\'s \\\\ ok'"), "It's \\ ok");
  const steps = [
    {
      id: "g",
      type: "gate",
      needs: [],
      options: [
        { label: "It's \\ ok", value: "ok_val" },
        { label: "Stop", value: "stop_val" },
      ],
    },
    { id: "escaped_match", type: "shell", needs: ["g"], safety: "local_write", when: "{{ steps.g.choice == 'It\\'s \\\\ ok' }}" },
    { id: "output_choice_match", type: "shell", needs: ["g"], safety: "local_write", when: "{{ steps.g.output.choice == 'ok_val' }}" },
    { id: "complex_branch", type: "shell", needs: ["g"], safety: "local_write", when: "{{ steps.g.choice == 'ok_val' and inputs.flag }}" },
  ];
  const res = app.predictDownstreamForChoice(steps, "g", "It's \\ ok");
  assert.deepEqual(res.willRun.map((s) => s.id), ["escaped_match", "output_choice_match"]);
  assert.deepEqual(res.uncertain.map((s) => s.id), ["complex_branch"]);
  assert.deepEqual(res.willSkip.map((s) => s.id), []);

  // Verify app.js uses server preview endpoint and validates YAML before launching
  const appSrc = fs.readFileSync(path.resolve(__dirname, "../static/app.js"), "utf8");
  assert.ok(appSrc.includes("/preview"), "gate confirm modal should query server-side DSL preview");
  assert.ok(appSrc.includes("api/workflows/validate"), "YAML Save & Start should validate current YAML first");
  assert.ok(appSrc.includes("explicitYaml"), "YAML Save & Start should bind save to the validated YAML revision");
  assert.ok(appSrc.includes("buildGatePreviewPayload"), "gate confirm modal should forward note via buildGatePreviewPayload");
  assert.ok(appSrc.includes("buildStartRunPayload"), "Save & Start should bind expected_etag via buildStartRunPayload");
});

test("P1-2 & P1-3: buildGatePreviewPayload forwards note and buildStartRunPayload binds expected_etag", () => {
  assert.deepEqual(
    app.buildGatePreviewPayload({ choice: "批准", note: "  urgent-hotfix  ", expectedGeneration: 1 }),
    { choice: "批准", note: "urgent-hotfix", expected_generation: 1 }
  );
  assert.deepEqual(
    app.buildStartRunPayload({ workflowId: "demo-wf", inputs: { env: "prod" }, expectedEtag: "etag-abc" }),
    { workflow_id: "demo-wf", inputs: { env: "prod" }, expected_etag: "etag-abc" }
  );
  assert.deepEqual(
    app.buildStartRunPayload({ workflowId: "demo-wf", inputs: {}, expectedEtag: null }),
    { workflow_id: "demo-wf", inputs: {} }
  );
});

test("PR #19: style.css uses var(--collie-on-accent) instead of hardcoded #fff/#ffffff on status backgrounds", () => {
  const cssSrc = fs.readFileSync(path.resolve(__dirname, "../static/style.css"), "utf8");
  const lines = cssSrc.split("\n");
  const bad = [];
  for (let i = 0; i < lines.length; i += 1) {
    const ln = lines[i];
    // Skip custom property definitions (--collie-bg / --collie-surface / --collie-on-accent)
    if (/^\s*--collie-/.test(ln)) continue;
    if (/(?:color|stroke)\s*:\s*#fff(?:fff)?\b/i.test(ln)) {
      bad.push(`L${i + 1}: ${ln.trim()}`);
    }
  }
  assert.deepEqual(bad, [], `Found hardcoded white foregrounds in style.css: ${bad.join("; ")}`);
});

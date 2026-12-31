"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const dag = require(path.resolve(__dirname, "../static/dag.js"));
const review = require(path.resolve(__dirname, "../static/review.js"));
const app = require(path.resolve(__dirname, "../static/app.js"));

// Minimal zero-dependency mock DOM for testing DagCanvas review/run rendering in Node
function createCanvasMockEnv() {
  class MockClassList {
    constructor(owner) {
      this._set = new Set();
      this._owner = owner;
    }
    _sync(clsStr) {
      this._set = new Set(String(clsStr || "").split(/\s+/).filter(Boolean));
    }
    add(...names) {
      for (const n of names) if (n) this._set.add(n);
    }
    remove(...names) {
      for (const n of names) this._set.delete(n);
    }
    toggle(name, force) {
      if (force === undefined) {
        if (this._set.has(name)) {
          this._set.delete(name);
          return false;
        }
        this._set.add(name);
        return true;
      }
      if (force) this._set.add(name);
      else this._set.delete(name);
      return Boolean(force);
    }
    contains(name) {
      return this._set.has(name);
    }
    toString() {
      return Array.from(this._set).join(" ");
    }
  }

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
      this.classList = new MockClassList(this);
      this.attrs = {};
      this.dataset = {};
      this.style = {};
      this.children = [];
      this.offsetHeight = 112;
      this._listeners = {};
    }
    set className(v) {
      this.classList._sync(v);
      this.attrs.class = String(v || "");
    }
    get className() {
      return this.classList.toString();
    }
    set textContent(v) {
      this.children = [new MockText(v)];
    }
    get textContent() {
      return this.children.map((c) => c.textContent).join("");
    }
    setAttribute(k, v) {
      const sv = String(v);
      this.attrs[k] = sv;
      if (k === "class") this.classList._sync(sv);
    }
    getAttribute(k) {
      return this.attrs[k];
    }
    appendChild(child) {
      this.children.push(child);
      return child;
    }
    replaceChildren(...nodes) {
      this.children = nodes.filter(Boolean);
    }
    addEventListener(type, fn) {
      if (!this._listeners[type]) this._listeners[type] = [];
      this._listeners[type].push(fn);
    }
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 960, height: 680 };
    }
    querySelectorAll(sel) {
      const out = [];
      const clsMatch = /^\.([A-Za-z0-9_-]+)$/.exec(sel);
      const walk = (n) => {
        if (n.nodeType !== 1) return;
        if (clsMatch && n.classList.contains(clsMatch[1])) out.push(n);
        for (const ch of n.children) walk(ch);
      };
      walk(this);
      return out;
    }
    findAllByClass(cls) {
      return this.querySelectorAll(`.${cls}`);
    }
  }

  const doc = {
    createElement: (tag) => new MockElement(tag),
    createElementNS: (_ns, tag) => new MockElement(tag),
    createTextNode: (t) => new MockText(t),
  };

  return { doc, MockElement };
}

test("parseDeepLinkParams supports ?wf=<id>&mode=review, ?run=<id>, and rejects unsafe inputs", () => {
  assert.deepEqual(review.parseDeepLinkParams("?wf=code-change-review-loop&mode=review"), {
    wf: "code-change-review-loop",
    mode: "review",
    run: null,
  });
  assert.deepEqual(review.parseDeepLinkParams("?run=wf-20261229-abc123"), {
    wf: null,
    mode: null,
    run: "wf-20261229-abc123",
  });
  assert.deepEqual(review.parseDeepLinkParams("?wf=my_flow"), {
    wf: "my_flow",
    mode: null,
    run: null,
  });
  // Path traversal and invalid IDs rejected safely
  assert.deepEqual(review.parseDeepLinkParams("?wf=../etc/passwd&mode=evil&run=../../bad"), {
    wf: null,
    mode: null,
    run: null,
  });
});

test("buildDiffStepMap and formatDiffFieldChange map semantic_diff accurately", () => {
  const semanticDiff = {
    workflow_id: "code-change-review-loop",
    kind: "update",
    base_version: "1.0.0",
    summary: "+1 步 · 改 1 步 · 1 删除 · 1 项安全变化",
    steps: {
      added: [{ id: "run_tests", title: "跑单测", type: "shell", safety: "read_only" }],
      removed: [{ id: "old_step", title: "旧步骤", type: "auto", safety: "read_only" }],
      modified: [
        {
          id: "independent_review",
          title: "Independent Review",
          changes: [
            { field: "worker_kind", from: "claude", to: "custom-codex-bridge" },
            { field: "model", from: null, to: "o3" },
            { field: "prompt", diff_lines: "+3/-1" },
            {
              field: "reopen_on",
              from: null,
              to: { when: "{{ output.p0_count > 0 }}", target: "auto_fix", max_loops: 2 },
            },
          ],
        },
      ],
    },
    safety_escalations: [
      { step_id: "auto_fix", from: "read_only", to: "local_write", reason: "新增本地修复能力" },
    ],
  };

  const diffMap = review.buildDiffStepMap(semanticDiff);
  assert.equal(diffMap.get("run_tests").status, "added");
  assert.equal(diffMap.get("old_step").status, "removed");
  assert.equal(diffMap.get("independent_review").status, "modified");
  assert.equal(diffMap.get("independent_review").changes.length, 4);

  const fWorker = review.formatDiffFieldChange(semanticDiff.steps.modified[0].changes[0]);
  assert.equal(fWorker.label, "执行引擎");
  assert.ok(fWorker.summary.includes("custom-codex-bridge"));

  const fPrompt = review.formatDiffFieldChange(semanticDiff.steps.modified[0].changes[2]);
  assert.equal(fPrompt.label, "提示词");
  assert.ok(fPrompt.summary.includes("+3/-1"));

  const fReopen = review.formatDiffFieldChange(semanticDiff.steps.modified[0].changes[3]);
  assert.equal(fReopen.label, "自动返工循环");
  assert.ok(fReopen.summary.includes("auto_fix"));
  assert.ok(fReopen.summary.includes("2 轮"));
});

test("summarizeSafetyEscalations prioritizes prod_write/external_send/allow_auto_write over local_write and flags existing high-risk steps", () => {
  assert.equal(review.classifySafetySeverity("prod_write"), "high");
  assert.equal(review.classifySafetySeverity("external_send"), "high");
  assert.equal(review.classifySafetySeverity("allow_auto_write"), "high");
  assert.equal(review.classifySafetySeverity("local_write"), "medium");
  assert.equal(review.classifySafetySeverity("read_only"), "low");

  const sem = {
    safety_escalations: [
      { step_id: "fix_step", from: "read_only", to: "local_write", reason: "本地写" },
      { step_id: "deploy_step", from: "local_write", to: "prod_write", reason: "线上写" },
      { step_id: "notify_step", from: "read_only", to: "external_send", reason: "外发" },
    ],
  };
  const draftSpec = {
    steps: [
      { id: "deploy_step", title: "部署", safety: "prod_write" },
      { id: "existing_ext", title: "既有外发", safety: "external_send" },
    ],
  };
  const summary = review.summarizeSafetyEscalations(sem, draftSpec);
  assert.equal(summary.total, 3);
  assert.equal(summary.highCount, 2);
  assert.equal(summary.mediumCount, 1);
  assert.equal(summary.hasHighRisk, true);
  // High-severity escalations sorted before medium
  assert.equal(summary.items[0].severity, "high");
  assert.equal(summary.items[1].severity, "high");
  assert.equal(summary.items[2].severity, "medium");
  // Existing high-risk step not in escalations is surfaced without duplicating escalated step
  assert.equal(summary.existingHighRiskSteps.length, 1);
  assert.equal(summary.existingHighRiskSteps[0].step_id, "existing_ext");
});

test("computeUpstreamAncestors returns strict upstream ancestors only for reopen_on.target", () => {
  const steps = [
    { id: "collect", needs: [] },
    { id: "fix", needs: ["collect"] },
    { id: "side", needs: [] },
    { id: "review", needs: ["collect", "fix"] },
    { id: "gate", needs: ["review"] },
  ];

  assert.deepEqual(
    review.computeUpstreamAncestors(steps, "review").map((s) => s.id),
    ["collect", "fix"]
  );
  assert.deepEqual(
    review.computeUpstreamAncestors(steps, "collect").map((s) => s.id),
    []
  );
  assert.deepEqual(
    review.computeUpstreamAncestors(steps, "gate").map((s) => s.id),
    ["collect", "fix", "review"]
  );
});

test("buildTuningPatchOp produces valid PATCH ops with max_loops (never max_rounds), shell exclusivity & clean optional nulls", () => {
  // Agent step + reopen_on max_loops clamping (1..5)
  const agentOp = review.buildTuningPatchOp(
    "independent_review",
    { id: "independent_review", type: "agent", worker_kind: "claude", model: "claude-sonnet-4-5" },
    {
      worker_kind: "custom-codex-bridge",
      model: "  o3  ",
      effort: "high",
      cwd: "   ",
      timeout_sec: "480",
      max_retries: "1",
      reopen_on: { when: " {{ output.p0_count > 0 }} ", target: "auto_fix", max_loops: 9 },
    }
  );
  assert.equal(agentOp.op, "update_step");
  assert.equal(agentOp.step_id, "independent_review");
  assert.equal(agentOp.fields.worker_kind, "custom-codex-bridge");
  assert.equal(agentOp.fields.model, "o3");
  assert.equal(agentOp.fields.cwd, null);
  assert.equal(agentOp.fields.timeout_sec, 480);
  assert.equal(agentOp.fields.max_retries, 1);
  assert.deepEqual(agentOp.fields.reopen_on, {
    when: "{{ output.p0_count > 0 }}",
    target: "auto_fix",
    max_loops: 5,
  });
  assert.equal("max_rounds" in agentOp.fields.reopen_on, false);

  // Disabling reopen_on emits null
  const disableRo = review.buildTuningPatchOp("independent_review", {}, { reopen_on: null });
  assert.equal(disableRo.fields.reopen_on, null);

  // Shell step editing command clears mutually exclusive argv
  const shellOp = review.buildTuningPatchOp(
    "run_tests",
    { id: "run_tests", type: "shell", argv: ["pytest", "-q"] },
    { command: "pytest -q tests/", parse_json: true }
  );
  assert.equal(shellOp.fields.command, "pytest -q tests/");
  assert.equal(shellOp.fields.argv, null);
  assert.equal(shellOp.fields.parse_json, true);

  // HTTP step uppercases method and parses expect_status
  const httpOp = review.buildTuningPatchOp(
    "probe",
    { id: "probe", type: "http" },
    { method: "post", url: "https://example.com/health", expect_status: [200, "201", 200] }
  );
  assert.equal(httpOp.fields.method, "POST");
  assert.equal(httpOp.fields.url, "https://example.com/health");
  assert.deepEqual(httpOp.fields.expect_status, [200, 201]);

  // Gate step cleans gate_prompt alias and trims options
  const gateOp = review.buildTuningPatchOp(
    "deliver_gate",
    { id: "deliver_gate", type: "gate", gate_prompt: "old" },
    {
      prompt: "请拍板交付",
      options: [
        { label: "  通过  ", description: "继续" },
        { label: "   ", description: "blank removed" },
        { label: "暂缓", description: "" },
      ],
    }
  );
  assert.equal(gateOp.fields.prompt, "请拍板交付");
  assert.equal(gateOp.fields.gate_prompt, null);
  assert.deepEqual(gateOp.fields.options, [
    { label: "通过", description: "继续" },
    { label: "暂缓" },
  ]);
});

test("DAG review rendering: step type badges, diff borders, removed ghost nodes, drag-lock & reopen_on back-edge arc", () => {
  assert.equal(dag.getStepTypeMeta("shell").code, "SHELL");
  assert.equal(dag.getStepTypeMeta("shell").zeroToken, true);
  assert.equal(dag.getStepTypeMeta("http").code, "HTTP");
  assert.equal(dag.getStepTypeMeta("agent").code, "AGENT");
  assert.equal(dag.getStepTypeMeta("auto").code, "AGENT");
  assert.equal(dag.getStepTypeMeta("gate").code, "GATE");

  // Back-edge geometry curves to the right of both nodes
  const backGeom = dag.computeReopenBackEdgeGeometry(
    { x: 100, y: 260, w: 244, h: 104 },
    { x: 100, y: 80, w: 244, h: 104 },
    { laneIndex: 0, outerRightX: 360 }
  );
  assert.ok(backGeom.arcX > 360, `expected arcX > 360, got ${backGeom.arcX}`);
  assert.ok(backGeom.d.startsWith("M "), "expected SVG path d");

  // Mock DOM render test for DagCanvas in Review Mode (dragLocked=true) & Run Mode
  const { doc, MockElement } = createCanvasMockEnv();
  const prevDoc = global.document;
  global.document = doc;
  try {
    const viewportEl = new MockElement("div");
    const worldEl = new MockElement("div");
    const edgesEl = new MockElement("svg");
    const nodesEl = new MockElement("div");
    const emptyEl = new MockElement("div");
    const zoomLabelEl = new MockElement("button");

    const canvas = new dag.DagCanvas({
      viewportEl,
      worldEl,
      edgesEl,
      nodesEl,
      emptyEl,
      zoomLabelEl,
    });

    const steps = [
      { id: "collect", title: "采集", type: "shell", needs: [], safety: "read_only", parse_json: true },
      { id: "auto_fix", title: "修复", type: "agent", needs: ["collect"], safety: "local_write", worker_kind: "claude", model: "claude-sonnet-4-5" },
      {
        id: "independent_review",
        title: "Independent Review",
        type: "agent",
        needs: ["auto_fix"],
        safety: "read_only",
        worker_kind: "custom-codex-bridge",
        model: "o3",
        reopen_on: { when: "{{ output.p0_count > 0 }}", target: "auto_fix", max_loops: 2 },
      },
      { id: "deliver_gate", title: "拍板", type: "gate", needs: ["independent_review"], safety: "read_only", options: [{ label: "通过" }, { label: "暂缓" }] },
    ];
    const removedSteps = [
      { id: "legacy_http", title: "旧探针", type: "http", needs: ["collect"], safety: "read_only", method: "GET" },
    ];
    const diffMap = new Map([
      ["collect", { status: "added" }],
      ["independent_review", { status: "modified" }],
      ["legacy_http", { status: "removed" }],
    ]);

    // Review mode with dragLocked=true
    canvas.render({
      steps,
      selectedStepId: "independent_review",
      diffMap,
      removedSteps,
      reviewMode: true,
      dragLocked: true,
    });
    assert.equal(canvas.canEditTopology, false);
    assert.equal(viewportEl.classList.contains("drag-locked"), true);
    assert.equal(nodesEl.findAllByClass("dag-port").length, 0, "drag-locked review canvas must hide drag ports");
    assert.equal(nodesEl.findAllByClass("diff-added").length >= 1, true);
    assert.equal(nodesEl.findAllByClass("diff-modified").length >= 1, true);
    assert.equal(nodesEl.findAllByClass("diff-removed").length >= 1, true);
    assert.equal(nodesEl.findAllByClass("type-shell").length, 1);
    assert.equal(nodesEl.findAllByClass("type-http").length, 1);
    assert.equal(nodesEl.findAllByClass("type-gate").length, 1);
    assert.equal(edgesEl.findAllByClass("dag-reopen-edge-group").length, 1);
    assert.ok(edgesEl.textContent.includes("返工最多 2 轮"), `expected max_loops label, got: ${edgesEl.textContent}`);

    // Unlocking dragLock in review mode re-enables ports on active nodes (not on removed ghost nodes)
    canvas.render({
      steps,
      selectedStepId: "independent_review",
      diffMap,
      removedSteps,
      reviewMode: true,
      dragLocked: false,
    });
    assert.equal(canvas.canEditTopology, true);
    assert.equal(nodesEl.findAllByClass("dag-port").length, steps.length * 4);

  // Verify engine/model tag uses shrinkable .node-tag-exec while loop/retry tags remain intact
    assert.equal(nodesEl.findAllByClass("node-tag-exec").length, 2);

    // Run mode shows loop_count / max_loops progress on back-edge pill & node footer
    const runStepMap = new Map([
      ["collect", { step_id: "collect", status: "completed", loop_count: 0, elapsed_sec: 2 }],
      ["auto_fix", { step_id: "auto_fix", status: "completed", loop_count: 0, elapsed_sec: 15 }],
      ["independent_review", { step_id: "independent_review", status: "running", loop_count: 1, elapsed_sec: 8 }],
      ["deliver_gate", { step_id: "deliver_gate", status: "pending", loop_count: 0 }],
    ]);
    canvas.render({ steps, selectedStepId: "independent_review", runStepMap });
    assert.ok(edgesEl.textContent.includes("返工 1/2 轮"), `expected run loop progress on back-edge, got: ${edgesEl.textContent}`);
    assert.ok(nodesEl.textContent.includes("↺ 1/2"), "expected loop pill on node footer");
  } finally {
    global.document = prevDoc;
  }
});

test("Autonomous run helpers format execution_mode, step types, loop_count/max_loops & reopen_on events", () => {
  assert.equal(review.formatExecutionModeBadge("autonomous").label, "自治执行");
  assert.equal(review.formatExecutionModeBadge("router_managed").label, "Router 托管");

  assert.equal(app.formatStepTypeLabel("shell"), "Shell 脚本 · 0 Token");
  assert.equal(app.formatStepTypeLabel("http"), "HTTP 请求 · 0 Token");
  assert.equal(app.formatStepTypeLabel("agent"), "Agent 智能体");
  assert.equal(app.formatStepTypeLabel("gate"), "人工卡点");

  assert.equal(
    app.formatLoopProgress({
      loop_count: 1,
      reopen_on: { target: "auto_fix", max_loops: 2, when: "{{ output.p0_count > 0 }}" },
    }),
    "1 / 2 轮（目标：auto_fix）"
  );
  assert.equal(app.formatLoopProgress({ loop_count: 0, reopen_on: null }), "");

  const trigSummary = app.formatEventSummary({
    event_type: "step_reopen_triggered",
    payload: { target: "auto_fix", loop_count: 2, max_loops: 3 },
  });
  assert.ok(trigSummary.includes("auto_fix"));
  assert.ok(trigSummary.includes("2/3"));

  const capSummary = app.formatEventSummary({
    event_type: "step_reopen_limit_reached",
    payload: { target: "auto_fix", loop_count: 3, max_loops: 3 },
  });
  assert.ok(capSummary.includes("3/3"));

  const zeroToOp = review.buildTuningPatchOp(
    "work",
    { id: "work", type: "agent", timeout_sec: 600 },
    { timeout_sec: "0" }
  );
  assert.equal(zeroToOp.fields.timeout_sec, 0);

  const clearToOp = review.buildTuningPatchOp(
    "work",
    { id: "work", type: "agent", timeout_sec: 600 },
    { timeout_sec: "" }
  );
  assert.equal(clearToOp.fields.timeout_sec, null);

  // Shell/HTTP 0 must stay 0 (never silently coerced to null to bypass positive-int validation)
  const shellZeroOp = review.buildTuningPatchOp(
    "run_tests",
    { id: "run_tests", type: "shell", timeout_sec: 120 },
    { timeout_sec: "0" }
  );
  assert.equal(shellZeroOp.fields.timeout_sec, 0);
  const httpZeroOp = review.buildTuningPatchOp(
    "probe",
    { id: "probe", type: "http", timeout_sec: 30 },
    { timeout_sec: 0 }
  );
  assert.equal(httpZeroOp.fields.timeout_sec, 0);

  // Raw draft doc distinguishes inherited vs explicit 0 even when workflow defaults has positive timeout
  const draftWithDefaults = {
    draft: {
      doc: {
        execution_mode: "autonomous",
        defaults: { timeout_sec: 300 },
        steps: [
          { id: "inherit_agent", type: "agent" },
          { id: "unlim_agent", type: "agent", timeout_sec: 0 },
          { id: "null_agent", type: "agent", timeout_sec: null },
          { id: "pos_agent", type: "agent", timeout_sec: 480 },
          { id: "sh_step", type: "shell" },
        ],
      },
      spec: {
        execution_mode: "autonomous",
        defaults: { timeout_sec: 300 },
        steps: [
          { id: "inherit_agent", type: "agent", timeout_sec: 300 },
          { id: "unlim_agent", type: "agent", timeout_sec: null },
          { id: "null_agent", type: "agent", timeout_sec: null },
          { id: "pos_agent", type: "agent", timeout_sec: 480 },
          { id: "sh_step", type: "shell", timeout_sec: 120 },
        ],
      },
    },
  };
  assert.equal(
    review.getReviewTimeoutInputValue(
      draftWithDefaults.draft.spec.steps[0],
      review.resolveRawDraftStep(draftWithDefaults, "inherit_agent")
    ),
    ""
  );
  assert.equal(
    review.getReviewTimeoutInputValue(
      draftWithDefaults.draft.spec.steps[1],
      review.resolveRawDraftStep(draftWithDefaults, "unlim_agent")
    ),
    "0"
  );
  assert.equal(
    review.getReviewTimeoutInputValue(
      draftWithDefaults.draft.spec.steps[2],
      review.resolveRawDraftStep(draftWithDefaults, "null_agent")
    ),
    "0"
  );
  assert.equal(
    review.getReviewTimeoutInputValue(
      draftWithDefaults.draft.spec.steps[3],
      review.resolveRawDraftStep(draftWithDefaults, "pos_agent")
    ),
    "480"
  );

  // Timeout UI rules match DAG rules per step type
  const agUi = review.describeReviewTimeoutInput(
    { type: "agent" },
    draftWithDefaults.draft.doc,
    {}
  );
  assert.equal(agUi.min, "0");
  assert.ok(agUi.placeholder.includes("300"));
  const shUi = review.describeReviewTimeoutInput({ type: "shell" }, draftWithDefaults.draft.doc, {});
  assert.equal(shUi.min, "1");
  assert.equal(shUi.allowZero, false);
  const htUi = review.describeReviewTimeoutInput({ type: "http" }, draftWithDefaults.draft.doc, {});
  assert.equal(htUi.min, "1");
  assert.equal(htUi.allowZero, false);

  // Saving retry budget without editing timeout MUST omit timeout_sec from patch
  const retryOnlyChanges = review.buildReviewBudgetChanges({
    initialTimeoutValue: "0",
    currentTimeoutValue: "0",
    currentRetriesValue: "3",
  });
  assert.equal("timeout_sec" in retryOnlyChanges, false);
  assert.equal(retryOnlyChanges.max_retries, "3");
  const retryOnlyOp = review.buildTuningPatchOp("unlim_agent", { id: "unlim_agent", type: "agent" }, retryOnlyChanges);
  assert.equal("timeout_sec" in retryOnlyOp.fields, false);
  assert.equal(retryOnlyOp.fields.max_retries, 3);

  // Editing timeout alongside retry includes timeout_sec
  const editedChanges = review.buildReviewBudgetChanges({
    initialTimeoutValue: "",
    currentTimeoutValue: "0",
    currentRetriesValue: "2",
  });
  assert.equal(editedChanges.timeout_sec, "0");
  const editedOp = review.buildTuningPatchOp("inherit_agent", { id: "inherit_agent", type: "agent" }, editedChanges);
  assert.equal(editedOp.fields.timeout_sec, 0);
  assert.equal(editedOp.fields.max_retries, 2);

  const routerPrompt = review.buildRouterPromptTemplate("自动单测加独立审查");
  assert.ok(routerPrompt.includes("collie-wf draft"));
  assert.ok(routerPrompt.includes("自动单测加独立审查"));
});

test("v0.4 static & security invariants: zero innerHTML, ?v=0.4.0 cache busting, /review.js asset, BMP lock glyphs & key CSS rules", () => {
  const html = fs.readFileSync(path.resolve(__dirname, "../static/index.html"), "utf8");
  const css = fs.readFileSync(path.resolve(__dirname, "../static/style.css"), "utf8");
  const appSrc = fs.readFileSync(path.resolve(__dirname, "../static/app.js"), "utf8");
  const serverPy = fs.readFileSync(path.resolve(__dirname, "../workflow_runner/server.py"), "utf8");

  for (const jsFile of ["app.js", "dag.js", "review.js", "appearance.js"]) {
    const src = fs.readFileSync(path.resolve(__dirname, "../static", jsFile), "utf8");
    assert.equal(
      /innerHTML|outerHTML|insertAdjacentHTML/.test(src),
      false,
      `${jsFile} must never use innerHTML/outerHTML/insertAdjacentHTML`
    );
  }

  // Zero non-BMP lock emoji glyphs (tofu prevention in headless Linux fonts)
  assert.equal(/[\u{1F512}\u{1F513}]/u.test(html), false, "index.html must not contain non-BMP lock emoji");
  assert.equal(/[\u{1F512}\u{1F513}]/u.test(appSrc), false, "app.js must not contain non-BMP lock emoji");

  // Edit Inspector supports all v0.4 step types (agent, auto, shell, http, gate)
  assert.ok(appSrc.includes('value: "shell"'));
  assert.ok(appSrc.includes('value: "http"'));
  assert.ok(appSrc.includes('value: "agent"'));
  assert.ok(appSrc.includes("Shell 执行配置 (0 Token)"));
  assert.ok(appSrc.includes("HTTP 请求配置 (0 Token)"));

  assert.ok(html.includes("./style.css?v=0.4.0"));
  assert.ok(html.includes("./dag.js?v=0.4.0"));
  assert.ok(html.includes("./review.js?v=0.4.0"));
  assert.ok(html.includes("./app.js?v=0.4.0"));
  assert.ok(html.includes('id="sidebar-drafts"'));
  assert.ok(html.includes('id="review-banner"'));
  assert.ok(html.includes('id="inspector-review"'));
  assert.ok(html.includes('id="run-banner-mode"'));

  assert.ok(serverPy.includes('"/review.js": ("review.js", "text/javascript")'));

  for (const selector of [
    ".sidebar-drafts",
    ".review-banner",
    ".dag-node.diff-added",
    ".dag-node.diff-modified",
    ".dag-node.diff-removed",
    ".dag-edge-path.reopen-back",
    ".panel-card.safety-card-high",
    ".badge-auto-exec",
    ".node-tag.node-tag-exec",
  ]) {
    assert.ok(css.includes(selector), `expected CSS rule for ${selector}`);
  }
});

test("P1-15: draft gate editor preserves stable option value when only editing description", () => {
  const original = [
    { label: "批准交付", value: "approve_deliver", description: "原说明" },
    { label: "暂缓搁置", value: "defer", description: "原暂缓说明" },
    { label: "无值选项", description: "仅标签" },
  ];
  const cloned = review.cloneGateOptionsForEditor(original);
  // Simulate editing ONLY description of first option
  cloned[0].description = "修改后的说明";
  const serialized = review.serializeGateOptionsForPatch(cloned);
  assert.deepEqual(serialized, [
    { label: "批准交付", value: "approve_deliver", description: "修改后的说明" },
    { label: "暂缓搁置", value: "defer", description: "原暂缓说明" },
    { label: "无值选项", description: "仅标签" },
  ]);
  assert.equal("value" in serialized[2], false);
});

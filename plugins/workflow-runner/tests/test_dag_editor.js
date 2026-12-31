"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const dag = require(path.resolve(__dirname, "../static/dag.js"));
const app = require(path.resolve(__dirname, "../static/app.js"));

test("DAG DFS cycle detection blocks self-loop, duplicate, direct 2-cycle & indirect 3-cycle", () => {
  const steps = [
    { id: "a", needs: [] },
    { id: "b", needs: ["a"] },
    { id: "c", needs: ["b"] },
    { id: "d", needs: ["a"] },
  ];

  // Valid forward & cross-branch edges
  assert.equal(dag.canAddEdge(steps, "a", "c").ok, true);
  assert.equal(dag.canAddEdge(steps, "d", "c").ok, true);
  assert.equal(dag.canAddEdge(steps, "b", "d").ok, true);

  // Self-loop blocked
  const selfRes = dag.canAddEdge(steps, "a", "a");
  assert.equal(selfRes.ok, false);
  assert.equal(selfRes.code, "self_loop");

  // Duplicate edge blocked
  const dupRes = dag.canAddEdge(steps, "a", "b");
  assert.equal(dupRes.ok, false);
  assert.equal(dupRes.code, "duplicate");

  // Direct 2-node cycle blocked (b -> a when a -> b exists)
  const cyc2 = dag.canAddEdge(steps, "b", "a");
  assert.equal(cyc2.ok, false);
  assert.equal(cyc2.code, "cycle");

  // Indirect 3-node cycle blocked (c -> a when a -> b -> c exists)
  const cyc3 = dag.canAddEdge(steps, "c", "a");
  assert.equal(cyc3.ok, false);
  assert.equal(cyc3.code, "cycle");

  // Missing node blocked
  const miss = dag.canAddEdge(steps, "a", "ghost");
  assert.equal(miss.ok, false);
  assert.equal(miss.code, "missing_node");
});

test("addDependencyEdge and removeDependencyEdge mutate cleanly and reject invalid edges", () => {
  const steps = [
    { id: "a", needs: [] },
    { id: "b", needs: ["a"] },
    { id: "c", needs: [] },
  ];

  const added = dag.addDependencyEdge(steps, "b", "c");
  assert.equal(added.ok, true);
  assert.equal(added.changed, true);
  assert.deepEqual(steps[2].needs, ["b"]);

  // Attempting to close cycle c -> a fails without mutating
  const rejected = dag.addDependencyEdge(steps, "c", "a");
  assert.equal(rejected.ok, false);
  assert.equal(rejected.changed, false);
  assert.equal(rejected.code, "cycle");
  assert.deepEqual(steps[0].needs, []);

  // Remove edge b -> c
  const removed = dag.removeDependencyEdge(steps, "b", "c");
  assert.equal(removed.ok, true);
  assert.equal(removed.changed, true);
  assert.deepEqual(steps[2].needs, []);

  // Removing non-existent edge is a safe no-op
  const noop = dag.removeDependencyEdge(steps, "b", "c");
  assert.equal(noop.ok, false);
  assert.equal(noop.changed, false);
});

test("computeLayeredPositions honors custom coordinates, handles mixed unpositioned nodes, and supports auto-layout reset", () => {
  const steps = [
    { id: "a", needs: [], x: 100, y: 50 },
    { id: "b", needs: ["a"], x: 520, y: 60 },
    { id: "c", needs: ["b"] },
  ];

  const customLayout = dag.computeLayeredPositions(steps);
  assert.equal(customLayout.hasCustomCoords, true);
  assert.deepEqual(
    { x: customLayout.positions.get("a").x, y: customLayout.positions.get("a").y },
    { x: 100, y: 50 }
  );
  assert.deepEqual(
    { x: customLayout.positions.get("b").x, y: customLayout.positions.get("b").y },
    { x: 520, y: 60 }
  );
  // Newly added step c placed below parent b without overlapping
  const cPos = customLayout.positions.get("c");
  assert.ok(cPos.y > 60 + 100);

  // Horizontal edge geometry used when b is to the right of a
  const geom = dag.computeEdgeGeometry(customLayout.positions.get("a"), customLayout.positions.get("b"));
  assert.equal(geom.orientation, "horizontal");
  assert.equal(geom.x1, 100 + 244);

  // Auto-layout clears custom coordinates and recomputes layered layout
  assert.equal(app.clearCustomCoords(steps), true);
  assert.equal(app.clearCustomCoords(steps), false);
  const resetLayout = dag.computeLayeredPositions(steps);
  assert.equal(resetLayout.hasCustomCoords, false);
  assert.ok(resetLayout.positions.get("b").y > resetLayout.positions.get("a").y);
});

test("EditHistory maintains immutable snapshots, dirty state, redo truncation, coalescing & maxSize cap", () => {
  const hist = new app.EditHistory({ maxSize: 4, mergeWindowMs: 500 });
  const m0 = { id: "wf", name: "V0", steps: [{ id: "a", title: "A", needs: [] }] };
  hist.reset({ model: m0, yamlText: "v0", selectedStepId: "a" }, { markSaved: true, now: 1000 });

  assert.equal(hist.canUndo(), false);
  assert.equal(hist.canRedo(), false);
  assert.equal(hist.isDirty(), false);

  // Mutating original object must not mutate stored snapshot
  m0.name = "MUTATED_OUTSIDE";
  assert.equal(hist.current().model.name, "V0");

  // Rapid typing with same mergeKey within 500ms coalesces into 1 entry
  const m1a = { id: "wf", name: "V1", steps: [{ id: "a", title: "A1", needs: [] }] };
  const m1b = { id: "wf", name: "V1", steps: [{ id: "a", title: "A12", needs: [] }] };
  assert.equal(hist.record({ model: m1a, selectedStepId: "a" }, { label: "改标题", mergeKey: "step:a:title", now: 1100 }), true);
  assert.equal(hist.record({ model: m1b, selectedStepId: "a" }, { label: "改标题", mergeKey: "step:a:title", now: 1300 }), true);
  assert.equal(hist.size(), 2, "coalesced typing should occupy 1 history entry beyond initial");
  assert.equal(hist.current().model.steps[0].title, "A12");
  assert.equal(hist.isDirty(), true);

  // Duplicate no-op snapshot is ignored
  assert.equal(hist.record({ model: m1b, selectedStepId: "a" }, { label: "重复", now: 1400 }), false);
  assert.equal(hist.size(), 2);

  // Discrete drag step creates new entry
  const m2 = { id: "wf", name: "V1", steps: [{ id: "a", title: "A12", needs: [], x: 240, y: 180 }] };
  hist.record({ model: m2, selectedStepId: "a" }, { label: "移动节点 a", now: 1500 });
  assert.equal(hist.size(), 3);
  assert.equal(hist.peekUndoLabel(), "移动节点 a");

  // Save checkpoint clears dirty while preserving undo history
  hist.markSaved({ model: m2, yamlText: "saved", selectedStepId: "a" }, { now: 1600 });
  assert.equal(hist.isDirty(), false);
  assert.equal(hist.canUndo(), true);

  // Undo past saved checkpoint makes dirty=true again
  const u1 = hist.undo();
  assert.equal(u1.actionLabel, "移动节点 a");
  assert.equal(u1.model.steps[0].x, undefined);
  assert.equal(hist.isDirty(), true);
  assert.equal(hist.canRedo(), true);
  assert.equal(hist.peekRedoLabel(), "移动节点 a");

  // Redo back to saved checkpoint restores dirty=false
  const r1 = hist.redo();
  assert.equal(r1.model.steps[0].x, 240);
  assert.equal(hist.isDirty(), false);

  // Undo then branch with a new edit truncates redo stack
  hist.undo();
  const mBranch = { id: "wf", name: "Branch", steps: [{ id: "a", title: "Branch", needs: [] }] };
  hist.record({ model: mBranch, selectedStepId: "a" }, { label: "分支编辑", now: 2500 });
  assert.equal(hist.canRedo(), false);
  assert.equal(hist.current().model.name, "Branch");

  // Exceeding maxSize=4 trims oldest entries cleanly
  for (let i = 1; i <= 5; i++) {
    hist.record(
      { model: { id: "wf", name: `Step${i}`, steps: [{ id: "a", title: `T${i}`, needs: [] }] }, selectedStepId: "a" },
      { label: `操作 ${i}`, now: 3000 + i * 1000 }
    );
  }
  assert.equal(hist.size(), 4);
  assert.equal(hist.current().model.name, "Step5");
  let undoCount = 0;
  while (hist.canUndo()) {
    hist.undo();
    undoCount += 1;
  }
  assert.equal(undoCount, 3);
  assert.equal(hist.current().model.name, "Step2");
});

test("classifyEditorShortcut handles Undo/Redo/Delete edge and respects native inputs & run/modal guards", () => {
  const divEl = { tagName: "DIV", isContentEditable: false };
  const inputEl = { tagName: "INPUT", isContentEditable: false };
  const textareaEl = { tagName: "TEXTAREA", isContentEditable: false };
  const editableEl = { tagName: "DIV", isContentEditable: true };

  // Undo & Redo outside editable elements
  assert.equal(
    app.classifyEditorShortcut(
      { key: "z", metaKey: true, shiftKey: false, ctrlKey: false, altKey: false },
      { mode: "edit", view: "dag", modalOpen: false, hasSelectedEdge: false, activeElement: divEl }
    ),
    "undo"
  );
  assert.equal(
    app.classifyEditorShortcut(
      { key: "Z", ctrlKey: true, shiftKey: true, metaKey: false, altKey: false },
      { mode: "edit", view: "dag", modalOpen: false, hasSelectedEdge: false, activeElement: divEl }
    ),
    "redo"
  );
  assert.equal(
    app.classifyEditorShortcut(
      { key: "y", ctrlKey: true, shiftKey: false, metaKey: false, altKey: false },
      { mode: "edit", view: "dag", modalOpen: false, hasSelectedEdge: false, activeElement: divEl }
    ),
    "redo"
  );

  // Native text undo respected in input, textarea, contentEditable
  for (const el of [inputEl, textareaEl, editableEl]) {
    assert.equal(
      app.classifyEditorShortcut(
        { key: "z", metaKey: true, shiftKey: false },
        { mode: "edit", view: "dag", modalOpen: false, hasSelectedEdge: true, activeElement: el }
      ),
      null
    );
    assert.equal(
      app.classifyEditorShortcut(
        { key: "Backspace" },
        { mode: "edit", view: "dag", modalOpen: false, hasSelectedEdge: true, activeElement: el }
      ),
      null
    );
  }

  // Delete / Backspace deletes selected edge only in edit + dag mode
  assert.equal(
    app.classifyEditorShortcut(
      { key: "Delete" },
      { mode: "edit", view: "dag", modalOpen: false, hasSelectedEdge: true, activeElement: divEl }
    ),
    "delete_edge"
  );
  assert.equal(
    app.classifyEditorShortcut(
      { key: "Backspace" },
      { mode: "edit", view: "dag", modalOpen: false, hasSelectedEdge: true, activeElement: divEl }
    ),
    "delete_edge"
  );
  assert.equal(
    app.classifyEditorShortcut(
      { key: "Delete" },
      { mode: "edit", view: "dag", modalOpen: false, hasSelectedEdge: false, activeElement: divEl }
    ),
    null
  );
  assert.equal(
    app.classifyEditorShortcut(
      { key: "Delete" },
      { mode: "edit", view: "yaml", modalOpen: false, hasSelectedEdge: true, activeElement: divEl }
    ),
    null
  );

  // Blocked in run mode and when modal is open
  assert.equal(
    app.classifyEditorShortcut(
      { key: "z", metaKey: true },
      { mode: "run", view: "dag", modalOpen: false, hasSelectedEdge: false, activeElement: divEl }
    ),
    null
  );
  assert.equal(
    app.classifyEditorShortcut(
      { key: "z", metaKey: true },
      { mode: "edit", view: "dag", modalOpen: true, hasSelectedEdge: false, activeElement: divEl }
    ),
    null
  );
});

test("computeFitViewport fits wide 3-column DAG on 1024px desktop and enforces readable zoom floor on 390px mobile", () => {
  const wideSteps = [
    { id: "s1", needs: [] },
    { id: "s2", needs: [] },
    { id: "s3", needs: [] },
    { id: "join", needs: ["s1", "s2", "s3"] },
  ];
  const layout = dag.computeLayeredPositions(wideSteps);

  // 1024x768 narrow desktop has a 504px center canvas (< 560px) but windowWidth=1024 (> 860px) -> MUST NOT be classified as mobile
  assert.equal(dag.isMobileCanvasViewport(504, 1024), false);
  assert.equal(dag.isMobileCanvasViewport(390, 390), true);
  assert.equal(dag.isMobileCanvasViewport(860, 860), true);
  assert.equal(dag.isMobileCanvasViewport(400, null), true);

  // Narrow desktop 1024px canvas (~504px center pane): fits all 3 parallel nodes inside viewport
  const desktopRect = { width: 504, height: 680 };
  const desktopFit = dag.computeFitViewport(layout.bounds, desktopRect, {
    isMobile: dag.isMobileCanvasViewport(desktopRect.width, 1024),
  });
  assert.equal(desktopFit.focused, false);
  const leftEdge = layout.bounds.minX * desktopFit.scale + desktopFit.tx;
  const rightEdge = layout.bounds.maxX * desktopFit.scale + desktopFit.tx;
  assert.ok(leftEdge >= 0, `expected leftEdge >= 0, got ${leftEdge}`);
  assert.ok(rightEdge <= desktopRect.width + 1, `expected rightEdge <= ${desktopRect.width}, got ${rightEdge}`);

  // Mobile 390px canvas: enforces readable floor (>= 0.72) instead of unreadable ~37% and focuses selected node
  const mobileRect = { width: 390, height: 640 };
  const focusPos = layout.positions.get("s1");
  const mobileFit = dag.computeFitViewport(layout.bounds, mobileRect, {
    isMobile: dag.isMobileCanvasViewport(mobileRect.width, 390),
    focusPos,
  });
  assert.equal(mobileFit.focused, true);
  assert.ok(
    mobileFit.scale >= dag.MOBILE_MIN_READABLE_SCALE,
    `expected mobile scale >= ${dag.MOBILE_MIN_READABLE_SCALE}, got ${mobileFit.scale}`
  );
  const focusedCenterScreenX = (focusPos.x + focusPos.w / 2) * mobileFit.scale + mobileFit.tx;
  assert.ok(
    Math.abs(focusedCenterScreenX - mobileRect.width / 2) < 2,
    `expected focused node centered horizontally, got ${focusedCenterScreenX}`
  );
});

test("getAvailableUpstreamSteps excludes self, existing deps, and downstream cycle-forming nodes", () => {
  const steps = [
    { id: "a", needs: [] },
    { id: "b", needs: ["a"] },
    { id: "c", needs: ["b"] },
    { id: "d", needs: ["c"] },
    { id: "side", needs: [] },
  ];

  // For node b: self (b), existing dep (a), and downstream descendants (c, d) must all be excluded; only 'side' remains
  const availForB = app.getAvailableUpstreamSteps(steps, "b").map((s) => s.id);
  assert.deepEqual(availForB, ["side"]);

  // For node d (leaf): a, b, side are all valid new upstream deps; c (existing) and d (self) excluded
  const availForD = app.getAvailableUpstreamSteps(steps, "d").map((s) => s.id);
  assert.deepEqual(availForD, ["a", "b", "side"]);

  // For node a (root): b, c, d are all downstream -> only 'side' is valid
  const availForA = app.getAvailableUpstreamSteps(steps, "a").map((s) => s.id);
  assert.deepEqual(availForA, ["side"]);
});

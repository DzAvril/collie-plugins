import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const layout = require("../static/layout.js");
const store = require("../static/store.js");
const drawer = require("../static/drawer.js");

function makeMockDom() {
  class MockNode {
    constructor(tag) {
      this.tagName = String(tag || "DIV").toUpperCase();
      this.className = "";
      this.textContent = "";
      this.title = "";
      this.type = "";
      this.value = "";
      this.children = [];
      this.dataset = {};
      this.style = {};
      this._attrs = {};
      this._listeners = {};
      this.classList = {
        add: (...cls) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const c of cls) set.add(c);
          this.className = Array.from(set).join(" ");
        },
        remove: (...cls) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const c of cls) set.delete(c);
          this.className = Array.from(set).join(" ");
        },
        toggle: (c, force) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          const has = set.has(c);
          const next = force === undefined ? !has : Boolean(force);
          if (next) set.add(c);
          else set.delete(c);
          this.className = Array.from(set).join(" ");
          return next;
        },
        contains: (c) => this.className.split(/\s+/).includes(c),
      };
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n !== null && n !== undefined) this.children.push(n);
      }
    }
    appendChild(n) {
      this.children.push(n);
      return n;
    }
    replaceChildren(...nodes) {
      this.children = [];
      this.append(...nodes);
    }
    setAttribute(k, v) { this._attrs[k] = String(v); }
    getAttribute(k) { return this._attrs[k] ?? null; }
    addEventListener(ev, fn) {
      if (!this._listeners[ev]) this._listeners[ev] = [];
      this._listeners[ev].push(fn);
    }
    click() {
      for (const fn of (this._listeners.click || [])) fn({ preventDefault() {}, stopPropagation() {} });
    }
    focus() {}
    querySelectorAll(sel) {
      const out = [];
      const visit = (node) => {
        if (!node || typeof node !== "object") return;
        if (sel === "button" && node.tagName === "BUTTON") out.push(node);
        for (const c of (node.children || [])) visit(c);
      };
      visit(this);
      return out;
    }
  }
  const doc = {
    createElement: (tag) => new MockNode(tag),
    createElementNS: (_ns, tag) => new MockNode(tag),
    createTextNode: (t) => ({ nodeType: 3, textContent: String(t || "") }),
    getElementById: () => null,
  };
  return { MockNode, doc };
}

test("Activity scoring & deterministic ordering: attention > working > active idle > stale idle > scheduled/timer", () => {
  const now = 1_800_000_000_000;
  const attn = { key: "t-attn", state: "attention", attentionTotal: 1, latestMsgMs: now - 60_000 };
  const workHot = { key: "t-work-hot", state: "working", workingCount: 2, latestMsgMs: now - 30_000 };
  const workCool = { key: "t-work-cool", state: "working", workingCount: 1, latestMsgMs: now - 30 * 60_000 };
  const idleHot = {
    key: "t-idle-hot",
    state: "idle",
    latestMsgMs: now - 2 * 60_000,
    hasUnread: true,
    unreadCount: 3,
    recentMsgCount: 8,
    entryCount: 24,
  };
  const idleMid = {
    key: "t-idle-mid",
    state: "idle",
    latestMsgMs: now - 90 * 60_000,
    recentMsgCount: 2,
    entryCount: 5,
  };
  const idleStale = {
    key: "t-idle-stale",
    state: "idle",
    latestMsgMs: now - 18 * 3600_000,
    recentMsgCount: 0,
    entryCount: 1,
  };
  const schedTopic = {
    key: "t-sched",
    state: "scheduled",
    hasWaitingTimer: true,
    waitingTimerNextRun: new Date(now + 10 * 60_000).toISOString(),
    latestMsgMs: now,
  };
  const timerOnly = {
    key: "__timer__:42",
    isTimerOnly: true,
    state: "scheduled",
    hasWaitingTimer: true,
    waitingTimerNextRun: new Date(now + 30 * 60_000).toISOString(),
  };

  assert.equal(layout.isScheduledTopic(schedTopic), true);
  assert.equal(layout.isScheduledTopic(timerOnly), true);
  assert.equal(layout.isScheduledTopic(idleStale), false);

  const sAttn = layout.computeTopicActivityScore(attn, now);
  const sWorkHot = layout.computeTopicActivityScore(workHot, now);
  const sWorkCool = layout.computeTopicActivityScore(workCool, now);
  const sIdleHot = layout.computeTopicActivityScore(idleHot, now);
  const sIdleMid = layout.computeTopicActivityScore(idleMid, now);
  const sIdleStale = layout.computeTopicActivityScore(idleStale, now);
  const sSched = layout.computeTopicActivityScore(schedTopic, now);
  const sTimer = layout.computeTopicActivityScore(timerOnly, now);

  assert.ok(sAttn > sWorkHot, `attention (${sAttn}) > working (${sWorkHot})`);
  assert.ok(sWorkHot > sWorkCool, `hot working (${sWorkHot}) > cool working (${sWorkCool})`);
  assert.ok(sWorkCool > sIdleHot, `working (${sWorkCool}) > hot idle (${sIdleHot})`);
  assert.ok(sIdleHot > sIdleMid, `hot idle (${sIdleHot}) > mid idle (${sIdleMid})`);
  assert.ok(sIdleMid > sIdleStale, `mid idle (${sIdleMid}) > stale idle (${sIdleStale})`);
  assert.ok(sIdleStale > 0 && sSched < 0 && sTimer < 0, `non-scheduled (${sIdleStale}) must outrank scheduled (${sSched}, ${sTimer})`);

  const shuffled = [timerOnly, idleStale, workCool, schedTopic, idleHot, attn, idleMid, workHot];
  const sortedA = shuffled.slice().sort((a, b) => layout.compareTopicsByActivity(a, b, now));
  const sortedB = shuffled.slice().reverse().sort((a, b) => layout.compareTopicsByActivity(a, b, now));
  assert.deepEqual(
    sortedA.map((x) => x.key),
    ["t-attn", "t-work-hot", "t-work-cool", "t-idle-hot", "t-idle-mid", "t-idle-stale", "t-sched", "__timer__:42"]
  );
  assert.deepEqual(sortedA.map((x) => x.key), sortedB.map((x) => x.key), "Sorting must be 100% deterministic");
});

test("Organic 2.5D depth layout: active/recent in foreground (larger Y), stale & scheduled/timer toward back (smaller Y) with zero overlap", () => {
  const now = 1_800_000_000_000;
  const superSnap = {
    router: { alive: true, status: "working" },
    topics: [
      { topic: "sched-a", root_id: "rs1", latest_at: new Date(now).toISOString(), has_waiting_timer: true, waiting_timer_next_run: new Date(now + 300_000).toISOString() },
      { topic: "idle-stale", root_id: "ri3", latest_at: new Date(now - 5 * 3600_000).toISOString() },
      { topic: "idle-mid", root_id: "ri2", latest_at: new Date(now - 70 * 60_000).toISOString() },
      { topic: "idle-hot", root_id: "ri1", latest_at: new Date(now - 60_000).toISOString(), pinned: true },
      { topic: "work-main", root_id: "rw1", latest_at: new Date(now - 10_000).toISOString() },
      { topic: "attn-urgent", root_id: "ra1", latest_at: new Date(now - 5_000).toISOString() },
    ],
    workers: [{ name: "w-main", status: "working", kind: "claude", topic: "work-main" }],
    pending: [{ id: "p-urgent", kind: "opt", summary: "请拍板", topic: "attn-urgent", options: ["同意", "暂缓"] }],
    entries: [
      { id: "e1", role: "collie", topic: "idle-hot", at: new Date(now - 120_000).toISOString(), text: "msg1" },
      { id: "e2", role: "collie", topic: "idle-hot", at: new Date(now - 60_000).toISOString(), text: "msg2" },
      { id: "p-urgent", role: "collie", topic: "attn-urgent", at: new Date(now - 5_000).toISOString(), text: "请拍板", options: ["同意", "暂缓"] },
    ],
    timers_count: 2,
  };
  const timersSnap = {
    timers: [
      { id: "tm-1", enabled: true, topic: "sched-a", next_run: new Date(now + 300_000).toISOString(), text: "定时巡检" },
      { id: "tm-2", enabled: true, topic: "", next_run: new Date(now + 900_000).toISOString(), text: "独立定时提醒" },
    ],
  };

  const model = store.computePastureModel({
    superSnap,
    stateSnap: { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] },
    timersSnap,
    manualMeadowTopics: ["idle-stale", "idle-mid", "idle-hot"],
    nowMs: now,
  });

  // Reproducibility check across two fresh sticky instances
  const layA = layout.computeLayout(model, "topic", { stickySpots: layout.createStickySpots() });
  const layB = layout.computeLayout(model, "topic", { stickySpots: layout.createStickySpots() });
  assert.deepEqual(
    layA.sheepNodes.map((n) => [n.key, n.x, n.y]),
    layB.sheepNodes.map((n) => [n.key, n.x, n.y]),
    "Identical model must produce byte-identical reproducible coordinates"
  );

  const byKey = new Map(layA.sheepNodes.map((n) => [n.key, n]));
  const nAttn = byKey.get("attn-urgent");
  const nWork = byKey.get("work-main");
  const nHot = byKey.get("idle-hot");
  const nMid = byKey.get("idle-mid");
  const nStale = byKey.get("idle-stale");
  const nSched = byKey.get("sched-a");
  const nTimer = byKey.get("__timer__:tm-2");

  assert.ok(nAttn && nWork && nHot && nMid && nStale && nSched && nTimer, "All 7 topics must be laid out");

  // 2.5D front-to-back depth ordering: urgent/working in foreground (larger Y), stale idle farther back, scheduled/timer in backmost band
  assert.ok(nAttn.y >= 1350, `Top attention topic must sit in foreground (y=${nAttn.y})`);
  assert.ok(nAttn.y > nWork.y, `Attention (y=${nAttn.y}) must sit in front of working (y=${nWork.y})`);
  assert.ok(nWork.y > nHot.y, `Working (y=${nWork.y}) must sit in front of hot idle (y=${nHot.y})`);
  assert.ok(nHot.y > nMid.y, `Hot idle (y=${nHot.y}) must sit in front of mid idle (y=${nMid.y})`);
  assert.ok(nMid.y > nStale.y, `Mid idle (y=${nMid.y}) must sit in front of stale idle (y=${nStale.y})`);
  assert.ok(nStale.y > Math.max(nSched.y, nTimer.y), `Stale idle (y=${nStale.y}) must sit in front of scheduled/timer (y=${nSched.y}, ${nTimer.y})`);
  assert.ok(nSched.y <= layout.ACTIVITY_DEPTH_BANDS.scheduled[1] && nTimer.y <= layout.ACTIVITY_DEPTH_BANDS.scheduled[1], "Scheduled/timer topics must rest in back depth band");
  assert.ok(nAttn.scale > nStale.scale && nStale.scale > nSched.scale, "Perspective depthScale must step down from foreground -> mid -> back");

  // Every node inside WALKABLE_GROUND_POLYGON, clear of colliders, and well-separated
  for (const n of layA.sheepNodes) {
    assert.ok(layout.isPointInGroundPolygon(n.x, n.y, 0), `${n.key} (${n.x},${n.y}) escaped safe ground polygon`);
    assert.ok(layout.isWalkable(n.x, n.y, 10), `${n.key} (${n.x},${n.y}) collided with obstacle`);
    assert.ok(Number.isFinite(n.activityScore), `${n.key} must expose numeric activityScore`);
  }
  for (let i = 0; i < layA.sheepNodes.length; i++) {
    for (let j = i + 1; j < layA.sheepNodes.length; j++) {
      const a = layA.sheepNodes[i];
      const b = layA.sheepNodes[j];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      assert.ok(d >= 95, `Topics ${a.key} & ${b.key} overlapped too closely (dist=${d.toFixed(1)}px)`);
    }
  }
});

test("Custom dragged sheep are preserved while fresh idle activity promotes toward foreground & reset re-sorts all", () => {
  const now = 1_800_000_000_000;
  const sticky = layout.createStickySpots();
  const customPositions = {
    "dragged-sched": { x: 2420, y: 1410 }, // User intentionally dragged a scheduled topic to front-right
  };

  const makeModel = (staleTs) => store.computePastureModel({
    superSnap: {
      router: { alive: true, status: "idle" },
      topics: [
        { topic: "idle-a", root_id: "a", latest_at: new Date(now - 2 * 60_000).toISOString() },
        { topic: "idle-b", root_id: "b", latest_at: new Date(now - 90 * 60_000).toISOString() },
        { topic: "idle-c", root_id: "c", latest_at: new Date(staleTs).toISOString() },
        { topic: "dragged-sched", root_id: "ds", latest_at: new Date(now - 60_000).toISOString(), has_waiting_timer: true },
      ],
      workers: [],
    },
    stateSnap: { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] },
    manualMeadowTopics: ["idle-a", "idle-b", "idle-c"],
    customSheepPositions: customPositions,
    nowMs: now,
  });

  const lay1 = layout.computeLayout(makeModel(now - 5 * 3600_000), "topic", { stickySpots: sticky });
  const a1 = lay1.sheepNodes.find((n) => n.key === "idle-a");
  const c1 = lay1.sheepNodes.find((n) => n.key === "idle-c");
  const d1 = lay1.sheepNodes.find((n) => n.key === "dragged-sched");
  assert.equal(d1.customPlaced, true);
  assert.equal(d1.x, 2420);
  assert.equal(d1.y, 1410, "Custom dragged sheep must NEVER be overwritten by activity layout");
  assert.ok(a1.y > c1.y + 120, `Stale idle-c (y=${c1.y}) should start farther back than idle-a (y=${a1.y})`);

  // Now idle-c gets a brand-new message at now + 10s -> its sticky spot invalidates and it promotes forward toward foreground!
  const lay2 = layout.computeLayout(makeModel(now + 10_000), "topic", { stickySpots: sticky });
  const c2 = lay2.sheepNodes.find((n) => n.key === "idle-c");
  const d2 = lay2.sheepNodes.find((n) => n.key === "dragged-sched");
  assert.ok(c2.y > c1.y + 120, `Newly active idle-c must promote toward foreground (${c1.y} -> ${c2.y})`);
  assert.equal(d2.x, 2420);
  assert.equal(d2.y, 1410, "Custom dragged sheep must stay pinned after another topic changes activity");

  // Resetting sticky spots + clearing custom positions returns dragged-sched to the back scheduled band!
  layout.resetStickySpots(sticky);
  const modelCleared = store.computePastureModel({
    superSnap: {
      router: { alive: true, status: "idle" },
      topics: [
        { topic: "idle-a", root_id: "a", latest_at: new Date(now - 2 * 60_000).toISOString() },
        { topic: "idle-b", root_id: "b", latest_at: new Date(now - 90 * 60_000).toISOString() },
        { topic: "idle-c", root_id: "c", latest_at: new Date(now + 10_000).toISOString() },
        { topic: "dragged-sched", root_id: "ds", latest_at: new Date(now - 60_000).toISOString(), has_waiting_timer: true },
      ],
      workers: [],
    },
    stateSnap: { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] },
    manualMeadowTopics: ["idle-a", "idle-b", "idle-c"],
    customSheepPositions: {},
    nowMs: now,
  });
  const lay3 = layout.computeLayout(modelCleared, "topic", { stickySpots: sticky });
  const c3 = lay3.sheepNodes.find((n) => n.key === "idle-c");
  const d3 = lay3.sheepNodes.find((n) => n.key === "dragged-sched");
  assert.equal(d3.customPlaced, false);
  assert.ok(c3.y >= 1360, `Newest idle-c should sit in foreground after reset, got y=${c3.y}`);
  assert.ok(d3.y <= layout.ACTIVITY_DEPTH_BANDS.scheduled[1] && c3.y - d3.y >= 500, `After reset, scheduled topic must sit in back band (sched=${d3.y}, newest=${c3.y})`);
  assert.notEqual(d3.x, 2420, "Reset scheduled topic must leave old custom coordinate");
});

test("Organic depth scatter: front-to-back recency gradient, deterministic non-grid scatter, anti-overlap & 1..40 walkable bounds", () => {
  const now = 1_800_000_000_000;

  // 1. Scale sweep across 1..40 topics: bounds, collider clearance, min pairwise spacing, and front-to-back recency
  for (const n of [1, 2, 3, 5, 8, 12, 18, 24, 30, 35, 40]) {
    const topics = Array.from({ length: n }, (_, i) => ({
      topic: `organic-topic-${i}`,
      root_id: `ro-${i}`,
      latest_at: new Date(now - i * 5 * 60_000).toISOString(),
      has_waiting_timer: n >= 6 && i >= n - 2,
    }));
    const model = store.computePastureModel({
      superSnap: { router: { alive: true, status: "idle" }, topics, workers: [] },
      stateSnap: { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] },
      manualMeadowTopics: topics.map((t) => t.topic),
      nowMs: now,
    });

    const layA = layout.computeLayout(model, "topic", { stickySpots: layout.createStickySpots(), activitySortMode: "recent" });
    const layB = layout.computeLayout(model, "topic", { stickySpots: layout.createStickySpots(), activitySortMode: "recent" });
    assert.equal(layA.sheepNodes.length, n, `n=${n}: all topics must be placed`);
    assert.deepEqual(
      layA.sheepNodes.map((s) => [s.key, s.x, s.y]),
      layB.sheepNodes.map((s) => [s.key, s.x, s.y]),
      `n=${n}: layout must be 100% deterministic across refreshes`
    );

    // Walkable polygon & collider clearance
    for (const s of layA.sheepNodes) {
      assert.ok(layout.isPointInGroundPolygon(s.x, s.y, 0), `n=${n}: ${s.key} (${s.x},${s.y}) escaped walkable polygon`);
      assert.ok(layout.isWalkable(s.x, s.y, 10), `n=${n}: ${s.key} (${s.x},${s.y}) hit collider or edge`);
    }

    // Anti-overlap minimum pairwise spacing
    const minRequired = n <= 24 ? 95 : 75;
    for (let i = 0; i < layA.sheepNodes.length; i++) {
      for (let j = i + 1; j < layA.sheepNodes.length; j++) {
        const a = layA.sheepNodes[i];
        const b = layA.sheepNodes[j];
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        assert.ok(d >= minRequired, `n=${n}: ${a.key} & ${b.key} too close (${d.toFixed(1)}px < ${minRequired}px)`);
      }
    }

    // Front-to-back recency gradient: newest in foreground (larger Y) vs oldest toward back (smaller Y)
    const byRank = layA.sheepNodes.slice().sort((a, b) => a.activityRank - b.activityRank);
    assert.ok(byRank[0].y >= 1340, `n=${n}: newest topic must sit in foreground (y=${byRank[0].y})`);
    if (n >= 2) {
      assert.ok(byRank[0].y > byRank[n - 1].y, `n=${n}: newest (y=${byRank[0].y}) must sit in front of oldest (y=${byRank[n - 1].y})`);
    }
    if (n >= 6) {
      const tierCount = Math.max(2, Math.floor(n / 3));
      const frontAvgY = byRank.slice(0, tierCount).reduce((s, x) => s + x.y, 0) / tierCount;
      const backAvgY = byRank.slice(-tierCount).reduce((s, x) => s + x.y, 0) / tierCount;
      assert.ok(
        frontAvgY - backAvgY >= 260,
        `n=${n}: recent front tier avg Y (${frontAvgY.toFixed(1)}) must sit well in front of older back tier (${backAvgY.toFixed(1)})`
      );
    }
  }

  // 2. Non-grid organic scatter check at 18 topics (neither flat horizontal rows nor aligned vertical columns)
  const topics18 = Array.from({ length: 18 }, (_, i) => ({
    topic: `plaza-topic-${i}`,
    root_id: `rp-${i}`,
    latest_at: new Date(now - i * 10 * 60_000).toISOString(),
  }));
  const model18 = store.computePastureModel({
    superSnap: { router: { alive: true, status: "idle" }, topics: topics18, workers: [] },
    stateSnap: { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] },
    manualMeadowTopics: topics18.map((t) => t.topic),
    nowMs: now,
  });
  const lay18 = layout.computeLayout(model18, "topic", { stickySpots: layout.createStickySpots() });
  const xs = lay18.sheepNodes.map((s) => s.x);
  const ys = lay18.sheepNodes.map((s) => s.y);
  const spanX = Math.max(...xs) - Math.min(...xs);
  const spanY = Math.max(...ys) - Math.min(...ys);
  assert.ok(spanX >= 1800, `18 topics should use wide horizontal meadow naturally (spanX=${spanX.toFixed(1)})`);
  assert.ok(spanY >= 580, `18 topics should span deep foreground-to-background meadow (spanY=${spanY.toFixed(1)})`);

  // Verify layout is NOT a horizontal/vertical grid: no tight 14px row band or 18px col band holds >= 4 sheep
  const rowCounts = new Map();
  const colCounts = new Map();
  for (const s of lay18.sheepNodes) {
    const rb = Math.round(s.y / 14);
    const cb = Math.round(s.x / 18);
    rowCounts.set(rb, (rowCounts.get(rb) || 0) + 1);
    colCounts.set(cb, (colCounts.get(cb) || 0) + 1);
  }
  const maxPerRow = Math.max(...rowCounts.values());
  const maxPerCol = Math.max(...colCounts.values());
  assert.ok(maxPerRow <= 3, `Layout must break horizontal grid rows (max ${maxPerRow} sheep in a 14px Y-band)`);
  assert.ok(maxPerCol <= 3, `Layout must break vertical grid columns (max ${maxPerCol} sheep in an 18px X-band)`);
  assert.ok(rowCounts.size >= 12, `18 topics should scatter organically across >= 12 distinct Y-bands, got ${rowCounts.size}`);
});

test("System Settings exposes one-click '按活跃度重排' & '重置全部位置' (migrated out of Whistle drawer)", () => {
  const { MockNode, doc } = makeMockDom();
  const prevDoc = globalThis.document;
  const prevLayout = globalThis.ColliePastureLayout;
  const SettingsMod = require("../static/settings.js");
  try {
    globalThis.document = doc;
    globalThis.ColliePastureLayout = layout;

    const root = new MockNode("div");
    const bodyEl = new MockNode("div");
    const toasts = [];
    const resortCalls = [];
    let customPositions = {};
    const fakeModel = {
      now: Date.now(),
      identity: { displayName: "Collie" },
      router: { alive: true, status: "idle", kind: "claude", model: "test", contextPct: 12 },
      machines: [{ id: "", name: "本机 Hub", local: true, online: true }],
      meadowTopics: [
        { key: "t1", title: "活跃话题", state: "working" },
        { key: "t2", title: "定时话题", state: "scheduled" },
      ],
      allPens: [
        { key: "t1", title: "活跃话题", state: "working" },
        { key: "t2", title: "定时话题", state: "scheduled" },
      ],
      recentEntries: [],
      customSheepPositions: customPositions,
    };
    const fakeStore = {
      getModel: () => fakeModel,
      clearAllCustomSheepPositions: () => {
        const had = Object.keys(fakeModel.customSheepPositions || {}).length > 0;
        fakeModel.customSheepPositions = {};
        return had;
      },
    };

    // Whistle drawer no longer exposes layout config buttons
    const d = drawer.createDrawer({
      root,
      arrowEl: new MockNode("div"),
      titleEl: new MockNode("div"),
      subEl: new MockNode("div"),
      extraEl: new MockNode("div"),
      bodyEl,
      footEl: new MockNode("div"),
      widenBtn: new MockNode("button"),
      closeBtn: new MockNode("button"),
      store: fakeStore,
      actions: {},
      toast: (msg) => toasts.push(String(msg)),
      onResortByActivity: (opts) => resortCalls.push(opts),
    });
    d.open("whistle", "router", { anchor: { x: 200, y: 200 } });
    assert.equal(bodyEl.querySelectorAll("button").some((b) => b.textContent.includes("按活跃度重排")), false);
    assert.equal(bodyEl.querySelectorAll("button").some((b) => b.textContent.includes("重置全部位置")), false);

    // System Settings modal exposes both actions cleanly
    const settingsRoot = new MockNode("div");
    settingsRoot.ownerDocument = doc;
    const settingsCtx = {
      getLayoutActionState: () => ({
        customPosCount: Object.keys(fakeModel.customSheepPositions || {}).length,
        meadowCount: fakeModel.meadowTopics.length,
        topicUnit: "话题羊",
        topicCounter: "只",
      }),
      onResortByActivity: () => {
        resortCalls.push({ clearCustom: false });
        toasts.push("已按最新活跃度重排全部话题羊");
      },
      onResetAllPositions: () => {
        fakeStore.clearAllCustomSheepPositions();
        resortCalls.push({ clearCustom: false });
        toasts.push("已恢复全部话题羊自动排布");
      },
    };
    const mgr = SettingsMod.createSettingsManager({ storage: null, ctx: settingsCtx });
    const modal = SettingsMod.createSettingsModal({ root: settingsRoot, manager: mgr, ctx: settingsCtx });
    modal.open();

    // 1. No custom positions -> shows "按活跃度重排", hides "重置全部位置"
    const resortBtn = settingsRoot.querySelectorAll("button").find((b) => b.textContent.includes("按活跃度重排"));
    assert.ok(resortBtn, "Settings modal must expose '按活跃度重排' button when >=2 meadow topics exist");
    assert.equal(settingsRoot.querySelectorAll("button").some((b) => b.textContent.includes("重置全部位置")), false);
    resortBtn.click();
    assert.equal(resortCalls.length, 1);
    assert.deepEqual(resortCalls[0], { clearCustom: false });
    assert.ok(toasts.some((m) => m.includes("按最新活跃度重排")));

    // 2. With custom positions -> shows "重置全部位置" & triggers resort + clear
    fakeModel.customSheepPositions = { t1: { x: 800, y: 1200 } };
    modal.sync();
    const resetBtn = settingsRoot.querySelectorAll("button").find((b) => b.textContent.includes("重置全部位置"));
    assert.ok(resetBtn, "Settings modal must expose '重置全部位置' when custom positions exist");
    resetBtn.click();
    assert.equal(Object.keys(fakeModel.customSheepPositions).length, 0);
    assert.equal(resortCalls.length, 2);
    assert.ok(toasts.some((m) => m.includes("已恢复全部")));
  } finally {
    globalThis.document = prevDoc;
    globalThis.ColliePastureLayout = prevLayout;
  }
});

test("Machine view & store metadata: recentMsgCount/entryCount enriched & active topics sit ahead of scheduled inside camp", () => {
  const now = 1_800_000_000_000;
  const model = store.computePastureModel({
    superSnap: {
      router: { alive: true, status: "working" },
      topics: [
        { topic: "camp-sched", root_id: "cs", latest_at: new Date(now).toISOString(), has_waiting_timer: true },
        { topic: "camp-work", root_id: "cw", latest_at: new Date(now - 5_000).toISOString() },
      ],
      workers: [{ name: "w1", status: "working", kind: "claude", topic: "camp-work", machine: "" }],
      entries: [
        { id: "e1", role: "user", topic: "camp-work", at: new Date(now - 10_000).toISOString(), text: "hi" },
        { id: "e2", role: "collie", topic: "camp-work", at: new Date(now - 5_000).toISOString(), text: "ok" },
      ],
    },
    allTopicsSnap: {
      topics: [
        { topic: "camp-work", entries: 18, workers: 3, last_at: new Date(now - 5_000).toISOString() },
      ],
    },
    stateSnap: { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] },
    nowMs: now,
  });

  const workPen = model.meadowTopics.find((t) => t.key === "camp-work");
  assert.equal(workPen.recentMsgCount, 2);
  assert.equal(workPen.entryCount, 18, "Meadow topic should inherit exact DB entryCount from /api/super/topics");

  const mLay = layout.computeLayout(model, "machine");
  const nWork = mLay.sheepNodes.find((n) => n.key === "camp-work");
  const nSched = mLay.sheepNodes.find((n) => n.key === "camp-sched");
  assert.ok(nWork && nSched);
  assert.ok(nWork.y > nSched.y, `In machine view, working topic (${nWork.y}) must sit in front of scheduled (${nSched.y})`);
});

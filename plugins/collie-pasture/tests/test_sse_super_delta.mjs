import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const storePath = path.resolve(__dirname, "../static/store.js");
const storeCode = fs.readFileSync(storePath, "utf8");

function loadStoreModule(extraGlobals = {}) {
  const listeners = new Map();
  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    Map,
    Set,
    Array,
    Object,
    Number,
    String,
    Boolean,
    RegExp,
    Error,
    Promise,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    performance: { now: () => 100 },
    document: {
      hidden: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    window: {
      addEventListener: (ev, fn) => listeners.set(ev, fn),
      removeEventListener: () => {},
    },
    ...extraGlobals,
  };
  sandbox.globalThis = sandbox;
  sandbox.window.localStorage = extraGlobals.localStorage || null;
  vm.runInNewContext(storeCode, sandbox, { filename: storePath });
  return { Store: sandbox.window.ColliePastureStore || sandbox.ColliePastureStore, sandbox };
}

function makeMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
  };
}

function makeTopic(idx, overrides = {}) {
  return {
    topic: `Topic-${idx}`,
    title: `Topic-${idx}`,
    root_id: `e${1000 + idx}`,
    latest_id: `e${2000 + idx}`,
    latest_at: "2026-12-28T08:00:00Z",
    preview: `Preview for topic ${idx}`,
    router_busy: false,
    workers: [],
    worker_links: {},
    ...overrides,
  };
}

test("mergeSuperSnapshot preserves all unchanged sections on slim SSE delta frames", () => {
  const { Store } = loadStoreModule();
  const full = {
    router: { alive: true, status: "idle" },
    pinned: ["e1001"],
    pinned_topics: ["Topic-1"],
    workers: [
      { name: "wk-1", label: "Worker 1", status: "working", topic: "Topic-1" },
      { name: "wk-2", label: "Worker 2", status: "idle", topic: "Topic-2" },
    ],
    entries: [
      { id: "e1001", role: "user", text: "hi", topic: "Topic-1", at: "2026-12-28T08:00:00Z" },
    ],
    topics: Array.from({ length: 28 }, (_, i) => makeTopic(i + 1)),
    threads: [{ id: "chat:main" }],
    ended_worker_index: [{ name: "wk-old", topic: "Topic-3", ended_at: "2026-12-28T07:00:00Z" }],
  };

  const slimDelta = {
    router: { alive: true, status: "working" },
    pinned_topics: ["Topic-1"],
    pinned_unchanged: true,
    workers_unchanged: true,
    entries_unchanged: true,
    topics_unchanged: true,
    threads_unchanged: true,
    ended_worker_index_unchanged: true,
  };

  const meta = {};
  const merged = Store.mergeSuperSnapshot(full, slimDelta, meta);
  assert.equal(meta.needsFullResync, false);
  assert.equal(merged.router.status, "working");
  assert.equal(merged.topics.length, 28);
  assert.equal(merged.workers.length, 2);
  assert.equal(merged.entries.length, 1);
  assert.equal(merged.pinned.length, 1);
  assert.equal(merged.threads.length, 1);
  assert.equal(merged.ended_worker_index.length, 1);
  assert.equal("topics_unchanged" in merged, false);
  assert.equal("workers_unchanged" in merged, false);
  assert.equal("entries_unchanged" in merged, false);
  assert.equal("pinned_unchanged" in merged, false);
  assert.equal("threads_unchanged" in merged, false);
  assert.equal("ended_worker_index_unchanged" in merged, false);
});

test("mergeSuperSnapshot applies topics_patch (by root_id and topic fallback) and workers_patch in place", () => {
  const { Store } = loadStoreModule();
  const prev = {
    topics: [
      makeTopic(1, { preview: "old-1" }),
      makeTopic(2, { preview: "old-2", root_id: "" }),
      makeTopic(3, { preview: "old-3" }),
    ],
    workers: [
      { name: "wk-1", status: "working", note: "step 1", topic: "Topic-1" },
      { name: "wk-2", status: "idle", note: "done", topic: "Topic-2" },
    ],
    entries: [{ id: "e1", role: "user", text: "hello", topic: "Topic-1", at: "2026-12-28T08:00:00Z" }],
  };

  const delta = {
    entries_unchanged: true,
    topics_unchanged: true,
    topics_patch: [
      makeTopic(1, { preview: "updated-1", router_busy: true }),
      { topic: "Topic-2", title: "Topic-2", preview: "updated-2-by-name" },
      makeTopic(99, { preview: "newly-patched" }),
    ],
    workers_unchanged: true,
    workers_patch: [
      { name: "wk-1", status: "idle", note: "finished", topic: "Topic-1" },
    ],
  };

  const meta = {};
  const merged = Store.mergeSuperSnapshot(prev, delta, meta);
  assert.equal(meta.needsFullResync, false);
  assert.equal(merged.topics.length, 4);
  assert.equal(merged.topics[0].preview, "updated-1");
  assert.equal(merged.topics[0].router_busy, true);
  assert.equal(merged.topics[1].preview, "updated-2-by-name");
  assert.equal(merged.topics[2].preview, "old-3");
  assert.equal(merged.topics[3].topic, "Topic-99");
  assert.equal(merged.workers.length, 2);
  assert.equal(merged.workers[0].status, "idle");
  assert.equal(merged.workers[0].note, "finished");
  assert.equal(merged.workers[1].name, "wk-2");
  assert.equal("topics_patch" in merged, false);
  assert.equal("workers_patch" in merged, false);
  // Original prev snapshot must not be mutated
  assert.equal(prev.topics[0].preview, "old-1");
  assert.equal(prev.workers[0].status, "working");
});

test("mergeSuperSnapshot flags needsFullResync when incremental delta arrives without base arrays", () => {
  const { Store } = loadStoreModule();
  const meta = {};
  const merged = Store.mergeSuperSnapshot(null, {
    router: { alive: true, status: "idle" },
    topics_unchanged: true,
    workers_unchanged: true,
  }, meta);
  assert.equal(meta.needsFullResync, true);
  assert.equal(Array.isArray(merged.topics), true);
  assert.equal(merged.topics.length, 0);
  assert.equal(Array.isArray(merged.workers), true);
  assert.equal(merged.workers.length, 0);
});

test("createLiveStore SSE regression: incremental super deltas never drop meadow topics or Today counts", async () => {
  const esInstances = [];
  class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.handlers = new Map();
      this.closed = false;
      esInstances.push(this);
    }
    addEventListener(type, fn) {
      if (!this.handlers.has(type)) this.handlers.set(type, []);
      this.handlers.get(type).push(fn);
    }
    emit(type, payload) {
      const fns = this.handlers.get(type) || [];
      const ev = payload === undefined ? {} : { data: typeof payload === "string" ? payload : JSON.stringify(payload) };
      for (const fn of fns) fn(ev);
    }
    close() {
      this.closed = true;
    }
  }

  let fetchSuperCalls = 0;
  let allTopicsMalformed = false;
  const fullTopics = Array.from({ length: 30 }, (_, i) => makeTopic(i + 1, {
    topic: `Topic-${i + 1}`,
    title: `Topic-${i + 1}`,
    latest_at: "2026-12-28T08:30:00Z",
    router_busy: i < 2,
  }));
  const fullSuper = {
    router: { alive: true, status: "working" },
    pinned: [],
    pinned_topics: [],
    workers: [
      { name: "wk-1", label: "Worker 1", status: "working", topic: "Topic-1" },
    ],
    entries: fullTopics.map((t, i) => ({
      id: `e${3000 + i}`,
      role: "collie",
      text: `msg ${i}`,
      topic: t.topic,
      at: "2026-12-28T08:30:00Z",
    })),
    topics: fullTopics,
    threads: [{ id: "chat:main" }],
    ended_worker_index: [],
  };

  const fakeFetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/api/super")) {
      fetchSuperCalls += 1;
      return { ok: true, status: 200, headers: { get: () => "" }, json: async () => fullSuper };
    }
    if (u.includes("/api/super/topics")) {
      if (allTopicsMalformed) {
        return { ok: true, status: 200, headers: { get: () => "" }, json: async () => ({ error: "transient" }) };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => "" },
        json: async () => ({ topics: fullTopics.map((t) => ({ topic: t.topic, latest_at: t.latest_at, entry_count: 2 })) }),
      };
    }
    if (u.includes("/api/super/today")) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => "" },
        json: async () => ({ date: "2026-12-28", recent: fullTopics.slice(0, 15).map((t) => ({ topic: t.topic, root_id: t.root_id })), done: [] }),
      };
    }
    return { ok: true, status: 200, headers: { get: () => "" }, json: async () => ({}) };
  };

  const storage = makeMemoryStorage({
    "collie.pasture.manualMeadowTopics": JSON.stringify(fullTopics.map((t) => t.topic)),
    "collie.pasture.autoPenIdleMs": "0",
  });
  const { Store } = loadStoreModule({
    EventSource: FakeEventSource,
    fetch: fakeFetch,
    localStorage: storage,
  });

  const store = Store.createLiveStore({
    storage,
    now: () => Date.parse("2026-12-28T09:00:00Z"),
  });
  let lastState = null;
  store.subscribe(({ state }) => { lastState = state; });
  try {
    await store.start();
    const es = esInstances[0];
    assert.ok(es, "EventSource created");

    // 1. Initial full SSE frame
    es.emit("super", fullSuper);
    let model = store.getModel();
    assert.equal(model.meadowTopics.length, 30);
    assert.equal(model.zoneSummary.all.count, 30);
    assert.equal(model.zoneSummary.today.count, 30);

    // 2. Subsequent slim SSE frame with *_unchanged: true (the exact trigger of the reported bug!)
    es.emit("super", {
      router: { alive: true, status: "idle" },
      pinned_topics: [],
      pinned_unchanged: true,
      workers_unchanged: true,
      entries_unchanged: true,
      topics_unchanged: true,
      threads_unchanged: true,
      ended_worker_index_unchanged: true,
    });
    model = store.getModel();
    assert.equal(model.meadowTopics.length, 30, "slim delta frame must not drop topics");
    assert.equal(model.zoneSummary.all.count, 30);
    assert.equal(model.zoneSummary.today.count, 30);
    assert.equal(model.router.status, "idle");

    // 3. Incremental topics_patch + workers_patch frame
    es.emit("super", {
      router: { alive: true, status: "idle" },
      pinned_topics: [],
      pinned_unchanged: true,
      entries_unchanged: true,
      threads_unchanged: true,
      ended_worker_index_unchanged: true,
      topics_unchanged: true,
      topics_patch: [makeTopic(5, { preview: "Patched live preview", router_busy: true, latest_at: "2026-12-28T08:55:00Z" })],
      workers_unchanged: true,
      workers_patch: [{ name: "wk-1", label: "Worker 1", status: "idle", topic: "Topic-1" }],
    });
    model = store.getModel();
    assert.equal(model.meadowTopics.length, 30, "topics_patch frame must retain all 30 topics");
    const t5 = model.meadowTopics.find((t) => t.key === "Topic-5");
    assert.ok(t5);
    assert.equal(t5.preview, "Patched live preview");
    assert.equal(t5.state, "working");

    // 4. Malformed /api/super/topics response must not wipe existing allTopicsSnap
    await store.loadAllTopics(true);
    allTopicsMalformed = true;
    await store.loadAllTopics(true);
    assert.equal(lastState.allTopicsSnap.topics.length, 30);
  } finally {
    store.stop();
  }

  // 5. Missing base array triggers automatic /api/super full resync
  const store2 = Store.createLiveStore({
    storage: makeMemoryStorage({ "collie.pasture.autoPenIdleMs": "0" }),
    now: () => Date.parse("2026-12-28T09:00:00Z"),
  });
  let lastState2 = null;
  store2.subscribe(({ state }) => { lastState2 = state; });
  try {
    await store2.start();
    const es2 = esInstances[1];
    es2.emit("super", {
      router: { alive: true, status: "idle" },
      topics_unchanged: true,
      workers_unchanged: true,
      entries_unchanged: true,
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fetchSuperCalls, 1, "delta without base snapshot triggers one-shot /api/super resync");
    assert.equal(lastState2.superSnap.topics.length, 30);
  } finally {
    store2.stop();
  }
});

test("regression: omitted topics, sticky incomplete delta poison, and autoPenIdleMs=0 never truncate all-topics down to ~5", () => {
  const { Store } = loadStoreModule();
  const nowMs = Date.parse("2026-12-30T10:00:00Z");

  // 1. Omitted topics without topics_unchanged (e.g. Hub handover / warm-up frame) must NEVER wipe prev.topics
  const full30 = {
    chat_revision: 50,
    router: { alive: true, status: "working" },
    pinned: [],
    pinned_topics: [],
    workers: [{ name: "wk-1", label: "Agent 1", status: "working", topic: "Topic-1" }],
    entries: [{ id: "e500", role: "collie", topic: "Topic-1", text: "ok", at: "2026-12-30T09:50:00Z" }],
    topics: Array.from({ length: 30 }, (_, i) => makeTopic(i + 1, { latest_at: "2026-12-30T09:30:00Z" })),
    threads: [{ id: "chat:main" }],
    ended_worker_index: [],
  };
  const metaOmit = {};
  const afterOmit = Store.mergeSuperSnapshot(full30, {
    chat_revision: 51,
    router: { alive: true, status: "idle" },
    // Notice: topics omitted WITHOUT topics_unchanged: true!
    workers_unchanged: true,
    entries_unchanged: true,
    pinned_unchanged: true,
  }, metaOmit);
  assert.equal(afterOmit.topics.length, 30, "omitted topics frame must preserve previous 30 topics");
  assert.equal(metaOmit.needsFullResync, true, "omitted topics frame must request full /api/super resync");

  // 2. Empty topics: [] on a delta frame (*_unchanged present) must NEVER wipe populated prev.topics
  const metaEmptyDelta = {};
  const afterEmptyDelta = Store.mergeSuperSnapshot(full30, {
    chat_revision: 52,
    router: { alive: true, status: "idle" },
    topics: [],
    workers_unchanged: true,
    entries_unchanged: true,
  }, metaEmptyDelta);
  assert.equal(afterEmptyDelta.topics.length, 30, "spurious empty topics on delta frame must preserve previous 30 topics");
  assert.equal(metaEmptyDelta.needsFullResync, true);

  // 3. Sticky incomplete poison: delta-before-base followed by second delta MUST keep needsFullResync=true until full topics arrive
  const meta1 = {};
  const inc1 = Store.mergeSuperSnapshot(null, {
    router: { alive: true, status: "idle" },
    topics_unchanged: true,
    topics_patch: [makeTopic(1, { latest_at: "2026-12-30T09:50:00Z" })],
  }, meta1);
  assert.equal(meta1.needsFullResync, true);
  assert.equal(inc1.topics.length, 1);

  const meta2 = {};
  const inc2 = Store.mergeSuperSnapshot(inc1, {
    router: { alive: true, status: "idle" },
    topics_unchanged: true,
  }, meta2);
  assert.equal(meta2.needsFullResync, true, "subsequent delta on incomplete base must STILL request full resync (no Array.isArray([]) trap)");

  const meta3 = {};
  const healed = Store.mergeSuperSnapshot(inc2, full30, meta3);
  assert.equal(meta3.needsFullResync, false, "genuine full topics snapshot clears incomplete flag");
  assert.equal(healed.topics.length, 30);

  // 4. Stale lower chat_revision must not overwrite newer complete snapshot
  const stale = Store.mergeSuperSnapshot(full30, {
    chat_revision: 40,
    router: { alive: true, status: "idle" },
    topics: full30.topics.slice(0, 5),
  });
  assert.equal(stale.topics.length, 30, "older chat_revision snapshot must be ignored");

  // 5. autoPenIdleMs=0 (不自动) must NOT truncate initial idle topics to 6, and pinned/unread/review topics are protected from auto-pen
  const modelNoAuto = Store.computePastureModel({
    superSnap: full30,
    autoPenIdleMs: 0,
    nowMs,
  });
  assert.equal(modelNoAuto.meadowTopics.length, 30, "autoPenIdleMs=0 must keep all 30 topics in 全部 without 6-topic cap");
  assert.equal(modelNoAuto.zoneSummary.all.count, 30);

  const oldIso = new Date(nowMs - 48 * 3600_000).toISOString();
  const protectedSnap = {
    router: { alive: true, status: "idle" },
    pinned_topics: ["PinnedOld"],
    topics: [
      makeTopic(1, { topic: "PinnedOld", title: "PinnedOld", pinned: true, latest_at: oldIso }),
      makeTopic(2, { topic: "UnreadOld", title: "UnreadOld", unread: true, latest_at: oldIso }),
      makeTopic(3, { topic: "CheckOld", title: "CheckOld", latest_at: oldIso }),
      makeTopic(4, { topic: "PlainOld", title: "PlainOld", latest_at: oldIso }),
    ],
    pending: [
      { id: "chk-1", kind: "check", summary: "待核对", topic: "CheckOld" },
    ],
    entries: [
      { id: "e2", role: "collie", topic: "UnreadOld", text: "新回复", at: oldIso },
      { id: "chk-1", role: "collie", topic: "CheckOld", text: "待核对", at: oldIso },
    ],
    topic_read_floor: "e1",
    topic_read_cursors: {},
  };
  const modelProt = Store.computePastureModel({
    superSnap: protectedSnap,
    autoPenIdleMs: 6 * 3600_000,
    nowMs,
  });
  const meadowKeys = new Set(modelProt.meadowTopics.map((t) => t.key));
  assert.equal(meadowKeys.has("UnreadOld"), true, "unread topic must stay on meadow even past autoPenIdleMs");
  assert.equal(meadowKeys.has("CheckOld"), true, "open check-card topic must stay on meadow even past autoPenIdleMs");
  assert.equal(meadowKeys.has("PlainOld"), false, "plain 48h-old read idle topic still archives to 羊圈");
  assert.equal(modelProt.allPens.length, 4, "all 4 /api/super topics remain accounted for across meadow + barn");
});

test("promoted archive topics also receive Today metadata (isToday)", () => {
  const { Store } = loadStoreModule();
  const nowMs = Date.parse("2026-12-28T09:00:00Z");
  const model = Store.computePastureModel({
    superSnap: { topics: [], workers: [], entries: [] },
    allTopicsSnap: {
      topics: [
        { topic: "PromotedToday", latest_at: "2026-12-28T08:10:00Z", entry_count: 3 },
      ],
    },
    manualMeadowTopics: new Set(["PromotedToday"]),
    nowMs,
  });
  const tp = model.meadowTopics.find((t) => t.key === "PromotedToday");
  assert.ok(tp, "archive topic in manualMeadowTopics is promoted");
  assert.equal(tp.isToday, true, "promoted archive topic active today is tagged isToday=true");
  assert.equal(model.zoneSummary.today.count, 1);
});

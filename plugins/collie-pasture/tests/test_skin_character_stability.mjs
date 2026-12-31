import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function loadScript(relPath, sandbox) {
  const full = path.join(ROOT, relPath);
  const code = fs.readFileSync(full, "utf8");
  vm.runInContext(code, sandbox, { filename: relPath });
}

function createSpritesSandbox() {
  const sandbox = {
    console,
    Math,
    Date,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    JSON,
    Infinity,
    setTimeout,
    clearTimeout,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  loadScript("static/sprites.js", sandbox);
  return sandbox.ColliePastureSprites;
}

function createStoreSandbox() {
  const sandbox = {
    console,
    Math,
    Date,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    JSON,
    Infinity,
    setTimeout,
    clearTimeout,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  loadScript("static/store.js", sandbox);
  return sandbox.ColliePastureStore;
}

function makeLolSkin(id = "lol-mock", count = 10) {
  const names = [
    "garen", "rammus", "teemo", "ahri", "yasuo",
    "lux", "ezreal", "lee-sin", "jinx", "thresh",
    "zed", "vayne", "orianna", "braum", "lulu", "gnar",
  ];
  const characters = Array.from({ length: count }, (_, i) => {
    const cid = names[i] || `champ-${i}`;
    return {
      id: cid,
      name: cid,
      sprite: `./skins/${id}/${cid}.webp`,
    };
  });
  return {
    id,
    name: `Mock ${id}`,
    sheep: { characters },
  };
}

test("1. Multi-character skin keeps 100% stable character IDs across All -> 2-topic zone -> Empty zone -> Zen -> Mini-game -> All -> New topics", () => {
  const sprites = createSpritesSandbox();
  sprites.registerExternalSkins([makeLolSkin("lol-test", 10)]);

  try {
    sprites.resetSkinSheepCharacterAssignments("lol-test");
    const all16 = Array.from({ length: 16 }, (_, i) => `topic:lol-${String(i + 1).padStart(2, "0")}`);

    // Step 1: Full view ("全部") with 16 topics (> 10 characters -> balanced 1-2 per char)
    const mAll = sprites.syncSkinSheepCharacters("lol-test", all16);
    assert.equal(mAll.size, 16);
    const baseline = new Map(Array.from(mAll.entries()).map(([k, ch]) => [k, ch.id]));

    const counts = new Map();
    for (const cid of baseline.values()) counts.set(cid, (counts.get(cid) || 0) + 1);
    assert.equal(counts.size, 10, "All 10 characters should be utilized when 16 topics are active");
    assert.equal(Math.min(...counts.values()), 1);
    assert.equal(Math.max(...counts.values()), 2);

    const assertNoDrift = (stage, subsetKeys) => {
      for (const k of subsetKeys) {
        const ch = sprites.resolveSkinSheepCharacter("lol-test", k);
        assert.equal(ch.id, baseline.get(k), `[${stage}] topic "${k}" drifted from "${baseline.get(k)}" to "${ch.id}"`);
      }
    };

    // Step 2: Switch to a 2-topic pasture zone (previously triggered targetMax=1 eviction & wiped other 14 topics!)
    const zone2 = [all16[1], all16[9]];
    const mZone2 = sprites.syncSkinSheepCharacters("lol-test", zone2);
    assert.equal(mZone2.size, 2);
    for (const k of zone2) {
      assert.equal(mZone2.get(k).id, baseline.get(k), `Zone2 topic ${k} must not change`);
    }
    assertNoDrift("after-zone2", all16);

    // Step 3: Switch to an empty zone (0 topics) -> must NOT clear existing assignments
    const mEmpty = sprites.syncSkinSheepCharacters("lol-test", []);
    assert.equal(mEmpty.size, 0);
    assertNoDrift("after-empty-zone", all16);

    // Step 4: Switch to Zen mode (3 focused topics)
    const zen3 = [all16[0], all16[5], all16[12]];
    const mZen = sprites.syncSkinSheepCharacters("lol-test", zen3);
    for (const k of zen3) {
      assert.equal(mZen.get(k).id, baseline.get(k), `Zen topic ${k} must not change`);
    }
    assertNoDrift("after-zen", all16);

    // Step 5: Mini-game subset sync (4 topics)
    const game4 = [all16[2], all16[6], all16[11], all16[15]];
    sprites.syncSkinSheepCharacters("lol-test", game4);
    assertNoDrift("after-minigame", all16);

    // Step 6: Switch back to "全部" (all 16 topics)
    const mBackAll = sprites.syncSkinSheepCharacters("lol-test", all16);
    for (const k of all16) {
      assert.equal(mBackAll.get(k).id, baseline.get(k), `Back-to-all topic ${k} must keep original character`);
    }

    // Step 7: Add 4 new topics (total 20) -> all 16 existing topics keep their exact character IDs
    const withNew20 = [...all16, "topic:new-1", "topic:new-2", "topic:new-3", "topic:new-4"];
    const mWithNew = sprites.syncSkinSheepCharacters("lol-test", withNew20);
    assert.equal(mWithNew.size, 20);
    for (const k of all16) {
      assert.equal(mWithNew.get(k).id, baseline.get(k), `Existing topic ${k} must not drift when new topics are added`);
    }
    for (const nk of ["topic:new-1", "topic:new-2", "topic:new-3", "topic:new-4"]) {
      const assigned = mWithNew.get(nk);
      assert.ok(assigned && assigned.id, `New topic ${nk} must receive a valid character`);
      assert.equal(sprites.resolveSkinSheepCharacter("lol-test", nk).id, assigned.id);
    }
  } finally {
    sprites.unregisterExternalSkins();
  }
});

test("2. Skin isolation and LRU cap (512) keep per-skin mappings isolated and bounded", () => {
  const sprites = createSpritesSandbox();
  sprites.registerExternalSkins([
    makeLolSkin("lol-a", 12),
    makeLolSkin("lol-b", 12),
  ]);

  try {
    sprites.resetSkinSheepCharacterAssignments();
    const keys = Array.from({ length: 12 }, (_, i) => `topic:iso-${i}`);
    const mA = sprites.syncSkinSheepCharacters("lol-a", keys);
    const mB = sprites.syncSkinSheepCharacters("lol-b", keys);

    // Syncing a subset on lol-b never affects lol-a
    sprites.syncSkinSheepCharacters("lol-b", [keys[0]]);
    for (const k of keys) {
      assert.equal(sprites.resolveSkinSheepCharacter("lol-a", k).id, mA.get(k).id);
      assert.equal(sprites.resolveSkinSheepCharacter("lol-b", k).id, mB.get(k).id);
    }

    // LRU cap: feed 600 distinct topics -> stays stable for recently accessed topics without unbounded growth
    const recentKey = "topic:iso-0";
    const pinnedId = mA.get(recentKey).id;
    for (let i = 0; i < 600; i++) {
      if (i % 100 === 0) {
        // Touch recentKey periodically so LRU retains it
        assert.equal(sprites.resolveSkinSheepCharacter("lol-a", recentKey).id, pinnedId);
      }
      sprites.resolveSkinSheepCharacter("lol-a", `topic:ephemeral-${i}`);
    }
    assert.equal(sprites.resolveSkinSheepCharacter("lol-a", recentKey).id, pinnedId, "Frequently accessed topic must stay pinned in LRU cache");
  } finally {
    sprites.unregisterExternalSkins();
  }
});

test("3. renderer.js collects unfiltered model topic keys for syncSkinSheepCharacters in setSkin and setData", () => {
  const src = fs.readFileSync(path.join(ROOT, "static/renderer.js"), "utf8");
  assert.match(src, /function collectSkinSyncTopicKeys\(/, "renderer.js must define collectSkinSyncTopicKeys helper");
  assert.match(src, /addList\(model\.allPens\)/, "collectSkinSyncTopicKeys must include unfiltered model.allPens");
  assert.match(src, /addList\(model\.meadowTopics\)/, "collectSkinSyncTopicKeys must include unfiltered model.meadowTopics");
  assert.doesNotMatch(
    src,
    /syncSkinSheepCharacters\(skinId,\s*layout\.sheepNodes\.map/,
    "setSkin must not sync only filtered layout.sheepNodes"
  );
  assert.doesNotMatch(
    src,
    /syncSkinSheepCharacters\(skinId,\s*Array\.from\(liveKeys\)\)/,
    "setData must not sync only filtered liveKeys"
  );
});

test("4. store.js auto-zoning stays stable when drawer hydrates topic entries", () => {
  const Store = createStoreSandbox();
  const Zones = Store.Zones;
  Zones.resetAutoZoneLocks();
  const zones = Zones.cloneDefaultZones();

  // Topic before opening drawer: has stable preview, empty entries
  const beforeDrawer = {
    key: "topic:drawer-check",
    title: "每日同步与计划",
    preview: "汇总今日晨报和周报进度",
    latestSummary: "汇总今日晨报和周报进度",
    entries: [],
  };
  const clsBefore = Zones.classifyTopic(beforeDrawer, zones);
  assert.equal(clsBefore.zoneId, "misc");

  // After opening drawer: entries hydrated with unrelated keywords (e.g. mentions "cuda" / "oom" / "告警")
  const afterDrawer = {
    ...beforeDrawer,
    latestSummary: "刚才顺便看了下线上告警 OOM 和 CUDA 训练日志",
    entries: [
      { id: "e1", role: "user", text: "顺便问下线上告警 OOM 怎么排查" },
      { id: "e2", role: "collie", text: "可以先看事故故障回滚和监控告警" },
    ],
  };
  const clsAfter = Zones.classifyTopic(afterDrawer, zones);
  assert.equal(clsAfter.zoneId, clsBefore.zoneId, "Hydrating drawer entries must not cause topic to jump to another pasture zone");
});

test("5. store.js sticky auto-zone lock: locks on first non-fallback hit, upgrades once from misc, respects title/rule/manual changes & persists across reload", () => {
  const Store = createStoreSandbox();
  const Zones = Store.Zones;
  Zones.resetAutoZoneLocks();
  const zones = Zones.cloneDefaultZones();

  // 5a. First hit on non-fallback zone ("ops") locks even when later preview/workers shift to "dev"
  const t1 = {
    key: "topic:sticky-ops",
    title: "任务跟进 #99",
    preview: "排查线上告警与故障止血",
    entries: [],
  };
  const firstHit = Zones.classifyTopicAuto(t1, zones);
  assert.equal(firstHit.zoneId, "ops");
  assert.equal(firstHit.isAutoLocked, true);

  // New message shifts preview & workers strongly toward "dev", title unchanged -> MUST stay locked in "ops"!
  const afterNewMsg = {
    ...t1,
    preview: "已完成 CUDA 模型训练优化与 PR 代码重构",
    agents: [{ name: "w-dev", label: "vlm-training-worker" }],
    entries: [{ id: "e1", role: "collie", text: "TensorRT 推理算子吞吐提升 2x" }],
  };
  const secondHit = Zones.classifyTopicAuto(afterNewMsg, zones);
  assert.equal(secondHit.zoneId, "ops", "Locked non-fallback topic must not drift to another zone when title is unchanged");
  assert.equal(secondHit.isAutoLocked, true);

  // 5b. Title change invalidates lock and reclassifies cleanly
  const renamedTopic = {
    ...afterNewMsg,
    title: "CUDA 模型训练专项",
  };
  const afterRename = Zones.classifyTopicAuto(renamedTopic, zones);
  assert.equal(afterRename.zoneId, "dev", "Changing topic title must invalidate sticky lock and reclassify");

  // 5c. Fallback zone ("misc") is NOT locked -> allows a one-time upgrade when explicit signal arrives, then locks!
  const tMisc = {
    key: "topic:upgrade-once",
    title: "随手记 #7",
    preview: "下午一起喝咖啡聊下周末安排",
  };
  const miscHit = Zones.classifyTopicAuto(tMisc, zones);
  assert.equal(miscHit.zoneId, "misc");
  assert.equal(miscHit.isAutoLocked, false);

  // Clear signal arrives -> upgrades once from misc to "ops" and locks!
  const upgraded = Zones.classifyTopicAuto({
    ...tMisc,
    preview: "线上告警 OOM 需要立即切流止血",
  }, zones);
  assert.equal(upgraded.zoneId, "ops", "Topic in fallback misc must be allowed to upgrade once when explicit signal appears");
  assert.equal(upgraded.isAutoLocked, true);

  // Subsequent unrelated message -> stays locked in "ops" (no second jump!)
  const afterUpgradeMsg = Zones.classifyTopicAuto({
    ...tMisc,
    preview: "顺手整理一下 MCP 插件工作流脚本和晨报",
  }, zones);
  assert.equal(afterUpgradeMsg.zoneId, "ops", "After upgrading from misc to ops, topic must stay locked in ops");

  // 5d. LiveStore persistence across reload + manual override + custom rule change invalidation
  const mem = new Map();
  const storage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { mem.set(k, String(v)); },
    removeItem: (k) => { mem.delete(k); },
  };
  const now = Date.now();
  const live1 = Store.createLiveStore({ storage, now: () => now });
  live1.state.superSnap = {
    topics: [
      { topic: "专项跟进 #101", latest_at: new Date(now - 10_000).toISOString(), preview: "线上告警排查与限流检查" },
    ],
    workers: [],
    pending: [],
    entries: [],
  };
  live1.recompute("init");
  assert.equal(live1.getModel().meadowTopics[0].zoneId, "ops");
  assert.ok(storage.getItem(Zones.STORAGE_AUTO_ZONE_LOCKS), "Sticky auto-zone lock must persist to storage");

  // Simulate page reload with new liveStore instance & updated preview pointing to "dev"
  const live2 = Store.createLiveStore({ storage, now: () => now + 5_000 });
  live2.state.superSnap = {
    topics: [
      { topic: "专项跟进 #101", latest_at: new Date(now - 5_000).toISOString(), preview: "已完成 CUDA VLM 模型推理优化与 PR 合入" },
    ],
    workers: [],
    pending: [],
    entries: [],
  };
  live2.recompute("reload");
  assert.equal(live2.getModel().meadowTopics[0].zoneId, "ops", "Persisted sticky lock must survive page reload and prevent drift");

  // Manual override takes immediate priority over sticky lock
  live2.setTopicZoneOverride("专项跟进 #101", "tools");
  assert.equal(live2.getModel().meadowTopics[0].zoneId, "tools");
  assert.equal(live2.getModel().meadowTopics[0].zoneManual, true);

  // Clearing manual override restores sticky auto-zone ("ops")
  live2.setTopicZoneOverride("专项跟进 #101", null);
  assert.equal(live2.getModel().meadowTopics[0].zoneId, "ops");

  // Updating custom zone rules clears sticky locks so new rules take effect immediately
  const customRules = Zones.cloneDefaultZones().map((z) => (
    z.id === "dev" ? { ...z, keywords: [...z.keywords, "专项跟进"] } : z
  ));
  live2.setZoneRules(customRules);
  assert.equal(live2.getModel().meadowTopics[0].zoneId, "dev", "Editing custom zone rules must invalidate sticky locks and re-evaluate immediately");
});

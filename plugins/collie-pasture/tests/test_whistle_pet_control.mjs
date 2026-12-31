import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const storeMod = require("../static/store.js");
const sprites = require("../static/sprites.js");
const creatures = require("../static/creatures.js");
const drawer = require("../static/drawer.js");

function makeMockDom() {
  class MockNode {
    constructor(tag) {
      this.tagName = String(tag || "DIV").toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.attrs = new Map();
      this.dataset = {};
      this.style = {};
      this._classSet = new Set();
      this._listeners = new Map();
      this._text = "";
      this.value = "";
      this.type = "";
      this.title = "";
      this.src = "";
      this.alt = "";
      this.id = "";
      this.tabIndex = 0;
      this.scrollTop = 0;
      this.scrollHeight = 100;
      this.clientHeight = 100;
    }
    get className() {
      return [...this._classSet].join(" ");
    }
    set className(val) {
      this._classSet = new Set(String(val || "").split(/\s+/).filter(Boolean));
    }
    get classList() {
      const self = this;
      return {
        add(...cs) { cs.forEach((c) => c && self._classSet.add(c)); },
        remove(...cs) { cs.forEach((c) => self._classSet.delete(c)); },
        toggle(c, force) {
          const on = force === undefined ? !self._classSet.has(c) : Boolean(force);
          if (on) self._classSet.add(c);
          else self._classSet.delete(c);
          return on;
        },
        contains(c) { return self._classSet.has(c); },
      };
    }
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this._text + this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("");
    }
    set textContent(val) {
      this.children = [];
      this._text = String(val ?? "");
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    removeAttribute(k) { this.attrs.delete(k); }
    appendChild(child) {
      if (child && typeof child === "object") child.parentNode = this;
      this.children.push(child);
      return child;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n === null || n === undefined) continue;
        if (typeof n === "string") {
          const t = new MockNode("#text");
          t._text = n;
          this.appendChild(t);
        } else {
          this.appendChild(n);
        }
      }
    }
    replaceChildren(...nodes) {
      this.children = [];
      this._text = "";
      this.append(...nodes);
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const list = this._listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
    dispatchEvent(ev) {
      const e = ev && typeof ev === "object" ? ev : { type: String(ev) };
      if (!e.preventDefault) e.preventDefault = () => {};
      if (!e.stopPropagation) e.stopPropagation = () => {};
      const list = this._listeners.get(e.type) || [];
      for (const fn of list) fn(e);
    }
    click() {
      this.dispatchEvent({ type: "click", isTrusted: true });
    }
    focus() {}
    blur() {}
    contains(target) {
      if (target === this) return true;
      for (const c of this.children) {
        if (c && typeof c.contains === "function" && c.contains(target)) return true;
      }
      return false;
    }
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 420, height: 480, right: 420, bottom: 480 };
    }
    querySelectorAll(sel) {
      const out = [];
      const match = (n) => {
        if (!n || typeof n !== "object") return false;
        if (sel.startsWith(".")) return n._classSet && n._classSet.has(sel.slice(1));
        if (sel.startsWith("[data-pet-control]")) return Boolean(n.dataset && n.dataset.petControl);
        return n.tagName === sel.toUpperCase();
      };
      const walk = (node) => {
        for (const c of node.children || []) {
          if (match(c)) out.push(c);
          if (c && c.children) walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
  }

  const doc = {
    createElement: (tag) => new MockNode(tag),
    createElementNS: (_ns, tag) => new MockNode(tag),
    createTextNode: (txt) => {
      const n = new MockNode("#text");
      n._text = String(txt ?? "");
      return n;
    },
    createDocumentFragment: () => new MockNode("#fragment"),
    getElementById: () => null,
    activeElement: null,
    body: new MockNode("body"),
  };
  return { MockNode, doc };
}

test("Whistle pet control mode & topic unit label helpers classify all skin archetypes", () => {
  // Built-in pasture uses native dog coat switcher; shanshui declares 5 ink-wash pet.variants
  assert.equal(drawer.resolveWhistlePetControlMode(sprites.BUILTIN_SKINS.pasture).mode, "coat");
  const shanshuiCtrl = drawer.resolveWhistlePetControlMode(sprites.BUILTIN_SKINS.shanshui);
  assert.equal(shanshuiCtrl.mode, "variants");
  assert.deepEqual(
    shanshuiCtrl.variants.map((v) => v.id),
    ["collie", "crane", "swordsman", "angler", "panda"],
  );
  assert.equal(drawer.resolveWhistlePetControlMode(null).mode, "coat");

  // External custom pet sprites (sheet or single) without pet.variants -> hidden
  const customSheetSkin = sprites.normalizeExternalSkinManifest({
    id: "custom-sheet-hero",
    name: "自定义主角皮肤",
    backdrops: { day: "./skins/custom-sheet-hero/bg.webp" },
    sprites: { "collie-sheet": "./skins/custom-sheet-hero/hero.webp" },
  });
  assert.equal(drawer.resolveWhistlePetControlMode(customSheetSkin).mode, "hidden");

  const customSingleSkin = sprites.normalizeExternalSkinManifest({
    id: "custom-single-hero",
    name: "单图主角皮肤",
    backdrops: { day: "./skins/custom-single-hero/bg.webp" },
    pet: { sheetLayout: "single", sprite: "./skins/custom-single-hero/hero.webp" },
  });
  assert.equal(drawer.resolveWhistlePetControlMode(customSingleSkin).mode, "hidden");

  // External skin with pet.variants -> variants switcher
  const variantsSkin = sprites.normalizeExternalSkinManifest({
    id: "multi-hero-skin",
    name: "多主角皮肤",
    backdrops: { day: "./skins/multi-hero-skin/bg.webp" },
    pet: {
      sheetLayout: "single",
      variants: [
        { id: "hero-a", name: "英雄甲", sprite: "./skins/multi-hero-skin/a.webp" },
        { id: "hero-b", name: "英雄乙", sprite: "./skins/multi-hero-skin/b.webp" },
      ],
    },
  });
  const vc = drawer.resolveWhistlePetControlMode(variantsSkin);
  assert.equal(vc.mode, "variants");
  assert.equal(vc.variants.length, 2);

  // External backdrop-only skin with no custom pet sprite -> keeps coat switcher
  const backdropOnlySkin = sprites.normalizeExternalSkinManifest({
    id: "backdrop-only",
    name: "纯背景皮肤",
    backdrops: { day: "./skins/backdrop-only/bg.webp" },
  });
  assert.equal(drawer.resolveWhistlePetControlMode(backdropOnlySkin).mode, "coat");

  // Topic unit label helper
  assert.deepEqual(drawer.resolveSkinTopicUnitLabel(sprites.BUILTIN_SKINS.pasture), { unit: "话题羊", counter: "只" });
  assert.deepEqual(drawer.resolveSkinTopicUnitLabel({ scene: { labels: { topicUnit: "英雄" } } }), { unit: "英雄", counter: "个" });
  assert.deepEqual(drawer.resolveSkinTopicUnitLabel({ scene: { labels: { sheepLabel: "灵羊" } } }), { unit: "灵羊", counter: "只" });
  assert.deepEqual(drawer.resolveSkinTopicUnitLabel({ scene: { labels: { topicUnit: "修士", topicCounter: "位" } } }), { unit: "修士", counter: "位" });
  assert.deepEqual(drawer.resolveSkinTopicUnitLabel({ sheep: { label: "角色" } }), { unit: "角色", counter: "个" });
});

test("Whistle drawer is minimal single-input & System Settings modal hosts migrated coat/variants switcher and skin unit copy", () => {
  const { MockNode, doc } = makeMockDom();
  const prevDoc = globalThis.document;
  const prevStore = globalThis.ColliePastureStore;
  const prevSprites = globalThis.ColliePastureSprites;
  const prevAppearance = globalThis.ColliePastureAppearance;
  const prevDrawer = globalThis.ColliePastureDrawer;
  const prevSkins = sprites.listSkins().filter((s) => s.source === "external");
  const SettingsMod = require("../static/settings.js");

  const mem = new Map();
  const mockStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { mem.set(k, String(v)); },
    removeItem: (k) => { mem.delete(k); },
  };

  let activeSkin = "pasture";
  let activeCoat = "border-collie";
  let applyLookCalls = 0;
  const toasts = [];
  let customPositions = { t1: { x: 1, y: 2 }, t2: { x: 3, y: 4 }, t3: { x: 5, y: 6 } };

  const fakeModel = {
    router: {
      alive: true,
      status: "done",
      kind: "agy",
      model: "gemini-4-neon-medium",
      contextPct: 48,
      contextUsed: 249400,
      contextWindow: 512000,
      rotateAt: 80,
      fallbackActive: false,
    },
    identity: { name: "Bingo" },
    machines: [{ id: "local", label: "本机", local: true, online: true }],
    allPens: [{ key: "t1", title: "测试话题", state: "idle" }],
    meadowTopics: [{ key: "t1", title: "测试话题", state: "idle" }],
    meadowPens: [],
    barnTopics: [],
    timeline: [],
    recentEntries: [{ id: "e1", role: "collie", text: "测试主线动态" }],
    customSheepPositions: customPositions,
  };

  const fakeStore = {
    getModel: () => fakeModel,
    clearAllCustomSheepPositions: () => {
      fakeModel.customSheepPositions = {};
      return true;
    },
  };

  try {
    globalThis.document = doc;
    globalThis.ColliePastureStore = storeMod;
    globalThis.ColliePastureSprites = sprites;
    globalThis.ColliePastureDrawer = drawer;
    globalThis.ColliePastureAppearance = {
      getSkin: () => activeSkin,
      getState: () => ({ coat: activeCoat, skin: activeSkin, effectiveTheme: "dark" }),
      applyLook: () => { applyLookCalls++; },
    };

    sprites.registerExternalSkins([
      {
        id: "custom-hero-ext",
        name: "仙途道场",
        shortName: "仙途",
        source: "external",
        backdrops: { day: "./skins/custom-hero-ext/bg.webp" },
        sprites: { "collie-sheet": "./skins/custom-hero-ext/hero.webp" },
        scene: { labels: { topicUnit: "道友", topicCounter: "位" } },
      },
      {
        id: "multi-hero-ext",
        name: "峡谷战区",
        shortName: "峡谷",
        source: "external",
        backdrops: { day: "./skins/multi-hero-ext/bg.webp" },
        pet: {
          sheetLayout: "single",
          variants: [
            { id: "hero-alpha", name: "疾风剑客", icon: "⚔", sprite: "./skins/multi-hero-ext/a.webp" },
            { id: "hero-beta", name: "迅捷斥候", icon: "./skins/multi-hero-ext/b-icon.webp", iconType: "image", sprite: "./skins/multi-hero-ext/b.webp" },
          ],
        },
        scene: { labels: { topicUnit: "英雄" } },
      },
      {
        id: "backdrop-only-ext",
        name: "极光草原",
        shortName: "极光",
        source: "external",
        backdrops: { day: "./skins/backdrop-only-ext/bg.webp" },
      },
    ]);

    // A. Whistle drawer itself MUST NOT render coat/variants/reset/tabs/topic-counts/recent-entries
    const root = new MockNode("div");
    const bodyEl = new MockNode("div");
    const footEl = new MockNode("div");
    const d = drawer.createDrawer({
      root,
      arrowEl: new MockNode("div"),
      titleEl: new MockNode("div"),
      subEl: new MockNode("div"),
      extraEl: new MockNode("div"),
      bodyEl,
      footEl,
      widenBtn: new MockNode("button"),
      closeBtn: new MockNode("button"),
      storage: mockStorage,
      store: fakeStore,
      actions: {},
      toast: (msg) => toasts.push(msg),
    });

    activeSkin = "multi-hero-ext";
    d.open("whistle", "router", { anchor: { x: 200, y: 200 } });
    assert.equal(bodyEl.querySelectorAll(".coat-pill").length, 0);
    assert.equal(bodyEl.querySelectorAll(".pet-variant-pill").length, 0);
    assert.equal(bodyEl.querySelectorAll(".tab-btn").length, 0);
    assert.equal(bodyEl.querySelectorAll("details").length, 0);
    assert.equal(bodyEl.textContent.includes("切换主角"), false);
    assert.equal(bodyEl.textContent.includes("切换边牧毛色"), false);
    assert.equal(bodyEl.textContent.includes("重置全部位置"), false);
    assert.equal(bodyEl.textContent.includes("全部话题"), false);
    assert.equal(bodyEl.textContent.includes("最近主线动态"), false);
    assert.ok(bodyEl.querySelector(".whistle-textarea"), "Whistle drawer must keep the single clean input box");
    assert.equal(root.dataset.placement, "bottom-center");

    // B. Migrated pet appearance & layout reset controls now live in System Settings modal
    const settingsRoot = new MockNode("div");
    settingsRoot.ownerDocument = doc;
    const settingsCtx = {
      storage: mockStorage,
      getSkinOptions: () => sprites.listSkins().map((s) => ({ value: s.id, label: s.label || s.id })),
      onSelectCoat: (_ev, cid, clabel) => {
        activeCoat = cid;
        applyLookCalls++;
        toasts.push(`已切换毛色：${clabel}`);
      },
      onSelectPetVariant: (sid, vid) => {
        const matched = sprites.setSelectedPetVariantId(sid, vid, mockStorage);
        applyLookCalls++;
        if (matched) toasts.push(`已切换主角：${matched.name}`);
        return matched;
      },
      getLayoutActionState: () => {
        const cfg = sprites.getSkinConfig(activeSkin);
        const u = drawer.resolveSkinTopicUnitLabel(cfg);
        return {
          customPosCount: Object.keys(fakeModel.customSheepPositions || {}).length,
          meadowCount: fakeModel.meadowTopics.length,
          topicUnit: u.unit,
          topicCounter: u.counter,
        };
      },
      onResetAllPositions: () => {
        const cfg = sprites.getSkinConfig(activeSkin);
        const u = drawer.resolveSkinTopicUnitLabel(cfg);
        fakeStore.clearAllCustomSheepPositions();
        toasts.push(`已恢复全部${u.unit}自动排布`);
      },
    };
    const mgr = SettingsMod.createSettingsManager({ storage: mockStorage, ctx: settingsCtx });
    const modal = SettingsMod.createSettingsModal({ root: settingsRoot, manager: mgr, ctx: settingsCtx });
    modal.open();

    // 1. Native pasture skin: shows 切换边牧毛色 + 6 coat pills + 话题羊 copy
    activeSkin = "pasture";
    modal.sync();
    assert.equal(settingsRoot.querySelector("[data-pet-control]").dataset.petControl, "coat");
    assert.ok(settingsRoot.textContent.includes("切换边牧毛色"));
    assert.equal(settingsRoot.querySelectorAll(".coat-pill").length, 6);
    assert.ok(settingsRoot.textContent.includes("已有 3 只话题羊自定义摆放"));

    // 2. Built-in shanshui skin: declares 5 ink-wash pet.variants -> shows 切换主角 + 5 variant pills
    activeSkin = "shanshui";
    modal.sync();
    assert.equal(settingsRoot.querySelector("[data-pet-control]").dataset.petControl, "variants");
    assert.ok(settingsRoot.textContent.includes("切换主角"));
    const ssPills = settingsRoot.querySelectorAll(".pet-variant-pill");
    assert.equal(ssPills.length, 5);
    assert.deepEqual(
      ssPills.map((p) => p.dataset.variantId),
      ["collie", "crane", "swordsman", "angler", "panda"],
    );
    assert.equal(ssPills[0].classList.contains("active"), true);
    ssPills[1].click();
    assert.equal(sprites.getSelectedPetVariantId("shanshui", mockStorage), "crane");
    assert.equal(ssPills[1].classList.contains("active"), true);
    assert.ok(toasts.some((m) => m.includes("已切换主角：丹顶仙鹤")));
    sprites.setSelectedPetVariantId("shanshui", "collie", mockStorage);

    // 3. External custom-hero skin without pet.variants: hides pet row, keeps custom unit copy in layout action
    activeSkin = "custom-hero-ext";
    modal.sync();
    assert.equal(settingsRoot.querySelector("[data-pet-control]").dataset.petControl, "hidden");
    assert.equal(settingsRoot.querySelectorAll(".coat-pill").length, 0);
    assert.equal(settingsRoot.querySelectorAll(".pet-variant-pill").length, 0);
    assert.ok(settingsRoot.textContent.includes("已有 3 位道友自定义摆放"));

    // 4. External multi-hero skin with pet.variants: shows 切换主角 + variant pills, persists & syncs on click
    activeSkin = "multi-hero-ext";
    modal.sync();
    assert.equal(settingsRoot.querySelector("[data-pet-control]").dataset.petControl, "variants");
    assert.ok(settingsRoot.textContent.includes("切换主角"));
    assert.ok(settingsRoot.textContent.includes("已有 3 个英雄自定义摆放"));
    const vPills = settingsRoot.querySelectorAll(".pet-variant-pill");
    assert.equal(vPills.length, 2);
    assert.equal(vPills[0].classList.contains("active"), true);
    assert.equal(vPills[0].getAttribute("aria-checked"), "true");
    assert.equal(vPills[1].classList.contains("active"), false);
    assert.equal(vPills[1].querySelector("img").src, "./skins/multi-hero-ext/b-icon.webp");

    const prevLookCalls = applyLookCalls;
    vPills[1].click();
    assert.equal(sprites.getSelectedPetVariantId("multi-hero-ext", mockStorage), "hero-beta");
    assert.equal(applyLookCalls, prevLookCalls + 1);
    assert.equal(vPills[0].classList.contains("active"), false);
    assert.equal(vPills[1].classList.contains("active"), true);
    assert.equal(vPills[1].getAttribute("aria-checked"), "true");
    assert.ok(toasts.some((m) => m.includes("已切换主角：迅捷斥候")));

    // 5. External backdrop-only skin without custom pet sprites: still shows 切换边牧毛色
    activeSkin = "backdrop-only-ext";
    modal.sync();
    assert.equal(settingsRoot.querySelector("[data-pet-control]").dataset.petControl, "coat");
    assert.ok(settingsRoot.textContent.includes("切换边牧毛色"));
    assert.equal(settingsRoot.querySelectorAll(".coat-pill").length, 6);

    // Clicking reset all in settings uses skin unit label in toast
    activeSkin = "custom-hero-ext";
    modal.sync();
    const resetBtn = settingsRoot.querySelectorAll("button").find((b) => b.textContent.includes("重置全部位置"));
    assert.ok(resetBtn);
    resetBtn.click();
    assert.ok(toasts.some((m) => m.includes("已恢复全部道友自动排布")));
  } finally {
    sprites.registerExternalSkins(prevSkins);
    globalThis.document = prevDoc;
    globalThis.ColliePastureStore = prevStore;
    globalThis.ColliePastureSprites = prevSprites;
    globalThis.ColliePastureAppearance = prevAppearance;
    globalThis.ColliePastureDrawer = prevDrawer;
  }
});

test("Global themed skin copy, data-driven overhead bubbles, barn archive release persistence & CSS shrink guard", () => {
  const { MockNode, doc } = makeMockDom();
  const prevDoc = globalThis.document;
  const prevStore = globalThis.ColliePastureStore;
  const prevSprites = globalThis.ColliePastureSprites;
  const prevAppearance = globalThis.ColliePastureAppearance;
  const prevSkins = sprites.listSkins().filter((s) => s.source === "external");

  const mem = new Map();
  const mockStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { mem.set(k, String(v)); },
    removeItem: (k) => { mem.delete(k); },
  };

  try {
    globalThis.document = doc;
    globalThis.ColliePastureStore = storeMod;
    globalThis.ColliePastureSprites = sprites;

    sprites.registerExternalSkins([
      {
        id: "xianxia-demo",
        name: "仙途道场",
        shortName: "仙途",
        source: "external",
        audio: { preset: "xianxia" },
        backdrops: { day: "./skins/xianxia-demo/bg.webp" },
        sprites: { "collie-sheet": "./skins/xianxia-demo/hero.webp" },
        scene: {
          labels: {
            barn: "古传送阵",
            postcardBrand: "灵山道场 · 仙途测试",
            siloCard: "藏经仙阁",
            troughCard: "灵泉玉露",
          },
        },
      },
      {
        id: "moba-demo",
        name: "战场测试",
        shortName: "战场",
        source: "external",
        audio: { preset: "moba" },
        backdrops: { day: "./skins/moba-demo/bg.webp" },
        facilities: { pen: { label: "符文传送门" }, scene: { label: "竞技战场" } },
        pet: {
          sheetLayout: "single",
          variants: [
            { id: "storm-blade", name: "御风剑客", sprite: "./skins/moba-demo/a.webp", actionCallout: "驭风前行！" },
          ],
        },
      },
      {
        id: "custom-bubbles-demo",
        name: "自定义台词测试",
        source: "external",
        backdrops: { day: "./skins/custom-bubbles-demo/bg.webp" },
        bubbles: {
          idle: ["自定义闲逛！"],
          rally: ["自定义集合！"],
          hero: ["自定义主角！"],
        },
      },
    ]);

    // 1. getSkinCopy resolves scene/barn/unit from labels, facilities, postcardBrand, and genre presets
    const pastCopy = sprites.getSkinCopy("pasture");
    assert.equal(pastCopy.scene, "草原");
    assert.equal(pastCopy.barn, "羊圈");
    assert.equal(pastCopy.unit, "话题羊");

    const ssCopy = sprites.getSkinCopy("shanshui");
    assert.equal(ssCopy.scene, "山水画卷");
    assert.equal(ssCopy.barn, "竹院");
    assert.equal(ssCopy.unit, "墨客");

    const xxCopy = sprites.getSkinCopy("xianxia-demo");
    assert.equal(xxCopy.scene, "灵山道场");
    assert.equal(xxCopy.barn, "古传送阵");
    assert.equal(xxCopy.unit, "道友");

    const mobaCopy = sprites.getSkinCopy("moba-demo");
    assert.equal(mobaCopy.scene, "竞技战场");
    assert.equal(mobaCopy.barn, "符文传送门");
    assert.equal(mobaCopy.unit, "英雄");

    // 2. Data-driven bubbles: zero 咩/汪/吹哨 leakage on non-pasture skins; variants actionCallout & custom bubbles work
    assert.equal(sprites.getSkinBubble("pasture", "rally", { seed: 0 }), "吹哨集合！");
    assert.equal(sprites.getSkinBubble("xianxia-demo", "rally", { seed: 0 }), "传音召令！");
    assert.equal(sprites.getSkinBubble("xianxia-demo", "idle", { seed: 0 }), "道友请留步");
    assert.equal(sprites.getSkinBubble("moba-demo", "hero", { seed: 0 }), "驭风前行！");
    assert.equal(sprites.getSkinBubble("custom-bubbles-demo", "idle", { seed: 0 }), "自定义闲逛！");
    assert.equal(sprites.getSkinBubble("custom-bubbles-demo", "rally", { seed: 0 }), "自定义集合！");
    assert.equal(sprites.getSkinBubble("custom-bubbles-demo", "hero", { seed: 0 }), "自定义主角！");

    assert.equal(creatures.getWhistleBubbleText("idle", "xianxia-demo", 0).includes("咩"), false);
    assert.equal(creatures.getPettingReaction("sheep", "border-collie", "xianxia-demo", 0).bubble.includes("咩"), false);
    assert.equal(creatures.getPettingReaction("collie", "border-collie", "moba-demo", 0).bubble, "驭风前行！");

    // 3. Barn drawer under xianxia-demo: zero 羊圈/草原, AND 历史归档 items have 放回灵山道场 button
    globalThis.ColliePastureAppearance = {
      getSkin: () => "xianxia-demo",
      getState: () => ({ coat: "border-collie", skin: "xianxia-demo", effectiveTheme: "dark" }),
      applyLook: () => {},
    };

    const releasedCalls = [];
    const barnModel = {
      now: Date.now(),
      counts: { barn: 2, barnAgents: 1, barnRecentTopics: 1, barnArchiveTopics: 1 },
      barnAgents: [],
      barnTopics: [
        { key: "recent-1", title: "近期话题", latestAt: new Date().toISOString(), isArchive: false },
        { key: "archive-1", title: "旧归档话题", latestAt: "2026-01-01T00:00:00Z", entryCount: 12, isArchive: true },
      ],
    };

    const titleEl = new MockNode("div");
    const subEl = new MockNode("div");
    const bodyEl = new MockNode("div");
    const d = drawer.createDrawer({
      root: new MockNode("div"),
      arrowEl: new MockNode("div"),
      titleEl,
      subEl,
      extraEl: new MockNode("div"),
      bodyEl,
      footEl: new MockNode("div"),
      widenBtn: new MockNode("button"),
      closeBtn: new MockNode("button"),
      storage: mockStorage,
      store: {
        getModel: () => barnModel,
        getAutoPenIdleMs: () => 6 * 3600 * 1000,
        getAutoPenUnit: () => "hour",
        setAutoPenIdleMs: (ms) => ms,
      },
      actions: {},
      toast: () => {},
      onReleaseToMeadow: (key, title, meta) => releasedCalls.push({ key, title, meta }),
    });

    d.open("barn", "", { anchor: { x: 200, y: 200 } });
    assert.equal(titleEl.textContent, "古传送阵 · 历史话题与归档");
    assert.ok(subEl.textContent.includes("古传送阵历史话题 2 个"));
    assert.equal(titleEl.textContent.includes("羊圈"), false);
    assert.equal(bodyEl.textContent.includes("羊圈"), false);
    assert.equal(bodyEl.textContent.includes("放回草原"), false);
    const releaseBtns = bodyEl.querySelectorAll(".barn-release-btn");
    assert.equal(releaseBtns.length, 2, "both recent and archive topics must render a release button");
    assert.equal(releaseBtns[0].textContent, "放回灵山道场");
    assert.equal(releaseBtns[1].textContent, "放回灵山道场");
    releaseBtns[1].click();
    assert.equal(releasedCalls.length, 1);
    assert.equal(releasedCalls[0].key, "archive-1");
    assert.equal(releasedCalls[0].meta.isArchive, true);

    // 4. Store persistence: releasing an archive topic promotes it to meadowTopics, survives reload, and sendTopicToPen re-archives it
    const s1 = storeMod.createLiveStore({ storage: mockStorage });
    s1.state.stateSnap = { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] };
    s1.state.superSnap = { router: { alive: true, status: "idle" }, entries: [], workers: [] };
    s1.state.allTopicsSnap = {
      topics: [
        { topic: "archive-1", title: "旧归档话题", latest_at: "2026-01-01T00:00:00Z", entry_count: 12 },
      ],
    };
    s1.recompute("init");
    assert.equal(s1.getModel().meadowTopics.some((p) => p.key === "archive-1"), false);
    assert.equal(s1.getModel().barnTopics.some((p) => p.key === "archive-1"), true);

    s1.releaseTopicToMeadow("archive-1", Date.now(), { key: "archive-1", title: "旧归档话题", entryCount: 12, isArchive: true });
    assert.equal(s1.getModel().meadowTopics.some((p) => p.key === "archive-1"), true);
    assert.equal(s1.getModel().barnTopics.some((p) => p.key === "archive-1"), false);

    // Fresh store instance (simulating page reload) keeps archive-1 on meadow immediately!
    const s2 = storeMod.createLiveStore({ storage: mockStorage });
    s2.state.stateSnap = { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] };
    s2.state.superSnap = { router: { alive: true, status: "idle" }, entries: [], workers: [] };
    s2.recompute("reload");
    assert.equal(s2.getModel().meadowTopics.some((p) => p.key === "archive-1"), true);

    // Dragging/sending back to archive re-archives cleanly
    s2.sendTopicToPen("archive-1");
    s2.state.allTopicsSnap = {
      topics: [
        { topic: "archive-1", title: "旧归档话题", latest_at: "2026-01-01T00:00:00Z", entry_count: 12 },
      ],
    };
    s2.recompute("re-archive");
    assert.equal(s2.getModel().meadowTopics.some((p) => p.key === "archive-1"), false);
    assert.equal(s2.getModel().barnTopics.some((p) => p.key === "archive-1"), true);

    // 5. CSS flex-shrink guard prevents squashed empty capsule bar in barn drawer
    const cssSrc = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../static/style.css"), "utf8");
    const autoBarMatch = cssSrc.match(/\.barn-autopen-bar\s*\{[^}]+\}/);
    assert.ok(autoBarMatch && autoBarMatch[0].includes("flex-shrink: 0"), ".barn-autopen-bar must set flex-shrink: 0");
    const archRowMatch = cssSrc.match(/\.barn-archive-row\s*\{[^}]+\}/);
    assert.ok(archRowMatch && archRowMatch[0].includes("flex-shrink: 0"), ".barn-archive-row must set flex-shrink: 0");
    const spListMatch = cssSrc.match(/\.sp-list\s*\{[^}]+\}/);
    assert.ok(
      spListMatch && spListMatch[0].includes("max-height: min(68vh, 480px)") && spListMatch[0].includes("overflow-y: auto"),
      ".sp-list must cap height and allow vertical scroll"
    );

    // 6. Wiring guard: app.js passes onSelectPetVariant: selectPetVariant into Drawer.createDrawer
    //    and selectPetVariant avoids redundant renderer.setSkin / syncSkinUI after applySkin
    const appSrc = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../static/app.js"), "utf8");
    const createDrawerBlock = appSrc.match(/Drawer\.createDrawer\(\{[\s\S]*?\}\);/);
    assert.ok(createDrawerBlock, "app.js must initialize Drawer.createDrawer");
    assert.ok(
      /onSelectPetVariant\s*:\s*selectPetVariant/.test(createDrawerBlock[0]),
      "Drawer.createDrawer must wire onSelectPetVariant: selectPetVariant"
    );
    const selectPetFn = appSrc.match(/function selectPetVariant\([\s\S]*?\n    \}/);
    assert.ok(selectPetFn, "app.js must define selectPetVariant");
    assert.ok(
      /if\s*\(\s*curSkin\s*!==\s*resolvedSkin\s*\)\s*\{\s*applySkin\(resolvedSkin,\s*\{\s*toast:\s*false\s*\}\);\s*\}\s*else\s*\{/.test(selectPetFn[0]),
      "selectPetVariant must guard renderer.setSkin / syncSkinUI in an else branch after applySkin"
    );

    // 7. No hardcoded 羊圈/牧场 leak in renderer barn plaque or app.js barn tooltip
    const rendererSrc = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../static/renderer.js"), "utf8");
    assert.ok(rendererSrc.includes("SpritesMod.getSkinCopy(skinId)"), "renderer.js barn plaque must consult SpritesMod.getSkinCopy(skinId)");
    const barnHitBlock = appSrc.match(/else if \(hit\.kind === "barn"\) \{[\s\S]*?\} else if \(hit\.kind === "island"\)/);
    assert.ok(barnHitBlock && barnHitBlock[0].includes("getActiveSkinCopy()"), "app.js barn hover tooltip must use getActiveSkinCopy()");

    // 8. Keyboard shortcut N opens new-topic drawer silently without startling sheep via triggerWhistle
    const keyNBlock = appSrc.match(/else if \(e\.key === "n" \|\| e\.key === "N"\) \{[\s\S]*?\n      \}/);
    assert.ok(keyNBlock, "app.js must handle keyboard shortcut N");
    assert.ok(keyNBlock[0].includes('drawer.open("whistle"'), "Shortcut N must open new-topic drawer");
    assert.ok(!keyNBlock[0].includes("triggerWhistle"), "Shortcut N must NOT call renderer.triggerWhistle()");
    assert.ok(!keyNBlock[0].includes("playWhistle"), "Shortcut N must NOT call sound.playWhistle()");
    const btnWhistleBlock = appSrc.match(/\$\("btn-whistle"\)\.addEventListener\("click",[\s\S]*?\n    \}\);/);
    assert.ok(btnWhistleBlock && btnWhistleBlock[0].includes("renderer.triggerWhistle()"), "Explicit #btn-whistle click must still trigger whistle rally");
  } finally {
    sprites.registerExternalSkins(prevSkins);
    globalThis.document = prevDoc;
    globalThis.ColliePastureStore = prevStore;
    globalThis.ColliePastureSprites = prevSprites;
    globalThis.ColliePastureAppearance = prevAppearance;
  }
});

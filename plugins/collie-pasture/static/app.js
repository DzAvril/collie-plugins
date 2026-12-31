/* Collie Pasture v2 main orchestrator: Floating HUD sync, Weather presets, Flock expand, Coat/Theme sync, Shortcuts. */
(function (global) {
  "use strict";

  const $ = (id) => document.getElementById(id);

  function showToast(msg, isErrorOrOpts) {
    const el = $("toast");
    if (!el) return;
    const opts = (isErrorOrOpts && typeof isErrorOrOpts === "object")
      ? isErrorOrOpts
      : { isError: Boolean(isErrorOrOpts) };
    el.replaceChildren();
    const txt = document.createElement("span");
    txt.textContent = String(msg || "");
    el.appendChild(txt);
    if (opts.actionLabel && typeof opts.onAction === "function") {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "toast-action";
      btn.textContent = String(opts.actionLabel);
      btn.addEventListener("click", () => {
        clearTimeout(el._timer);
        el.classList.remove("visible");
        opts.onAction();
      });
      el.appendChild(btn);
    }
    el.className = "toast visible" + (opts.isError ? " error" : "") + (opts.actionLabel ? " has-action" : "");
    clearTimeout(el._timer);
    el._timer = setTimeout(() => el.classList.remove("visible"), Number(opts.durationMs || (opts.actionLabel ? 5200 : 3200)));
  }

  const FREE_PASTURE_HINT_COOLDOWN_MS = 6000;

  function formatTopicTooltip(tp, opts) {
    const cfg = opts || {};
    const barnName = String(cfg.barnName || "羊圈").trim() || "羊圈";
    const isFree = Boolean(tp && (tp.isFreePasture || tp.key === "__free__"));
    const title = `${tp.title}  [${tp.stateLabel || "近期活跃"}]`;
    const mParts = [];
    if (tp.workingCount > 0) mParts.push(`正在执行 ${tp.workingCount} 个 Agent`);
    if (tp.attentionCards?.length > 0) mParts.push(`待拍板 ${tp.attentionCards.length}`);
    if (tp.attentionAgentCount > 0) mParts.push(`待答 ${tp.attentionAgentCount}`);
    if (tp.hasWaitingTimer) mParts.push(`定时 ${tp.timerCountdown || "等待"}`);
    else if (tp.scheduledAgentCount > 0) mParts.push(`等待定时 ${tp.scheduledAgentCount} 个 Agent`);
    if (!mParts.length) mParts.push(isFree ? "未归类临时容器" : "近期活跃话题");
    const inZen = !isFree && Boolean(cfg.inZen);
    if (inZen) mParts.push("已加入 Zen");
    if (!isFree && tp.zoneLabel) mParts.push(`牧区：${tp.zoneLabel}`);
    const meta = mParts.join(" · ");

    const parts = [];
    if (tp.latestSummary) parts.push(tp.latestSummary.slice(0, 100));
    if (tp.usage && tp.usage.total_tokens && typeof cfg.formatTokenShort === "function") {
      parts.push(`累计 Token：${cfg.formatTokenShort(tp.usage.total_tokens)}`);
    }
    if (isFree) {
      parts.push(`未归类 Agent / 待拍板卡片的临时容器，不支持收进${barnName}，待活跃项结束后自动隐藏`);
    } else {
      parts.push(cfg.hasCustomPos
        ? `已自定义位置 · 拖动可移位或收进${barnName}，右键快捷管理 Zen / 复位`
        : `点击查看进展与回复 · 右键可快捷${inZen ? "移出" : "加入"} Zen 专注`);
    }
    return { title, meta, body: parts.join("\n") };
  }

  function formatFreePastureHintMessage(tp, barnName) {
    const barn = String(barnName || "羊圈").trim() || "羊圈";
    const label = (tp && tp.title) || "自由草坡（未归类）";
    return `「${label}」是未归类临时容器，不支持拖拽或收进${barn}，待活跃项结束后自动隐藏`;
  }

  function main() {
    const Store = global.ColliePastureStore;
    const ZonesMod = global.ColliePastureZones;
    const Layout = global.ColliePastureLayout;
    const Renderer = global.ColliePastureRenderer;
    const Actions = global.ColliePastureActions;
    const Drawer = global.ColliePastureDrawer;
    const Appearance = global.ColliePastureAppearance;
    const SpritesMod = global.ColliePastureSprites;
    const SoundMod = global.ColliePastureSound;
    const GameMod = global.ColliePastureGame;
    const SettingsMod = global.ColliePastureSettings;

    let activeGameSession = null;
    let activeGameId = GameMod ? GameMod.DEFAULT_GAME_ID : "herding";
    let savedCameraBeforeGame = null;
    let lastGameSummary = null;
    let gamePopoverOpen = false;
    let settingsModal = null;

    let viewMode = "topic";
    let skinPopoverOpen = false;
    let zenPopoverOpen = false;
    let contextMenuOpen = false;
    let activeFilter = null; // null | "working" | "scheduled" | "attention" | "idle"
    let expandedTopicKey = null;
    let searchFilterTimer = 0;
    let searchPalette = null;
    let attentionCycleIdx = 0;
    let currentLayout = null;
    const attentionTracker = { initialized: false, knownCardIds: new Set(), knownAgentNames: new Set() };
    const completedAgentTracker = {
      initialized: false,
      seededAtMs: 0,
      workingAgents: new Map(),
      knownEndedAgents: new Set(),
    };
    const messageTracker = {
      initialized: false,
      knownEntryIds: new Set(),
      knownMaxByTopic: new Map(),
      knownMaxTsByTopic: new Map(),
      pendingAgentFinishByTopic: new Map(),
      maxEntryNum: 0,
    };
    let celebratedTopicsInTick = new Set();
    let emptyHintDismissed = false;

    const EFFECTS_STORAGE_KEY = "collie.pasture.effects";
    const LABELS_STORAGE_KEY = "collie.pasture.hideLabels";
    const ENV_AUTO_STORAGE_KEY = "collie.pasture.envAuto";
    const PINNED_LOC_STORAGE_KEY = "collie.pasture.pinnedLocation";
    let effectsEnabled = true;
    let reducedMotion = false;
    let lastWindCssSig = "";
    try {
      if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
        const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
        reducedMotion = Boolean(mq && mq.matches);
      }
    } catch (_) {}
    let labelsHidden = false;
    let autoEnvEnabled = true;
    let manualThemeOverride = false;
    let currentEnv = null;
    let pinnedLocation = null;
    let pinnedLocationSource = "none"; // "none" | "server" | "local"
    let envLoading = false;
    let pinSaving = false;
    let weatherPopoverOpen = false;
    let citySearchTimer = 0;
    let citySearchSeq = 0;
    let lastCitySearchResults = [];

    const QUICK_PIN_CITIES = Object.freeze([
      { name: "北京", region: "北京", country: "中国", lat: 39.9042, lon: 116.4074, timezone: "Asia/Shanghai" },
      { name: "上海", region: "上海", country: "中国", lat: 31.2304, lon: 121.4737, timezone: "Asia/Shanghai" },
      { name: "杭州", region: "浙江", country: "中国", lat: 30.2741, lon: 120.1551, timezone: "Asia/Shanghai" },
      { name: "深圳", region: "广东", country: "中国", lat: 22.5431, lon: 114.0579, timezone: "Asia/Shanghai" },
      { name: "广州", region: "广东", country: "中国", lat: 23.1291, lon: 113.2644, timezone: "Asia/Shanghai" },
      { name: "成都", region: "四川", country: "中国", lat: 30.6595, lon: 104.0657, timezone: "Asia/Shanghai" },
    ]);
    try {
      if (localStorage.getItem(EFFECTS_STORAGE_KEY) === "0") effectsEnabled = false;
      if (localStorage.getItem(LABELS_STORAGE_KEY) === "1") labelsHidden = true;
      if (localStorage.getItem(ENV_AUTO_STORAGE_KEY) === "0") autoEnvEnabled = false;
    } catch (_) {
      effectsEnabled = true;
      labelsHidden = false;
      autoEnvEnabled = true;
    }

    const sound = SoundMod
      ? SoundMod.createSoundEngine()
      : { isEnabled: () => false, setEnabled: () => false, toggle: () => false, isBgmEnabled: () => false, setBgmEnabled: () => false, toggleBgm: () => false, getBgmLoopMode: () => "playlist", setBgmLoopMode: () => "playlist", toggleBgmLoopMode: () => "playlist", getBgmVolumeScale: () => 1, setBgmVolumeScale: () => 1, getSfxVolume: () => 1, setSfxVolume: () => 1, hasBgm: () => false, getCurrentBgmTrack: () => null, nextBgmTrack: () => null, getBgmState: () => ({ enabled: false, available: false, url: null, volume: 0.2, volumeScale: 1, effectiveVolume: 0.2, playing: false, ducked: false, pendingUnlock: false, hiddenPaused: false, trackCount: 0, track: null }), onBgmChange: () => () => {}, unlock: () => false, setSkinAudio: () => null, getSkinAudio: () => null, playEvent: () => false, playSheepBaa: () => false, playDogBark: () => false, playWhistle: () => false, playPet: () => false, playChime: () => false };
    const store = Store.createLiveStore();
    const tooltip = $("tooltip");

    const settingsCtx = {
      getSkinOptions: () => {
        if (SpritesMod && typeof SpritesMod.listSkins === "function") {
          return SpritesMod.listSkins().map((sk) => ({
            value: sk.id,
            label: sk.source === "external" ? `${sk.label || sk.id}（扩展）` : (sk.label || sk.id),
          }));
        }
        return [
          { value: "pasture", label: "水彩草原" },
          { value: "shanshui", label: "国风山水" },
        ];
      },
      getMachineOptions: () => {
        const model = store && typeof store.getModel === "function" ? store.getModel() : null;
        const machines = Array.isArray(model && model.machines) ? model.machines : [];
        return machines.map((m) => ({
          value: String(m.id || ""),
          label: m.local ? `${m.name}（本机）` : `${m.name}${m.online ? "" : " (离线)"}`,
        }));
      },
      getPetAppearanceState: (vals) => {
        const activeSkinId = (Appearance && typeof Appearance.getSkin === "function")
          ? Appearance.getSkin()
          : String((vals && vals.skin) || "pasture");
        const skinCfg = (SpritesMod && typeof SpritesMod.getSkinConfig === "function")
          ? SpritesMod.getSkinConfig(activeSkinId)
          : null;
        const petCtrl = (Drawer && typeof Drawer.resolveWhistlePetControlMode === "function")
          ? Drawer.resolveWhistlePetControlMode(skinCfg)
          : { mode: "coat", variants: [] };
        const selectedVariantId = (petCtrl.mode === "variants" && SpritesMod && typeof SpritesMod.getSelectedPetVariantId === "function")
          ? SpritesMod.getSelectedPetVariantId(activeSkinId)
          : (petCtrl.variants[0] ? petCtrl.variants[0].id : null);
        const look = (Appearance && typeof Appearance.getState === "function") ? Appearance.getState() : null;
        return {
          mode: petCtrl.mode,
          skinId: activeSkinId,
          variants: petCtrl.variants,
          selectedVariantId,
          coat: (look && look.coat) || (vals && vals.petCoat) || "border-collie",
        };
      },
      onSelectCoat: (ev, coatId, coatLabel) => {
        try { localStorage.setItem("collie.coat", JSON.stringify(coatId)); } catch (_) {}
        if (Appearance && typeof Appearance.applyLook === "function") Appearance.applyLook();
        if (Actions && typeof Actions.saveCoatPref === "function" && ev && ev.isTrusted) {
          Actions.saveCoatPref(ev, coatId).catch(() => { /* offline/direct mode keeps localStorage */ });
        }
        showToast(`已切换毛色：${coatLabel || coatId}`);
      },
      onSelectPetVariant: (skinId, variantId) => selectPetVariant(skinId, variantId, { toast: true }),
      getLayoutActionState: () => {
        const model = store && typeof store.getModel === "function" ? store.getModel() : null;
        const skinCfg = getActiveSkinConfig();
        const unitInfo = (Drawer && typeof Drawer.resolveSkinTopicUnitLabel === "function")
          ? Drawer.resolveSkinTopicUnitLabel(skinCfg)
          : { unit: "话题羊", counter: "只" };
        return {
          customPosCount: Object.keys((model && model.customSheepPositions) || {}).length,
          meadowCount: Array.isArray(model && model.meadowTopics) ? model.meadowTopics.length : 0,
          topicUnit: unitInfo.unit,
          topicCounter: unitInfo.counter,
        };
      },
      onResetAllPositions: () => {
        const skinCfg = getActiveSkinConfig();
        const unitInfo = (Drawer && typeof Drawer.resolveSkinTopicUnitLabel === "function")
          ? Drawer.resolveSkinTopicUnitLabel(skinCfg)
          : { unit: "话题羊", counter: "只" };
        if (Layout && typeof Layout.resetStickySpots === "function") Layout.resetStickySpots();
        if (store && typeof store.clearAllCustomSheepPositions === "function") {
          store.clearAllCustomSheepPositions();
        }
        handleResortByActivity({ clearCustom: false });
        showToast(`已恢复全部${unitInfo.unit}自动排布`);
        if (settingsModal && typeof settingsModal.sync === "function") settingsModal.sync();
      },
      onResortByActivity: () => {
        const skinCfg = getActiveSkinConfig();
        const unitInfo = (Drawer && typeof Drawer.resolveSkinTopicUnitLabel === "function")
          ? Drawer.resolveSkinTopicUnitLabel(skinCfg)
          : { unit: "话题羊", counter: "只" };
        handleResortByActivity({ clearCustom: false });
        showToast(`已按最新活跃度重排全部${unitInfo.unit}`);
        if (settingsModal && typeof settingsModal.sync === "function") settingsModal.sync();
      },
      getBgmHint: (vals) => {
        if (!vals || !vals.bgmEnabled) return "";
        const hasBgm = typeof sound.hasBgm === "function" ? sound.hasBgm() : false;
        if (!hasBgm) return "当前皮肤暂无配乐，切换到含 BGM 的皮肤后将自动播放";
        const track = typeof sound.getCurrentBgmTrack === "function" ? sound.getCurrentBgmTrack() : null;
        return track ? `当前曲目：${track.title}` : "";
      },
    };
    let settingsStorage = null;
    try { settingsStorage = typeof localStorage !== "undefined" ? localStorage : null; } catch (_) { settingsStorage = null; }
    const settings = SettingsMod
      ? SettingsMod.createSettingsManager({ storage: settingsStorage, ctx: settingsCtx })
      : {
          get: (k) => ({
            hideDrawerActivity: false,
            autoCloseDrawerAfterAction: false,
            autoMarkRead: true,
            activitySortMode: "activity",
            defaultDispatchMachine: "",
            defaultDispatchKind: "",
            autoPenIdleMs: 6 * 3600 * 1000,
            skin: "pasture",
            petCoat: "border-collie",
            weatherMode: "auto",
            ecoMode: false,
            showMinimap: true,
            defaultZoom: "comfort",
            hideLabels: false,
            zenMode: false,
            bgmEnabled: false,
            bgmVolume: 100,
            bgmLoopMode: "playlist",
            sfxEnabled: false,
            sfxVolume: 100,
            notifyOnlyOnTaskFinish: false,
          })[k],
          getAll: () => ({}),
          set: () => false,
          patch: () => [],
          reset: () => [],
          subscribe: () => () => {},
          getModifiedKeys: () => [],
          isDefault: () => true,
        };

    // Hydrate runtime states from unified settings manager (with legacy migration already applied)
    effectsEnabled = !settings.get("ecoMode");
    labelsHidden = Boolean(settings.get("hideLabels"));
    let activitySortMode = String(settings.get("activitySortMode") || "activity");
    if (typeof sound.setBgmVolumeScale === "function") {
      sound.setBgmVolumeScale(Number(settings.get("bgmVolume") ?? 100) / 100);
    }
    if (typeof sound.setSfxVolume === "function") {
      sound.setSfxVolume(Number(settings.get("sfxVolume") ?? 100) / 100);
    }
    if (typeof sound.setBgmLoopMode === "function" && sound.getBgmLoopMode() !== settings.get("bgmLoopMode")) {
      sound.setBgmLoopMode(settings.get("bgmLoopMode"));
    }
    if (typeof sound.setBgmEnabled === "function" && sound.isBgmEnabled() !== Boolean(settings.get("bgmEnabled"))) {
      sound.setBgmEnabled(Boolean(settings.get("bgmEnabled")));
    }
    if (typeof sound.setEnabled === "function" && sound.isEnabled() !== Boolean(settings.get("sfxEnabled"))) {
      sound.setEnabled(Boolean(settings.get("sfxEnabled")));
    }
    if (typeof store.getAutoPenIdleMs === "function" && typeof store.setAutoPenIdleMs === "function") {
      const targetAutoPen = Number(settings.get("autoPenIdleMs"));
      if (Number.isFinite(targetAutoPen) && store.getAutoPenIdleMs() !== targetAutoPen) {
        store.setAutoPenIdleMs(targetAutoPen);
      }
    }
    if (typeof store.setHideDrawerActivity === "function") {
      store.setHideDrawerActivity(Boolean(settings.get("hideDrawerActivity")));
    }
    if (typeof store.setZenMode === "function") {
      const savedZen = Boolean(settings.get("zenMode"));
      if (store.getZenMode() !== savedZen) {
        store.setZenMode(savedZen);
      }
    }
    if (ZonesMod && typeof store.setZoneRules === "function") {
      const savedZoneRules = settings.get("zoneRules");
      if (Array.isArray(savedZoneRules) && savedZoneRules.length > 0 && !ZonesMod.areZoneRulesEqual(savedZoneRules, store.getZoneRules())) {
        store.setZoneRules(savedZoneRules);
      }
    }

    function getActiveZoneId() {
      return (store && typeof store.getActiveZoneId === "function") ? store.getActiveZoneId() : "all";
    }

    let lastNonTodayZoneId = getActiveZoneId() === "today" ? "all" : getActiveZoneId();

    function getVisibleMeadowPool(model) {
      if (!model) return [];
      const zenOn = isZenModeActive();
      const base = zenOn
        ? (model.zenSummary?.visibleMeadowTopics || [])
        : (model.meadowTopics || []);
      const zid = getActiveZoneId();
      if (!zid || zid === "all") return base;
      if (zid === "today") return base.filter((tp) => tp && tp.isToday);
      return base.filter((tp) => tp && tp.zoneId === zid);
    }

    let lastZoneBarSig = "";
    function renderZoneBar(model) {
      const bar = $("zone-bar");
      const scrollEl = $("zone-bar-scroll");
      if (!bar || !scrollEl) return;
      const zenOn = isZenModeActive();
      const summary = zenOn ? (model?.zenZoneSummary || model?.zoneSummary) : model?.zoneSummary;
      const items = Array.isArray(summary?.items) ? summary.items : [];
      if (!items.length) {
        bar.classList.add("hidden");
        return;
      }
      bar.classList.remove("hidden");

      const todayDate = String(model?.todayDate || "");
      const todayBarnCount = Number(model?.todaySummary?.barnCount || 0);
      const hasConcreteZones = items.some((x) => !x.isAll && !x.isToday);
      const sig = `${todayDate}|${todayBarnCount}|` + items.map((it) => `${it.id}:${it.name}:${it.active ? 1 : 0}:${it.count}:${it.doneCount || 0}:${it.workingCount}:${it.attentionCount}:${it.unreadCount}:${it.shortcut}`).join("|");
      if (sig !== lastZoneBarSig) {
        lastZoneBarSig = sig;
        scrollEl.replaceChildren();
        for (const it of items) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "zone-pill" + (it.isToday ? " is-today" : "") + (it.active ? " active" : "");
          btn.dataset.zoneId = it.id;
          btn.setAttribute("role", "tab");
          btn.setAttribute("aria-selected", String(Boolean(it.active)));

          const titleParts = [
            it.isToday && todayDate
              ? `${it.name}（${todayDate}）· ${it.count} 个话题`
              : `${it.name} · ${it.count} 个话题`,
          ];
          if (it.isToday && it.doneCount > 0) titleParts.push(`${it.doneCount} 已收尾`);
          if (it.workingCount > 0) titleParts.push(`${it.workingCount} 运行中`);
          if (it.attentionCount > 0) titleParts.push(`${it.attentionCount} 待拍板`);
          if (it.unreadCount > 0) titleParts.push(`${it.unreadCount} 未读`);
          if (it.isToday && !zenOn && todayBarnCount > 0) titleParts.push(`另有 ${todayBarnCount} 个在羊圈`);
          if (it.shortcut) {
            titleParts.push(it.isToday ? `快捷键 ${it.shortcut}` : `快捷键 ${it.shortcut} / ⌘+${it.shortcut}`);
          }
          btn.title = titleParts.join(" · ");

          const nameSpan = document.createElement("span");
          nameSpan.className = "zone-name";
          nameSpan.textContent = it.name;
          btn.appendChild(nameSpan);

          const cntSpan = document.createElement("span");
          cntSpan.className = "zone-count";
          cntSpan.textContent = String(it.count);
          btn.appendChild(cntSpan);

          // Restrained 5px top-right corner micro-dot on OTHER unselected zones only (attention > working)
          const cornerKind = (ZonesMod && typeof ZonesMod.getZoneCornerBadge === "function")
            ? ZonesMod.getZoneCornerBadge(it)
            : ((!it.active && !it.isAll) ? (it.attentionCount > 0 ? "attn" : (it.workingCount > 0 ? "working" : "")) : "");
          if (cornerKind) {
            const dot = document.createElement("span");
            dot.className = `zone-corner-dot is-${cornerKind}`;
            dot.setAttribute(
              "aria-label",
              cornerKind === "attn" ? `${it.attentionCount} 个待拍板` : `${it.workingCount} 个运行中`
            );
            btn.appendChild(dot);
          }

          btn.addEventListener("click", () => {
            setActiveZone(it.id, { toast: false });
          });
          scrollEl.appendChild(btn);

          if (it.isToday && hasConcreteZones) {
            const midSep = document.createElement("span");
            midSep.className = "zone-bar-sep";
            midSep.setAttribute("aria-hidden", "true");
            scrollEl.appendChild(midSep);
          }
        }
      }

      // Contextual restrained "全部已读（同步主程序）" button — visible only when unread topics exist
      const markAllReadBtn = $("btn-mark-all-read");
      const markAllReadLbl = $("btn-mark-all-read-label");
      if (markAllReadBtn) {
        const unreadTopics = Number(model?.counts?.unreadTopics || 0);
        const showMarkAll = unreadTopics > 0 && !activeGameSession;
        markAllReadBtn.classList.toggle("hidden", !showMarkAll);
        if (showMarkAll) {
          if (markAllReadLbl) {
            markAllReadLbl.textContent = unreadTopics > 1 ? `全部已读 ${unreadTopics}` : "全部已读";
          }
          markAllReadBtn.title = `将全部 ${unreadTopics} 个未读话题标为已读并同步至 Collie 主程序`;
        }
      }

      // Friendly empty-zone hint when user selected a specific zone / Today space with 0 visible topics
      const zoneEmptyEl = $("zone-empty-hint");
      const zoneEmptyTxt = $("zone-empty-text");
      const zoneEmptyAllBtn = $("zone-empty-all");
      const curId = summary?.activeZoneId || "all";
      const curItem = items.find((x) => x.id === curId);
      const totalInPool = summary?.all?.count || 0;
      const isEmptyPasture = (model?.meadowTopics?.length || 0) === 0 && (model?.barnTopics?.length || 0) === 0;
      const showTodayNoMeadow = curId === "today"
        && (curItem ? curItem.count === 0 : true)
        && !zenOn
        && (!isEmptyPasture || emptyHintDismissed);
      const showZoneEmpty = curId !== "all"
        && (curItem ? curItem.count === 0 : true)
        && (totalInPool > 0 || showTodayNoMeadow)
        && !activeGameSession;
      if (zoneEmptyEl) {
        zoneEmptyEl.classList.toggle("hidden", !showZoneEmpty);
        zoneEmptyEl.classList.toggle("is-today-empty", showZoneEmpty && curId === "today");
      }
      if (zoneEmptyAllBtn) {
        zoneEmptyAllBtn.classList.toggle("hidden", showZoneEmpty && curId === "today" && totalInPool === 0);
        if (showZoneEmpty) {
          zoneEmptyAllBtn.textContent = curId === "today" ? "查看全部" : "切回全部";
        }
      }
      if (zoneEmptyTxt && showZoneEmpty) {
        if (curId === "today") {
          const lead = (!zenOn && todayBarnCount > 0)
            ? `今日暂无活跃话题（另有 ${todayBarnCount} 个今日话题在羊圈）· 按 `
            : `今日草原风和日丽，暂无活跃话题 · 按 `;
          if (totalInPool > 0) {
            zoneEmptyTxt.replaceChildren(
              document.createTextNode(lead),
              (() => { const k = document.createElement("span"); k.className = "kbd"; k.textContent = "N"; return k; })(),
              document.createTextNode(" 发起新话题，或按 "),
              (() => { const k = document.createElement("span"); k.className = "kbd"; k.textContent = "0"; return k; })(),
              document.createTextNode(" / "),
              (() => { const k = document.createElement("span"); k.className = "kbd"; k.textContent = "⌘0"; return k; })(),
              document.createTextNode(" 查看全部")
            );
          } else {
            zoneEmptyTxt.replaceChildren(
              document.createTextNode(lead),
              (() => { const k = document.createElement("span"); k.className = "kbd"; k.textContent = "N"; return k; })(),
              document.createTextNode(" 发起新话题")
            );
          }
        } else {
          const zName = curItem ? curItem.name : curId;
          zoneEmptyTxt.replaceChildren(
            document.createTextNode(`当前牧区「${zName}」暂无活跃话题 · 按 `),
            (() => { const k = document.createElement("span"); k.className = "kbd"; k.textContent = "0"; return k; })(),
            document.createTextNode(" 或 "),
            (() => { const k = document.createElement("span"); k.className = "kbd"; k.textContent = "⌘0"; return k; })(),
            document.createTextNode(" 切回全部")
          );
        }
      }
    }

    function setActiveZone(nextZoneId, opts) {
      const cfg = opts || {};
      const prevId = getActiveZoneId();
      const resolvedId = (store && typeof store.setActiveZoneId === "function")
        ? store.setActiveZoneId(nextZoneId)
        : "all";
      if (resolvedId && resolvedId !== "today") {
        lastNonTodayZoneId = resolvedId;
      }
      if (resolvedId === "today" && store && typeof store.loadTodayView === "function") {
        store.loadTodayView(false);
      }
      closeTopicContextMenu();
      const model = store.getModel();
      const visiblePool = getVisibleMeadowPool(model);

      // Reconcile spotlight filter against the newly active zone
      if (activeFilter && typeof Renderer.reconcileSpotlightFilter === "function") {
        const rec = Renderer.reconcileSpotlightFilter(activeFilter, visiblePool);
        if (rec.cleared) {
          activeFilter = null;
          syncFilterPills();
          if (typeof renderer !== "undefined" && renderer) renderer.setFilter(null, "");
        }
      }

      if (typeof renderer !== "undefined" && renderer) {
        recomputeAndDraw(false);
        const sel = renderer.getSelected ? renderer.getSelected() : null;
        if (sel && sel.kind === "topic" && currentLayout && !currentLayout.sheepNodes.some((n) => n.key === sel.id)) {
          renderer.setSelected(null);
        }
        if (!cfg.skipCamera) {
          if (isZenModeActive() && typeof renderer.focusZenCenter === "function") {
            renderer.focusZenCenter(cfg.animate !== false);
          } else {
            renderer.fitWorld(cfg.animate !== false);
          }
        }
      }
      renderZoneBar(store.getModel());
      syncStageStrip(store.getModel());
      if (cfg.toast && resolvedId !== prevId) {
        const zenOn = isZenModeActive();
        const zSum = zenOn ? (model?.zenZoneSummary || model?.zoneSummary) : model?.zoneSummary;
        const item = zSum?.items?.find((x) => x.id === resolvedId);
        const zName = item ? item.name : (resolvedId === "all" ? "全部" : (resolvedId === "today" ? "今日" : resolvedId));
        const cnt = item ? item.count : visiblePool.length;
        if (resolvedId === "all") {
          showToast(`已切回全部牧区（${cnt} 个话题）`);
        } else if (resolvedId === "today") {
          showToast(cnt > 0
            ? `已切换至今日空间（${cnt} 个话题）`
            : `已切换至今日空间（今日暂无活跃话题）`);
        } else {
          showToast(`已切换牧区：${zName}（${cnt} 个话题）`);
        }
      }
      return resolvedId;
    }

    function toggleTodaySpace(opts) {
      const cur = getActiveZoneId();
      if (cur === "today") {
        const zRules = store && typeof store.getZoneRules === "function" ? store.getZoneRules() : [];
        const fallback = (ZonesMod && typeof ZonesMod.resolveActiveZoneId === "function")
          ? ZonesMod.resolveActiveZoneId(lastNonTodayZoneId, zRules)
          : "all";
        return setActiveZone(fallback === "today" ? "all" : fallback, opts);
      }
      return setActiveZone("today", opts);
    }

    function ensureTopicVisibleInActiveZone(topicKey, opts) {
      const key = String(topicKey || "").trim();
      const curZone = getActiveZoneId();
      if (!key || curZone === "all") return { switched: false, zoneId: curZone, zoneName: "" };
      const model = store.getModel();
      const tp = model?.allPens?.find((p) => p.key === key)
        || model?.meadowTopics?.find((p) => p.key === key)
        || model?.barnTopics?.find((p) => p.key === key);
      if (!tp) return { switched: false, zoneId: curZone, zoneName: "" };
      const res = ZonesMod
        ? ZonesMod.resolveTargetZoneForTopicJump(tp, curZone, model?.zones)
        : { needsSwitch: false, targetZoneId: curZone };
      if (!res.needsSwitch) return { switched: false, zoneId: curZone, zoneName: "" };
      const targetId = res.targetZoneId || "all";
      setActiveZone(targetId, { skipCamera: true, toast: false });
      const targetZone = model?.zones?.find((z) => z.id === targetId);
      const zoneName = targetId === "all" ? "全部" : (targetZone ? targetZone.name : targetId);
      if (!(opts && opts.silent)) {
        showToast(`已自动切至牧区「${zoneName}」并定位话题`);
      }
      return { switched: true, zoneId: targetId, zoneName };
    }

    function handleSetTopicZone(topicKey, nextZoneId, topicTitle) {
      const key = String(topicKey || "").trim();
      if (!key || !store || typeof store.setTopicZoneOverride !== "function") return "";
      const modelBefore = store.getModel();
      const tpBefore = modelBefore?.allPens?.find((p) => p.key === key) || modelBefore?.barnTopics?.find((p) => p.key === key);
      const label = topicTitle || tpBefore?.title || key;
      const applied = store.setTopicZoneOverride(key, nextZoneId);
      const modelAfter = store.getModel();
      const tpAfter = modelAfter?.allPens?.find((p) => p.key === key) || modelAfter?.barnTopics?.find((p) => p.key === key);
      if (!applied) {
        const autoName = tpAfter?.autoZoneLabel || tpAfter?.zoneLabel || "日常其他";
        showToast(`已恢复「${label}」自动分牧区（${autoName}）`);
      } else {
        const zObj = modelAfter?.zones?.find((z) => z.id === applied);
        showToast(`已将「${label}」移至牧区「${zObj ? zObj.name : applied}」`);
      }
      return applied;
    }

    function isZenModeActive() {
      return Boolean(store && typeof store.getZenMode === "function" && store.getZenMode());
    }

    function closeZenPopover() {
      if (!zenPopoverOpen) return;
      zenPopoverOpen = false;
      const pop = $("zen-outside-popover");
      const btn = $("btn-zen-outside-attn");
      if (pop) pop.classList.add("hidden");
      if (btn) {
        btn.setAttribute("aria-expanded", "false");
        btn.classList.remove("is-open");
      }
    }

    function closeTopicContextMenu() {
      if (!contextMenuOpen) return;
      contextMenuOpen = false;
      const menu = $("topic-context-menu");
      if (menu) {
        menu.classList.add("hidden");
        menu.replaceChildren();
      }
    }

    function handleToggleZenTopic(topicKey, topicTitle) {
      const key = String(topicKey || "").trim();
      if (!key || !store || typeof store.toggleZenTopic !== "function") return false;
      const model = store.getModel();
      const tp = model?.allPens?.find((p) => p.key === key) || model?.barnTopics?.find((p) => p.key === key);
      const label = topicTitle || tp?.title || key;
      const nextInZen = store.toggleZenTopic(key);
      const isOnMeadow = Boolean(model?.meadowTopics?.some((t) => t.key === key));
      if (nextInZen) {
        const sc = getActiveSkinCopy();
        showToast(isOnMeadow
          ? `已将「${label}」加入 Zen 专注`
          : `已将「${label}」加入 Zen 专注（当前在${sc.barn}）`);
      } else {
        showToast(`已将「${label}」移出 Zen 专注`);
      }
      if (isZenModeActive() && typeof renderer !== "undefined" && renderer && typeof renderer.focusZenCenter === "function") {
        renderer.focusZenCenter(true);
      }
      return nextInZen;
    }

    function setZenMode(enabled, opts) {
      const cfg = opts || {};
      const next = Boolean(enabled);
      closeZenPopover();
      closeTopicContextMenu();
      if (typeof store.setZenMode === "function") {
        store.setZenMode(next);
      }
      if (!cfg.fromSettings) {
        settings.set("zenMode", next, { source: "external" });
      }
      if (next && activeFilter) {
        activeFilter = null;
        syncFilterPills();
        if (typeof renderer !== "undefined" && renderer) renderer.setFilter(null, "");
      }
      if (typeof renderer !== "undefined" && renderer) {
        recomputeAndDraw(false);
        if (!cfg.skipCamera) {
          if (next && typeof renderer.focusZenCenter === "function") {
            renderer.focusZenCenter(cfg.animate !== false);
          } else if (!next) {
            renderer.fitWorld(cfg.animate !== false);
          }
        }
      }
      syncZenUI(store.getModel());
      if (cfg.toast) {
        if (next) {
          const zCnt = store.getZenTopicKeys ? store.getZenTopicKeys().length : 0;
          showToast(zCnt > 0
            ? `已进入 Zen 专注模式（${zCnt} 个关注话题 · 按 Z 退出）`
            : "已进入 Zen 专注模式（关注名单为空，按 / 搜索或右键人物加入）");
        } else {
          const sc = getActiveSkinCopy();
          showToast(`已退出 Zen 模式，恢复全量${sc.scene}`);
        }
      }
      return next;
    }

    function jumpToZenOutsideAttentionTopic(tp) {
      if (!tp) return;
      closeZenPopover();
      const key = String(tp.key || "").trim();
      if (!key) return;
      clearAllSpotlightFilters();
      if (tp.isFreePasture || key === "__free__") {
        setZenMode(false, { skipCamera: true });
        drawer.open("decision", "__free__", { anchor: renderer.getEntityScreenPoint("mailbox") });
        return;
      }
      setZenMode(false, { skipCamera: true });
      ensureTopicVisibleInActiveZone(key, { silent: true });
      const landing = renderer.flyToTopic(key, "#e37e22", { durationMs: 1800 });
      drawer.open("topic", key, {
        anchor: landing ? landing.anchor : renderer.getEntityScreenPoint("topic", key),
        anchorBox: landing ? landing.anchorBox : renderer.getEntityScreenRect("topic", key),
        anchorClearance: 64,
      });
    }

    function renderZenOutsidePopover(outsideTopics) {
      const listEl = $("zop-list");
      const subEl = $("zop-sub");
      if (!listEl) return;
      listEl.replaceChildren();
      const list = Array.isArray(outsideTopics) ? outsideTopics : [];
      if (subEl) {
        subEl.textContent = list.length ? `${list.length} 个话题待拍板 · 点击定位` : "暂无 Zen 外待拍板";
      }
      for (const tp of list) {
        const row = document.createElement("div");
        row.className = "zop-item";
        row.setAttribute("role", "menuitem");

        const mainBtn = document.createElement("button");
        mainBtn.type = "button";
        mainBtn.className = "zop-item-main";
        const topLine = document.createElement("span");
        topLine.className = "zop-item-top";
        const dot = document.createElement("span");
        dot.className = "zop-item-dot";
        dot.setAttribute("aria-hidden", "true");
        const titleEl = document.createElement("span");
        titleEl.className = "zop-item-title";
        titleEl.textContent = tp.title || tp.key;
        const cntEl = document.createElement("span");
        cntEl.className = "zop-item-cnt";
        const nAttn = Math.max(1, Number(tp.attentionTotal || 0));
        cntEl.textContent = `! ${nAttn}`;
        topLine.append(dot, titleEl, cntEl);
        mainBtn.appendChild(topLine);
        if (tp.latestSummary) {
          const sumEl = document.createElement("span");
          sumEl.className = "zop-item-sub";
          sumEl.textContent = tp.latestSummary.slice(0, 68);
          mainBtn.appendChild(sumEl);
        }
        mainBtn.addEventListener("click", () => jumpToZenOutsideAttentionTopic(tp));
        row.appendChild(mainBtn);

        if (!tp.isFreePasture && tp.key !== "__free__") {
          const addBtn = document.createElement("button");
          addBtn.type = "button";
          addBtn.className = "zop-add-zen";
          addBtn.textContent = "+ Zen";
          addBtn.title = `将「${tp.title || tp.key}」直接加入 Zen 专注`;
          addBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            handleToggleZenTopic(tp.key, tp.title);
          });
          row.appendChild(addBtn);
        }
        listEl.appendChild(row);
      }
    }

    function openZenPopover() {
      if (skinPopoverOpen) closeSkinPopover();
      if (weatherPopoverOpen) closeWeatherPopover();
      if (gamePopoverOpen) closeGamePopover();
      closeTopicContextMenu();
      const model = store.getModel();
      const outsideTopics = model?.zenSummary?.outsideAttentionTopics || [];
      if (!outsideTopics.length) {
        closeZenPopover();
        return;
      }
      zenPopoverOpen = true;
      renderZenOutsidePopover(outsideTopics);
      const pop = $("zen-outside-popover");
      const btn = $("btn-zen-outside-attn");
      if (pop) pop.classList.remove("hidden");
      if (btn) {
        btn.setAttribute("aria-expanded", "true");
        btn.classList.add("is-open");
      }
    }

    function syncZenUI(model) {
      const zenOn = isZenModeActive();
      const zenKeys = store.getZenTopicKeys ? store.getZenTopicKeys() : [];
      const summary = model?.zenSummary
        || (typeof Store.computeZenViewSummary === "function" ? Store.computeZenViewSummary(model, zenKeys) : null);
      const outsideTopics = summary ? summary.outsideAttentionTopics : [];
      const visibleCount = summary ? summary.visibleCount : 0;

      const zenBtn = $("btn-zen");
      const zenCntEl = $("zen-count");
      if (zenBtn) {
        zenBtn.classList.toggle("active", zenOn);
        zenBtn.setAttribute("aria-pressed", String(zenOn));
        zenBtn.title = zenOn
          ? `Zen 专注模式已开启（已关注 ${zenKeys.length} 个 · 快捷键 Z 退出）`
          : `Zen 专注模式：仅展示关注名单内的话题（当前已关注 ${zenKeys.length} 个 · 快捷键 Z）`;
      }
      if (zenCntEl) {
        zenCntEl.textContent = String(zenKeys.length);
        zenCntEl.classList.toggle("hidden", zenKeys.length === 0);
      }

      const outBtn = $("btn-zen-outside-attn");
      const outTxt = $("zen-outside-text");
      const showOutside = zenOn && outsideTopics.length > 0;
      if (outBtn) {
        outBtn.classList.toggle("hidden", !showOutside);
        if (showOutside) {
          const lines = [`Zen 外待拍板（${outsideTopics.length} 个话题）：`];
          for (const tp of outsideTopics.slice(0, 6)) {
            const n = Math.max(1, Number(tp.attentionTotal || 0));
            lines.push(`• ${tp.title || tp.key}${n > 1 ? ` (${n})` : ""}`);
          }
          if (outsideTopics.length > 6) lines.push(`… 共 ${outsideTopics.length} 个`);
          lines.push(outsideTopics.length === 1 ? "点击切回全量并定位处理" : "点击展开列表快速定位处理");
          outBtn.title = lines.join("\n");
        }
      }
      if (outTxt && showOutside) {
        outTxt.textContent = `外 +${outsideTopics.length} !`;
      }
      if (!showOutside && zenPopoverOpen) {
        closeZenPopover();
      } else if (zenPopoverOpen) {
        renderZenOutsidePopover(outsideTopics);
      }

      const zenEmpty = $("zen-empty-hint");
      const zenEmptyTxt = $("zen-empty-text");
      const showZenEmpty = zenOn && visibleCount === 0 && !activeGameSession;
      if (zenEmpty) {
        zenEmpty.classList.toggle("hidden", !showZenEmpty);
      }
      if (zenEmptyTxt && showZenEmpty) {
        const sc = getActiveSkinCopy();
        zenEmptyTxt.replaceChildren(
          document.createTextNode(zenKeys.length === 0
            ? "Zen 关注名单为空 · 按 "
            : `Zen 关注的话题当前均在${sc.barn} · 按 `),
          (() => { const k = document.createElement("span"); k.className = "kbd"; k.textContent = "/"; return k; })(),
          document.createTextNode(zenKeys.length === 0
            ? " 搜索或右键人物加入 Zen，按 "
            : " 搜索添加或放回，按 "),
          (() => { const k = document.createElement("span"); k.className = "kbd"; k.textContent = "Z"; return k; })(),
          document.createTextNode(" 退出")
        );
      }
      const stageWrap = $("stage-wrap");
      if (stageWrap) stageWrap.classList.toggle("zen-mode-active", zenOn);
    }

    function openTopicContextMenu(hit, screenPt, extra) {
      const menu = $("topic-context-menu");
      const stageWrap = $("stage-wrap");
      if (!menu || !stageWrap || !hit || hit.kind !== "topic") return;
      const tp = hit.data;
      if (!tp || tp.isFreePasture || tp.isTimerOnly) return;
      closeWeatherPopover();
      closeSkinPopover();
      closeGamePopover();
      closeZenPopover();
      tooltip.classList.remove("visible");

      const inZen = Boolean(store.isZenTopic && store.isZenTopic(hit.id));
      const isCharPinned = Boolean(store.isCharacterPinned && store.isCharacterPinned(hit.id));
      const sc = getActiveSkinCopy();
      menu.replaceChildren();

      const head = document.createElement("div");
      head.className = "tcm-head";
      head.textContent = tp.title || hit.id;
      menu.appendChild(head);

      const addItem = (label, opts, handler) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "tcm-item" + (opts?.active ? " is-active" : "") + (opts?.danger ? " is-danger" : "");
        btn.setAttribute("role", "menuitem");
        if (opts?.dot) {
          const d = document.createElement("span");
          d.className = "tcm-dot";
          d.setAttribute("aria-hidden", "true");
          btn.appendChild(d);
        }
        const txt = document.createElement("span");
        txt.textContent = label;
        btn.appendChild(txt);
        btn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          closeTopicContextMenu();
          handler();
        });
        menu.appendChild(btn);
      };

      addItem(inZen ? "移出 Zen 专注" : "加入 Zen 专注", { active: inZen, dot: true }, () => {
        handleToggleZenTopic(hit.id, tp.title);
      });

      addItem(isCharPinned ? "取消固定人物" : "固定人物位置", { active: isCharPinned, dot: true }, () => {
        handleTogglePinCharacter(hit.id, tp.title);
      });

      addItem("查看话题详情", {}, () => {
        renderer.setSelected({ kind: "topic", id: hit.id });
        drawer.open("topic", hit.id, {
          anchor: renderer.getEntityScreenPoint("topic", hit.id),
          anchorBox: renderer.getEntityScreenRect("topic", hit.id),
          anchorClearance: 64,
        });
      });

      if (extra && extra.customPlaced && !isZenModeActive()) {
        addItem("恢复自动排布", {}, () => {
          handleResetTopicSheepPosition(hit.id, tp.title);
        });
      }

      if (tp.state !== "working" && tp.state !== "attention") {
        addItem(`收进${sc.barn}`, {}, () => {
          handleSendTopicToPen(hit.id, tp.title);
        });
      }

      // Quick single-topic zone override section inside context menu
      const availZones = store && typeof store.getZoneRules === "function" ? store.getZoneRules() : [];
      if (availZones.length > 0) {
        const curOverride = store && typeof store.getTopicZoneOverride === "function"
          ? store.getTopicZoneOverride(hit.id)
          : "";
        const zSep = document.createElement("div");
        zSep.className = "tcm-sep";
        const zLabel = document.createElement("div");
        zLabel.className = "tcm-section-label";
        zLabel.textContent = curOverride
          ? `牧区（已手动指定）`
          : `牧区（自动·${tp.autoZoneLabel || tp.zoneLabel || "日常其他"}）`;
        const zGrid = document.createElement("div");
        zGrid.className = "tcm-zone-grid";
        for (const z of availZones) {
          const zBtn = document.createElement("button");
          zBtn.type = "button";
          const isCur = tp.zoneId === z.id;
          zBtn.className = "tcm-zone-pill" + (isCur ? " active" : "");
          zBtn.dataset.zoneId = z.id;
          const zDot = document.createElement("span");
          zDot.className = "tcm-zone-dot";
          zDot.style.background = z.color;
          zDot.setAttribute("aria-hidden", "true");
          const zTxt = document.createElement("span");
          zTxt.textContent = z.name;
          zBtn.append(zDot, zTxt);
          zBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            closeTopicContextMenu();
            handleSetTopicZone(hit.id, z.id, tp.title);
          });
          zGrid.appendChild(zBtn);
        }
        if (curOverride) {
          const autoBtn = document.createElement("button");
          autoBtn.type = "button";
          autoBtn.className = "tcm-zone-pill tcm-zone-auto";
          autoBtn.textContent = "恢复自动";
          autoBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            closeTopicContextMenu();
            handleSetTopicZone(hit.id, null, tp.title);
          });
          zGrid.appendChild(autoBtn);
        }
        menu.append(zSep, zLabel, zGrid);
      }

      menu.classList.remove("hidden");
      contextMenuOpen = true;
      const stageRect = stageWrap.getBoundingClientRect();
      const mw = menu.offsetWidth || 176;
      const mh = menu.offsetHeight || 132;
      const left = Math.max(10, Math.min(stageRect.width - mw - 10, (screenPt?.x || 0) + 6));
      const top = Math.max(54, Math.min(stageRect.height - mh - 10, (screenPt?.y || 0) + 6));
      menu.style.left = `${Math.round(left)}px`;
      menu.style.top = `${Math.round(top)}px`;
    }

    function getActiveSkinCopy(skinIdOverride) {
      const sid = skinIdOverride
        || (Appearance && typeof Appearance.getSkin === "function"
          ? Appearance.getSkin()
          : (renderer && typeof renderer.getSkin === "function" ? renderer.getSkin() : "pasture"));
      if (SpritesMod && typeof SpritesMod.getSkinCopy === "function") {
        return SpritesMod.getSkinCopy(sid);
      }
      return {
        skinId: "pasture",
        isDefaultPasture: true,
        scene: "草原",
        barn: "羊圈",
        unit: "话题羊",
        counter: "只",
        hero: "边牧",
        silo: "粮仓",
        siloTooltip: "木谷仓 · 今日牧场收成",
        trough: "狗粮",
        troughTooltip: "狗粮储备 · 额度监测",
        troughDesc: "狗粮盆 = 5h 短期额度 · 麻布大粮袋 = 7d 长期额度",
        mailbox: "路边信箱",
        pending: "待我拍板",
        releaseVerb: "放回草原",
        releaseTooltip: (t) => `将「${t}」放回草原吃草`,
        sendToBarnVerb: "收进羊圈",
      };
    }

    function handleSendTopicToPen(topicKey, topicTitle) {
      const model = store.getModel();
      const tp = model?.allPens?.find((p) => p.key === topicKey);
      const label = topicTitle || tp?.title || topicKey;
      const sc = getActiveSkinCopy();
      if (tp && (tp.state === "working" || tp.state === "attention")) {
        showToast(`「${label}」正在执行或待拍板，暂不收进${sc.barn}`);
        return;
      }
      const archiveMeta = (tp && tp.isArchive) ? tp : undefined;
      store.sendTopicToPen(topicKey);
      showToast(`已将「${label}」收进${sc.barn}`, {
        actionLabel: "撤销",
        onAction: () => handleReleaseTopicToMeadow(topicKey, label, archiveMeta),
      });
    }

    function handleReleaseTopicToMeadow(topicKey, topicTitle, archiveMeta) {
      const model = store.getModel();
      const tp = model?.allPens?.find((p) => p.key === topicKey)
        || model?.barnTopics?.find((p) => p.key === topicKey);
      const label = topicTitle || tp?.title || topicKey;
      const sc = getActiveSkinCopy();
      const meta = archiveMeta || (tp && tp.isArchive ? tp : undefined);
      store.releaseTopicToMeadow(topicKey, undefined, meta);
      ensureTopicVisibleInActiveZone(topicKey, { silent: true });
      renderer.flyToTopic(topicKey, "#2a8c57");
      showToast(sc.isDefaultPasture ? `已将「${label}」放回草原吃草` : `已将「${label}」放回${sc.scene}`);
    }

    function handleTogglePinCharacter(topicKey, topicTitle) {
      const model = store.getModel();
      const tp = model?.allPens?.find((p) => p.key === topicKey);
      const label = topicTitle || tp?.title || topicKey;
      const curPos = typeof renderer.getSheepWorldPosition === "function"
        ? renderer.getSheepWorldPosition(topicKey)
        : null;
      const pinned = Boolean(store.togglePinCharacter && store.togglePinCharacter(topicKey, curPos));
      showToast(pinned ? `已固定「${label}」人物在当前位置` : `已取消固定「${label}」，恢复自然走动`);
      return pinned;
    }

    function handleMoveTopicSheep(topicKey, placed, topicTitle) {
      const model = store.getModel();
      const tp = model?.allPens?.find((p) => p.key === topicKey);
      const label = topicTitle || tp?.title || topicKey;
      if (!placed || !Number.isFinite(Number(placed.x)) || !Number.isFinite(Number(placed.y))) return;
      store.setCustomSheepPosition(topicKey, placed);
      if (store.isCharacterPinned && store.isCharacterPinned(topicKey)) {
        store.pinCharacter(topicKey, placed);
      }
      showToast(`已移动「${label}」到新位置`, {
        actionLabel: "恢复自动排布",
        onAction: () => handleResetTopicSheepPosition(topicKey, label),
      });
    }

    function handleResetTopicSheepPosition(topicKey, topicTitle) {
      const model = store.getModel();
      const tp = model?.allPens?.find((p) => p.key === topicKey);
      const label = topicTitle || tp?.title || topicKey;
      if (store.clearCustomSheepPosition(topicKey)) {
        showToast(`已恢复「${label}」自动排布`);
      }
    }

    function handleResortByActivity(opts) {
      if (Layout && typeof Layout.resetStickySpots === "function") {
        Layout.resetStickySpots();
      }
      if (opts && opts.clearCustom && store && typeof store.clearAllCustomSheepPositions === "function") {
        if (store.clearAllCustomSheepPositions()) return;
      }
      recomputeAndDraw(false);
    }

    const drawer = Drawer.createDrawer({
      root: $("popover"),
      arrowEl: $("popover-arrow"),
      titleEl: $("popover-title"),
      subEl: $("popover-sub"),
      extraEl: $("popover-head-extra"),
      agentsEl: $("popover-agents"),
      bodyEl: $("popover-body"),
      footEl: $("popover-foot"),
      widenBtn: $("popover-widen"),
      closeBtn: $("popover-close"),
      store,
      actions: Actions,
      settings,
      toast: showToast,
      onFocusTopic: (topicKey) => renderer.focusCollieOnTopic(topicKey, "router"),
      onSendToPen: handleSendTopicToPen,
      onReleaseToMeadow: handleReleaseTopicToMeadow,
      onToggleZenTopic: handleToggleZenTopic,
      onTogglePinCharacter: handleTogglePinCharacter,
      onSetTopicZone: handleSetTopicZone,
      onSelectPetVariant: selectPetVariant,
      onResortByActivity: handleResortByActivity,
      onFlyToTopic: (topicKey) => {
        if (isZenModeActive() && store.isZenTopic && !store.isZenTopic(topicKey)) {
          setZenMode(false, { skipCamera: true });
        }
        ensureTopicVisibleInActiveZone(topicKey);
        const landing = renderer.flyToTopic(topicKey, undefined, { durationMs: 1800 });
        drawer.open("topic", topicKey, {
          anchor: landing ? landing.anchor : renderer.getEntityScreenPoint("topic", topicKey),
          anchorBox: landing ? landing.anchorBox : renderer.getEntityScreenRect("topic", topicKey),
          anchorClearance: 64,
        });
      },
      onClose: () => renderer.setSelected(null),
      onDrawerStateChange: () => syncStageStrip(),
    });

    const StageStripMod = global.ColliePastureStageStrip;
    let stageStrip = null;
    function syncStageStrip(explicitModel) {
      if (!stageStrip) return;
      const model = explicitModel || (store && typeof store.getModel === "function" ? store.getModel() : null);
      const topics = model ? getVisibleMeadowPool(model) : [];
      const activeKey = typeof drawer.getActiveTopicKey === "function" ? drawer.getActiveTopicKey() : "";
      const primaryKey = typeof drawer.getPrimaryTopicKey === "function" ? drawer.getPrimaryTopicKey() : "";
      const pinnedKeys = typeof drawer.getPinnedTopicKeys === "function" ? drawer.getPinnedTopicKeys() : [];
      stageStrip.update({
        topics,
        activeTopicKey: activeKey,
        primaryTopicKey: primaryKey,
        pinnedTopicKeys: pinnedKeys,
        gameModeActive: Boolean(activeGameSession),
      });
    }
    if (StageStripMod && typeof StageStripMod.createStageStrip === "function") {
      stageStrip = StageStripMod.createStageStrip({
        stripEl: $("stage-strip"),
        listEl: $("stage-strip-list"),
        countEl: $("stage-strip-count"),
        collapseBtn: $("stage-strip-collapse"),
        countPrefBtn: $("stage-strip-count-btn"),
        overflowBtn: $("stage-strip-overflow"),
        toggleBtn: $("stage-strip-toggle"),
        toggleBadgeEl: $("stage-strip-toggle-badge"),
        initialMaxCards: settings.get("stageStripMaxCards"),
        getSkinId: () => (typeof renderer.getSkin === "function" ? renderer.getSkin() : "pasture"),
        formatDuration: Store && Store.formatDuration,
        onSelectTopic: (topicKey, tp, st, meta) => {
          const color = st && st.color ? st.color : "#2a8c57";
          const landing = renderer.flyToTopic(topicKey, color, { durationMs: 1600 });
          renderer.setSelected({ kind: "topic", id: topicKey });
          drawer.open("topic", topicKey, {
            anchor: landing ? landing.anchor : renderer.getEntityScreenPoint("topic", topicKey),
            anchorBox: landing ? landing.anchorBox : renderer.getEntityScreenRect("topic", topicKey),
            anchorClearance: 64,
            stageFromRect: meta && meta.sourceRect ? meta.sourceRect : null,
          });
          syncStageStrip();
        },
        onHoverTopic: (topicKey, tp, st) => {
          if (!topicKey) return;
          if (typeof renderer.highlightEntity === "function") {
            renderer.highlightEntity("topic", topicKey, (st && st.color) || "#2a8c57", 1400);
          }
        },
        onTogglePinDrawer: (topicKey) => {
          const pinnedKeys = typeof drawer.getPinnedTopicKeys === "function" ? drawer.getPinnedTopicKeys() : [];
          if (pinnedKeys.includes(topicKey)) {
            if (typeof drawer.unpinTopic === "function") drawer.unpinTopic(topicKey);
          } else {
            if (typeof drawer.pinTopic === "function") drawer.pinTopic(topicKey);
          }
          syncStageStrip();
        },
        onOverflowClick: () => {
          if (searchPalette && typeof searchPalette.open === "function") {
            searchPalette.open({ focus: true });
          }
        },
        onMaxCardsChange: (nextPref) => {
          settings.set("stageStripMaxCards", nextPref, { source: "stageStrip" });
          if (settingsModal && typeof settingsModal.sync === "function") settingsModal.sync();
        },
        onOpenSettings: () => {
          if (settingsModal && typeof settingsModal.focusSetting === "function") {
            settingsModal.focusSetting("stageStripMaxCards");
          } else if (settingsModal && typeof settingsModal.open === "function") {
            settingsModal.open();
          }
        },
      });
      if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
        window.addEventListener("resize", () => {
          if (stageStrip) stageStrip.handleResize();
        });
      }
    }

    function anchorFromElement(el) {
      const stageRect = $("stage-wrap").getBoundingClientRect();
      if (!el || typeof el.getBoundingClientRect !== "function") {
        return { x: stageRect.width * 0.5, y: stageRect.height * 0.45 };
      }
      const r = el.getBoundingClientRect();
      return {
        x: r.left - stageRect.left + r.width * 0.5,
        y: r.top - stageRect.top + r.height * 0.5,
      };
    }

    function recomputeAndDraw(shouldFit) {
      const model = store.getModel();
      if (!model) return;
      const hostCoat = Appearance ? Appearance.getState().coat : "border-collie";
      const zenOn = isZenModeActive();
      const zenKeys = store.getZenTopicKeys ? store.getZenTopicKeys() : [];
      const activeZoneId = getActiveZoneId();
      currentLayout = Layout.computeLayout(model, viewMode, {
        expandedTopicKey,
        hostCoat,
        activitySortMode,
        zenMode: zenOn,
        zenTopicKeys: zenKeys,
        activeZoneId,
      });
      renderer.setData(model, currentLayout, viewMode);
      if (shouldFit) {
        if (zenOn && typeof renderer.focusZenCenter === "function") renderer.focusZenCenter(true);
        else renderer.fitWorld(true);
      }
    }

    function formatSourceLabel(env) {
      if (!env) return "本机时钟";
      return env.source === "open-meteo" ? "Open-Meteo" : env.source === "wttr" ? "wttr.in" : "本机时钟";
    }

    function syncEnvironmentTheme(wState) {
      if (!wState || typeof Appearance.setAutoTheme !== "function") return;
      if (wState.previewId || (autoEnvEnabled && !manualThemeOverride)) {
        const want = wState.useNightBackdrop ? "dark" : "light";
        Appearance.setAutoTheme(want);
      } else {
        Appearance.setAutoTheme(null);
      }
    }

    function syncWindCssVars(wState) {
      const wm = global.ColliePastureWeather;
      if (typeof document === "undefined" || !wm || typeof wm.computeWindCssVars !== "function") return;
      const ws = wState || (renderer && typeof renderer.getWeatherState === "function" ? renderer.getWeatherState() : null);
      const effectiveWind = (ws && ws.windOverrideKmh !== null && ws.windOverrideKmh !== undefined && typeof wm.computeWindCoupling === "function")
        ? wm.computeWindCoupling(ws.windOverrideKmh)
        : ws;
      const paused = !effectsEnabled || reducedMotion;
      const spec = wm.computeWindCssVars(effectiveWind, paused);
      const sig = `${spec.tier}|${paused ? 1 : 0}|${spec.vars["--wind-kmh"]}|${spec.vars["--wind-duration"]}|${spec.vars["--wind-amp"]}|${spec.vars["--wind-windmill-duration"]}`;
      if (sig === lastWindCssSig) return;
      lastWindCssSig = sig;
      const rootEl = document.documentElement;
      if (!rootEl) return;
      rootEl.dataset.windTier = spec.tier;
      rootEl.dataset.ecoMode = paused ? "1" : "0";
      for (const [k, v] of Object.entries(spec.vars)) {
        rootEl.style.setProperty(k, v);
      }
    }

    function renderWeatherPopover(wState) {
      const ws = wState || renderer.getWeatherState();
      const env = currentEnv || ws?.environment;
      const wpIcon = $("wp-icon");
      const wpSummary = $("wp-summary");
      const wpLoc = $("wp-loc");
      const wpBadge = $("wp-mode-badge");
      const wpTime = $("wp-time");
      const wpWind = $("wp-wind");
      const wpSun = $("wp-sun");
      const wpSource = $("wp-source");
      const wpAuto = $("wp-auto-toggle");
      const wpClear = $("wp-clear-preview");
      const wpGrid = $("wp-preview-grid");

      const tempC = env?.weather?.temperature_c;
      const hasTemp = tempC !== null && tempC !== undefined && Number.isFinite(Number(tempC));
      const tempText = hasTemp ? `${Math.round(Number(tempC))}°C` : "";
      const WeatherMod = global.ColliePastureWeather;
      const pvObj = ws?.previewId && WeatherMod
        ? WeatherMod.PREVIEW_OPTIONS.find((p) => p.id === ws.previewId)
        : null;

      if (wpIcon) wpIcon.textContent = ws?.icon || "☀";
      if (wpSummary) {
        if (pvObj) {
          wpSummary.textContent = `预览 · ${pvObj.fullLabel}`;
        } else {
          const condLbl = env?.weather?.label || ws?.shortLabel || "晴朗";
          wpSummary.textContent = tempText ? `${condLbl} · ${tempText}` : condLbl;
        }
      }
      if (wpLoc) {
        if (envLoading) {
          wpLoc.textContent = "正在获取定位与实时天气…";
        } else if (env?.location?.city) {
          const parts = [env.location.city];
          if (env.location.region && env.location.region !== env.location.city && !env.location.region.startsWith(env.location.city)) {
            parts.push(env.location.region);
          }
          const srcTag = env.location?.source || env.location_source;
          const locKind = srcTag === "pinned"
            ? "已固定"
            : srcTag === "browser"
              ? "浏览器定位"
              : srcTag === "local"
                ? "本机时区"
                : "IP定位";
          wpLoc.textContent = `${parts.join(" · ")}（${locKind}）`;
        } else {
          wpLoc.textContent = "本机时钟（降级）";
        }
      }
      if (wpBadge) {
        if (ws?.previewId) {
          wpBadge.className = "badge attention";
          wpBadge.textContent = "预览中";
        } else if (autoEnvEnabled && !manualThemeOverride) {
          wpBadge.className = "badge working";
          wpBadge.textContent = "自动环境";
        } else {
          wpBadge.className = "badge";
          wpBadge.textContent = "手动模式";
        }
      }
      if (wpTime) {
        const hhmm = env?.time?.local_hhmm || "--:--";
        const pLbl = env?.time?.period_label || "";
        wpTime.textContent = pLbl ? `${hhmm} · ${pLbl}` : hhmm;
      }
      if (wpWind) {
        const hasWindOverride = ws?.windOverrideKmh !== null && ws?.windOverrideKmh !== undefined;
        const hasWindPreview = hasWindOverride || Boolean(ws?.previewId);
        const rawKmh = hasWindOverride
          ? ws.windOverrideKmh
          : (ws?.previewId && pvObj ? pvObj.windKmh : (env?.weather?.wind_speed_kmh ?? ws?.windKmh));
        const hum = env?.weather?.humidity_pct;
        const hasKmh = rawKmh !== null && rawKmh !== undefined && Number.isFinite(Number(rawKmh));
        const tierLbl = hasKmh && WeatherMod && typeof WeatherMod.classifyWindTier === "function"
          ? WeatherMod.classifyWindTier(Number(rawKmh)).label
          : (ws?.windTierLabel || "");
        const wStr = hasKmh ? `${Math.round(Number(rawKmh))} km/h${tierLbl ? " " + tierLbl : ""}` : "--";
        const hStr = hasWindPreview
          ? "预览"
          : (Number.isFinite(Number(hum)) ? `${Math.round(Number(hum))}%` : "--");
        wpWind.textContent = `${wStr} · ${hStr}`;
      }
      if (wpSun) {
        const sr = env?.time?.sunrise || "06:15";
        const ss = env?.time?.sunset || "18:30";
        wpSun.textContent = `${sr} / ${ss}`;
      }
      if (wpSource) wpSource.textContent = formatSourceLabel(env);

      if (wpAuto) {
        const on = Boolean(autoEnvEnabled && !manualThemeOverride);
        wpAuto.classList.toggle("active", on);
        wpAuto.setAttribute("aria-checked", String(on));
      }
      if (wpClear) wpClear.classList.toggle("hidden", !ws?.previewId && (ws?.windOverrideKmh === null || ws?.windOverrideKmh === undefined));

      if (wpGrid) {
        for (const btn of wpGrid.querySelectorAll(".wp-chip")) {
          btn.classList.toggle("active", btn.dataset.previewId === (ws?.previewId || ""));
        }
      }
      const wpClearWind = $("wp-clear-wind");
      const hasWindOverride = ws?.windOverrideKmh !== null && ws?.windOverrideKmh !== undefined;
      if (wpClearWind) wpClearWind.classList.toggle("hidden", !hasWindOverride);
      const wpWindGrid = $("wp-wind-grid");
      if (wpWindGrid) {
        const activeKmh = hasWindOverride ? Math.round(Number(ws.windOverrideKmh)) : null;
        for (const btn of wpWindGrid.querySelectorAll(".wp-chip")) {
          btn.classList.toggle("active", activeKmh !== null && Number(btn.dataset.windKmh) === activeKmh);
        }
      }

      const activePin = pinnedLocation || env?.pinned_location || null;
      const wpUnpin = $("wp-unpin");
      const wpPinnedBar = $("wp-pinned-bar");
      const wpPinnedText = $("wp-pinned-text");
      const wpQuick = $("wp-quick-cities");
      if (wpUnpin) {
        wpUnpin.classList.toggle("hidden", !activePin);
        wpUnpin.disabled = pinSaving;
      }
      if (wpPinnedBar) {
        wpPinnedBar.classList.toggle("hidden", !activePin);
      }
      if (wpPinnedText && activePin) {
        const sub = [activePin.region, activePin.country]
          .filter((v, idx, arr) => v && v !== activePin.name && arr.indexOf(v) === idx)
          .join(" · ");
        wpPinnedText.textContent = sub ? `已固定：${activePin.name}（${sub}）` : `已固定：${activePin.name}`;
      }
      if (wpQuick) {
        const pinnedName = activePin?.name || "";
        for (const chip of wpQuick.querySelectorAll(".wp-city-chip")) {
          chip.classList.toggle("active", Boolean(pinnedName) && chip.dataset.cityName === pinnedName);
          chip.disabled = pinSaving;
        }
      }
      const refreshBtn = $("wp-refresh");
      if (refreshBtn && !envLoading) {
        refreshBtn.textContent = activePin ? "↻ 刷新固定天气" : "↻ 重新定位刷新";
        refreshBtn.title = activePin
          ? `刷新已固定城市「${activePin.name}」的实时天气与日出日落`
          : "重新获取浏览器或 IP 定位并刷新实时天气";
      }
    }

    function updateWeatherPill(wState) {
      if (!wState) return;
      const btn = $("btn-weather");
      const ic = $("weather-icon");
      const tmp = $("weather-temp");
      const lb = $("weather-label");
      const env = currentEnv || wState.environment;
      const tempC = env?.weather?.temperature_c;
      const hasTemp = !wState.previewId && tempC !== null && tempC !== undefined && Number.isFinite(Number(tempC));
      if (ic) ic.textContent = wState.icon || "☀";
      if (tmp) {
        if (hasTemp) {
          tmp.textContent = `${Math.round(Number(tempC))}°`;
          tmp.classList.remove("hidden");
        } else {
          tmp.textContent = "";
          tmp.classList.add("hidden");
        }
      }
      if (lb) {
        if (wState.previewId) {
          lb.textContent = wState.shortLabel || wState.label || "预览";
        } else if (autoEnvEnabled && !manualThemeOverride && env) {
          const city = env.location?.city && env.location.city !== "本机时钟" && env.location.city !== "本机位置"
            ? env.location.city
            : "";
          const periodLbl = env.time?.period_label || wState.shortLabel || "白天";
          lb.textContent = city ? `${city}·${periodLbl}` : periodLbl;
        } else {
          lb.textContent = wState.shortLabel || wState.label || "自动";
        }
      }
      if (btn) {
        btn.classList.toggle("is-preview", Boolean(wState.previewId || (wState.windOverrideKmh !== null && wState.windOverrideKmh !== undefined)));
        btn.classList.toggle("is-open", weatherPopoverOpen);
      }
      syncEnvironmentTheme(wState);
      syncWindCssVars(wState);
      if (weatherPopoverOpen) renderWeatherPopover(wState);
    }

    function renderTooltip(hit, sx, sy) {
      if (!hit || drawer.isOpen()) {
        tooltip.classList.remove("visible");
        return;
      }
      const model = store.getModel();
      let title = "", meta = "", body = "";
      if (hit.kind === "topic") {
        const tp = hit.data;
        const scHover = getActiveSkinCopy();
        const formatted = formatTopicTooltip(tp, {
          barnName: scHover.barn,
          inZen: Boolean(store.isZenTopic && store.isZenTopic(tp.key)),
          hasCustomPos: Boolean(model?.customSheepPositions && model.customSheepPositions[tp.key]),
          formatTokenShort: Store.formatTokenShort,
        });
        title = formatted.title;
        meta = formatted.meta;
        body = formatted.body;
      } else if (hit.kind === "collie") {
        const r = model?.router;
        const look = Appearance.getState();
        const petName = model?.identity?.displayName || "Collie";
        const petCtrlMode = (Drawer && typeof Drawer.resolveWhistlePetControlMode === "function")
          ? Drawer.resolveWhistlePetControlMode(getActiveSkinConfig()).mode
          : "coat";
        title = `${petName} (${r?.alive ? r.status : "离线"})`;
        meta = `${r?.kind || "claude"}${r?.model ? " · " + r.model : ""} · Context ${r?.contextPct || 0}%`
          + (petCtrlMode === "coat" ? ` · 毛色 ${look.coat}` : "");
        const actionHint = `点击打开 ${petName} 输入框发起新话题（主角与更多配置在右上角 ⚙ 设置）`;
        body = (r?.contextWindow ? `精确上下文：${Store.formatTokenExact(r.contextUsed)} / ${Store.formatTokenExact(r.contextWindow)} tokens\n` : "")
          + actionHint;
      } else if (hit.kind === "mailbox") {
        const mb = hit.data;
        const mbFallback = getActiveSkinLabels().mailboxTooltip || "路边木信箱";
        title = mb.attentionCount > 0 ? `待你拍板 (${mb.attentionCount})` : mb.reviewCount > 0 ? `待阅便签 (${mb.reviewCount})` : mbFallback;
        meta = mb.cards[0]?.topic || "主线";
        body = mb.cards.length
          ? (mb.cards[0]?.summary || "").slice(0, 110) + "\n点击原地拍板或已阅收起"
          : "当前无待拍板卡片，风和日丽";
      } else if (hit.kind === "silo") {
        const t = model?.tokens;
        title = getActiveSkinLabels().siloTooltip || "木谷仓 · 今日牧场收成";
        meta = `今日 ${Store.formatTokenShort(t?.todayTokens)} · 近7日 ${Store.formatTokenShort(t?.weekTokens)}`;
        body = `今日精确：${Store.formatTokenExact(t?.todayTokens)} tokens\n近7日精确：${Store.formatTokenExact(t?.weekTokens)} tokens\n点击查看 24h 活跃柱状图与 Top 3 话题`;
      } else if (hit.kind === "trough") {
        const q = model?.quota;
        const fmtPct = (w) => {
          if (!w || w.remaining_pct === undefined || w.remaining_pct === null) return "--";
          const r = Math.round(Number(w.remaining_pct) * 10) / 10;
          return `${Number.isInteger(r) ? r : r.toFixed(1)}%`;
        };
        const skLbls = getActiveSkinLabels();
        title = skLbls.troughTooltip || "狗粮储备 · 额度监测";
        meta = q?.available
          ? `${q.primaryName} · 5h ${fmtPct(q.w5h)} · 7d ${fmtPct(q.w7d)}`
          : "未接滚动额度监控";
        const bodyLines = [skLbls.troughDesc || "狗粮盆 = 5h 短期额度 · 麻布大粮袋 = 7d 长期额度"];
        if (q?.costDisplay?.visible) {
          bodyLines.push(`费用摘要：${q.costDisplay.hidden ? "已隐藏" : q.costDisplay.text}`);
        }
        bodyLines.push("点击切换主显示 Provider、配置费用显示与重置倒计时");
        body = bodyLines.join("\n");
      } else if (hit.kind === "overlay-pin") {
        const pinned = Boolean(hit.data && hit.data.pinned);
        const label = hit.id === "silo" ? "谷仓 Token 卡片" : "狗粮额度卡片";
        title = pinned ? `取消固定 · ${label}` : `固定显示 · ${label}`;
        meta = pinned ? "当前已常驻显示" : "当前仅悬浮弹出";
        body = pinned ? "点击图钉取消固定，移开鼠标后自动收起" : "点击图钉将该卡片常驻固定在草原上方";
      } else if (hit.kind === "barn") {
        const sc = getActiveSkinCopy();
        title = getActiveSkinLabels().barnTooltip || `${sc.barn} · 历史话题`;
        meta = `${sc.barn}历史话题 ${model?.counts?.barn || 0} 个（次级页可查 ${model?.counts?.barnAgents || 0} 个归档 Agent）`;
        body = `点击查阅${sc.barn}历史话题或按需查看归档 Agent`;
      } else if (hit.kind === "island") {
        const m = hit.data.machine;
        title = `${m.name}`;
        meta = `${m.local ? "本机 Hub" : "远端节点"} · ${m.online ? "在线" : "离线"} · ${(hit.data.topics || []).length} 话题`;
        body = "点击查看该机器 Agent 或定向派活";
      } else if (hit.kind === "peer") {
        const p = hit.data || {};
        title = `${p.name || hit.id} [${p.online ? "在线串门" : "离线小憩"}]`;
        const metaParts = [p.online ? "已配对狗友 · 在线" : "已配对狗友 · 离线"];
        if (Number(p.todayCount || 0) > 0) metaParts.push(`今日往来 ${p.todayCount} 条`);
        meta = metaParts.join(" · ");
        const bodyParts = [];
        if (p.note) bodyParts.push(p.note);
        if (p.greetingText) bodyParts.push(`最新来信：${p.greetingText}`);
        bodyParts.push("点击打开狗友私信（手动发送，不自动回复）");
        body = bodyParts.join("\n");
      }

      tooltip.replaceChildren();
      const tt = document.createElement("div"); tt.className = "tooltip-title"; tt.textContent = title;
      const tm = document.createElement("div"); tm.className = "tooltip-meta"; tm.textContent = meta;
      const tb = document.createElement("div"); tb.className = "tooltip-body"; tb.textContent = body;
      tooltip.append(tt, tm, tb);

      const stageRect = $("stage-wrap").getBoundingClientRect();
      const left = Math.min(stageRect.width - 320, Math.max(12, sx + 14));
      const top = Math.min(stageRect.height - 140, Math.max(54, sy + 14));
      tooltip.style.left = `${left}px`;
      tooltip.style.top = `${top}px`;
      tooltip.classList.add("visible");
    }

    const renderer = Renderer.createRenderer({
      canvas: $("pasture-canvas"),
      minimapCanvas: $("minimap-canvas"),
      minimapWrap: $("minimap-wrap"),
      onHover: renderTooltip,
      onWeatherChange: updateWeatherPill,
      onCelebrate: (topicKey) => {
        if (topicKey) celebratedTopicsInTick.add(String(topicKey));
        if (typeof sound.playEvent === "function") sound.playEvent("sheep");
        else if (typeof sound.playSheepBaa === "function") sound.playSheepBaa();
        else sound.playChime("complete");
      },
      onDropTopicToBarn: handleSendTopicToPen,
      onMoveTopicSheep: handleMoveTopicSheep,
      onResetTopicSheepPosition: handleResetTopicSheepPosition,
      onTopicContextMenu: openTopicContextMenu,
      onFreePastureHint: (() => {
        let lastHintAt = 0;
        return (_reason, tp) => {
          const nowMs = Date.now();
          if (nowMs - lastHintAt < FREE_PASTURE_HINT_COOLDOWN_MS) return;
          lastHintAt = nowMs;
          const sc = getActiveSkinCopy();
          showToast(formatFreePastureHintMessage(tp, sc.barn));
        };
      })(),
      onClick: (hit, worldPt, screenInfo) => {
        tooltip.classList.remove("visible");
        closeTopicContextMenu();
        closeZenPopover();
        if (!hit) {
          if (drawer.isOpen()) {
            drawer.close();
          } else if (activeFilter || (renderer.hasActiveFilter && renderer.hasActiveFilter())) {
            clearAllSpotlightFilters();
          }
          if (expandedTopicKey) {
            expandedTopicKey = null;
            recomputeAndDraw(false);
          }
          return;
        }
        const anchor = screenInfo ? (screenInfo.anchor || { x: screenInfo.x, y: screenInfo.y }) : undefined;
        const anchorBox = screenInfo ? screenInfo.anchorBox : null;
        const popOpts = { anchor, anchorBox, anchorClearance: 64 };
        if (hit.kind === "topic") {
          if (hit.data && hit.data.isTimerOnly) {
            renderer.setSelected({ kind: "topic", id: hit.id });
            drawer.open("windmill", "", popOpts);
          } else {
            renderer.setSelected({ kind: "topic", id: hit.id });
            drawer.open("topic", hit.id, popOpts);
          }
        } else if (hit.kind === "collie") {
          renderer.setSelected({ kind: "collie", id: "collie" });
          drawer.open("whistle", "", { tab: "say", ...popOpts });
        } else if (hit.kind === "mailbox") {
          drawer.open("decision", hit.data.penKey, popOpts);
        } else if (hit.kind === "island") {
          drawer.open("island", hit.data.machine.id, popOpts);
        } else if (hit.kind === "barn") {
          drawer.open("barn", "", popOpts);
        } else if (hit.kind === "trough") {
          drawer.open("trough", "", popOpts);
        } else if (hit.kind === "silo") {
          drawer.open("silo", "", popOpts);
        } else if (hit.kind === "peer") {
          renderer.setSelected({ kind: "peer", id: hit.id });
          drawer.open("peer", hit.id, popOpts);
        }
      },
      onDoubleClick: (hit, worldPt, screenInfo) => {
        tooltip.classList.remove("visible");
        const anchor = screenInfo ? { x: screenInfo.x, y: screenInfo.y } : undefined;
        if (!hit) {
          renderer.triggerWhistle();
          sound.playWhistle();
          drawer.open("whistle", "", { tab: "say", anchor });
        } else if (hit.kind === "collie") {
          const rx = renderer.petEntity("collie", "collie");
          if (typeof sound.playEvent === "function") sound.playEvent("hero", { force: true });
          else if (typeof sound.playDogBark === "function") sound.playDogBark({ force: true });
          else sound.playPet();
          const petName = store.getModel()?.identity?.displayName || "Collie";
          if (rx) showToast(`摸了摸 ${petName}：${rx.bubble}`);
        } else if (hit.kind === "topic") {
          const rx = renderer.petEntity("topic", hit.id);
          if (typeof sound.playEvent === "function") sound.playEvent("sheep", { force: true });
          else if (typeof sound.playSheepBaa === "function") sound.playSheepBaa({ force: true });
          else sound.playPet();
          if (rx) showToast(`摸了摸「${hit.data?.title || hit.id}」：${rx.bubble}`);
        } else if (hit.kind === "island") {
          const rect = hit.data.focusRect || hit.data;
          renderer.focusWorldRect(rect.x, rect.y, rect.w, rect.h);
        } else if (hit.kind === "peer") {
          const rx = renderer.petEntity("peer", hit.id);
          if (typeof sound.playEvent === "function") sound.playEvent("hero", { force: true });
          else if (typeof sound.playDogBark === "function") sound.playDogBark({ force: true });
          else sound.playPet();
          if (rx) showToast(`摸了摸串门狗友「${hit.data?.name || hit.id}」：${rx.bubble}`);
        }
      },
      onStats: ({ scale, tier }) => {
        $("foot-zoom").textContent = `${Math.round(scale * 100)}%`;
        // Keep bottom-left clean like a polished product: only show subtle "输入静默" while typing, never raw debug FPS numbers
        $("foot-fps").textContent = (tier && tier.includes("输入静默")) ? "输入静默" : "";
      },
    });
    if (typeof renderer.setNotifyOnlyOnTaskFinish === "function") {
      renderer.setNotifyOnlyOnTaskFinish(Boolean(settings.get("notifyOnlyOnTaskFinish")));
    }

    function getActiveSkinConfig() {
      const activeId = (Appearance && typeof Appearance.getSkin === "function")
        ? Appearance.getSkin()
        : (renderer && typeof renderer.getSkin === "function" ? renderer.getSkin() : "pasture");
      return (SpritesMod && typeof SpritesMod.getSkinConfig === "function")
        ? SpritesMod.getSkinConfig(activeId)
        : { id: "pasture", label: "水彩草原", shortLabel: "草原", scene: { labels: {} } };
    }

    function getActiveSkinLabels() {
      const cfg = getActiveSkinConfig();
      return (cfg && cfg.scene && cfg.scene.labels) || {};
    }

    function syncGameButtonSupportUI(skinCfg) {
      const gBtn = $("btn-game");
      if (!gBtn) return;
      const sid = (skinCfg && skinCfg.id) || "pasture";
      const supported = GameMod && typeof GameMod.hasAnySupportedGame === "function"
        ? GameMod.hasAnySupportedGame(sid, skinCfg)
        : true;
      gBtn.classList.toggle("is-unsupported", !supported);
      gBtn.dataset.gameSupported = supported ? "1" : "0";
      if (!supported) {
        gBtn.title = `当前皮肤「${skinCfg?.label || sid}」暂不支持游戏（点击查看说明）`;
      } else {
        gBtn.title = "游乐模式（牧羊赶圈 / 跳山羊 / 草原数羊眼力王 · 纯前端零侵入）";
      }
    }

    function syncSkinUI(activeSkinId, opts) {
      const cfg = (activeSkinId && SpritesMod && typeof SpritesMod.getSkinConfig === "function")
        ? SpritesMod.getSkinConfig(activeSkinId)
        : getActiveSkinConfig();
      if (sound && typeof sound.setSkinAudio === "function") {
        sound.setSkinAudio(cfg && cfg.audio ? cfg.audio : null);
      }
      if (typeof syncSoundBtn === "function") syncSoundBtn();
      if (typeof syncBgmBtn === "function") syncBgmBtn();
      const sc = getActiveSkinCopy(cfg && cfg.id);
      const skinLbl = $("skin-label");
      const skinBtn = $("btn-skin");
      if (skinLbl) skinLbl.textContent = cfg.shortLabel || cfg.label || "草原";
      if (skinBtn) {
        skinBtn.title = `画风皮肤：${cfg.label || cfg.id}（点击一键切换）`;
        skinBtn.classList.toggle("is-open", skinPopoverOpen);
      }
      const gameSkinLbl = $("game-skin-label");
      if (gameSkinLbl) gameSkinLbl.textContent = cfg.shortLabel || cfg.label || "草原";
      const barnBtn = $("btn-barn");
      if (barnBtn) {
        const cntEl = $("cnt-barn");
        const cntTxt = cntEl ? cntEl.textContent : "0";
        barnBtn.title = `查看${sc.barn}历史话题与归档唤回`;
        if (cntEl) {
          barnBtn.replaceChildren(document.createTextNode(`${sc.barn} `), cntEl);
          cntEl.textContent = cntTxt;
        }
      }
      const quotaBtn = $("hud-quota");
      if (quotaBtn) {
        const qLbl = quotaBtn.querySelector(".label");
        if (qLbl) qLbl.textContent = sc.trough;
        quotaBtn.title = `点击查看${sc.troughTooltip}（${sc.troughDesc}）与手动刷新`;
      }
      const siloBtn = $("hud-silo");
      if (siloBtn) {
        const sLbl = siloBtn.querySelector(".label");
        if (sLbl) sLbl.textContent = sc.silo;
        siloBtn.title = `点击查看${sc.siloTooltip}`;
      }
      const brandText = document.querySelector(".brand-text");
      if (brandText) {
        brandText.textContent = sc.isDefaultPasture ? "青青草原" : sc.scene;
      }
      const whistleBtn = $("btn-whistle");
      if (whistleBtn) {
        const wText = `♪ ${sc.isDefaultPasture ? "吹哨" : (sc.rallyShort || "集合")}`;
        whistleBtn.textContent = wText;
        whistleBtn.title = `快捷键 N：打开统筹台发起新话题或召集${sc.unit}`;
      }
      const viewTopicBtn = $("view-topic");
      if (viewTopicBtn) {
        viewTopicBtn.textContent = sc.isDefaultPasture ? "话题羊群" : `活跃${sc.unit}`;
        viewTopicBtn.title = `快捷键 V：每${sc.counter}${sc.unit}代表一个活跃话题`;
      }
      const btnSearchEl = $("btn-search");
      if (btnSearchEl) {
        const keyHint = (global.ColliePastureSearch && global.ColliePastureSearch.isMacPlatform()) ? "⌘K" : "Ctrl+K";
        btnSearchEl.title = `搜索${sc.scene}、${sc.barn}与全库历史话题及回复内容（快捷键 / 或 ${keyHint}）`;
      }
      const emptyHint = $("empty-hint");
      if (emptyHint) {
        const span = emptyHint.querySelector("span");
        if (span) {
          span.replaceChildren(
            document.createTextNode(`${sc.scene}风和日丽，暂无活跃话题 · 点击${sc.hero}或按 `),
            (() => { const k = document.createElement("span"); k.className = "kbd"; k.textContent = "N"; return k; })(),
            document.createTextNode(" 即可发起第一个话题")
          );
        }
      }
      if (typeof syncLabelsBtn === "function") syncLabelsBtn();
      syncGameButtonSupportUI(cfg);
      if (gamePopoverOpen && typeof renderGamePopover === "function") {
        renderGamePopover();
      }
      let exitedUnsupportedGame = false;
      if (activeGameSession) {
        const supported = GameMod && typeof GameMod.isGameSupportedForSkin === "function"
          ? GameMod.isGameSupportedForSkin(activeGameId, cfg.id, cfg)
          : true;
        if (!supported) {
          exitedUnsupportedGame = exitGameMode();
          if (!(opts && opts.suppressUnsupportedToast)) {
            showToast(`已切换画风：${cfg.label || cfg.id}（当前皮肤暂不支持游戏，已安全返回${sc.scene}）`);
          }
        } else if (typeof activeGameSession.setSkin === "function") {
          activeGameSession.setSkin(cfg.id);
          if (typeof populateGameSelector === "function") populateGameSelector();
          if (lastGameSummary && activeGameSession.getPhase && activeGameSession.getPhase() === "finished") {
            const nextTheme = GameMod ? GameMod.getGameTheme(activeGameId, cfg.id, cfg) : null;
            if (nextTheme) {
              const v = typeof nextTheme.verdict === "function" ? nextTheme.verdict(lastGameSummary) : null;
              showGameResult({
                ...lastGameSummary,
                skinId: cfg.id,
                title: nextTheme.title,
                scoreVerb: nextTheme.scoreVerb,
                caughtStatLabel: nextTheme.caughtStatLabel || lastGameSummary.caughtStatLabel,
                verdictTitle: v ? v.title : lastGameSummary.verdictTitle,
                verdictSubtitle: v ? v.subtitle : lastGameSummary.verdictSubtitle,
              });
            }
          }
        }
      }
      const listEl = $("skin-list");
      if (listEl) {
        for (const item of listEl.querySelectorAll(".sp-item")) {
          const isAct = item.dataset.skinId === cfg.id;
          item.classList.toggle("active", isAct);
          item.setAttribute("aria-checked", String(isAct));
        }
        for (const vWrap of listEl.querySelectorAll(".sp-variants")) {
          const sid = vWrap.dataset.skinId;
          const isSkinAct = sid === cfg.id;
          vWrap.classList.toggle("is-skin-active", isSkinAct);
          const selId = (SpritesMod && typeof SpritesMod.getSelectedPetVariantId === "function")
            ? SpritesMod.getSelectedPetVariantId(sid)
            : null;
          for (const pill of vWrap.querySelectorAll(".sp-variant-pill")) {
            const vAct = pill.dataset.variantId === selId;
            pill.classList.toggle("active", vAct);
            pill.setAttribute("aria-checked", String(vAct));
          }
        }
      }
      if (typeof syncSoundBtn === "function") syncSoundBtn();
      return { exitedUnsupportedGame };
    }

    function closeSkinPopover() {
      if (!skinPopoverOpen) return;
      skinPopoverOpen = false;
      const pop = $("skin-popover");
      const btn = $("btn-skin");
      if (pop) pop.classList.add("hidden");
      if (btn) {
        btn.setAttribute("aria-expanded", "false");
        btn.classList.remove("is-open");
      }
    }

    let lastSkinsFetchAt = 0;
    async function fetchExternalSkins(opts) {
      const force = Boolean(opts && opts.force);
      const now = Date.now();
      if (!force && now - lastSkinsFetchAt < 1500) {
        return SpritesMod ? SpritesMod.listSkins() : [];
      }
      lastSkinsFetchAt = now;
      if (typeof fetch !== "function" || !SpritesMod || typeof SpritesMod.registerExternalSkins !== "function") {
        return SpritesMod ? SpritesMod.listSkins() : [];
      }
      try {
        const res = await fetch("./api/skins", {
          headers: { Accept: "application/json", "X-Collie-Pasture": "1" },
          cache: "no-store",
        });
        if (!res.ok) return SpritesMod.listSkins();
        const data = await res.json();
        const list = Array.isArray(data?.skins) ? data.skins : [];
        const registered = SpritesMod.registerExternalSkins(list);
        const themeMap = Object.create(null);
        const badgeAccentMap = Object.create(null);
        for (const sk of registered) {
          if (sk.theme) themeMap[sk.id] = sk.theme;
          if (sk.scene && sk.scene.gameBadgeAccent) badgeAccentMap[sk.id] = sk.scene.gameBadgeAccent;
        }
        const allIds = SpritesMod.getSkinOrder ? SpritesMod.getSkinOrder() : SpritesMod.listSkins().map((s) => s.id);
        let activeSkin = "pasture";
        if (Appearance && typeof Appearance.setAvailableSkins === "function") {
          const nextState = Appearance.setAvailableSkins(allIds, themeMap, badgeAccentMap);
          activeSkin = nextState && nextState.skin ? nextState.skin : "pasture";
        } else {
          activeSkin = renderer.getSkin ? renderer.getSkin() : "pasture";
        }
        buildSkinPopoverList();
        if (typeof renderer.setSkin === "function") {
          renderer.setSkin(activeSkin, { force: true });
        }
        syncSkinUI(activeSkin);
        settings.set("skin", activeSkin, { source: "external" });
        if (settingsModal) settingsModal.sync();
        return SpritesMod.listSkins();
      } catch (_) {
        return SpritesMod ? SpritesMod.listSkins() : [];
      }
    }

    function openSkinPopover() {
      if (weatherPopoverOpen) closeWeatherPopover();
      if (gamePopoverOpen) closeGamePopover();
      if (zenPopoverOpen) closeZenPopover();
      if (contextMenuOpen) closeTopicContextMenu();
      skinPopoverOpen = true;
      syncSkinUI();
      const pop = $("skin-popover");
      const btn = $("btn-skin");
      if (pop) pop.classList.remove("hidden");
      if (btn) {
        btn.setAttribute("aria-expanded", "true");
        btn.classList.add("is-open");
      }
      // Hot-discover newly dropped external skin packs when opening the picker
      fetchExternalSkins();
    }

    function applySkin(nextSkinId, opts) {
      const resolved = (SpritesMod && typeof SpritesMod.resolveSkinId === "function")
        ? SpritesMod.resolveSkinId(nextSkinId)
        : (nextSkinId || "pasture");
      const wasInGame = Boolean(activeGameSession);
      if (Appearance && typeof Appearance.setSkin === "function") {
        Appearance.setSkin(resolved);
      }
      if (typeof renderer.setSkin === "function") {
        renderer.setSkin(resolved);
      }
      const syncRes = syncSkinUI(resolved, { suppressUnsupportedToast: false });
      if (!opts || !opts.fromSettings) {
        settings.set("skin", resolved, { source: "external" });
      }
      if (settingsModal) settingsModal.sync();
      const exitedFromGame = Boolean((syncRes && syncRes.exitedUnsupportedGame) || (wasInGame && !activeGameSession));
      if (opts && opts.toast && !exitedFromGame) {
        const cfg = (SpritesMod && typeof SpritesMod.getSkinConfig === "function")
          ? SpritesMod.getSkinConfig(resolved)
          : { label: resolved };
        showToast(`已切换画风：${cfg.label || resolved}`);
      }
      return resolved;
    }

    function buildSkinPopoverList() {
      const listEl = $("skin-list");
      if (!listEl || !SpritesMod || typeof SpritesMod.listSkins !== "function") return;
      listEl.replaceChildren();
      const skins = SpritesMod.listSkins();
      for (const sk of skins) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "sp-item";
        btn.dataset.skinId = sk.id;
        btn.dataset.skinSource = sk.source || "builtin";
        btn.setAttribute("role", "radio");
        btn.setAttribute("aria-checked", "false");
        const metaParts = [];
        if (sk.author) metaParts.push(`作者：${sk.author}`);
        if (sk.version) metaParts.push(`v${sk.version}`);
        if (metaParts.length) btn.title = `${sk.label}（${metaParts.join(" · ")}）`;

        const left = document.createElement("span");
        left.className = "sp-item-left";
        const preview = document.createElement("span");
        preview.className = "sp-preview";
        preview.dataset.skinId = sk.id;
        preview.setAttribute("aria-hidden", "true");
        if (sk.source === "external") {
          if (sk.iconType === "image" && sk.icon) {
            const img = document.createElement("img");
            img.className = "sp-preview-img";
            img.src = sk.icon;
            img.alt = "";
            preview.appendChild(img);
          } else {
            if (Array.isArray(sk.swatch) && sk.swatch.length >= 2) {
              const stops = sk.swatch.map((c, idx) => {
                const pct = Math.round((idx / (sk.swatch.length - 1)) * 100);
                return `${c} ${pct}%`;
              }).join(", ");
              preview.style.setProperty("background", `linear-gradient(155deg, ${stops})`);
            }
            if (sk.icon) {
              const ic = document.createElement("span");
              ic.className = "sp-preview-icon";
              ic.textContent = sk.icon;
              preview.appendChild(ic);
            }
          }
        }

        const meta = document.createElement("span");
        meta.className = "sp-item-meta";
        const nameRow = document.createElement("span");
        nameRow.className = "sp-item-name-row";
        const nm = document.createElement("span");
        nm.className = "sp-item-name";
        nm.textContent = sk.label;
        nameRow.appendChild(nm);
        if (sk.source === "external") {
          const extBadge = document.createElement("span");
          extBadge.className = "sp-badge sp-badge-ext";
          extBadge.textContent = "扩展";
          nameRow.appendChild(extBadge);
        }
        const supportsAnyGame = GameMod && typeof GameMod.hasAnySupportedGame === "function"
          ? GameMod.hasAnySupportedGame(sk.id, sk)
          : true;
        if (!supportsAnyGame) {
          const noGameBadge = document.createElement("span");
          noGameBadge.className = "sp-badge sp-badge-nogame";
          noGameBadge.textContent = "不含游戏";
          noGameBadge.title = "当前皮肤暂不支持游戏模式";
          nameRow.appendChild(noGameBadge);
        }
        const desc = document.createElement("span");
        desc.className = "sp-item-desc";
        desc.textContent = sk.subtitle || (sk.author ? `DIY 皮肤 · ${sk.author}` : "第三方扩展皮肤");
        meta.append(nameRow, desc);
        left.append(preview, meta);

        const chk = document.createElement("span");
        chk.className = "sp-check";
        chk.textContent = "✓";

        btn.append(left, chk);
        btn.addEventListener("click", () => {
          const prev = renderer.getSkin ? renderer.getSkin() : "pasture";
          applySkin(sk.id, { toast: prev !== sk.id });
          closeSkinPopover();
        });
        listEl.appendChild(btn);

        const petVariants = (sk.pet && Array.isArray(sk.pet.variants)) ? sk.pet.variants : [];
        if (petVariants.length > 0) {
          const vWrap = document.createElement("div");
          vWrap.className = "sp-variants";
          vWrap.dataset.skinId = sk.id;
          vWrap.setAttribute("role", "radiogroup");
          vWrap.setAttribute("aria-label", `${sk.label} 选择主角`);

          const vHead = document.createElement("div");
          vHead.className = "sp-variants-label";
          vHead.textContent = "选择主角";
          vWrap.appendChild(vHead);

          const vGrid = document.createElement("div");
          vGrid.className = "sp-variants-grid";
          for (const v of petVariants) {
            const pill = document.createElement("button");
            pill.type = "button";
            pill.className = "sp-variant-pill";
            pill.dataset.skinId = sk.id;
            pill.dataset.variantId = v.id;
            pill.setAttribute("role", "radio");
            pill.setAttribute("aria-checked", "false");
            pill.title = `切换主角色：${v.name}`;
            if (v.icon) {
              if (v.iconType === "image") {
                const vImg = document.createElement("img");
                vImg.className = "sp-variant-img";
                vImg.src = v.icon;
                vImg.alt = "";
                pill.appendChild(vImg);
              } else {
                const vIc = document.createElement("span");
                vIc.className = "sp-variant-icon";
                vIc.textContent = v.icon;
                pill.appendChild(vIc);
              }
            }
            const vName = document.createElement("span");
            vName.className = "sp-variant-name";
            vName.textContent = v.name;
            pill.appendChild(vName);
            pill.addEventListener("click", (ev) => {
              ev.stopPropagation();
              selectPetVariant(sk.id, v.id, { toast: true });
            });
            vGrid.appendChild(pill);
          }
          vWrap.appendChild(vGrid);
          listEl.appendChild(vWrap);
        }
      }
      syncSkinUI();
    }

    function selectPetVariant(skinId, variantId, opts) {
      if (!SpritesMod || typeof SpritesMod.setSelectedPetVariantId !== "function") return null;
      const resolvedSkin = SpritesMod.resolveSkinId ? SpritesMod.resolveSkinId(skinId) : skinId;
      const matched = SpritesMod.setSelectedPetVariantId(resolvedSkin, variantId);
      if (!matched) return null;
      const curSkin = renderer.getSkin ? renderer.getSkin() : "pasture";
      if (curSkin !== resolvedSkin) {
        applySkin(resolvedSkin, { toast: false });
      } else {
        if (typeof renderer.setSkin === "function") {
          renderer.setSkin(resolvedSkin, { force: true });
        }
        syncSkinUI(resolvedSkin, { suppressUnsupportedToast: true });
      }
      if (opts && opts.toast) {
        showToast(`已切换主角：${matched.name}`);
      }
      if (settingsModal && typeof settingsModal.sync === "function") {
        settingsModal.sync();
      }
      return matched;
    }

    function syncAppearanceToCanvas() {
      const look = Appearance.getState();
      renderer.setAppearance(look.effectiveTheme, look.coat);
      if (typeof renderer.setSkin === "function" && look.skin) {
        renderer.setSkin(look.skin);
      }
      syncSkinUI(look.skin);
      if (settings && look.coat && settings.get("petCoat") !== look.coat) {
        settings.set("petCoat", look.coat, { source: "external" });
      }
      if (settingsModal && settingsModal.isOpen()) {
        settingsModal.sync();
      }
    }
    buildSkinPopoverList();
    syncAppearanceToCanvas();
    fetchExternalSkins({ force: true });

    const skinBtnEl = $("btn-skin");
    if (skinBtnEl) {
      skinBtnEl.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (skinPopoverOpen) closeSkinPopover();
        else openSkinPopover();
      });
    }
    document.addEventListener("mousedown", (ev) => {
      if (!skinPopoverOpen) return;
      const wrap = $("btn-skin")?.parentElement;
      if (wrap && !wrap.contains(ev.target)) {
        closeSkinPopover();
      }
    });
    renderer.setEffectsEnabled(effectsEnabled);
    renderer.setReducedMotion(reducedMotion);
    renderer.setLabelsHidden(labelsHidden);
    if (typeof renderer.setMinimapEnabled === "function") {
      renderer.setMinimapEnabled(Boolean(settings.get("showMinimap")));
    }
    if (typeof renderer.setDefaultZoomMode === "function") {
      renderer.setDefaultZoomMode(String(settings.get("defaultZoom") || "comfort"), { applyNow: true, animate: false });
    }
    syncWindCssVars(renderer.getWeatherState());
    try {
      if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
        const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
        const onRmChange = (ev) => {
          reducedMotion = Boolean(ev && ev.matches);
          renderer.setReducedMotion(reducedMotion);
          syncWindCssVars(renderer.getWeatherState());
        };
        if (mq && typeof mq.addEventListener === "function") mq.addEventListener("change", onRmChange);
        else if (mq && typeof mq.addListener === "function") mq.addListener(onRmChange);
      }
    } catch (_) {}
    global.addEventListener("collie:theme", syncAppearanceToCanvas);

    // State fingerprint diff cache for HUD DOM nodes (0 DOM writes / 0 layout thrash when unchanged!)
    const prevHud = Object.create(null);
    function setTextIfChanged(id, val) {
      const s = String(val);
      if (prevHud["t:" + id] !== s) {
        prevHud["t:" + id] = s;
        const node = $(id);
        if (node) node.textContent = s;
      }
    }
    function setAttrIfChanged(id, prop, val) {
      const s = String(val);
      if (prevHud[prop + ":" + id] !== s) {
        prevHud[prop + ":" + id] = s;
        const node = $(id);
        if (node) node[prop] = s;
      }
    }

    function updateHUD(state, model) {
      const dotCls = "sse-dot " + (state.connected ? "live" : state.reconnecting ? "reconnecting" : "");
      setAttrIfChanged("sse-dot", "className", dotCls);

      const footSseTxt = state.connected
        ? "实时同步"
        : state.reconnecting ? "SSE 重连中…" : "连接中…";
      setTextIfChanged("foot-sse", footSseTxt);
      const footSseTitle = state.connected && state.latencyMs ? `实时同步已连接 · 延迟 ${state.latencyMs}ms` : "";
      setAttrIfChanged("foot-sse", "title", footSseTitle);

      if (state.authError) {
        setTextIfChanged("banner", state.authError.message);
        setAttrIfChanged("banner", "className", "banner visible" + (state.authError.status === 403 ? " error" : ""));
      } else {
        setAttrIfChanged("banner", "className", "banner");
      }

      setTextIfChanged("cnt-working", model.counts.working);
      setTextIfChanged("cnt-scheduled", model.counts.scheduled);
      setTextIfChanged("cnt-attention", model.counts.attention);
      setTextIfChanged("cnt-idle", model.counts.idle ?? 0);
      setTextIfChanged("cnt-barn", model.counts.barn);
      setTextIfChanged("cnt-timers", model.counts.timers);

      const hasAttn = model.counts.attention > 0;
      if (prevHud.hasAttn !== hasAttn) {
        prevHud.hasAttn = hasAttn;
        $("filter-attention").classList.toggle("has-items", hasAttn);
      }

      const q = model.quota || {};
      const fmtQuotaNum = (w) => {
        if (!w || w.remaining_pct === undefined || w.remaining_pct === null) return "";
        const r = Math.round(Number(w.remaining_pct) * 10) / 10;
        return `${Number.isInteger(r) ? r : r.toFixed(1)}%`;
      };
      const showProvTag = Boolean(
        q.available && q.primaryShortName && (
          (Array.isArray(q.providers) && q.providers.filter((p) => p.hasWindows).length > 1) ||
          (q.prefs && q.prefs.primaryProvider && q.prefs.primaryProvider !== "auto")
        )
      );
      const pctStr = q.available
        ? [q.w5h ? `5h:${fmtQuotaNum(q.w5h)}` : "", q.w7d ? `7d:${fmtQuotaNum(q.w7d)}` : ""].filter(Boolean).join(" ")
        : "";
      const qVal = q.available
        ? (showProvTag ? `${q.primaryShortName} ${pctStr}` : pctStr)
        : (q.costDisplay && q.costDisplay.visible ? (q.costDisplay.hidden ? "费用已隐藏" : q.costDisplay.text) : "未接");
      setTextIfChanged("val-quota", qVal);
      const qTitleLines = [];
      if (q.available) {
        qTitleLines.push(`主显示：${q.primaryName} · ${pctStr}`);
        if (q.fallbackActive && q.missingPreferredProvider) {
          qTitleLines.push(`已选 ${q.missingPreferredProvider} 暂不可用，自动回退`);
        }
      } else {
        qTitleLines.push("狗粮储备（狗粮盆=5h 短期额度，麻布大粮袋=7d 长期额度）");
      }
      if (q.costDisplay && q.costDisplay.visible) {
        qTitleLines.push(`费用摘要：${q.costDisplay.hidden ? "已隐藏" : q.costDisplay.text}`);
      }
      qTitleLines.push("点击切换主 Provider、配置 24H/7d 费用与手动刷新");
      setAttrIfChanged("hud-quota", "title", qTitleLines.join("\n"));
      const qLevel = q.available ? (q.level === "danger" ? "danger" : q.level === "warn" ? "warn" : "") : "";
      if (prevHud.qLevel !== qLevel) {
        prevHud.qLevel = qLevel;
        const qBtn = $("hud-quota");
        qBtn.classList.toggle("warn", qLevel === "warn");
        qBtn.classList.toggle("danger", qLevel === "danger");
      }

      const t = model.tokens;
      const siloVal = (t.todayTokens || t.weekTokens)
        ? `${Store.formatTokenShort(t.todayTokens)} / 7d ${Store.formatTokenShort(t.weekTokens)}`
        : "--";
      setTextIfChanged("val-silo", siloVal);
      const siloTitle = (t.todayTokens || t.weekTokens)
        ? `今日精确：${Store.formatTokenExact(t.todayTokens)} tokens\n近7日精确：${Store.formatTokenExact(t.weekTokens)} tokens\n点击展开单机复盘与 24h 火力`
        : "点击查看单机 Token 复盘";
      setAttrIfChanged("hud-silo", "title", siloTitle);

      const isEmptyPasture = (model.meadowTopics?.length || 0) === 0 && (model.barnTopics?.length || 0) === 0;
      const hideEmpty = !isEmptyPasture || emptyHintDismissed || isZenModeActive();
      if (prevHud.hideEmpty !== hideEmpty) {
        prevHud.hideEmpty = hideEmpty;
        const emptyHint = $("empty-hint");
        if (emptyHint) emptyHint.classList.toggle("hidden", hideEmpty);
      }

      const attnPrefix = model.counts.attention > 0 ? `(!${model.counts.attention}) ` : "";
      const workPrefix = model.counts.working > 0 ? `${model.counts.working}在跑 · ` : "";
      const nextTitle = `${attnPrefix}${workPrefix}青青草原 · Collie Pasture`;
      if (prevHud.docTitle !== nextTitle) {
        prevHud.docTitle = nextTitle;
        document.title = nextTitle;
      }
    }

    const FILTER_LABELS = Object.freeze({
      working: "正在执行",
      scheduled: "等待定时",
      attention: "待我拍板",
      idle: "空闲中",
    });

    function syncFilterPills() {
      const fW = $("filter-working");
      const fS = $("filter-scheduled");
      const fA = $("filter-attention");
      const fI = $("filter-idle");
      if (fW) {
        fW.classList.toggle("active", activeFilter === "working");
        fW.setAttribute("aria-pressed", String(activeFilter === "working"));
      }
      if (fS) {
        fS.classList.toggle("active", activeFilter === "scheduled");
        fS.setAttribute("aria-pressed", String(activeFilter === "scheduled"));
      }
      if (fA) {
        fA.classList.toggle("active", activeFilter === "attention");
        fA.setAttribute("aria-pressed", String(activeFilter === "attention"));
      }
      if (fI) {
        fI.classList.toggle("active", activeFilter === "idle");
        fI.setAttribute("aria-pressed", String(activeFilter === "idle"));
      }
    }

    function clearAllSpotlightFilters() {
      clearTimeout(searchFilterTimer);
      searchFilterTimer = 0;
      activeFilter = null;
      syncFilterPills();
      renderer.setFilter(null, "");
    }

    function applyFilter(next) {
      clearTimeout(searchFilterTimer);
      searchFilterTimer = 0;
      const normalizedNext = typeof Renderer.normalizeFilterState === "function"
        ? Renderer.normalizeFilterState(next)
        : (next || null);
      const target = activeFilter === normalizedNext ? null : normalizedNext;
      const queryVal = "";

      if (target) {
        const model = store.getModel();
        const meadowTopics = getVisibleMeadowPool(model);
        if (meadowTopics.length > 0 && typeof Renderer.reconcileSpotlightFilter === "function") {
          const rec = Renderer.reconcileSpotlightFilter(target, meadowTopics);
          if (rec.cleared) {
            activeFilter = null;
            syncFilterPills();
            renderer.setFilter(null, queryVal);
            const scF = getActiveSkinCopy();
            showToast(`当前${scF.scene}没有「${FILTER_LABELS[target] || target}」的${scF.unit}`);
            return;
          }
        }
      }

      activeFilter = target;
      syncFilterPills();
      renderer.setFilter(activeFilter, queryVal);
    }

    function setViewMode(nextMode) {
      viewMode = nextMode === "machine" ? "machine" : "topic";
      expandedTopicKey = null;
      if (typeof renderer.cancelDrag === "function") renderer.cancelDrag();
      if (activeFilter) {
        activeFilter = null;
        syncFilterPills();
      }
      renderer.setFilter(activeFilter, "");
      $("view-topic").classList.toggle("active", viewMode === "topic");
      $("view-topic").setAttribute("aria-selected", String(viewMode === "topic"));
      $("view-machine").classList.toggle("active", viewMode === "machine");
      $("view-machine").setAttribute("aria-selected", String(viewMode === "machine"));
      recomputeAndDraw(true);
    }

    const stateCycleCursors = { working: 0, scheduled: 0, attention: 0 };

    function inspectStateTopic(stateKey, anchorEl) {
      const model = store.getModel();
      if (!model) return;
      const Creatures = global.ColliePastureCreatures;
      const zenOn = isZenModeActive();
      const visibleMeadow = getVisibleMeadowPool(model);
      let pick = Creatures.pickNextTopicForState(visibleMeadow, stateKey, stateCycleCursors[stateKey] || 0);
      if (!pick.topic && getActiveZoneId() !== "all") {
        const allInMode = zenOn
          ? (model.zenSummary?.visibleMeadowTopics || [])
          : (model.meadowTopics || []);
        const crossPick = Creatures.pickNextTopicForState(allInMode, stateKey, stateCycleCursors[stateKey] || 0);
        if (crossPick.topic) {
          ensureTopicVisibleInActiveZone(crossPick.topic.key);
          pick = crossPick;
        }
      }
      if (!pick.topic && zenOn && stateKey === "attention") {
        const outsideAttn = model.zenSummary?.outsideAttentionTopics || [];
        if (outsideAttn.length > 0) {
          jumpToZenOutsideAttentionTopic(outsideAttn[0]);
          return;
        }
      }
      if (pick.topic) {
        stateCycleCursors[stateKey] = pick.nextCursor;
        tooltip.classList.remove("visible");
        const color = stateKey === "attention" ? "#e37e22" : stateKey === "working" ? "#2a8c57" : "#3f7196";
        const landing = renderer.flyToTopic(pick.topic.key, color, { durationMs: 1800 });
        drawer.open("topic", pick.topic.key, {
          anchor: landing ? landing.anchor : renderer.getEntityScreenPoint("topic", pick.topic.key),
          anchorBox: landing ? landing.anchorBox : renderer.getEntityScreenRect("topic", pick.topic.key),
          anchorClearance: 64,
        });
        if (pick.total > 1) {
          showToast(`巡检 (${pick.index + 1}/${pick.total})：${pick.topic.title}`);
        }
        return;
      }
      // Graceful fallback when no meadow sheep matches that state
      if (stateKey === "attention" && model.attentionCards.length > 0) {
        const card = model.attentionCards[0];
        const anchor = anchorEl ? anchorFromElement(anchorEl) : renderer.getEntityScreenPoint("mailbox");
        drawer.open("decision", card.topic || "__free__", { anchor });
        return;
      }
      if (stateKey === "scheduled" && model.counts.timers > 0) {
        const anchor = anchorEl ? anchorFromElement(anchorEl) : undefined;
        drawer.open("windmill", "", { anchor });
        return;
      }
      const emptyLabel = stateKey === "attention" ? "待我拍板" : stateKey === "working" ? "正在执行" : "等待定时";
      const scE = getActiveSkinCopy();
      showToast(`当前没有「${emptyLabel}」的${scE.unit}`);
    }

    function cycleNextAttention(anchorEl) {
      inspectStateTopic("attention", anchorEl);
    }

    // Subscribe to live store updates (uses terrainDirty fast path to skip O(N^2) layout recompute when topology unchanged!)
    let appliedDefaultView = false;
    let prevZenVisibleCount = 0;
    store.subscribe(({ state, model, terrainDirty, reason }) => {
      if (!appliedDefaultView && state.config?.default_view) {
        appliedDefaultView = true;
        if (state.config.default_view === "machine") {
          viewMode = "machine";
          $("view-topic").classList.remove("active");
          $("view-machine").classList.add("active");
        }
      }
      updateHUD(state, model);
      syncZenUI(model);
      renderZoneBar(model);
      syncStageStrip(model);
      syncGameAttentionBadge(model);
      const zenOn = isZenModeActive();
      const zenKeys = store.getZenTopicKeys ? store.getZenTopicKeys() : [];
      const zenKeySet = new Set(zenKeys);
      const activeZoneId = getActiveZoneId();
      const activeMeadowPool = getVisibleMeadowPool(model);
      const curZenVisibleCount = zenOn ? activeMeadowPool.length : 0;
      const shouldFocusZenAutoEnroll = zenOn && (
        reason === "zen-topic-auto-enroll"
        || (prevZenVisibleCount === 0 && curZenVisibleCount > 0)
      );
      prevZenVisibleCount = curZenVisibleCount;
      // Auto-clear active 4-state spotlight filter if SSE state transitions leave 0 matching sheep on the meadow
      if (activeFilter && typeof Renderer.reconcileSpotlightFilter === "function") {
        const rec = Renderer.reconcileSpotlightFilter(activeFilter, activeMeadowPool);
        if (rec.cleared) {
          const prevLabel = FILTER_LABELS[activeFilter] || activeFilter;
          activeFilter = null;
          syncFilterPills();
          renderer.setFilter(null, "");
          showToast(`「${prevLabel}」已无匹配小羊，已恢复全草原显示`);
        }
      }
      if (searchPalette && searchPalette.isOpen()) {
        searchPalette.refresh();
      }
      const hasNewAttention = Store.detectNewAttentionAlerts(attentionTracker, model, Boolean(state.superSnap));
      const hasInZenAttention = !zenOn || (
        (model.attentionCards || []).some((c) => c && zenKeySet.has(String(c.topic || "").trim()))
        || (model.zenSummary?.visibleMeadowTopics || []).some((t) => t && t.state === "attention")
      );
      if (hasNewAttention && hasInZenAttention) {
        if (!activeGameSession) {
          if (typeof sound.playEvent === "function") sound.playEvent("alert");
          else if (typeof sound.playDogBark === "function") sound.playDogBark();
          else sound.playChime("attention");
          const alertTopicKey = (zenOn
            ? (model.attentionCards || []).find((c) => c && zenKeySet.has(String(c.topic || "").trim()))?.topic
            : model.attentionCards[0]?.topic)
            || activeMeadowPool.find((t) => t.state === "attention")?.key;
          if (alertTopicKey) renderer.focusCollieOnTopic(alertTopicKey, "attention");
        }
      }
      const layoutOpts = { expandedTopicKey, hostCoat: Appearance ? Appearance.getState().coat : "border-collie", activitySortMode, zenMode: zenOn, zenTopicKeys: zenKeys, activeZoneId };
      if (!terrainDirty && currentLayout && currentLayout.mode === viewMode && typeof Layout.syncLayoutData === "function") {
        const synced = Layout.syncLayoutData(currentLayout, model, layoutOpts);
        currentLayout = synced || Layout.computeLayout(model, viewMode, layoutOpts);
      } else {
        currentLayout = Layout.computeLayout(model, viewMode, layoutOpts);
      }
      const completedAgents = typeof Store.detectCompletedAgents === "function"
        ? Store.detectCompletedAgents(completedAgentTracker, model, Boolean(state.superSnap))
        : [];
      celebratedTopicsInTick = new Set();
      renderer.setData(model, currentLayout, viewMode);
      if (shouldFocusZenAutoEnroll && typeof renderer.focusZenCenter === "function") {
        renderer.focusZenCenter(true);
      }
      const msgDiff = typeof Store.detectNewTopicMessages === "function"
        ? Store.detectNewTopicMessages(messageTracker, model, Boolean(state.superSnap), {
            notifyOnlyOnTaskFinish: Boolean(settings.get("notifyOnlyOnTaskFinish")),
            completedAgents,
          })
        : { events: [], notifyEvents: [], suppressedEvents: [] };
      if (!activeGameSession) {
        let playedTickNotifySound = (hasNewAttention && hasInZenAttention) || celebratedTopicsInTick.size > 0;
        const freshMsgEvents = msgDiff.notifyEvents.filter(
          (ev) => !ev.isAttention && !celebratedTopicsInTick.has(ev.topicKey) && (!zenOn || zenKeySet.has(ev.topicKey))
        );
        const partialCompletedAgents = completedAgents.filter(
          (ca) => ca && ca.topicKey && !celebratedTopicsInTick.has(ca.topicKey) && (!zenOn || zenKeySet.has(ca.topicKey))
        );

        const playNotifyCueOnce = () => {
          if (playedTickNotifySound) return;
          playedTickNotifySound = true;
          if (typeof sound.playEvent === "function") sound.playEvent("sheep");
          else if (typeof sound.playSheepBaa === "function") sound.playSheepBaa();
          else sound.playChime("complete");
        };

        if (partialCompletedAgents.length > 0) {
          playNotifyCueOnce();
          const lastCa = partialCompletedAgents[partialCompletedAgents.length - 1];
          const matchingMsg = freshMsgEvents.find((ev) => ev.topicKey === lastCa.topicKey);
          if (typeof renderer.notifyTopicMessage === "function") {
            const label = matchingMsg
              ? matchingMsg.preview
              : `${lastCa.agentLabel || lastCa.agentName} 已完成`;
            renderer.notifyTopicMessage(lastCa.topicKey, label);
          }
        }

        const partialTopicSet = new Set(partialCompletedAgents.map((ca) => ca.topicKey));
        const extraMsgEvents = freshMsgEvents.filter((ev) => !partialTopicSet.has(ev.topicKey));
        if (extraMsgEvents.length > 0) {
          playNotifyCueOnce();
          if (typeof renderer.notifyTopicMessage === "function") {
            const latestEv = extraMsgEvents[extraMsgEvents.length - 1];
            renderer.notifyTopicMessage(latestEv.topicKey, latestEv.preview);
          }
        }
      }
      drawer.refreshIfOpen();
    });

    // Wire floating HUD controls (state pills toggle meadow spotlight filter — zero popovers!)
    $("filter-working").addEventListener("click", () => applyFilter("working"));
    $("filter-scheduled").addEventListener("click", () => applyFilter("scheduled"));
    $("filter-attention").addEventListener("click", () => applyFilter("attention"));
    if ($("filter-idle")) $("filter-idle").addEventListener("click", () => applyFilter("idle"));

    $("hud-quota").addEventListener("click", (ev) => drawer.open("trough", "", { anchor: anchorFromElement(ev.currentTarget) }));
    $("hud-silo").addEventListener("click", (ev) => drawer.open("silo", "", { anchor: anchorFromElement(ev.currentTarget) }));
    $("btn-barn").addEventListener("click", (ev) => drawer.open("barn", "", { anchor: anchorFromElement(ev.currentTarget) }));
    $("btn-windmill").addEventListener("click", (ev) => drawer.open("windmill", "", { anchor: anchorFromElement(ev.currentTarget) }));
    $("btn-whistle").addEventListener("click", (ev) => {
      renderer.triggerWhistle();
      sound.playWhistle();
      drawer.open("whistle", "", { tab: "say", anchor: anchorFromElement(ev.currentTarget) });
    });

    function syncLabelsBtn() {
      const btn = $("btn-labels");
      const icOn = $("labels-icon-on");
      const icOff = $("labels-icon-off");
      const sc = getActiveSkinCopy();
      if (btn) {
        btn.setAttribute("aria-pressed", String(!labelsHidden));
        btn.classList.toggle("eco-off", labelsHidden);
        btn.title = labelsHidden
          ? `隐藏/显示${sc.unit}名称（当前隐藏，悬停可临时查看，点击恢复显示）`
          : `隐藏/显示${sc.unit}名称（当前显示，点击隐藏以获得更纯净${sc.scene}画面）`;
      }
      if (icOn) icOn.classList.toggle("hidden", labelsHidden);
      if (icOff) icOff.classList.toggle("hidden", !labelsHidden);
    }
    function setLabelsHidden(next, opts) {
      labelsHidden = Boolean(next);
      try { localStorage.setItem(LABELS_STORAGE_KEY, labelsHidden ? "1" : "0"); } catch (_) {}
      renderer.setLabelsHidden(labelsHidden);
      syncLabelsBtn();
      if (!opts || !opts.fromSettings) {
        settings.set("hideLabels", labelsHidden, { source: "external" });
      }
      return labelsHidden;
    }
    syncLabelsBtn();
    const labelsBtn = $("btn-labels");
    if (labelsBtn) {
      labelsBtn.addEventListener("click", () => {
        const sc = getActiveSkinCopy();
        const hidden = setLabelsHidden(!labelsHidden);
        showToast(hidden ? `已隐藏${sc.unit}名称（悬停可临时查看）` : `已显示全部${sc.unit}名称`);
      });
    }

    function syncEffectsBtn() {
      const btn = $("btn-effects");
      const icOn = $("effects-icon-on");
      const icOff = $("effects-icon-off");
      if (btn) {
        btn.setAttribute("aria-pressed", String(effectsEnabled));
        btn.classList.toggle("eco-off", !effectsEnabled);
        btn.title = effectsEnabled
          ? "动态特效（已开启）· 点击关闭光影与天气粒子以降低 CPU/GPU 占用"
          : "动态特效（已关闭 · 节能模式）· 点击恢复光影、天气粒子与风车动画";
      }
      if (icOn) icOn.classList.toggle("hidden", !effectsEnabled);
      if (icOff) icOff.classList.toggle("hidden", effectsEnabled);
    }
    function setEffectsEnabled(next, opts) {
      effectsEnabled = Boolean(next);
      try { localStorage.setItem(EFFECTS_STORAGE_KEY, effectsEnabled ? "1" : "0"); } catch (_) {}
      renderer.setEffectsEnabled(effectsEnabled);
      syncEffectsBtn();
      syncWindCssVars(renderer.getWeatherState());
      if (!opts || !opts.fromSettings) {
        settings.set("ecoMode", !effectsEnabled, { source: "external" });
      }
      return effectsEnabled;
    }
    syncEffectsBtn();
    const effectsBtn = $("btn-effects");
    if (effectsBtn) {
      effectsBtn.addEventListener("click", () => {
        const on = setEffectsEnabled(!effectsEnabled);
        showToast(on ? "已开启动态特效（光影、天气粒子与风车动画）" : "已关闭动态特效（节能模式，降低 CPU/GPU 占用）");
      });
    }

    function syncSoundBtn() {
      const btn = $("btn-sound");
      const icOff = $("sound-icon-off");
      const icOn = $("sound-icon-on");
      const on = sound.isEnabled();
      if (btn) {
        const sc = getActiveSkinCopy();
        btn.setAttribute("aria-pressed", String(on));
        btn.title = sc.isDefaultPasture
          ? (on
            ? "牧场拟真音效（已开启：完工羊叫 / 待拍板犬吠，点击静音）"
            : "牧场拟真音效（当前静音，点击开启完工羊叫与待拍板犬吠）")
          : (on
            ? `${sc.scene}主题音效（已开启，点击静音）`
            : `${sc.scene}主题音效（当前静音，点击开启）`);
      }
      if (icOff) icOff.classList.toggle("hidden", on);
      if (icOn) icOn.classList.toggle("hidden", !on);
      const gBtn = $("game-btn-sound");
      const gOff = $("game-sound-off");
      const gOn = $("game-sound-on");
      if (gBtn) gBtn.setAttribute("aria-pressed", String(on));
      if (gOff) gOff.classList.toggle("hidden", on);
      if (gOn) gOn.classList.toggle("hidden", !on);
    }
    syncSoundBtn();
    const soundBtn = $("btn-sound");
    if (soundBtn) {
      soundBtn.addEventListener("click", () => {
        const on = sound.toggle();
        syncSoundBtn();
        settings.set("sfxEnabled", on, { source: "external" });
        if (on) {
          if (typeof sound.playEvent === "function") sound.playEvent("sheep", { force: true });
          else if (typeof sound.playSheepBaa === "function") sound.playSheepBaa({ force: true });
          else sound.playChime("complete");
        }
        const sc = getActiveSkinCopy();
        showToast(sc.isDefaultPasture
          ? (on ? "牧场拟真音效已开启（完工羊叫 / 待拍板犬吠）" : "牧场拟真音效已静音")
          : (on ? `${sc.scene}主题音效已开启` : `${sc.scene}主题音效已静音`));
      });
    }

    function syncBgmBtn() {
      const btn = $("btn-bgm");
      const nextBtn = $("btn-bgm-next");
      const loopBtn = $("btn-bgm-loop");
      const icLoopPlaylist = $("bgm-loop-icon-playlist");
      const icLoopSingle = $("bgm-loop-icon-single");
      const icOff = $("bgm-icon-off");
      const icOn = $("bgm-icon-on");
      const on = typeof sound.isBgmEnabled === "function" ? sound.isBgmEnabled() : false;
      const avail = typeof sound.hasBgm === "function" ? sound.hasBgm() : false;
      const state = typeof sound.getBgmState === "function" ? sound.getBgmState() : null;
      const loopMode = typeof sound.getBgmLoopMode === "function"
        ? sound.getBgmLoopMode()
        : (state && state.loopMode ? state.loopMode : "playlist");
      const isSingleLoop = loopMode === "single";
      const track = typeof sound.getCurrentBgmTrack === "function"
        ? sound.getCurrentBgmTrack()
        : (state && state.track ? state.track : null);
      const trackCount = (state && typeof state.trackCount === "number")
        ? state.trackCount
        : (track ? track.total : (avail ? 1 : 0));
      const isMulti = trackCount > 1;
      if (btn) {
        const showBtn = avail || on;
        btn.classList.toggle("hidden", !showBtn);
        btn.setAttribute("aria-pressed", String(on));
        btn.classList.toggle("is-unavailable", !avail);
        btn.dataset.bgmAvailable = avail ? "1" : "0";
        btn.dataset.bgmTracks = String(trackCount);
        btn.dataset.bgmLoopMode = loopMode;
        if (!avail) {
          btn.title = on
            ? "背景音乐：开（当前皮肤暂无背景音乐，切到含 BGM 的皮肤将自动播放）"
            : "当前皮肤暂无背景音乐";
        } else if (on && state && state.pendingUnlock) {
          btn.title = track
            ? `背景音乐：开 · ${track.title} (${track.index + 1}/${track.total})（点击页面任意处解锁播放）`
            : "背景音乐：开（点击页面任意处解锁播放）";
        } else if (on) {
          const modeHint = isSingleLoop ? " · 单曲无限循环" : "";
          if (track && isMulti) {
            btn.title = `背景音乐：开 · ${track.title} (${track.index + 1}/${track.total})${modeHint}，右键切歌`;
          } else if (track) {
            btn.title = `背景音乐：开 · ${track.title}${modeHint}（点击关闭）`;
          } else {
            btn.title = `背景音乐：开${modeHint}（点击关闭）`;
          }
        } else {
          btn.title = isMulti
            ? `背景音乐：关（共 ${trackCount} 首，点击开启）`
            : "背景音乐：关（点击开启）";
        }
      }
      if (nextBtn) {
        const showNext = on && avail && isMulti;
        nextBtn.classList.toggle("hidden", !showNext);
        nextBtn.title = track && isMulti
          ? `下一首背景音乐 · 当前：${track.title} (${track.index + 1}/${track.total})`
          : "切换下一首背景音乐";
      }
      if (loopBtn) {
        const showLoop = on && avail && isMulti;
        loopBtn.classList.toggle("hidden", !showLoop);
        loopBtn.classList.toggle("is-single", isSingleLoop);
        loopBtn.setAttribute("aria-pressed", String(isSingleLoop));
        loopBtn.dataset.loopMode = loopMode;
        if (isSingleLoop) {
          loopBtn.title = track
            ? `单曲无限循环 · ${track.title}（点击切换歌单轮播）`
            : "单曲无限循环（点击切换歌单轮播）";
        } else {
          loopBtn.title = "歌单轮播（点击切换单曲循环）";
        }
      }
      if (icLoopPlaylist) icLoopPlaylist.classList.toggle("hidden", isSingleLoop);
      if (icLoopSingle) icLoopSingle.classList.toggle("hidden", !isSingleLoop);
      const showOnIcon = on && avail;
      if (icOff) icOff.classList.toggle("hidden", showOnIcon);
      if (icOn) icOn.classList.toggle("hidden", !showOnIcon);
    }
    function switchNextBgmTrack() {
      if (typeof sound.nextBgmTrack !== "function") return null;
      const next = sound.nextBgmTrack();
      syncBgmBtn();
      if (next) {
        const isSingle = typeof sound.getBgmLoopMode === "function" && sound.getBgmLoopMode() === "single";
        showToast(isSingle
          ? `已切歌（单曲无限循环）：${next.title} (${next.index + 1}/${next.total})`
          : `已切歌：${next.title} (${next.index + 1}/${next.total})`);
      }
      return next;
    }
    syncBgmBtn();
    if (typeof sound.onBgmChange === "function") {
      sound.onBgmChange(() => syncBgmBtn());
    }
    const bgmBtn = $("btn-bgm");
    if (bgmBtn) {
      bgmBtn.addEventListener("click", () => {
        if (typeof sound.toggleBgm !== "function") return;
        const on = sound.toggleBgm();
        syncBgmBtn();
        settings.set("bgmEnabled", on, { source: "external" });
        const avail = typeof sound.hasBgm === "function" ? sound.hasBgm() : false;
        const track = typeof sound.getCurrentBgmTrack === "function" ? sound.getCurrentBgmTrack() : null;
        if (!avail) {
          showToast(on ? "背景音乐已开启（当前皮肤暂无背景音乐，切到含 BGM 的皮肤将自动播放）" : "背景音乐已关闭");
        } else if (on && track && track.total > 1) {
          showToast(`背景音乐已开启 · ${track.title} (${track.index + 1}/${track.total})`);
        } else {
          showToast(on ? "背景音乐已开启" : "背景音乐已关闭");
        }
      });
      bgmBtn.addEventListener("contextmenu", (e) => {
        const on = typeof sound.isBgmEnabled === "function" ? sound.isBgmEnabled() : false;
        const state = typeof sound.getBgmState === "function" ? sound.getBgmState() : null;
        if (!on || !state || !state.available || (state.trackCount || 0) <= 1) return;
        e.preventDefault();
        switchNextBgmTrack();
      });
    }
    const bgmNextBtn = $("btn-bgm-next");
    if (bgmNextBtn) {
      bgmNextBtn.addEventListener("click", () => {
        switchNextBgmTrack();
      });
    }
    const bgmLoopBtn = $("btn-bgm-loop");
    if (bgmLoopBtn) {
      bgmLoopBtn.addEventListener("click", () => {
        if (typeof sound.toggleBgmLoopMode !== "function") return;
        const mode = sound.toggleBgmLoopMode();
        syncBgmBtn();
        settings.set("bgmLoopMode", mode, { source: "external" });
        showToast(mode === "single"
          ? "已切换：单曲无限循环（无缝续播）"
          : "已切换：歌单轮播");
      });
    }

    const emptyHintStart = $("empty-hint-start");
    const emptyHintClose = $("empty-hint-close");
    if (emptyHintStart) {
      emptyHintStart.addEventListener("click", () => {
        renderer.triggerWhistle();
        sound.playWhistle();
        drawer.open("whistle", "", {
          tab: "say",
          anchor: renderer.getEntityScreenPoint("collie"),
          anchorBox: renderer.getEntityScreenRect("collie"),
          anchorClearance: 64,
        });
      });
    }
    if (emptyHintClose) {
      emptyHintClose.addEventListener("click", () => {
        emptyHintDismissed = true;
        const eh = $("empty-hint");
        if (eh) eh.classList.add("hidden");
      });
    }

    const WeatherMod = global.ColliePastureWeather;

    function closeWeatherPopover() {
      if (!weatherPopoverOpen) return;
      weatherPopoverOpen = false;
      clearTimeout(citySearchTimer);
      citySearchTimer = 0;
      hideCitySearchResults();
      const pop = $("weather-popover");
      const btn = $("btn-weather");
      if (pop) pop.classList.add("hidden");
      if (btn) {
        btn.setAttribute("aria-expanded", "false");
        btn.classList.remove("is-open");
      }
    }

    function openWeatherPopover() {
      if (skinPopoverOpen) closeSkinPopover();
      if (gamePopoverOpen) closeGamePopover();
      if (zenPopoverOpen) closeZenPopover();
      if (contextMenuOpen) closeTopicContextMenu();
      weatherPopoverOpen = true;
      renderWeatherPopover(renderer.getWeatherState());
      const pop = $("weather-popover");
      const btn = $("btn-weather");
      if (pop) pop.classList.remove("hidden");
      if (btn) {
        btn.setAttribute("aria-expanded", "true");
        btn.classList.add("is-open");
      }
    }

    function setAutoEnvState(enabled, opts) {
      const persist = !opts || opts.persist !== false;
      autoEnvEnabled = Boolean(enabled);
      if (autoEnvEnabled) manualThemeOverride = false;
      if (persist) {
        try { localStorage.setItem(ENV_AUTO_STORAGE_KEY, autoEnvEnabled ? "1" : "0"); } catch (_) {}
      }
      renderer.setAutoEnvironment(autoEnvEnabled, { snap: Boolean(opts && opts.snap) });
      const ws = renderer.getWeatherState();
      updateWeatherPill(ws);
      renderWeatherPopover(ws);
      return autoEnvEnabled;
    }

    function applyWeatherPreview(previewId, opts) {
      if (previewId) {
        manualThemeOverride = false;
      } else if (!opts || opts.clearWind !== false) {
        renderer.setWindOverride(null, { snap: Boolean(opts && opts.snap) });
      }
      renderer.setWeatherPreview(previewId || null, { snap: Boolean(opts && opts.snap) });
      const ws = renderer.getWeatherState();
      updateWeatherPill(ws);
      renderWeatherPopover(ws);
      if (!opts || !opts.fromSettings) {
        settings.set("weatherMode", previewId || "auto", { source: "external" });
      }
      return ws;
    }

    function applyWindOverride(kmh, opts) {
      renderer.setWindOverride(kmh, { snap: Boolean(opts && opts.snap) });
      const ws = renderer.getWeatherState();
      updateWeatherPill(ws);
      renderWeatherPopover(ws);
      return ws;
    }

    function hideCitySearchResults() {
      const box = $("wp-city-results");
      if (box) {
        box.classList.add("hidden");
        box.replaceChildren();
      }
      lastCitySearchResults = [];
    }

    function clearCitySearch() {
      clearTimeout(citySearchTimer);
      citySearchTimer = 0;
      citySearchSeq += 1;
      const inp = $("wp-city-input");
      const clr = $("wp-city-clear");
      if (inp) inp.value = "";
      if (clr) clr.classList.add("hidden");
      hideCitySearchResults();
    }

    function loadLocalPinnedLocation() {
      try {
        const raw = localStorage.getItem(PINNED_LOC_STORAGE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object") return null;
        const name = String(parsed.name || "").trim();
        const lat = Number(parsed.lat);
        const lon = Number(parsed.lon);
        if (!name || !Number.isFinite(lat) || !Number.isFinite(lon)) return null;
        return {
          name,
          region: String(parsed.region || "").trim(),
          country: String(parsed.country || "").trim(),
          lat: Number(lat.toFixed(4)),
          lon: Number(lon.toFixed(4)),
          timezone: String(parsed.timezone || "").trim(),
        };
      } catch (_) {
        return null;
      }
    }

    function saveLocalPinnedLocation(city) {
      try {
        if (!city) {
          localStorage.removeItem(PINNED_LOC_STORAGE_KEY);
          return;
        }
        localStorage.setItem(PINNED_LOC_STORAGE_KEY, JSON.stringify({
          name: String(city.name || "").trim(),
          region: String(city.region || "").trim(),
          country: String(city.country || "").trim(),
          lat: Number(Number(city.lat).toFixed(4)),
          lon: Number(Number(city.lon).toFixed(4)),
          timezone: String(city.timezone || "").trim(),
        }));
      } catch (_) { /* ignore storage restrictions */ }
    }

    function isHubCrossOriginReject(status, data) {
      const errMsg = String(data?.error || data?.message || "").toLowerCase();
      return status === 403 && errMsg.includes("cross-origin");
    }

    async function fetchPinnedLocation() {
      try {
        const res = await fetch("./api/location", {
          method: "GET",
          credentials: "same-origin",
          mode: "same-origin",
          cache: "no-store",
          redirect: "error",
          referrer: "",
          referrerPolicy: "same-origin",
          headers: { Accept: "application/json", "X-Collie-Pasture": "1" },
          signal: global.AbortSignal?.timeout?.(4000),
        });
        if (!res.ok) {
          const localPin = loadLocalPinnedLocation();
          if (localPin) {
            pinnedLocation = localPin;
            pinnedLocationSource = "local";
          }
          return pinnedLocation;
        }
        const data = await res.json();
        if (data && data.pinned && typeof data.pinned === "object") {
          pinnedLocation = data.pinned;
          pinnedLocationSource = "server";
          return pinnedLocation;
        }
        const localPin = loadLocalPinnedLocation();
        if (localPin) {
          pinnedLocation = localPin;
          pinnedLocationSource = "local";
        } else {
          pinnedLocation = null;
          pinnedLocationSource = "none";
        }
        return pinnedLocation;
      } catch (_) {
        const localPin = loadLocalPinnedLocation();
        if (localPin && !pinnedLocation) {
          pinnedLocation = localPin;
          pinnedLocationSource = "local";
        }
        return pinnedLocation;
      }
    }

    async function searchCities(query) {
      const q = String(query || "").trim();
      const params = new URLSearchParams();
      if (q) params.set("q", q);
      params.set("limit", "8");
      const res = await fetch(`./api/city-search?${params.toString()}`, {
        method: "GET",
        credentials: "same-origin",
        mode: "same-origin",
        cache: "no-store",
        redirect: "error",
        referrer: "",
        referrerPolicy: "same-origin",
        headers: { Accept: "application/json", "X-Collie-Pasture": "1" },
        signal: global.AbortSignal?.timeout?.(6000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      return Array.isArray(data?.results) ? data.results : [];
    }

    function renderCitySearchResults(items, message) {
      const box = $("wp-city-results");
      if (!box) return;
      box.replaceChildren();
      box.classList.remove("hidden");
      if (message) {
        const emp = document.createElement("div");
        emp.className = "wp-city-empty";
        emp.textContent = message;
        box.appendChild(emp);
        lastCitySearchResults = [];
        return;
      }
      if (!items || !items.length) {
        const emp = document.createElement("div");
        emp.className = "wp-city-empty";
        emp.textContent = "未找到匹配城市，可尝试中文或拼音";
        box.appendChild(emp);
        lastCitySearchResults = [];
        return;
      }
      lastCitySearchResults = items;
      for (const city of items) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "wp-city-item";
        btn.setAttribute("role", "option");

        const mainWrap = document.createElement("span");
        mainWrap.className = "wp-city-item-main";
        const nm = document.createElement("span");
        nm.className = "wp-city-item-name";
        nm.textContent = city.name;
        const subParts = [city.region, city.country].filter((v, idx, arr) => v && v !== city.name && arr.indexOf(v) === idx);
        const sub = document.createElement("span");
        sub.className = "wp-city-item-sub";
        sub.textContent = subParts.join(" · ");
        mainWrap.append(nm, sub);

        const tag = document.createElement("span");
        tag.className = "wp-city-item-tag";
        tag.textContent = pinnedLocation && pinnedLocation.name === city.name ? "已固定" : "固定";

        btn.append(mainWrap, tag);
        btn.addEventListener("mousedown", (ev) => {
          ev.preventDefault();
          pinCity(city);
        });
        box.appendChild(btn);
      }
    }

    async function runCitySearchNow(rawQuery) {
      const q = String(rawQuery || "").trim();
      if (!q) {
        hideCitySearchResults();
        return [];
      }
      const seq = ++citySearchSeq;
      renderCitySearchResults([], "搜索城市中…");
      try {
        const items = await searchCities(q);
        if (seq !== citySearchSeq) return items;
        renderCitySearchResults(items, null);
        return items;
      } catch (_) {
        if (seq !== citySearchSeq) return [];
        renderCitySearchResults([], "城市搜索暂不可用，请点击下方常用城市");
        return [];
      }
    }

    async function pinCity(city) {
      if (!city || pinSaving) return null;
      pinSaving = true;
      if (weatherPopoverOpen) renderWeatherPopover(renderer.getWeatherState());
      const normalizedPayload = {
        name: String(city.name || "").trim(),
        region: String(city.region || "").trim(),
        country: String(city.country || "").trim(),
        lat: Number(city.lat),
        lon: Number(city.lon),
        timezone: String(city.timezone || "").trim(),
      };
      try {
        const res = await fetch("./api/location", {
          method: "POST",
          credentials: "same-origin",
          mode: "same-origin",
          cache: "no-store",
          redirect: "error",
          referrer: "",
          referrerPolicy: "same-origin",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            "X-Collie-Pasture": "1",
          },
          body: JSON.stringify(normalizedPayload),
          signal: global.AbortSignal?.timeout?.(8000),
        });
        const data = await res.json().catch(() => null);
        if (res.ok && data?.ok) {
          pinnedLocation = data.pinned || normalizedPayload;
          pinnedLocationSource = "server";
          saveLocalPinnedLocation(null);
        } else if (isHubCrossOriginReject(res.status, data)) {
          // Reverse proxy rewrote Host without rewriting Origin, causing Hub's plugin POST guard to reject.
          // Persist pinned city in browser localStorage and feed exact coords/tz into GET ./api/environment.
          pinnedLocation = normalizedPayload;
          pinnedLocationSource = "local";
          saveLocalPinnedLocation(normalizedPayload);
        } else {
          throw new Error(data?.error || `HTTP ${res.status}`);
        }
        clearCitySearch();
        if (renderer.getWeatherState()?.previewId) {
          applyWeatherPreview(null);
        }
        if (!autoEnvEnabled || manualThemeOverride) {
          setAutoEnvState(true, { persist: true });
        }
        const env = await fetchLiveEnvironment({ force: true, allowGeo: false, checkPinned: false, notify: false });
        const t = env?.weather?.temperature_c;
        const tStr = (t !== null && t !== undefined && Number.isFinite(Number(t))) ? ` ${Math.round(Number(t))}°C` : "";
        const wxLbl = env?.weather?.label || "晴朗";
        showToast(`已固定城市：${pinnedLocation?.name || city.name} · ${wxLbl}${tStr}`);
        return pinnedLocation;
      } catch (err) {
        showToast(`固定城市失败：${err.message || "请重试"}`, true);
        return null;
      } finally {
        pinSaving = false;
        if (weatherPopoverOpen) renderWeatherPopover(renderer.getWeatherState());
      }
    }

    async function unpinCity() {
      if (pinSaving) return false;
      pinSaving = true;
      if (weatherPopoverOpen) renderWeatherPopover(renderer.getWeatherState());
      const wasLocalOnly = pinnedLocationSource === "local";
      try {
        saveLocalPinnedLocation(null);
        const res = await fetch("./api/location", {
          method: "POST",
          credentials: "same-origin",
          mode: "same-origin",
          cache: "no-store",
          redirect: "error",
          referrer: "",
          referrerPolicy: "same-origin",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            "X-Collie-Pasture": "1",
          },
          body: JSON.stringify({ clear: true }),
          signal: global.AbortSignal?.timeout?.(8000),
        });
        const data = await res.json().catch(() => null);
        if (!res.ok || !data?.ok) {
          if (!(wasLocalOnly && isHubCrossOriginReject(res.status, data))) {
            throw new Error(data?.error || `HTTP ${res.status}`);
          }
        }
        pinnedLocation = null;
        pinnedLocationSource = "none";
        clearCitySearch();
        const env = await fetchLiveEnvironment({ force: true, allowGeo: false, checkPinned: false, notify: false });
        const city = env?.location?.city || "自动定位";
        showToast(`已恢复自动定位：${city}`);
        return true;
      } catch (err) {
        showToast(`取消固定失败：${err.message || "请重试"}`, true);
        return false;
      } finally {
        pinSaving = false;
        if (weatherPopoverOpen) renderWeatherPopover(renderer.getWeatherState());
      }
    }

    // Build quick popular city chips inside #weather-popover
    const wpQuickCities = $("wp-quick-cities");
    if (wpQuickCities) {
      wpQuickCities.replaceChildren();
      for (const city of QUICK_PIN_CITIES) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "wp-city-chip";
        chip.dataset.cityName = city.name;
        chip.title = `固定城市为「${city.name}」（跳过代理 IP 定位）`;
        chip.textContent = city.name;
        chip.addEventListener("click", () => {
          pinCity(city);
        });
        wpQuickCities.appendChild(chip);
      }
    }

    const wpCityInput = $("wp-city-input");
    const wpCityClear = $("wp-city-clear");
    if (wpCityInput) {
      wpCityInput.addEventListener("input", () => {
        const val = wpCityInput.value;
        if (wpCityClear) wpCityClear.classList.toggle("hidden", val.length === 0);
        clearTimeout(citySearchTimer);
        citySearchTimer = 0;
        if (!val.trim()) {
          citySearchSeq += 1;
          hideCitySearchResults();
          return;
        }
        citySearchTimer = setTimeout(() => {
          citySearchTimer = 0;
          runCitySearchNow(wpCityInput.value);
        }, 220);
      });
      wpCityInput.addEventListener("keydown", async (ev) => {
        if (ev.isComposing || ev.keyCode === 229) return;
        if (ev.key === "Enter") {
          const q = wpCityInput.value.trim();
          if (!q) return;
          ev.preventDefault();
          clearTimeout(citySearchTimer);
          citySearchTimer = 0;
          const items = lastCitySearchResults.length ? lastCitySearchResults : await runCitySearchNow(q);
          if (items && items.length) {
            pinCity(items[0]);
          }
        } else if (ev.key === "Escape") {
          ev.preventDefault();
          ev.stopPropagation();
          if (wpCityInput.value) {
            clearCitySearch();
          } else {
            wpCityInput.blur();
          }
        }
      });
    }
    if (wpCityClear) {
      wpCityClear.addEventListener("click", () => {
        clearCitySearch();
        if (wpCityInput) wpCityInput.focus();
      });
    }
    const wpUnpinBtn = $("wp-unpin");
    if (wpUnpinBtn) {
      wpUnpinBtn.addEventListener("click", () => {
        unpinCity();
      });
    }

    // Build compact 3x3 preview chips inside #weather-popover
    const wpPreviewGrid = $("wp-preview-grid");
    if (wpPreviewGrid && WeatherMod && Array.isArray(WeatherMod.PREVIEW_OPTIONS)) {
      wpPreviewGrid.replaceChildren();
      for (const opt of WeatherMod.PREVIEW_OPTIONS) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "wp-chip";
        chip.dataset.previewId = opt.id;
        chip.title = `预览「${opt.fullLabel}」草原氛围`;
        const icSpan = document.createElement("span");
        icSpan.textContent = opt.icon;
        const lbSpan = document.createElement("span");
        lbSpan.textContent = opt.label;
        chip.append(icSpan, lbSpan);
        chip.addEventListener("click", () => {
          const curPv = renderer.getWeatherState()?.previewId || null;
          if (curPv === opt.id) {
            applyWeatherPreview(null);
            showToast("已恢复实时草原环境");
          } else {
            applyWeatherPreview(opt.id);
            showToast(`正在预览：${opt.icon} ${opt.fullLabel}`);
          }
        });
        wpPreviewGrid.appendChild(chip);
      }
    }

    // Build compact 4-tier wind coupling preview chips inside #weather-popover
    const wpWindGrid = $("wp-wind-grid");
    if (wpWindGrid && WeatherMod && Array.isArray(WeatherMod.WIND_PREVIEW_OPTIONS)) {
      wpWindGrid.replaceChildren();
      for (const opt of WeatherMod.WIND_PREVIEW_OPTIONS) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "wp-chip";
        chip.dataset.windTier = opt.id;
        chip.dataset.windKmh = String(opt.kmh);
        chip.title = `预览${opt.label}（${opt.hint}，联动风车/草丛/树冠）`;
        chip.textContent = opt.label;
        chip.addEventListener("click", () => {
          const curWind = renderer.getWeatherState()?.windOverrideKmh;
          if (curWind !== null && curWind !== undefined && Math.round(Number(curWind)) === opt.kmh) {
            applyWindOverride(null);
            showToast("已恢复实时风速联动");
          } else {
            applyWindOverride(opt.kmh);
            showToast(`正在预览风速：${opt.label}（${opt.kmh} km/h）`);
          }
        });
        wpWindGrid.appendChild(chip);
      }
    }
    const wpClearWind = $("wp-clear-wind");
    if (wpClearWind) {
      wpClearWind.addEventListener("click", () => {
        applyWindOverride(null);
        showToast("已恢复实时风速联动");
      });
    }

    // Browser Geolocation (short timeout, silent fallback, zero annoying permission popups if denied)
    async function probeBrowserCoords(timeoutMs, forceFresh) {
      if (typeof navigator === "undefined" || !navigator.geolocation || typeof navigator.geolocation.getCurrentPosition !== "function") {
        return null;
      }
      try {
        if (navigator.permissions && typeof navigator.permissions.query === "function") {
          const st = await navigator.permissions.query({ name: "geolocation" });
          if (st && st.state === "denied") return null;
        }
      } catch (_) { /* Permissions API unsupported -> try geolocation with short timeout */ }

      return new Promise((resolve) => {
        let done = false;
        const finish = (val) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve(val);
        };
        const timer = setTimeout(() => finish(null), timeoutMs + 250);
        try {
          navigator.geolocation.getCurrentPosition(
            (pos) => {
              const lat = pos?.coords?.latitude;
              const lon = pos?.coords?.longitude;
              if (Number.isFinite(lat) && Number.isFinite(lon)) {
                finish({ lat: Number(lat.toFixed(2)), lon: Number(lon.toFixed(2)) });
              } else {
                finish(null);
              }
            },
            () => finish(null),
            {
              enableHighAccuracy: false,
              timeout: timeoutMs,
              maximumAge: forceFresh ? 0 : 600000,
            }
          );
        } catch (_) {
          finish(null);
        }
      });
    }

    async function fetchLiveEnvironment(opts) {
      const cfg = opts || {};
      const force = Boolean(cfg.force);
      const notify = Boolean(cfg.notify);
      envLoading = true;
      const refreshBtn = $("wp-refresh");
      if (refreshBtn) {
        refreshBtn.disabled = true;
        refreshBtn.textContent = "↻ 定位中…";
      }
      if (weatherPopoverOpen) renderWeatherPopover(renderer.getWeatherState());

      try {
        // Fast loopback check for server-persisted pinned city so pinned users never incur geolocation delay/prompts
        if (cfg.checkPinned !== false && !pinnedLocation) {
          await fetchPinnedLocation();
        }
        let coords = null;
        // Opt-in browser geolocation ONLY when explicitly triggered by user clicking the locate button
        if (cfg.allowGeo === true && !pinnedLocation) {
          coords = await probeBrowserCoords(force ? 3500 : 2200, force);
        }
        const params = new URLSearchParams();
        const useLocalPin = Boolean(pinnedLocation && pinnedLocationSource === "local");
        if (useLocalPin) {
          params.set("lat", String(pinnedLocation.lat));
          params.set("lon", String(pinnedLocation.lon));
          if (pinnedLocation.timezone) params.set("tz", pinnedLocation.timezone);
        } else {
          if (coords) {
            params.set("lat", String(coords.lat));
            params.set("lon", String(coords.lon));
          }
          try {
            const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
            if (tz) params.set("tz", tz);
          } catch (_) {}
        }
        if (force) params.set("refresh", "1");

        const qs = params.toString();
        const url = qs ? `./api/environment?${qs}` : "./api/environment";
        const res = await fetch(url, {
          method: "GET",
          credentials: "same-origin",
          mode: "same-origin",
          cache: "no-store",
          redirect: "error",
          referrer: "",
          referrerPolicy: "same-origin",
          headers: { Accept: "application/json", "X-Collie-Pasture": "1" },
          signal: global.AbortSignal?.timeout?.(8000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (data && data.available) {
          if (data.pinned_location && typeof data.pinned_location === "object") {
            pinnedLocation = data.pinned_location;
            pinnedLocationSource = "server";
          } else if (useLocalPin && pinnedLocation) {
            data.location = {
              ...(data.location || {}),
              city: pinnedLocation.name,
              region: pinnedLocation.region || "",
              country: pinnedLocation.country || "",
              lat: pinnedLocation.lat,
              lon: pinnedLocation.lon,
              source: "pinned",
              pinned: true,
            };
            data.location_source = "pinned";
            data.pinned_location = pinnedLocation;
          } else if ("pinned_location" in data) {
            pinnedLocation = data.pinned_location || null;
            pinnedLocationSource = pinnedLocation ? "server" : "none";
          }
          currentEnv = data;
          renderer.setEnvironmentData(data, { snap: false });
          const ws = renderer.getWeatherState();
          updateWeatherPill(ws);
          if (notify) {
            const city = data.location?.city || "当前位置";
            const t = data.weather?.temperature_c;
            const tStr = (t !== null && t !== undefined && Number.isFinite(Number(t))) ? ` ${Math.round(Number(t))}°C` : "";
            showToast(`已同步环境：${city} · ${data.weather?.label || "晴朗"}${tStr}`);
          }
          return data;
        }
      } catch (_) {
        // Silent graceful fallback to local clock on startup; brief toast only on explicit user refresh
        if (!currentEnv && WeatherMod) {
          currentEnv = WeatherMod.computeLocalFallbackEnvironment(new Date());
          renderer.setEnvironmentData(currentEnv, { snap: false });
          updateWeatherPill(renderer.getWeatherState());
        }
        if (notify) {
          showToast("外部天气源暂不可达，已降级为本机时段氛围");
        }
      } finally {
        envLoading = false;
        if (refreshBtn) {
          refreshBtn.disabled = false;
          refreshBtn.textContent = pinnedLocation ? "↻ 刷新固定天气" : "↻ 重新定位刷新";
        }
        if (weatherPopoverOpen) renderWeatherPopover(renderer.getWeatherState());
      }
      return currentEnv;
    }

    // Seed immediate local-clock atmosphere (zero first-paint blocking!)
    if (WeatherMod) {
      currentEnv = WeatherMod.computeLocalFallbackEnvironment(new Date());
      renderer.setAutoEnvironment(autoEnvEnabled, { snap: true });
      renderer.setEnvironmentData(currentEnv, { snap: true });
      const savedWeatherMode = String(settings.get("weatherMode") || "auto");
      if (savedWeatherMode && savedWeatherMode !== "auto") {
        applyWeatherPreview(savedWeatherMode, { snap: true, fromSettings: true });
      } else {
        updateWeatherPill(renderer.getWeatherState());
      }
    }

    // Unified Settings Modal & Live Reactive Subscription (instant effect, zero page reload)
    settingsModal = SettingsMod
      ? SettingsMod.createSettingsModal({
          root: $("settings-modal"),
          manager: settings,
          triggerBtn: $("btn-settings"),
          ctx: settingsCtx,
          onOpen: () => {
            if (weatherPopoverOpen) closeWeatherPopover();
            if (skinPopoverOpen) closeSkinPopover();
            if (gamePopoverOpen) closeGamePopover();
            fetchExternalSkins();
          },
          onReset: (changedKeys) => {
            showToast(changedKeys && changedKeys.length ? "已恢复全部默认设置" : "当前已是默认配置");
          },
        })
      : { open: () => false, close: () => false, toggle: () => false, isOpen: () => false, sync: () => {} };

    const settingsBtnEl = $("btn-settings");
    if (settingsBtnEl) {
      settingsBtnEl.addEventListener("click", (ev) => {
        ev.stopPropagation();
        settingsModal.toggle();
      });
    }

    settings.subscribe(({ changedKeys, values, source }) => {
      if (source === "external") {
        settingsModal.sync();
        return;
      }
      const changed = new Set(changedKeys || []);
      if (changed.has("hideDrawerActivity") && typeof store.setHideDrawerActivity === "function") {
        store.setHideDrawerActivity(Boolean(values.hideDrawerActivity));
      }
      if (changed.has("hideDrawerActivity") || changed.has("autoCloseDrawerAfterAction") || changed.has("autoMarkRead")) {
        if (typeof drawer.applySettings === "function") drawer.applySettings();
      }
      if (changed.has("activitySortMode")) {
        activitySortMode = String(values.activitySortMode || "activity");
        if (activitySortMode !== "stable" && Layout && typeof Layout.resetStickySpots === "function") {
          Layout.resetStickySpots();
        }
        recomputeAndDraw(false);
      }
      if (changed.has("stageStripMaxCards") && stageStrip && typeof stageStrip.setMaxCards === "function") {
        stageStrip.setMaxCards(values.stageStripMaxCards, { silent: true });
      }
      if (changed.has("autoPenIdleMs") && typeof store.setAutoPenIdleMs === "function") {
        const nextMs = Number(values.autoPenIdleMs);
        if (Number.isFinite(nextMs) && store.getAutoPenIdleMs() !== nextMs) {
          store.setAutoPenIdleMs(nextMs);
        }
      }
      if (changed.has("zoneRules") && typeof store.setZoneRules === "function") {
        store.setZoneRules(values.zoneRules);
      }
      if (changed.has("skin")) {
        applySkin(values.skin, { toast: false, fromSettings: true });
      }
      if (changed.has("petCoat")) {
        try { localStorage.setItem("collie.coat", JSON.stringify(values.petCoat)); } catch (_) {}
        if (Appearance && typeof Appearance.applyLook === "function") Appearance.applyLook();
      }
      if (changed.has("weatherMode")) {
        const mode = String(values.weatherMode || "auto");
        if (mode === "auto") {
          setAutoEnvState(true, { persist: true });
          applyWeatherPreview(null, { fromSettings: true });
        } else {
          applyWeatherPreview(mode, { fromSettings: true });
        }
      }
      if (changed.has("ecoMode")) {
        setEffectsEnabled(!values.ecoMode, { fromSettings: true });
      }
      if (changed.has("showMinimap") && typeof renderer.setMinimapEnabled === "function") {
        renderer.setMinimapEnabled(Boolean(values.showMinimap));
      }
      if (changed.has("defaultZoom") && typeof renderer.setDefaultZoomMode === "function") {
        renderer.setDefaultZoomMode(String(values.defaultZoom || "comfort"), { applyNow: true, animate: true });
      }
      if (changed.has("hideLabels")) {
        setLabelsHidden(Boolean(values.hideLabels), { fromSettings: true });
      }
      if (changed.has("zenMode")) {
        setZenMode(Boolean(values.zenMode), { fromSettings: true, toast: false });
      }
      if (changed.has("bgmEnabled") && typeof sound.setBgmEnabled === "function") {
        sound.setBgmEnabled(Boolean(values.bgmEnabled));
        syncBgmBtn();
      }
      if (changed.has("bgmVolume") && typeof sound.setBgmVolumeScale === "function") {
        sound.setBgmVolumeScale(Number(values.bgmVolume ?? 100) / 100);
        syncBgmBtn();
      }
      if (changed.has("bgmLoopMode") && typeof sound.setBgmLoopMode === "function") {
        sound.setBgmLoopMode(String(values.bgmLoopMode || "playlist"));
        syncBgmBtn();
      }
      if (changed.has("sfxEnabled") && typeof sound.setEnabled === "function") {
        sound.setEnabled(Boolean(values.sfxEnabled));
        syncSoundBtn();
      }
      if (changed.has("sfxVolume") && typeof sound.setSfxVolume === "function") {
        sound.setSfxVolume(Number(values.sfxVolume ?? 100) / 100);
      }
      if (changed.has("notifyOnlyOnTaskFinish") && typeof renderer.setNotifyOnlyOnTaskFinish === "function") {
        renderer.setNotifyOnlyOnTaskFinish(Boolean(values.notifyOnlyOnTaskFinish));
      }
      settingsModal.sync();
    });

    if (typeof sound.onBgmChange === "function") {
      sound.onBgmChange(() => settingsModal.sync());
    }
    if (typeof store.subscribe === "function") {
      store.subscribe((m) => {
        if (m && Number.isFinite(Number(m.autoPenIdleMs)) && Number(m.autoPenIdleMs) !== Number(settings.get("autoPenIdleMs"))) {
          settings.set("autoPenIdleMs", Number(m.autoPenIdleMs), { source: "external" });
        }
        if (settingsModal && settingsModal.isOpen()) {
          settingsModal.sync();
        }
      });
    }

    // Manual theme button: always works cleanly & takes precedence over auto-theme until user re-enables Auto-Environment
    $("btn-theme").addEventListener("click", () => {
      manualThemeOverride = true;
      if (renderer.getWeatherState()?.previewId) {
        renderer.setWeatherPreview(null, { snap: true });
        settings.set("weatherMode", "auto", { source: "external" });
      }
      renderer.setAutoEnvironment(false, { snap: true });
      Appearance.toggleTheme();
      const ws = renderer.getWeatherState();
      updateWeatherPill(ws);
      renderWeatherPopover(ws);
    });

    $("btn-weather").addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (weatherPopoverOpen) closeWeatherPopover();
      else openWeatherPopover();
    });

    const wpAutoToggle = $("wp-auto-toggle");
    if (wpAutoToggle) {
      wpAutoToggle.addEventListener("click", () => {
        const next = !(autoEnvEnabled && !manualThemeOverride);
        setAutoEnvState(next, { persist: true });
        if (next) {
          applyWeatherPreview(null);
          showToast("已开启自动随环境变化草原天气与日夜氛围");
        } else {
          showToast("已关闭自动随环境，可手动切换日夜或选择预览");
        }
      });
    }

    const wpRefreshBtn = $("wp-refresh");
    if (wpRefreshBtn) {
      wpRefreshBtn.addEventListener("click", () => {
        fetchLiveEnvironment({ force: true, allowGeo: !pinnedLocation, checkPinned: true, notify: true });
      });
    }

    const wpClearPreview = $("wp-clear-preview");
    if (wpClearPreview) {
      wpClearPreview.addEventListener("click", () => {
        applyWeatherPreview(null, { clearWind: true });
        showToast("已恢复实时草原环境");
      });
    }

    document.addEventListener("mousedown", (ev) => {
      if (!weatherPopoverOpen) return;
      const wrap = $("btn-weather")?.parentElement;
      if (wrap && !wrap.contains(ev.target)) {
        closeWeatherPopover();
      }
    });

    // Periodic local clock tick (60s) & live weather refresh (15m)
    setInterval(() => {
      if (!currentEnv || !WeatherMod) return;
      const prevPeriod = currentEnv.time?.period;
      const prevHhmm = currentEnv.time?.local_hhmm;
      currentEnv = WeatherMod.advanceEnvironmentClock(currentEnv, Date.now());
      if (currentEnv.time?.period !== prevPeriod) {
        renderer.setEnvironmentData(currentEnv, { snap: false });
        updateWeatherPill(renderer.getWeatherState());
      } else if (weatherPopoverOpen && currentEnv.time?.local_hhmm !== prevHhmm) {
        renderWeatherPopover(renderer.getWeatherState());
      }
    }, 60 * 1000);

    setInterval(() => {
      if (!document.hidden && autoEnvEnabled) {
        fetchLiveEnvironment({ force: false, allowGeo: false, notify: false });
      }
    }, 15 * 60 * 1000);

    // Kick off non-blocking environment fetch right after initial frame (never auto-prompts browser geolocation)
    setTimeout(() => {
      fetchLiveEnvironment({ force: false, allowGeo: false, notify: false });
    }, 120);

    $("view-topic").addEventListener("click", () => setViewMode("topic"));
    $("view-machine").addEventListener("click", () => setViewMode("machine"));

    const SearchMod = global.ColliePastureSearch;
    const btnSearch = $("btn-search");
    const btnSearchKbd = $("btn-search-kbd");
    const footSearchKbd = $("foot-search-kbd");
    const isMacEnv = SearchMod && typeof SearchMod.isMacPlatform === "function"
      ? SearchMod.isMacPlatform()
      : /Mac|iPhone|iPad|iPod/i.test(navigator.platform || "");
    const cmdKLabel = isMacEnv ? "⌘K" : "Ctrl+K";
    if (btnSearchKbd) btnSearchKbd.textContent = cmdKLabel;
    if (footSearchKbd) footSearchKbd.textContent = cmdKLabel;
    if (btnSearch) {
      const scInit = getActiveSkinCopy();
      btnSearch.title = `搜索${scInit.scene}、${scInit.barn}与全库历史话题及回复内容（快捷键 / 或 ${cmdKLabel}）`;
    }

    function openTopicFromSearchResult(topicKey, locationKind, topicObj, extraOpts) {
      const extra = extraOpts || {};
      const key = String(topicKey || "").trim();
      if (!key) return;
      clearAllSpotlightFilters();
      closeZenPopover();
      closeTopicContextMenu();
      if (locationKind === "meadow") {
        if (isZenModeActive() && store.isZenTopic && !store.isZenTopic(key)) {
          setZenMode(false, { skipCamera: true });
        }
        ensureTopicVisibleInActiveZone(key);
        const landing = renderer.flyToTopic(key, undefined, { durationMs: 1800 });
        drawer.open("topic", key, {
          anchor: landing ? landing.anchor : renderer.getEntityScreenPoint("topic", key),
          anchorBox: landing ? landing.anchorBox : renderer.getEntityScreenRect("topic", key),
          anchorClearance: 64,
          ...extra,
        });
        return;
      }
      const isArch = locationKind === "archive" || Boolean(topicObj && topicObj.isArchive);
      drawer.open("topic", key, {
        anchor: anchorFromElement(btnSearch),
        ...(isArch && topicObj ? { archiveTopic: topicObj } : {}),
        ...extra,
      });
    }

    const zenBtnEl = $("btn-zen");
    if (zenBtnEl) {
      zenBtnEl.addEventListener("click", (ev) => {
        ev.stopPropagation();
        setZenMode(!isZenModeActive(), { toast: true });
      });
    }
    const zenOutsideBtnEl = $("btn-zen-outside-attn");
    if (zenOutsideBtnEl) {
      zenOutsideBtnEl.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const outsideTopics = store.getModel()?.zenSummary?.outsideAttentionTopics || [];
        if (outsideTopics.length === 1) {
          jumpToZenOutsideAttentionTopic(outsideTopics[0]);
        } else if (zenPopoverOpen) {
          closeZenPopover();
        } else {
          openZenPopover();
        }
      });
    }
    const zopExitZenBtn = $("zop-exit-zen");
    if (zopExitZenBtn) {
      zopExitZenBtn.addEventListener("click", () => {
        setZenMode(false, { toast: true });
      });
    }
    const zenEmptySearchBtn = $("zen-empty-search");
    if (zenEmptySearchBtn) {
      zenEmptySearchBtn.addEventListener("click", () => {
        if (searchPalette) searchPalette.open({ selectExisting: true, triggerEl: btnSearch });
      });
    }
    const zenEmptyExitBtn = $("zen-empty-exit");
    if (zenEmptyExitBtn) {
      zenEmptyExitBtn.addEventListener("click", () => {
        setZenMode(false, { toast: true });
      });
    }
    document.addEventListener("mousedown", (ev) => {
      if (zenPopoverOpen) {
        const wrap = $("btn-zen-outside-attn")?.parentElement;
        if (wrap && !wrap.contains(ev.target)) closeZenPopover();
      }
      if (contextMenuOpen) {
        const menu = $("topic-context-menu");
        if (menu && !menu.contains(ev.target)) closeTopicContextMenu();
      }
    });
    syncZenUI(store.getModel());
    renderZoneBar(store.getModel());

    const zoneConfigBtnEl = $("btn-zone-config");
    if (zoneConfigBtnEl) {
      zoneConfigBtnEl.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (settingsModal && typeof settingsModal.focusSetting === "function") {
          settingsModal.focusSetting("zoneRules");
        } else if (settingsModal) {
          settingsModal.open();
        }
      });
    }

    const markAllReadBtnEl = $("btn-mark-all-read");
    if (markAllReadBtnEl) {
      let markAllReadBusy = false;
      markAllReadBtnEl.addEventListener("click", async (ev) => {
        ev.stopPropagation();
        if (markAllReadBusy) return;
        markAllReadBusy = true;
        markAllReadBtnEl.disabled = true;
        const lblEl = $("btn-mark-all-read-label");
        const prevLbl = lblEl ? lblEl.textContent : "";
        if (lblEl) lblEl.textContent = "同步中…";
        try {
          const curModel = store.getModel();
          const localRes = typeof store.markAllTopicsRead === "function"
            ? store.markAllTopicsRead()
            : { entryId: String(curModel?.latestEntryId || "") };
          const targetEntryId = String(localRes?.entryId || curModel?.latestEntryId || "").trim();
          let syncRes = null;
          if (targetEntryId && Actions && typeof Actions.markAllTopicsRead === "function") {
            syncRes = await Actions.markAllTopicsRead(targetEntryId, { event: ev, force: true });
          }
          if (syncRes && syncRes.ok) {
            showToast("已将全部话题标为已读并同步主程序");
          } else {
            showToast("已将全部话题标为已读");
          }
        } catch (err) {
          if (lblEl && prevLbl) lblEl.textContent = prevLbl;
          showToast((err && err.message) || "同步全部已读失败", true);
        } finally {
          markAllReadBusy = false;
          markAllReadBtnEl.disabled = false;
        }
      });
    }
    const zoneEmptyAllBtn = $("zone-empty-all");
    if (zoneEmptyAllBtn) {
      zoneEmptyAllBtn.addEventListener("click", () => {
        setActiveZone("all", { toast: true });
      });
    }

    if (SearchMod && typeof SearchMod.createSearchPalette === "function") {
      searchPalette = SearchMod.createSearchPalette({
        modalEl: $("search-modal"),
        cardEl: $("search-card"),
        inputEl: $("search-input"),
        clearEl: $("search-clear"),
        closeEl: $("search-close"),
        metaEl: $("search-meta"),
        panelEl: $("search-panel"),
        listEl: $("search-dropdown"),
        hintEl: $("search-hint"),
        triggerBtn: btnSearch,
        getModel: () => store.getModel(),
        getPetName: () => {
          const m = store.getModel();
          return (m && m.identity && m.identity.displayName) || "Collie";
        },
        getSkinCopy: () => getActiveSkinCopy(),
        isZenTopic: (k) => Boolean(store.isZenTopic && store.isZenTopic(k)),
        onToggleZenTopic: (k, title) => handleToggleZenTopic(k, title),
        searchRemote: (q, opts) => {
          if (typeof Actions.searchCollieCmdK === "function") {
            return Actions.searchCollieCmdK(q, opts);
          }
          return Actions.searchSuperHistory(q, { signal: opts?.signal, limit: 30 });
        },
        onOpenChange: (isOpen) => {
          if (isOpen) {
            closeWeatherPopover();
            closeSkinPopover();
            closeGamePopover();
            closeZenPopover();
            closeTopicContextMenu();
            if (drawer.hasOpenSelectionQuote && drawer.hasOpenSelectionQuote()) drawer.dismissSelectionQuote();
          }
        },
        onSelectTopic: (tp) => {
          if (!tp) return;
          openTopicFromSearchResult(tp.topicKey, tp.locationKind, tp.topicObj);
        },
        onSelectReply: (hit) => {
          if (!hit) return;
          const targetId = String(hit.targetId || hit.id || "").trim();
          const key = hit.locationKind === "free" ? "__free__" : String(hit.topicKey || hit.topic || "").trim();
          if (!key) return;
          openTopicFromSearchResult(key, hit.locationKind, hit.topicObj, {
            locateEntryId: targetId,
            locateFallbackEntry: hit,
          });
        },
        onSelectAgent: (ag) => {
          if (!ag) return;
          clearAllSpotlightFilters();
          if (ag.topicKey) {
            openTopicFromSearchResult(ag.topicKey, ag.locationKind || "barn", ag.topicObj);
            return;
          }
          if (ag.name) {
            drawer.open("agent", ag.name, { anchor: anchorFromElement(btnSearch) });
          }
        },
      });
    }

    $("btn-zoom-in").addEventListener("click", () => renderer.zoomBy(1.22));
    $("btn-zoom-out").addEventListener("click", () => renderer.zoomBy(0.82));
    $("btn-zoom-reset").addEventListener("click", () => renderer.fitWorld(true));
    const postcardBtn = $("btn-postcard");
    if (postcardBtn) {
      const downloadPostcardUrl = (url) => {
        const d = new Date();
        const fname = `collie-pasture-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}.png`;
        const a = document.createElement("a");
        a.href = url;
        a.download = fname;
        document.body.appendChild(a);
        a.click();
        a.remove();
      };
      const dataUrlToPngBlob = (dataUrl) => {
        const comma = dataUrl.indexOf(",");
        const b64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
        const bin = global.atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return new Blob([bytes], { type: "image/png" });
      };
      postcardBtn.addEventListener("click", async (ev) => {
        try {
          const url = renderer.exportPostcardDataUrl(new Date());
          if (!url || !url.startsWith("data:image/png")) throw new Error("生成牧场截图失败");
          if (ev && ev.shiftKey) {
            downloadPostcardUrl(url);
            showToast("已下载牧场明信片 PNG");
            return;
          }
          const canCopy = typeof navigator !== "undefined"
            && navigator.clipboard
            && typeof navigator.clipboard.write === "function"
            && typeof global.ClipboardItem === "function";
          if (canCopy) {
            try {
              const pngBlob = dataUrlToPngBlob(url);
              await navigator.clipboard.write([new global.ClipboardItem({ "image/png": pngBlob })]);
              showToast("已复制牧场截图到剪贴板，可直接粘贴");
              return;
            } catch (_) {
              // Clipboard permission denied or unsupported context -> graceful download fallback
            }
          }
          downloadPostcardUrl(url);
          showToast("当前环境不支持直接复制图片，已改为下载 PNG");
        } catch (err) {
          showToast(err.message || "导出牧场截图失败", true);
        }
      });
    }

    function isEditableTarget(el) {
      if (!el || el.nodeType !== 1) return false;
      const tag = el.tagName;
      if (tag === "TEXTAREA" || tag === "SELECT") return true;
      if (tag === "INPUT") {
        const t = String(el.type || "text").toLowerCase();
        return t !== "button" && t !== "submit" && t !== "reset" && t !== "checkbox" && t !== "radio";
      }
      return Boolean(el.isContentEditable);
    }

    /* ---------------- Isolated Pure-Frontend Game Mode Controller ---------------- */
    function syncPlaytimeUI(snap) {
      const s = snap || (playtimeTracker ? playtimeTracker.getSnapshot() : null);
      if (!s) return;
      const hudTime = $("game-today-time");
      const popTime = $("gp-today-pill");
      if (hudTime) hudTime.textContent = s.formattedTotal || "00:00";
      if (popTime) popTime.textContent = `今日已玩 ${s.formattedTotal || "00:00"}`;
      if (gamePopoverOpen) renderGamePopover();
    }

    function hideWellnessReminder() {
      const el = $("game-wellness");
      if (el) el.classList.add("hidden");
    }

    function showWellnessReminder(info) {
      if (!info) return;
      const el = $("game-wellness");
      const titleEl = $("game-wellness-title");
      const msgEl = $("game-wellness-msg");
      const attnBtn = $("game-wellness-attn");
      if (!el) return;
      if (titleEl) titleEl.textContent = info.title || "劳逸结合小提醒";
      if (msgEl) msgEl.textContent = info.message || "";
      const attnCnt = Number(store.getModel()?.counts?.attention || 0);
      if (attnBtn) attnBtn.classList.toggle("hidden", attnCnt <= 0);
      el.classList.remove("hidden");
    }

    const playtimeTracker = (GameMod && typeof GameMod.createPlaytimeTracker === "function")
      ? GameMod.createPlaytimeTracker({
          onTick: syncPlaytimeUI,
          onReminder: showWellnessReminder,
        })
      : null;

    function renderGamePopover() {
      const listEl = $("gp-list");
      const todayEl = $("gp-today-pill");
      const footEl = $("gp-foot");
      if (!listEl || !GameMod || typeof GameMod.listGames !== "function") return;
      const currentSkin = renderer.getSkin ? renderer.getSkin() : "pasture";
      const skinCfg = SpritesMod && typeof SpritesMod.getSkinConfig === "function"
        ? SpritesMod.getSkinConfig(currentSkin)
        : { id: currentSkin, label: currentSkin };
      const daily = playtimeTracker ? playtimeTracker.getSnapshot() : GameMod.loadDailyStats();
      if (todayEl) todayEl.textContent = `今日已玩 ${daily.formattedTotal || GameMod.formatDurationMMSS(daily.totalSeconds)}`;

      listEl.replaceChildren();
      const games = GameMod.listGames();
      const anySupported = typeof GameMod.hasAnySupportedGame === "function"
        ? GameMod.hasAnySupportedGame(currentSkin, skinCfg)
        : true;

      if (!anySupported) {
        const banner = document.createElement("div");
        banner.className = "gp-unsupported-banner";
        banner.setAttribute("role", "status");
        const bt = document.createElement("div");
        bt.className = "gp-unsupported-title";
        bt.textContent = "当前皮肤暂不支持游戏";
        const bd = document.createElement("div");
        bd.className = "gp-unsupported-desc";
        bd.textContent = `「${skinCfg.label || currentSkin}」为第三方皮肤且未适配游戏模式，切换至支持游戏的皮肤即可游玩。`;
        const switchBtn = document.createElement("button");
        switchBtn.type = "button";
        switchBtn.className = "gp-unsupported-switch";
        switchBtn.textContent = "切换至水彩草原游玩";
        switchBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          applySkin("pasture", { toast: true });
          renderGamePopover();
        });
        banner.append(bt, bd, switchBtn);
        listEl.appendChild(banner);
      }

      for (const g of games) {
        const supported = typeof GameMod.isGameSupportedForSkin === "function"
          ? GameMod.isGameSupportedForSkin(g.id, currentSkin, skinCfg)
          : true;
        const theme = GameMod.getGameTheme(g.id, currentSkin, skinCfg);
        const hs = GameMod.getHighScoreRecord(g.id);
        const card = document.createElement("button");
        card.type = "button";
        card.className = "gp-card" + (supported ? "" : " is-unsupported");
        card.dataset.gameId = g.id;
        card.dataset.supported = supported ? "1" : "0";
        card.setAttribute("role", "menuitem");
        if (!supported) card.setAttribute("aria-disabled", "true");

        const top = document.createElement("span");
        top.className = "gp-card-top";
        const nm = document.createElement("span");
        nm.className = "gp-card-name";
        nm.textContent = supported ? (theme.title || g.defaultTitle) : g.defaultTitle;
        const badge = document.createElement("span");
        if (!supported) {
          badge.className = "gp-card-badge unsupported";
          badge.textContent = "暂不支持";
        } else {
          badge.className = "gp-card-badge" + (g.mode === "overlay" ? " overlay" : "");
          badge.textContent = g.badge || (g.mode === "overlay" ? "当前草原直玩" : "独立沙盒 · 60s");
        }
        top.append(nm, badge);

        const desc = document.createElement("span");
        desc.className = "gp-card-desc";
        desc.textContent = supported
          ? (theme.subtitle || g.description || "")
          : (theme.reason || "该第三方皮肤未适配游戏模式，切换至支持游戏的皮肤即可游玩");

        const meta = document.createElement("span");
        meta.className = "gp-card-meta";
        if (!supported) {
          meta.textContent = `当前皮肤：${skinCfg.label || currentSkin} · 正常草原功能完全可用`;
        } else if (g.id === GameMod.LEAPFROG_GAME_ID) {
          meta.textContent = `最高分 ${hs.bestScore} · 今日跳羊 ${daily.totalJumps || 0} 次`;
        } else if (g.id === GameMod.COUNTING_GAME_ID) {
          meta.textContent = `最高分 ${hs.bestScore} · 历史最多命中 ${hs.bestCaught || 0} / 5 轮`;
        } else {
          meta.textContent = `最高分 ${hs.bestScore} · 历史最多入圈 ${hs.bestCaught || 0}`;
        }

        card.append(top, desc, meta);
        card.addEventListener("click", () => {
          if (!supported) {
            showToast(`当前皮肤「${skinCfg.label || currentSkin}」暂不支持「${g.defaultTitle}」，切换至支持游戏的皮肤即可游玩`);
            return;
          }
          closeGamePopover();
          enterGameMode(g.id);
        });
        listEl.appendChild(card);
      }

      if (footEl) {
        if (!anySupported) {
          footEl.textContent = "正常草原工作模式不受影响 · 切回支持皮肤即可开玩";
        } else {
          const jumpsPart = daily.totalJumps > 0 ? `今日跳羊 ${daily.totalJumps} 次 · ` : "";
          footEl.textContent = `${jumpsPart}纯前端零侵入 · Esc 随时退出`;
        }
      }
    }

    function closeGamePopover() {
      if (!gamePopoverOpen) return;
      gamePopoverOpen = false;
      const pop = $("game-popover");
      const btn = $("btn-game");
      if (pop) pop.classList.add("hidden");
      if (btn) {
        btn.setAttribute("aria-expanded", "false");
        btn.classList.remove("is-open");
      }
    }

    function openGamePopover() {
      if (skinPopoverOpen) closeSkinPopover();
      if (weatherPopoverOpen) closeWeatherPopover();
      if (zenPopoverOpen) closeZenPopover();
      if (contextMenuOpen) closeTopicContextMenu();
      gamePopoverOpen = true;
      renderGamePopover();
      const pop = $("game-popover");
      const btn = $("btn-game");
      if (pop) pop.classList.remove("hidden");
      if (btn) {
        btn.setAttribute("aria-expanded", "true");
        btn.classList.add("is-open");
      }
    }

    function syncGameAttentionBadge(model) {
      const badge = $("game-attn-badge");
      const txt = $("game-attn-text");
      if (!badge || !txt) return;
      const cnt = Number(model?.counts?.attention || 0);
      badge.classList.toggle("hidden", cnt <= 0);
      if (cnt > 0) {
        txt.textContent = `! ${cnt} 待拍板`;
        badge.title = `后台有 ${cnt} 项真实待拍板事项（不打断游戏，点击可退出并前往处理）`;
      }
    }

    function hideCountingPanel() {
      const panel = $("game-counting-panel");
      if (panel) panel.classList.add("hidden");
    }

    function syncCountingPanel(snap) {
      const panel = $("game-counting-panel");
      if (!panel) return;
      const isCounting = Boolean(GameMod && snap && snap.gameId === GameMod.COUNTING_GAME_ID);
      if (!isCounting || (snap.phase !== "answering" && snap.phase !== "reveal")) {
        panel.classList.add("hidden");
        return;
      }
      panel.classList.remove("hidden");
      const ansView = $("gc-answer-view");
      const revView = $("gc-reveal-view");
      if (snap.phase === "answering") {
        if (ansView) ansView.classList.remove("hidden");
        if (revView) revView.classList.add("hidden");
        const rBadge = $("gc-round-badge");
        const cdEl = $("gc-countdown");
        const fillEl = $("gc-progress-fill");
        const promptEl = $("gc-prompt");
        const valEl = $("gc-value");
        const subBtn = $("gc-btn-submit");
        if (rBadge) rBadge.textContent = `${snap.roundLabel || `第 ${snap.round} / ${snap.totalRounds} 轮`} · 眼力抢答`;
        const sec = snap.timeSec != null ? snap.timeSec : 0;
        const isUrgent = sec <= 3;
        const isWarn = !isUrgent && sec <= 6;
        if (cdEl) {
          cdEl.textContent = `${sec}s`;
          cdEl.classList.toggle("urgent", isUrgent);
          cdEl.classList.toggle("warn", isWarn);
        }
        if (fillEl) {
          fillEl.style.width = `${Math.round((snap.answerPct || 0) * 100)}%`;
          fillEl.classList.toggle("urgent", isUrgent);
          fillEl.classList.toggle("warn", isWarn);
        }
        if (promptEl) promptEl.textContent = snap.answerPrompt || `刚才跑过去几只真羊？（不算${snap.decoyLabel || "干扰角色"}哦！）`;
        if (valEl) valEl.textContent = String(snap.guessValue ?? 0);
        if (subBtn) subBtn.textContent = `${snap.actionLabel || "确认提交"} (Enter)`;
      } else if (snap.phase === "reveal" && snap.reveal) {
        if (ansView) ansView.classList.add("hidden");
        if (revView) revView.classList.remove("hidden");
        const rev = snap.reveal;
        const badgeEl = $("gc-rev-badge");
        const calloutEl = $("gc-rev-callout");
        const lineEl = $("gc-rev-line");
        const metaEl = $("gc-rev-meta");
        const nextBtn = $("gc-btn-next");
        if (badgeEl) {
          badgeEl.textContent = rev.badgeText || "";
          badgeEl.className = `gc-rev-badge ${rev.grade || "miss"}`;
        }
        if (calloutEl) calloutEl.textContent = rev.callout || "";
        if (lineEl) lineEl.textContent = rev.revealLine || "";
        if (metaEl) {
          const comboPart = rev.combo >= 2 ? ` · 连击 ×${rev.combo}` : "";
          metaEl.textContent = `你的回答：${rev.guess} 只${comboPart}`;
        }
        if (nextBtn) nextBtn.textContent = snap.isLastRound ? "查看总成绩 (Enter)" : "下一轮 (Enter)";
      }
    }

    function updateGameHud(snap) {
      if (!snap) return;
      const isLeapfrog = Boolean(GameMod && snap.gameId === GameMod.LEAPFROG_GAME_ID);
      const isCounting = Boolean(GameMod && snap.gameId === GameMod.COUNTING_GAME_ID);
      const isTimed = snap.timeSec != null;
      const titleEl = $("game-title");
      const timerEl = $("game-timer");
      const timerPill = $("game-timer-pill");
      const jumpsPill = $("game-jumps-pill");
      const jumpsEl = $("game-jumps");
      const scoreEl = $("game-score");
      const comboEl = $("game-combo");
      const comboPill = $("game-combo-pill");
      const wavePill = $("game-wave-pill");
      const waveEl = $("game-wave");
      const bestEl = $("game-best");
      const actionLbl = $("game-action-label");
      const actionChip = $("game-action-chip");
      const legendHerding = $("game-foot-legend-herding");
      const legendLeapfrog = $("game-foot-legend-leapfrog");
      const legendCounting = $("game-foot-legend-counting");

      if (titleEl) titleEl.textContent = snap.title || "牧羊赶圈";
      if (timerPill) {
        timerPill.classList.toggle("hidden", !isTimed);
        if (isTimed) {
          const activeUrgent = isCounting ? (snap.phase === "answering" && snap.timeSec <= 3) : (snap.timeSec <= 5 && snap.phase === "playing");
          const activeWarn = isCounting ? (snap.phase === "answering" && snap.timeSec > 3 && snap.timeSec <= 6) : (snap.timeSec > 5 && snap.timeSec <= 15 && snap.phase === "playing");
          timerPill.classList.toggle("urgent", activeUrgent);
          timerPill.classList.toggle("warn", activeWarn);
        }
      }
      if (timerEl && isTimed) timerEl.textContent = `${snap.timeSec}s`;
      if (jumpsPill) jumpsPill.classList.toggle("hidden", !isLeapfrog);
      if (jumpsEl && isLeapfrog) jumpsEl.textContent = String(snap.jumps || 0);
      const showWavePill = snap.wave != null || Boolean(snap.roundLabel);
      if (wavePill) wavePill.classList.toggle("hidden", !showWavePill);
      if (waveEl && showWavePill) waveEl.textContent = snap.roundLabel || `第 ${snap.wave} 波`;

      if (scoreEl) scoreEl.textContent = String(snap.score);
      if (comboEl) comboEl.textContent = `×${snap.combo}`;
      if (comboPill) comboPill.classList.toggle("hot", snap.combo >= 2);
      if (bestEl) bestEl.textContent = String(snap.bestScore);
      if (actionLbl) actionLbl.textContent = snap.actionLabel || (isLeapfrog ? "起跳越羊" : (isCounting ? "确认提交" : "汪！驱赶"));
      if (actionChip) {
        actionChip.classList.toggle("ready", Boolean(snap.actionReady));
        actionChip.classList.toggle("cooling", !snap.actionReady);
      }
      if (legendHerding) legendHerding.classList.toggle("hidden", isLeapfrog || isCounting);
      if (legendLeapfrog) legendLeapfrog.classList.toggle("hidden", !isLeapfrog);
      if (legendCounting) legendCounting.classList.toggle("hidden", !isCounting);
      const moveHint = $("game-foot-move-hint");
      const countHint = $("game-foot-count-hint");
      if (moveHint) moveHint.classList.toggle("hidden", isCounting);
      if (countHint) countHint.classList.toggle("hidden", !isCounting);
      syncCountingPanel(snap);
      if (playtimeTracker) syncPlaytimeUI(playtimeTracker.getSnapshot());
    }

    function hideGameResult() {
      const modal = $("game-result");
      if (modal) modal.classList.add("hidden");
      lastGameSummary = null;
    }

    function showGameResult(summary) {
      if (!summary) return;
      lastGameSummary = summary;
      if (playtimeTracker) playtimeTracker.flush();
      const modal = $("game-result");
      if (!modal) return;
      const modeEl = $("game-res-mode");
      const newBestEl = $("game-res-newbest");
      const verdictEl = $("game-res-verdict");
      const subEl = $("game-res-sub");
      const scoreEl = $("game-res-score");
      const caughtLbl = $("game-res-caught-label");
      const caughtEl = $("game-res-caught");
      const comboEl = $("game-res-combo");
      const bestEl = $("game-res-best");
      const breakdownEl = $("game-res-breakdown");

      if (modeEl) modeEl.textContent = summary.modeSubtitle || `${summary.title} · 60s 结算`;
      if (newBestEl) newBestEl.classList.toggle("hidden", !summary.isNewBest);
      if (verdictEl) verdictEl.textContent = summary.verdictTitle || "时间到！";
      if (subEl) subEl.textContent = summary.verdictSubtitle || "";
      if (scoreEl) scoreEl.textContent = String(summary.score);
      if (caughtLbl) caughtLbl.textContent = summary.caughtStatLabel || "入圈羊数";
      if (caughtEl) caughtEl.textContent = summary.caughtDisplay || String(summary.caught);
      if (comboEl) comboEl.textContent = `×${summary.maxCombo}`;
      if (bestEl) bestEl.textContent = String(summary.bestScore);
      if (breakdownEl) {
        if (typeof summary.breakdownText === "string" && summary.breakdownText) {
          breakdownEl.textContent = summary.breakdownText;
        } else {
          const bt = summary.caughtByType || {};
          breakdownEl.textContent = `普通羊 ${bt.normal || 0} · 敏捷羊 ${bt.agile || 0} · 打盹羊 ${bt.nap || 0}`;
        }
      }
      hideCountingPanel();
      modal.classList.remove("hidden");
    }

    function populateGameSelector() {
      const sel = $("game-selector");
      const titleEl = $("game-title");
      if (!sel || !GameMod || typeof GameMod.listGames !== "function") return;
      const currentSkin = renderer.getSkin ? renderer.getSkin() : "pasture";
      const games = typeof GameMod.getSupportedGamesForSkin === "function"
        ? GameMod.getSupportedGamesForSkin(currentSkin)
        : GameMod.listGames();
      sel.replaceChildren();
      if (games.length <= 1) {
        sel.classList.add("hidden");
        if (titleEl) titleEl.classList.remove("hidden");
        return;
      }
      for (const g of games) {
        const theme = GameMod.getGameTheme(g.id, currentSkin);
        const opt = document.createElement("option");
        opt.value = g.id;
        opt.textContent = theme.shortTitle || theme.title || g.defaultTitle || g.id;
        if (g.id === activeGameId) opt.selected = true;
        sel.appendChild(opt);
      }
      sel.classList.remove("hidden");
      if (titleEl) titleEl.classList.add("hidden");
    }

    function startGameSession(gameId) {
      if (!GameMod) return null;
      const resolvedId = GameMod.resolveGameId(gameId || activeGameId);
      const currentSkin = renderer.getSkin ? renderer.getSkin() : "pasture";
      if (typeof GameMod.isGameSupportedForSkin === "function" && !GameMod.isGameSupportedForSkin(resolvedId, currentSkin)) {
        return null;
      }
      const gameDef = GameMod.getGame(resolvedId);
      if (!gameDef) return null;

      if (activeGameSession) {
        activeGameSession.destroy();
        activeGameSession = null;
      }
      hideCountingPanel();
      hideGameResult();
      activeGameId = resolvedId;
      const creatureSnap = renderer.getCreatureStates ? renderer.getCreatureStates() : null;
      const startX = gameDef.mode === "overlay" && creatureSnap?.collie ? creatureSnap.collie.x : undefined;
      const startY = gameDef.mode === "overlay" && creatureSnap?.collie ? creatureSnap.collie.y : undefined;
      const initialLiveSheep = gameDef.mode === "overlay" && typeof renderer.getLiveSheepSnapshot === "function"
        ? renderer.getLiveSheepSnapshot()
        : undefined;

      activeGameSession = gameDef.createSession({
        skinId: currentSkin,
        sound,
        startX,
        startY,
        initialLiveSheep,
        onHudChange: updateGameHud,
        onFinish: showGameResult,
      });

      if (playtimeTracker) {
        playtimeTracker.startSession(resolvedId);
      }

      renderer.setGameBridge({
        getMode: () => (activeGameSession && activeGameSession.mode) || gameDef.mode || "overlay",
        isActive: () => Boolean(activeGameSession && activeGameSession.isActive()),
        isPlaying: () => Boolean(activeGameSession && activeGameSession.isPlaying()),
        step: (dt, env) => {
          if (!activeGameSession) return;
          activeGameSession.step(dt, env);
          if (playtimeTracker && activeGameSession.isPlaying() && !document.hidden) {
            playtimeTracker.tick(dt, Number(store.getModel()?.counts?.attention || 0));
          }
        },
        render: (ctxArg, env) => {
          if (activeGameSession) activeGameSession.render(ctxArg, env);
        },
        renderBackground: (activeGameSession && typeof activeGameSession.renderBackground === "function")
          ? (ctxArg, env) => {
              if (activeGameSession && typeof activeGameSession.renderBackground === "function") {
                activeGameSession.renderBackground(ctxArg, env);
              }
            }
          : undefined,
        getSheepOverride: (topicKey) => (
          activeGameSession && typeof activeGameSession.getSheepOverride === "function"
            ? activeGameSession.getSheepOverride(topicKey)
            : null
        ),
        getExtraSheepRenderItems: () => (
          activeGameSession && typeof activeGameSession.getExtraSheepRenderItems === "function"
            ? activeGameSession.getExtraSheepRenderItems()
            : []
        ),
        renderExtraSheep: (ctxArg, sheepItem, env) => {
          if (activeGameSession && typeof activeGameSession.renderExtraSheep === "function") {
            activeGameSession.renderExtraSheep(ctxArg, sheepItem, env);
          }
        },
        renderPracticeSheepIfNeeded: (ctxArg, env) => {
          if (activeGameSession && typeof activeGameSession.renderPracticeSheepIfNeeded === "function") {
            activeGameSession.renderPracticeSheepIfNeeded(ctxArg, env);
          }
        },
        renderPlayer: (ctxArg, env) => {
          if (activeGameSession && typeof activeGameSession.renderPlayer === "function") {
            activeGameSession.renderPlayer(ctxArg, env);
          }
        },
        renderForeground: (ctxArg, env) => {
          if (activeGameSession && typeof activeGameSession.renderForeground === "function") {
            activeGameSession.renderForeground(ctxArg, env);
          }
        },
        getPlayerRenderY: () => (
          activeGameSession && typeof activeGameSession.getPlayerRenderY === "function"
            ? activeGameSession.getPlayerRenderY()
            : 700
        ),
        handlePointer: (type, wx, wy) => {
          if (!activeGameSession || !activeGameSession.isPlaying()) return;
          if (type === "move") {
            activeGameSession.setPointerTarget(wx, wy, true);
          } else if (type === "down") {
            activeGameSession.setPointerTarget(wx, wy, true);
            activeGameSession.triggerAction(wx, wy);
          } else if (type === "leave") {
            activeGameSession.setPointerTarget(wx, wy, false);
          }
        },
      });
      populateGameSelector();
      syncSkinUI(currentSkin);
      syncSoundBtn();
      syncGameAttentionBadge(store.getModel());
      return activeGameSession;
    }

    function enterGameMode(gameId) {
      if (!GameMod) {
        showToast("游戏模块暂未加载", true);
        return false;
      }
      const currentSkin = renderer.getSkin ? renderer.getSkin() : "pasture";
      const resolvedId = GameMod.resolveGameId(gameId || activeGameId);
      if (typeof GameMod.isGameSupportedForSkin === "function" && !GameMod.isGameSupportedForSkin(resolvedId, currentSkin)) {
        const cfg = getActiveSkinConfig();
        showToast(`当前皮肤「${cfg.label || currentSkin}」暂不支持游戏，切换至支持游戏的皮肤即可游玩`);
        return false;
      }
      closeGamePopover();
      if (drawer.isOpen()) drawer.close();
      if (skinPopoverOpen) closeSkinPopover();
      if (weatherPopoverOpen) closeWeatherPopover();
      closeZenPopover();
      closeTopicContextMenu();
      if (searchPalette && searchPalette.isOpen()) searchPalette.close({ refocus: false });
      tooltip.classList.remove("visible");
      if (typeof renderer.cancelDrag === "function") renderer.cancelDrag();
      if (document.activeElement && isEditableTarget(document.activeElement)) {
        document.activeElement.blur();
      }

      if (!savedCameraBeforeGame && typeof renderer.getCameraSnapshot === "function") {
        savedCameraBeforeGame = renderer.getCameraSnapshot();
      }
      if (typeof renderer.fitPanorama === "function") {
        renderer.fitPanorama(false);
      } else {
        renderer.fitWorld(false);
      }

      const stageWrap = $("stage-wrap");
      const gHud = $("game-hud");
      const gFoot = $("game-foot");
      const gBtn = $("btn-game");
      if (stageWrap) stageWrap.classList.add("game-mode-active");
      if (gHud) gHud.classList.remove("hidden");
      if (gFoot) gFoot.classList.remove("hidden");
      if (gBtn) {
        gBtn.setAttribute("aria-pressed", "true");
        gBtn.classList.add("is-active");
      }

      const sess = startGameSession(gameId);
      if (!sess) {
        exitGameMode();
        return false;
      }
      return true;
    }

    function restartGameMode() {
      if (!activeGameSession) return enterGameMode(activeGameId);
      startGameSession(activeGameId);
      return true;
    }

    function exitGameMode(opts) {
      if (!activeGameSession && !$("stage-wrap")?.classList.contains("game-mode-active")) {
        return false;
      }
      if (playtimeTracker) playtimeTracker.endSession();
      hideWellnessReminder();
      if (activeGameSession) {
        activeGameSession.destroy();
        activeGameSession = null;
      }
      hideCountingPanel();
      hideGameResult();
      const stageWrap = $("stage-wrap");
      const gHud = $("game-hud");
      const gFoot = $("game-foot");
      const gBtn = $("btn-game");
      if (stageWrap) stageWrap.classList.remove("game-mode-active");
      if (gHud) gHud.classList.add("hidden");
      if (gFoot) gFoot.classList.add("hidden");
      if (gBtn) {
        gBtn.setAttribute("aria-pressed", "false");
        gBtn.classList.remove("is-active");
      }

      renderer.setGameBridge(null);
      if (savedCameraBeforeGame && typeof renderer.restoreCameraSnapshot === "function") {
        renderer.restoreCameraSnapshot(savedCameraBeforeGame);
        savedCameraBeforeGame = null;
      } else {
        renderer.renderOnce();
      }
      syncZenUI(store.getModel());
      renderZoneBar(store.getModel());
      syncStageStrip(store.getModel());
      if (opts && opts.openAttention) {
        cycleNextAttention();
      }
      return true;
    }

    const gameBtnEl = $("btn-game");
    if (gameBtnEl) {
      gameBtnEl.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (activeGameSession) exitGameMode();
        else if (gamePopoverOpen) closeGamePopover();
        else openGamePopover();
      });
    }
    document.addEventListener("mousedown", (ev) => {
      if (!gamePopoverOpen) return;
      const wrap = $("btn-game")?.parentElement;
      if (wrap && !wrap.contains(ev.target)) {
        closeGamePopover();
      }
    });
    const gameWellnessDismiss = $("game-wellness-dismiss");
    if (gameWellnessDismiss) {
      gameWellnessDismiss.addEventListener("click", () => hideWellnessReminder());
    }
    const gameWellnessAttn = $("game-wellness-attn");
    if (gameWellnessAttn) {
      gameWellnessAttn.addEventListener("click", () => {
        hideWellnessReminder();
        exitGameMode({ openAttention: true });
      });
    }
    const gameSelectorEl = $("game-selector");
    if (gameSelectorEl) {
      gameSelectorEl.addEventListener("change", () => {
        if (activeGameSession) startGameSession(gameSelectorEl.value);
      });
    }
    const gameAttnBtn = $("game-attn-badge");
    if (gameAttnBtn) {
      gameAttnBtn.addEventListener("click", () => {
        exitGameMode({ openAttention: true });
      });
    }
    const gameSkinBtn = $("game-btn-skin");
    if (gameSkinBtn) {
      gameSkinBtn.addEventListener("click", () => {
        const allSkins = (SpritesMod && typeof SpritesMod.listSkins === "function")
          ? SpritesMod.listSkins()
          : [{ id: "pasture" }, { id: "shanshui" }];
        const compatible = allSkins
          .filter((s) => !(GameMod && typeof GameMod.isGameSupportedForSkin === "function") || GameMod.isGameSupportedForSkin(activeGameId, s.id, s))
          .map((s) => s.id);
        const pool = compatible.length ? compatible : ["pasture", "shanshui"];
        const cur = renderer.getSkin ? renderer.getSkin() : "pasture";
        const idx = pool.indexOf(cur);
        const next = pool[(idx + 1) % pool.length] || "pasture";
        applySkin(next, { toast: true });
      });
    }
    const gameSoundBtn = $("game-btn-sound");
    if (gameSoundBtn) {
      gameSoundBtn.addEventListener("click", () => {
        const on = sound.toggle();
        syncSoundBtn();
        settings.set("sfxEnabled", on, { source: "external" });
        const sc = getActiveSkinCopy();
        showToast(on ? (sc.isDefaultPasture ? "游戏与牧场音效已开启" : `游戏与${sc.scene}音效已开启`) : "已静音");
      });
    }
    const gameRestartBtn = $("game-btn-restart");
    if (gameRestartBtn) {
      gameRestartBtn.addEventListener("click", () => restartGameMode());
    }
    const gameExitTopBtn = $("game-btn-exit-top");
    if (gameExitTopBtn) {
      gameExitTopBtn.addEventListener("click", () => exitGameMode());
    }
    const gameReplayBtn = $("game-btn-replay");
    if (gameReplayBtn) {
      gameReplayBtn.addEventListener("click", () => restartGameMode());
    }
    const gameExitBtn = $("game-btn-exit");
    if (gameExitBtn) {
      gameExitBtn.addEventListener("click", () => exitGameMode());
    }
    const gcMinusBtn = $("gc-btn-minus");
    if (gcMinusBtn) {
      gcMinusBtn.addEventListener("click", () => {
        if (activeGameSession && typeof activeGameSession.adjustGuess === "function") {
          activeGameSession.adjustGuess(-1);
        }
      });
    }
    const gcPlusBtn = $("gc-btn-plus");
    if (gcPlusBtn) {
      gcPlusBtn.addEventListener("click", () => {
        if (activeGameSession && typeof activeGameSession.adjustGuess === "function") {
          activeGameSession.adjustGuess(1);
        }
      });
    }
    const gcSubmitBtn = $("gc-btn-submit");
    if (gcSubmitBtn) {
      gcSubmitBtn.addEventListener("click", () => {
        if (activeGameSession && typeof activeGameSession.submitAnswer === "function") {
          activeGameSession.submitAnswer();
        }
      });
    }
    const gcNextBtn = $("gc-btn-next");
    if (gcNextBtn) {
      gcNextBtn.addEventListener("click", () => {
        if (activeGameSession && typeof activeGameSession.advanceFromReveal === "function") {
          activeGameSession.advanceFromReveal();
        }
      });
    }

    global.addEventListener("keyup", (e) => {
      if (activeGameSession) activeGameSession.setKeyState(e.key, false);
    });
    global.addEventListener("blur", () => {
      if (activeGameSession) activeGameSession.clearInputs();
    });
    global.addEventListener("pagehide", () => {
      if (playtimeTracker) playtimeTracker.flush();
    });
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        if (activeGameSession) activeGameSession.clearInputs();
        if (playtimeTracker) playtimeTracker.flush();
      }
    });

    // Keyboard shortcuts (100% pass-through when any input/textarea/IME is active)
    global.addEventListener("keydown", (e) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (activeGameSession) {
        if (e.key === "Escape") {
          e.preventDefault();
          exitGameMode();
          return;
        }
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        if (e.key === " ") {
          e.preventDefault();
          if (activeGameSession.isPlaying()) activeGameSession.triggerAction();
          return;
        }
        if (activeGameSession.setKeyState(e.key, true)) {
          e.preventDefault();
          return;
        }
        // Prevent normal pasture shortcuts while in Game Mode
        return;
      }
      const shortcutCtx = {
        gameModeActive: Boolean(activeGameSession),
        settingsModalOpen: Boolean(settingsModal && settingsModal.isOpen()),
        lightboxOpen: Boolean(drawer.isLightboxOpen && drawer.isLightboxOpen()),
        activeElement: document.activeElement,
      };
      if (searchPalette && SearchMod && SearchMod.shouldTriggerCmdKShortcut(e, shortcutCtx)) {
        e.preventDefault();
        searchPalette.open({ selectExisting: true, triggerEl: btnSearch });
        return;
      }
      if (searchPalette && searchPalette.isOpen()) {
        if (e.key === "Escape") {
          e.preventDefault();
          searchPalette.close({ refocus: true });
        }
        return;
      }
      const typing = isEditableTarget(e.target) || isEditableTarget(document.activeElement);
      if (settingsModal && settingsModal.isOpen()) {
        if (e.key === "Escape") {
          e.preventDefault();
          settingsModal.close();
        }
        return;
      }
      if (typing) {
        if (e.key === "Escape") {
          const active = isEditableTarget(e.target) ? e.target : document.activeElement;
          if (active && typeof active.blur === "function") active.blur();
        }
        return;
      }
      if (e.key === "Escape") {
        if (drawer.hasOpenSelectionQuote && drawer.hasOpenSelectionQuote()) drawer.dismissSelectionQuote();
        else if (renderer.isDragging && renderer.isDragging()) renderer.cancelDrag();
        else if (contextMenuOpen) closeTopicContextMenu();
        else if (zenPopoverOpen) closeZenPopover();
        else if (gamePopoverOpen) closeGamePopover();
        else if (skinPopoverOpen) closeSkinPopover();
        else if (weatherPopoverOpen) closeWeatherPopover();
        else if (drawer.isLightboxOpen && drawer.isLightboxOpen()) drawer.closeLightbox();
        else if (typeof drawer.closeFocusedOrPrimary === "function" ? drawer.closeFocusedOrPrimary() : (drawer.isOpen() ? (drawer.close(), true) : false)) { /* closed focused or primary drawer */ }
        else if (activeFilter || (renderer.hasActiveFilter && renderer.hasActiveFilter())) clearAllSpotlightFilters();
        else if (expandedTopicKey) { expandedTopicKey = null; recomputeAndDraw(false); }
        return;
      }
      if (SearchMod && typeof SearchMod.shouldTriggerZenShortcut === "function" && SearchMod.shouldTriggerZenShortcut(e, {
        ...shortcutCtx,
        searchModalOpen: Boolean(searchPalette && searchPalette.isOpen()),
      })) {
        e.preventDefault();
        setZenMode(!isZenModeActive(), { toast: true });
        return;
      }
      if (ZonesMod && typeof ZonesMod.shouldTriggerTodayShortcut === "function" && ZonesMod.shouldTriggerTodayShortcut(e, {
        ...shortcutCtx,
        searchModalOpen: Boolean(searchPalette && searchPalette.isOpen()),
      })) {
        e.preventDefault();
        toggleTodaySpace({ toast: true });
        return;
      }
      if (ZonesMod && typeof ZonesMod.shouldTriggerZoneShortcut === "function") {
        const zHit = ZonesMod.shouldTriggerZoneShortcut(e, {
          ...shortcutCtx,
          searchModalOpen: Boolean(searchPalette && searchPalette.isOpen()),
        });
        if (zHit) {
          e.preventDefault();
          if (zHit.zoneIndex === 0) {
            setActiveZone("all", { toast: true });
          } else {
            const zList = store && typeof store.getZoneRules === "function" ? store.getZoneRules() : [];
            const targetZone = zList[zHit.zoneIndex - 1];
            if (targetZone) setActiveZone(targetZone.id, { toast: true });
          }
          return;
        }
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.shiftKey) {
        if (e.code === "Digit1") { e.preventDefault(); applyFilter("working"); return; }
        if (e.code === "Digit2") { e.preventDefault(); applyFilter("scheduled"); return; }
        if (e.code === "Digit3") { e.preventDefault(); applyFilter("attention"); return; }
        if (e.code === "Digit4") { e.preventDefault(); applyFilter("idle"); return; }
      }
      if (e.key === "/") {
        e.preventDefault();
        if (searchPalette) searchPalette.open({ selectExisting: true, triggerEl: btnSearch });
      }
      else if (e.key === "n" || e.key === "N") {
        e.preventDefault();
        drawer.open("whistle", "", {
          tab: "say",
          anchor: renderer.getEntityScreenPoint("collie"),
          anchorBox: renderer.getEntityScreenRect("collie"),
          anchorClearance: 64,
        });
      }
      else if (e.key === " ") {
        e.preventDefault();
        if (isZenModeActive() && typeof renderer.focusZenCenter === "function") renderer.focusZenCenter(true);
        else renderer.fitWorld(true);
      }
      else if (e.key === "v" || e.key === "V") { e.preventDefault(); setViewMode(viewMode === "topic" ? "machine" : "topic"); }
      else if (e.key === "w" || e.key === "W") {
        e.preventDefault();
        const opts = WeatherMod ? WeatherMod.PREVIEW_OPTIONS : [];
        if (opts.length) {
          const curPv = renderer.getWeatherState()?.previewId || null;
          const idx = curPv ? opts.findIndex((o) => o.id === curPv) : -1;
          if (idx === opts.length - 1) {
            applyWeatherPreview(null);
            showToast("天气氛围：已恢复实时环境");
          } else {
            const nextOpt = opts[idx + 1];
            applyWeatherPreview(nextOpt.id);
            showToast(`天气预览：${nextOpt.icon} ${nextOpt.fullLabel}`);
          }
        } else {
          renderer.cycleWeatherPreset();
          const ws = renderer.getWeatherState();
          showToast(`天气氛围：${ws.icon} ${ws.label}`);
        }
      }
      else if (e.key === "Tab") {
        const hasAnyDrawer = drawer.isOpen() || (typeof drawer.getPinnedCount === "function" && drawer.getPinnedCount() > 0);
        if (hasAnyDrawer && typeof drawer.tryAcceptTopicSuggest === "function" && drawer.tryAcceptTopicSuggest(e)) {
          return;
        }
        e.preventDefault();
        cycleNextAttention();
      }
    });

    // Expose clean test/debug hooks on window for headless verification & future walkable farmer integration
    global.__pastureDebug = Object.freeze({
      getPerfStats: () => renderer.getPerfStats(),
      getRenderedPillRects: () => renderer.getRenderedPillRects(),
      getCreatureStates: () => renderer.getCreatureStates(),
      getSheepOpacityStates: () => renderer.getSheepOpacityStates(),
      getFilterState: () => renderer.getFilterState(),
      getHighlightState: () => (renderer.getHighlightState ? renderer.getHighlightState() : null),
      getZenState: () => ({
        zenMode: isZenModeActive(),
        zenTopicKeys: store.getZenTopicKeys ? store.getZenTopicKeys() : [],
        outsideAttentionCount: store.getModel()?.zenSummary?.outsideAttentionTopicCount || 0,
      }),
      getZoneState: () => ({
        activeZoneId: getActiveZoneId(),
        zones: store.getZoneRules ? store.getZoneRules() : [],
        zoneSummary: store.getModel()?.zoneSummary || null,
        todayDate: store.getModel()?.todayDate || "",
        todaySummary: store.getModel()?.todaySummary || null,
        overrides: store.getTopicZoneOverrides ? store.getTopicZoneOverrides() : {},
      }),
      getContextAlpha: () => renderer.getContextAlpha(),
      getWindCssVars: () => {
        const rootEl = document.documentElement;
        const st = rootEl ? getComputedStyle(rootEl) : null;
        return {
          windTier: rootEl?.dataset?.windTier || "",
          ecoMode: rootEl?.dataset?.ecoMode || "0",
          "--wind-kmh": st?.getPropertyValue("--wind-kmh").trim() || "",
          "--wind-duration": st?.getPropertyValue("--wind-duration").trim() || "",
          "--wind-amp": st?.getPropertyValue("--wind-amp").trim() || "",
          "--wind-lean": st?.getPropertyValue("--wind-lean").trim() || "",
          "--wind-tree-duration": st?.getPropertyValue("--wind-tree-duration").trim() || "",
          "--wind-tree-amp": st?.getPropertyValue("--wind-tree-amp").trim() || "",
          "--wind-tree-lean": st?.getPropertyValue("--wind-tree-lean").trim() || "",
          "--wind-windmill-duration": st?.getPropertyValue("--wind-windmill-duration").trim() || "",
          "--wind-play-state": st?.getPropertyValue("--wind-play-state").trim() || "",
        };
      },
      exportPostcardDataUrl: () => renderer.exportPostcardDataUrl(),
    });
    global.__colliePasture = Object.freeze({
      renderer,
      store,
      drawer,
      sound,
      settings,
      openSettingsModal: () => settingsModal.open(),
      closeSettingsModal: () => settingsModal.close(),
      isSettingsModalOpen: () => settingsModal.isOpen(),
      openSearchPalette: (opts) => (searchPalette ? searchPalette.open(opts) : false),
      closeSearchPalette: (opts) => (searchPalette ? searchPalette.close(opts) : false),
      isSearchPaletteOpen: () => Boolean(searchPalette && searchPalette.isOpen()),
      getZenMode: isZenModeActive,
      setZenMode,
      toggleZenMode: () => setZenMode(!isZenModeActive(), { toast: true }),
      getZenTopicKeys: () => (store.getZenTopicKeys ? store.getZenTopicKeys() : []),
      isZenTopic: (k) => Boolean(store.isZenTopic && store.isZenTopic(k)),
      toggleZenTopic: (k, title) => handleToggleZenTopic(k, title),
      getActiveZoneId,
      setActiveZone,
      toggleTodaySpace,
      getZoneRules: () => (store.getZoneRules ? store.getZoneRules() : []),
      setZoneRules: (rules) => {
        const next = store.setZoneRules ? store.setZoneRules(rules) : [];
        settings.set("zoneRules", next, { source: "external" });
        return next;
      },
      resetZoneRules: () => {
        const next = store.resetZoneRules ? store.resetZoneRules() : [];
        settings.set("zoneRules", next, { source: "external" });
        return next;
      },
      setTopicZoneOverride: (k, zid, title) => handleSetTopicZone(k, zid, title),
      getHighlightState: () => (renderer.getHighlightState ? renderer.getHighlightState() : null),
      flyToTopic: (k, color, opts) => renderer.flyToTopic(k, color, opts),
      camera: renderer.camera,
      weather: renderer.weather,
      setEffectsEnabled,
      setReducedMotion: (v) => {
        reducedMotion = Boolean(v);
        renderer.setReducedMotion(reducedMotion);
        syncWindCssVars(renderer.getWeatherState());
        return reducedMotion;
      },
      setWindOverride: (kmh, opts) => applyWindOverride(kmh, opts),
      setLabelsHidden,
      togglePinCharacter: (topicKey, title) => handleTogglePinCharacter(topicKey, title),
      isCharacterPinned: (topicKey) => Boolean(store.isCharacterPinned && store.isCharacterPinned(topicKey)),
      getPinnedOverlays: () => renderer.getPinnedOverlays(),
      setOverlayPinned: (k, v) => renderer.setOverlayPinned(k, v),
      toggleOverlayPinned: (k) => renderer.toggleOverlayPinned(k),
      setWeatherPreset: (p) => renderer.setWeatherPreset(p),
      setWeatherPreview: (p, opts) => applyWeatherPreview(p, opts),
      setAutoEnvironment: (v, opts) => setAutoEnvState(v, opts),
      setEnvironment: (envData, opts) => {
        currentEnv = envData;
        renderer.setEnvironmentData(envData, opts);
        updateWeatherPill(renderer.getWeatherState());
      },
      refreshEnvironment: (opts) => fetchLiveEnvironment(opts),
      searchCities,
      pinCity,
      unpinCity,
      getPinnedLocation: () => pinnedLocation,
      openWeatherPopover,
      closeWeatherPopover,
      setTheme: (t) => {
        manualThemeOverride = true;
        renderer.setAutoEnvironment(false, { snap: true });
        if (typeof Appearance.setAutoTheme === "function") Appearance.setAutoTheme(null);
        try { localStorage.setItem("collie.theme", JSON.stringify(t)); } catch (_) {}
        Appearance.applyLook();
      },
      setCoat: (c) => {
        try { localStorage.setItem("collie.coat", JSON.stringify(c)); } catch (_) {}
        Appearance.applyLook();
      },
      setSkin: (id, opts) => applySkin(id, opts),
      getSkin: () => (renderer.getSkin ? renderer.getSkin() : "pasture"),
      setPetVariant: (skinId, variantId, opts) => selectPetVariant(skinId, variantId, opts),
      getPetVariant: (skinId) => (
        SpritesMod && typeof SpritesMod.getActivePetVariant === "function"
          ? SpritesMod.getActivePetVariant(skinId || (renderer.getSkin ? renderer.getSkin() : "pasture"))
          : null
      ),
      listSkins: () => (SpritesMod && typeof SpritesMod.listSkins === "function" ? SpritesMod.listSkins() : []),
      reloadSkins: (opts) => fetchExternalSkins({ force: true, ...(opts || {}) }),
      openSkinPopover,
      closeSkinPopover,
      enterGameMode,
      exitGameMode,
      restartGameMode,
      openGamePopover,
      closeGamePopover,
      isGameModeActive: () => Boolean(activeGameSession),
      getGameSession: () => activeGameSession,
      getGameState: () => (activeGameSession ? activeGameSession.getState() : null),
      getDailyPlaytimeStats: () => (playtimeTracker ? playtimeTracker.getSnapshot() : null),
      showWellnessReminder,
      hideWellnessReminder,
      finishGameNow: () => (activeGameSession ? activeGameSession.finishRound() : null),
    });

    store.start();
  }

  global.ColliePastureAppHelpers = Object.freeze({
    FREE_PASTURE_HINT_COOLDOWN_MS,
    formatTopicTooltip,
    formatFreePastureHintMessage,
  });

  if (typeof document !== "undefined" && document) {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", main);
    else main();
  }
})(typeof window !== "undefined" ? window : globalThis);

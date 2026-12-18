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

  function main() {
    const Store = global.ColliePastureStore;
    const Layout = global.ColliePastureLayout;
    const Renderer = global.ColliePastureRenderer;
    const Actions = global.ColliePastureActions;
    const Drawer = global.ColliePastureDrawer;
    const Appearance = global.ColliePastureAppearance;
    const SoundMod = global.ColliePastureSound;

    let viewMode = "topic";
    let activeFilter = null; // null | "working" | "scheduled" | "attention" | "idle"
    let expandedTopicKey = null;
    let searchFilterTimer = 0;
    let historySearch = null;
    let attentionCycleIdx = 0;
    let currentLayout = null;
    const attentionTracker = { initialized: false, knownCardIds: new Set(), knownAgentNames: new Set() };
    let emptyHintDismissed = false;

    const EFFECTS_STORAGE_KEY = "collie.pasture.effects";
    const LABELS_STORAGE_KEY = "collie.pasture.hideLabels";
    const ENV_AUTO_STORAGE_KEY = "collie.pasture.envAuto";
    const PINNED_LOC_STORAGE_KEY = "collie.pasture.pinnedLocation";
    let effectsEnabled = true;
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
      : { isEnabled: () => false, toggle: () => false, unlock: () => false, playSheepBaa: () => false, playDogBark: () => false, playWhistle: () => false, playPet: () => false, playChime: () => false };
    const store = Store.createLiveStore();
    const tooltip = $("tooltip");

    function handleSendTopicToPen(topicKey, topicTitle) {
      const model = store.getModel();
      const tp = model?.allPens?.find((p) => p.key === topicKey);
      const label = topicTitle || tp?.title || topicKey;
      if (tp && (tp.state === "working" || tp.state === "attention")) {
        showToast(`「${label}」正在执行或待拍板，暂不收进羊圈`);
        return;
      }
      store.sendTopicToPen(topicKey);
      showToast(`已将「${label}」收进羊圈`, {
        actionLabel: "撤销",
        onAction: () => handleReleaseTopicToMeadow(topicKey, label),
      });
    }

    function handleReleaseTopicToMeadow(topicKey, topicTitle) {
      const model = store.getModel();
      const tp = model?.allPens?.find((p) => p.key === topicKey);
      const label = topicTitle || tp?.title || topicKey;
      store.releaseTopicToMeadow(topicKey);
      renderer.flyToTopic(topicKey, "#2a8c57");
      showToast(`已将「${label}」放回草原吃草`);
    }

    const drawer = Drawer.createDrawer({
      root: $("popover"),
      arrowEl: $("popover-arrow"),
      titleEl: $("popover-title"),
      subEl: $("popover-sub"),
      extraEl: $("popover-head-extra"),
      bodyEl: $("popover-body"),
      footEl: $("popover-foot"),
      widenBtn: $("popover-widen"),
      closeBtn: $("popover-close"),
      store,
      actions: Actions,
      toast: showToast,
      onFocusTopic: (topicKey) => renderer.focusCollieOnTopic(topicKey, "router"),
      onSendToPen: handleSendTopicToPen,
      onReleaseToMeadow: handleReleaseTopicToMeadow,
      onFlyToTopic: (topicKey) => {
        const landing = renderer.flyToTopic(topicKey);
        drawer.open("topic", topicKey, {
          anchor: landing ? landing.anchor : renderer.getEntityScreenPoint("topic", topicKey),
          anchorBox: landing ? landing.anchorBox : renderer.getEntityScreenRect("topic", topicKey),
          anchorClearance: 64,
        });
      },
      onClose: () => renderer.setSelected(null),
    });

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
      currentLayout = Layout.computeLayout(model, viewMode, { expandedTopicKey, hostCoat });
      renderer.setData(model, currentLayout, viewMode);
      if (shouldFit) renderer.fitWorld(true);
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
        const wKmh = env?.weather?.wind_speed_kmh;
        const hum = env?.weather?.humidity_pct;
        const wStr = Number.isFinite(Number(wKmh)) ? `${Math.round(Number(wKmh))} km/h` : "--";
        const hStr = Number.isFinite(Number(hum)) ? `${Math.round(Number(hum))}%` : "--";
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
      if (wpClear) wpClear.classList.toggle("hidden", !ws?.previewId);

      if (wpGrid) {
        for (const btn of wpGrid.querySelectorAll(".wp-chip")) {
          btn.classList.toggle("active", btn.dataset.previewId === (ws?.previewId || ""));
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
        btn.classList.toggle("is-preview", Boolean(wState.previewId));
        btn.classList.toggle("is-open", weatherPopoverOpen);
      }
      syncEnvironmentTheme(wState);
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
        title = `${tp.title}  [${tp.stateLabel || "近期活跃"}]`;
        const mParts = [];
        if (tp.workingCount > 0) mParts.push(`正在执行 ${tp.workingCount} 个 Agent`);
        if (tp.attentionCards?.length > 0) mParts.push(`待拍板 ${tp.attentionCards.length}`);
        if (tp.attentionAgentCount > 0) mParts.push(`待答 ${tp.attentionAgentCount}`);
        if (tp.hasWaitingTimer) mParts.push(`定时 ${tp.timerCountdown || "等待"}`);
        if (!mParts.length) mParts.push("近期活跃话题");
        meta = mParts.join(" · ");
        const parts = [];
        if (tp.latestSummary) parts.push(tp.latestSummary.slice(0, 100));
        if (tp.usage && tp.usage.total_tokens) parts.push(`累计 Token：${Store.formatTokenShort(tp.usage.total_tokens)}`);
        parts.push("点击就近弹出话题进展与快捷回复");
        body = parts.join("\n");
      } else if (hit.kind === "collie") {
        const r = model?.router;
        const look = Appearance.getState();
        const petName = model?.identity?.displayName || "Collie";
        title = `${petName} (${r?.alive ? r.status : "离线"})`;
        meta = `${r?.kind || "claude"}${r?.model ? " · " + r.model : ""} · Context ${r?.contextPct || 0}% · 毛色 ${look.coat}`;
        body = (r?.contextWindow ? `精确上下文：${Store.formatTokenExact(r.contextUsed)} / ${Store.formatTokenExact(r.contextWindow)} tokens\n` : "")
          + `点击打开 ${petName} 统筹台、发起新话题或切换毛色`;
      } else if (hit.kind === "mailbox") {
        const mb = hit.data;
        title = mb.attentionCount > 0 ? `待你拍板 (${mb.attentionCount})` : mb.reviewCount > 0 ? `待阅便签 (${mb.reviewCount})` : "路边木信箱";
        meta = mb.cards[0]?.topic || "主线";
        body = mb.cards.length
          ? (mb.cards[0]?.summary || "").slice(0, 110) + "\n点击原地拍板或已阅收起"
          : "当前无待拍板卡片，风和日丽";
      } else if (hit.kind === "silo") {
        const t = model?.tokens;
        title = "木谷仓 · 今日牧场收成";
        meta = `今日 ${Store.formatTokenShort(t?.todayTokens)} · 近7日 ${Store.formatTokenShort(t?.weekTokens)}`;
        body = `今日精确：${Store.formatTokenExact(t?.todayTokens)} tokens\n近7日精确：${Store.formatTokenExact(t?.weekTokens)} tokens\n点击查看 24h 活跃柱状图与 Top 3 话题`;
      } else if (hit.kind === "trough") {
        const q = model?.quota;
        title = "狗粮储备 · 额度监测";
        meta = q?.available ? `${q.primaryName} · 5h ${q.w5h ? q.w5h.remaining_pct + "%" : "--"} · 7d ${q.w7d ? q.w7d.remaining_pct + "%" : "--"}` : "未接滚动额度监控";
        body = "狗粮盆 = 5h 短期额度 · 麻布大粮袋 = 7d 长期额度\n点击查看双额度进度条与重置倒计时";
      } else if (hit.kind === "overlay-pin") {
        const pinned = Boolean(hit.data && hit.data.pinned);
        const label = hit.id === "silo" ? "谷仓 Token 卡片" : "狗粮额度卡片";
        title = pinned ? `取消固定 · ${label}` : `固定显示 · ${label}`;
        meta = pinned ? "当前已常驻显示" : "当前仅悬浮弹出";
        body = pinned ? "点击图钉取消固定，移开鼠标后自动收起" : "点击图钉将该卡片常驻固定在草原上方";
      } else if (hit.kind === "barn") {
        title = "羊圈 · 历史话题";
        meta = `羊圈历史话题 ${model?.counts?.barn || 0} 个（次级页可查 ${model?.counts?.barnAgents || 0} 个归档 Agent）`;
        body = "点击查阅羊圈历史话题或按需查看归档 Agent";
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
      onCelebrate: () => {
        if (typeof sound.playSheepBaa === "function") sound.playSheepBaa();
        else sound.playChime("complete");
      },
      onDropTopicToBarn: handleSendTopicToPen,
      onClick: (hit, worldPt, screenInfo) => {
        tooltip.classList.remove("visible");
        if (!hit) {
          if (drawer.isOpen()) {
            drawer.close();
          } else if (activeFilter || ($("search-input") && $("search-input").value.trim()) || (renderer.hasActiveFilter && renderer.hasActiveFilter())) {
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
          if (typeof sound.playDogBark === "function") sound.playDogBark({ force: true });
          else sound.playPet();
          const petName = store.getModel()?.identity?.displayName || "Collie";
          if (rx) showToast(`摸了摸 ${petName}：${rx.bubble}`);
        } else if (hit.kind === "topic") {
          const rx = renderer.petEntity("topic", hit.id);
          if (typeof sound.playSheepBaa === "function") sound.playSheepBaa({ force: true });
          else sound.playPet();
          if (rx) showToast(`摸了摸「${hit.data?.title || hit.id}」：${rx.bubble}`);
        } else if (hit.kind === "island") {
          const rect = hit.data.focusRect || hit.data;
          renderer.focusWorldRect(rect.x, rect.y, rect.w, rect.h);
        } else if (hit.kind === "peer") {
          const rx = renderer.petEntity("peer", hit.id);
          if (typeof sound.playDogBark === "function") sound.playDogBark({ force: true });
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

    function syncAppearanceToCanvas() {
      const look = Appearance.getState();
      renderer.setAppearance(look.effectiveTheme, look.coat);
    }
    syncAppearanceToCanvas();
    renderer.setEffectsEnabled(effectsEnabled);
    renderer.setLabelsHidden(labelsHidden);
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

      const q = model.quota;
      const qVal = q.available
        ? [q.w5h ? `5h:${q.w5h.remaining_pct}%` : "", q.w7d ? `7d:${q.w7d.remaining_pct}%` : ""].filter(Boolean).join(" ")
        : "未接";
      setTextIfChanged("val-quota", qVal);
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
      const hideEmpty = !isEmptyPasture || emptyHintDismissed;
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
      if (historySearch) historySearch.cancel({ silent: true });
      activeFilter = null;
      syncFilterPills();
      const si = $("search-input");
      const sc = $("search-clear");
      const sd = $("search-dropdown");
      if (si) si.value = "";
      if (sc) sc.classList.remove("visible");
      if (sd) {
        sd.classList.add("hidden");
        sd.replaceChildren();
      }
      renderer.setFilter(null, "");
    }

    function applyFilter(next) {
      clearTimeout(searchFilterTimer);
      searchFilterTimer = 0;
      const normalizedNext = typeof Renderer.normalizeFilterState === "function"
        ? Renderer.normalizeFilterState(next)
        : (next || null);
      const target = activeFilter === normalizedNext ? null : normalizedNext;
      const si = $("search-input");
      const queryVal = si ? si.value : "";

      if (target) {
        const model = store.getModel();
        const meadowTopics = model && Array.isArray(model.meadowTopics) ? model.meadowTopics : [];
        if (meadowTopics.length > 0 && typeof Renderer.reconcileSpotlightFilter === "function") {
          const rec = Renderer.reconcileSpotlightFilter(target, meadowTopics);
          if (rec.cleared) {
            activeFilter = null;
            syncFilterPills();
            renderer.setFilter(null, queryVal);
            showToast(`当前草原没有「${FILTER_LABELS[target] || target}」的话题羊`);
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
      const si = $("search-input");
      renderer.setFilter(activeFilter, si ? si.value : "");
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
      const pick = Creatures.pickNextTopicForState(model.meadowTopics || [], stateKey, stateCycleCursors[stateKey] || 0);
      if (pick.topic) {
        stateCycleCursors[stateKey] = pick.nextCursor;
        tooltip.classList.remove("visible");
        const color = stateKey === "attention" ? "#e37e22" : stateKey === "working" ? "#2a8c57" : "#3f7196";
        const landing = renderer.flyToTopic(pick.topic.key, color);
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
      showToast(`当前没有「${emptyLabel}」的话题羊`);
    }

    function cycleNextAttention(anchorEl) {
      inspectStateTopic("attention", anchorEl);
    }

    // Subscribe to live store updates (uses terrainDirty fast path to skip O(N^2) layout recompute when topology unchanged!)
    let appliedDefaultView = false;
    store.subscribe(({ state, model, terrainDirty }) => {
      if (!appliedDefaultView && state.config?.default_view) {
        appliedDefaultView = true;
        if (state.config.default_view === "machine") {
          viewMode = "machine";
          $("view-topic").classList.remove("active");
          $("view-machine").classList.add("active");
        }
      }
      updateHUD(state, model);
      // Auto-clear active 4-state spotlight filter if SSE state transitions leave 0 matching sheep on the meadow
      if (activeFilter && typeof Renderer.reconcileSpotlightFilter === "function") {
        const rec = Renderer.reconcileSpotlightFilter(activeFilter, model.meadowTopics || []);
        if (rec.cleared) {
          const prevLabel = FILTER_LABELS[activeFilter] || activeFilter;
          activeFilter = null;
          syncFilterPills();
          const si = $("search-input");
          renderer.setFilter(null, si ? si.value : "");
          showToast(`「${prevLabel}」已无匹配小羊，已恢复全草原显示`);
        }
      }
      if (Store.detectNewAttentionAlerts(attentionTracker, model, Boolean(state.superSnap))) {
        if (typeof sound.playDogBark === "function") sound.playDogBark();
        else sound.playChime("attention");
        const alertTopicKey = model.attentionCards[0]?.topic
          || (model.meadowTopics || []).find((t) => t.state === "attention")?.key;
        if (alertTopicKey) renderer.focusCollieOnTopic(alertTopicKey, "attention");
      }
      if (!terrainDirty && currentLayout && currentLayout.mode === viewMode && typeof Layout.syncLayoutData === "function") {
        const synced = Layout.syncLayoutData(currentLayout, model);
        const hostCoat = Appearance ? Appearance.getState().coat : "border-collie";
        currentLayout = synced || Layout.computeLayout(model, viewMode, { expandedTopicKey, hostCoat });
      } else {
        const hostCoat = Appearance ? Appearance.getState().coat : "border-collie";
        currentLayout = Layout.computeLayout(model, viewMode, { expandedTopicKey, hostCoat });
      }
      renderer.setData(model, currentLayout, viewMode);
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
      if (btn) {
        btn.setAttribute("aria-pressed", String(!labelsHidden));
        btn.classList.toggle("eco-off", labelsHidden);
        btn.title = labelsHidden
          ? "隐藏/显示话题羊名称（当前隐藏，悬停可临时查看，点击恢复显示）"
          : "隐藏/显示话题羊名称（当前显示，点击隐藏以获得更纯净草原画面）";
      }
      if (icOn) icOn.classList.toggle("hidden", labelsHidden);
      if (icOff) icOff.classList.toggle("hidden", !labelsHidden);
    }
    function setLabelsHidden(next) {
      labelsHidden = Boolean(next);
      try { localStorage.setItem(LABELS_STORAGE_KEY, labelsHidden ? "1" : "0"); } catch (_) {}
      renderer.setLabelsHidden(labelsHidden);
      syncLabelsBtn();
      return labelsHidden;
    }
    syncLabelsBtn();
    const labelsBtn = $("btn-labels");
    if (labelsBtn) {
      labelsBtn.addEventListener("click", () => {
        const hidden = setLabelsHidden(!labelsHidden);
        showToast(hidden ? "已隐藏话题羊名称（悬停小羊可临时查看）" : "已显示全部话题羊名称");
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
    function setEffectsEnabled(next) {
      effectsEnabled = Boolean(next);
      try { localStorage.setItem(EFFECTS_STORAGE_KEY, effectsEnabled ? "1" : "0"); } catch (_) {}
      renderer.setEffectsEnabled(effectsEnabled);
      syncEffectsBtn();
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
        btn.setAttribute("aria-pressed", String(on));
        btn.title = on
          ? "牧场拟真音效（已开启：完工羊叫 / 待拍板犬吠，点击静音）"
          : "牧场拟真音效（当前静音，点击开启完工羊叫与待拍板犬吠）";
      }
      if (icOff) icOff.classList.toggle("hidden", on);
      if (icOn) icOn.classList.toggle("hidden", !on);
    }
    syncSoundBtn();
    const soundBtn = $("btn-sound");
    if (soundBtn) {
      soundBtn.addEventListener("click", () => {
        const on = sound.toggle();
        syncSoundBtn();
        if (on) {
          if (typeof sound.playSheepBaa === "function") sound.playSheepBaa({ force: true });
          else sound.playChime("complete");
        }
        showToast(on ? "牧场拟真音效已开启（完工羊叫 / 待拍板犬吠）" : "牧场拟真音效已静音");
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
      }
      renderer.setWeatherPreview(previewId || null, { snap: Boolean(opts && opts.snap) });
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
      updateWeatherPill(renderer.getWeatherState());
    }

    // Manual theme button: always works cleanly & takes precedence over auto-theme until user re-enables Auto-Environment
    $("btn-theme").addEventListener("click", () => {
      manualThemeOverride = true;
      if (renderer.getWeatherState()?.previewId) {
        renderer.setWeatherPreview(null, { snap: true });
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
        applyWeatherPreview(null);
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

    const searchInput = $("search-input");
    const searchClear = $("search-clear");
    const searchDropdown = $("search-dropdown");

    historySearch = (typeof Store.createHistorySearchController === "function" && typeof Actions.searchSuperHistory === "function")
      ? Store.createHistorySearchController({
          searchFn: (q, signal) => Actions.searchSuperHistory(q, { signal, limit: 50 }),
          debounceMs: Store.HISTORY_SEARCH_DEBOUNCE_MS || 260,
          onUpdate: () => {
            if (!searchInput || !searchInput.value.trim()) return;
            const dropdownVisible = searchDropdown && !searchDropdown.classList.contains("hidden");
            if (document.activeElement === searchInput || dropdownVisible) {
              renderSearchDropdown(searchInput.value);
            }
          },
        })
      : null;

    function hideSearchDropdown() {
      if (searchDropdown) {
        searchDropdown.classList.add("hidden");
        searchDropdown.replaceChildren();
      }
    }

    function clearSearchAll() {
      clearTimeout(searchFilterTimer);
      searchFilterTimer = 0;
      if (historySearch) historySearch.cancel({ silent: true });
      searchInput.value = "";
      searchClear.classList.remove("visible");
      hideSearchDropdown();
      renderer.setFilter(activeFilter, "");
    }

    function openSearchedTopic(tp, isMeadow) {
      // Clear search spotlight once the user picks a topic so non-matching meadow sheep never stay dimmed behind the popover
      clearSearchAll();
      if (isMeadow) {
        const landing = renderer.flyToTopic(tp.key);
        drawer.open("topic", tp.key, {
          anchor: landing ? landing.anchor : renderer.getEntityScreenPoint("topic", tp.key),
          anchorBox: landing ? landing.anchorBox : renderer.getEntityScreenRect("topic", tp.key),
          anchorClearance: 64,
        });
      } else {
        drawer.open("topic", tp.key, {
          anchor: anchorFromElement(searchInput),
          ...(tp.isArchive ? { archiveTopic: tp } : {}),
        });
      }
      searchInput.blur();
    }

    function openArchiveTopic(tp) {
      if (!tp || !tp.key) return;
      clearSearchAll();
      drawer.open("topic", tp.key, {
        anchor: anchorFromElement(searchInput),
        archiveTopic: tp,
      });
      searchInput.blur();
    }

    function getArchiveSearchMatches(model, q, excludeKeys) {
      if (!historySearch || typeof Store.aggregateSearchHistoryTopics !== "function") {
        return { items: [], status: "idle" };
      }
      const hs = historySearch.getState();
      if (hs.query !== q) {
        return { items: [], status: "idle" };
      }
      if (hs.status === "done") {
        return {
          items: Store.aggregateSearchHistoryTopics(hs.rawData, model, q, { maxItems: 8, excludeKeys }),
          status: "done",
        };
      }
      return { items: [], status: hs.status };
    }

    function renderSearchDropdown(rawQuery) {
      if (!searchDropdown) return;
      const q = String(rawQuery || "").trim();
      if (!q) { hideSearchDropdown(); return; }
      const model = store.getModel();
      const res = Store.searchTopics(model, q);
      const recentBarn = (res.barn || []).filter((t) => !t.isArchive);
      const titleArchive = (res.barn || []).filter((t) => Boolean(t.isArchive));
      const localMatchedKeys = new Set([
        ...(res.meadow || []).map((t) => t.key),
        ...recentBarn.map((t) => t.key),
        ...titleArchive.map((t) => t.key),
      ]);
      const remote = getArchiveSearchMatches(model, q, localMatchedKeys);
      const seenArchiveKeys = new Set();
      const archiveItems = [];
      for (const tp of [...titleArchive, ...(remote.items || [])]) {
        if (!tp || !tp.key || seenArchiveKeys.has(tp.key)) continue;
        seenArchiveKeys.add(tp.key);
        archiveItems.push(tp);
      }
      searchDropdown.replaceChildren();
      searchDropdown.classList.remove("hidden");

      const totalCombined = res.meadow.length + recentBarn.length + archiveItems.length;
      if (!totalCombined && remote.status !== "loading") {
        const emp = document.createElement("div");
        emp.className = "search-drop-empty";
        emp.textContent = remote.status === "error"
          ? `本地未找到「${q}」，全库历史检索暂不可用`
          : `未找到包含「${q}」的话题`;
        searchDropdown.appendChild(emp);
        return;
      }

      let isFirst = true;
      const appendGroup = (groupTitle, items, isMeadow) => {
        if (!items.length) return;
        const g = document.createElement("div");
        g.className = "search-drop-group";
        g.textContent = groupTitle;
        searchDropdown.appendChild(g);
        for (const tp of items) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "search-drop-item" + (isFirst ? " first" : "");
          btn.setAttribute("role", "option");
          isFirst = false;
          const tSpan = document.createElement("span");
          tSpan.className = "barn-topic-title";
          tSpan.textContent = tp.title;
          tSpan.title = tp.title;
          const bSpan = document.createElement("span");
          bSpan.className = "badge barn-topic-time " + (isMeadow ? (tp.state || "") : "");
          bSpan.textContent = isMeadow ? (tp.stateLabel || "草地") : "羊圈";
          btn.append(tSpan, bSpan);
          btn.addEventListener("mousedown", (ev) => {
            ev.preventDefault(); // avoid blur hiding dropdown before click runs
            openSearchedTopic(tp, isMeadow);
          });
          searchDropdown.appendChild(btn);
        }
      };

      const appendArchiveGroup = (items) => {
        if (!items.length) return;
        const g = document.createElement("div");
        g.className = "search-drop-group";
        g.textContent = `历史归档 (${items.length})`;
        searchDropdown.appendChild(g);
        for (const tp of items) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "search-drop-item is-archive" + (isFirst ? " first" : "");
          btn.setAttribute("role", "option");
          isFirst = false;

          const top = document.createElement("span");
          top.className = "search-drop-item-top";
          const tSpan = document.createElement("span");
          tSpan.className = "barn-topic-title";
          tSpan.textContent = tp.title;
          tSpan.title = tp.title;
          const bSpan = document.createElement("span");
          bSpan.className = "badge barn-topic-time archive";
          bSpan.textContent = "历史归档";
          top.append(tSpan, bSpan);

          const ago = tp.latestAt ? Store.formatDuration(tp.latestAt) : "";
          const metaParts = [];
          if (tp.hitCount > 0) metaParts.push(`命中 ${tp.hitCount} 条`);
          else if (tp.entryCount > 0) metaParts.push(`${tp.entryCount} 条对话`);
          if (ago) metaParts.push(`${ago}前`);
          if (tp.latestSummary) metaParts.push(tp.latestSummary);
          const mSpan = document.createElement("span");
          mSpan.className = "search-drop-item-meta";
          mSpan.textContent = metaParts.join(" · ") || "点击加载完整历史对话";
          mSpan.title = tp.latestSummary || tp.title;

          btn.append(top, mSpan);
          btn.addEventListener("mousedown", (ev) => {
            ev.preventDefault();
            openArchiveTopic(tp);
          });
          searchDropdown.appendChild(btn);
        }
      };

      appendGroup(`草地话题 (${res.meadow.length})`, res.meadow, true);
      appendGroup(`羊圈 (${recentBarn.length})`, recentBarn, false);
      appendArchiveGroup(archiveItems);

      if (remote.status === "loading") {
        const st = document.createElement("div");
        st.className = "search-drop-status";
        st.textContent = "正在检索全库历史归档…";
        searchDropdown.appendChild(st);
      } else if (remote.status === "error" && totalCombined > 0) {
        const st = document.createElement("div");
        st.className = "search-drop-status";
        st.textContent = "全库历史检索暂不可用";
        searchDropdown.appendChild(st);
      }
    }

    function syncSearchFilterNow() {
      clearTimeout(searchFilterTimer);
      searchFilterTimer = 0;
      const val = searchInput.value;
      searchClear.classList.toggle("visible", val.length > 0);
      if (!val.trim()) {
        if (historySearch) historySearch.cancel({ silent: true });
        hideSearchDropdown();
      }
      renderer.setFilter(activeFilter, val);
    }

    searchInput.addEventListener("input", () => {
      const val = searchInput.value;
      searchClear.classList.toggle("visible", val.length > 0);
      if (historySearch) historySearch.schedule(val);
      renderSearchDropdown(val);
      clearTimeout(searchFilterTimer);
      searchFilterTimer = 0;
      // Clearing search restores every sheep to opacity 1 immediately with 0ms debounce!
      if (!val.trim()) {
        renderer.setFilter(activeFilter, "");
        return;
      }
      searchFilterTimer = setTimeout(() => {
        searchFilterTimer = 0;
        renderer.setFilter(activeFilter, searchInput.value);
      }, 90);
    });
    searchInput.addEventListener("change", syncSearchFilterNow);
    searchInput.addEventListener("search", syncSearchFilterNow);
    searchInput.addEventListener("focus", () => {
      if (searchInput.value.trim()) {
        if (historySearch) historySearch.schedule(searchInput.value);
        renderSearchDropdown(searchInput.value);
      }
    });
    searchInput.addEventListener("blur", () => {
      setTimeout(hideSearchDropdown, 120);
      if (!searchInput.value.trim() && renderer.getFilterState && renderer.getFilterState().searchQuery) {
        syncSearchFilterNow();
      }
    });
    searchInput.addEventListener("keydown", async (ev) => {
      if (ev.isComposing || ev.keyCode === 229) return;
      if (ev.key === "Enter") {
        const q = searchInput.value.trim();
        if (!q) return;
        ev.preventDefault();
        const model = store.getModel();
        const res = Store.searchTopics(model, q);
        if (res.meadow.length) {
          openSearchedTopic(res.meadow[0], true);
          return;
        }
        if (res.barn.length) {
          openSearchedTopic(res.barn[0], false);
          return;
        }
        let archiveItems = getArchiveSearchMatches(model, q).items;
        if (!archiveItems.length && historySearch) {
          await historySearch.runNow(q);
          if (searchInput.value.trim() !== q) return;
          archiveItems = getArchiveSearchMatches(store.getModel(), q).items;
        }
        if (archiveItems.length) {
          openArchiveTopic(archiveItems[0]);
        } else {
          showToast(`未找到包含「${q}」的话题`);
        }
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        clearSearchAll();
        searchInput.blur();
      }
    });
    searchClear.addEventListener("click", clearSearchAll);
    global.addEventListener("resize", () => {
      // If responsive CSS hides .search-wrap at narrow widths, never leave an unreachable search query dimming the flock!
      const wrap = searchInput.closest(".search-wrap");
      if (wrap && searchInput.value.trim() && global.getComputedStyle(wrap).display === "none") {
        clearSearchAll();
      }
    });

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

    // Keyboard shortcuts (100% pass-through when any input/textarea/IME is active)
    global.addEventListener("keydown", (e) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      const typing = isEditableTarget(e.target) || isEditableTarget(document.activeElement);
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
        else if (weatherPopoverOpen) closeWeatherPopover();
        else if (drawer.isLightboxOpen && drawer.isLightboxOpen()) drawer.closeLightbox();
        else if (drawer.isOpen()) drawer.close();
        else if (activeFilter || searchInput.value.trim() || (renderer.hasActiveFilter && renderer.hasActiveFilter())) clearAllSpotlightFilters();
        else if (expandedTopicKey) { expandedTopicKey = null; recomputeAndDraw(false); }
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === "/") { e.preventDefault(); searchInput.focus(); }
      else if (e.key === "n" || e.key === "N") {
        e.preventDefault();
        renderer.triggerWhistle();
        sound.playWhistle();
        drawer.open("whistle", "", {
          tab: "say",
          anchor: renderer.getEntityScreenPoint("collie"),
          anchorBox: renderer.getEntityScreenRect("collie"),
          anchorClearance: 64,
        });
      }
      else if (e.key === " ") { e.preventDefault(); renderer.fitWorld(true); }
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
      else if (e.key === "1") { e.preventDefault(); applyFilter("working"); }
      else if (e.key === "2") { e.preventDefault(); applyFilter("scheduled"); }
      else if (e.key === "3") { e.preventDefault(); applyFilter("attention"); }
      else if (e.key === "4") { e.preventDefault(); applyFilter("idle"); }
      else if (e.key === "Tab") { e.preventDefault(); cycleNextAttention(); }
    });

    // Expose clean test/debug hooks on window for headless verification & future walkable farmer integration
    global.__pastureDebug = Object.freeze({
      getPerfStats: () => renderer.getPerfStats(),
      getRenderedPillRects: () => renderer.getRenderedPillRects(),
      getCreatureStates: () => renderer.getCreatureStates(),
      getSheepOpacityStates: () => renderer.getSheepOpacityStates(),
      getFilterState: () => renderer.getFilterState(),
      getContextAlpha: () => renderer.getContextAlpha(),
      exportPostcardDataUrl: () => renderer.exportPostcardDataUrl(),
    });
    global.__colliePasture = Object.freeze({
      renderer,
      store,
      drawer,
      sound,
      camera: renderer.camera,
      weather: renderer.weather,
      setEffectsEnabled,
      setLabelsHidden,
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
    });

    store.start();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", main);
  else main();
})(typeof window !== "undefined" ? window : globalThis);

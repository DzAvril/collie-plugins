(() => {
  "use strict";

  const CSRF_HEADER = "X-Collie-Plugin";
  const CSRF_VALUE = "collie-xiaoai";

  let currentState = null;
  let currentPrefixes = [];
  let actionMode = "speak"; // "speak" | "command"
  let activeTab = "home"; // "home" | "speakers" | "settings"
  let homeData = null;
  let selectedHomeId = "";
  let selectedRoom = "全部";
  let toastTimer = null;
  let initialTabSet = false;

  const $ = (id) => document.getElementById(id);

  function showToast(message, isError = false) {
    const el = $("toast");
    el.textContent = message;
    el.classList.remove("hidden", "toast-ok", "toast-err");
    el.classList.add(isError ? "toast-err" : "toast-ok");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 4500);
  }

  async function apiGet(path) {
    const resp = await fetch(path, {
      method: "GET",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data.error || "请求失败，请稍后重试");
    }
    return data;
  }

  async function apiPost(path, payload = {}) {
    const resp = await fetch(path, {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        Accept: "application/json",
        [CSRF_HEADER]: CSRF_VALUE,
      },
      body: JSON.stringify(payload),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data.error || data.message || "操作失败，请稍后重试");
    }
    return data;
  }

  function switchTab(tab) {
    activeTab = tab;
    ["home", "speakers", "settings"].forEach((t) => {
      $(`nav-tab-${t}`).classList.toggle("active", t === tab);
      $(`panel-${t}`).classList.toggle("hidden", t !== tab);
    });
    if (tab === "home" && currentState && currentState.account && currentState.account.logged_in && !homeData) {
      loadHomeDevices(false);
    }
  }

  function renderHubStatus(connected) {
    const badge = $("hub-badge");
    badge.classList.remove("badge-ok", "badge-warn", "badge-muted");
    if (connected) {
      badge.textContent = "已连接 Collie";
      badge.classList.add("badge-ok");
    } else {
      badge.textContent = "等待连接 Collie";
      badge.classList.add("badge-warn");
    }
  }

  function renderAccount(account) {
    const badge = $("account-badge");
    const loggedInBox = $("account-logged-in");
    const loginBox = $("account-login-box");
    const otpBox = $("account-otp-box");
    const expiredTip = $("auth-expired-tip");

    badge.classList.remove("badge-ok", "badge-warn", "badge-muted");
    loggedInBox.classList.add("hidden");
    loginBox.classList.add("hidden");
    otpBox.classList.add("hidden");
    expiredTip.classList.add("hidden");

    if (account.logged_in) {
      badge.textContent = "已登录";
      badge.classList.add("badge-ok");
      $("account-uid").textContent = account.user_id_masked || "小米账号";
      loggedInBox.classList.remove("hidden");
      return;
    }

    if (account.otp_pending) {
      badge.textContent = "等待验证码";
      badge.classList.add("badge-warn");
      const via = account.otp_method === "email" ? "邮箱" : "短信";
      const hint = account.otp_hint ? `（${account.otp_hint}）` : "";
      $("otp-desc").textContent = `小米需要安全验证，请输入收到的${via}验证码${hint}：`;
      otpBox.classList.remove("hidden");
      return;
    }

    badge.textContent = "未登录";
    badge.classList.add("badge-muted");
    if (account.auth_expired) {
      expiredTip.classList.remove("hidden");
    }
    loginBox.classList.remove("hidden");
  }

  /* ==================== Smart Home Rendering ==================== */
  async function sendHomeControl(deviceId, action, value, btnOrInput) {
    if (btnOrInput) btnOrInput.disabled = true;
    try {
      const res = await apiPost("api/home/control", { id: deviceId, action, value });
      if (res.recent) renderLogs(res.recent);
      if (res.device && homeData && Array.isArray(homeData.rooms)) {
        for (const r of homeData.rooms) {
          const idx = r.devices.findIndex((d) => d.id === deviceId);
          if (idx >= 0) {
            r.devices[idx] = { ...r.devices[idx], ...res.device };
            break;
          }
        }
        renderHomePanel();
      }
      showToast(res.message || "已执行");
    } catch (err) {
      showToast(err.message, true);
      loadHomeDevices(false, true);
    } finally {
      if (btnOrInput) btnOrInput.disabled = false;
    }
  }

  function makeToggleSwitch(checked, onChange) {
    const label = document.createElement("label");
    label.className = "switch";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = Boolean(checked);
    input.addEventListener("change", () => onChange(input.checked, input));
    const slider = document.createElement("span");
    slider.className = "slider";
    label.appendChild(input);
    label.appendChild(slider);
    return label;
  }

  function makeMiniBtn(text, active, onClick) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = active ? "mini-btn active" : "mini-btn";
    b.textContent = text;
    b.addEventListener("click", () => onClick(b));
    return b;
  }

  function buildDeviceTile(dev) {
    const st = dev.state || {};
    const isOn =
      st.on === true ||
      st.light === true ||
      st.ch1 === true ||
      st.ch2 === true ||
      st.ch3 === true ||
      (dev.kind === "bath_heater" && st.mode && st.mode !== 0);

    const tile = document.createElement("div");
    tile.className = "device-tile" + (isOn ? " is-on" : "") + (!dev.online ? " is-offline" : "");

    const head = document.createElement("div");
    head.className = "device-head";

    const titleWrap = document.createElement("div");
    const title = document.createElement("div");
    title.className = "device-title";
    title.textContent = dev.name;
    const sub = document.createElement("div");
    sub.className = "device-sub";
    sub.textContent = `${dev.category} · ${dev.summary}`;
    titleWrap.appendChild(title);
    titleWrap.appendChild(sub);
    head.appendChild(titleWrap);

    // Top-right primary toggle for power-based devices
    if (dev.online && ["light", "switch", "plug", "ac", "humidifier"].includes(dev.kind)) {
      head.appendChild(
        makeToggleSwitch(st.on === true, (val, inp) => sendHomeControl(dev.id, "power", val, inp))
      );
    }
    tile.appendChild(head);

    if (!dev.online || !dev.controllable) {
      return tile;
    }

    const controls = document.createElement("div");
    controls.className = "device-controls";

    if (dev.kind === "light" && st.brightness !== undefined && st.brightness !== null) {
      const row = document.createElement("div");
      row.className = "bri-row";
      const slider = document.createElement("input");
      slider.type = "range";
      slider.min = "1";
      slider.max = "100";
      slider.value = String(st.brightness || 50);
      const valLabel = document.createElement("span");
      valLabel.className = "bri-label";
      valLabel.textContent = `${slider.value}%`;
      slider.addEventListener("input", () => {
        valLabel.textContent = `${slider.value}%`;
      });
      slider.addEventListener("change", () => {
        sendHomeControl(dev.id, "brightness", Number(slider.value), slider);
      });
      row.appendChild(slider);
      row.appendChild(valLabel);
      controls.appendChild(row);
    } else if (dev.kind === "switch3") {
      [
        ["ch1", "左键", st.ch1 === true],
        ["ch2", "中键", st.ch2 === true],
        ["ch3", "右键", st.ch3 === true],
      ].forEach(([key, lbl, on]) => {
        controls.appendChild(makeMiniBtn(lbl, on, (b) => sendHomeControl(dev.id, key, !on, b)));
      });
    } else if (dev.kind === "curtain") {
      controls.appendChild(makeMiniBtn("打开", false, (b) => sendHomeControl(dev.id, "open", null, b)));
      controls.appendChild(makeMiniBtn("暂停", false, (b) => sendHomeControl(dev.id, "pause", null, b)));
      controls.appendChild(makeMiniBtn("关闭", false, (b) => sendHomeControl(dev.id, "close", null, b)));
    } else if (dev.kind === "ac") {
      const curTemp = Number.isFinite(st.temp) ? st.temp : 26;
      const stepper = document.createElement("div");
      stepper.className = "temp-stepper";
      const minus = makeMiniBtn("−", false, (b) => sendHomeControl(dev.id, "temp", Math.max(16, curTemp - 1), b));
      const tv = document.createElement("span");
      tv.className = "temp-val";
      tv.textContent = `${curTemp}°C`;
      const plus = makeMiniBtn("+", false, (b) => sendHomeControl(dev.id, "temp", Math.min(30, curTemp + 1), b));
      stepper.appendChild(minus);
      stepper.appendChild(tv);
      stepper.appendChild(plus);
      controls.appendChild(stepper);

      [
        [1, "制冷"],
        [3, "制热"],
        [0, "自动"],
      ].forEach(([mVal, mLabel]) => {
        controls.appendChild(makeMiniBtn(mLabel, st.mode === mVal, (b) => sendHomeControl(dev.id, "mode", mVal, b)));
      });
    } else if (dev.kind === "humidifier") {
      [
        [0, "恒湿"],
        [1, "睡眠"],
        [2, "强力"],
      ].forEach(([mVal, mLabel]) => {
        controls.appendChild(makeMiniBtn(mLabel, st.mode === mVal, (b) => sendHomeControl(dev.id, "mode", mVal, b)));
      });
    } else if (dev.kind === "bath_heater") {
      controls.appendChild(
        makeMiniBtn("照明", st.light === true, (b) => sendHomeControl(dev.id, "light", !(st.light === true), b))
      );
      [
        [2, "暖风"],
        [3, "换气"],
        [1, "吹风"],
        [0, "关闭风暖"],
      ].forEach(([mVal, mLabel]) => {
        controls.appendChild(makeMiniBtn(mLabel, st.mode === mVal && mVal !== 0, (b) => sendHomeControl(dev.id, "mode", mVal, b)));
      });
    } else if (dev.kind === "airer") {
      controls.appendChild(
        makeMiniBtn("照明", st.light === true, (b) => sendHomeControl(dev.id, "light", !(st.light === true), b))
      );
      controls.appendChild(makeMiniBtn("上升", false, (b) => sendHomeControl(dev.id, "up", null, b)));
      controls.appendChild(makeMiniBtn("暂停", false, (b) => sendHomeControl(dev.id, "pause", null, b)));
      controls.appendChild(makeMiniBtn("下降", false, (b) => sendHomeControl(dev.id, "down", null, b)));
    } else if (dev.kind === "ir_light") {
      controls.appendChild(makeMiniBtn("开灯", false, (b) => sendHomeControl(dev.id, "on", null, b)));
      controls.appendChild(makeMiniBtn("关灯", false, (b) => sendHomeControl(dev.id, "off", null, b)));
    } else if (dev.kind === "ir_ac") {
      controls.appendChild(makeMiniBtn("打开", false, (b) => sendHomeControl(dev.id, "on", null, b)));
      controls.appendChild(makeMiniBtn("关闭", false, (b) => sendHomeControl(dev.id, "off", null, b)));
      [24, 26, 28].forEach((t) => {
        controls.appendChild(makeMiniBtn(`${t}°C`, false, (b) => sendHomeControl(dev.id, "temp", t, b)));
      });
    }

    if (controls.childElementCount > 0) {
      tile.appendChild(controls);
    }
    return tile;
  }

  function renderHomePanel() {
    const emptyEl = $("home-empty");
    const roomsEl = $("home-rooms");
    const pillsEl = $("room-pills");
    const homeSelect = $("home-select");

    const loggedIn = Boolean(currentState && currentState.account && currentState.account.logged_in);
    if (!loggedIn) {
      homeSelect.textContent = "";
      pillsEl.classList.add("hidden");
      roomsEl.classList.add("hidden");
      emptyEl.textContent = "请先切换到「设置与记录」登录小米账号，登录后这里会自动按房间展示家里的智能家电。";
      emptyEl.classList.remove("hidden");
      return;
    }

    if (!homeData) {
      emptyEl.textContent = "正在读取家里各房间的设备状态…";
      emptyEl.classList.remove("hidden");
      roomsEl.classList.add("hidden");
      return;
    }

    // Populate homes selector
    homeSelect.textContent = "";
    (homeData.homes || []).forEach((h) => {
      const opt = document.createElement("option");
      opt.value = h.id;
      opt.textContent = h.name;
      homeSelect.appendChild(opt);
    });
    if (homeData.selected_home_id) {
      selectedHomeId = homeData.selected_home_id;
      homeSelect.value = homeData.selected_home_id;
    }

    const rooms = homeData.rooms || [];
    if (rooms.length === 0) {
      pillsEl.classList.add("hidden");
      roomsEl.classList.add("hidden");
      emptyEl.textContent = "当前家庭下暂无可显示的设备，可点击「刷新状态」或勾选「显示离线设备」。";
      emptyEl.classList.remove("hidden");
      return;
    }

    // Render room filter pills
    const roomNames = ["全部", ...rooms.map((r) => r.name)];
    if (!roomNames.includes(selectedRoom)) selectedRoom = "全部";
    pillsEl.textContent = "";
    pillsEl.classList.remove("hidden");
    roomNames.forEach((name) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = name === selectedRoom ? "room-pill active" : "room-pill";
      btn.textContent = name;
      btn.addEventListener("click", () => {
        selectedRoom = name;
        renderHomePanel();
      });
      pillsEl.appendChild(btn);
    });

    // Render room cards
    emptyEl.classList.add("hidden");
    roomsEl.classList.remove("hidden");
    roomsEl.textContent = "";

    const visibleRooms = selectedRoom === "全部" ? rooms : rooms.filter((r) => r.name === selectedRoom);
    visibleRooms.forEach((room) => {
      const card = document.createElement("section");
      card.className = "card";

      const head = document.createElement("div");
      head.className = "room-card-head";
      const h2 = document.createElement("h2");
      h2.textContent = room.name;
      const cnt = document.createElement("span");
      cnt.className = "room-count";
      cnt.textContent = `${room.devices.length} 台设备`;
      head.appendChild(h2);
      head.appendChild(cnt);
      card.appendChild(head);

      const grid = document.createElement("div");
      grid.className = "device-grid";
      room.devices.forEach((dev) => grid.appendChild(buildDeviceTile(dev)));
      card.appendChild(grid);
      roomsEl.appendChild(card);
    });
  }

  async function loadHomeDevices(forceRefresh = false, silent = false) {
    const btn = $("btn-refresh-home");
    if (btn) btn.disabled = true;
    try {
      const incOff = $("toggle-show-offline").checked ? "1" : "0";
      const qs = new URLSearchParams({
        home_id: selectedHomeId,
        include_offline: incOff,
        refresh: forceRefresh ? "1" : "0",
      });
      homeData = await apiGet(`api/home/devices?${qs.toString()}`);
      renderHomePanel();
      if (forceRefresh && !silent) {
        showToast(`已刷新「${homeData.selected_home_name || "家庭"}」设备状态`);
      }
    } catch (err) {
      if (!silent) showToast(err.message, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  /* ==================== Speakers & Speak Rendering ==================== */
  function renderSpeakers(speakers, loggedIn) {
    const emptyEl = $("speakers-empty");
    const listEl = $("speakers-list");
    listEl.textContent = "";

    if (!loggedIn) {
      emptyEl.textContent = "登录小米账号后，这里会自动显示你名下的全部小爱音箱。";
      emptyEl.classList.remove("hidden");
      listEl.classList.add("hidden");
      return;
    }

    if (!speakers || speakers.length === 0) {
      emptyEl.textContent = "暂未发现小爱音箱，点击右上角「刷新列表」重新获取。";
      emptyEl.classList.remove("hidden");
      listEl.classList.add("hidden");
      return;
    }

    emptyEl.classList.add("hidden");
    listEl.classList.remove("hidden");

    speakers.forEach((sp) => {
      const card = document.createElement("div");
      card.className = "speaker-item";

      const top = document.createElement("div");
      top.className = "speaker-top";

      const info = document.createElement("div");
      const name = document.createElement("div");
      name.className = "speaker-name";
      name.textContent = sp.name;

      const meta = document.createElement("div");
      meta.className = "speaker-meta";
      const onlineText = sp.online ? "在线" : "可能离线";
      meta.textContent = `${sp.model_label} · ${sp.room} · ${onlineText}`;
      info.appendChild(name);
      info.appendChild(meta);

      const toggleLabel = makeToggleSwitch(sp.enabled, async (checked, checkbox) => {
        checkbox.disabled = true;
        try {
          const next = await apiPost("api/ui/speakers/update", { id: sp.id, enabled: checked });
          applyState(next);
          showToast(checked ? `已启用「${sp.name}」` : `已停用「${sp.name}」`);
        } catch (err) {
          checkbox.checked = !checked;
          showToast(err.message, true);
        } finally {
          checkbox.disabled = false;
        }
      });

      top.appendChild(info);
      top.appendChild(toggleLabel);

      const controls = document.createElement("div");
      controls.className = "speaker-controls";

      const modeSelect = document.createElement("select");
      modeSelect.className = "mode-select";
      const optPrefix = document.createElement("option");
      optPrefix.value = "prefix";
      optPrefix.textContent = "口令触发（推荐）";
      const optAlways = document.createElement("option");
      optAlways.value = "always";
      optAlways.textContent = "全接管模式";
      modeSelect.appendChild(optPrefix);
      modeSelect.appendChild(optAlways);
      modeSelect.value = sp.mode === "always" ? "always" : "prefix";
      modeSelect.addEventListener("change", async () => {
        modeSelect.disabled = true;
        try {
          const next = await apiPost("api/ui/speakers/update", { id: sp.id, mode: modeSelect.value });
          applyState(next);
          showToast(`已切换「${sp.name}」的触发方式`);
        } catch (err) {
          showToast(err.message, true);
        } finally {
          modeSelect.disabled = false;
        }
      });

      const testBtn = document.createElement("button");
      testBtn.type = "button";
      testBtn.className = "btn btn-secondary";
      testBtn.textContent = "试播一句";
      testBtn.addEventListener("click", async () => {
        testBtn.disabled = true;
        testBtn.textContent = "发送中…";
        try {
          const next = await apiPost("api/ui/speakers/test", { id: sp.id });
          applyState(next);
          showToast(next.message || "试播已发送");
        } catch (err) {
          showToast(err.message, true);
        } finally {
          testBtn.disabled = false;
          testBtn.textContent = "试播一句";
        }
      });

      controls.appendChild(modeSelect);
      controls.appendChild(testBtn);

      card.appendChild(top);
      card.appendChild(controls);
      listEl.appendChild(card);
    });
  }

  function updateActionModeUI() {
    const isCmd = actionMode === "command";
    $("tab-mode-speak").classList.toggle("active", !isCmd);
    $("tab-mode-command").classList.toggle("active", isCmd);
    $("command-silent-wrap").classList.toggle("hidden", !isCmd);
    $("speak-target-label").textContent = isCmd ? "由哪台音箱执行" : "播报到哪台音箱";
    $("speak-text-label").textContent = isCmd ? "要执行的指令" : "要播报的文字";
    $("speak-text").placeholder = isCmd
      ? "例如：打开客厅灯、把空调调到 26 度（支持 Ctrl/Cmd+Enter 快速执行）"
      : "输入想让音箱念的话，例如：晚饭做好啦，快下来吃饭…（支持 Ctrl/Cmd+Enter 快速播放）";
    $("btn-speak-send").textContent = isCmd ? "立即执行" : "立即播放";
    if (currentState) {
      const isLoggedIn = Boolean(currentState.account && currentState.account.logged_in);
      renderSpeakForm(currentState.speakers || [], isLoggedIn);
    }
  }

  function renderSpeakForm(speakers, loggedIn) {
    const emptyEl = $("speak-empty");
    const formEl = $("speak-form");
    const selectEl = $("speak-target");

    if (!loggedIn || !speakers || speakers.length === 0) {
      emptyEl.classList.remove("hidden");
      formEl.classList.add("hidden");
      selectEl.textContent = "";
      return;
    }

    emptyEl.classList.add("hidden");
    formEl.classList.remove("hidden");

    const prevValue = selectEl.value;
    selectEl.textContent = "";

    const onlineSpeakers = speakers.filter((s) => s.online);
    const isCmd = actionMode === "command";

    if (isCmd) {
      const optAuto = document.createElement("option");
      optAuto.value = "";
      optAuto.textContent = "自动选择在线音箱（推荐）";
      selectEl.appendChild(optAuto);
    }

    speakers.forEach((sp) => {
      const opt = document.createElement("option");
      opt.value = sp.id;
      const roomPart = sp.room ? `（${sp.room}）` : "";
      const offPart = sp.online ? "" : " · 可能离线";
      opt.textContent = `${sp.name}${roomPart}${offPart}`;
      selectEl.appendChild(opt);
    });

    if (!isCmd) {
      const optAll = document.createElement("option");
      optAll.value = "all";
      optAll.textContent = `全部在线音箱（${onlineSpeakers.length} 台）`;
      selectEl.appendChild(optAll);
    }

    const validValues = new Set([...speakers.map((s) => s.id), isCmd ? "" : "all"]);
    if (validValues.has(prevValue) && (prevValue !== "" || isCmd)) {
      selectEl.value = prevValue;
    } else if (isCmd) {
      selectEl.value = "";
    } else if (onlineSpeakers.length > 0) {
      selectEl.value = onlineSpeakers[0].id;
    } else {
      selectEl.value = speakers[0].id;
    }
  }

  function renderPrefixes() {
    const container = $("prefix-chips");
    container.textContent = "";
    currentPrefixes.forEach((word) => {
      const chip = document.createElement("span");
      chip.className = "chip";
      const label = document.createElement("span");
      label.textContent = word;
      const del = document.createElement("button");
      del.type = "button";
      del.className = "chip-del";
      del.textContent = "×";
      del.title = `删除「${word}」`;
      del.addEventListener("click", async () => {
        const nextList = currentPrefixes.filter((w) => w !== word);
        await saveSettingsPatch({ prefixes: nextList }, `已移除口令「${word}」`);
      });
      chip.appendChild(label);
      chip.appendChild(del);
      container.appendChild(chip);
    });
  }

  function renderSettings(settings) {
    currentPrefixes = Array.isArray(settings.prefixes) ? [...settings.prefixes] : [];
    renderPrefixes();
    $("toggle-dnd").checked = Boolean(settings.dnd_enabled);
    $("input-dnd-start").value = settings.dnd_start || "23:00";
    $("input-dnd-end").value = settings.dnd_end || "07:30";
  }

  function renderLogs(logs) {
    const emptyEl = $("logs-empty");
    const listEl = $("logs-list");
    listEl.textContent = "";

    if (!logs || logs.length === 0) {
      emptyEl.classList.remove("hidden");
      listEl.classList.add("hidden");
      return;
    }

    emptyEl.classList.add("hidden");
    listEl.classList.remove("hidden");

    logs.forEach((item) => {
      const row = document.createElement("div");
      row.className = "log-item";

      const head = document.createElement("div");
      head.className = "log-head";
      const left = document.createElement("span");
      left.textContent = `${item.speaker || "小爱音箱"} · ${item.at || ""}`;
      const status = document.createElement("span");
      status.className = "badge badge-muted";
      status.textContent = item.status || "";
      head.appendChild(left);
      head.appendChild(status);

      const q = document.createElement("div");
      q.className = "log-q";
      q.textContent = item.query || "";

      const a = document.createElement("div");
      a.className = "log-a";
      a.textContent = item.reply || "";

      row.appendChild(head);
      row.appendChild(q);
      row.appendChild(a);
      listEl.appendChild(row);
    });
  }

  function applyState(state) {
    currentState = state;
    renderHubStatus(Boolean(state.hub_connected));
    renderAccount(state.account || {});
    const isLoggedIn = Boolean(state.account && state.account.logged_in);
    renderSpeakers(state.speakers || [], isLoggedIn);
    renderSpeakForm(state.speakers || [], isLoggedIn);
    renderSettings(state.settings || {});
    renderLogs(state.recent || []);

    if (!initialTabSet) {
      initialTabSet = true;
      switchTab(isLoggedIn ? "home" : "settings");
    }
    if (isLoggedIn && !homeData && activeTab === "home") {
      loadHomeDevices(false, true);
    } else if (!isLoggedIn) {
      homeData = null;
      renderHomePanel();
    }
  }

  async function loadState(silent = false) {
    try {
      const state = await apiGet("api/ui/state");
      applyState(state);
    } catch (err) {
      if (!silent) showToast(err.message, true);
    }
  }

  async function saveSettingsPatch(patch, okMsg = "设置已保存") {
    try {
      const next = await apiPost("api/ui/settings", patch);
      applyState(next);
      showToast(okMsg);
    } catch (err) {
      showToast(err.message, true);
    }
  }

  function bindEvents() {
    ["home", "speakers", "settings"].forEach((t) => {
      $(`nav-tab-${t}`).addEventListener("click", () => switchTab(t));
    });

    $("home-select").addEventListener("change", () => {
      selectedHomeId = $("home-select").value;
      selectedRoom = "全部";
      loadHomeDevices(false, false);
    });
    $("btn-refresh-home").addEventListener("click", () => loadHomeDevices(true, false));
    $("toggle-show-offline").addEventListener("change", () => loadHomeDevices(false, true));

    $("btn-login").addEventListener("click", async () => {
      const username = $("input-username").value.trim();
      const password = $("input-password").value;
      if (!username || !password) {
        showToast("请输入小米账号和密码", true);
        return;
      }
      const btn = $("btn-login");
      btn.disabled = true;
      btn.textContent = "登录中…";
      try {
        const next = await apiPost("api/ui/login", { username, password });
        $("input-password").value = "";
        applyState(next);
        const msg = (next.login_result && next.login_result.message) || "登录成功";
        showToast(msg);
      } catch (err) {
        showToast(err.message, true);
      } finally {
        btn.disabled = false;
        btn.textContent = "登录小米账号";
      }
    });

    $("btn-otp-submit").addEventListener("click", async () => {
      const code = $("input-otp").value.trim();
      if (!code) {
        showToast("请输入收到的验证码", true);
        return;
      }
      const btn = $("btn-otp-submit");
      btn.disabled = true;
      btn.textContent = "验证中…";
      try {
        const next = await apiPost("api/ui/otp", { code });
        $("input-otp").value = "";
        applyState(next);
        showToast("验证成功，已登录小米账号");
      } catch (err) {
        showToast(err.message, true);
      } finally {
        btn.disabled = false;
        btn.textContent = "提交验证";
      }
    });

    $("btn-otp-cancel").addEventListener("click", async () => {
      try {
        const next = await apiPost("api/ui/logout", {});
        applyState(next);
      } catch (err) {
        showToast(err.message, true);
      }
    });

    $("btn-logout").addEventListener("click", async () => {
      const btn = $("btn-logout");
      btn.disabled = true;
      try {
        const next = await apiPost("api/ui/logout", {});
        homeData = null;
        applyState(next);
        showToast("已退出小米账号");
      } catch (err) {
        showToast(err.message, true);
      } finally {
        btn.disabled = false;
      }
    });

    $("btn-refresh-speakers").addEventListener("click", async () => {
      const btn = $("btn-refresh-speakers");
      btn.disabled = true;
      btn.textContent = "刷新中…";
      try {
        const next = await apiPost("api/ui/speakers/refresh", {});
        applyState(next);
        showToast(next.message || "已刷新音箱列表");
      } catch (err) {
        showToast(err.message, true);
      } finally {
        btn.disabled = false;
        btn.textContent = "刷新列表";
      }
    });

    $("btn-add-prefix").addEventListener("click", async () => {
      const word = $("input-new-prefix").value.trim();
      if (!word) {
        showToast("请输入要添加的口令", true);
        return;
      }
      if (currentPrefixes.includes(word)) {
        showToast("这个口令已经在列表中了", true);
        return;
      }
      const nextList = [...currentPrefixes, word];
      await saveSettingsPatch({ prefixes: nextList }, `已添加口令「${word}」`);
      $("input-new-prefix").value = "";
    });

    $("btn-save-settings").addEventListener("click", async () => {
      await saveSettingsPatch({
        dnd_enabled: $("toggle-dnd").checked,
        dnd_start: $("input-dnd-start").value || "23:00",
        dnd_end: $("input-dnd-end").value || "07:30",
      });
    });

    $("btn-refresh-logs").addEventListener("click", () => loadState(false));

    $("tab-mode-speak").addEventListener("click", () => {
      actionMode = "speak";
      $("speak-status").textContent = "";
      updateActionModeUI();
    });

    $("tab-mode-command").addEventListener("click", () => {
      actionMode = "command";
      $("speak-status").textContent = "";
      updateActionModeUI();
    });

    async function sendManualAction() {
      const isCmd = actionMode === "command";
      const targetId = $("speak-target").value;
      const textEl = $("speak-text");
      const statusEl = $("speak-status");
      const btn = $("btn-speak-send");
      const text = textEl.value.trim();

      if (!isCmd && !targetId) {
        showToast("请先选择要播报的音箱", true);
        return;
      }
      if (!text) {
        showToast(isCmd ? "请输入要执行的指令" : "请输入要播放的文字", true);
        textEl.focus();
        return;
      }
      btn.disabled = true;
      btn.textContent = isCmd ? "正在执行…" : "正在播报…";
      statusEl.textContent = isCmd ? "正在发送指令到音箱…" : "正在发送到音箱…";
      try {
        let next;
        if (isCmd) {
          const payload = { text, silent: $("toggle-command-silent").checked };
          if (targetId) payload.device_id = targetId;
          next = await apiPost("api/speakers/command", payload);
        } else {
          next = await apiPost("api/speakers/speak", { id: targetId, text });
        }
        textEl.value = "";
        applyState(next);
        const msg = next.message || (isCmd ? "指令已发送" : "已发送播报");
        statusEl.textContent = msg;
        showToast(msg);
      } catch (err) {
        statusEl.textContent = err.message;
        showToast(err.message, true);
      } finally {
        btn.disabled = false;
        btn.textContent = isCmd ? "立即执行" : "立即播放";
      }
    }

    $("btn-speak-send").addEventListener("click", sendManualAction);
    $("speak-text").addEventListener("keydown", (ev) => {
      if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
        ev.preventDefault();
        sendManualAction();
      }
    });
  }

  document.addEventListener("DOMContentLoaded", () => {
    bindEvents();
    loadState(false);
    setInterval(() => {
      if (document.visibilityState === "visible") {
        loadState(true);
      }
    }, 15000);
  });
})();

(() => {
  const PREFIX = typeof window.__colliePluginProxyPrefix === "string"
    ? window.__colliePluginProxyPrefix
    : "";
  const UI_TOKEN = (document.querySelector('meta[name="swarm-ui-token"]')?.getAttribute("content") || "").trim();

  const $ = (id) => document.getElementById(id);
  const darkMQ = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;

  const LIGHT_VARS = {
    "--background": "#f7f7f8",
    "--card": "#ffffff",
    "--secondary": "#e6e7e9",
    "--muted": "#eff0f1",
    "--foreground": "#1d1f21",
    "--secondary-foreground": "#3d4348",
    "--muted-foreground": "#5d676f",
    "--placeholder": "#9da5ab",
    "--border": "rgba(0, 0, 0, 0.08)",
    "--card-border": "rgba(0, 0, 0, 0.1)",
    "--primary": "#007acc",
    "--primary-foreground": "#ffffff",
    "--error": "#cb3d3d",
  };

  const DARK_VARS = {
    "--background": "#111113",
    "--card": "#18181b",
    "--secondary": "#27272a",
    "--muted": "#1f1f23",
    "--foreground": "#f4f4f5",
    "--secondary-foreground": "#d4d4d8",
    "--muted-foreground": "#a1a1aa",
    "--placeholder": "#71717a",
    "--border": "rgba(255, 255, 255, 0.10)",
    "--card-border": "rgba(255, 255, 255, 0.12)",
    "--primary": "#3898ff",
    "--primary-foreground": "#ffffff",
    "--error": "#f05a5a",
  };

  const LANG_STORAGE_KEY = "agySwarmViewer.lang";

  const I18N = {
    zh: {
      docTitle: "Swarm 协作台 · Collie",
      brandTitle: "Swarm 协作台",
      homeTitle: "返回 Collie 主页",
      modeAll: "全部",
      modeManaged: "托管蜂群",
      modeNative: "原生",
      modeProj: "话题投影",
      sseLive: "实时",
      sseReconnecting: "重连中",
      sseTitle: "实时监听蜂群目录与消息状态",
      readonly: "只读",
      readonlyTitle: "严格只读模式，不写入磁盘或唤醒 Agent",
      managedLivePill: "协作中",
      managedLiveTitle: "托管蜂群可交互模式：支持留言、@mention 唤醒与成员管理",
      managedArchivedPill: "已归档",
      managedArchivedTitle: "该托管蜂群已结束归档",
      refreshTitle: "立即刷新蜂群列表",
      langTitle: "切换中/英文显示",
      loadingTitle: "正在扫描托管蜂群、原生 Swarm 与 Collie 话题投影…",
      loadingSub: "检查托管蜂群目录、~/.gemini/*/brain 与 ~/.collie/herd.db",
      connectErrTitle: "无法连接 Swarm 协作台服务",
      emptyTitle: "暂无蜂群或 Collie 话题投影",
      emptyDesc: "点击下方按钮一键新建托管 Team Swarm，或在独立 Antigravity Agent 中使用 /swarm、在 Collie 中派出话题 Agent。",
      grpManaged: "托管蜂群",
      grpNative: "原生 Agy Swarm",
      grpProj: "Collie 话题投影",
      standaloneAgy: "独立 agy",
      status: { active: "执行中", waiting: "等待唤醒", stopped: "已停机", done: "已结束", remote: "远端" },
      source: {
        managed: { short: "托管", label: "托管蜂群", title: "可交互 Team Agent 托管蜂群（支持 @mention 自动唤醒与成员管理）" },
        native: { short: "原生", label: "原生 Agy Swarm", title: "Antigravity 原生 /swarm 蜂群（只读）" },
        collie_projection: { short: "投影", label: "Collie 话题投影", title: "基于 ~/.collie/herd.db 只读投影的 Collie Router + Agents 视图" },
      },
      memberStatus: {
        pending: "待启动",
        working: "运行中",
        waiting: "等待唤醒",
        hibernated: "已休眠 · 可唤醒复用",
        stopped: "已停止",
        failed: "异常失败",
        killed: "已终止",
      },
      stepKind: { tool: "工具", thinking: "思考", reply: "回复" },
      optManagedTag: "托管",
      optTopicTag: "话题",
      optNativeTag: "原生",
      btnCreate: "新建蜂群",
      btnEmptyCreate: "新建托管蜂群",
      btnMembers: "成员管理",
      btnCloseSwarm: "结束归档",
      composerHint: "以 Collie Router 身份发帖 · Ctrl/⌘ + Enter 发送并唤醒被 @ 的 Agent",
      composerPlaceholder: "以 Collie Router 身份在共享板发帖（例如 @coordinator 或 @builder 请推进…）",
      composerSend: "发送",
      createModalTitle: "新建托管蜂群",
      csTitle: "蜂群名称 *",
      csGoal: "协作目标与背景",
      csTpl: "团队角色模板",
      csKind: "默认 Agent 引擎",
      csModel: "默认模型（可选）",
      csMachine: "默认执行节点",
      csCwd: "工作目录（Workspace）",
      csCwdRemotePlaceholder: "留空使用远端节点默认目录",
      csAutoStart: "创建后立即拉起 Coordinator Agent",
      csCancel: "取消",
      csSubmit: "创建并启动",
      mmTitle: "成员 Agent 管理",
      mmSync: "同步状态",
      mmAddHeading: "+ 新增成员 Agent",
      mmName: "Agent 名称",
      mmRole: "角色",
      mmKind: "引擎",
      mmModel: "模型（可选）",
      mmMachine: "执行节点",
      mmCwd: "工作目录（可选）",
      mmCwdPlaceholder: "远端节点留空走默认目录",
      mmBrief: "职责说明",
      mmAutoStart: "添加后立即拉起该 Agent",
      mmAddBtn: "添加 Agent",
      mmWake: "唤醒",
      mmStop: "停止",
      mmKill: "移除",
      mmArchivedNote: "蜂群已归档，成员写操作已锁定。",
      confirmCloseSwarm: (title) => `确定结束并归档蜂群「${title}」？活跃成员 Agent 将会被停止。`,
      confirmKillAgent: (name) => `确定停止并移除 Agent @${name}？`,
      createdToast: (title) => `已创建托管蜂群「${title}」`,
      postedToast: (seq, woken) => woken.length ? `已发送 #${seq}，正在唤醒 ${woken.map((x) => "@" + x).join(" ")}` : `已发送 #${seq}`,
      wokeToast: (name) => `已触发唤醒 @${name}`,
      stoppedToast: (name) => `已停止 @${name}`,
      killedToast: (name) => `已移除 @${name}`,
      addedAgentToast: (name) => `已添加 Agent @${name}`,
      closedToast: (title) => `已归档蜂群「${title}」`,
      syncedToast: "已从 Collie Hub 同步 Agent 状态",
      refreshedToast: "已刷新蜂群与话题投影列表",
      langSwitchedToast: "已切换为中文界面",
      copiedToast: "已复制到剪贴板",
      copyFailToast: "复制失败，请手动选中文本",
      noFileOpenToast: "当前视图暂不支持直接打开本地文件",
      noMemberToast: "无法定位该成员详情",
      topicEmptyToast: (label) => `话题「${label}」暂无关联蜂群或 Agent 记录`,
      drawerLoadingTitle: "加载中…",
      drawerLoadingBody: "正在加载成员详情…",
      drawerErrTitle: "成员详情加载失败",
      drawerRefreshTitle: "刷新成员详情",
      drawerCloseTitle: "关闭 (Esc)",
      copyBtn: "复制",
      resumableChip: "可 --resume 复用",
      resumableChipTitle: (name) => `无损休眠，可通过 collie spawn --resume ${name || ""} 唤醒继续上下文`,
      postsChip: (n) => `${n} 条发言`,
      stepsChip: (n) => `${n} 步`,
      readonlyDetailChip: "只读详情",
      managedDetailChip: "托管 Agent",
      secBrief: "任务与派单说明",
      secError: "最近异常",
      secFinal: "最新汇报 / 最终回复",
      secPosts: (n) => `Board 发言与汇报记录 (${n})`,
      noPosts: "该成员暂未在共享板发布消息。",
      secSteps: (shown, total) => `最近执行轨迹 (${shown} / ${total} 步)`,
      secMeta: "基础信息",
      kvSwarm: "所属视图",
      kvConv: "会话 ID",
      kvCwd: "工作目录",
      kvWs: "工作区",
      kvCreated: "创建时间",
      kvReportAt: "汇报时间",
      kvHibernatedAt: "休眠时间",
      kvEndedAt: "结束时间",
      kvResume: "唤醒复用",
      kvResumeYes: "支持（collie spawn --resume）",
      kvResumeOnline: "当前在线",
      kvResumeNo: "不可恢复",
      kvTopic: "Collie 话题",
      openNativeSwarmBtn: "进入原生蜂群",
      openNativeSwarmSub: (n, seq) => `原生蜂群 · ${n} Agents · #${seq}`,
    },
    en: {
      docTitle: "Team Swarm · Collie",
      brandTitle: "Team Swarm",
      homeTitle: "Back to Collie Home",
      modeAll: "All",
      modeManaged: "Managed",
      modeNative: "Native",
      modeProj: "Topics",
      sseLive: "Live",
      sseReconnecting: "Reconnecting",
      sseTitle: "Watching swarms & board updates live",
      readonly: "Read-only",
      readonlyTitle: "Strict read-only mode: never writes to disk or wakes agents",
      managedLivePill: "Interactive",
      managedLiveTitle: "Managed Swarm: supports posting, @mention auto-wake, and Agent management",
      managedArchivedPill: "Archived",
      managedArchivedTitle: "This Managed Swarm is archived",
      refreshTitle: "Refresh swarm list now",
      langTitle: "Switch between Chinese and English",
      loadingTitle: "Scanning Managed Swarms, Native Swarms & Collie Topics…",
      loadingSub: "Checking managed directory, ~/.gemini/*/brain & ~/.collie/herd.db",
      connectErrTitle: "Cannot connect to Team Swarm service",
      emptyTitle: "No Swarms or Collie Topic Projections",
      emptyDesc: "Click below to create a Managed Team Swarm, or start a native /swarm in Antigravity / spawn topic Agents in Collie.",
      grpManaged: "Managed Team Swarm",
      grpNative: "Native Agy Swarm",
      grpProj: "Collie Topic Projection",
      standaloneAgy: "Standalone agy",
      status: { active: "Active", waiting: "Waiting", stopped: "Stopped", done: "Done", remote: "Remote" },
      source: {
        managed: { short: "Team", label: "Managed Swarm", title: "Interactive Managed Team Swarm with @mention auto-wake" },
        native: { short: "Native", label: "Native Swarm", title: "Antigravity native /swarm session (read-only)" },
        collie_projection: { short: "Topic", label: "Collie Topic", title: "Read-only Collie Router + Agents projection from ~/.collie/herd.db" },
      },
      memberStatus: {
        pending: "Pending",
        working: "Working",
        waiting: "Waiting",
        hibernated: "Hibernated · Resumable",
        stopped: "Stopped",
        failed: "Failed",
        killed: "Terminated",
      },
      stepKind: { tool: "Tool", thinking: "Thinking", reply: "Reply" },
      optManagedTag: "Team",
      optTopicTag: "Topic",
      optNativeTag: "Native",
      btnCreate: "New Swarm",
      btnEmptyCreate: "Create Managed Swarm",
      btnMembers: "Agents",
      btnCloseSwarm: "Archive",
      composerHint: "Posting as Collie Router · Ctrl/⌘ + Enter to send & wake @mentioned Agents",
      composerPlaceholder: "Post to board as Collie Router (e.g. @coordinator or @builder please proceed…)",
      composerSend: "Send",
      createModalTitle: "New Managed Swarm",
      csTitle: "Swarm Title *",
      csGoal: "Goal & Context",
      csTpl: "Team Template",
      csKind: "Default Agent Engine",
      csModel: "Default Model (optional)",
      csMachine: "Default Machine",
      csCwd: "Working Directory (Workspace)",
      csCwdRemotePlaceholder: "Leave empty for remote node default",
      csAutoStart: "Launch Coordinator Agent immediately",
      csCancel: "Cancel",
      csSubmit: "Create & Launch",
      mmTitle: "Manage Swarm Agents",
      mmSync: "Sync Hub",
      mmAddHeading: "+ Add Agent",
      mmName: "Agent Name",
      mmRole: "Role",
      mmKind: "Engine",
      mmModel: "Model (optional)",
      mmMachine: "Machine",
      mmCwd: "Working Dir (optional)",
      mmCwdPlaceholder: "Leave empty for remote default",
      mmBrief: "Responsibility Brief",
      mmAutoStart: "Launch Agent immediately",
      mmAddBtn: "Add Agent",
      mmWake: "Wake",
      mmStop: "Stop",
      mmKill: "Remove",
      mmArchivedNote: "Swarm is archived; write controls are locked.",
      confirmCloseSwarm: (title) => `Close and archive swarm "${title}"? Active Agents will be stopped.`,
      confirmKillAgent: (name) => `Stop and remove Agent @${name}?`,
      createdToast: (title) => `Created Managed Swarm "${title}"`,
      postedToast: (seq, woken) => woken.length ? `Posted #${seq}, waking ${woken.map((x) => "@" + x).join(" ")}` : `Posted #${seq}`,
      wokeToast: (name) => `Wake triggered for @${name}`,
      stoppedToast: (name) => `Stopped @${name}`,
      killedToast: (name) => `Removed @${name}`,
      addedAgentToast: (name) => `Added Agent @${name}`,
      closedToast: (title) => `Archived swarm "${title}"`,
      syncedToast: "Synced Agent states from Collie Hub",
      refreshedToast: "Swarm & topic list refreshed",
      langSwitchedToast: "Switched to English UI",
      copiedToast: "Copied to clipboard",
      copyFailToast: "Copy failed; please select text manually",
      noFileOpenToast: "Opening local files directly is disabled here",
      noMemberToast: "Cannot locate this member's details",
      topicEmptyToast: (label) => `No swarm or agent records found for topic "${label}"`,
      drawerLoadingTitle: "Loading…",
      drawerLoadingBody: "Loading member details…",
      drawerErrTitle: "Failed to load member details",
      drawerRefreshTitle: "Refresh member details",
      drawerCloseTitle: "Close (Esc)",
      copyBtn: "Copy",
      resumableChip: "Resumable (--resume)",
      resumableChipTitle: (name) => `Hibernated cleanly; resume context via collie spawn --resume ${name || ""}`,
      postsChip: (n) => `${n} post${n === 1 ? "" : "s"}`,
      stepsChip: (n) => `${n} steps`,
      readonlyDetailChip: "Read-only",
      managedDetailChip: "Managed Agent",
      secBrief: "Task & Dispatch Brief",
      secError: "Latest Error",
      secFinal: "Latest Report / Final Reply",
      secPosts: (n) => `Board Posts & Reports (${n})`,
      noPosts: "No board posts from this member yet.",
      secSteps: (shown, total) => `Recent Execution Trace (${shown} / ${total} steps)`,
      secMeta: "Metadata",
      kvSwarm: "View",
      kvConv: "Conversation ID",
      kvCwd: "Working Dir",
      kvWs: "Workspace",
      kvCreated: "Created",
      kvReportAt: "Reported",
      kvHibernatedAt: "Hibernated",
      kvEndedAt: "Ended",
      kvResume: "Resumable",
      kvResumeYes: "Yes (collie spawn --resume)",
      kvResumeOnline: "Online now",
      kvResumeNo: "Not resumable",
      kvTopic: "Collie Topic",
      openNativeSwarmBtn: "Open Native Swarm",
      openNativeSwarmSub: (n, seq) => `Native Swarm · ${n} Agents · #${seq}`,
    },
  };

  const state = {
    lang: "zh", // zh | en (default zh)
    swarms: [],
    roots: [],
    templates: [],
    availableKinds: [
      { id: "claude", label: "claude", source: "builtin" },
      { id: "codex", label: "codex", source: "builtin" },
      { id: "antigravity", label: "antigravity", source: "builtin" },
    ],
    availableMachines: [
      { id: "hub", name: "hub", local: true, online: true, os: "" },
    ],
    defaultKind: "claude",
    defaultModel: "",
    defaultCwd: "",
    modeFilter: "all", // all | managed | native | collie_projection
    selectedId: "",
    loadedFrameId: "",
    requestedSwarmId: "",
    requestedSource: "",
    requestedTopicId: "",
    requestedTopic: "",
    topicMatchPending: false,
    drawerOpen: false,
    drawerSwarmId: "",
    drawerConvId: "",
    drawerData: null,
    drawerSeq: 0,
    managedDetail: null,
    managedDrawerOpen: false,
    createModalOpen: false,
    posting: false,
    sseOffline: false,
    loaded: false,
    dark: false,
    es: null,
    toastTimer: 0,
  };

  function tr() {
    return I18N[state.lang] || I18N.zh;
  }

  function resolveInitialLang() {
    try {
      const qs = new URLSearchParams(window.location.search);
      const q = qs.get("lang");
      if (q === "zh" || q === "en") return q;
    } catch {}
    try {
      const stored = localStorage.getItem(LANG_STORAGE_KEY);
      if (stored === "zh" || stored === "en") return stored;
    } catch {}
    return "zh";
  }

  function pushLangToFrame() {
    const frame = $("swarm-frame");
    if (!frame || !frame.contentWindow || !state.loadedFrameId) return;
    try {
      frame.contentWindow.postMessage(
        { type: "lang-change", payload: { lang: state.lang } },
        window.location.origin
      );
    } catch {}
  }

  function applyShellStaticCopy() {
    const t = tr();
    document.documentElement.lang = state.lang === "zh" ? "zh-CN" : "en";
    document.title = t.docTitle;
    const brand = $("brand-title");
    if (brand) brand.textContent = t.brandTitle;
    const homeBtn = $("btn-home");
    if (homeBtn) {
      homeBtn.title = t.homeTitle;
      homeBtn.setAttribute("aria-label", t.homeTitle);
    }
    const modeLabels = { all: t.modeAll, managed: t.modeManaged, native: t.modeNative, collie_projection: t.modeProj };
    document.querySelectorAll("#mode-filter .mode-btn").forEach((btn) => {
      const lbl = btn.querySelector(".mode-label");
      if (lbl && modeLabels[btn.dataset.mode]) lbl.textContent = modeLabels[btn.dataset.mode];
    });
    const setTxt = (id, val) => { const el = $(id); if (el) el.textContent = val; };
    setTxt("btn-create-label", t.btnCreate);
    setTxt("btn-empty-create-label", t.btnEmptyCreate);
    setTxt("btn-members-label", t.btnMembers);
    setTxt("btn-close-label", t.btnCloseSwarm);
    setTxt("composer-hint", t.composerHint);
    setTxt("composer-send-label", t.composerSend);
    const compIn = $("composer-input");
    if (compIn) compIn.placeholder = t.composerPlaceholder;
    setTxt("cs-heading", t.createModalTitle);
    setTxt("cs-lbl-title", t.csTitle);
    setTxt("cs-lbl-goal", t.csGoal);
    setTxt("cs-lbl-tpl", t.csTpl);
    setTxt("cs-lbl-kind", t.csKind);
    setTxt("cs-lbl-model", t.csModel);
    setTxt("cs-lbl-machine", t.csMachine);
    setTxt("cs-lbl-cwd", t.csCwd);
    setTxt("cs-lbl-autostart", t.csAutoStart);
    setTxt("cs-cancel", t.csCancel);
    setTxt("cs-submit", t.csSubmit);
    setTxt("mm-title", t.mmTitle);
    setTxt("mm-sync", t.mmSync);
    setTxt("mm-add-heading", t.mmAddHeading);
    setTxt("mm-lbl-name", t.mmName);
    setTxt("mm-lbl-role", t.mmRole);
    setTxt("mm-lbl-kind", t.mmKind);
    setTxt("mm-lbl-model", t.mmModel);
    setTxt("mm-lbl-machine", t.mmMachine);
    setTxt("mm-lbl-cwd", t.mmCwd);
    const mmCwdIn = $("mm-add-cwd");
    if (mmCwdIn) mmCwdIn.placeholder = t.mmCwdPlaceholder;
    setTxt("mm-lbl-brief", t.mmBrief);
    setTxt("mm-lbl-autostart", t.mmAutoStart);
    setTxt("mm-add-submit", t.mmAddBtn);
    if (state.createModalOpen) renderTemplateOptions();
    if (state.managedDrawerOpen && state.managedDetail) renderManagedMembersDrawer();
    const ssePill = $("sse-pill");
    if (ssePill) ssePill.title = t.sseTitle;
    const sseTxt = $("sse-text");
    if (sseTxt) sseTxt.textContent = state.sseOffline ? t.sseReconnecting : t.sseLive;
    const roPill = $("readonly-pill");
    if (roPill) {
      roPill.textContent = t.readonly;
      roPill.title = t.readonlyTitle;
    }
    const refBtn = $("btn-refresh");
    if (refBtn) {
      refBtn.title = t.refreshTitle;
      refBtn.setAttribute("aria-label", t.refreshTitle);
    }
    const langBtn = $("btn-lang");
    if (langBtn) {
      langBtn.title = t.langTitle;
      langBtn.setAttribute("aria-label", t.langTitle);
      langBtn.querySelectorAll(".lang-opt").forEach((el) => {
        el.classList.toggle("active", el.dataset.langOpt === state.lang);
      });
    }
    const loadT = $("loading-title");
    const loadS = $("loading-sub");
    if (loadT && !state.loaded) loadT.textContent = t.loadingTitle;
    if (loadS && !state.loaded) loadS.textContent = t.loadingSub;
    const emptyT = $("empty-title");
    const emptyD = $("empty-desc");
    if (emptyT) emptyT.textContent = t.emptyTitle;
    if (emptyD) emptyD.textContent = t.emptyDesc;
    const mdRef = $("md-refresh");
    if (mdRef) {
      mdRef.title = t.drawerRefreshTitle;
      mdRef.setAttribute("aria-label", t.drawerRefreshTitle);
    }
    const mdClose = $("md-close");
    if (mdClose) {
      mdClose.title = t.drawerCloseTitle;
      mdClose.setAttribute("aria-label", t.drawerCloseTitle);
    }
  }

  function setLang(nextLang, { persist = true, toast = false } = {}) {
    const lang = nextLang === "en" ? "en" : "zh";
    state.lang = lang;
    if (persist) {
      try {
        localStorage.setItem(LANG_STORAGE_KEY, lang);
      } catch {}
    }
    applyShellStaticCopy();
    if (state.loaded) render();
    if (state.drawerOpen && state.drawerData) {
      renderMemberDetail(state.drawerData);
    }
    pushLangToFrame();
    if (toast) showToast(tr().langSwitchedToast);
  }

  function sourceTypeOf(s) {
    if (!s) return "native";
    if (s.source_type === "managed") return "managed";
    if (s.source_type === "collie_projection") return "collie_projection";
    return "native";
  }

  function filteredSwarms() {
    if (state.modeFilter === "all") return state.swarms;
    return state.swarms.filter((s) => sourceTypeOf(s) === state.modeFilter);
  }

  function parseThemePref(raw) {
    if (typeof raw !== "string") return "system";
    let val = raw.trim();
    if (!val) return "system";
    if (val.startsWith('"') || val.startsWith("{")) {
      try {
        const parsed = JSON.parse(val);
        if (typeof parsed === "string") {
          val = parsed.trim();
        } else if (parsed && typeof parsed === "object") {
          val = String(parsed.theme || parsed.mode || parsed.value || "").trim();
        }
      } catch {}
    }
    const low = val.toLowerCase();
    return (low === "light" || low === "dark" || low === "system") ? low : "system";
  }

  function resolveTheme() {
    let pref = "system";
    try {
      const stored = localStorage.getItem("collie.theme");
      if (stored !== null) pref = parseThemePref(stored);
    } catch {}
    const dark = pref === "dark" || (pref === "system" && Boolean(darkMQ && darkMQ.matches));
    state.dark = dark;
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    pushThemeToFrame();
  }

  function pushThemeToFrame() {
    const frame = $("swarm-frame");
    if (!frame || !frame.contentWindow || !state.loadedFrameId) return;
    try {
      frame.contentWindow.postMessage(
        {
          type: "theme-change",
          payload: { cssVariables: state.dark ? DARK_VARS : LIGHT_VARS },
        },
        "*"
      );
    } catch {}
  }

  function showToast(msg) {
    const el = $("shell-toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => el.classList.add("hidden"), 2600);
  }

  function initialRequestedId() {
    const params = new URLSearchParams(window.location.search);
    return (params.get("swarm") || params.get("conversationId") || params.get("session") || "").trim();
  }

  function normalizeSourceFilter(raw) {
    const s = String(raw || "").trim().toLowerCase();
    if (s === "managed" || s === "team") return "managed";
    if (s === "native") return "native";
    if (s === "collie" || s === "collie_projection" || s === "projection") return "collie_projection";
    return "";
  }

  function initRequestedContextFromUrl() {
    const params = new URLSearchParams(window.location.search);
    const swarmParam = (params.get("swarm") || params.get("conversationId") || params.get("session") || "").trim();
    const srcParam = normalizeSourceFilter(params.get("source"));
    if (srcParam) {
      state.requestedSource = srcParam;
      state.modeFilter = srcParam;
    }
    if (swarmParam) {
      state.requestedSwarmId = swarmParam;
      state.topicMatchPending = false;
      return;
    }
    const tid = (params.get("topic_id") || "").trim();
    const tname = (params.get("topic") || "").trim();
    if (tid || tname) {
      state.requestedTopicId = tid;
      state.requestedTopic = tname;
      state.topicMatchPending = true;
    }
  }

  function findSwarmByRef(ref) {
    const raw = String(ref || "").trim();
    if (!raw) return null;
    const managedFull = `v1/collie/managed/${raw}`;
    return state.swarms.find(
      (s) => s.id === raw || (s.slug && s.slug === raw) || s.id === managedFull
    ) || null;
  }

  function focusSwarmById(targetId, { preferredSource = "", clearTopic = true } = {}) {
    const hit = findSwarmByRef(targetId);
    if (!hit) return false;
    const hitSrc = sourceTypeOf(hit);
    const pref = normalizeSourceFilter(preferredSource);
    if (pref && pref === hitSrc) {
      state.modeFilter = pref;
    } else if (state.modeFilter !== "all" && state.modeFilter !== hitSrc) {
      state.modeFilter = "all";
    }
    if (state.selectedId !== hit.id) closeMemberDrawer();
    state.requestedSwarmId = "";
    state.requestedSource = "";
    state.topicMatchPending = false;
    state.selectedId = hit.id;
    updateUrlParam(hit.id, { clearTopic });
    render();
    return true;
  }

  function jumpToNativeSwarm(swarmId) {
    const id = String(swarmId || "").trim();
    if (!id) return;
    closeMemberDrawer();
    if (focusSwarmById(id, { preferredSource: "native", clearTopic: true })) {
      return;
    }
    state.requestedSwarmId = id;
    state.requestedSource = "native";
    state.topicMatchPending = false;
    state.modeFilter = "all";
    updateUrlParam(id, { clearTopic: true });
    fetchSwarms(true);
  }

  function matchSwarmForTopic(swarms, topicId, topicName) {
    const tid = String(topicId || "").trim();
    const tlow = String(topicName || "").trim().toLowerCase();
    if (!tid && !tlow) return "";
    const statusRank = { active: 0, waiting: 1, remote: 2, done: 3 };
    const hits = [];
    for (const s of swarms || []) {
      const c = s.collie || {};
      const byOrigin = Boolean(tid && String(c.origin_entry || "").trim() === tid);
      const cTopic = String(c.topic || "").trim().toLowerCase();
      const sTitle = String(s.title || "").trim().toLowerCase();
      const byTopic = Boolean(tlow && (cTopic === tlow || sTitle === tlow));
      if (!byOrigin && !byTopic) continue;
      hits.push({
        id: s.id,
        st: statusRank[s.status] ?? 9,
        orig: byOrigin ? 0 : 1,
        src: sourceTypeOf(s) === "collie_projection" ? 0 : 1,
        ts: Number(s.updated_at || 0),
      });
    }
    hits.sort((a, b) => a.st - b.st || a.orig - b.orig || a.src - b.src || b.ts - a.ts);
    return hits.length ? hits[0].id : "";
  }

  function updateUrlParam(id, { clearTopic = false } = {}) {
    try {
      const url = new URL(window.location.href);
      if (id) url.searchParams.set("swarm", id);
      else url.searchParams.delete("swarm");
      url.searchParams.delete("conversationId");
      if (clearTopic) {
        url.searchParams.delete("topic_id");
        url.searchParams.delete("topic");
      }
      history.replaceState(null, "", url.pathname + url.search + url.hash);
    } catch {}
  }

  function updateTopicUrlParams(topicId, topicName) {
    try {
      const url = new URL(window.location.href);
      if (topicId) url.searchParams.set("topic_id", topicId);
      else url.searchParams.delete("topic_id");
      if (topicName) url.searchParams.set("topic", topicName);
      else url.searchParams.delete("topic");
      url.searchParams.delete("swarm");
      url.searchParams.delete("conversationId");
      history.replaceState(null, "", url.pathname + url.search + url.hash);
    } catch {}
  }

  function optionLabel(s) {
    const t = tr();
    const st = t.status[s.status] || s.status;
    const src = sourceTypeOf(s);
    const c = s.collie;
    if (src === "managed") {
      const engs = Array.isArray(s.engines) && s.engines.length ? s.engines.join("/") : (s.default_kind || "claude");
      const archivedTag = s.managed_status === "archived" ? ` · ${t.managedArchivedPill}` : "";
      return `[${t.optManagedTag} · ${st}${archivedTag}] ${s.title} — ${engs} (${s.agent_count} Agents · #${s.head_seq})`;
    }
    if (src === "collie_projection") {
      const engs = Array.isArray(s.engines) && s.engines.length ? s.engines.join("/") : "collie";
      const wcnt = Number(s.worker_count || Math.max(0, (s.agent_count || 1) - 1));
      return `[${t.optTopicTag} · ${st}] ${s.title} — ${engs} (${wcnt} Agents · #${s.head_seq})`;
    }
    const assoc = c
      ? [c.topic, c.worker_name].filter(Boolean).join(" · ")
      : t.standaloneAgy;
    return `[${t.optNativeTag} · ${st}] ${s.title} — ${assoc} (${s.agent_count} Agents · #${s.head_seq})`;
  }

  function shortPillLabel(s) {
    if (sourceTypeOf(s) === "managed" || sourceTypeOf(s) === "collie_projection") {
      return s.title.slice(0, 14);
    }
    const c = s.collie;
    if (c && c.topic) return c.topic.slice(0, 14);
    if (c && c.worker_name) return c.worker_name.slice(0, 16);
    return s.title.slice(0, 16);
  }

  function renderMeta(s) {
    const box = $("active-meta");
    const compact = $("compact-summary");
    box.innerHTML = "";
    if (compact) {
      compact.textContent = "";
      compact.title = "";
    }
    if (!s) return;

    const addChip = (text, cls, title) => {
      const span = document.createElement("span");
      span.className = `meta-chip${cls ? " " + cls : ""}`;
      span.textContent = text;
      if (title) span.title = title;
      box.appendChild(span);
    };

    const src = sourceTypeOf(s);
    const t = tr();
    let compactText = "";
    const tipParts = [];
    if (src === "managed") {
      const engs = Array.isArray(s.engines) && s.engines.length ? s.engines.join(" / ") : (s.default_kind || "claude");
      addChip(engs, "engine", engs);
      tipParts.push(engs);
      if (Array.isArray(s.machines) && s.machines.length) {
        addChip(`@${s.machines.join(",")}`, "mono", `@${s.machines.join(", ")}`);
        tipParts.push(`@${s.machines.join(", ")}`);
      }
      addChip(`${s.live_agents}/${s.agent_count} Agents`, "mono", `${s.live_agents}/${s.agent_count} Agents`);
      compactText = `${s.live_agents}/${s.agent_count} Agents · #${s.head_seq}`;
      tipParts.push(compactText);
    } else if (src === "collie_projection") {
      const engs = Array.isArray(s.engines) && s.engines.length ? s.engines.join(" / ") : "collie";
      addChip(engs, "engine", `${engs}`);
      tipParts.push(engs);
      if (Array.isArray(s.machines) && s.machines.length) {
        addChip(`@${s.machines.join(",")}`, "mono", `@${s.machines.join(", ")}`);
        tipParts.push(`@${s.machines.join(", ")}`);
      }
      const wcnt = Number(s.worker_count || Math.max(0, (s.agent_count || 1) - 1));
      addChip(`${wcnt} Workers`, "mono", `${wcnt} Workers (${s.agent_count} total)`);
      compactText = `${wcnt} Workers · #${s.head_seq}`;
      tipParts.push(`${wcnt} Workers · #${s.head_seq}`);
    } else if (s.collie) {
      if (s.collie.topic) {
        addChip(s.collie.topic, "topic", `${t.kvTopic}: ${s.collie.topic}`);
        tipParts.push(s.collie.topic);
      }
      if (s.collie.worker_name) {
        addChip(
          `Agent: ${s.collie.worker_name}`,
          "",
          `${s.collie.worker_name}${s.collie.label ? " · " + s.collie.label : ""}`
        );
        tipParts.push(s.collie.worker_name);
      }
      addChip(`${s.live_agents}/${s.agent_count} Agents`, "mono", `${s.live_agents}/${s.agent_count} Agents`);
      compactText = `${s.live_agents}/${s.agent_count} Agents · #${s.head_seq}`;
      tipParts.push(compactText);
    } else {
      addChip(t.standaloneAgy, "", `${s.app_data_name}`);
      addChip(`${s.live_agents}/${s.agent_count} Agents`, "mono", `${s.live_agents}/${s.agent_count} Agents`);
      compactText = `${s.live_agents}/${s.agent_count} Agents · #${s.head_seq}`;
      tipParts.push(t.standaloneAgy, compactText);
    }

    addChip(`#${s.head_seq}`, "mono", `#${s.head_seq}`);
    if (compact) {
      compact.textContent = compactText;
      compact.title = tipParts.join(" · ");
    }
  }

  function renderPills(list) {
    const wrap = $("swarm-pills");
    wrap.innerHTML = "";
    if (list.length <= 1 || list.length > 5) {
      wrap.classList.add("hidden");
      return;
    }
    wrap.classList.remove("hidden");
    const t = tr();
    for (const s of list) {
      const src = sourceTypeOf(s);
      const badge = t.source[src] || t.source.native;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.role = "tab";
      btn.className = `swarm-pill${s.id === state.selectedId ? " active" : ""}`;
      btn.setAttribute("aria-selected", s.id === state.selectedId ? "true" : "false");
      btn.title = optionLabel(s);

      const dot = document.createElement("span");
      dot.className = `pill-dot st-${s.status}`;
      btn.appendChild(dot);

      const tag = document.createElement("span");
      tag.className = `pill-tag src-${src}`;
      tag.textContent = badge.short;
      btn.appendChild(tag);

      const txt = document.createElement("span");
      txt.textContent = shortPillLabel(s);
      btn.appendChild(txt);

      btn.addEventListener("click", () => selectSwarm(s.id));
      wrap.appendChild(btn);
    }
  }

  function closeMemberDrawer() {
    if (!state.drawerOpen) return;
    state.drawerOpen = false;
    state.drawerSwarmId = "";
    state.drawerConvId = "";
    state.drawerData = null;
    state.drawerSeq += 1;
    const drawer = $("member-drawer");
    const backdrop = $("member-drawer-backdrop");
    if (drawer) {
      drawer.classList.remove("open");
      drawer.classList.add("hidden");
    }
    if (backdrop) {
      backdrop.classList.remove("open");
      backdrop.classList.add("hidden");
    }
  }

  function _appendMetaChip(parent, text, cls, title) {
    const span = document.createElement("span");
    span.className = `meta-chip${cls ? " " + cls : ""}`;
    span.textContent = text;
    if (title) span.title = title;
    parent.appendChild(span);
  }

  function _makeSection(titleText, { copyText = "" } = {}) {
    const t = tr();
    const sec = document.createElement("section");
    sec.className = "md-section";
    const head = document.createElement("div");
    head.className = "md-sec-head";
    const h = document.createElement("h3");
    h.className = "md-sec-title";
    h.textContent = titleText;
    head.appendChild(h);
    if (copyText) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "md-copy-btn";
      btn.textContent = t.copyBtn;
      btn.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(copyText);
          showToast(tr().copiedToast);
        } catch {
          showToast(tr().copyFailToast);
        }
      });
      head.appendChild(btn);
    }
    sec.appendChild(head);
    return sec;
  }

  function renderMemberDetail(data) {
    state.drawerData = data;
    const t = tr();
    const m = data.member || {};
    const status = m.status || (m.killed ? "killed" : "waiting");
    const dot = $("md-dot");
    const dotCls = status === "working" ? "active"
      : status === "waiting" ? "waiting"
      : status === "hibernated" ? "hibernated"
      : status === "failed" ? "failed"
      : "done";
    dot.className = `st-dot st-${dotCls}`;

    $("md-name").textContent = `@${m.name || "member"}`;
    const roleEl = $("md-role");
    roleEl.textContent = m.role === "coordinator" ? (state.lang === "zh" ? "协调者" : "Coordinator") : (m.role || "Worker");
    roleEl.className = `md-badge${m.role === "coordinator" ? " role-coordinator" : ""}`;

    const stEl = $("md-status");
    stEl.textContent = t.memberStatus[status] || status;
    stEl.className = `md-badge st-${status}`;

    const meta = $("md-meta");
    meta.innerHTML = "";
    const src = data.source_type === "managed"
      ? "managed"
      : (data.source_type === "collie_projection" ? "collie_projection" : "native");
    const srcInfo = t.source[src] || t.source.native;
    _appendMetaChip(meta, srcInfo.label, src === "collie_projection" ? "engine" : "topic", srcInfo.title);
    if (status === "hibernated" && m.resumable) {
      _appendMetaChip(meta, t.resumableChip, "topic", t.resumableChipTitle(m.name));
    }
    if (m.model) {
      _appendMetaChip(meta, m.model, "mono", m.model);
    } else if (m.engine) {
      _appendMetaChip(meta, m.engine, "mono", m.engine);
    }
    if (m.machine && (!m.model || !m.model.includes(m.machine))) {
      _appendMetaChip(meta, `@${m.machine}`, "mono", `@${m.machine}`);
    }
    _appendMetaChip(meta, t.postsChip(Number(m.post_count || 0)), "mono", t.postsChip(Number(m.post_count || 0)));
    if (Number(m.step_count || 0) > 0) {
      _appendMetaChip(meta, t.stepsChip(m.step_count), "mono", t.stepsChip(m.step_count));
    }
    _appendMetaChip(
      meta,
      src === "managed" ? t.managedDetailChip : t.readonlyDetailChip,
      "",
      src === "managed" ? t.managedLiveTitle : t.readonlyTitle
    );

    const body = $("md-body");
    body.innerHTML = "";

    // 0. Native Swarm drilldown CTA (for Collie projection workers that ran a local /swarm)
    const ns = data.native_swarm && typeof data.native_swarm === "object" ? data.native_swarm : null;
    if (ns && ns.swarm_id) {
      const drill = document.createElement("div");
      drill.className = "md-drill-card";
      drill.setAttribute("data-testid", "open-native-swarm-card");

      const info = document.createElement("div");
      info.className = "md-drill-info";
      const dt = document.createElement("div");
      dt.className = "md-drill-title";
      dt.textContent = ns.title || ns.swarm_id;
      const ds = document.createElement("div");
      ds.className = "md-drill-sub";
      ds.textContent = t.openNativeSwarmSub(Number(ns.member_count || 0), Number(ns.post_count || 0));
      info.appendChild(dt);
      info.appendChild(ds);

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "md-drill-btn";
      btn.setAttribute("data-testid", "btn-open-native-swarm");
      btn.textContent = t.openNativeSwarmBtn;
      btn.addEventListener("click", () => jumpToNativeSwarm(ns.swarm_id));

      drill.appendChild(info);
      drill.appendChild(btn);
      body.appendChild(drill);
    }

    // 1. Task label & full brief
    if (m.label || data.brief) {
      const copyVal = [m.label, data.brief].filter(Boolean).join("\n\n");
      const sec = _makeSection(t.secBrief, { copyText: copyVal });
      const card = document.createElement("div");
      card.className = "md-card";
      if (m.label) {
        const lbl = document.createElement("div");
        lbl.className = "md-label-line";
        lbl.textContent = m.label;
        card.appendChild(lbl);
      }
      if (data.brief && data.brief !== m.label) {
        const pre = document.createElement("pre");
        pre.className = "md-pre";
        pre.textContent = data.brief;
        card.appendChild(pre);
      }
      sec.appendChild(card);
      body.appendChild(sec);
    }

    // 2. Last error alert (if any)
    if (data.last_error) {
      const sec = _makeSection(t.secError);
      const card = document.createElement("div");
      card.className = "md-card error";
      const pre = document.createElement("pre");
      pre.className = "md-pre";
      pre.textContent = data.last_error;
      card.appendChild(pre);
      sec.appendChild(card);
      body.appendChild(sec);
    }

    // 3. Final report / latest reply
    const trData = data.transcript && typeof data.transcript === "object" ? data.transcript : {};
    const finalText = data.final_report || trData.final_reply || "";
    if (finalText) {
      const sec = _makeSection(t.secFinal, { copyText: finalText });
      const card = document.createElement("div");
      card.className = "md-card highlight";
      const pre = document.createElement("pre");
      pre.className = "md-pre";
      pre.textContent = finalText;
      card.appendChild(pre);
      sec.appendChild(card);
      body.appendChild(sec);
    }

    // 4. All Board posts & reports by this member
    const posts = Array.isArray(data.posts) ? data.posts : [];
    const postSec = _makeSection(t.secPosts(posts.length));
    if (!posts.length) {
      const emptyCard = document.createElement("div");
      emptyCard.className = "md-card";
      const p = document.createElement("div");
      p.className = "md-pre";
      p.textContent = t.noPosts;
      emptyCard.appendChild(p);
      postSec.appendChild(emptyCard);
    } else {
      const list = document.createElement("div");
      list.className = "md-posts";
      for (const post of posts) {
        const card = document.createElement("div");
        card.className = "md-card";
        const ph = document.createElement("div");
        ph.className = "md-post-head";
        const seqEl = document.createElement("span");
        seqEl.className = "md-seq";
        seqEl.textContent = `#${post.seq}`;
        const timeEl = document.createElement("span");
        timeEl.textContent = post.time || "";
        ph.appendChild(seqEl);
        ph.appendChild(timeEl);
        card.appendChild(ph);

        const pre = document.createElement("pre");
        pre.className = "md-pre";
        pre.textContent = post.text || "";
        card.appendChild(pre);
        list.appendChild(card);
      }
      postSec.appendChild(list);
    }
    body.appendChild(postSec);

    // 5. Native transcript recent steps (when available)
    const steps = Array.isArray(trData.recent_steps) ? trData.recent_steps : [];
    if (trData.available && steps.length) {
      const stepSec = _makeSection(t.secSteps(steps.length, trData.step_count || steps.length));
      const list = document.createElement("div");
      list.className = "md-steps";
      for (const st of steps) {
        const row = document.createElement("div");
        row.className = "md-step";
        const idx = document.createElement("span");
        idx.className = "md-step-idx";
        idx.textContent = `#${st.step_index ?? 0}`;
        const kind = document.createElement("span");
        kind.className = `md-step-kind k-${st.kind || "tool"}`;
        kind.textContent = t.stepKind[st.kind] || st.kind || "Step";
        const txt = document.createElement("span");
        txt.className = "md-step-text";
        txt.textContent = st.label || "";
        row.appendChild(idx);
        row.appendChild(kind);
        row.appendChild(txt);
        list.appendChild(row);
      }
      stepSec.appendChild(list);
      body.appendChild(stepSec);
    }

    // 6. Metadata footer
    const kvRows = [];
    if (data.swarm_title) kvRows.push([t.kvSwarm, data.swarm_title]);
    if (m.conversation_id) kvRows.push([t.kvConv, m.conversation_id]);
    if (m.cwd) kvRows.push([t.kvCwd, m.cwd]);
    if (m.workspace_mode && m.workspace_mode !== "inherit") kvRows.push([t.kvWs, m.workspace_mode]);
    if (m.created_at) kvRows.push([t.kvCreated, m.created_at]);
    if (m.report_at) kvRows.push([t.kvReportAt, m.report_at]);
    if (m.ended_at) kvRows.push([status === "hibernated" ? t.kvHibernatedAt : t.kvEndedAt, m.ended_at]);
    if (src === "collie_projection" && m.role !== "coordinator") {
      kvRows.push([
        t.kvResume,
        status === "hibernated" && m.resumable
          ? t.kvResumeYes
          : (status === "working" || status === "waiting" ? t.kvResumeOnline : t.kvResumeNo),
      ]);
    }
    if (data.collie && data.collie.topic) kvRows.push([t.kvTopic, data.collie.topic]);

    if (kvRows.length) {
      const metaSec = _makeSection(t.secMeta);
      const card = document.createElement("div");
      card.className = "md-card";
      const dl = document.createElement("dl");
      dl.className = "md-kv";
      for (const [k, v] of kvRows) {
        const dt = document.createElement("dt");
        dt.textContent = k;
        const dd = document.createElement("dd");
        dd.textContent = String(v);
        dl.appendChild(dt);
        dl.appendChild(dd);
      }
      card.appendChild(dl);
      metaSec.appendChild(card);
      body.appendChild(metaSec);
    }
  }

  async function openMemberDrawer(convId) {
    const t = tr();
    const swarmId = state.selectedId || state.loadedFrameId;
    const cid = String(convId || "").trim();
    if (!swarmId || !cid) {
      showToast(t.noMemberToast);
      return;
    }

    const drawer = $("member-drawer");
    const backdrop = $("member-drawer-backdrop");
    state.drawerOpen = true;
    state.drawerSwarmId = swarmId;
    state.drawerConvId = cid;
    state.drawerData = null;
    const seq = ++state.drawerSeq;

    $("md-name").textContent = t.drawerLoadingTitle;
    $("md-role").textContent = "";
    $("md-role").className = "md-badge hidden";
    $("md-status").textContent = "";
    $("md-status").className = "md-badge hidden";
    $("md-meta").innerHTML = "";
    const body = $("md-body");
    body.innerHTML = "";
    const loadingEl = document.createElement("div");
    loadingEl.className = "md-state";
    loadingEl.textContent = t.drawerLoadingBody;
    body.appendChild(loadingEl);

    backdrop.classList.remove("hidden");
    drawer.classList.remove("hidden");
    requestAnimationFrame(() => {
      if (!state.drawerOpen || state.drawerSeq !== seq) return;
      backdrop.classList.add("open");
      drawer.classList.add("open");
    });

    try {
      const q = new URLSearchParams({ swarm: swarmId, conv: cid });
      const res = await fetch(`/api/member-detail?${q.toString()}`, { cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      if (!state.drawerOpen || state.drawerSeq !== seq) return;
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      renderMemberDetail(data);
    } catch (err) {
      if (!state.drawerOpen || state.drawerSeq !== seq) return;
      $("md-name").textContent = tr().drawerErrTitle;
      const b = $("md-body");
      b.innerHTML = "";
      const errDiv = document.createElement("div");
      errDiv.className = "md-card error";
      errDiv.textContent = String(err.message || err);
      b.appendChild(errDiv);
    }
  }

  function loadNativeFrame(id) {
    const frame = $("swarm-frame");
    if (!id) {
      closeMemberDrawer();
      frame.classList.add("hidden");
      if (state.loadedFrameId) {
        frame.removeAttribute("src");
        state.loadedFrameId = "";
      }
      return;
    }
    frame.classList.remove("hidden");
    if (state.loadedFrameId === id) return;
    closeMemberDrawer();
    state.loadedFrameId = id;
    frame.src = `${PREFIX}/board/?conversationId=${encodeURIComponent(id)}&lang=${encodeURIComponent(state.lang)}`;
  }

  function activeSwarm() {
    return state.swarms.find((s) => s.id === state.selectedId) || null;
  }

  function managedSlugOf(s) {
    if (!s || sourceTypeOf(s) !== "managed") return "";
    if (s.slug) return String(s.slug);
    const pref = "v1/collie/managed/";
    return String(s.id || "").startsWith(pref) ? String(s.id).slice(pref.length) : "";
  }

  async function apiManaged(method, path, body = null) {
    const opts = {
      method,
      cache: "no-store",
      headers: { Accept: "application/json" },
    };
    if (UI_TOKEN) {
      opts.headers["X-Swarm-UI-Token"] = UI_TOKEN;
    }
    if (body !== null) {
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(path, opts);
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) {
      const errMsg = data.error || (data.partial_failure ? "Partial stop failure; please retry" : `HTTP ${res.status}`);
      const err = new Error(errMsg);
      err.data = data;
      err.status = res.status;
      throw err;
    }
    return data;
  }

  async function ensureTemplatesLoaded({ refresh = false } = {}) {
    if (state.templates.length && !refresh) return;
    try {
      const data = await apiManaged("GET", "/api/managed/templates");
      if (Array.isArray(data.templates)) state.templates = data.templates;
      if (Array.isArray(data.available_kinds) && data.available_kinds.length) {
        state.availableKinds = data.available_kinds;
      }
      if (Array.isArray(data.available_machines) && data.available_machines.length) {
        state.availableMachines = data.available_machines;
      }
      if (data.default_kind) state.defaultKind = data.default_kind;
      if (typeof data.default_model === "string") state.defaultModel = data.default_model;
      if (data.default_cwd) state.defaultCwd = data.default_cwd;
    } catch {
      if (!state.templates.length) {
        state.templates = [
          {
            id: "coord-dev-verify",
            name_zh: "协调者 + 研发 + 验收",
            name_en: "Coordinator + Builder + Verifier",
            desc_zh: "经典三人协作团队：协调者拆解派发，研发 Agent 实施，验收 Agent 独立测试核查。",
            desc_en: "Standard 3-Agent squad: Coordinator, Builder, and Verifier.",
          },
        ];
      }
    }
    renderKindOptions();
    renderMachineOptions();
  }

  function formatMachineOptionLabel(m) {
    const isZh = state.lang === "zh";
    if (m.local || m.id === "hub") {
      const nm = m.name && m.name !== "hub" ? `hub · ${m.name}` : "hub";
      return `${nm} (${isZh ? "本机" : "local"})`;
    }
    const parts = [];
    if (m.os) parts.push(m.os);
    parts.push(m.online ? (isZh ? "在线" : "online") : (isZh ? "离线" : "offline"));
    return `${m.name || m.id} (${parts.join(" · ")})`;
  }

  function renderMachineOptions() {
    const machines = Array.isArray(state.availableMachines) && state.availableMachines.length
      ? state.availableMachines
      : [{ id: "hub", name: "hub", local: true, online: true, os: "" }];

    const csSel = $("cs-machine");
    if (csSel) {
      const prev = csSel.value || "";
      csSel.innerHTML = "";
      for (const m of machines) {
        const opt = document.createElement("option");
        opt.value = (m.local || m.id === "hub") ? "" : (m.name || m.id);
        opt.textContent = formatMachineOptionLabel(m);
        if (!m.online && !m.local) opt.disabled = true;
        if (opt.value === prev) opt.selected = true;
        csSel.appendChild(opt);
      }
    }

    const mmSel = $("mm-add-machine");
    if (mmSel) {
      const prev = mmSel.value || "";
      mmSel.innerHTML = "";
      const inheritOpt = document.createElement("option");
      inheritOpt.value = "";
      inheritOpt.textContent = state.lang === "zh" ? "跟随蜂群默认" : "Inherit swarm default";
      mmSel.appendChild(inheritOpt);
      for (const m of machines) {
        const opt = document.createElement("option");
        opt.value = (m.local || m.id === "hub") ? "hub" : (m.name || m.id);
        opt.textContent = formatMachineOptionLabel(m);
        if (!m.online && !m.local) opt.disabled = true;
        if (opt.value === prev) opt.selected = true;
        mmSel.appendChild(opt);
      }
    }
  }

  function syncCreateCwdForMachine() {
    const machEl = $("cs-machine");
    const cwdEl = $("cs-cwd");
    if (!machEl || !cwdEl) return;
    const isRemote = Boolean((machEl.value || "").trim());
    if (isRemote) {
      if (cwdEl.value.trim() === (state.defaultCwd || "").trim()) {
        cwdEl.value = "";
      }
      cwdEl.placeholder = tr().csCwdRemotePlaceholder;
    } else {
      if (!cwdEl.value.trim() && state.defaultCwd) {
        cwdEl.value = state.defaultCwd;
      }
      cwdEl.placeholder = "/path/to/repo";
    }
  }

  function renderKindOptions() {
    const kinds = Array.isArray(state.availableKinds) && state.availableKinds.length
      ? state.availableKinds
      : [
          { id: "claude", label: "claude" },
          { id: "codex", label: "codex" },
          { id: "antigravity", label: "antigravity" },
        ];

    const csSel = $("cs-kind");
    if (csSel) {
      const prev = csSel.value || state.defaultKind || "claude";
      csSel.innerHTML = "";
      for (const k of kinds) {
        const opt = document.createElement("option");
        opt.value = k.id;
        opt.textContent = k.label || k.id;
        if (k.id === prev) opt.selected = true;
        csSel.appendChild(opt);
      }
    }

    const mmSel = $("mm-add-kind");
    if (mmSel) {
      const prev = mmSel.value || "";
      mmSel.innerHTML = "";
      const inheritOpt = document.createElement("option");
      inheritOpt.value = "";
      inheritOpt.textContent = state.lang === "zh" ? "跟随蜂群默认" : "Inherit swarm default";
      mmSel.appendChild(inheritOpt);
      for (const k of kinds) {
        const opt = document.createElement("option");
        opt.value = k.id;
        opt.textContent = k.label || k.id;
        if (k.id === prev) opt.selected = true;
        mmSel.appendChild(opt);
      }
    }
  }

  function renderTemplateOptions() {
    const sel = $("cs-template");
    const descEl = $("cs-tpl-desc");
    if (!sel) return;
    const prev = sel.value;
    sel.innerHTML = "";
    for (const tpl of state.templates) {
      const opt = document.createElement("option");
      opt.value = tpl.id;
      opt.textContent = state.lang === "zh" ? (tpl.name_zh || tpl.id) : (tpl.name_en || tpl.id);
      if (prev && tpl.id === prev) opt.selected = true;
      sel.appendChild(opt);
    }
    const cur = state.templates.find((x) => x.id === sel.value) || state.templates[0];
    if (descEl && cur) {
      descEl.textContent = state.lang === "zh" ? (cur.desc_zh || "") : (cur.desc_en || "");
    }
  }

  async function openCreateModal() {
    await ensureTemplatesLoaded({ refresh: true });
    state.createModalOpen = true;
    renderTemplateOptions();
    renderKindOptions();
    renderMachineOptions();
    const kindEl = $("cs-kind");
    const modelEl = $("cs-model");
    const cwdEl = $("cs-cwd");
    if (kindEl && state.defaultKind) kindEl.value = state.defaultKind;
    if (modelEl && !modelEl.value && state.defaultModel) modelEl.value = state.defaultModel;
    if (cwdEl && !cwdEl.value && state.defaultCwd) cwdEl.value = state.defaultCwd;
    syncCreateCwdForMachine();
    $("create-modal-backdrop").classList.remove("hidden");
    $("create-swarm-modal").classList.remove("hidden");
    const titleEl = $("cs-title");
    if (titleEl) setTimeout(() => titleEl.focus(), 30);
  }

  function closeCreateModal() {
    state.createModalOpen = false;
    $("create-modal-backdrop").classList.add("hidden");
    $("create-swarm-modal").classList.add("hidden");
  }

  function currentHubWebOrigin() {
    try {
      if (PREFIX && window.location && /^https?:$/i.test(window.location.protocol) && window.location.origin) {
        return window.location.origin;
      }
    } catch {}
    return "";
  }

  async function submitCreateSwarm(e) {
    e.preventDefault();
    const btn = $("cs-submit");
    const title = ($("cs-title").value || "").trim();
    const goal = ($("cs-goal").value || "").trim();
    const template = ($("cs-template").value || "coord-dev-verify").trim();
    const default_kind = ($("cs-kind").value || "claude").trim();
    const default_model = ($("cs-model").value || "").trim();
    const default_machine = ($("cs-machine")?.value || "").trim();
    let cwd = ($("cs-cwd").value || "").trim();
    if (default_machine && cwd === (state.defaultCwd || "").trim()) {
      cwd = "";
    }
    const auto_start = Boolean($("cs-autostart").checked);
    if (!title) return;
    if (btn) btn.disabled = true;
    try {
      const payload = {
        title,
        goal,
        template,
        default_kind,
        default_model,
        default_machine,
        cwd,
        auto_start,
      };
      const webBase = currentHubWebOrigin();
      if (webBase) payload.web_base_url = webBase;
      const res = await apiManaged("POST", "/api/managed/swarms", payload);
      closeCreateModal();
      $("cs-title").value = "";
      $("cs-goal").value = "";
      state.selectedId = res.id;
      if (state.modeFilter !== "all" && state.modeFilter !== "managed") {
        state.modeFilter = "managed";
      }
      updateUrlParam(res.id, { clearTopic: true });
      await fetchSwarms(true);
      showToast(tr().createdToast(title));
    } catch (err) {
      showToast(String(err.message || err));
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function refreshManagedDetail(slug) {
    if (!slug) {
      state.managedDetail = null;
      return;
    }
    try {
      const data = await apiManaged("GET", `/api/managed/swarms/${encodeURIComponent(slug)}`);
      const cur = activeSwarm();
      if (cur && managedSlugOf(cur) === slug) {
        state.managedDetail = data;
        renderComposerMentions(data);
        if (state.managedDrawerOpen) renderManagedMembersDrawer();
      }
    } catch {}
  }

  function insertMentionIntoComposer(token) {
    const input = $("composer-input");
    if (!input) return;
    const mention = `@${token} `;
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? input.value.length;
    input.value = input.value.slice(0, start) + mention + input.value.slice(end);
    input.focus();
    const pos = start + mention.length;
    input.setSelectionRange(pos, pos);
  }

  function renderComposerMentions(detail) {
    const box = $("composer-mentions");
    if (!box) return;
    box.innerHTML = "";
    const members = detail && detail.members && typeof detail.members === "object" ? detail.members : {};
    const names = Object.keys(members).filter((n) => members[n] && !members[n].killed);
    if (!names.length) names.push("coordinator");
    for (const name of [...names, "all"]) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "mention-chip";
      chip.textContent = `@${name}`;
      chip.addEventListener("click", () => insertMentionIntoComposer(name));
      box.appendChild(chip);
    }
  }

  async function submitComposerPost() {
    if (state.posting) return;
    const s = activeSwarm();
    const slug = managedSlugOf(s);
    if (!slug || s.managed_status === "archived") return;
    const input = $("composer-input");
    const btn = $("composer-send");
    const text = (input.value || "").trim();
    if (!text) return;
    state.posting = true;
    if (btn) btn.disabled = true;
    try {
      const res = await apiManaged("POST", `/api/managed/swarms/${encodeURIComponent(slug)}/board`, {
        agent: "collie-router",
        text,
        trigger_wake: true,
      });
      input.value = "";
      const woken = (res.wake && Array.isArray(res.wake.scheduled)) ? res.wake.scheduled : [];
      showToast(tr().postedToast(res.message?.seq ?? "?", woken));
      await fetchSwarms(true);
      refreshManagedDetail(slug);
    } catch (err) {
      showToast(String(err.message || err));
    } finally {
      state.posting = false;
      if (btn) btn.disabled = false;
    }
  }

  function closeManagedMembersDrawer() {
    if (!state.managedDrawerOpen) return;
    state.managedDrawerOpen = false;
    $("managed-members-drawer").classList.remove("open");
    $("managed-members-drawer").classList.add("hidden");
    $("managed-members-backdrop").classList.remove("open");
    $("managed-members-backdrop").classList.add("hidden");
  }

  async function openManagedMembersDrawer() {
    const s = activeSwarm();
    const slug = managedSlugOf(s);
    if (!slug) return;
    closeMemberDrawer();
    state.managedDrawerOpen = true;
    const drawer = $("managed-members-drawer");
    const backdrop = $("managed-members-backdrop");
    backdrop.classList.remove("hidden");
    drawer.classList.remove("hidden");
    requestAnimationFrame(() => {
      if (!state.managedDrawerOpen) return;
      backdrop.classList.add("open");
      drawer.classList.add("open");
    });
    await ensureTemplatesLoaded({ refresh: true });
    renderKindOptions();
    renderMachineOptions();
    await refreshManagedDetail(slug);
    renderManagedMembersDrawer();
  }

  function renderManagedMembersDrawer() {
    const t = tr();
    const data = state.managedDetail;
    const listEl = $("mm-list");
    const addForm = $("mm-add-form");
    const cntEl = $("mm-count");
    if (!listEl) return;
    listEl.innerHTML = "";
    if (!data || !data.members) {
      const loading = document.createElement("div");
      loading.className = "md-state";
      loading.textContent = t.drawerLoadingBody;
      listEl.appendChild(loading);
      return;
    }
    const slug = data.meta?.slug || "";
    const archived = data.meta?.status === "archived";
    const entries = Object.entries(data.members).filter(([, v]) => v && typeof v === "object");
    if (cntEl) cntEl.textContent = String(entries.length);
    if (addForm) addForm.classList.toggle("hidden", archived);

    if (archived) {
      const note = document.createElement("div");
      note.className = "md-card";
      note.textContent = t.mmArchivedNote;
      listEl.appendChild(note);
    }

    for (const [name, m] of entries) {
      const status = m.killed ? "killed" : (m.state || "waiting");
      const card = document.createElement("div");
      card.className = "mm-card";

      const head = document.createElement("div");
      head.className = "mm-card-head";
      const left = document.createElement("div");
      left.className = "mm-card-left";
      const dot = document.createElement("span");
      const dotCls = status === "working" ? "active" : status === "waiting" ? "waiting" : status === "hibernated" ? "hibernated" : status === "failed" ? "failed" : "done";
      dot.className = `st-dot st-${dotCls}`;
      const nm = document.createElement("span");
      nm.className = "mm-agent-name";
      nm.textContent = `@${name}`;
      const dispRole = m.swarm_role || m.role || "worker";
      const roleB = document.createElement("span");
      roleB.className = `md-badge${dispRole === "coordinator" ? " role-coordinator" : ""}`;
      roleB.textContent = dispRole;
      const stB = document.createElement("span");
      stB.className = `md-badge st-${status}`;
      stB.textContent = t.memberStatus[status] || status;
      left.append(dot, nm, roleB, stB);
      head.appendChild(left);
      card.appendChild(head);

      const metaRow = document.createElement("div");
      metaRow.className = "mm-card-meta";
      if (m.model) {
        const mc = document.createElement("span");
        mc.textContent = m.model;
        metaRow.appendChild(mc);
      }
      if (m.machine && (!m.model || !m.model.includes(m.machine))) {
        const machC = document.createElement("span");
        machC.textContent = `@${m.machine}`;
        metaRow.appendChild(machC);
      }
      if (m.collie_worker) {
        const wc = document.createElement("span");
        wc.textContent = `Collie: ${m.collie_worker}`;
        metaRow.appendChild(wc);
      }
      card.appendChild(metaRow);

      if (m.brief) {
        const br = document.createElement("div");
        br.className = "mm-brief";
        br.textContent = m.brief;
        card.appendChild(br);
      }
      if (m.last_error) {
        const er = document.createElement("div");
        er.className = "mm-err";
        er.textContent = m.last_error;
        card.appendChild(er);
      }

      if (!archived && !m.killed) {
        const acts = document.createElement("div");
        acts.className = "mm-card-actions";

        const wakeBtn = document.createElement("button");
        wakeBtn.type = "button";
        wakeBtn.className = "action-btn sm primary";
        wakeBtn.textContent = t.mmWake;
        wakeBtn.addEventListener("click", async () => {
          wakeBtn.disabled = true;
          try {
            await apiManaged("POST", `/api/managed/swarms/${encodeURIComponent(slug)}/members/${encodeURIComponent(name)}/wake`, {});
            showToast(tr().wokeToast(name));
            await fetchSwarms(true);
            await refreshManagedDetail(slug);
          } catch (err) {
            showToast(String(err.message || err));
          } finally {
            wakeBtn.disabled = false;
          }
        });
        acts.appendChild(wakeBtn);

        const stopBtn = document.createElement("button");
        stopBtn.type = "button";
        stopBtn.className = "action-btn sm";
        stopBtn.textContent = t.mmStop;
        stopBtn.addEventListener("click", async () => {
          stopBtn.disabled = true;
          try {
            await apiManaged("POST", `/api/managed/swarms/${encodeURIComponent(slug)}/members/${encodeURIComponent(name)}/stop`, { kill: false });
            showToast(tr().stoppedToast(name));
            await fetchSwarms(true);
            await refreshManagedDetail(slug);
          } catch (err) {
            showToast(String(err.message || err));
            await fetchSwarms(true);
            await refreshManagedDetail(slug);
          } finally {
            stopBtn.disabled = false;
          }
        });
        acts.appendChild(stopBtn);

        if (name !== "coordinator") {
          const killBtn = document.createElement("button");
          killBtn.type = "button";
          killBtn.className = "action-btn sm danger";
          killBtn.textContent = t.mmKill;
          killBtn.addEventListener("click", async () => {
            if (!window.confirm(tr().confirmKillAgent(name))) return;
            killBtn.disabled = true;
            try {
              await apiManaged("DELETE", `/api/managed/swarms/${encodeURIComponent(slug)}/members/${encodeURIComponent(name)}`);
              showToast(tr().killedToast(name));
              await fetchSwarms(true);
              await refreshManagedDetail(slug);
            } catch (err) {
              showToast(String(err.message || err));
              await fetchSwarms(true);
              await refreshManagedDetail(slug);
            } finally {
              killBtn.disabled = false;
            }
          });
          acts.appendChild(killBtn);
        }

        card.appendChild(acts);
      }

      listEl.appendChild(card);
    }
  }

  async function submitAddAgent(e) {
    e.preventDefault();
    const s = activeSwarm();
    const slug = managedSlugOf(s);
    if (!slug) return;
    const btn = $("mm-add-submit");
    const name = ($("mm-add-name").value || "").trim().toLowerCase();
    const role = ($("mm-add-role").value || "worker").trim();
    const kind = ($("mm-add-kind").value || "").trim();
    const model = ($("mm-add-model").value || "").trim();
    const machine = ($("mm-add-machine")?.value || "").trim();
    const cwd = ($("mm-add-cwd")?.value || "").trim();
    const brief = ($("mm-add-brief").value || "").trim();
    const auto_start = Boolean($("mm-add-autostart").checked);
    if (!name) return;
    if (btn) btn.disabled = true;
    try {
      await apiManaged("POST", `/api/managed/swarms/${encodeURIComponent(slug)}/members`, {
        name,
        role,
        kind,
        model,
        machine,
        cwd,
        brief,
        auto_start,
      });
      $("mm-add-name").value = "";
      $("mm-add-brief").value = "";
      $("mm-add-model").value = "";
      if ($("mm-add-cwd")) $("mm-add-cwd").value = "";
      showToast(tr().addedAgentToast(name));
      await fetchSwarms(true);
      await refreshManagedDetail(slug);
    } catch (err) {
      showToast(String(err.message || err));
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function handleCloseSwarm() {
    const s = activeSwarm();
    const slug = managedSlugOf(s);
    if (!slug || s.managed_status === "archived") return;
    if (!window.confirm(tr().confirmCloseSwarm(s.title))) return;
    const btn = $("btn-close-swarm");
    if (btn) btn.disabled = true;
    try {
      const closePayload = {
        by: "collie-router",
        stop_agents: true,
      };
      const webBase = currentHubWebOrigin();
      if (webBase) closePayload.web_base_url = webBase;
      await apiManaged("POST", `/api/managed/swarms/${encodeURIComponent(slug)}/close`, closePayload);
      showToast(tr().closedToast(s.title));
      await fetchSwarms(true);
      await refreshManagedDetail(slug);
    } catch (err) {
      showToast(String(err.message || err));
      await fetchSwarms(true);
      await refreshManagedDetail(slug);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function updateManagedControls(active) {
    const t = tr();
    const isManaged = Boolean(active && sourceTypeOf(active) === "managed");
    const isArchived = Boolean(isManaged && active.managed_status === "archived");
    const membersBtn = $("btn-manage-members");
    const closeBtn = $("btn-close-swarm");
    const composer = $("board-composer");
    const roPill = $("readonly-pill");

    // Strictly hide ALL write controls on native / projection views
    if (membersBtn) membersBtn.classList.toggle("hidden", !isManaged);
    if (closeBtn) closeBtn.classList.toggle("hidden", !isManaged || isArchived);
    if (composer) composer.classList.toggle("hidden", !isManaged || isArchived);

    if (roPill) {
      roPill.classList.remove("is-managed", "is-archived");
      if (isManaged && isArchived) {
        roPill.textContent = t.managedArchivedPill;
        roPill.title = t.managedArchivedTitle;
        roPill.classList.add("is-archived");
      } else if (isManaged) {
        roPill.textContent = t.managedLivePill;
        roPill.title = t.managedLiveTitle;
        roPill.classList.add("is-managed");
      } else {
        roPill.textContent = t.readonly;
        roPill.title = t.readonlyTitle;
      }
    }

    if (!isManaged) {
      closeManagedMembersDrawer();
      state.managedDetail = null;
    } else {
      const slug = managedSlugOf(active);
      if (slug && (!state.managedDetail || state.managedDetail.meta?.slug !== slug)) {
        refreshManagedDetail(slug);
      }
    }
  }

  function selectSwarm(id) {
    if (!id || !state.swarms.some((s) => s.id === id)) return;
    if (state.selectedId !== id) {
      closeMemberDrawer();
      closeManagedMembersDrawer();
    }
    state.topicMatchPending = false;
    state.selectedId = id;
    updateUrlParam(id, { clearTopic: true });
    render();
  }

  function renderModeFilter() {
    const managedCount = state.swarms.filter((s) => sourceTypeOf(s) === "managed").length;
    const nativeCount = state.swarms.filter((s) => sourceTypeOf(s) === "native").length;
    const projCount = state.swarms.filter((s) => sourceTypeOf(s) === "collie_projection").length;
    $("cnt-all").textContent = String(state.swarms.length);
    const mcEl = $("cnt-managed");
    if (mcEl) mcEl.textContent = String(managedCount);
    $("cnt-native").textContent = String(nativeCount);
    $("cnt-proj").textContent = String(projCount);

    document.querySelectorAll("#mode-filter .mode-btn").forEach((btn) => {
      const mode = btn.dataset.mode;
      btn.classList.toggle("active", mode === state.modeFilter);
      btn.disabled = (mode === "managed" && managedCount === 0)
        || (mode === "native" && nativeCount === 0)
        || (mode === "collie_projection" && projCount === 0);
    });
  }

  function renderSelectOptions(list, activeId) {
    const sel = $("swarm-select");
    sel.innerHTML = "";
    const managed = list.filter((s) => sourceTypeOf(s) === "managed");
    const natives = list.filter((s) => sourceTypeOf(s) === "native");
    const projs = list.filter((s) => sourceTypeOf(s) === "collie_projection");

    const appendGroup = (label, items) => {
      if (!items.length) return;
      const grp = document.createElement("optgroup");
      grp.label = `${label} (${items.length})`;
      for (const s of items) {
        const opt = document.createElement("option");
        opt.value = s.id;
        opt.textContent = optionLabel(s);
        if (s.id === activeId) opt.selected = true;
        grp.appendChild(opt);
      }
      sel.appendChild(grp);
    };

    const t = tr();
    appendGroup(t.grpManaged, managed);
    appendGroup(t.grpNative, natives);
    appendGroup(t.grpProj, projs);
  }

  function render() {
    $("loading-view").classList.add("hidden");
    const topbar = document.querySelector(".topbar");
    const switcher = $("switcher-wrap");
    const empty = $("empty-view");

    if (!state.swarms.length) {
      if (topbar) topbar.classList.add("no-swarms");
      switcher.classList.add("hidden");
      empty.classList.remove("hidden");
      updateManagedControls(null);
      loadNativeFrame("");
      const rootsEl = $("empty-roots");
      rootsEl.innerHTML = "";
      for (const r of state.roots) {
        const tag = document.createElement("span");
        tag.className = "root-tag";
        tag.textContent = `${r.name}/brain ${r.exists ? "✓" : "—"}`;
        tag.title = r.path;
        rootsEl.appendChild(tag);
      }
      return;
    }

    if (topbar) topbar.classList.remove("no-swarms");
    empty.classList.add("hidden");
    switcher.classList.remove("hidden");
    renderModeFilter();

    let visible = filteredSwarms();
    if (!visible.length) {
      state.modeFilter = "all";
      renderModeFilter();
      visible = state.swarms;
    }

    const requested = !state.selectedId ? initialRequestedId() : "";
    const requestedHit = requested ? findSwarmByRef(requested) : null;
    if (requestedHit) {
      state.selectedId = requestedHit.id;
      if (!visible.some((s) => s.id === requestedHit.id)) {
        state.modeFilter = "all";
        renderModeFilter();
        visible = state.swarms;
      }
    } else if (!state.selectedId || !visible.some((s) => s.id === state.selectedId)) {
      state.selectedId = visible[0].id;
    }

    const t = tr();
    const active = visible.find((s) => s.id === state.selectedId) || visible[0];
    const dot = $("active-dot");
    dot.className = `st-dot st-${active.status}`;
    dot.title = t.status[active.status] || active.status;

    const src = sourceTypeOf(active);
    const badgeInfo = t.source[src] || t.source.native;
    const badgeEl = $("active-source-badge");
    badgeEl.textContent = badgeInfo.label;
    badgeEl.title = badgeInfo.title;
    badgeEl.className = `source-badge src-${src}`;

    renderSelectOptions(visible, active.id);
    const selEl = $("swarm-select");
    if (selEl) selEl.title = optionLabel(active);
    renderPills(visible);
    renderMeta(active);
    updateManagedControls(active);
    loadNativeFrame(active.id);
  }

  function applyDiscovery(data) {
    if (!data || !Array.isArray(data.swarms)) return;
    state.swarms = data.swarms;
    state.roots = Array.isArray(data.roots) ? data.roots : [];
    state.loaded = true;
    if (state.requestedSwarmId) {
      if (focusSwarmById(state.requestedSwarmId, { preferredSource: state.requestedSource, clearTopic: false })) {
        return;
      }
    }
    if (state.topicMatchPending) {
      const tm = data.topic_match && typeof data.topic_match === "object" ? data.topic_match : null;
      const matchedId = (tm && tm.matched_id && state.swarms.some((s) => s.id === tm.matched_id))
        ? tm.matched_id
        : matchSwarmForTopic(state.swarms, state.requestedTopicId, state.requestedTopic);
      if (matchedId) {
        state.selectedId = matchedId;
        state.modeFilter = "all";
        state.topicMatchPending = false;
        updateUrlParam(matchedId);
      } else if (tm) {
        state.topicMatchPending = false;
        const label = tm.resolved_topic || state.requestedTopic || state.requestedTopicId;
        if (label) showToast(tr().topicEmptyToast(label));
      }
    }
    render();
  }

  async function fetchSwarms(force = false) {
    try {
      const params = new URLSearchParams();
      if (force) params.set("refresh", "1");
      if (state.topicMatchPending) {
        if (state.requestedTopicId) params.set("topic_id", state.requestedTopicId);
        if (state.requestedTopic) params.set("topic", state.requestedTopic);
      }
      const qs = params.toString();
      const hdrs = {};
      const webBase = currentHubWebOrigin();
      if (webBase) hdrs["X-Collie-Web-Origin"] = webBase;
      if (UI_TOKEN) hdrs["X-Swarm-UI-Token"] = UI_TOKEN;
      const res = await fetch(`/api/swarms${qs ? "?" + qs : ""}`, { cache: "no-store", headers: hdrs });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      applyDiscovery(data);
    } catch (err) {
      if (!state.loaded) {
        $("loading-view").querySelector(".state-title").textContent = tr().connectErrTitle;
        $("loading-view").querySelector(".state-sub").textContent = String(err.message || err);
      }
    }
  }

  function disconnectSSE() {
    if (state.es) {
      try {
        state.es.close();
      } catch {}
      state.es = null;
    }
  }

  function connectSSE() {
    if (typeof window.EventSource !== "function") return;
    if (document.visibilityState === "hidden") return;
    if (state.es) return;
    const pill = $("sse-pill");
    const txt = $("sse-text");
    try {
      const es = new EventSource("/api/events");
      state.es = es;
      es.addEventListener("open", () => {
        state.sseOffline = false;
        pill.classList.remove("offline");
        txt.textContent = tr().sseLive;
      });
      es.addEventListener("swarms", (evt) => {
        state.sseOffline = false;
        pill.classList.remove("offline");
        txt.textContent = tr().sseLive;
        try {
          applyDiscovery(JSON.parse(evt.data));
        } catch {}
      });
      es.addEventListener("error", () => {
        state.sseOffline = true;
        pill.classList.add("offline");
        txt.textContent = tr().sseReconnecting;
      });
    } catch {}
  }

  function wireEvents() {
    if (window.self === window.top) {
      const homeBtn = $("btn-home");
      homeBtn.classList.remove("hidden");
      homeBtn.addEventListener("click", () => {
        window.location.assign("/");
      });
    }

    $("swarm-select").addEventListener("change", (e) => {
      selectSwarm(e.target.value);
    });

    document.querySelectorAll("#mode-filter .mode-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const mode = btn.dataset.mode || "all";
        if (state.modeFilter === mode) return;
        state.modeFilter = mode;
        const nextList = filteredSwarms();
        if (nextList.length && !nextList.some((s) => s.id === state.selectedId)) {
          state.selectedId = nextList[0].id;
          updateUrlParam(state.selectedId);
        }
        render();
      });
    });

    $("btn-refresh").addEventListener("click", () => {
      fetchSwarms(true);
      showToast(tr().refreshedToast);
    });

    const langBtn = $("btn-lang");
    if (langBtn) {
      langBtn.addEventListener("click", () => {
        setLang(state.lang === "zh" ? "en" : "zh", { persist: true, toast: true });
      });
    }

    $("md-close").addEventListener("click", () => closeMemberDrawer());
    $("member-drawer-backdrop").addEventListener("click", () => closeMemberDrawer());
    $("md-refresh").addEventListener("click", () => {
      if (state.drawerOpen && state.drawerConvId) {
        openMemberDrawer(state.drawerConvId);
      }
    });

    // Managed Swarm interactive controls
    const bindClick = (id, fn) => { const el = $(id); if (el) el.addEventListener("click", fn); };
    bindClick("btn-create-swarm", () => openCreateModal());
    bindClick("btn-empty-create", () => openCreateModal());
    bindClick("cs-close", () => closeCreateModal());
    bindClick("cs-cancel", () => closeCreateModal());
    bindClick("create-modal-backdrop", () => closeCreateModal());
    const csTpl = $("cs-template");
    if (csTpl) csTpl.addEventListener("change", () => renderTemplateOptions());
    const csMach = $("cs-machine");
    if (csMach) csMach.addEventListener("change", () => syncCreateCwdForMachine());
    const csForm = $("create-swarm-form");
    if (csForm) csForm.addEventListener("submit", submitCreateSwarm);

    bindClick("btn-manage-members", () => openManagedMembersDrawer());
    bindClick("btn-close-swarm", () => handleCloseSwarm());
    bindClick("mm-close", () => closeManagedMembersDrawer());
    bindClick("managed-members-backdrop", () => closeManagedMembersDrawer());
    bindClick("mm-sync", async () => {
      const s = activeSwarm();
      const slug = managedSlugOf(s);
      if (!slug) return;
      try {
        await apiManaged("POST", `/api/managed/swarms/${encodeURIComponent(slug)}/sync`, {});
        showToast(tr().syncedToast);
        await fetchSwarms(true);
        await refreshManagedDetail(slug);
      } catch (err) {
        showToast(String(err.message || err));
      }
    });
    const mmAddForm = $("mm-add-form");
    if (mmAddForm) mmAddForm.addEventListener("submit", submitAddAgent);

    bindClick("composer-send", () => submitComposerPost());
    const compInput = $("composer-input");
    if (compInput) {
      compInput.addEventListener("keydown", (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
          e.preventDefault();
          submitComposerPost();
        }
      });
    }

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        if (state.createModalOpen) {
          e.preventDefault();
          closeCreateModal();
        } else if (state.managedDrawerOpen) {
          e.preventDefault();
          closeManagedMembersDrawer();
        } else if (state.drawerOpen) {
          e.preventDefault();
          closeMemberDrawer();
        }
      }
    });

    $("swarm-frame").addEventListener("load", () => {
      pushThemeToFrame();
      pushLangToFrame();
    });

    window.addEventListener("message", (e) => {
      const msg = e.data;
      if (!msg || typeof msg !== "object") return;
      if (window.self !== window.top && e.source === window.parent && e.origin === window.location.origin) {
        if (msg.type === "collie-aux-context") {
          const scope = String(msg.scope || "").trim().toLowerCase();
          const swarmTarget = String(msg.swarm || msg.session || "").trim();
          const auxSource = normalizeSourceFilter(msg.aux_query?.source || msg.source || (scope === "worker" ? "native" : ""));
          if (msg.lang === "zh" || msg.lang === "en") {
            setLang(msg.lang, { persist: false, toast: false });
          }
          if (scope === "worker" || swarmTarget) {
            state.topicMatchPending = false;
            state.requestedSwarmId = swarmTarget;
            state.requestedSource = auxSource;
            if (swarmTarget && focusSwarmById(swarmTarget, { preferredSource: auxSource, clearTopic: true })) {
              return;
            }
            if (swarmTarget) {
              updateUrlParam(swarmTarget, { clearTopic: true });
              fetchSwarms(true);
              return;
            }
          }
          const tid = String(msg.topic_id || "").trim();
          const tname = String(msg.topic || "").trim();
          state.requestedSwarmId = "";
          state.requestedSource = "";
          state.requestedTopicId = tid;
          state.requestedTopic = tname;
          state.topicMatchPending = Boolean(tid || tname);
          updateTopicUrlParams(tid, tname);
          if (state.topicMatchPending) {
            const localHit = matchSwarmForTopic(state.swarms, tid, tname);
            if (localHit) {
              if (state.selectedId !== localHit) closeMemberDrawer();
              state.selectedId = localHit;
              state.modeFilter = "all";
              state.topicMatchPending = false;
              updateUrlParam(localHit);
              render();
              return;
            }
            fetchSwarms(false);
          }
          return;
        }
      }
      const frame = $("swarm-frame");
      if (!frame || e.source !== frame.contentWindow) return;
      if (msg.type === "open-external" && typeof msg.payload?.url === "string") {
        const u = msg.payload.url;
        if (u.startsWith("https://") || u.startsWith("http://")) {
          window.open(u, "_blank", "noopener,noreferrer");
        }
      } else if (msg.type === "toggle-conversation") {
        const convId = String(msg.payload?.conversationId || "").trim();
        if (convId) {
          openMemberDrawer(convId);
        }
      } else if (msg.type === "toggle-aux-pane") {
        showToast(tr().noFileOpenToast);
      }
    });

    window.addEventListener("storage", (e) => {
      if (e.key === "collie.theme") resolveTheme();
      if (e.key === LANG_STORAGE_KEY && (e.newValue === "zh" || e.newValue === "en")) {
        setLang(e.newValue, { persist: false, toast: false });
      }
    });
    if (darkMQ && typeof darkMQ.addEventListener === "function") {
      darkMQ.addEventListener("change", resolveTheme);
    }
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        disconnectSSE();
      } else {
        fetchSwarms(false);
        connectSSE();
      }
    });
    window.addEventListener("pagehide", disconnectSSE);
    window.addEventListener("beforeunload", disconnectSSE);
  }

  state.lang = resolveInitialLang();
  initRequestedContextFromUrl();
  resolveTheme();
  applyShellStaticCopy();
  wireEvents();
  if (window.self !== window.top) {
    document.documentElement.classList.add("is-embedded");
    try {
      window.parent.postMessage({ type: "collie-aux-ready" }, window.location.origin);
    } catch {}
  }
  fetchSwarms(false);
  connectSSE();
})();

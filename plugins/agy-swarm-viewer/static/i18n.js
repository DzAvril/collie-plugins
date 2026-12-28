(() => {
  const STORAGE_KEY = "agySwarmViewer.lang";

  const ZH_HIVE_UI = {
    team: "团队",
    lead: "协调者",
    blocked: "已阻塞",
    running: "运行中",
    planned: "下一步计划",
    done: "已完成",
    more: "+{n} 更多",
    goal: "目标",
    threads: "任务线",
    now: "当前",
    progress: "进度",
    compare: "与当前对比",
    expand: "打开完整时间线",
    none_blocked: "无阻塞项",
    needs: "需要你确认",
    waiting: "等待 @coordinator",
    stuck: "已卡住",
    none_waiting: "无等待项",
    none_stuck: "无卡住项",
    none_needs: "无需你处理",
    none_running: "无运行中任务",
    none_planned: "无待办计划",
  };

  const EXACT_ZH = {
    "Overview": "概览",
    "Board": "讨论板",
    "Members": "成员",
    "Graph": "关系图",
    "Raw": "原始数据",
    "Live": "实时",
    "Paused": "已暂停",
    "Offline": "离线",
    "Search": "搜索",
    "Search members": "搜索成员",
    "Search posts": "搜索消息",
    "Filters": "筛选",
    "From anyone": "全部发言者",
    "To anyone": "全部接收者",
    "All channels": "全部频道",
    "Follow": "跟随最新",
    "Latest": "回到底部",
    "Clear filters": "清除筛选",
    "Show more": "展开更多",
    "Show less": "收起",
    "Show earlier posts": "加载更早消息",
    "New": "新消息",
    "Coordinator": "协调者",
    "Coordinator · Working": "协调者 · 工作中",
    "Active": "活跃中",
    "Standing by": "待命中",
    "Team": "团队",
    "The team": "团队",
    "Retired": "已退役",
    "Working": "工作中",
    "Waiting": "等待中",
    "Resting": "待命中",
    "Done": "已完成",
    "Stuck": "已卡住",
    "Error": "异常",
    "Not started": "未开始",
    "Stopped": "已停止",
    "Blocked": "已阻塞",
    "In progress": "进行中",
    "In review": "待复核",
    "Moving": "推进中",
    "No tasks completed yet.": "尚无已完成任务",
    "Running": "运行中",
    "Planned next": "下一步计划",
    "Up next": "待执行",
    "Goal": "目标",
    "Threads": "任务线",
    "Progress": "进度",
    "Now": "当前",
    "Needs you": "需要你确认",
    "Waiting on @coordinator": "等待 @coordinator",
    "Nothing blocked": "无阻塞项",
    "Nothing waiting": "无等待项",
    "Nothing stuck": "无卡住项",
    "Nothing needs you": "无需你处理",
    "Nothing running": "无运行中任务",
    "Nothing planned": "无待办计划",
    "Hive": "蜂巢图",
    "Mentions": "提及图",
    "Hide inactive": "隐藏非活跃",
    "Expand @all": "展开 @all",
    "Even pacing": "匀速回放",
    "Real-time gaps": "按真实间隔",
    "Export GIF": "导出 GIF",
    "@mention, width = count": "@提及（线宽=次数）",
    "via @all": "通过 @all",
    "posted with no mention": "无 @提及发言",
    "@all posts, drawn by Expand @all": "@all 广播（勾选展开显示）",
    "Tasks done": "已完成任务",
    "Message just sent": "刚发送消息",
    "Waiting on": "等待对象",
    "Looking for this conversation's swarm…": "正在加载蜂群视图…",
    "No swarm in this conversation": "当前会话暂无蜂群",
    "Watching for a swarm": "正在监听蜂群启动",
    "Copy": "复制",
    "Copied": "已复制",
    "Copy to clipboard": "复制到剪贴板",
    "Close": "关闭",
    "Close preview": "关闭预览",
    "Open in new tab": "新标签打开",
    "Right-click image to save, or open in a new tab.": "右键保存图片，或在新标签页打开。",
    "Want this view different? Tell the coordinator.": "想调整此总览视图？请直接告诉协调者。",
    "Open coordinator chat": "查看协调者详情",
    "No one is on this thread yet.": "该任务线暂无成员。",
    "Compare with now": "与当前对比",
    "Hide compare": "退出对比",
    "Open full timeline": "打开完整时间线",
    "Updates automatically": "自动实时更新",
    "Jump to start": "跳到开头",
    "Previous post (←)": "上一条 (←)",
    "Play / pause replay (space)": "播放 / 暂停回放 (空格)",
    "Next post (→)": "下一条 (→)",
    "Show everything and follow live": "显示全部并实时跟随",
    "Hide killed and inactive members from the graph": "在关系图中隐藏已退役和不活跃成员",
    "Draw @all as an edge to every member": "将 @all 绘制为指向全部成员的连线",
    "Export graph replay as an animated GIF": "将关系图回放导出为 GIF 动图",
    "Threads as cells, with each worker where it works": "按任务线绘制蜂巢六边形，显示每个成员位置",
    "Who @mentions whom": "成员 @提及 协作关系图",
    "Replay pacing": "回放节奏",
    "Replay speed": "回放倍速",
    "No posts yet": "暂无发言",
    "No posts match the current filters.": "没有符合当前筛选条件的消息。",
    "overview · from the narrator’s notes": "概览 · 来自叙事者摘要",
    "Narrator’s page": "叙事者视图",
    "Plain view": "简洁视图",
  };

  const PATTERNS_ZH = [
    [/^(\d+)\s+of\s+(\d+)\s+tasks?\s+done$/i, "已完成 $1/$2 项任务"],
    [/^(\d+)\s+of\s+(\d+)\s+done$/i, "已完成 $1/$2"],
    [/^(\d+)\s+in\s+review$/i, "$1 待复核"],
    [/^(\d+)\s+threads?\s+open$/i, "$1 个任务线进行中"],
    [/^(\d+)\s+active$/i, "$1 活跃中"],
    [/^(\d+)\s+posts?\s+over\s+(.+)$/i, "共 $1 条消息 · 跨度 $2"],
    [/^(\d+)\s+of\s+(\d+)\s*·\s*(.+)$/i, "第 $1/$2 条 · $3"],
    [/^Working for @([A-Za-z0-9_.-]+)$/i, "为 @$1 工作中"],
    [/^Waiting on @([A-Za-z0-9_.-]+)$/i, "等待 @$1"],
    [/^(\d+)\s+bees?$/i, "$1 个成员"],
    [/^(\d+)\s+posts?$/i, "$1 条消息"],
    [/^(\d+)\s+threads?$/i, "$1 个任务线"],
    [/^Up next\s*·\s*(\d+)$/i, "待执行 · $1"],
    [/^Show killed\s*\((\d+)\)$/i, "显示已退役 ($1)"],
    [/^Exporting\s+(\d+%)$/i, "导出中 $1"],
    [/^\+(\d+)\s+more$/i, "+$1 更多"],
    [/^Open @([A-Za-z0-9_.-]+)$/i, "查看 @$1 详情"],
  ];

  // Strictly skip user message bodies, raw code/JSON, member names, and topic/thread/task titles
  const SKIP_SELECTOR = [
    ".msg-body",
    ".msg-author",
    ".msg-to",
    "#raw",
    ".raw",
    "pre",
    "code",
    "#swarm-title",
    ".o2-mauth",
    ".o2-mrole",
    ".o2-mnow",
    ".o2-tgoal",
    ".o2-ttitle",
    ".o2-tnow",
    ".o2-gtitle",
    ".o2-gline",
    ".o2-rcap",
    ".o2-wtitle",
    ".o2-wnote",
    ".o2-atitle",
    ".o2-awhy",
    ".hv-nm",
    ".hv-rl",
    ".hv-cht",
    ".hv-rb b",
    ".hv-rb i",
    "#ov-frame",
    "script",
    "style",
  ].join(",");

  const origTextMap = new WeakMap(); // Text node -> { en, zh }
  const origAttrMap = new WeakMap(); // Element -> Map<attr, { en, zh }>

  let currentLang = resolveInitialLang();
  let mutating = false;
  let scheduled = false;

  function normalizeLang(v) {
    return String(v || "").trim().toLowerCase() === "en" ? "en" : "zh";
  }

  function resolveInitialLang() {
    try {
      const qs = new URLSearchParams(window.location.search);
      const qLang = qs.get("lang");
      if (qLang === "zh" || qLang === "en") return qLang;
    } catch {}
    try {
      const stored = localStorage.getItem(STORAGE_KEY);
      if (stored === "zh" || stored === "en") return stored;
    } catch {}
    return "zh";
  }

  function translateString(raw) {
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (Object.prototype.hasOwnProperty.call(EXACT_ZH, trimmed)) {
      const lead = raw.slice(0, raw.indexOf(trimmed));
      const trail = raw.slice(raw.indexOf(trimmed) + trimmed.length);
      return lead + EXACT_ZH[trimmed] + trail;
    }
    for (const [re, rep] of PATTERNS_ZH) {
      if (re.test(trimmed)) {
        const lead = raw.slice(0, raw.indexOf(trimmed));
        const trail = raw.slice(raw.indexOf(trimmed) + trimmed.length);
        return lead + trimmed.replace(re, rep) + trail;
      }
    }
    return null;
  }

  function shouldSkipElement(el) {
    if (!el || el.nodeType !== 1) return true;
    // Allow exact "Coordinator" and "X of Y done" inside SVG honeycomb text elements
    if (el.tagName && el.tagName.toLowerCase() === "text") {
      return false;
    }
    return Boolean(el.closest && el.closest(SKIP_SELECTOR));
  }

  function processTextNode(node, lang) {
    const parent = node.parentElement;
    if (!parent || shouldSkipElement(parent)) return;

    const val = node.nodeValue || "";
    const rec = origTextMap.get(node);

    if (lang === "en") {
      if (rec && val === rec.zh) {
        node.nodeValue = rec.en;
      }
      return;
    }

    // lang === "zh"
    if (rec) {
      if (val === rec.zh) return;
      if (val === rec.en) {
        node.nodeValue = rec.zh;
        return;
      }
    }
    // For SVG .hv-t titles, only translate exact "Coordinator" (never translate thread/worker titles)
    if (parent.classList && parent.classList.contains("hv-t") && val.trim() !== "Coordinator") {
      return;
    }
    const zh = translateString(val);
    if (zh && zh !== val) {
      origTextMap.set(node, { en: val, zh });
      node.nodeValue = zh;
    }
  }

  function processElementAttrs(el, lang) {
    if (!el || el.nodeType !== 1 || shouldSkipElement(el)) return;
    let map = origAttrMap.get(el);
    for (const attr of ["placeholder", "title"]) {
      if (!el.hasAttribute(attr)) continue;
      const val = el.getAttribute(attr) || "";
      const rec = map ? map.get(attr) : null;
      if (lang === "en") {
        if (rec && val === rec.zh) {
          el.setAttribute(attr, rec.en);
        }
        continue;
      }
      if (rec) {
        if (val === rec.zh) continue;
        if (val === rec.en) {
          el.setAttribute(attr, rec.zh);
          continue;
        }
      }
      const zh = translateString(val);
      if (zh && zh !== val) {
        if (!map) {
          map = new Map();
          origAttrMap.set(el, map);
        }
        map.set(attr, { en: val, zh });
        el.setAttribute(attr, zh);
      }
    }
  }

  function applyHiveCopyHook(lang) {
    try {
      if (!window.SwarmHive || typeof window.SwarmHive !== "object") return;
      if (lang === "zh") {
        const prev = window.SwarmHive.viewCopy && typeof window.SwarmHive.viewCopy === "object"
          ? window.SwarmHive.viewCopy
          : {};
        window.SwarmHive.viewCopy = Object.assign({}, prev, { ui: Object.assign({}, ZH_HIVE_UI) });
      } else if (window.SwarmHive.viewCopy && window.SwarmHive.viewCopy.ui) {
        const next = Object.assign({}, window.SwarmHive.viewCopy);
        delete next.ui;
        window.SwarmHive.viewCopy = next;
      }
    } catch {}
  }

  function walkAndApply(root, lang) {
    if (!root) return;
    mutating = true;
    try {
      if (root.nodeType === 1) {
        processElementAttrs(root, lang);
      }
      const walker = document.createTreeWalker(
        root,
        NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
        null
      );
      let n;
      while ((n = walker.nextNode())) {
        if (n.nodeType === 3) {
          processTextNode(n, lang);
        } else if (n.nodeType === 1) {
          processElementAttrs(n, lang);
        }
      }
    } finally {
      mutating = false;
    }
  }

  const EXTERNAL_AUTHOR_RE = /^@?(?:collie[-_]router|human)$/i;

  function normalizeExternalAuthorLabels(root, lang) {
    if (!root || !root.querySelectorAll) return;
    const isZh = lang !== "en";
    mutating = true;
    try {
      // 1. Board & Replay message authors (.msg-author)
      root.querySelectorAll(".msg-author").forEach((el) => {
        const raw = (el.textContent || "").trim();
        if (EXTERNAL_AUTHOR_RE.test(raw)) {
          el.textContent = "Collie Router";
          el.dataset.externalRole = "collie-router";
          if (el.getAttribute("title") === "Not on the roster" || !el.getAttribute("title")) {
            el.setAttribute("title", "Collie Router");
          }
        }
      });

      // 2. Non-roster badge (.msg-note) next to Collie Router / external authors
      root.querySelectorAll(".msg-note").forEach((el) => {
        const cur = (el.textContent || "").trim();
        if (cur === "not on roster" || cur === "主路由" || cur === "Router" || cur === "外部" || cur === "External") {
          const who = el.closest && el.closest(".msg-who");
          const auth = who ? who.querySelector(".msg-author") : null;
          const isRouter = Boolean(
            auth && (auth.dataset.externalRole === "collie-router" || (auth.textContent || "").trim() === "Collie Router")
          );
          const next = isRouter ? (isZh ? "主路由" : "Router") : (isZh ? "外部" : "External");
          if (cur !== next) el.textContent = next;
        }
      });

      // 3. Board "From" filter dropdown (#f-agent option)
      const fAgent = root.querySelector ? root.querySelector("#f-agent") : null;
      if (fAgent) {
        fAgent.querySelectorAll("option").forEach((opt) => {
          const v = (opt.value || "").trim().toLowerCase();
          if (v === "collie-router" || v === "human") {
            const next = isZh ? "来自 Collie Router" : "From Collie Router";
            if (opt.textContent !== next) opt.textContent = next;
          }
        });
      }

      // 4. Mentions Graph outsider SVG node labels (.node-label)
      root.querySelectorAll("text.node-label").forEach((el) => {
        const raw = (el.textContent || "").trim();
        if (EXTERNAL_AUTHOR_RE.test(raw) && raw !== "Collie Router") {
          el.textContent = "Collie Router";
        }
      });
    } finally {
      mutating = false;
    }
  }

  function setLang(lang) {
    const next = normalizeLang(lang);
    currentLang = next;
    document.documentElement.lang = next === "zh" ? "zh-CN" : "en";
    applyHiveCopyHook(next);
    walkAndApply(document.body, next);
    normalizeExternalAuthorLabels(document.body, next);
  }

  function scheduleApply() {
    if (scheduled) return;
    scheduled = true;
    const run = () => {
      scheduled = false;
      if (currentLang === "zh") {
        applyHiveCopyHook("zh");
        walkAndApply(document.body, "zh");
      }
      normalizeExternalAuthorLabels(document.body, currentLang);
    };
    if (typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(run);
    } else {
      setTimeout(run, 16);
    }
  }

  function start() {
    applyHiveCopyHook(currentLang);
    setLang(currentLang);

    const obs = new MutationObserver(() => {
      if (mutating) return;
      scheduleApply();
    });
    obs.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });

    window.addEventListener("message", (e) => {
      if (window.self !== window.top && e.source !== window.parent) return;
      if (e.origin && window.location.origin && e.origin !== window.location.origin) return;
      const msg = e.data;
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "lang-change" && msg.payload && (msg.payload.lang === "zh" || msg.payload.lang === "en")) {
        setLang(msg.payload.lang);
      }
    });

    window.addEventListener("storage", (e) => {
      if (e.key === STORAGE_KEY && (e.newValue === "zh" || e.newValue === "en")) {
        setLang(e.newValue);
      }
    });

    // Expose tiny debug hook for automated tests / verification
    window.__agySwarmI18n = {
      getLang: () => currentLang,
      setLang,
      translateString,
      normalizeExternalAuthorLabels,
    };
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();

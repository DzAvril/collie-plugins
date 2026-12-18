/**
 * task-radar v0.9.6 · Scheme B Editorial Ink-Line Meadow (极简墨线牧场小丘)
 * + 3-Zone Monoline Weather Sky (Sun / Rain / Overcast) & Calm Grazing Sheep
 * + Real-Time Border Collie Herding Sheep & Dashed Parabolic Fence Leap
 * + 3-Rule Anti-Miss Retention & Cross-State Dependency Linkage (Pinned Done Badge + Dep Chip Jump + Fence Gate Badge)
 * + Warm Paper Real-Time Runtime Pulse Strip (`pulse.running_tasks_count`) + Subagent/Swarm Status Drawer
 *
 * Pure deterministic local renderer (zero CDN, zero LLM tokens, zero XSS sinks):
 * - Upper Zone: Warm Paper surface (#F6F3EC light / Warm Obsidian dark) with a continuous
 *   gentle 1px ink-line rolling meadow hill, two minimal 2-rail wooden fences dividing the
 *   3 state zones (`待拍板` | `工作中` | `已完成`), hand-drawn minimalist cloud-sheep silhouettes
 *   (exact 1:1 count for 0..10 + `+N` ink tag), and an expressive 1px ink-line Border Collie
 *   that patrols calmly when idle and sprints, crouches, and herds leaping sheep across the
 *   wooden fence along a dashed parabolic arc on real snapshot topic state transitions.
 * - Middle Bar: Warm paper 3-cell read-only Real-Time Runtime Pulse Strip (#F3EFE9):
 *   active running tasks (`pulse.running_tasks_count`) + longest elapsed | next timer or blocked alert | completed today.
 * - Lower Zone: Warm-white ceramic topic rows (`#FFFDFB`) with bucket semantic accents (`pending` ochre,
 *   `running` cobalt, `done` moss) where clicking the main row button immediately opens the right-side
 *   Collie native topic drawer, paired with a right-aligned 24x24 SVG `[⌄]` chevron `<button>` toggling
 *   the compact Subagent/Swarm live status drawer (Collie Router + up to 5 deduplicated workers +
 *   optional timer/dependency chips, zero text-summary walls), hover/focus-revealed `×` local archive
 *   button for eligible done topics, and a clean reverse-chronological archive drawer at bottom.
 */
(() => {
  "use strict";

  const SVG_NS = "http://www.w3.org/2000/svg";
  const THEME_STORAGE_KEY = "task-radar-sidebar-theme";
  const LOCAL_ARCHIVE_STORAGE_KEY = "taskRadar.archivedTopics.v1";
  const LOCAL_ARCHIVE_TTL_MS = 30 * 86400 * 1000;
  const VALID_THEMES = new Set(["warm-light", "cool-dark", "cool-light", "warm-dark"]);
  const PLUGIN_VERSION = "0.9.6";
  const VERSION = PLUGIN_VERSION;

  const Physics = window.TaskRadarPhysics || null;
  if (!Physics) {
    const lbl = document.getElementById("live-label");
    const dot = document.getElementById("live-dot");
    const empty = document.getElementById("pipe-empty");
    if (dot) dot.setAttribute("data-conn", "error");
    if (lbl) {
      lbl.hidden = false;
      lbl.setAttribute("data-conn", "error");
      lbl.textContent = "脚本异常";
    }
    if (empty) {
      empty.textContent = "物理引擎脚本未加载，请刷新页面重试";
      empty.hidden = false;
    }
    return;
  }

  // Logical Scheme B Editorial Ink-Line Meadow canvas geometry (264 x 126)
  // 3 symmetric meadow zones aligned directly above the 3 clickable readouts!
  const CANVAS_W = 264;
  const CANVAS_H = 126;
  const FENCE_LEFT_X = 88;
  const FENCE_RIGHT_X = 176;

  const CHAMBERS = Object.freeze({
    pending: Object.freeze({ key: "pending", x0: 0, x1: 88, cx: 44, label: "待拍板" }),
    running: Object.freeze({ key: "running", x0: 88, x1: 176, cx: 132, label: "工作中" }),
    done: Object.freeze({ key: "done", x0: 176, x1: 264, cx: 220, label: "已完成" }),
  });

  // Layer 3: Clickable dependency micro-indicator mounted on the right wooden fence gate (running <-> done)
  const DEP_NODE_X = FENCE_RIGHT_X; // 176
  const DEP_NODE_Y = Physics.meadowHillY(FENCE_RIGHT_X) - 7.8; // ~78.6
  const DEP_NODE_HIT_R = 13;

  // Scheme B · Editorial Ink-Line Meadow Palettes (Warm Paper #F6F3EC + Dark Theme Sync)
  const PALETTES = {
    "warm-light": {
      isDark: false,
      railBg: "#FAF8F5",
      paperBg: "#F6F3EC",
      backHillFill: "#F1EDE3",
      backHillStroke: "rgba(120, 113, 108, 0.28)",
      meadowFill: "#ECE7DC",
      hillStroke: "#5C564E",
      contourStroke: "rgba(120, 113, 108, 0.22)",
      fenceStroke: "#7A7064",
      fencePostDark: "#5F564C",
      fenceShadow: "rgba(28, 25, 23, 0.14)",
      ink: "#1C1917",
      figureFill: "#FFFDF9",
      sheepFill: "#FFFDF9",
      sheepStroke: "#1C1917",
      breezeStroke: "rgba(29, 78, 216, 0.34)",
      sunInk: "#B45309",
      sunGlowRgb: [180, 83, 9],
      sunGlowAlpha: 0.06,
      rainInk: "#1D4ED8",
      rainWashRgb: [29, 78, 216],
      rainWashAlpha: 0.055,
      overcastInk: "#5A6B60",
      overcastBackInk: "rgba(104, 114, 108, 0.58)",
      overcastWashRgb: [21, 128, 61],
      overcastWashAlpha: 0.045,
      dustRgb: [92, 86, 78],
      grassMuted: "rgba(120, 113, 108, 0.52)",
      overflowBg: "#FFFDF9",
      overflowBorder: "rgba(28, 25, 23, 0.24)",
      overflowText: "#57534E",
      chambers: {
        pending: {
          hex: "#B45309",
          rgb: [180, 83, 9],
          accent: "#C87A2A",
        },
        running: {
          hex: "#1D4ED8",
          rgb: [29, 78, 216],
          accent: "#2D6CB4",
        },
        done: {
          hex: "#15803D",
          rgb: [21, 128, 61],
          accent: "#3D8B5E",
        },
      },
    },
    "warm-dark": {
      isDark: true,
      railBg: "#171513",
      paperBg: "#1C1A17",
      backHillFill: "#201E1A",
      backHillStroke: "rgba(218, 210, 198, 0.17)",
      meadowFill: "#25221E",
      hillStroke: "#9E9588",
      contourStroke: "rgba(218, 210, 198, 0.14)",
      fenceStroke: "#A4998B",
      fencePostDark: "#BDB3A5",
      fenceShadow: "rgba(0, 0, 0, 0.36)",
      ink: "#EAE4DA",
      figureFill: "#1F1D19",
      sheepFill: "#1F1D19",
      sheepStroke: "#EAE4DA",
      breezeStroke: "rgba(110, 168, 235, 0.36)",
      sunInk: "#E09648",
      sunGlowRgb: [224, 150, 72],
      sunGlowAlpha: 0.085,
      rainInk: "#60A0E6",
      rainWashRgb: [96, 160, 230],
      rainWashAlpha: 0.075,
      overcastInk: "#93A89C",
      overcastBackInk: "rgba(170, 184, 176, 0.50)",
      overcastWashRgb: [92, 184, 130],
      overcastWashAlpha: 0.06,
      dustRgb: [204, 196, 184],
      grassMuted: "rgba(182, 174, 162, 0.44)",
      overflowBg: "#26231F",
      overflowBorder: "rgba(243, 239, 233, 0.24)",
      overflowText: "#DCD6CD",
      chambers: {
        pending: {
          hex: "#E09648",
          rgb: [224, 150, 72],
          accent: "#D68D3E",
        },
        running: {
          hex: "#60A0E6",
          rgb: [96, 160, 230],
          accent: "#5291D6",
        },
        done: {
          hex: "#5CB882",
          rgb: [92, 184, 130],
          accent: "#52A475",
        },
      },
    },
  };

  PALETTES["cool-light"] = Object.assign({}, PALETTES["warm-light"], {
    railBg: "#F6F7F9",
    paperBg: "#F3F5F8",
    backHillFill: "#ECEFF4",
    backHillStroke: "rgba(96, 106, 122, 0.26)",
    meadowFill: "#E7EBF1",
    hillStroke: "#535B68",
    contourStroke: "rgba(96, 106, 122, 0.20)",
    fenceStroke: "#6D7685",
    fencePostDark: "#525A68",
    overcastInk: "#55646B",
    overcastBackInk: "rgba(96, 108, 116, 0.56)",
    dustRgb: [86, 94, 108],
    grassMuted: "rgba(96, 106, 122, 0.48)",
  });

  PALETTES["cool-dark"] = Object.assign({}, PALETTES["warm-dark"], {
    railBg: "#18191C",
    paperBg: "#1B1D21",
    backHillFill: "#202328",
    backHillStroke: "rgba(210, 218, 230, 0.16)",
    meadowFill: "#24272D",
    hillStroke: "#949CA8",
    contourStroke: "rgba(210, 218, 230, 0.14)",
    fenceStroke: "#9BA3B0",
    fencePostDark: "#B4BCC8",
    ink: "#E6EBF2",
    figureFill: "#1E2126",
    sheepFill: "#1E2126",
    sheepStroke: "#E6EBF2",
    overcastInk: "#94A6AE",
    overcastBackInk: "rgba(168, 182, 192, 0.50)",
    dustRgb: [190, 198, 210],
    grassMuted: "rgba(170, 178, 192, 0.42)",
    overflowBg: "#25282E",
  });

  const $ = (id) => document.getElementById(id);

  const dom = {
    rail: $("radar-rail"),
    tankDeck: $("tank-deck"),
    livePill: $("live-pill"),
    liveDot: $("live-dot"),
    liveLabel: $("live-label"),
    btnTabAll: $("btn-tab-all"),
    countAll: $("count-all"),
    tanksBay: $("tanks-bay"),
    tanksStage: $("tanks-stage"),
    tanksCanvas: $("tanks-canvas"),
    btnCapillaryDep: $("btn-capillary-dep"),
    buretteReadouts: $("burette-readouts"),
    buretteColPending: $("burette-col-pending"),
    buretteColRunning: $("burette-col-running"),
    buretteColDone: $("burette-col-done"),
    buretteNumPending: $("burette-num-pending"),
    buretteNumRunning: $("burette-num-running"),
    buretteNumDone: $("burette-num-done"),
    pulseStrip: $("pulse-strip"),
    pulseRunning: $("pulse-running"),
    pulseRunningText: $("pulse-running-text"),
    pulseSchedule: $("pulse-schedule"),
    pulseScheduleText: $("pulse-schedule-text"),
    pulseDoneToday: $("pulse-done-today"),
    pulseTodayText: $("pulse-today-text"),
    flowToast: $("flow-toast"),
    flowToastFromDot: $("flow-toast-from-dot"),
    flowToastFrom: $("flow-toast-from"),
    flowToastTo: $("flow-toast-to"),
    flowToastTitle: $("flow-toast-title"),
    pipeSection: $("pipe-section"),
    depFilterBar: $("dep-filter-bar"),
    depFilterText: $("dep-filter-text"),
    btnDepFilterClear: $("btn-dep-filter-clear"),
    pipeScroll: $("pipe-scroll"),
    pipeStage: $("pipe-stage"),
    pipeSvg: $("pipe-svg"),
    pipeNodes: $("pipe-nodes"),
    pipeEmpty: $("pipe-empty"),
    archiveFooter: $("archive-footer"),
    btnArchiveToggle: $("btn-archive-toggle"),
    countArchived: $("count-archived"),
    archiveCaret: $("archive-caret"),
    archiveList: $("archive-list"),
  };

  const state = {
    theme: "warm-light",
    backendSnapshot: null,
    effectiveSnapshot: null,
    connMode: "connecting", // live | poll | offline
    eventSource: null,
    pollTimer: null,
    archiveExpanded: false,
    activeBucketFilter: null, // null ("全部") | "pending" | "running" | "done"
    depDoneFilter: false, // Layer 3: true when filtering done topics depended on by active tasks
    hoveredDepNode: false, // hover state on Layer 3 capillary micro-connector
    activeDepDone: {
      count: 0,
      topicIds: new Set(),
      hasPendingDep: false,
      hasRunningDep: false,
    },
    focusPulseTimer: null,
    hoveredTopic: null,
    pinnedTopic: null, // expanded active topic Subagent/Swarm drawer ID
    pinnedTopicTitle: null, // stable title fallback across live refreshes
    lastLocatedTopicId: null, // last successfully located topic in right-side drawer
    autoExpandFirstPending: false,
    hoveredChamber: null, // "pending" | "running" | "done" | null
    prevBucketMap: null,
    hasBaseline: false,
    liveCounts: {
      pending: 0,
      running: 0,
      done: 0,
      archived: 0,
    },
    displayCounts: {
      pending: 0,
      running: 0,
      done: 0,
    },
    forest: {
      rows: [],
      upstreamMap: new Map(),
      downstreamMap: new Map(),
      rowByTopic: new Map(),
    },
    // Toast & reduced-motion state
    toastTimer: null,
    reducedMotion: false,
    localArchiveFallback: {},
    hasInjectParent: false,
    locateSeq: 0,
    pendingLocateRequests: new Map(),
    // Scheme B Meadow & Border Collie Herding Physics Engine State
    vessels: {
      scaleMax: 10,
      flowTracker: Physics.createFlowTracker(),
      herding: Physics.createHerdingController(),
      landedFlowIds: new Set(),
      landingRipples: [], // { chamber, age, duration }
      lastActiveFlows: [],
      rafId: 0,
      lastFrameAt: 0,
      simClockSec: 0,
      wasZeroSized: false,
      forceResize: false,
      lastCanvasCssW: 0,
      lastCanvasCssH: 0,
    },
  };

  /* ---------- Utilities ---------- */

  function isReducedMotionPreferred() {
    if (typeof window.matchMedia !== "function") return false;
    try {
      return Boolean(window.matchMedia("(prefers-reduced-motion: reduce)").matches);
    } catch (_err) {
      return false;
    }
  }

  function postToParent(payload) {
    if (!window.parent || window.parent === window) return;
    const targetOrigin = window.location && window.location.origin;
    if (!targetOrigin || targetOrigin === "null") return;
    try {
      window.parent.postMessage(payload, targetOrigin);
    } catch (_err) {
      // ignore cross-context errors
    }
  }

  function cssEscapeValue(raw) {
    const str = String(raw || "");
    if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
      return CSS.escape(str);
    }
    return str.replace(/([!"#$%&'()*+,./:;<=>?@[\\\]^`{|}~\s])/g, "\\$1");
  }

  function clamp(val, lo, hi) {
    return Math.max(lo, Math.min(hi, val));
  }

  function lerp(a, b, t) {
    return a + (b - a) * clamp(t, 0, 1);
  }

  function rgbaCss(rgb, alpha) {
    return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${clamp(alpha, 0, 1).toFixed(3)})`;
  }

  function pad2(n) {
    return String(Math.max(0, Math.round(Number(n) || 0))).padStart(2, "0");
  }

  function cleanText(raw) {
    if (!raw || typeof raw !== "string") return "";
    return raw
      .replace(/\*\*/g, "")
      .replace(/`/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function normKey(raw) {
    return String(raw || "")
      .toLowerCase()
      .replace(/[\s\[\]【】()（）「」『』:：\-_·—/|.,，。!！?？]+/g, "");
  }

  /* ---------- Independent Local Archive & Auto-Restore Store ---------- */

  function normalizeEpochSec(raw) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return n > 1e12 ? n / 1000 : n;
  }

  function getLocalArchiveKey(topicObj) {
    if (!topicObj) return "";
    if (typeof topicObj === "string") {
      return normKey(topicObj) || cleanText(topicObj);
    }
    const label = cleanText(topicObj.title || topicObj.topic || "");
    const nk = normKey(label);
    if (nk) return nk;
    return cleanText(topicObj.id || topicObj.root_id || "");
  }

  function getTopicLastAtSec(topicObj) {
    if (!topicObj || typeof topicObj !== "object") return 0;
    const raw =
      topicObj.last_at_ts !== undefined && topicObj.last_at_ts !== null
        ? topicObj.last_at_ts
        : topicObj._last_at;
    return normalizeEpochSec(raw);
  }

  function getTopicLatestEntryId(topicObj) {
    if (!topicObj || typeof topicObj !== "object") return "";
    const nb = topicObj.notebook && typeof topicObj.notebook === "object" ? topicObj.notebook : null;
    return cleanText(topicObj.latest_entry_id || (nb && nb.latest_entry_id) || "");
  }

  function isNewerEntryId(curId, recId) {
    const cur = cleanText(curId || "");
    const rec = cleanText(recId || "");
    if (!cur || !rec || cur === rec) return false;
    const mCur = cur.match(/^([a-z]+)(\d+)$/i);
    const mRec = rec.match(/^([a-z]+)(\d+)$/i);
    if (mCur && mRec && mCur[1].toLowerCase() === mRec[1].toLowerCase()) {
      return Number(mCur[2]) > Number(mRec[2]);
    }
    return true;
  }

  function readLocalArchivedMap() {
    try {
      if (window.localStorage && typeof window.localStorage.getItem === "function") {
        const raw = window.localStorage.getItem(LOCAL_ARCHIVE_STORAGE_KEY);
        if (!raw) {
          state.localArchiveFallback = {};
          return {};
        }
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          state.localArchiveFallback = Object.assign({}, parsed);
          return parsed;
        }
        return {};
      }
    } catch (_err) {
      // Restricted storage context: fall back to in-memory copy
    }
    return Object.assign({}, state.localArchiveFallback);
  }

  function writeLocalArchivedMap(mapObj) {
    const cleanMap = mapObj && typeof mapObj === "object" && !Array.isArray(mapObj) ? mapObj : {};
    state.localArchiveFallback = Object.assign({}, cleanMap);
    try {
      if (window.localStorage && typeof window.localStorage.setItem === "function") {
        window.localStorage.setItem(LOCAL_ARCHIVE_STORAGE_KEY, JSON.stringify(cleanMap));
      }
    } catch (_err) {
      // Restricted storage context: keep in-memory fallback
    }
    return cleanMap;
  }

  function hasActiveDependents(topicObj) {
    if (!topicObj || typeof topicObj !== "object") return false;
    if (topicObj.pinned_by_active_dep) return true;
    const dep = topicObj.depended_by_active;
    if (Array.isArray(dep)) return dep.length > 0;
    return Boolean(dep);
  }

  function isLocalArchiveEntryExpired(rec, nowMs) {
    if (!rec || typeof rec !== "object") return true;
    const rawArchivedAt = Number(rec.archivedAt);
    if (!Number.isFinite(rawArchivedAt) || rawArchivedAt <= 0) return false;
    const archivedAtMs = rawArchivedAt > 1e12 ? rawArchivedAt : rawArchivedAt * 1000;
    const refNowMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    return refNowMs - archivedAtMs > LOCAL_ARCHIVE_TTL_MS;
  }

  function archiveTopicLocally(topicObj, opts) {
    if (hasActiveDependents(topicObj)) return false;
    const key = getLocalArchiveKey(topicObj);
    if (!key) return false;
    const nowSec =
      opts && Number.isFinite(Number(opts.nowSec))
        ? normalizeEpochSec(opts.nowSec)
        : Math.floor(Date.now() / 1000);
    const store = readLocalArchivedMap();
    store[key] = {
      title: cleanText(
        (topicObj && (topicObj.title || topicObj.topic || topicObj.id)) || key
      ),
      archivedAt: nowSec,
      lastAt: getTopicLastAtSec(topicObj),
      latestEntryId: getTopicLatestEntryId(topicObj),
    };
    writeLocalArchivedMap(store);

    const tid = topicObj && String(topicObj.id || topicObj.topic || topicObj.title || "");
    if (state.pinnedTopic && (state.pinnedTopic === tid || normKey(state.pinnedTopicTitle || "") === key)) {
      state.pinnedTopic = null;
      state.pinnedTopicTitle = null;
    }
    if (state.hoveredTopic && state.hoveredTopic === tid) {
      state.hoveredTopic = null;
    }

    applyEffectiveState({ suppressFlow: true });
    return true;
  }

  function restoreTopicLocally(topicObj) {
    const key =
      (topicObj && typeof topicObj === "object" && topicObj._local_archive_key) ||
      getLocalArchiveKey(topicObj);
    if (!key) return false;
    const store = readLocalArchivedMap();
    if (!Object.prototype.hasOwnProperty.call(store, key)) {
      return false;
    }
    delete store[key];
    writeLocalArchivedMap(store);

    applyEffectiveState({ suppressFlow: true });
    if (!state.reducedMotion) {
      spawnLandingRipple("done");
    }
    return true;
  }

  function applyLocalArchiveOverlay(rawSnap, opts) {
    const store = readLocalArchivedMap();
    let storeDirty = false;
    const nowMs =
      opts && Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();

    for (const k of Object.keys(store)) {
      if (!Object.prototype.hasOwnProperty.call(store, k)) continue;
      if (isLocalArchiveEntryExpired(store[k], nowMs)) {
        delete store[k];
        storeDirty = true;
      }
    }

    if (!rawSnap || !Array.isArray(rawSnap.topics) || rawSnap.topics.length === 0) {
      if (storeDirty) {
        writeLocalArchivedMap(store);
      }
      return { snap: rawSnap, autoRestored: [] };
    }
    const autoRestored = [];
    let localArchivedCount = 0;

    let pendingCount = 0;
    let runningCount = 0;
    let doneCount = 0;
    let backendArchivedCount = 0;

    const nextTopics = [];
    for (const rawTopic of rawSnap.topics) {
      if (!rawTopic || typeof rawTopic !== "object") continue;
      const rawBucket = Physics.normalizeItemBucket(rawTopic);
      const key = getLocalArchiveKey(rawTopic);
      const rec =
        key &&
        Object.prototype.hasOwnProperty.call(store, key) &&
        store[key] &&
        typeof store[key] === "object"
          ? store[key]
          : null;

      if (rec) {
        if (rawBucket === "archived") {
          // Prune stale localStorage entry once topic naturally enters backend `archived`
          delete store[key];
          storeDirty = true;
          nextTopics.push(rawTopic);
          backendArchivedCount += 1;
          continue;
        }

        if (rawBucket === "pending" || rawBucket === "running") {
          delete store[key];
          storeDirty = true;
          autoRestored.push({
            id: String(rawTopic.id || `topic:${rawTopic.title || rawTopic.topic}`),
            title: cleanText(rawTopic.title || rawTopic.topic || rawTopic.id || ""),
            from: "done",
            to: rawBucket,
          });
          nextTopics.push(rawTopic);
          if (rawBucket === "pending") pendingCount += 1;
          else runningCount += 1;
          continue;
        }

        if (rawBucket === "done") {
          const curLastAt = getTopicLastAtSec(rawTopic);
          const curEntryId = getTopicLatestEntryId(rawTopic);
          const recLastAt = normalizeEpochSec(rec.lastAt);
          const recArchivedAt = normalizeEpochSec(rec.archivedAt);
          const recEntryId = cleanText(rec.latestEntryId || "");

          const hasNewerTs =
            recLastAt > 0
              ? curLastAt > recLastAt
              : curLastAt > 0 && recArchivedAt > 0 && curLastAt > recArchivedAt;
          const olderThanArchiveWithoutPrevTs =
            recLastAt === 0 && curLastAt > 0 && recArchivedAt > 0 && curLastAt <= recArchivedAt;
          const hasNewerEntry =
            !olderThanArchiveWithoutPrevTs && isNewerEntryId(curEntryId, recEntryId);

          if (hasNewerTs || hasNewerEntry || rawTopic.pinned_by_active_dep) {
            delete store[key];
            storeDirty = true;
            autoRestored.push({
              id: String(rawTopic.id || `topic:${rawTopic.title || rawTopic.topic}`),
              title: cleanText(rawTopic.title || rawTopic.topic || rawTopic.id || ""),
              from: "done",
              to: "done",
            });
            nextTopics.push(rawTopic);
            doneCount += 1;
            continue;
          }

          if ((!recLastAt && curLastAt > 0) || (!recEntryId && curEntryId)) {
            store[key] = Object.assign({}, rec, {
              lastAt: recLastAt || curLastAt,
              latestEntryId: recEntryId || curEntryId,
            });
            storeDirty = true;
          }

          localArchivedCount += 1;
          nextTopics.push(
            Object.assign({}, rawTopic, {
              bucket: "archived",
              _locally_archived: true,
              _local_archive_key: key,
              _raw_bucket: rawTopic.bucket || "done_unarchived",
            })
          );
          continue;
        }
      }

      nextTopics.push(rawTopic);
      if (rawBucket === "pending") pendingCount += 1;
      else if (rawBucket === "running") runningCount += 1;
      else if (rawBucket === "done") doneCount += 1;
      else backendArchivedCount += 1;
    }

    if (storeDirty) {
      writeLocalArchivedMap(store);
    }

    const reportedBackendArchived =
      rawSnap.counts && Number.isFinite(Number(rawSnap.counts.archived))
        ? Math.max(0, Math.round(Number(rawSnap.counts.archived)))
        : backendArchivedCount;
    const totalArchived = Math.max(backendArchivedCount, reportedBackendArchived) + localArchivedCount;

    return {
      snap: Object.assign({}, rawSnap, {
        counts: {
          pending: pendingCount,
          running: runningCount,
          done: doneCount,
          done_unarchived: doneCount,
          archived: totalArchived,
          locally_archived: localArchivedCount,
        },
        topics: nextTopics,
      }),
      autoRestored,
    };
  }

  function formatCompactDuration(sec) {
    const n = Math.max(0, Math.floor(Number(sec) || 0));
    if (n < 60) return `${n}s`;
    const mins = Math.floor(n / 60);
    if (mins < 60) return `${mins}m`;
    const hrs = Math.floor(mins / 60);
    const remM = mins % 60;
    if (hrs < 24) {
      return remM > 0 ? `${hrs}h${String(remM).padStart(2, "0")}m` : `${hrs}h`;
    }
    const days = Math.floor(hrs / 24);
    const remH = hrs % 24;
    return remH > 0 ? `${days}d${remH}h` : `${days}d`;
  }

  function formatWorkerDuration(sec) {
    const n = Math.max(0, Math.floor(Number(sec) || 0));
    if (n <= 0) return "";
    if (n < 60) return `${n}s`;
    const mins = Math.floor(n / 60);
    const remS = n % 60;
    if (mins < 10) {
      return remS > 0 ? `${mins}m${String(remS).padStart(2, "0")}s` : `${mins}m`;
    }
    return formatCompactDuration(n);
  }

  function formatRelativeAge(tsSec) {
    const t = Number(tsSec) || 0;
    if (t <= 0) return "";
    const diff = Math.max(0, Math.floor(Date.now() / 1000 - t));
    if (diff < 60) return "刚刚";
    return `${formatCompactDuration(diff)} 前`;
  }

  function svgEl(tag, attrs) {
    const el = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        el.setAttribute(k, String(v));
      }
    }
    return el;
  }

  /* ---------- Theme Management ---------- */

  function resolveInitialTheme() {
    const params = new URLSearchParams(window.location.search);
    const qTheme = (params.get("theme") || "").trim().toLowerCase();
    if (VALID_THEMES.has(qTheme)) return qTheme;
    if (typeof window.matchMedia === "function") {
      try {
        if (window.matchMedia("(prefers-color-scheme: dark)").matches) {
          return "warm-dark";
        }
      } catch (_err) {
        // ignore matchMedia errors
      }
    }
    return "warm-light";
  }

  function applyTheme(nextTheme, persist) {
    const theme = VALID_THEMES.has(nextTheme) ? nextTheme : "warm-light";
    state.theme = theme;
    if (document.documentElement) {
      document.documentElement.setAttribute("data-theme", theme);
    }
    if (persist) {
      try {
        window.localStorage.setItem(THEME_STORAGE_KEY, theme);
      } catch (_err) {
        // ignore
      }
    }
    postToParent({ type: "task-radar-theme-changed", theme });
    requestRenderFrame();
  }

  /* ---------- 3-Burette Metric & Level Sync ---------- */

  function pulseMetricBadge(bucket) {
    const el =
      bucket === "pending"
        ? dom.buretteColPending
        : bucket === "running"
          ? dom.buretteColRunning
          : bucket === "done"
            ? dom.buretteColDone
            : null;
    if (!el) return;
    el.classList.remove("is-pulsing");
    void el.offsetWidth;
    el.classList.add("is-pulsing");
    window.setTimeout(() => {
      el.classList.remove("is-pulsing");
    }, 360);
  }

  function computeBuretteScaleMax(p, r, d) {
    const peak = Math.max(p, r, d);
    if (peak <= 10) return 10;
    return Math.ceil(peak / 5) * 5;
  }

  function setVesselTargets(pending, running, done) {
    const p = Math.max(0, Math.round(Number(pending) || 0));
    const r = Math.max(0, Math.round(Number(running) || 0));
    const d = Math.max(0, Math.round(Number(done) || 0));

    state.displayCounts = { pending: p, running: r, done: d };
    state.vessels.scaleMax = computeBuretteScaleMax(p, r, d);

    // 2-digit monospace readouts (02 / 04 / 10) + top total pill
    if (dom.buretteNumPending) dom.buretteNumPending.textContent = pad2(p);
    if (dom.buretteNumRunning) dom.buretteNumRunning.textContent = pad2(r);
    if (dom.buretteNumDone) dom.buretteNumDone.textContent = pad2(d);
    if (dom.countAll) dom.countAll.textContent = String(p + r + d);

    if (dom.buretteColPending) dom.buretteColPending.setAttribute("data-nonzero", p > 0 ? "true" : "false");
    if (dom.buretteColRunning) dom.buretteColRunning.setAttribute("data-nonzero", r > 0 ? "true" : "false");
    if (dom.buretteColDone) dom.buretteColDone.setAttribute("data-nonzero", d > 0 ? "true" : "false");

    requestRenderFrame();
  }

  /* ---------- Cross-Burette Arc Leap Toast & Trigger ---------- */

  function showFlowToast(fromBucket, toBucket, title, holdMs) {
    if (!dom.flowToast) return;
    const fromKey = Physics.normalizeBucketName(fromBucket);
    const toKey = Physics.normalizeBucketName(toBucket);
    if (!fromKey || !toKey) return;

    if (dom.flowToastFromDot) dom.flowToastFromDot.setAttribute("data-bucket", toKey);
    if (dom.flowToastFrom) dom.flowToastFrom.textContent = Physics.TANK_LABELS[fromKey] || fromKey;
    if (dom.flowToastTo) dom.flowToastTo.textContent = Physics.TANK_LABELS[toKey] || toKey;
    if (dom.flowToastTitle) dom.flowToastTitle.textContent = cleanText(title) || "话题流转";

    dom.flowToast.setAttribute("data-visible", "true");
    if (dom.tanksBay) dom.tanksBay.setAttribute("data-flowing", "true");
    if (state.toastTimer) {
      window.clearTimeout(state.toastTimer);
      state.toastTimer = null;
    }
    const ms = Number(holdMs) || 1800;
    state.toastTimer = window.setTimeout(() => {
      if (dom.flowToast) dom.flowToast.setAttribute("data-visible", "false");
      if (dom.tanksBay) dom.tanksBay.removeAttribute("data-flowing");
      state.toastTimer = null;
    }, ms);
  }

  function spawnLandingRipple(chamberKey) {
    state.vessels.landingRipples.push({
      chamber: chamberKey,
      age: 0,
      duration: 0.78,
    });
  }

  function triggerLiquidFlow(fromRaw, toRaw, title, opts) {
    const route = Physics.resolveFlowRoute(fromRaw, toRaw);
    if (!route) return null;
    const options = opts || {};

    if (state.reducedMotion) {
      if (options.showToast !== false) {
        showFlowToast(route.from, route.to, title, options.toastMs || 2000);
      }
      requestRenderFrame();
      return null;
    }

    const duration = Number(options.duration) || (route.route === "left-right" ? 1.95 : 1.65);
    const initialAge = Number(options.initialAge) || 0;
    const flow = Physics.spawnFlow(state.vessels.flowTracker, {
      from: route.from,
      to: route.to,
      title: title || "",
      duration,
      initialAge,
      keepCounts: Boolean(options.keepCounts),
    });

    // Immediate Border Collie sprint dust burst on herding dispatch
    if (state.vessels.herding) {
      const col = state.vessels.herding.collie;
      Physics.spawnCollieDust(state.vessels.herding, col.x, col.y, route.dir, 3);
    }

    if (initialAge >= duration * 0.78) {
      const tgtPt = Physics.pickZoneAnchorPoint(route.to, state.displayCounts[route.to], "target");
      Physics.spawnSheepLandingBounce(state.vessels.herding, route.to, tgtPt.x, tgtPt.y);
      spawnLandingRipple(route.to);
    }

    if (options.showToast !== false) {
      showFlowToast(route.from, route.to, title, options.toastMs || 2000);
    }
    requestRenderFrame();
    return flow;
  }

  /* ==========================================================================
     SCHEME B · EDITORIAL INK-LINE MEADOW (极简墨线牧场小丘)
     + HAND-DRAWN CLOUD-SHEEP (0..10 + `+N`)
     + EXPRESSIVE 1PX INK-LINE BORDER COLLIE REAL-TIME HERDING & FENCE LEAP
     ========================================================================== */

  function evalQuadBezier(p0, pc, p1, t) {
    const u = clamp(t, 0, 1);
    const inv = 1 - u;
    return {
      x: inv * inv * p0.x + 2 * inv * u * pc.x + u * u * p1.x,
      y: inv * inv * p0.y + 2 * inv * u * pc.y + u * u * p1.y,
    };
  }

  function evalQuadBezierTangent(p0, pc, p1, t) {
    const u = clamp(t, 0, 1);
    return {
      dx: 2 * (1 - u) * (pc.x - p0.x) + 2 * u * (p1.x - pc.x),
      dy: 2 * (1 - u) * (pc.y - p0.y) + 2 * u * (p1.y - pc.y),
    };
  }

  /**
   * Soft feathered radial paper tint for one atmospheric sky zone (zero vertical seams or boxes).
   */
  function drawSkyZoneWash(ctx, cx, cy, rOuter, x0, width, rgb, alpha) {
    if (!rgb || alpha <= 0) return;
    if (typeof ctx.createRadialGradient === "function") {
      const grad = ctx.createRadialGradient(cx, cy, 2, cx, cy, rOuter);
      grad.addColorStop(0, rgbaCss(rgb, alpha));
      grad.addColorStop(0.55, rgbaCss(rgb, alpha * 0.38));
      grad.addColorStop(1, rgbaCss(rgb, 0));
      ctx.save();
      ctx.fillStyle = grad;
      ctx.fillRect(x0, 0, width, 92);
      ctx.restore();
    } else {
      ctx.save();
      ctx.fillStyle = rgbaCss(rgb, alpha * 0.45);
      ctx.beginPath();
      ctx.arc(cx, cy, rOuter * 0.65, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  /**
   * Left Zone · `待拍板` Sunny Weather:
   * Crisp 1.2px round-cap monoline Sun (cx=44, cy=24, r=6.5) in warm terracotta-amber (#B45309)
   * with 8 short delicate radiating ticks that subtly breathe and rotate slowly.
   */
  function drawSunnySkyIcon(ctx, palette, clockSec) {
    const cx = 44;
    const cy = 24;
    const r = 6.5;
    const sunInk = palette.sunInk || palette.chambers.pending.hex;
    const sunRgb = palette.sunGlowRgb || palette.chambers.pending.rgb;
    const rot = state.reducedMotion ? 0.18 : clockSec * 0.14;

    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    // Whisper-soft warm cream interior inside the sun disk
    ctx.fillStyle = rgbaCss(sunRgb, palette.isDark ? 0.08 : 0.045);
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();

    // Crisp 1.2px round-cap monoline sun ring
    ctx.strokeStyle = sunInk;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();

    // 8 short delicate radiating ticks with gentle alternating length & slow breathing
    ctx.strokeStyle = sunInk;
    ctx.lineWidth = 1.15;
    for (let k = 0; k < 8; k += 1) {
      const ang = rot + k * (Math.PI / 4);
      const breathe = state.reducedMotion ? 0 : Math.sin(clockSec * 1.45 + k * 0.78) * 0.42;
      const rIn = r + 2.5;
      const rOut = r + (k % 2 === 0 ? 5.5 : 4.7) + breathe;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(ang) * rIn, cy + Math.sin(ang) * rIn);
      ctx.lineTo(cx + Math.cos(ang) * rOut, cy + Math.sin(ang) * rOut);
      ctx.stroke();
    }

    ctx.restore();
  }

  /**
   * Center Zone · `工作中` Rainy Weather:
   * Crisp 1.2px round-cap open scalloped monoline Rain Cloud (cx=132, cy=22, paper occlusion mask)
   * stroked in cobalt (#1D4ED8) + animated slanted fine 1px raindrop dashes falling toward center meadow.
   */
  function drawRainySkyIcon(ctx, palette, clockSec, runningCount) {
    const cx = 132;
    const bob = state.reducedMotion ? 0 : Math.sin(clockSec * 1.15) * 0.45;
    const cy = 22 + bob;
    const rainInk = palette.rainInk || palette.chambers.running.hex;
    const rainRgb = palette.rainWashRgb || palette.chambers.running.rgb;
    const paperFill = palette.figureFill || palette.paperBg;
    const isWorking = (Number(runningCount) || 0) > 0;

    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    // 1. Animated slanted fine 1px raindrop dashes (smooth continuous rain when running > 0; light drizzle when 0)
    const lanes = [-9.6, -5.8, -2.0, 1.8, 5.6, 9.4];
    const tClock = state.reducedMotion ? 1.25 : clockSec;
    const speed = isWorking ? 0.66 : 0.34;
    const dropLenY = isWorking ? 4.4 : 3.2;
    const dropLenX = isWorking ? -1.35 : -0.95;
    const baseAlpha = isWorking
      ? (palette.isDark ? 0.62 : 0.56)
      : (palette.isDark ? 0.48 : 0.45);
    const waves = isWorking ? 2 : 1;

    ctx.lineWidth = isWorking ? 1.0 : 0.92;
    for (let i = 0; i < lanes.length; i += 1) {
      if (!isWorking && i % 2 === 1) continue;
      for (let w = 0; w < waves; w += 1) {
        const phase = i * 0.29 + w * 0.52;
        const u = ((tClock * speed + phase) % 1 + 1) % 1;
        const fadeIn = clamp(u / 0.14, 0, 1);
        const fadeOut = clamp((1 - u) / 0.28, 0, 1);
        const alpha = baseAlpha * fadeIn * fadeOut;
        if (alpha <= 0.03) continue;

        const x0 = cx + lanes[i] - u * 6.8;
        const y0 = 28.2 + u * 37.5;
        ctx.strokeStyle = rgbaCss(rainRgb, alpha);
        ctx.beginPath();
        ctx.moveTo(x0, y0);
        ctx.lineTo(x0 + dropLenX, y0 + dropLenY);
        ctx.stroke();
      }
    }

    // 2. Paper-filled interior mask for airy scalloped rain cloud (echoing sheep & Collie pen language)
    ctx.save();
    if (typeof ctx.translate === "function") {
      ctx.translate(cx, cy);
    }

    ctx.fillStyle = paperFill;
    ctx.beginPath();
    ctx.moveTo(-11.0, 2.8);
    ctx.quadraticCurveTo(-13.6, -1.0, -9.6, -3.4);
    ctx.quadraticCurveTo(-8.8, -7.2, -4.2, -6.7);
    ctx.quadraticCurveTo(-1.0, -10.0, 3.8, -7.5);
    ctx.quadraticCurveTo(8.3, -7.6, 9.7, -3.4);
    ctx.quadraticCurveTo(13.4, -1.5, 11.2, 2.7);
    ctx.quadraticCurveTo(8.0, 3.9, 2.4, 3.8);
    ctx.quadraticCurveTo(-4.8, 4.3, -11.0, 2.8);
    ctx.closePath();
    ctx.fill();

    // Open-contour scalloped upper cloud crown
    ctx.strokeStyle = rainInk;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(-11.0, 2.7);
    ctx.quadraticCurveTo(-13.6, -1.0, -9.6, -3.4);
    ctx.quadraticCurveTo(-8.8, -7.2, -4.2, -6.7);
    ctx.quadraticCurveTo(-1.0, -10.0, 3.8, -7.5);
    ctx.quadraticCurveTo(8.3, -7.6, 9.7, -3.4);
    ctx.quadraticCurveTo(13.4, -1.5, 11.2, 2.6);
    ctx.stroke();

    // Open-contour cloud underside (slight airy breathing gap near corners)
    ctx.beginPath();
    ctx.moveTo(-9.0, 3.5);
    ctx.quadraticCurveTo(-2.8, 4.2, 2.6, 3.7);
    ctx.quadraticCurveTo(6.6, 3.4, 9.4, 3.3);
    ctx.stroke();

    // Delicate inner cloud-curl stroke echoing Collie `icon.svg` layered monoline strokes
    ctx.strokeStyle = rgbaCss(rainRgb, palette.isDark ? 0.52 : 0.42);
    ctx.lineWidth = 0.9;
    ctx.beginPath();
    ctx.moveTo(-4.6, -3.1);
    ctx.quadraticCurveTo(-2.2, -4.7, 0.5, -3.4);
    ctx.stroke();

    ctx.restore();
    ctx.restore();
  }

  /**
   * Right Zone · `已完成` Calm Overcast Weather (strictly NO sun, NO rain):
   * Two gentle layered 1.15px round-cap flat-bottomed elongated monoline overcast clouds
   * in muted warm-slate/sage ink drifting almost imperceptibly.
   */
  function drawOvercastSkyIcon(ctx, palette, clockSec) {
    const paperFill = palette.figureFill || palette.paperBg;
    const frontInk = palette.overcastInk || "#5A6B60";
    const backInk = palette.overcastBackInk || "rgba(104, 114, 108, 0.58)";
    const driftBack = state.reducedMotion ? 0 : Math.cos(clockSec * 0.34) * 1.1;
    const driftFront = state.reducedMotion ? 0 : Math.sin(clockSec * 0.42) * 1.45;

    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    // 1. Back / upper-right calm elongated overcast cloud (cx≈228, cy≈19.5)
    ctx.save();
    if (typeof ctx.translate === "function") {
      ctx.translate(228 + driftBack, 19.5);
    }
    ctx.fillStyle = paperFill;
    ctx.beginPath();
    ctx.moveTo(-8.8, 1.9);
    ctx.quadraticCurveTo(-10.0, -0.4, -7.2, -1.3);
    ctx.quadraticCurveTo(-5.8, -4.0, -1.6, -3.5);
    ctx.quadraticCurveTo(2.4, -4.4, 5.2, -1.6);
    ctx.quadraticCurveTo(9.4, -1.2, 8.8, 1.9);
    ctx.closePath();
    ctx.fill();

    ctx.strokeStyle = backInk;
    ctx.lineWidth = 1.05;
    ctx.beginPath();
    ctx.moveTo(-8.6, 1.8);
    ctx.quadraticCurveTo(-9.8, -0.4, -7.1, -1.3);
    ctx.quadraticCurveTo(-5.7, -4.0, -1.6, -3.5);
    ctx.quadraticCurveTo(2.4, -4.4, 5.2, -1.6);
    ctx.quadraticCurveTo(9.2, -1.2, 8.6, 1.8);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(-6.8, 2.0);
    ctx.lineTo(6.8, 2.0);
    ctx.stroke();
    ctx.restore();

    // 2. Front / lower-left calm flat-bottomed elongated overcast cloud (cx≈211, cy≈26.8)
    ctx.save();
    if (typeof ctx.translate === "function") {
      ctx.translate(211 + driftFront, 26.8);
    }
    ctx.fillStyle = paperFill;
    ctx.beginPath();
    ctx.moveTo(-12.2, 2.3);
    ctx.quadraticCurveTo(-13.6, -0.6, -9.8, -1.8);
    ctx.quadraticCurveTo(-8.2, -5.2, -2.6, -4.6);
    ctx.quadraticCurveTo(2.6, -5.8, 6.8, -2.1);
    ctx.quadraticCurveTo(12.6, -1.7, 12.0, 2.3);
    ctx.closePath();
    ctx.fill();

    // Open-contour elongated overcast dome
    ctx.strokeStyle = frontInk;
    ctx.lineWidth = 1.15;
    ctx.beginPath();
    ctx.moveTo(-12.0, 2.2);
    ctx.quadraticCurveTo(-13.4, -0.6, -9.7, -1.8);
    ctx.quadraticCurveTo(-8.1, -5.2, -2.6, -4.6);
    ctx.quadraticCurveTo(2.6, -5.8, 6.8, -2.1);
    ctx.quadraticCurveTo(12.4, -1.7, 11.8, 2.2);
    ctx.stroke();

    // Calm flat-bottomed open underside + delicate strata line
    ctx.beginPath();
    ctx.moveTo(-9.8, 2.4);
    ctx.lineTo(9.8, 2.4);
    ctx.stroke();

    ctx.strokeStyle = backInk;
    ctx.lineWidth = 0.85;
    ctx.beginPath();
    ctx.moveTo(-4.8, -0.9);
    ctx.quadraticCurveTo(0.2, -1.6, 4.6, -0.8);
    ctx.stroke();

    ctx.restore();
    ctx.restore();
  }

  /**
   * 3-Zone Monoline Weather Sky (aligned seamlessly over Left / Center / Right meadow paddocks):
   * Left (`待拍板`, x=0..88): Sunny · Center (`工作中`, x=88..176): Rainy · Right (`已完成`, x=176..264): Overcast.
   */
  function drawWeatherSky(ctx, palette, clockSec, runningCount) {
    // Ultra-soft feathered radial paper washes (zero harsh vertical dividers or boxes)
    drawSkyZoneWash(
      ctx,
      44,
      24,
      56,
      0,
      118,
      palette.sunGlowRgb || palette.chambers.pending.rgb,
      palette.sunGlowAlpha || 0.06
    );
    drawSkyZoneWash(
      ctx,
      132,
      26,
      58,
      70,
      124,
      palette.rainWashRgb || palette.chambers.running.rgb,
      palette.rainWashAlpha || 0.055
    );
    drawSkyZoneWash(
      ctx,
      220,
      24,
      56,
      154,
      110,
      palette.overcastWashRgb || palette.chambers.done.rgb,
      palette.overcastWashAlpha || 0.045
    );

    // Crisp 1.15–1.2px round-cap monoline weather icons matching Collie `icon.svg` pen grammar
    drawSunnySkyIcon(ctx, palette, clockSec);
    drawRainySkyIcon(ctx, palette, clockSec, runningCount);
    drawOvercastSkyIcon(ctx, palette, clockSec);
  }

  function drawMeadowBackground(ctx, palette, clockSec, runningCount) {
    ctx.save();

    // 1. Warm Paper Surface (#F6F3EC light / Warm Obsidian dark)
    ctx.fillStyle = palette.paperBg;
    ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);

    // 2. 3-Zone Monoline Weather Sky (Sunny | Rainy | Calm Overcast) rendered softly behind terrain & actors
    drawWeatherSky(ctx, palette, clockSec, runningCount);

    // 3. Soft distant rolling hill silhouette behind the main meadow ridge
    const steps = 44;
    ctx.beginPath();
    ctx.moveTo(0, CANVAS_H);
    for (let i = 0; i <= steps; i += 1) {
      const x = (i / steps) * CANVAS_W;
      ctx.lineTo(x, Physics.meadowBackHillY(x));
    }
    ctx.lineTo(CANVAS_W, CANVAS_H);
    ctx.closePath();
    ctx.fillStyle = palette.backHillFill;
    ctx.fill();

    ctx.beginPath();
    for (let i = 0; i <= steps; i += 1) {
      const x = (i / steps) * CANVAS_W;
      const y = Physics.meadowBackHillY(x);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = palette.backHillStroke;
    ctx.lineWidth = 0.85;
    ctx.stroke();

    // 4. Main continuous gentle rolling meadow hill fill
    ctx.beginPath();
    ctx.moveTo(0, CANVAS_H);
    for (let i = 0; i <= steps; i += 1) {
      const x = (i / steps) * CANVAS_W;
      ctx.lineTo(x, Physics.meadowHillY(x));
    }
    ctx.lineTo(CANVAS_W, CANVAS_H);
    ctx.closePath();
    ctx.fillStyle = palette.meadowFill;
    ctx.fill();

    // 5. Subtle semantic tint on hovered or active-filtered meadow zone
    const litZoneKey = state.activeBucketFilter || state.hoveredChamber;
    if (litZoneKey && CHAMBERS[litZoneKey] && palette.chambers[litZoneKey]) {
      const z = CHAMBERS[litZoneKey];
      const zCol = palette.chambers[litZoneKey];
      const isSelected = state.activeBucketFilter === litZoneKey;
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(z.x0, CANVAS_H);
      const zSteps = 16;
      for (let i = 0; i <= zSteps; i += 1) {
        const x = lerp(z.x0, z.x1, i / zSteps);
        ctx.lineTo(x, Physics.meadowHillY(x));
      }
      ctx.lineTo(z.x1, CANVAS_H);
      ctx.closePath();
      ctx.fillStyle = rgbaCss(zCol.rgb, isSelected ? 0.085 : 0.052);
      ctx.fill();
      ctx.restore();
    }

    // 6. Crisp 1px warm-ink rolling hill horizon line across full width
    ctx.beginPath();
    for (let i = 0; i <= steps; i += 1) {
      const x = (i / steps) * CANVAS_W;
      const y = Physics.meadowHillY(x);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = palette.hillStroke;
    ctx.lineWidth = 1.05;
    ctx.lineCap = "round";
    ctx.stroke();

    // Highlight active/hovered zone hill crest cleanly with semantic ink accent
    if (litZoneKey && CHAMBERS[litZoneKey] && palette.chambers[litZoneKey]) {
      const z = CHAMBERS[litZoneKey];
      const zCol = palette.chambers[litZoneKey];
      ctx.save();
      ctx.beginPath();
      for (let i = 0; i <= 16; i += 1) {
        const x = lerp(z.x0 + 3, z.x1 - 3, i / 16);
        const y = Physics.meadowHillY(x);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = rgbaCss(zCol.rgb, state.activeBucketFilter === litZoneKey ? 0.72 : 0.44);
      ctx.lineWidth = 1.35;
      ctx.stroke();
      ctx.restore();
    }

    // 7. Delicate secondary terrain contour line underneath the rolling hill
    ctx.save();
    ctx.beginPath();
    for (let i = 0; i <= 32; i += 1) {
      const x = lerp(10, CANVAS_W - 10, i / 32);
      const y = Physics.meadowHillY(x) + 14.2 + Math.sin((i / 32) * Math.PI * 2.2) * 1.1;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = palette.contourStroke;
    ctx.lineWidth = 0.75;
    ctx.stroke();
    ctx.restore();

    // 8. Ultra-minimal botanical grass ticks (`v` strokes in muted terracotta / ink / sage)
    const sway = state.reducedMotion ? 0 : Math.sin(clockSec * 1.6) * 0.45;
    const grassTicks = [
      { x: 18, dy: 5.5, color: rgbaCss(palette.chambers.pending.rgb, 0.56), h: 4.4 },
      { x: 66, dy: 6.2, color: palette.grassMuted, h: 3.8 },
      { x: 104, dy: 12.2, color: palette.grassMuted, h: 3.5 },
      { x: 196, dy: 14.5, color: palette.grassMuted, h: 3.4 },
      { x: 244, dy: 14.0, color: rgbaCss(palette.chambers.done.rgb, 0.54), h: 4.4 },
    ];
    ctx.save();
    ctx.lineWidth = 0.9;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    for (let i = 0; i < grassTicks.length; i += 1) {
      const g = grassTicks[i];
      const gy = Physics.meadowHillY(g.x) + g.dy;
      const sw = sway * (i % 2 === 0 ? 1 : -0.8);
      ctx.strokeStyle = g.color;
      ctx.beginPath();
      ctx.moveTo(g.x - 2.2 + sw, gy - g.h);
      ctx.lineTo(g.x, gy);
      ctx.lineTo(g.x + 2.3 + sw, gy - g.h * 0.92);
      ctx.stroke();
    }
    ctx.restore();

    ctx.restore();
  }

  function drawWoodenFence(ctx, fx, palette) {
    const baseY = Physics.meadowHillY(fx);
    const slope = Physics.meadowHillSlope(fx);
    const postDx = 5.0;
    const railHalf = 9.2;
    const hPost = 14.5;

    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    // Subtle ground contact shadows under fence posts
    ctx.fillStyle = palette.fenceShadow;
    ctx.beginPath();
    ctx.ellipse(fx - postDx, baseY + 2.0, 2.8, 0.95, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.ellipse(fx + postDx, baseY + 2.0, 2.8, 0.95, 0, 0, Math.PI * 2);
    ctx.fill();

    // Two horizontal wooden rails following gentle local slope
    const railOffsets = [-10.4, -5.0];
    ctx.strokeStyle = palette.fenceStroke;
    ctx.lineWidth = 1.05;
    for (const ro of railOffsets) {
      const yL = baseY + ro - slope * railHalf;
      const yR = baseY + ro + slope * railHalf;
      ctx.beginPath();
      ctx.moveTo(fx - railHalf, yL);
      ctx.lineTo(fx + railHalf, yR);
      ctx.stroke();
    }

    // Two crisp vertical wooden posts
    ctx.strokeStyle = palette.fencePostDark;
    ctx.lineWidth = 1.3;
    const posts = [fx - postDx, fx + postDx];
    for (const px of posts) {
      const py = Physics.meadowHillY(px);
      ctx.beginPath();
      ctx.moveTo(px, py - hPost);
      ctx.lineTo(px, py + 2.0);
      ctx.stroke();
    }

    ctx.restore();
  }

  /**
   * Layer 3 Cross-State Dependency Micro-Indicator:
   * Restrained clickable warm-ink/cobalt (or ochre) medallion mounted right on
   * the wooden fence gate between `工作中` and `已完成` when `depDoneCount > 0`.
   */
  function drawFenceDepBadge(ctx, palette, clockSec) {
    const depInfo = state.activeDepDone;
    if (!depInfo || depInfo.count <= 0) return;

    const toneKey = depInfo.hasPendingDep ? "pending" : "running";
    const toneCol = palette.chambers[toneKey] || palette.chambers.running;
    const isLit = state.depDoneFilter || state.hoveredDepNode;
    const cx = DEP_NODE_X;
    const cy = DEP_NODE_Y;

    ctx.save();

    // Gentle breathing halo ring around gate medallion
    const phase = state.reducedMotion ? 0.45 : 0.5 + 0.5 * Math.sin((Number(clockSec) || 0) * 2.2);
    const ringR = 5.4 + phase * 2.0;
    const ringAlpha = (isLit ? 0.48 : 0.28) * (1 - 0.30 * phase);
    ctx.strokeStyle = rgbaCss(toneCol.rgb, ringAlpha);
    ctx.lineWidth = 0.85;
    ctx.beginPath();
    ctx.arc(cx, cy, ringR, 0, Math.PI * 2);
    ctx.stroke();

    // Warm-paper cutout medallion so it stays crisp against wooden fence rails
    ctx.fillStyle = palette.paperBg;
    ctx.beginPath();
    ctx.arc(cx, cy, 4.6, 0, Math.PI * 2);
    ctx.fill();

    // Subtle semantic border ring
    ctx.strokeStyle = rgbaCss(toneCol.rgb, isLit ? 0.92 : 0.68);
    ctx.lineWidth = isLit ? 1.15 : 0.95;
    ctx.beginPath();
    ctx.arc(cx, cy, 4.3, 0, Math.PI * 2);
    ctx.stroke();

    // Core indicator dot (with crisp pinhole cutout when filter is active)
    ctx.fillStyle = rgbaCss(toneCol.rgb, isLit ? 0.96 : 0.86);
    ctx.beginPath();
    ctx.arc(cx, cy, isLit ? 2.35 : 2.05, 0, Math.PI * 2);
    ctx.fill();

    if (state.depDoneFilter) {
      ctx.fillStyle = palette.paperBg;
      ctx.beginPath();
      ctx.arc(cx, cy, 0.95, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.restore();
  }

  /**
   * Open-contour monoline ink-line sheep (strictly matching official Collie `icon.svg` pen grammar):
   * Warm-paper/cream occlusion mask (`#FFFDF9` light / dark card surface dark) + crisp 1.15–1.25px
   * round-cap open ink contours, scalloped wool curls with layered inner wool strokes, slender
   * open-contour profile muzzle + tipped drooping ear + solid ink dot eye & nose, hairline legs,
   * and a restrained muted zone-color ground tick/shadow underneath.
   */
  function drawCloudSheep(ctx, x, y, opts) {
    const o = opts || {};
    const palette = o.palette || PALETTES["warm-light"];
    const facing = o.facing === -1 ? -1 : 1;
    const scale = Number(o.scale) || 1.0;
    const zoneRgb = o.zoneRgb || palette.chambers.running.rgb;
    const bobY = Number(o.bobY) || 0;
    const legSwing = Number(o.legSwing) || 0;
    const tiltRad = Number(o.tiltRad) || 0;
    const rawPose = o.pose || o.mode || "grazing";
    const pose =
      rawPose === "graze"
        ? "grazing"
        : rawPose === "trot"
          ? "active"
          : rawPose; // alert | active | grazing | leap
    const airborne = pose === "leap";
    const isGrazing = pose === "grazing";
    const isAlert = pose === "alert";
    const chewPhase = Number(o.chewPhase) || 0;
    const chewWave = isGrazing ? (state.reducedMotion ? 0.35 : Math.sin(chewPhase)) : 0;

    const paperFill = palette.figureFill || palette.paperBg;
    const ink = palette.ink || palette.sheepStroke;

    ctx.save();
    if (typeof ctx.translate === "function") {
      ctx.translate(x, y + bobY);
    }
    if (tiltRad && typeof ctx.rotate === "function") {
      ctx.rotate(tiltRad);
    }
    if (scale !== 1 && typeof ctx.scale === "function") {
      ctx.scale(scale, scale);
    }

    // 1. Restrained muted zone-color ground shadow + hairline ground tick (omitted mid-air)
    if (!airborne) {
      ctx.fillStyle = rgbaCss(zoneRgb, palette.isDark ? 0.22 : 0.14);
      ctx.beginPath();
      ctx.ellipse(0.3, 0.75, 6.2, 1.3, 0, 0, Math.PI * 2);
      ctx.fill();

      ctx.strokeStyle = rgbaCss(zoneRgb, palette.isDark ? 0.56 : 0.46);
      ctx.lineWidth = 0.95;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(-4.4, 0.95);
      ctx.quadraticCurveTo(0.4, 1.35, 4.9, 0.9);
      ctx.stroke();
    } else {
      ctx.fillStyle = palette.paperBg;
      ctx.beginPath();
      ctx.ellipse(0.6, -6.0, 9.2, 5.8, 0, 0, Math.PI * 2);
      ctx.fill();
    }

    // Flip horizontally to match facing direction (base artwork faces right +1)
    if (facing < 0 && typeof ctx.scale === "function") {
      ctx.scale(-1, 1);
    }

    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    // 2. Delicate hairline legs with subtle graze/trot sway (drawn before paper mask)
    ctx.strokeStyle = ink;
    ctx.lineWidth = 1.1;
    if (airborne) {
      // Graceful tucked/extended leap legs
      ctx.beginPath();
      ctx.moveTo(-3.4, -3.5);
      ctx.lineTo(-5.8, -0.7);
      ctx.moveTo(-1.8, -3.4);
      ctx.lineTo(-3.8, -0.5);
      ctx.moveTo(1.8, -3.5);
      ctx.lineTo(4.0, -1.1);
      ctx.moveTo(3.2, -3.6);
      ctx.lineTo(5.6, -1.5);
      ctx.stroke();
    } else {
      ctx.beginPath();
      // Far pair (subtle step)
      ctx.moveTo(-3.4, -3.4);
      ctx.lineTo(-3.6 + legSwing * 0.65, 0.35);
      ctx.moveTo(1.6, -3.4);
      ctx.lineTo(1.5 - legSwing * 0.65, 0.35);
      // Near pair
      ctx.moveTo(-2.1, -3.4);
      ctx.lineTo(-2.2 - legSwing, 0.45);
      ctx.moveTo(2.9, -3.4);
      ctx.lineTo(3.0 + legSwing, 0.45);
      ctx.stroke();
    }

    // 3. Pure warm-paper/cream occlusion mask covering scalloped wool body (occludes hill lines)
    ctx.fillStyle = paperFill;
    ctx.beginPath();
    ctx.moveTo(-5.8, -6.2);
    ctx.quadraticCurveTo(-6.6, -8.8, -4.0, -9.2);
    ctx.quadraticCurveTo(-2.0, -10.9, 0.6, -9.8);
    ctx.quadraticCurveTo(3.1, -10.7, 4.9, -8.6);
    ctx.quadraticCurveTo(6.3, -7.4, 5.4, -5.0);
    ctx.quadraticCurveTo(5.5, -3.2, 3.3, -3.1);
    ctx.quadraticCurveTo(1.0, -2.5, -1.4, -3.1);
    ctx.quadraticCurveTo(-4.6, -2.8, -5.9, -4.6);
    ctx.quadraticCurveTo(-6.4, -5.4, -5.8, -6.2);
    ctx.closePath();
    ctx.fill();

    // 4. Open-contour scalloped wool curls (leaves breathing transition at front neck/shoulder)
    ctx.strokeStyle = ink;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    // Upper fleece scallops: rump -> back -> crown -> front wool ruff
    ctx.moveTo(-5.7, -5.1);
    ctx.quadraticCurveTo(-6.7, -7.8, -4.0, -8.9);
    ctx.quadraticCurveTo(-2.1, -10.7, 0.5, -9.6);
    ctx.quadraticCurveTo(3.0, -10.6, 4.7, -8.5);
    ctx.quadraticCurveTo(5.7, -7.5, 5.4, -6.3);
    ctx.stroke();

    // Lower fleece open scallop: rump tuck -> soft woolly belly -> front chest curl
    ctx.beginPath();
    ctx.moveTo(-5.4, -4.4);
    ctx.quadraticCurveTo(-4.1, -2.8, -1.4, -3.2);
    ctx.quadraticCurveTo(0.9, -2.5, 3.2, -3.3);
    ctx.quadraticCurveTo(4.7, -3.5, 5.1, -4.4);
    ctx.stroke();

    // 5. Two delicate inner wool curl strokes (echoing Collie `icon.svg` layered ruff strokes)
    ctx.lineWidth = 0.95;
    ctx.beginPath();
    ctx.moveTo(-2.9, -7.3);
    ctx.quadraticCurveTo(-1.3, -6.1, -2.2, -4.7);
    ctx.moveTo(1.1, -7.7);
    ctx.quadraticCurveTo(2.7, -6.6, 2.0, -4.9);
    ctx.stroke();

    // 6. Calm Grazing Sage Grass Blades right beside the grazing sheep's lowered muzzle (`已完成` pose)
    if (isGrazing && !airborne) {
      const grassCol = rgbaCss(palette.chambers.done.rgb, palette.isDark ? 0.78 : 0.72);
      const nibble = chewWave * 0.32;
      ctx.save();
      ctx.strokeStyle = grassCol;
      ctx.lineWidth = 0.95;
      ctx.lineCap = "round";
      ctx.beginPath();
      // Three delicate curved 1px sage grass blades nibbled beside muzzle
      ctx.moveTo(8.3, 0.85);
      ctx.quadraticCurveTo(7.9 + nibble * 0.5, -0.35, 7.3 + nibble, -1.25);
      ctx.moveTo(9.35, 0.85);
      ctx.quadraticCurveTo(9.55 + nibble * 0.6, -0.55, 9.95 + nibble, -1.75);
      ctx.moveTo(10.35, 0.85);
      ctx.quadraticCurveTo(10.85 + nibble * 0.5, -0.25, 11.45 + nibble * 0.8, -1.1);
      ctx.stroke();
      ctx.restore();

      // Lowered slender open-contour neck bridge connecting front chest wool down toward grazing head
      ctx.fillStyle = paperFill;
      ctx.beginPath();
      ctx.moveTo(4.2, -6.0);
      ctx.quadraticCurveTo(6.3, -5.5, 7.1, -3.8);
      ctx.lineTo(5.1, -2.1);
      ctx.quadraticCurveTo(4.1, -3.2, 3.6, -4.3);
      ctx.closePath();
      ctx.fill();

      ctx.strokeStyle = ink;
      ctx.lineWidth = 1.15;
      ctx.beginPath();
      ctx.moveTo(4.7, -6.1);
      ctx.quadraticCurveTo(6.2, -5.4, 6.7, -4.2);
      ctx.moveTo(4.2, -3.5);
      ctx.quadraticCurveTo(4.8, -2.7, 5.2, -2.2);
      ctx.stroke();
    }

    // 7. Slender open-contour profile head + tipped drooping ear + solid dot eye & nose
    //    (ZERO dark head fill — pure Collie `icon.svg` open monoline pen language!)
    //    Distinct silhouettes by pose:
    //    - "alert"   (`待拍板`): upright head raised attentively toward Collie/gate
    //    - "active"  (`工作中`): forward-leaning brisk trotting head
    //    - "grazing" (`已完成`): head & neck tilted cleanly down toward sage grass blades with relaxed chewing nod
    const headX = isGrazing ? 6.15 : isAlert ? 5.45 : airborne ? 5.85 : 5.75;
    const headY = isGrazing
      ? -3.15 + chewWave * 0.28
      : isAlert
        ? -7.55
        : airborne
          ? -6.4
          : -6.15;
    const headTilt = isGrazing
      ? 0.76 + chewWave * 0.11
      : isAlert
        ? -0.20
        : airborne
          ? -0.06
          : 0.08;

    ctx.save();
    if (typeof ctx.translate === "function") {
      ctx.translate(headX, headY);
    }
    if (headTilt && typeof ctx.rotate === "function") {
      ctx.rotate(headTilt);
    }

    // Warm-paper occlusion mask for slender profile head & tapered muzzle
    ctx.fillStyle = paperFill;
    ctx.beginPath();
    ctx.moveTo(-1.4, -1.5);
    ctx.quadraticCurveTo(0.8, -2.1, 2.5, -0.9);
    ctx.quadraticCurveTo(3.9, -0.3, 4.4, 0.35);
    ctx.quadraticCurveTo(4.0, 1.35, 2.0, 1.4);
    ctx.quadraticCurveTo(0.1, 1.5, -1.3, 0.9);
    ctx.closePath();
    ctx.fill();

    // Open-contour profile forehead -> slender tapered muzzle -> chin
    ctx.strokeStyle = ink;
    ctx.lineWidth = 1.18;
    ctx.beginPath();
    ctx.moveTo(-0.9, -1.55);
    ctx.quadraticCurveTo(1.0, -2.0, 2.6, -0.85);
    ctx.quadraticCurveTo(3.8, -0.25, 4.35, 0.3);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(4.35, 0.3);
    ctx.quadraticCurveTo(3.6, 1.4, 1.75, 1.35);
    ctx.quadraticCurveTo(0.4, 1.35, -0.6, 1.7);
    ctx.stroke();

    // Tiny tipped drooping ear + subtle inner fold tick (echoing `icon.svg` ear motif)
    ctx.fillStyle = paperFill;
    ctx.beginPath();
    ctx.moveTo(-0.5, -1.2);
    ctx.quadraticCurveTo(-2.3, -1.5, -2.9, 0.15);
    ctx.quadraticCurveTo(-1.5, 0.65, -0.4, -0.25);
    ctx.closePath();
    ctx.fill();

    ctx.strokeStyle = ink;
    ctx.lineWidth = 1.12;
    ctx.beginPath();
    ctx.moveTo(-0.45, -1.25);
    ctx.quadraticCurveTo(-2.35, -1.45, -2.85, 0.15);
    ctx.quadraticCurveTo(-1.75, 0.45, -1.1, -0.15);
    ctx.stroke();

    // Single solid ink dot eye + tiny solid ink dot nose (matching `icon.svg` circle dots)
    ctx.fillStyle = ink;
    ctx.beginPath();
    ctx.arc(1.25, -0.35, 0.62, 0, Math.PI * 2);
    ctx.fill();

    ctx.beginPath();
    ctx.arc(4.3, 0.32, 0.68, 0, Math.PI * 2);
    ctx.fill();

    ctx.restore();
    ctx.restore();
  }

  function drawZoneOverflowTag(ctx, zoneKey, overflowCount, palette) {
    if (!overflowCount || overflowCount <= 0) return;
    const z = CHAMBERS[zoneKey];
    const zCol = palette.chambers[zoneKey];
    if (!z || !zCol) return;

    const label = `+${overflowCount}`;
    const cx = z.x1 - 15;
    const cy = 28;
    const w = label.length >= 3 ? 22 : 18;
    const h = 12;

    ctx.save();
    ctx.fillStyle = palette.overflowBg;
    ctx.strokeStyle = rgbaCss(zCol.rgb, 0.42);
    ctx.lineWidth = 0.85;
    const x0 = cx - w / 2;
    const y0 = cy - h / 2;
    const r = 6;
    ctx.beginPath();
    ctx.moveTo(x0 + r, y0);
    ctx.lineTo(x0 + w - r, y0);
    ctx.quadraticCurveTo(x0 + w, y0, x0 + w, y0 + r);
    ctx.quadraticCurveTo(x0 + w, y0 + h, x0 + w - r, y0 + h);
    ctx.quadraticCurveTo(x0, y0 + h, x0, y0 + r);
    ctx.quadraticCurveTo(x0, y0, x0 + r, y0);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = zCol.hex;
    ctx.font = '600 8px "Google Sans Code", "SF Mono", Menlo, ui-monospace, monospace';
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(label, cx, cy + 0.4);
    ctx.restore();
  }

  /**
   * Open-contour monoline Border Collie (边牧) strictly derived from official Collie `/icon.svg`:
   * Pure warm-paper/cream occlusion mask (`#FFFDF9` light / dark card surface dark) + crisp
   * 1.25–1.35px round-cap open ink contours (`palette.ink`): long fine tapered muzzle, solid dot
   * nose & dot eye, tall pointed tipped ear with inner fold (`M38.4 10l-3.6 3.2` motif), layered
   * curved chest ruff strokes, agile crouched/trotting profile body, and sweeping plumed tail
   * with delicate fur-flow strokes. Faces movement/herding direction cleanly via `ctx.scale`.
   */
  function drawBorderCollie(ctx, col, palette, clockSec) {
    if (!col) return;
    const facing = col.facing >= 0 ? 1 : -1;
    const posture = col.posture || "idle";
    const isSprint = posture === "sprint";
    const isCrouch = posture === "crouch";
    const isPatrol = posture === "patrol";

    const paperFill = palette.figureFill || palette.paperBg;
    const ink = palette.ink;

    const breathY = state.reducedMotion ? 0 : Math.sin(clockSec * 2.6) * 0.32;
    const bodyY = isCrouch
      ? -5.4
      : isSprint
        ? -6.6 - Math.abs(Math.sin(col.gaitPhase)) * 1.1
        : -6.8 + breathY;
    const stride = isSprint
      ? Math.sin(col.gaitPhase) * 4.4
      : isPatrol
        ? Math.sin(col.gaitPhase) * 2.2
        : 0;
    const tailWag = Math.sin(col.tailPhase) * (isSprint ? 1.15 : 2.1);

    // Head anchor derived directly from `collie_official_icon.svg` (mirrored to face +x)
    const hx = isCrouch ? 8.3 : isSprint ? 8.6 : 7.8;
    const hy = isCrouch ? bodyY - 2.1 : isSprint ? bodyY - 2.7 : bodyY - 3.3;

    // Key mirrored `icon.svg` landmark points (scale ~0.29 of 64x64 viewBox)
    const muzzleX = hx + 7.1;
    const muzzleY = hy + 0.15;
    const stopX = hx + 2.2;
    const stopY = hy - 1.65;
    const crownX = hx - 0.25;
    const crownY = hy - 3.35;
    const earTipX = hx - 1.3;
    const earTipY = hy - 6.1;
    const earFoldX = hx - 0.25;
    const earFoldY = hy - 5.15;
    const napeX = hx - 3.1;
    const napeY = hy - 3.05;
    const chinX = hx + 1.65;
    const chinY = hy + 2.18;

    // Sweeping plumed tail control & tip
    const tailBaseX = -7.2;
    const tailBaseY = bodyY - 1.2;
    const tailMidX = -11.4;
    const tailMidY = isSprint ? bodyY - 0.3 : bodyY - 0.9 + tailWag * 0.45;
    const tailEndX = -15.6;
    const tailEndY = isSprint ? bodyY - 2.0 + tailWag * 0.35 : bodyY - 3.2 + tailWag;

    ctx.save();
    if (typeof ctx.translate === "function") {
      ctx.translate(col.x, col.y);
    }

    // 1. Subtle ground shadow beneath Border Collie
    ctx.fillStyle = palette.isDark ? "rgba(0, 0, 0, 0.32)" : "rgba(28, 25, 23, 0.11)";
    ctx.beginPath();
    ctx.ellipse(0.6, 0.95, isSprint ? 11.4 : 10.2, 1.55, 0, 0, Math.PI * 2);
    ctx.fill();

    // Flip horizontally to face movement/herding direction (base artwork faces right +1)
    if (facing < 0 && typeof ctx.scale === "function") {
      ctx.scale(-1, 1);
    }

    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    // 2. Far-side agile legs (open monoline behind occlusion mask)
    ctx.strokeStyle = ink;
    ctx.lineWidth = 1.15;
    const farHindFootX = isCrouch ? -8.4 : -7.6 - stride * 0.85;
    const farFrontFootX = isCrouch ? 6.2 : 5.2 + stride * 0.85;
    ctx.beginPath();
    ctx.moveTo(-6.3, bodyY + 0.6);
    ctx.quadraticCurveTo(-7.6 - stride * 0.3, bodyY + 3.4, farHindFootX, 0.25);
    ctx.moveTo(4.6, bodyY + 1.1);
    ctx.quadraticCurveTo(5.1 + stride * 0.35, bodyY + 3.6, farFrontFootX, 0.25);
    ctx.stroke();

    // 3. Pure warm-paper/cream occlusion mask (head + ruff + torso + plumed tail)
    //    Occludes background hill & fence lines cleanly without any dark fill blob!
    ctx.fillStyle = paperFill;

    // 3a. Plumed tail paper mask
    ctx.beginPath();
    ctx.moveTo(tailBaseX, tailBaseY - 0.5);
    ctx.quadraticCurveTo(tailMidX, tailMidY - 2.0, tailEndX, tailEndY);
    ctx.quadraticCurveTo(tailMidX + 0.5, tailMidY + 1.8, tailBaseX + 0.4, tailBaseY + 1.6);
    ctx.closePath();
    ctx.fill();

    // 3b. Unified head, pointed ear, arched neck, chest ruff & agile torso paper mask
    ctx.beginPath();
    ctx.moveTo(muzzleX, muzzleY);
    ctx.quadraticCurveTo(hx + 4.4, hy - 0.7, stopX, stopY);
    ctx.quadraticCurveTo(hx + 0.9, hy - 2.9, crownX, crownY);
    ctx.lineTo(earTipX, earTipY);
    ctx.lineTo(napeX, napeY);
    ctx.quadraticCurveTo(hx - 5.2, bodyY - 2.9, -1.6, bodyY - 2.5);
    ctx.quadraticCurveTo(-5.8, bodyY - 2.5, -7.6, bodyY - 0.8);
    ctx.quadraticCurveTo(-8.2, bodyY + 1.2, -5.8, bodyY + 2.0);
    ctx.quadraticCurveTo(-1.2, bodyY + 1.5, 4.4, bodyY + 2.3);
    ctx.quadraticCurveTo(hx + 0.7, bodyY + 2.5, hx + 0.9, hy + 3.9);
    ctx.quadraticCurveTo(hx + 1.7, hy + 2.9, chinX, chinY);
    ctx.quadraticCurveTo(hx + 4.3, hy + 1.4, muzzleX, muzzleY);
    ctx.closePath();
    ctx.fill();

    // 4. Sweeping curved plumed tail (open monoline contour + 2 delicate fur-flow strokes)
    ctx.strokeStyle = ink;
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.moveTo(tailBaseX - 0.2, tailBaseY - 0.3);
    ctx.quadraticCurveTo(tailMidX, tailMidY - 1.5, tailEndX, tailEndY);
    ctx.quadraticCurveTo(tailMidX + 0.4, tailMidY + 1.35, tailBaseX - 0.8, tailBaseY + 1.55);
    ctx.stroke();

    // Delicate inner tail plume fur-flow strokes
    ctx.lineWidth = 0.95;
    ctx.beginPath();
    ctx.moveTo(tailBaseX - 2.1, tailBaseY + 0.3);
    ctx.quadraticCurveTo(tailMidX + 0.3, tailMidY + 0.1, tailEndX + 2.1, tailEndY + 0.2);
    ctx.moveTo(tailMidX + 1.2, tailMidY + 0.75);
    ctx.quadraticCurveTo(tailMidX - 1.1, tailMidY + 0.9, tailEndX + 1.6, tailEndY + 0.7);
    ctx.stroke();

    // 5. Open-contour monoline torso (backline -> hip & tucked athletic tummy)
    ctx.strokeStyle = ink;
    ctx.lineWidth = 1.32;
    ctx.beginPath();
    // Main Collie dorsal silhouette: muzzle -> forehead -> pointed ear -> nape -> sleek back -> hip
    ctx.moveTo(muzzleX, muzzleY);
    ctx.quadraticCurveTo(hx + 4.4, hy - 0.65, stopX, stopY);
    ctx.quadraticCurveTo(hx + 0.95, hy - 2.85, crownX, crownY);
    ctx.lineTo(earTipX, earTipY);
    ctx.lineTo(napeX, napeY);
    ctx.quadraticCurveTo(hx - 4.7, bodyY - 2.9, -1.6, bodyY - 2.45);
    ctx.quadraticCurveTo(-5.8, bodyY - 2.45, -7.5, bodyY - 0.85);
    ctx.quadraticCurveTo(-8.0, bodyY + 0.4, -7.0, bodyY + 1.6);
    ctx.stroke();

    // Signature Collie `icon.svg` tipped-ear inner fold (`M38.4 10l-3.6 3.2` motif!)
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.moveTo(earTipX, earTipY);
    ctx.lineTo(earFoldX, earFoldY);
    ctx.stroke();

    // Lower jaw -> chin -> 3-tuft cascading front chest ruff (direct `icon.svg` DNA!)
    ctx.lineWidth = 1.28;
    ctx.beginPath();
    ctx.moveTo(muzzleX, muzzleY);
    ctx.quadraticCurveTo(hx + 5.7, hy + 1.35, hx + 4.2, hy + 1.3);
    ctx.quadraticCurveTo(hx + 2.8, hy + 1.3, chinX, chinY);
    ctx.stroke();

    // Cascading chest ruff scallops (`M28.3 38.5c-.4 2.8.6 4.6 2.6 5.8-.8 2.2-.2 4.2 1.8 5.6...`)
    ctx.lineWidth = 1.22;
    ctx.beginPath();
    ctx.moveTo(chinX, chinY);
    ctx.quadraticCurveTo(hx + 1.8, hy + 3.2, hx + 0.9, hy + 3.85);
    ctx.quadraticCurveTo(hx + 1.15, hy + 4.7, hx + 0.35, hy + 5.3);
    ctx.quadraticCurveTo(hx + 0.45, hy + 6.0, hx - 0.25, hy + 6.45);
    ctx.stroke();

    // 3 layered inner curved neck/chest mane strokes (`M37 37c2 2.4...` & `M44 35c2.2 2.6...`)
    ctx.lineWidth = 1.02;
    ctx.beginPath();
    ctx.moveTo(hx - 0.85, hy + 1.75);
    ctx.quadraticCurveTo(hx - 1.45, hy + 2.95, hx - 1.3, hy + 4.15);
    ctx.moveTo(hx - 2.65, hy + 1.15);
    ctx.quadraticCurveTo(hx - 3.35, hy + 2.45, hx - 3.15, hy + 3.75);
    ctx.moveTo(hx - 4.1, hy + 1.75);
    ctx.quadraticCurveTo(hx - 4.65, hy + 2.8, hx - 4.35, hy + 3.85);
    ctx.stroke();

    // Open-contour athletic tummy line (leaves airy open breaks near shoulders/thighs)
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.moveTo(4.0, bodyY + 2.1);
    ctx.quadraticCurveTo(-0.4, bodyY + 1.55, -4.3, bodyY + 1.75);
    ctx.stroke();

    // 6. Near-side expressive moving legs (open monoline with subtle hock/paw curve)
    const hindFootX = isCrouch ? -6.7 : -5.5 + stride;
    const frontFootX = isCrouch ? 8.3 : 6.4 - stride;
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    // Near hind leg with subtle Border Collie hock angle + paw flick
    ctx.moveTo(-5.3, bodyY + 0.7);
    ctx.quadraticCurveTo(-6.6 + stride * 0.35, bodyY + 3.3, hindFootX, 0.35);
    ctx.lineTo(hindFootX + 1.15, 0.35);
    // Near front leg with agile shoulder stride + paw flick
    ctx.moveTo(5.3, bodyY + 1.1);
    ctx.quadraticCurveTo(5.9 - stride * 0.35, bodyY + 3.5, frontFootX, 0.35);
    ctx.lineTo(frontFootX + 1.15, 0.35);
    ctx.stroke();

    // 7. Two signature `icon.svg` solid ink dots: focused eye dot + crisp muzzle-tip nose dot
    ctx.fillStyle = ink;
    ctx.beginPath();
    ctx.arc(hx + 1.0, hy - 1.38, 0.72, 0, Math.PI * 2);
    ctx.fill();

    ctx.beginPath();
    ctx.arc(muzzleX - 0.12, muzzleY + 0.04, 0.92, 0, Math.PI * 2);
    ctx.fill();

    ctx.restore();
  }

  function drawCollieDust(ctx, dustList, palette) {
    if (!Array.isArray(dustList) || dustList.length === 0) return;
    ctx.save();
    for (const d of dustList) {
      ctx.fillStyle = rgbaCss(palette.dustRgb, d.alpha);
      ctx.beginPath();
      ctx.arc(d.x, d.y, d.r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  function drawLandingBounceEffect(ctx, bounces, palette) {
    if (!Array.isArray(bounces) || bounces.length === 0) return;
    ctx.save();
    for (const b of bounces) {
      const zCol = palette.chambers[b.zone] || palette.chambers.running;
      const r = 3.2 + b.progress * 7.0;
      ctx.strokeStyle = rgbaCss(zCol.rgb, 0.52 * b.alpha);
      ctx.lineWidth = 0.9;
      ctx.beginPath();
      ctx.ellipse(b.x, b.y + 0.5, r, r * 0.34, 0, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }

  /**
   * State Transition Herding Arc & Leaping Cloud-Sheep:
   * Crisp dashed parabolic arc soaring across the wooden fence(s) with open V-arrowhead
   * and an airborne cloud-sheep rotating along the parabolic tangent!
   */
  function drawHerdingArcLeap(ctx, fl, palette) {
    const src = CHAMBERS[fl.from];
    const tgt = CHAMBERS[fl.to];
    if (!src || !tgt) return;

    const tgtCol = palette.chambers[fl.to] || palette.chambers.running;
    const srcPt = Physics.pickZoneAnchorPoint(fl.from, state.displayCounts[fl.from] + 1, "source");
    const tgtPt = Physics.pickZoneAnchorPoint(fl.to, state.displayCounts[fl.to], "target");

    const p0 = { x: srcPt.x, y: srcPt.y - 6 };
    const p1 = { x: tgtPt.x, y: tgtPt.y - 4 };
    const isLongSpan = Math.abs(p1.x - p0.x) > 130;
    const targetApexY = isLongSpan ? 15 : 22;
    const pc = {
      x: (p0.x + p1.x) / 2,
      y: clamp(2 * targetApexY - 0.5 * (p0.y + p1.y), -34, 24),
    };

    const fade = clamp(Math.sin(fl.progress * Math.PI) * 1.45, 0.18, 1);

    ctx.save();

    // 1. Crisp dashed parabolic trajectory arc leaping over the wooden fence
    ctx.save();
    ctx.setLineDash([3.2, 2.8]);
    ctx.strokeStyle = rgbaCss(tgtCol.rgb, 0.74 * fade);
    ctx.lineWidth = 1.1;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(p0.x, p0.y);
    ctx.quadraticCurveTo(pc.x, pc.y, p1.x, p1.y - 2.5);
    ctx.stroke();
    ctx.restore();

    // 2. Clean open V-arrowhead pointing into the target meadow zone
    const endTip = evalQuadBezier(p0, pc, p1, 0.92);
    const tang = evalQuadBezierTangent(p0, pc, p1, 0.92);
    const ang = Math.atan2(tang.dy, tang.dx);
    const headLen = 4.4;
    ctx.save();
    ctx.strokeStyle = rgbaCss(tgtCol.rgb, 0.86 * fade);
    ctx.lineWidth = 1.15;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    ctx.moveTo(endTip.x - headLen * Math.cos(ang - 0.56), endTip.y - headLen * Math.sin(ang - 0.56));
    ctx.lineTo(endTip.x, endTip.y);
    ctx.lineTo(endTip.x - headLen * Math.cos(ang + 0.56), endTip.y - headLen * Math.sin(ang + 0.56));
    ctx.stroke();
    ctx.restore();

    // 3. Airborne leaping cloud-sheep following the parabolic arc & tangent tilt
    const leapRaw = clamp((fl.progress - 0.16) / 0.64, 0, 1);
    if (leapRaw > 0.01 && leapRaw < 0.99) {
      const leapU = leapRaw * leapRaw * (3 - 2 * leapRaw);
      const pt = evalQuadBezier(p0, pc, p1, leapU);
      const sheepTang = evalQuadBezierTangent(p0, pc, p1, leapU);
      const facing = fl.dir >= 0 ? 1 : -1;
      const slopeAng = Math.atan2(sheepTang.dy, Math.max(8, Math.abs(sheepTang.dx)));
      const tiltRad = clamp(slopeAng * 0.40, -0.34, 0.34) * facing;

      drawCloudSheep(ctx, pt.x, pt.y + 4.5, {
        facing,
        scale: 0.96,
        zoneRgb: tgtCol.rgb,
        pose: "leap",
        tiltRad,
        palette,
      });
    }

    ctx.restore();
  }

  function isCanvasZeroSized() {
    if (typeof window.innerWidth === "number" && typeof window.innerHeight === "number") {
      if (window.innerWidth <= 0 || window.innerHeight <= 0) return true;
    }
    const target = dom.tanksCanvas || dom.tanksStage;
    if (target && typeof target.getBoundingClientRect === "function") {
      const rect = target.getBoundingClientRect();
      if (rect && (rect.width <= 0 || rect.height <= 0)) {
        return true;
      }
    }
    return false;
  }

  function forceCanvasRepaint() {
    if (!dom.tanksCanvas) return false;
    if (isCanvasZeroSized()) {
      state.vessels.wasZeroSized = true;
      return false;
    }
    state.vessels.forceResize = true;
    state.vessels.wasZeroSized = false;
    state.vessels.lastFrameAt = 0;
    const nowSec = (typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now()) / 1000;
    renderVesselsCanvas(nowSec, 0);
    requestRenderFrame();
    updatePipeHighlightAndGeometry();
    return true;
  }

  function renderVesselsCanvas(nowSec, dtSec) {
    const canvas = dom.tanksCanvas;
    if (!canvas) return false;
    if (isCanvasZeroSized()) {
      state.vessels.wasZeroSized = true;
      return false;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return false;

    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const targetW = Math.round(CANVAS_W * dpr);
    const targetH = Math.round(CANVAS_H * dpr);
    if (state.vessels.forceResize || canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
      state.vessels.forceResize = false;
    }
    state.vessels.wasZeroSized = false;

    const palette = PALETTES[state.theme] || PALETTES["warm-light"];

    const reducedMotion = Boolean(state.reducedMotion);

    // 1. Step physics (static crisp frame when `prefers-reduced-motion: reduce` is enabled)
    const stepDt = reducedMotion ? 0 : dtSec;
    if (!reducedMotion) {
      state.vessels.simClockSec += stepDt;
    }
    const clockSec = reducedMotion ? 0 : state.vessels.simClockSec || nowSec;

    const flowStep = reducedMotion
      ? { activeFlows: [], newlyArrived: [] }
      : Physics.stepFlows(state.vessels.flowTracker, stepDt);
    state.vessels.lastActiveFlows = flowStep.activeFlows;

    // Detect exact airborne sheep touchdown (`p >= 0.78`) -> arrival bounce + readout pulse!
    const liveFlowIdSet = new Set();
    const inFlightHideTarget = { pending: 0, running: 0, done: 0 };
    for (const fl of flowStep.activeFlows) {
      liveFlowIdSet.add(fl.id);
      if (fl.progress < 0.78 && !fl.keepCounts) {
        inFlightHideTarget[fl.to] = (inFlightHideTarget[fl.to] || 0) + 1;
      }
      if (fl.progress >= 0.78 && !state.vessels.landedFlowIds.has(fl.id)) {
        state.vessels.landedFlowIds.add(fl.id);
        const tgtPt = Physics.pickZoneAnchorPoint(fl.to, state.displayCounts[fl.to], "target");
        Physics.spawnSheepLandingBounce(state.vessels.herding, fl.to, tgtPt.x, tgtPt.y);
        spawnLandingRipple(fl.to);
        pulseMetricBadge(fl.to);
      }
    }
    for (const oldId of Array.from(state.vessels.landedFlowIds)) {
      if (!liveFlowIdSet.has(oldId)) {
        state.vessels.landedFlowIds.delete(oldId);
      }
    }

    const herdState = Physics.stepHerdingController(state.vessels.herding, {
      dtSec: stepDt,
      clockSec,
      counts: state.displayCounts,
      activeFlows: flowStep.activeFlows,
    });

    if (!reducedMotion && state.vessels.landingRipples.length > 0) {
      const nextRipples = [];
      for (const rp of state.vessels.landingRipples) {
        rp.age += stepDt;
        if (rp.age < rp.duration) {
          nextRipples.push(rp);
        }
      }
      state.vessels.landingRipples = nextRipples;
    }

    // Map active arrival bounces by zone so landing sheep gets a lively arrival hop!
    const bounceHopByZone = { pending: 0, running: 0, done: 0 };
    if (herdState && Array.isArray(herdState.bounces)) {
      for (const b of herdState.bounces) {
        bounceHopByZone[b.zone] = Math.max(bounceHopByZone[b.zone] || 0, b.hop || 0);
      }
    }

    // 2. Paint Scheme B Editorial Ink-Line Meadow Canvas at crisp DPR
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, CANVAS_W, CANVAS_H);

    // 2a. Warm Paper Surface, 3-Zone Monoline Weather Sky, Rolling Hill Contour & Botanical Grass Ticks
    drawMeadowBackground(ctx, palette, clockSec, state.displayCounts.running);

    // 2b. Two Minimal 2-Rail Wooden Fences dividing the 3 state zones + Layer 3 Gate Badge
    drawWoodenFence(ctx, FENCE_LEFT_X, palette);
    drawWoodenFence(ctx, FENCE_RIGHT_X, palette);
    drawFenceDepBadge(ctx, palette, clockSec);

    // 2c. Hand-Drawn Cloud-Sheep Silhouettes (exact 1:1 for 0..10 + compact `+N` ink tag)
    for (const key of Physics.TANK_BUCKETS) {
      const rawCnt = state.displayCounts[key] || 0;
      const visibleCnt = Math.max(0, rawCnt - (inFlightHideTarget[key] || 0));
      const zoneData = Physics.computeMeadowSheepSlots(key, visibleCnt);
      const zCol = palette.chambers[key];
      const maxIdx = zoneData.slots.length - 1;

      for (let i = 0; i < zoneData.slots.length; i += 1) {
        const s = zoneData.slots[i];
        let pose = "grazing";
        let bobY = 0;
        let legSwing = 0;
        let chewPhase = 0;

        if (key === "running") {
          pose = "active";
          if (!reducedMotion) {
            bobY = -Math.abs(Math.sin(clockSec * 3.1 + s.phase)) * 0.92;
            legSwing = Math.sin(clockSec * 4.8 + s.phase) * 0.82;
          }
        } else if (key === "pending") {
          pose = "alert";
          if (!reducedMotion) {
            bobY = Math.sin(clockSec * 1.45 + s.phase) * 0.24;
          }
        } else {
          pose = "grazing";
          chewPhase = reducedMotion ? 0 : clockSec * 1.65 + s.phase * 1.3;
          if (!reducedMotion) {
            bobY = Math.sin(clockSec * 0.95 + s.phase) * 0.14;
          }
        }

        // Apply arrival bounce to the newest arriving sheep in this zone
        if (!reducedMotion && i === maxIdx && bounceHopByZone[key] > 0) {
          bobY -= bounceHopByZone[key];
        }

        drawCloudSheep(ctx, s.x, s.y, {
          facing: s.facing,
          scale: s.scale,
          zoneRgb: zCol.rgb,
          pose,
          chewPhase,
          bobY,
          legSwing,
          palette,
        });
      }

      if (zoneData.overflow > 0) {
        drawZoneOverflowTag(ctx, key, zoneData.overflow, palette);
      }
    }

    // 2d. Landing hoof bounce ripples
    if (!reducedMotion && herdState && herdState.bounces && herdState.bounces.length > 0) {
      drawLandingBounceEffect(ctx, herdState.bounces, palette);
    }

    // 2e. Border Collie trailing ink dust dots + Expressive 1px Ink-Line Border Collie
    if (herdState) {
      if (!reducedMotion) {
        drawCollieDust(ctx, herdState.dust, palette);
      }
      drawBorderCollie(ctx, herdState.collie, palette, clockSec);
    }

    // 2f. Active State Transition Herding Arc & Leaping Cloud-Sheep
    for (const fl of flowStep.activeFlows) {
      drawHerdingArcLeap(ctx, fl, palette);
    }

    ctx.restore();

    // 3. Respect `prefers-reduced-motion: reduce` (render crisp static meadow, no 60 FPS loop)
    if (reducedMotion) return false;
    const totalVisible =
      (state.displayCounts.pending || 0) +
      (state.displayCounts.running || 0) +
      (state.displayCounts.done || 0);
    if (totalVisible > 0) return true;
    if (state.activeDepDone && state.activeDepDone.count > 0) return true;
    if (flowStep.activeFlows.length > 0) return true;
    if (herdState && ((herdState.dust && herdState.dust.length > 0) || (herdState.bounces && herdState.bounces.length > 0))) {
      return true;
    }
    return false;
  }

  function hitTestDepNodeAtPoint(x, y) {
    if (!state.activeDepDone || state.activeDepDone.count <= 0) return false;
    const dx = x - DEP_NODE_X;
    const dy = y - DEP_NODE_Y;
    return dx * dx + dy * dy <= DEP_NODE_HIT_R * DEP_NODE_HIT_R;
  }

  function hitTestChamberAtPoint(x, y) {
    if (y < 6 || y > CANVAS_H || x < 0 || x > CANVAS_W) return null;
    if (x < FENCE_LEFT_X) return "pending";
    if (x < FENCE_RIGHT_X) return "running";
    return "done";
  }

  function animationTick(tsMs) {
    state.vessels.rafId = 0;
    const nowSec = (tsMs || performance.now()) / 1000;
    const dtSec = state.vessels.lastFrameAt
      ? clamp(nowSec - state.vessels.lastFrameAt, 0.001, 1 / 30)
      : 1 / 60;
    state.vessels.lastFrameAt = nowSec;

    const keepRunning = renderVesselsCanvas(nowSec, dtSec);
    if (keepRunning) {
      state.vessels.rafId = window.requestAnimationFrame(animationTick);
    } else {
      state.vessels.lastFrameAt = 0;
    }
  }

  function requestRenderFrame() {
    if (!state.vessels.rafId) {
      state.vessels.rafId = window.requestAnimationFrame(animationTick);
    }
  }

  /* ---------- Direct Zone 3-State Filter & Real-Time Pulse Strip ---------- */

  function setHoveredChamber(nextChamber) {
    if (state.hoveredChamber === nextChamber) return;
    state.hoveredChamber = nextChamber;
    const cols = [
      { key: "pending", col: dom.buretteColPending },
      { key: "running", col: dom.buretteColRunning },
      { key: "done", col: dom.buretteColDone },
    ];
    for (const item of cols) {
      if (item.col) {
        item.col.setAttribute("data-hovered", String(nextChamber === item.key));
      }
    }
    requestRenderFrame();
  }

  function updateFilterBar() {
    const active = state.activeBucketFilter;
    const cols = [
      { key: "pending", col: dom.buretteColPending },
      { key: "running", col: dom.buretteColRunning },
      { key: "done", col: dom.buretteColDone },
    ];
    for (const b of cols) {
      const isOn = active === b.key;
      if (b.col) {
        b.col.setAttribute("data-active", String(isOn));
        b.col.setAttribute("aria-selected", String(isOn));
        b.col.setAttribute("aria-pressed", String(isOn));
      }
    }
    if (dom.btnTabAll) {
      dom.btnTabAll.setAttribute(
        "aria-selected",
        String(!active && !state.depDoneFilter)
      );
    }
    updateCapillaryDepControl();
  }

  function updateCapillaryDepControl() {
    const info = state.activeDepDone || { count: 0, hasPendingDep: false, hasRunningDep: false };
    const cnt = Math.max(0, Number(info.count) || 0);
    if (cnt === 0 && state.depDoneFilter) {
      state.depDoneFilter = false;
    }
    if (dom.btnCapillaryDep) {
      dom.btnCapillaryDep.hidden = cnt <= 0;
      dom.btnCapillaryDep.setAttribute("data-active", String(state.depDoneFilter && cnt > 0));
      dom.btnCapillaryDep.setAttribute("aria-pressed", String(state.depDoneFilter && cnt > 0));
      dom.btnCapillaryDep.setAttribute("data-tone", info.hasPendingDep ? "pending" : "running");
      dom.btnCapillaryDep.title = `有 ${cnt} 项已完成话题正被活跃任务依赖，点击筛选`;
      dom.btnCapillaryDep.setAttribute(
        "aria-label",
        `有 ${cnt} 项已完成话题正被活跃任务依赖，点击筛选`
      );
    }
    if (dom.depFilterBar) {
      dom.depFilterBar.hidden = !(state.depDoneFilter && cnt > 0);
    }
    if (dom.depFilterText) {
      dom.depFilterText.textContent = `筛选：被活跃任务依赖的已完成 (${cnt})`;
    }
  }

  function setBucketTab(bucketKey) {
    const normalized = bucketKey ? Physics.normalizeBucketName(bucketKey) : null;
    state.activeBucketFilter = normalized && normalized !== "archived" ? normalized : null;
    state.depDoneFilter = false;
    updateFilterBar();
    if (state.effectiveSnapshot) {
      renderPipeTree(state.effectiveSnapshot);
    }
    requestRenderFrame();
  }

  function toggleBucketFilter(bucketKey) {
    const next = state.activeBucketFilter === bucketKey ? null : bucketKey;
    setBucketTab(next);
  }

  function toggleDepDoneFilter() {
    if (!state.activeDepDone || state.activeDepDone.count <= 0) {
      if (state.depDoneFilter) {
        state.depDoneFilter = false;
        updateFilterBar();
        if (state.effectiveSnapshot) renderPipeTree(state.effectiveSnapshot);
      }
      return;
    }
    state.depDoneFilter = !state.depDoneFilter;
    if (state.depDoneFilter) {
      state.activeBucketFilter = null;
    }
    updateFilterBar();
    if (state.effectiveSnapshot) {
      renderPipeTree(state.effectiveSnapshot);
    }
    requestRenderFrame();
  }

  function computeFallbackPulse(snap) {
    const topics = snap && Array.isArray(snap.topics) ? snap.topics : [];
    const seenW = new Set();
    let runCnt = 0;
    let runningTasksCnt = 0;
    let routerBusyCnt = 0;
    let maxElapsed = 0;
    const timers = [];
    for (const t of topics) {
      if (!t) continue;
      if (t.bucket === "running") {
        runningTasksCnt += 1;
        if (t.router_busy) {
          routerBusyCnt += 1;
          maxElapsed = Math.max(
            maxElapsed,
            Math.max(0, Math.round(Number(t.router_busy_elapsed_sec || t.router_busy_since_sec) || 0))
          );
        }
      }
      for (const w of Array.isArray(t.workers) ? t.workers : []) {
        const wKey = String(w.name || "");
        if (wKey && seenW.has(wKey)) continue;
        if (wKey) seenW.add(wKey);
        if (w.status === "working" || w.status === "running" || w.state === "flying") {
          runCnt += 1;
          maxElapsed = Math.max(maxElapsed, Math.max(0, Math.round(Number(w.elapsed_sec) || 0)));
        }
      }
      for (const tm of Array.isArray(t.timers) ? t.timers : []) {
        if (tm && Number.isFinite(Number(tm.countdown_sec))) {
          timers.push({
            id: String(tm.id || ""),
            topic: String(t.topic || t.title || ""),
            spec: String(tm.spec || ""),
            next_run: String(tm.next_run || ""),
            next_time_hm: "",
            countdown_sec: Math.max(0, Math.round(Number(tm.countdown_sec) || 0)),
            text: String(tm.text || ""),
          });
        }
      }
    }
    timers.sort((a, b) => a.countdown_sec - b.countdown_sec);
    return {
      running_workers_count: runCnt,
      running_tasks_count: runningTasksCnt || runCnt,
      router_busy_count: routerBusyCnt,
      longest_running_sec: maxElapsed,
      blocked_count: 0,
      next_timer: timers[0] || null,
      completed_today_count: 0,
    };
  }

  function renderPulseStrip(pulseData) {
    const p = pulseData && typeof pulseData === "object" ? pulseData : {};
    const workerCnt = Math.max(0, Math.round(Number(p.running_workers_count) || 0));
    const routerBusyCnt = Math.max(0, Math.round(Number(p.router_busy_count) || 0));
    const runCnt = Math.max(
      0,
      Math.round(
        Number(
          p.running_tasks_count !== undefined && p.running_tasks_count !== null
            ? p.running_tasks_count
            : p.running_workers_count
        ) || 0
      )
    );
    const longestSec = Math.max(0, Math.round(Number(p.longest_running_sec) || 0));
    const blockedCnt = Math.max(0, Math.round(Number(p.blocked_count) || 0));
    const doneToday = Math.max(0, Math.round(Number(p.completed_today_count) || 0));
    const nextTimer = p.next_timer && typeof p.next_timer === "object" ? p.next_timer : null;

    // Cell 1: Active running tasks (aligned with 工作中 count) + longest elapsed
    if (dom.pulseRunning && dom.pulseRunningText) {
      dom.pulseRunning.setAttribute("data-busy", runCnt > 0 ? "true" : "false");
      if (runCnt > 0) {
        const durText = longestSec > 0 ? formatCompactDuration(longestSec) : "";
        dom.pulseRunningText.textContent = durText
          ? `${runCnt}在跑·最长${durText}`
          : `${runCnt}在跑`;
        const detail =
          routerBusyCnt > 0
            ? `（含 ${workerCnt} 后台 Worker + ${routerBusyCnt} Collie 处理中）`
            : "";
        dom.pulseRunning.title = durText
          ? `当前有 ${runCnt} 个运行中任务${detail}，最长已持续 ${durText}`
          : `当前有 ${runCnt} 个运行中任务${detail}`;
      } else {
        dom.pulseRunningText.textContent = "0 在跑";
        dom.pulseRunning.title = "当前有 0 个运行中任务";
      }
    }

    // Cell 2: Blocked/timeout alert OR soonest upcoming timer
    if (dom.pulseSchedule && dom.pulseScheduleText) {
      if (blockedCnt > 0) {
        dom.pulseSchedule.setAttribute("data-state", "blocked");
        dom.pulseScheduleText.textContent = `阻塞 ${blockedCnt} 项`;
        dom.pulseSchedule.title = `当前检测到 ${blockedCnt} 项明确阻塞或超时任务`;
      } else if (nextTimer) {
        dom.pulseSchedule.setAttribute("data-state", "timer");
        const cd = Math.max(0, Math.round(Number(nextTimer.countdown_sec) || 0));
        const hm = cleanText(nextTimer.next_time_hm || "");
        const timerLabel =
          cd > 0
            ? `临近定时 ${formatCompactDuration(cd)}后`
            : hm
              ? `临近定时 ${hm}`
              : `临近定时 ${formatCompactDuration(cd)}后`;
        dom.pulseScheduleText.textContent = timerLabel;
        const topicPart = cleanText(nextTimer.topic || nextTimer.id || "");
        const whenPart = hm
          ? `下一条定时任务将于 ${hm} 触发（约 ${formatCompactDuration(cd)} 后）`
          : `下一条定时任务将于约 ${formatCompactDuration(cd)} 后触发`;
        dom.pulseSchedule.title = topicPart ? `${whenPart} · ${topicPart}` : whenPart;
      } else {
        dom.pulseSchedule.setAttribute("data-state", "idle");
        dom.pulseScheduleText.textContent = "临近定时 无";
        dom.pulseSchedule.title = "当前无阻塞任务，暂无待触发的定时任务";
      }
    }

    // Cell 3: Completed today count (00:00 -> now)
    if (dom.pulseDoneToday && dom.pulseTodayText) {
      dom.pulseDoneToday.setAttribute("data-nonzero", doneToday > 0 ? "true" : "false");
      dom.pulseTodayText.textContent = doneToday > 0 ? `今日任务 +${doneToday}` : "今日任务 0";
      dom.pulseDoneToday.title = `今日 00:00 至今累计已完成 ${doneToday} 个后台任务`;
    }
  }

  /* ---------- Locate Topic in Parent Collie Native Topic Drawer ---------- */

  function hasCssClass(el, cls) {
    if (!el) return false;
    if (el.classList && typeof el.classList.contains === "function") {
      return el.classList.contains(cls);
    }
    return String(el.className || "").split(/\s+/).includes(cls);
  }

  function queryAllSafe(root, selector) {
    if (!root || typeof root.querySelectorAll !== "function") return [];
    try {
      return Array.from(root.querySelectorAll(selector) || []);
    } catch (_err) {
      return [];
    }
  }

  function queryOneSafe(root, selector) {
    if (!root || typeof root.querySelector !== "function") return null;
    try {
      return root.querySelector(selector);
    } catch (_err) {
      return null;
    }
  }

  function getRowAttrSafe(el, dataKey, attrName) {
    if (!el) return "";
    const dsVal = el.dataset && dataKey ? el.dataset[dataKey] : "";
    if (dsVal) return cleanText(dsVal);
    if (typeof el.getAttribute === "function" && attrName) {
      return cleanText(el.getAttribute(attrName) || "");
    }
    return "";
  }

  function isNavCollieActive(el) {
    if (!el) return false;
    const aria = typeof el.getAttribute === "function" ? cleanText(el.getAttribute("aria-current") || "") : "";
    return aria === "page" || hasCssClass(el, "on") || hasCssClass(el, "active");
  }

  function isInsideInertSubtree(el) {
    let cur = el;
    while (cur) {
      if (cur.inert === true) return true;
      if (typeof cur.hasAttribute === "function" && cur.hasAttribute("inert")) return true;
      cur = cur.parentElement || null;
    }
    return false;
  }

  function matchCollieThreadRow(rows, rootId, idCandidates, normTitle) {
    if (!Array.isArray(rows) || rows.length === 0) return null;

    const extractIds = (r) => ({
      pick: getRowAttrSafe(r, "thPick", "data-th-pick"),
      threadRoot: getRowAttrSafe(r, "threadRoot", "data-thread-root"),
      rootAttr: getRowAttrSafe(r, "rootId", "data-root-id"),
      latest: getRowAttrSafe(r, "thLatest", "data-th-latest"),
      focus: getRowAttrSafe(r, "thFocus", "data-th-focus"),
      dataId: getRowAttrSafe(r, "id", "data-id"),
    });

    if (rootId) {
      for (const r of rows) {
        const ids = extractIds(r);
        if (
          ids.pick === rootId ||
          ids.threadRoot === rootId ||
          ids.rootAttr === rootId ||
          ids.dataId === rootId
        ) {
          return { row: r, ids };
        }
      }
    }

    if (idCandidates.length > 0) {
      const idSet = new Set(idCandidates);
      for (const r of rows) {
        const ids = extractIds(r);
        if (
          (ids.pick && idSet.has(ids.pick)) ||
          (ids.latest && idSet.has(ids.latest)) ||
          (ids.focus && idSet.has(ids.focus)) ||
          (ids.threadRoot && idSet.has(ids.threadRoot)) ||
          (ids.rootAttr && idSet.has(ids.rootAttr)) ||
          (ids.dataId && idSet.has(ids.dataId))
        ) {
          return { row: r, ids };
        }
      }
    }

    if (normTitle) {
      for (const r of rows) {
        const thTopic = getRowAttrSafe(r, "thTopic", "data-th-topic");
        const titleEl = queryOneSafe(r, ".th-pop-title");
        const titleElText = cleanText(titleEl ? titleEl.textContent : "");
        const titleElAttr =
          titleEl && typeof titleEl.getAttribute === "function"
            ? cleanText(titleEl.getAttribute("title") || "")
            : "";
        const rowTitleAttr =
          typeof r.getAttribute === "function" ? cleanText(r.getAttribute("title") || "") : "";
        const rowTitleBase = rowTitleAttr ? cleanText(rowTitleAttr.split(" · ")[0]) : "";

        const candidates = [thTopic, titleElText, titleElAttr, rowTitleAttr, rowTitleBase];
        for (const cand of candidates) {
          if (cand && normKey(cand) === normTitle) {
            return { row: r, ids: extractIds(r) };
          }
        }
      }

      if (normTitle.length >= 4) {
        for (const r of rows) {
          const titleEl = queryOneSafe(r, ".th-pop-title");
          const rawTitle = cleanText(titleEl ? titleEl.textContent : "");
          if (rawTitle && (rawTitle.endsWith("…") || rawTitle.endsWith("..."))) {
            const stripped = rawTitle.replace(/(?:…|\.{3})+$/, "");
            const normPrefix = normKey(stripped);
            if (normPrefix.length >= 4 && normTitle.startsWith(normPrefix)) {
              return { row: r, ids: extractIds(r) };
            }
          }
        }
      }
    }

    return null;
  }

  function resolveThreadClickTarget(row) {
    if (!row) return null;
    const tag = String(row.tagName || "").toUpperCase();
    if (
      tag === "BUTTON" ||
      hasCssClass(row, "th-pop-item") ||
      Boolean(getRowAttrSafe(row, "thPick", "data-th-pick"))
    ) {
      return row;
    }
    return queryOneSafe(row, "button.th-pop-item, button[data-th-pick], .th-pop-item") || row;
  }

  function flashLocatedElementInDoc(el, win) {
    if (!el || typeof el.setAttribute !== "function") return;
    el.setAttribute("data-tr-locate-flash", "1");
    if (win && typeof win.setTimeout === "function") {
      win.setTimeout(() => {
        if (typeof el.removeAttribute === "function") {
          el.removeAttribute("data-tr-locate-flash");
        }
      }, 1500);
    }
  }

  /**
   * Read-only native Collie DOM click locator (used directly when opened inside same-origin
   * Collie Hub without inject.js listener, e.g. `/plugins/task-radar/`).
   */
  function locateTopicInDocument(doc, win, payload) {
    if (!doc || !payload || typeof payload !== "object") {
      return { ok: false, method: "none" };
    }
    const topic = cleanText(payload.topic || "");
    const rootId = cleanText(payload.rootId || payload.root_id || "");
    const entryId = cleanText(payload.entryId || payload.entry_id || "");
    const pendingEntryId = cleanText(payload.pendingEntryId || payload.pending_entry_id || "");
    const normTitle = normKey(topic);
    const idCandidates = [];
    for (const cid of [rootId, entryId, pendingEntryId]) {
      if (cid && !idCandidates.includes(cid)) idCandidates.push(cid);
    }

    const navCollie =
      typeof doc.getElementById === "function" ? doc.getElementById("nav-collie") : null;
    let navSwitched = false;
    const ensureNavCollieActive = () => {
      if (navCollie && !isNavCollieActive(navCollie) && typeof navCollie.click === "function") {
        navCollie.click();
        navSwitched = true;
      }
    };

    const collectThreadRows = () => {
      const listEl =
        typeof doc.getElementById === "function" ? doc.getElementById("collie-threads-list") : null;
      if (!listEl) return { listEl: null, rows: [] };
      const rawRows = queryAllSafe(
        listEl,
        ".th-pop-item[data-th-pick], .th-pop-item, [data-th-pick], [data-thread-root], [data-root-id]"
      );
      const seen = new Set();
      const rows = [];
      for (const r of rawRows) {
        if (r && !seen.has(r)) {
          seen.add(r);
          rows.push(r);
        }
      }
      return { listEl, rows };
    };

    // Tier 1 (Primary): Native `#collie-threads-list .th-pop-item` click -> opens Collie thread drawer
    let { listEl: threadsList, rows } = collectThreadRows();
    if (rows.length === 0 && navCollie && !isNavCollieActive(navCollie)) {
      ensureNavCollieActive();
      ({ listEl: threadsList, rows } = collectThreadRows());
    }
    if (threadsList && rows.length > 0) {
      let matched = matchCollieThreadRow(rows, rootId, idCandidates, normTitle);
      if (matched && matched.row) {
        if (navCollie && !isNavCollieActive(navCollie)) {
          ensureNavCollieActive();
          const refreshed = collectThreadRows();
          if (refreshed.listEl && refreshed.rows.length > 0) {
            threadsList = refreshed.listEl;
            matched = matchCollieThreadRow(refreshed.rows, rootId, idCandidates, normTitle) || matched;
          }
        }
        if (isInsideInertSubtree(matched.row)) {
          const inactiveToggle = queryOneSafe(
            threadsList,
            '[data-th-inactive-toggle][aria-expanded="false"]'
          );
          if (inactiveToggle && typeof inactiveToggle.click === "function") {
            inactiveToggle.click();
          }
        }
        const clickTarget = resolveThreadClickTarget(matched.row);
        if (clickTarget && typeof clickTarget.click === "function") {
          clickTarget.click();
          return {
            ok: true,
            method: "collie-thread-item",
            topic,
            rootId: matched.ids.pick || matched.ids.threadRoot || matched.ids.rootAttr || rootId,
            entryId: entryId || matched.ids.latest || matched.ids.focus || "",
          };
        }
      }
    }

    // Tier 2 (Fallback): Scroll matching main-chat message/event element into view
    for (const tid of idCandidates) {
      const escapedTid = cssEscapeValue(tid);
      const candidates = [
        ...queryAllSafe(doc, `.msg[data-id="${escapedTid}"]`),
        ...queryAllSafe(doc, `.event[data-id="${escapedTid}"]`),
        ...queryAllSafe(doc, `[data-entry-id="${escapedTid}"]`),
      ];
      if (candidates.length > 0) {
        ensureNavCollieActive();
        const msgEl = candidates[candidates.length - 1];
        if (typeof msgEl.scrollIntoView === "function") {
          msgEl.scrollIntoView({ behavior: "smooth", block: "center" });
        }
        flashLocatedElementInDoc(msgEl, win);
        return { ok: true, method: "main-chat-entry", topic, entryId: tid };
      }
    }

    // Tier 3 (Last-resort fallback): Switch to `#nav-collie` only when leaving another view
    if (navSwitched) {
      return { ok: true, method: "nav-collie", topic };
    }
    if (navCollie && !isNavCollieActive(navCollie) && typeof navCollie.click === "function") {
      navCollie.click();
      return { ok: true, method: "nav-collie", topic };
    }

    return { ok: false, method: "none", topic };
  }

  function tryLocateTopicInSameOriginParent(payload) {
    try {
      const parentWin = window.parent;
      if (!parentWin || parentWin === window) {
        return { ok: false, method: "none", topic: payload && payload.topic ? payload.topic : "" };
      }
      const parentDoc = parentWin.document;
      if (!parentDoc) {
        return { ok: false, method: "none", topic: payload && payload.topic ? payload.topic : "" };
      }
      return locateTopicInDocument(parentDoc, parentWin, payload);
    } catch (_err) {
      return {
        ok: false,
        method: "cross-origin",
        topic: payload && payload.topic ? payload.topic : "",
      };
    }
  }

  function clearActiveTopicHighlights() {
    const roots = [dom.pipeNodes, dom.archiveList];
    for (const root of roots) {
      if (!root || typeof root.querySelectorAll !== "function") continue;
      for (const el of root.querySelectorAll(".is-active-topic")) {
        if (el && el.classList) el.classList.remove("is-active-topic");
      }
    }
  }

  function findMountedRowElementsByTopicId(topicId) {
    const out = [];
    if (!topicId) return out;
    const containers = [
      { root: dom.pipeNodes, rowSel: ".pipe-row", triggerSel: ".pipe-row-trigger" },
      { root: dom.archiveList, rowSel: ".archive-row", triggerSel: ".archive-row-trigger" },
    ];
    for (const cfg of containers) {
      if (!cfg.root || !cfg.root.children) continue;
      for (const node of Array.from(cfg.root.children)) {
        if (!node || !node.dataset || node.dataset.topic !== topicId) continue;
        const rowEl = typeof node.querySelector === "function" ? node.querySelector(cfg.rowSel) : null;
        const trigEl = typeof node.querySelector === "function" ? node.querySelector(cfg.triggerSel) : null;
        if (rowEl) out.push(rowEl);
        if (trigEl) out.push(trigEl);
      }
    }
    return out;
  }

  function showLocateButtonFeedback(btnEl, ok, opts) {
    if (!btnEl) return;
    const feedbackEl = (opts && opts.feedbackEl) || null;
    const topicId = String((opts && opts.topicId) || (btnEl.dataset && btnEl.dataset.topicId) || "");
    const isRowFeedback =
      Boolean(feedbackEl) ||
      Boolean(btnEl.dataset && btnEl.dataset.locateFeedback === "row") ||
      Boolean(
        btnEl.classList &&
          (btnEl.classList.contains("pipe-row-trigger") ||
            btnEl.classList.contains("archive-row-trigger") ||
            btnEl.classList.contains("pipe-row") ||
            btnEl.classList.contains("archive-row"))
      ) ||
      Array.from(btnEl.children || []).length > 0;

    if (btnEl._trLocateTimer && typeof window.clearTimeout === "function") {
      window.clearTimeout(btnEl._trLocateTimer);
      btnEl._trLocateTimer = 0;
    }

    if (isRowFeedback) {
      const parentRow =
        feedbackEl ||
        (btnEl.classList &&
        (btnEl.classList.contains("pipe-row") || btnEl.classList.contains("archive-row"))
          ? btnEl
          : btnEl.parentElement &&
              btnEl.parentElement.classList &&
              (btnEl.parentElement.classList.contains("pipe-row") ||
                btnEl.parentElement.classList.contains("archive-row"))
            ? btnEl.parentElement
            : null);
      const targets = [];
      const addTarget = (el) => {
        if (el && el.classList && !targets.includes(el)) targets.push(el);
      };
      addTarget(btnEl);
      addTarget(parentRow);
      for (const liveEl of findMountedRowElementsByTopicId(topicId)) {
        addTarget(liveEl);
      }

      const hintEls = [];
      for (const t of targets) {
        if (typeof t.querySelector === "function") {
          const h = t.querySelector(".row-locate-hint");
          if (h && !hintEls.includes(h)) hintEls.push(h);
        }
      }

      if (ok === true) {
        if (topicId) state.lastLocatedTopicId = topicId;
        clearActiveTopicHighlights();
        for (const t of targets) {
          t.classList.remove("is-locate-failed");
          t.classList.remove("is-located");
          void t.offsetWidth;
          t.classList.add("is-located");
          if (t.classList.contains("pipe-row") || t.classList.contains("archive-row")) {
            t.classList.add("is-active-topic");
          }
        }
        for (const h of hintEls) {
          h.textContent = "";
          h.hidden = true;
        }
      } else {
        for (const t of targets) {
          t.classList.remove("is-located");
          t.classList.remove("is-locate-failed");
          void t.offsetWidth;
          t.classList.add("is-locate-failed");
        }
        for (const h of hintEls) {
          h.textContent = "未找到";
          h.hidden = false;
        }
      }

      if (typeof window.setTimeout === "function") {
        btnEl._trLocateTimer = window.setTimeout(() => {
          btnEl._trLocateTimer = 0;
          for (const t of targets) {
            t.classList.remove("is-located");
            t.classList.remove("is-locate-failed");
          }
          for (const h of hintEls) {
            h.textContent = "";
            h.hidden = true;
          }
        }, 1350);
      }
      return;
    }

    const orig = (btnEl.dataset && btnEl.dataset.origLabel) || btnEl.textContent || "打开对话";
    if (btnEl.dataset) btnEl.dataset.origLabel = orig;
    if (ok === true) {
      btnEl.textContent = "✓ 已定位";
      if (btnEl.classList) {
        btnEl.classList.remove("is-locate-failed");
        btnEl.classList.add("is-located");
      }
    } else {
      btnEl.textContent = "未找到对话";
      if (btnEl.classList) {
        btnEl.classList.remove("is-located");
        btnEl.classList.add("is-locate-failed");
      }
    }
    if (typeof window.setTimeout === "function") {
      btnEl._trLocateTimer = window.setTimeout(() => {
        btnEl._trLocateTimer = 0;
        btnEl.textContent = orig;
        if (btnEl.classList) {
          btnEl.classList.remove("is-located");
          btnEl.classList.remove("is-locate-failed");
        }
      }, 1350);
    }
  }

  function settleLocateRequest(requestId, res) {
    let key = requestId && state.pendingLocateRequests.has(requestId) ? requestId : "";
    if (!key && state.pendingLocateRequests.size > 0) {
      const iter = state.pendingLocateRequests.keys().next();
      if (!iter.done) key = iter.value;
    }
    if (!key) return false;
    const entry = state.pendingLocateRequests.get(key);
    if (!entry || entry.settled) return false;
    entry.settled = true;
    state.pendingLocateRequests.delete(key);
    if (entry.timer && typeof window.clearTimeout === "function") {
      window.clearTimeout(entry.timer);
      entry.timer = 0;
    }
    showLocateButtonFeedback(entry.btnEl, Boolean(res && res.ok === true), {
      feedbackEl: entry.feedbackEl,
      topicId: entry.topicId,
    });
    return true;
  }

  function locateTopicInParent(topicObj, isArchived, btnEl, opts) {
    const nb = (topicObj && topicObj.notebook) || {};
    const cards = Array.isArray(topicObj && topicObj.pending_cards) ? topicObj.pending_cards : [];
    const pendingEntryId = String(
      (cards[0] && cards[0].entry_id) || nb.pending_entry_id || ""
    );
    const topicId = String(
      (opts && opts.topicId) || (topicObj && (topicObj.id || topicObj.topic || topicObj.title)) || ""
    );
    const feedbackEl = (opts && opts.feedbackEl) || null;
    state.locateSeq += 1;
    const requestId = `loc_${state.locateSeq}_${Date.now()}`;
    const payload = {
      type: "task-radar-locate-topic",
      requestId,
      topic: String((topicObj && (topicObj.title || topicObj.topic)) || ""),
      topicId: String((topicObj && topicObj.id) || ""),
      rootId: String((topicObj && topicObj.root_id) || ""),
      entryId: String(
        (topicObj && topicObj.latest_entry_id) ||
          nb.latest_entry_id ||
          pendingEntryId ||
          ""
      ),
      pendingEntryId,
      archived: Boolean(isArchived),
    };

    // Standalone top-level view (no parent frame): attempt local document match and report honest result
    if (!window.parent || window.parent === window) {
      const localRes = locateTopicInDocument(document, window, payload);
      showLocateButtonFeedback(btnEl, Boolean(localRes && localRes.ok === true), {
        feedbackEl,
        topicId,
      });
      return localRes;
    }

    const ackTimeoutMs =
      opts && Number.isFinite(Number(opts.ackTimeoutMs))
        ? Math.max(0, Number(opts.ackTimeoutMs))
        : 80;
    const injectAckTimeoutMs =
      opts && Number.isFinite(Number(opts.injectAckTimeoutMs))
        ? Math.max(0, Number(opts.injectAckTimeoutMs))
        : 2000;
    const reqEntry = {
      btnEl,
      feedbackEl,
      topicId,
      timer: 0,
      settled: false,
    };
    state.pendingLocateRequests.set(requestId, reqEntry);

    // 1. Primary path for 17799 reverse proxy (inject.js listener replies with task-radar-locate-result)
    postToParent(payload);

    // 2. When inject.js is confirmed present in the parent window, NEVER fire the 80ms direct
    //    same-origin DOM fallback (which risks duplicate clicks if the parent main thread is busy >80ms).
    //    Rely cleanly on postMessage + task-radar-locate-result, with a longer ack-timeout ONLY for
    //    honest error feedback if no reply ever arrives.
    const runInjectAckTimeout = () => {
      if (reqEntry.settled) return;
      settleLocateRequest(requestId, { ok: false, method: "inject-ack-timeout" });
    };

    if (state.hasInjectParent) {
      if (typeof window.setTimeout === "function") {
        reqEntry.timer = window.setTimeout(runInjectAckTimeout, injectAckTimeoutMs);
      }
      return { pending: true, requestId };
    }

    // 3. Fallback for same-origin Collie Hub without inject.js (e.g. opened from native sidebar /plugins/task-radar/)
    const runFallback = () => {
      if (reqEntry.settled) return;
      if (state.hasInjectParent) {
        if (typeof window.setTimeout === "function") {
          reqEntry.timer = window.setTimeout(runInjectAckTimeout, injectAckTimeoutMs);
        }
        return;
      }
      const fallbackRes = tryLocateTopicInSameOriginParent(payload);
      settleLocateRequest(requestId, fallbackRes);
    };

    if (typeof window.setTimeout === "function") {
      reqEntry.timer = window.setTimeout(runFallback, ackTimeoutMs);
    } else {
      runFallback();
    }
    return { pending: true, requestId };
  }

  /* ---------- Subagent / Swarm Live Status Panel Builder ---------- */

  function stripMarkdownToPlain(raw, maxLen) {
    const limit =
      Number.isFinite(Number(maxLen)) && Number(maxLen) > 10 ? Math.floor(Number(maxLen)) : 108;
    let s = String(raw || "");
    s = s.replace(/```[\s\S]*?```/g, " ");
    s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
    s = s.replace(/`([^`]*)`/g, "$1");
    s = s.replace(/[*_~]+/g, "");
    s = s.replace(/(?:^|[\r\n])\s*(?:#{1,6}\s+|>\s+|[-*•]\s+|\d+\.\s+)/g, " ");
    s = cleanText(s);
    if (!s) return "";
    if (s.length <= limit) return s;
    return `${s.slice(0, limit - 1).trimEnd()}…`;
  }

  function extractTopicDisplayId(topicObj) {
    const nb = (topicObj && typeof topicObj.notebook === "object" && topicObj.notebook) || {};
    const cards = Array.isArray(topicObj && topicObj.pending_cards) ? topicObj.pending_cards : [];
    const raw =
      (cards[0] && cards[0].entry_id) ||
      topicObj.latest_entry_id ||
      nb.latest_entry_id ||
      topicObj.root_id ||
      nb.task_slug ||
      "";
    const cleaned = cleanText(String(raw || "")).replace(/^#/, "");
    if (!cleaned) return "";
    if (/^[a-z]\d+$/i.test(cleaned) || /^\d+$/.test(cleaned)) {
      return `#${cleaned}`;
    }
    return cleaned.slice(0, 18);
  }

  function createExpandChevronSvg() {
    const svg = svgEl("svg", {
      class: "pipe-expand-chevron",
      viewBox: "0 0 16 16",
      width: "14",
      height: "14",
      fill: "none",
      "aria-hidden": "true",
    });
    if (svg.classList && typeof svg.classList.add === "function") {
      svg.classList.add("pipe-expand-chevron");
    }
    svg.appendChild(
      svgEl("polyline", {
        points: "4 6 8 10 12 6",
        stroke: "currentColor",
        "stroke-width": "1.8",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      })
    );
    return svg;
  }

  function classifyWorkerStatus(w) {
    const st = String((w && w.status) || "").trim().toLowerCase();
    const beeState = String((w && w.state) || "").trim().toLowerCase();

    if (st === "blocked" || st === "waiting") {
      return { key: "blocked", label: "阻塞", order: 1 };
    }
    if (
      beeState === "lost" ||
      st === "failed" ||
      st === "error" ||
      st === "stalled" ||
      st === "lost" ||
      st === "crashed" ||
      st === "timeout"
    ) {
      return { key: "error", label: "异常", order: 2 };
    }
    if (
      beeState === "flying" ||
      st === "working" ||
      st === "running" ||
      st === "starting" ||
      st === "queued"
    ) {
      return { key: "running", label: "运行中", order: 0 };
    }
    return { key: "done", label: "已完成", order: 3 };
  }

  function mergeTopicWorkers(topicObj) {
    const nb = (topicObj && typeof topicObj.notebook === "object" && topicObj.notebook) || {};
    const primary = Array.isArray(topicObj && topicObj.workers) ? topicObj.workers : [];
    const recent = Array.isArray(nb.recent_workers) ? nb.recent_workers : [];
    const byKey = new Map();
    const orderedKeys = [];

    const absorb = (w) => {
      if (!w || typeof w !== "object") return;
      const rawName = cleanText(w.name || w.id || "");
      const rawLabel = cleanText(w.label || "");
      const key = normKey(rawName || rawLabel);
      if (!key) return;
      if (!byKey.has(key)) {
        orderedKeys.push(key);
        byKey.set(key, {
          name: rawName || rawLabel,
          id: cleanText(w.id || ""),
          label: rawLabel,
          status: cleanText(w.status || ""),
          state: cleanText(w.state || ""),
          machine: cleanText(w.machine || ""),
          machine_label: cleanText(w.machine_label || ""),
          kind: cleanText(w.kind || ""),
          elapsed_sec: Number(w.elapsed_sec) || 0,
        });
      } else {
        const cur = byKey.get(key);
        if (!cur.name && rawName) cur.name = rawName;
        if (!cur.id && w.id) cur.id = cleanText(w.id);
        if (!cur.label && rawLabel) cur.label = rawLabel;
        if (!cur.status && w.status) cur.status = cleanText(w.status);
        if (!cur.state && w.state) cur.state = cleanText(w.state);
        if ((!cur.machine || cur.machine.toLowerCase() === "hub") && w.machine) {
          cur.machine = cleanText(w.machine);
        }
        if (!cur.machine_label && w.machine_label) cur.machine_label = cleanText(w.machine_label);
        if (!cur.kind && w.kind) cur.kind = cleanText(w.kind);
        if (!(cur.elapsed_sec > 0) && Number(w.elapsed_sec) > 0) {
          cur.elapsed_sec = Number(w.elapsed_sec);
        }
      }
    };

    for (const w of primary) absorb(w);
    for (const w of recent) absorb(w);

    const merged = orderedKeys.map((k, idx) => {
      const item = byKey.get(k);
      return { ...item, _cls: classifyWorkerStatus(item), _idx: idx };
    });

    merged.sort((a, b) => a._cls.order - b._cls.order || a._idx - b._idx);
    return merged;
  }

  function formatWorkerMachineBadge(w) {
    const raw = cleanText((w && w.machine) || "");
    if (!raw) return null;
    const low = raw.toLowerCase();
    if (low === "hub" || low === "local" || low === "localhost") return null;
    const alias = cleanText((w && w.machine_label) || "");
    const display = alias || raw;
    const shortText = display.length > 10 ? `${display.slice(0, 9)}…` : display;
    const titleText = alias && alias !== raw ? `${alias} (${raw})` : raw;
    return { text: shortText, title: titleText };
  }

  function formatSwarmHeaderText(routerBusy, allWorkers) {
    const runningN = allWorkers.filter((w) => w._cls.key === "running").length;
    const blockedN = allWorkers.filter((w) => w._cls.key === "blocked").length;
    const errorN = allWorkers.filter((w) => w._cls.key === "error").length;
    const doneN = allWorkers.filter((w) => w._cls.key === "done").length;
    const totalN = allWorkers.length;

    if (totalN === 0) {
      return routerBusy ? "Collie 主控处理中" : "";
    }

    const activeParts = [];
    if (routerBusy) {
      activeParts.push("主控处理中");
    }
    if (runningN > 0) activeParts.push(`${runningN} 运行中`);
    if (blockedN > 0) activeParts.push(`${blockedN} 阻塞`);
    if (errorN > 0) activeParts.push(`${errorN} 异常`);

    if (activeParts.length === 0) {
      return `近期 ${totalN} 个 Subagent`;
    }

    if (!routerBusy && runningN >= 2 && blockedN === 0 && errorN === 0 && doneN === 0) {
      return `Swarm · ${runningN} 运行中`;
    }

    if (doneN > 0) {
      activeParts.push(`${doneN} 已完成`);
    }
    return activeParts.join(" · ");
  }

  function collectTopicExecutionState(topicObj, upstreams, downstreams, isArchived) {
    const routerBusy = Boolean(topicObj && topicObj.router_busy);
    const allWorkers = mergeTopicWorkers(topicObj);
    const timers =
      !isArchived && Array.isArray(topicObj && topicObj.timers) ? topicObj.timers : [];
    const depOnList = resolveDisplayDeps(topicObj, "depends_on", upstreams);
    const depByList = resolveDisplayDeps(topicObj, "depended_by", downstreams);
    const activeDepByList = depByList.filter(
      (d) => d && (d.bucket === "pending" || d.bucket === "running")
    );
    const expandable =
      routerBusy ||
      allWorkers.length > 0 ||
      timers.length > 0 ||
      depOnList.length > 0 ||
      activeDepByList.length > 0;
    return {
      routerBusy,
      allWorkers,
      timers,
      depOnList,
      activeDepByList,
      expandable,
    };
  }

  function buildSwarmWorkerRow(opts) {
    const row = document.createElement("div");
    row.className = "swarm-worker-row";
    row.dataset.workerStatus = opts.statusKey;
    if (opts.workerName) {
      row.dataset.workerName = opts.workerName;
    }
    if (opts.workerRole) {
      row.dataset.workerRole = opts.workerRole;
    }
    if (opts.tooltip) {
      row.title = opts.tooltip;
    }

    const dot = document.createElement("span");
    dot.className = `swarm-dot swarm-dot--${opts.statusKey}`;
    dot.setAttribute("aria-hidden", "true");

    const badge = document.createElement("span");
    badge.className = `swarm-status-badge swarm-status-badge--${opts.statusKey}`;
    badge.textContent = opts.statusLabel;

    const labelEl = document.createElement("span");
    labelEl.className = "swarm-worker-label";
    labelEl.textContent = opts.displayLabel;
    if (opts.tooltip) {
      labelEl.title = opts.tooltip;
    }

    row.append(dot, badge, labelEl);

    if (opts.machineBadge) {
      const mEl = document.createElement("span");
      mEl.className = "swarm-machine-badge mono";
      mEl.textContent = opts.machineBadge.text;
      mEl.title = opts.machineBadge.title;
      row.appendChild(mEl);
    }

    if (opts.durText) {
      const dEl = document.createElement("span");
      dEl.className = "swarm-worker-dur mono";
      dEl.textContent = opts.durText;
      row.appendChild(dEl);
    }

    return row;
  }

  function buildTopicNotebookElement(topicObj, upstreams, downstreams, isArchived, execStateOpt) {
    const bkt = isArchived ? "archived" : Physics.normalizeItemBucket(topicObj);
    const execState =
      execStateOpt || collectTopicExecutionState(topicObj, upstreams, downstreams, isArchived);
    if (!execState.expandable) {
      return null;
    }

    const titleText = cleanText(topicObj.title || topicObj.topic || topicObj.id || "话题");

    const card = document.createElement("div");
    card.className = "topic-notebook";
    card.dataset.bucket = bkt;
    card.setAttribute("role", "region");
    card.setAttribute("aria-label", `${titleText} Subagent 状态`);

    const rowsWrap = document.createElement("div");
    rowsWrap.className = "nb-rows";

    // 1. Compact Swarm Header + 2. Per-Subagent / Worker Rows
    if (execState.routerBusy || execState.allWorkers.length > 0) {
      const header = document.createElement("div");
      header.className = "swarm-header";

      const headerTitle = document.createElement("span");
      headerTitle.className = "swarm-header-title";
      headerTitle.textContent = formatSwarmHeaderText(execState.routerBusy, execState.allWorkers);
      header.appendChild(headerTitle);

      if (execState.allWorkers.length > 5) {
        const moreEl = document.createElement("span");
        moreEl.className = "swarm-header-more mono";
        moreEl.textContent = `前 5 / 共 ${execState.allWorkers.length}`;
        header.appendChild(moreEl);
      }

      rowsWrap.appendChild(header);

      const listEl = document.createElement("div");
      listEl.className = "swarm-worker-list";

      if (execState.routerBusy) {
        const rCue = cleanText(topicObj.router_busy_cue || "Collie 处理中");
        const rDurSec =
          Number(topicObj.router_busy_elapsed_sec) ||
          Number(topicObj.router_busy_since_sec) ||
          0;
        listEl.appendChild(
          buildSwarmWorkerRow({
            statusKey: "running",
            statusLabel: "处理中",
            displayLabel: "Collie 主控",
            workerRole: "router",
            durText: formatWorkerDuration(rDurSec),
            tooltip: rCue && rCue !== "Collie 处理中" ? `Collie 主控 · ${rCue}` : "Collie 主控 · 处理中",
          })
        );
      }

      for (const w of execState.allWorkers.slice(0, 5)) {
        const fullName = cleanText(w.name || w.id || "worker");
        const fullLabel = cleanText(w.label || "");
        const displayLabel = fullLabel || fullName;
        const tooltip =
          fullLabel && fullLabel !== fullName ? `${fullName} · ${fullLabel}` : fullName;
        listEl.appendChild(
          buildSwarmWorkerRow({
            statusKey: w._cls.key,
            statusLabel: w._cls.label,
            displayLabel,
            workerName: fullName,
            machineBadge: formatWorkerMachineBadge(w),
            durText: formatWorkerDuration(w.elapsed_sec),
            tooltip,
          })
        );
      }

      rowsWrap.appendChild(listEl);
    }

    // 3. Optional 1-line Footer Chips (ONLY active timer or blocking dependency; omit otherwise)
    const chipsWrap = document.createElement("div");
    chipsWrap.className = "nb-chip-row";
    chipsWrap.dataset.rowKind = "chips";

    if (!isArchived && execState.timers.length > 0) {
      const sortedTimers = [...execState.timers].sort(
        (a, b) => (Number(a.countdown_sec) || 0) - (Number(b.countdown_sec) || 0)
      );
      const tm = sortedTimers[0];
      const timerChip = document.createElement("span");
      timerChip.className = "nb-chip nb-chip--timer mono";
      timerChip.textContent = `定时 ${formatCompactDuration(tm.countdown_sec)}`;
      const tmDetail = stripMarkdownToPlain(tm.text || tm.spec || "", 60);
      timerChip.title = tmDetail ? `${tm.id || "定时"} · ${tmDetail}` : `${tm.id || "定时"}`;
      chipsWrap.appendChild(timerChip);
    }

    const makeDepChip = (depItem, dir) => {
      const bktNorm = depItem.bucket || "done";
      const stateLbl = depBucketLabel(bktNorm);
      const targetName = depItem.topic;
      const shortName = stripMarkdownToPlain(targetName, 16);
      const prefix = dir === "depends_on" ? "等: " : "阻塞: ";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "nb-chip nb-chip--dep nb-dep-link";
      btn.dataset.depDir = dir;
      btn.dataset.depBucket = bktNorm;
      btn.dataset.depTarget = targetName;
      const reasonPart = depItem.reason ? ` · ${stripMarkdownToPlain(depItem.reason, 48)}` : "";
      btn.title = `点击跳转「${targetName}」(${stateLbl})${reasonPart}`;

      const dot = document.createElement("span");
      dot.className = `status-dot status-dot--${bktNorm} nb-dep-dot`;
      dot.setAttribute("aria-hidden", "true");

      const lbl = document.createElement("span");
      lbl.className = "nb-dep-name";
      lbl.textContent = `${prefix}${shortName}`;

      btn.append(dot, lbl);
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        jumpToTopicByName(targetName, { pulse: true });
      });
      return btn;
    };

    for (const item of execState.depOnList.slice(0, 2)) {
      chipsWrap.appendChild(makeDepChip(item, "depends_on"));
    }
    for (const item of execState.activeDepByList.slice(0, 2)) {
      chipsWrap.appendChild(makeDepChip(item, "depended_by"));
    }

    if (chipsWrap.children.length > 0) {
      rowsWrap.appendChild(chipsWrap);
    }

    card.appendChild(rowsWrap);
    return card;
  }

  function triggerFocusPulse(targetEl) {
    if (!targetEl || !targetEl.classList) return;
    if (state.focusPulseTimer) {
      window.clearTimeout(state.focusPulseTimer);
      state.focusPulseTimer = null;
    }
    if (dom.pipeNodes && typeof dom.pipeNodes.querySelectorAll === "function") {
      for (const prev of dom.pipeNodes.querySelectorAll(".is-focus-pulse")) {
        prev.classList.remove("is-focus-pulse");
      }
    }
    if (dom.archiveList && typeof dom.archiveList.querySelectorAll === "function") {
      for (const prev of dom.archiveList.querySelectorAll(".is-focus-pulse")) {
        prev.classList.remove("is-focus-pulse");
      }
    }
    targetEl.classList.remove("is-focus-pulse");
    void targetEl.offsetWidth;
    targetEl.classList.add("is-focus-pulse");
    state.focusPulseTimer = window.setTimeout(() => {
      targetEl.classList.remove("is-focus-pulse");
      state.focusPulseTimer = null;
    }, 1050);
  }

  function isForestRowExpandable(forest, rowId) {
    if (!forest || !rowId || !forest.rowByTopic || !forest.rowByTopic.has(rowId)) return false;
    const row = forest.rowByTopic.get(rowId);
    const ups = [...(forest.upstreamMap.get(rowId) || [])];
    const downs = [...(forest.downstreamMap.get(rowId) || [])];
    return collectTopicExecutionState(row.topic, ups, downs, false).expandable;
  }

  function jumpToTopicByName(nameOrId, opts) {
    if (!nameOrId) return false;
    const withPulse = Boolean(opts && opts.pulse);
    const nk = normKey(nameOrId);

    const findInCurrentForest = () => {
      if (state.forest.rowByTopic.has(nameOrId)) return nameOrId;
      for (const [id, r] of state.forest.rowByTopic.entries()) {
        if (r.title === nameOrId || normKey(r.title) === nk || normKey(r.topic && r.topic.topic) === nk) {
          return id;
        }
      }
      return null;
    };

    let targetId = findInCurrentForest();
    if (!targetId && (state.activeBucketFilter || state.depDoneFilter)) {
      state.activeBucketFilter = null;
      state.depDoneFilter = false;
      updateFilterBar();
      if (state.effectiveSnapshot) {
        renderPipeTree(state.effectiveSnapshot);
      }
      targetId = findInCurrentForest();
    }

    if (targetId) {
      const matchedRow = state.forest.rowByTopic.get(targetId);
      const canExpandTarget = isForestRowExpandable(state.forest, targetId);
      if (canExpandTarget) {
        state.pinnedTopic = targetId;
        state.pinnedTopicTitle = matchedRow ? matchedRow.title : null;
      } else {
        // Never pin a non-expandable topic: doing so would permanently dim all other rows
        // with no [⌄] toggle button to clear it. Scroll and pulse cleanly instead.
        state.pinnedTopic = null;
        state.pinnedTopicTitle = null;
      }
      updatePipeHighlightAndGeometry();
      const targetEl = dom.pipeNodes
        ? (typeof dom.pipeNodes.querySelector === "function"
            ? dom.pipeNodes.querySelector(`.pipe-node[data-topic="${cssEscapeValue(targetId)}"]`) ||
              Array.from(dom.pipeNodes.querySelectorAll(".pipe-node")).find(
                (el) => el.dataset && el.dataset.topic === targetId
              )
            : null)
        : null;
      if (targetEl) {
        if (typeof targetEl.scrollIntoView === "function") {
          targetEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
        }
        if (withPulse || !canExpandTarget) {
          triggerFocusPulse(targetEl);
        }
      }
      return true;
    }

    // Fallback: check archived topics and open reverse-chronological archive drawer + scroll/pulse
    const allTopics = (state.effectiveSnapshot && state.effectiveSnapshot.topics) || [];
    const archMatch = allTopics.find((t) => {
      if (!t || Physics.normalizeItemBucket(t) !== "archived") return false;
      const tid = String(t.id || t.topic || t.title);
      return tid === nameOrId || t.title === nameOrId || t.topic === nameOrId || normKey(t.title || t.topic) === nk;
    });
    if (archMatch) {
      const archId = String(archMatch.id || archMatch.topic || archMatch.title);
      state.pinnedTopic = null;
      state.pinnedTopicTitle = null;
      state.archiveExpanded = true;
      renderArchiveList(allTopics, state.liveCounts.archived);
      updatePipeHighlightAndGeometry();
      const archEl = dom.archiveList
        ? Array.from(dom.archiveList.querySelectorAll(".archive-entry")).find(
            (el) => el.dataset && el.dataset.topic === archId
          )
        : null;
      if (archEl) {
        if (typeof archEl.scrollIntoView === "function") {
          archEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
        }
        if (withPulse) {
          triggerFocusPulse(archEl);
        }
      }
      return true;
    }
    return false;
  }

  /* ---------- Same-Source Bidirectional Dependency Normalizer & Active Alignment ---------- */

  function depBucketLabel(bucket) {
    const b = Physics.normalizeBucketName(bucket);
    if (b === "pending") return "待拍板";
    if (b === "running") return "工作中";
    if (b === "done") return "已完成";
    if (b === "archived") return "已归档";
    return "已完成";
  }

  function normalizeDepEntries(rawList) {
    if (!Array.isArray(rawList)) return [];
    const out = [];
    const seen = new Set();
    for (const item of rawList) {
      if (!item) continue;
      const topic = cleanText(typeof item === "string" ? item : item.topic || item.title || "");
      if (!topic) continue;
      const nk = normKey(topic);
      if (!nk || seen.has(nk)) continue;
      seen.add(nk);
      const rawBucket = typeof item === "object" && item.bucket ? item.bucket : "done";
      const bucket = Physics.normalizeBucketName(rawBucket) || "done";
      const reason = typeof item === "object" && item.reason ? cleanText(String(item.reason)) : "";
      out.push({ topic, bucket, reason });
    }
    return out;
  }

  function formatActiveDepTooltip(activeDeps) {
    if (!Array.isArray(activeDeps) || activeDeps.length === 0) return "";
    const parts = activeDeps.map((d) => `「${d.topic}」(${depBucketLabel(d.bucket)})`);
    return `被${parts.join("、")} 依赖 · 建议暂勿归档`;
  }

  /**
   * Align every topic's `depends_on` & `depended_by` against live
   * buckets (`pending / running / done / archived`) and dynamically compute `depended_by_active`
   * (strictly dependents currently in `running` or `pending`).
   */
  function enrichSnapshotDependencies(topics) {
    const list = Array.isArray(topics) ? topics : [];
    const infoByKey = new Map();
    const topicByNorm = new Map();

    for (const t of list) {
      if (!t || typeof t !== "object") continue;
      const title = cleanText(t.title || t.topic || t.id || "");
      const id = String(t.id || title);
      const bucket = Physics.normalizeItemBucket(t);
      const rec = { id, title, bucket, obj: t };
      const nk = normKey(title);
      if (id) infoByKey.set(id, rec);
      if (title) infoByKey.set(title, rec);
      if (nk && !infoByKey.has(nk)) infoByKey.set(nk, rec);
      if (nk && !topicByNorm.has(nk)) topicByNorm.set(nk, t);
    }

    const resolveLiveInfo = (nameOrId) => {
      if (!nameOrId) return null;
      return infoByKey.get(nameOrId) || infoByKey.get(normKey(nameOrId)) || null;
    };

    const depOnMap = new Map(); // normKey(t) -> Map<normKey(pre), { topic, bucket, reason }>
    const depByMap = new Map(); // normKey(t) -> Map<normKey(dep), { topic, bucket, reason }>

    const ensureMap = (store, key) => {
      if (!store.has(key)) store.set(key, new Map());
      return store.get(key);
    };

    const upsertEdge = (depName, preName, depBucketFallback, preBucketFallback, reason) => {
      const depLive = resolveLiveInfo(depName);
      const preLive = resolveLiveInfo(preName);
      const depTitle = depLive ? depLive.title : cleanText(depName);
      const preTitle = preLive ? preLive.title : cleanText(preName);
      const depNk = normKey(depTitle);
      const preNk = normKey(preTitle);
      if (!depNk || !preNk || depNk === preNk) return;

      const depBkt = depLive ? depLive.bucket : Physics.normalizeBucketName(depBucketFallback) || "done";
      const preBkt = preLive ? preLive.bucket : Physics.normalizeBucketName(preBucketFallback) || "done";
      const cleanReason = cleanText(reason || "");

      const onBucket = ensureMap(depOnMap, depNk);
      const prevOn = onBucket.get(preNk);
      if (!prevOn || (!prevOn.reason && cleanReason)) {
        onBucket.set(preNk, { topic: preTitle, bucket: preBkt, reason: cleanReason || (prevOn && prevOn.reason) || "" });
      } else {
        prevOn.bucket = preBkt;
      }

      const byBucket = ensureMap(depByMap, preNk);
      const prevBy = byBucket.get(depNk);
      if (!prevBy || (!prevBy.reason && cleanReason)) {
        byBucket.set(depNk, { topic: depTitle, bucket: depBkt, reason: cleanReason || (prevBy && prevBy.reason) || "" });
      } else {
        prevBy.bucket = depBkt;
      }
    };

    for (const t of list) {
      if (!t || typeof t !== "object") continue;
      const tTitle = cleanText(t.title || t.topic || t.id || "");
      const tBkt = Physics.normalizeItemBucket(t);
      const nb = t.notebook && typeof t.notebook === "object" ? t.notebook : null;

      const rawOn = [
        ...normalizeDepEntries(t.depends_on),
        ...(nb ? normalizeDepEntries(nb.depends_on) : []),
      ];
      for (const d of rawOn) {
        upsertEdge(tTitle, d.topic, tBkt, d.bucket, d.reason);
      }

      const rawBy = [
        ...normalizeDepEntries(t.depended_by),
        ...(nb ? normalizeDepEntries(nb.depended_by) : []),
        ...normalizeDepEntries(t.blocks),
        ...(nb ? normalizeDepEntries(nb.blocks) : []),
      ];
      for (const b of rawBy) {
        upsertEdge(b.topic, tTitle, b.bucket, tBkt, b.reason);
      }
    }

    const activeDepDoneIds = new Set();
    let hasPendingDep = false;
    let hasRunningDep = false;

    const bucketOrder = { pending: 0, running: 1, done: 2, archived: 3 };
    const sortEntries = (arr) =>
      arr.sort((a, b) => {
        const ra = bucketOrder[a.bucket] ?? 9;
        const rb = bucketOrder[b.bucket] ?? 9;
        if (ra !== rb) return ra - rb;
        return a.topic.localeCompare(b.topic, "zh-CN");
      });

    for (const t of list) {
      if (!t || typeof t !== "object") continue;
      const tTitle = cleanText(t.title || t.topic || t.id || "");
      const tNk = normKey(tTitle);
      const tBkt = Physics.normalizeItemBucket(t);

      const depOn = sortEntries([...(depOnMap.get(tNk) ? depOnMap.get(tNk).values() : [])]);
      const depBy = sortEntries([...(depByMap.get(tNk) ? depByMap.get(tNk).values() : [])]);
      const depByActive = depBy.filter((d) => d.bucket === "running" || d.bucket === "pending");

      t.depends_on = depOn;
      t.depended_by = depBy;
      t.depended_by_active = depByActive;
      t.blocks = depBy.map((d) => d.topic);

      if (t.notebook && typeof t.notebook === "object") {
        t.notebook.depends_on = depOn;
        t.notebook.depended_by = depBy;
        t.notebook.blocks = t.blocks;
      }

      if (tBkt === "done" && depByActive.length > 0) {
        activeDepDoneIds.add(String(t.id || t.topic || t.title));
        for (const ad of depByActive) {
          if (ad.bucket === "pending") hasPendingDep = true;
          if (ad.bucket === "running") hasRunningDep = true;
        }
      }
    }

    return {
      count: activeDepDoneIds.size,
      topicIds: activeDepDoneIds,
      hasPendingDep,
      hasRunningDep,
    };
  }

  function resolveDisplayDeps(topicObj, fieldName, fallbackIds) {
    const primary = normalizeDepEntries(topicObj && topicObj[fieldName]);
    if (primary.length > 0) return primary;
    if (!Array.isArray(fallbackIds) || fallbackIds.length === 0) return [];
    const out = [];
    for (const fid of fallbackIds) {
      const r = state.forest.rowByTopic.get(fid);
      out.push({
        topic: (r && r.title) || String(fid),
        bucket: (r && r.bucket) || "done",
        reason: "",
      });
    }
    return out;
  }

  /* ---------- Lower Zone: Option B Topic Book List & Dependency Tree ---------- */

  function topicPriority(t, downstreamCount) {
    let score = 0;
    const bkt = Physics.normalizeItemBucket(t);
    const workers = Array.isArray(t.workers) ? t.workers : [];
    const activeCount = workers.filter(
      (w) => (w.status || "") === "working" || (w.state || "") === "flying"
    ).length;
    if (bkt === "pending") score += 70;
    if (bkt === "running") score += 55 + activeCount * 6;
    if (downstreamCount > 0) score += 20 + downstreamCount * 4;
    if (Array.isArray(t.timers) && t.timers.length > 0) score += 6;
    return score;
  }

  function buildTopicForest(allTopics, bucketFilter, onlyActiveDepDone) {
    const unarchived = allTopics.filter((t) => {
      if (!t) return false;
      const bkt = Physics.normalizeItemBucket(t);
      if (bkt === "archived") return false;
      if (onlyActiveDepDone) {
        return bkt === "done" && Array.isArray(t.depended_by_active) && t.depended_by_active.length > 0;
      }
      if (bucketFilter && bkt !== bucketFilter) return false;
      return true;
    });

    const activeByKey = new Map();
    const keyByTitle = new Map();
    const keyByNorm = new Map();
    for (const t of unarchived) {
      const k = String(t.id || t.topic || t.title);
      activeByKey.set(k, t);
      if (t.topic) {
        keyByTitle.set(t.topic, k);
        const nk = normKey(t.topic);
        if (nk && !keyByNorm.has(nk)) keyByNorm.set(nk, k);
      }
      if (t.title) {
        keyByTitle.set(t.title, k);
        const nk = normKey(t.title);
        if (nk && !keyByNorm.has(nk)) keyByNorm.set(nk, k);
      }
    }

    const resolveActiveKey = (ref) => {
      const name = typeof ref === "string" ? ref : ref && (ref.topic || ref.title || ref.id);
      if (!name) return null;
      if (activeByKey.has(name)) return name;
      return keyByTitle.get(name) || keyByNorm.get(normKey(name)) || null;
    };

    const upstreamMap = new Map();
    const downstreamMap = new Map();
    for (const k of activeByKey.keys()) {
      upstreamMap.set(k, new Set());
      downstreamMap.set(k, new Set());
    }

    for (const [k, t] of activeByKey.entries()) {
      const deps = Array.isArray(t.depends_on) ? t.depends_on : [];
      for (const dep of deps) {
        const depKey = resolveActiveKey(dep);
        if (depKey && depKey !== k && activeByKey.has(depKey)) {
          upstreamMap.get(k).add(depKey);
          downstreamMap.get(depKey).add(k);
        }
      }
      const depBy = Array.isArray(t.depended_by) && t.depended_by.length > 0
        ? t.depended_by
        : Array.isArray(t.blocks)
          ? t.blocks
          : [];
      for (const blk of depBy) {
        const blkKey = resolveActiveKey(blk);
        if (blkKey && blkKey !== k && activeByKey.has(blkKey)) {
          downstreamMap.get(k).add(blkKey);
          upstreamMap.get(blkKey).add(k);
        }
      }
    }

    const scoreOf = (k) => {
      const t = activeByKey.get(k);
      if (!t) return 0;
      return topicPriority(t, (downstreamMap.get(k) || new Set()).size);
    };

    const bucketRank = { pending: 0, running: 1, done: 2 };
    const primaryParent = new Map();
    const secondaryParents = new Map();
    const childrenOf = new Map();
    for (const k of activeByKey.keys()) {
      childrenOf.set(k, []);
      secondaryParents.set(k, []);
    }

    function createsCycle(parentKey, childKey) {
      let cur = parentKey;
      const seen = new Set([childKey]);
      while (cur) {
        if (seen.has(cur)) return true;
        seen.add(cur);
        cur = primaryParent.get(cur) || null;
      }
      return false;
    }

    const orderedCandidates = [...activeByKey.keys()].sort((a, b) => scoreOf(b) - scoreOf(a));
    for (const k of orderedCandidates) {
      const childTopic = activeByKey.get(k);
      const childBkt = Physics.normalizeItemBucket(childTopic);
      const childRank = bucketRank[childBkt] ?? 9;
      const childPinnedDone =
        childBkt === "done" &&
        Array.isArray(childTopic.depended_by_active) &&
        childTopic.depended_by_active.length > 0;
      // Layer 1: Pinned done topics with active dependents always stay top-level in the Done segment
      if (childPinnedDone) continue;

      const ups = [...(upstreamMap.get(k) || [])].filter((p) => {
        const pt = activeByKey.get(p);
        if (!pt) return false;
        const pRank = bucketRank[Physics.normalizeItemBucket(pt)] ?? 9;
        // Never nest a running/pending topic under a done topic
        return pRank <= childRank;
      });
      if (ups.length === 0) continue;
      ups.sort((a, b) => scoreOf(b) - scoreOf(a));
      let chosen = null;
      for (const p of ups) {
        if (!createsCycle(p, k)) {
          chosen = p;
          break;
        }
      }
      if (chosen) {
        primaryParent.set(k, chosen);
        childrenOf.get(chosen).push(k);
        for (const p of ups) {
          if (p !== chosen) secondaryParents.get(k).push(p);
        }
      }
    }

    for (const list of childrenOf.values()) {
      list.sort((a, b) => scoreOf(b) - scoreOf(a));
    }

    const roots = [...activeByKey.keys()]
      .filter((k) => !primaryParent.has(k))
      .sort((a, b) => {
        const ta = activeByKey.get(a);
        const tb = activeByKey.get(b);
        const ba = Physics.normalizeItemBucket(ta);
        const bb = Physics.normalizeItemBucket(tb);
        const ra = bucketRank[ba] ?? 9;
        const rb = bucketRank[bb] ?? 9;
        if (ra !== rb) return ra - rb;
        // Layer 1: Within Done view (and Done segment of All view), auto-pin topics with active dependents
        if (ba === "done" && bb === "done") {
          const actA = Array.isArray(ta.depended_by_active) ? ta.depended_by_active.length : 0;
          const actB = Array.isArray(tb.depended_by_active) ? tb.depended_by_active.length : 0;
          const pinA = actA > 0 ? 1 : 0;
          const pinB = actB > 0 ? 1 : 0;
          if (pinA !== pinB) return pinB - pinA;
          if (actA !== actB) return actB - actA;
        }
        const sa = scoreOf(a);
        const sb = scoreOf(b);
        if (sa !== sb) return sb - sa;
        return Number(tb.last_at_ts || 0) - Number(ta.last_at_ts || 0);
      });

    const rows = [];
    const visited = new Set();

    function walk(k, depth, parentId, rootGroup) {
      if (visited.has(k)) return;
      visited.add(k);
      const topicObj = activeByKey.get(k);
      const kids = childrenOf.get(k) || [];
      rows.push({
        id: k,
        title: topicObj.title || topicObj.topic || k,
        topic: topicObj,
        bucket: Physics.normalizeItemBucket(topicObj),
        depth,
        parentId,
        rootGroup,
        hasChildren: kids.length > 0,
        secondaryParents: secondaryParents.get(k) || [],
      });
      for (const kid of kids) {
        walk(kid, Math.min(depth + 1, 2), k, rootGroup);
      }
    }

    roots.forEach((rootKey, idx) => {
      walk(rootKey, 0, null, idx);
    });

    const rowByTopic = new Map();
    for (const r of rows) {
      rowByTopic.set(r.id, r);
    }
    return { rows, upstreamMap, downstreamMap, rowByTopic };
  }

  function formatCollapsedMeta(topic, upstreamCount, downstreamCount) {
    const bkt = Physics.normalizeItemBucket(topic);
    const workers = Array.isArray(topic.workers) ? topic.workers : [];
    const timers = Array.isArray(topic.timers) ? topic.timers : [];
    const cards = Array.isArray(topic.pending_cards) ? topic.pending_cards : [];
    const parts = [];

    const idStr = extractTopicDisplayId(topic);
    if (idStr) parts.push(idStr);

    const ageStr = formatRelativeAge(topic.last_at_ts);
    if (ageStr) parts.push(ageStr);

    if (bkt === "pending") {
      if (cards.length > 0) {
        const c = cards[0];
        const age = Number(c.age_sec) > 0 ? ` ${formatCompactDuration(c.age_sec)}` : "";
        parts.push(`待拍板${age}`);
      } else {
        parts.push("待拍板");
      }
    } else if (bkt === "running") {
      const routerCue = topic.router_busy ? cleanText(topic.router_busy_cue || "Collie 处理中") : "";
      if (workers.length > 0) {
        const maxElapsed = Math.max(...workers.map((w) => Number(w.elapsed_sec) || 0));
        const dur = maxElapsed > 0 ? ` ${formatCompactDuration(maxElapsed)}` : "";
        const workerPart = `${workers.length} 运行${dur}`;
        parts.push(routerCue ? `${routerCue} · ${workerPart}` : workerPart);
      } else if (routerCue) {
        const busySec =
          Number(topic.router_busy_elapsed_sec) ||
          Number(topic.router_busy_since_sec) ||
          0;
        const busyDur = busySec > 0 ? ` ${formatCompactDuration(busySec)}` : "";
        parts.push(`${routerCue}${busyDur}`);
      } else {
        parts.push("工作中");
      }
    } else if (upstreamCount > 0) {
      parts.push("等前置");
    } else if (timers.length > 0) {
      const sorted = [...timers].sort(
        (a, b) => (Number(a.countdown_sec) || 0) - (Number(b.countdown_sec) || 0)
      );
      parts.push(`定时 ${formatCompactDuration(sorted[0].countdown_sec)}`);
    } else if (downstreamCount > 0) {
      parts.push(`阻塞 ${downstreamCount} 项`);
    } else {
      parts.push("已完成");
    }

    return parts.join(" · ");
  }

  function collectConnectedChain(focusId) {
    const chainNodes = new Set();
    const chainEdges = new Set();
    if (!focusId || !state.forest.rowByTopic.has(focusId)) {
      return { chainNodes, chainEdges };
    }

    chainNodes.add(focusId);

    const upQueue = [focusId];
    while (upQueue.length > 0) {
      const cur = upQueue.shift();
      const parents = state.forest.upstreamMap.get(cur) || new Set();
      for (const p of parents) {
        chainEdges.add(`${p}=>${cur}`);
        if (!chainNodes.has(p)) {
          chainNodes.add(p);
          upQueue.push(p);
        }
      }
    }

    const downQueue = [focusId];
    while (downQueue.length > 0) {
      const cur = downQueue.shift();
      const kids = state.forest.downstreamMap.get(cur) || new Set();
      for (const k of kids) {
        chainEdges.add(`${cur}=>${k}`);
        if (!chainNodes.has(k)) {
          chainNodes.add(k);
          downQueue.push(k);
        }
      }
    }

    return { chainNodes, chainEdges };
  }

  function renderPipeTree(snap) {
    const allTopics = snap && Array.isArray(snap.topics) ? snap.topics : [];
    const forest = buildTopicForest(
      allTopics,
      state.activeBucketFilter,
      state.depDoneFilter
    );
    state.forest = forest;

    if (state.pinnedTopic && !forest.rowByTopic.has(state.pinnedTopic)) {
      let remapped = null;
      if (state.pinnedTopicTitle) {
        const nk = normKey(state.pinnedTopicTitle);
        for (const r of forest.rows) {
          if (r.title === state.pinnedTopicTitle || normKey(r.title) === nk) {
            remapped = r.id;
            break;
          }
        }
      }
      state.pinnedTopic = remapped;
      if (!remapped) state.pinnedTopicTitle = null;
    }
    if (state.pinnedTopic && !isForestRowExpandable(forest, state.pinnedTopic)) {
      state.pinnedTopic = null;
      state.pinnedTopicTitle = null;
    }
    if (!state.pinnedTopic && state.autoExpandFirstPending && forest.rows.length > 0) {
      const firstExpRow = forest.rows.find((r) => {
        const ups = [...(forest.upstreamMap.get(r.id) || [])];
        const downs = [...(forest.downstreamMap.get(r.id) || [])];
        return collectTopicExecutionState(r.topic, ups, downs, false).expandable;
      });
      if (firstExpRow) {
        state.pinnedTopic = firstExpRow.id;
        state.pinnedTopicTitle = firstExpRow.title;
      }
      state.autoExpandFirstPending = false;
    }
    if (state.hoveredTopic && !forest.rowByTopic.has(state.hoveredTopic)) {
      state.hoveredTopic = null;
    }

    if (forest.rows.length === 0) {
      if (dom.pipeNodes) dom.pipeNodes.replaceChildren();
      if (dom.pipeSvg) dom.pipeSvg.replaceChildren();
      if (dom.pipeEmpty) {
        dom.pipeEmpty.textContent = state.depDoneFilter
          ? "当前暂无被活跃任务依赖的已完成话题"
          : "当前标签下暂无话题";
        dom.pipeEmpty.hidden = false;
      }
    } else {
      if (dom.pipeEmpty) dom.pipeEmpty.hidden = true;
      const frag = document.createDocumentFragment();

      for (const row of forest.rows) {
        const upstreams = [...(forest.upstreamMap.get(row.id) || [])];
        const downstreams = [...(forest.downstreamMap.get(row.id) || [])];
        const metaText = formatCollapsedMeta(row.topic, upstreams.length, downstreams.length);
        const execState = collectTopicExecutionState(row.topic, upstreams, downstreams, false);
        const hasExpand = execState.expandable;
        const canArchive = row.bucket === "done" && !hasActiveDependents(row.topic);
        const isExpanded = hasExpand && state.pinnedTopic === row.id;

        const activeDeps =
          row.bucket === "done" && Array.isArray(row.topic.depended_by_active)
            ? row.topic.depended_by_active
            : [];
        const depTooltip = activeDeps.length > 0 ? formatActiveDepTooltip(activeDeps) : "";

        const nodeEl = document.createElement("div");
        nodeEl.className = "pipe-node";
        nodeEl.dataset.topic = row.id;
        nodeEl.dataset.depth = String(row.depth);
        nodeEl.dataset.bucket = row.bucket;
        nodeEl.dataset.expandable = hasExpand ? "true" : "false";
        if (activeDeps.length > 0) {
          nodeEl.dataset.depPinned = "true";
        }
        nodeEl.style.setProperty("--depth", String(row.depth));
        nodeEl.setAttribute("role", "treeitem");
        if (hasExpand) {
          nodeEl.setAttribute("aria-expanded", String(isExpanded));
        }

        // Warm White Row Card: plain flex container + sibling <button> controls
        // Sibling 1: main topic row button -> immediately opens right-side Collie native topic drawer
        // Sibling 2 (only when topic has workers/router_busy/timers/deps): 24x24 vector chevron <button>
        // Sibling 3 (done & not active-dep pinned): hover/focus-revealed manual archive `×` button
        const rowWrap = document.createElement("div");
        rowWrap.className = "pipe-row";
        if (hasExpand) {
          rowWrap.classList.add("has-expand");
        }
        if (canArchive) {
          rowWrap.classList.add("has-archive");
        }
        if (state.lastLocatedTopicId && state.lastLocatedTopicId === row.id) {
          rowWrap.classList.add("is-active-topic");
        }

        const triggerBtn = document.createElement("button");
        triggerBtn.type = "button";
        triggerBtn.className = "pipe-row-trigger";
        triggerBtn.dataset.locateFeedback = "row";
        triggerBtn.dataset.topicId = row.id;
        triggerBtn.title = depTooltip
          ? `${row.title} · ${depTooltip} · 点击打开右侧对话`
          : `${row.title} · 点击打开右侧对话`;

        const rowMain = document.createElement("span");
        rowMain.className = "pipe-row-main";

        const rowTop = document.createElement("span");
        rowTop.className = "pipe-row-top";

        const dot = document.createElement("span");
        dot.className = `status-dot status-dot--${row.bucket}`;
        dot.setAttribute("aria-hidden", "true");

        const title = document.createElement("span");
        title.className = "pipe-title";
        title.textContent = row.title;

        rowTop.append(dot, title);

        if (row.bucket === "done" && row.topic && row.topic.unread === true) {
          const unreadBadge = document.createElement("span");
          unreadBadge.className = "unread-badge";
          unreadBadge.textContent = "未读";
          unreadBadge.title = "有未读的 Collie 新回复";
          rowTop.appendChild(unreadBadge);
        }

        const locateHint = document.createElement("span");
        locateHint.className = "row-locate-hint";
        locateHint.setAttribute("aria-live", "polite");
        locateHint.hidden = true;
        rowTop.appendChild(locateHint);

        const metaEl = document.createElement("span");
        metaEl.className = "pipe-row-meta mono";
        metaEl.textContent = metaText;

        rowMain.append(rowTop, metaEl);
        triggerBtn.appendChild(rowMain);

        if (activeDeps.length > 0) {
          const depBadge = document.createElement("span");
          depBadge.className = "dep-active-badge";
          depBadge.dataset.depTone = activeDeps.some((d) => d.bucket === "pending") ? "pending" : "running";
          depBadge.textContent = `被 ${activeDeps.length} 活跃依赖`;
          depBadge.title = depTooltip;
          triggerBtn.appendChild(depBadge);
        } else if (row.bucket === "done" && row.topic && row.topic.pinned_by_active_dep === true) {
          const depBadge = document.createElement("span");
          depBadge.className = "dep-active-badge";
          depBadge.dataset.depTone = "running";
          depBadge.textContent = "被活跃依赖";
          depBadge.title = "被活跃任务依赖，自动保留不归档";
          triggerBtn.appendChild(depBadge);
        }

        triggerBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          locateTopicInParent(row.topic, false, triggerBtn, {
            feedbackEl: rowWrap,
            topicId: row.id,
          });
        });
        rowWrap.appendChild(triggerBtn);

        const expandSelf = () => {
          state.pinnedTopic = row.id;
          state.pinnedTopicTitle = row.title;
          updatePipeHighlightAndGeometry();
        };
        const collapseSelf = () => {
          if (state.pinnedTopic === row.id) {
            state.pinnedTopic = null;
            state.pinnedTopicTitle = null;
            updatePipeHighlightAndGeometry();
          }
        };

        if (hasExpand) {
          const expandBtn = document.createElement("button");
          expandBtn.type = "button";
          expandBtn.className = "pipe-expand-btn";
          expandBtn.setAttribute("aria-expanded", String(isExpanded));
          const expandLbl = isExpanded ? "收起 Subagent 状态" : "展开 Subagent 状态";
          expandBtn.title = expandLbl;
          expandBtn.setAttribute("aria-label", expandLbl);
          expandBtn.appendChild(createExpandChevronSvg());
          expandBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            if (state.pinnedTopic === row.id) {
              collapseSelf();
            } else {
              expandSelf();
            }
          });
          rowWrap.appendChild(expandBtn);
        }

        if (canArchive) {
          const archBtn = document.createElement("button");
          archBtn.type = "button";
          archBtn.className = "topic-archive-btn";
          archBtn.title = "归档话题";
          archBtn.setAttribute("aria-label", "归档此话题");
          archBtn.textContent = "×";
          archBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            archiveTopicLocally(row.topic);
          });
          rowWrap.appendChild(archBtn);
        }

        nodeEl.addEventListener("mouseenter", () => {
          if (state.hoveredTopic !== row.id) {
            state.hoveredTopic = row.id;
            updatePipeHighlightAndGeometry();
          }
        });
        nodeEl.addEventListener("mouseleave", () => {
          if (state.hoveredTopic === row.id) {
            state.hoveredTopic = null;
            updatePipeHighlightAndGeometry();
          }
        });

        if (hasExpand) {
          const notebookEl = buildTopicNotebookElement(
            row.topic,
            upstreams,
            downstreams,
            false,
            execState
          );
          if (notebookEl) {
            notebookEl.hidden = !isExpanded;
            nodeEl.append(rowWrap, notebookEl);
          } else {
            nodeEl.append(rowWrap);
          }
        } else {
          nodeEl.append(rowWrap);
        }
        frag.appendChild(nodeEl);
      }

      if (dom.pipeNodes) {
        dom.pipeNodes.replaceChildren(frag);
      }
    }

    renderArchiveList(allTopics, state.liveCounts.archived);
    updatePipeHighlightAndGeometry();
  }

  function updatePipeHighlightAndGeometry() {
    if (!dom.pipeNodes) return;
    const focusId = state.pinnedTopic || state.hoveredTopic;
    const { chainNodes, chainEdges } = collectConnectedChain(focusId);

    const nodeEls = dom.pipeNodes.querySelectorAll(".pipe-node");
    for (const el of nodeEls) {
      const id = el.dataset.topic || "";
      const isExpandable = el.dataset.expandable === "true";
      const isSelected = isExpandable && state.pinnedTopic === id;
      const inChain = chainNodes.has(id);

      el.classList.toggle("is-selected", isSelected);
      el.classList.toggle("is-dimmed", Boolean(state.pinnedTopic) && !inChain);
      if (isExpandable) {
        el.setAttribute("aria-expanded", String(isSelected));
      }

      const expandBtn = el.querySelector(".pipe-expand-btn");
      if (expandBtn) {
        expandBtn.setAttribute("aria-expanded", String(isSelected));
        const expandLbl = isSelected ? "收起 Subagent 状态" : "展开 Subagent 状态";
        expandBtn.title = expandLbl;
        expandBtn.setAttribute("aria-label", expandLbl);
      }

      const nbEl = el.querySelector(".topic-notebook");
      if (nbEl) {
        nbEl.hidden = !isSelected;
      }
    }

    drawPipeSvg(focusId, chainEdges);
  }

  function drawPipeSvg(focusId, chainEdges) {
    if (!dom.pipeSvg || !dom.pipeStage || !dom.pipeNodes) return;
    const rows = state.forest.rows;
    if (!rows || rows.length === 0) {
      dom.pipeSvg.replaceChildren();
      return;
    }

    const hasDeps = rows.some((r) => Boolean(r.parentId));
    if (!hasDeps) {
      dom.pipeSvg.replaceChildren();
      return;
    }

    const stageRect = dom.pipeStage.getBoundingClientRect();
    const w = Math.max(1, Math.round(stageRect.width));
    const h = Math.max(1, Math.round(dom.pipeStage.scrollHeight || stageRect.height));
    dom.pipeSvg.setAttribute("viewBox", `0 0 ${w} ${h}`);

    const geomByTopic = new Map();
    const nodeEls = dom.pipeNodes.querySelectorAll(".pipe-node");
    for (const el of nodeEls) {
      const id = el.dataset.topic || "";
      const rect = el.getBoundingClientRect();
      geomByTopic.set(id, {
        left: rect.left - stageRect.left,
        top: rect.top - stageRect.top,
        bottom: rect.bottom - stageRect.top,
        cy: rect.top - stageRect.top + Math.min(20, rect.height / 2),
      });
    }

    const layer = document.createDocumentFragment();
    for (const row of rows) {
      if (!row.parentId) continue;
      const pGeom = geomByTopic.get(row.parentId);
      const cGeom = geomByTopic.get(row.id);
      if (!pGeom || !cGeom) continue;

      const x0 = Math.max(4, pGeom.left + 4);
      const y0 = pGeom.bottom;
      const x1 = cGeom.left;
      const y1 = cGeom.cy;
      const r = Math.min(5, Math.max(2, (x1 - x0) * 0.5));
      const d = `M ${x0.toFixed(1)} ${y0.toFixed(1)} L ${x0.toFixed(1)} ${(y1 - r).toFixed(1)} Q ${x0.toFixed(1)} ${y1.toFixed(1)} ${(x0 + r).toFixed(1)} ${y1.toFixed(1)} L ${x1.toFixed(1)} ${y1.toFixed(1)}`;

      const edgeKey = `${row.parentId}=>${row.id}`;
      const isLit = Boolean(focusId) && chainEdges.has(edgeKey);
      const cls = [
        "pipe-path-base",
        focusId && !isLit ? "is-dimmed" : "",
        isLit ? "is-lit" : "",
      ]
        .filter(Boolean)
        .join(" ");
      layer.appendChild(svgEl("path", { d, class: cls }));
    }

    dom.pipeSvg.replaceChildren(layer);
  }

  function renderArchiveList(allTopics, reportedArchivedCount) {
    const archivedSortTs = (t) => {
      if (!t || typeof t !== "object") return 0;
      const direct = Number(t.last_at_ts || t._last_at || 0);
      if (Number.isFinite(direct) && direct > 0) return direct;
      const rawIso = String(t.updated_at || t.last_activity_at || "").trim();
      if (rawIso) {
        const parsed = Date.parse(rawIso);
        if (Number.isFinite(parsed) && parsed > 0) return parsed / 1000;
      }
      return 0;
    };
    const archivedTopics = allTopics
      .filter((t) => t && Physics.normalizeItemBucket(t) === "archived")
      .slice()
      .sort((a, b) => {
        const dt = archivedSortTs(b) - archivedSortTs(a);
        if (dt !== 0) return dt;
        return String(a.title || a.topic || a.id || "").localeCompare(
          String(b.title || b.topic || b.id || "")
        );
      });
    const archivedCount = Math.max(archivedTopics.length, Number(reportedArchivedCount) || 0);
    if (dom.countArchived) dom.countArchived.textContent = String(archivedCount);

    const frag = document.createDocumentFragment();
    for (const t of archivedTopics) {
      const tid = String(t.id || t.topic || t.title);
      const titleText = t.title || t.topic || tid;

      const wrap = document.createElement("div");
      wrap.className = "archive-entry";
      wrap.dataset.topic = tid;
      wrap.dataset.expandable = "false";
      if (t._locally_archived) {
        wrap.dataset.localArchived = "true";
      }
      wrap.setAttribute("role", "listitem");

      const rowWrap = document.createElement("div");
      rowWrap.className = "archive-row";
      if (state.lastLocatedTopicId && state.lastLocatedTopicId === tid) {
        rowWrap.classList.add("is-active-topic");
      }

      const triggerBtn = document.createElement("button");
      triggerBtn.type = "button";
      triggerBtn.className = "archive-row-trigger";
      triggerBtn.dataset.locateFeedback = "row";
      triggerBtn.dataset.topicId = tid;
      triggerBtn.title = `${titleText} · 点击打开右侧对话`;

      const left = document.createElement("span");
      left.className = "archive-row-left";

      const dot = document.createElement("span");
      dot.className = "status-dot status-dot--archived";
      dot.setAttribute("aria-hidden", "true");

      const title = document.createElement("span");
      title.className = "archive-item-title";
      title.textContent = titleText;

      const locateHint = document.createElement("span");
      locateHint.className = "row-locate-hint";
      locateHint.setAttribute("aria-live", "polite");
      locateHint.hidden = true;

      left.append(dot, title, locateHint);
      triggerBtn.appendChild(left);
      triggerBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        locateTopicInParent(t, true, triggerBtn, {
          feedbackEl: rowWrap,
          topicId: tid,
        });
      });
      rowWrap.appendChild(triggerBtn);

      if (t._locally_archived) {
        const restoreBtn = document.createElement("button");
        restoreBtn.type = "button";
        restoreBtn.className = "topic-restore-btn";
        restoreBtn.textContent = "恢复";
        restoreBtn.title = "恢复到已完成";
        restoreBtn.setAttribute("aria-label", "恢复此话题");
        restoreBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          restoreTopicLocally(t);
        });
        rowWrap.appendChild(restoreBtn);
      }

      wrap.append(rowWrap);
      frag.appendChild(wrap);
    }
    if (dom.archiveList) {
      dom.archiveList.replaceChildren(frag);
      dom.archiveList.hidden = !state.archiveExpanded;
    }
    if (dom.btnArchiveToggle) {
      dom.btnArchiveToggle.setAttribute("aria-expanded", String(state.archiveExpanded));
    }
  }

  /* ---------- Authoritative Backend Snapshot Pipeline ---------- */

  function setConnStatus(mode, detail) {
    state.connMode = mode;
    const reason = cleanText(detail || "");
    if (dom.liveDot) {
      dom.liveDot.setAttribute("data-conn", mode);
    }
    if (dom.liveLabel) {
      dom.liveLabel.setAttribute("data-conn", mode);
      if (mode === "offline") {
        dom.liveLabel.textContent = "演示";
        dom.liveLabel.hidden = false;
      } else if (mode === "error") {
        dom.liveLabel.textContent = "异常";
        dom.liveLabel.hidden = false;
      } else if (mode === "poll") {
        dom.liveLabel.textContent = "重连";
        dom.liveLabel.hidden = false;
      } else {
        dom.liveLabel.textContent = "";
        dom.liveLabel.hidden = true;
      }
    }
    if (dom.livePill) {
      if (mode === "error") {
        dom.livePill.title = reason
          ? `快照拉取失败（${reason}），正在自动重试`
          : "快照拉取失败，正在自动重试";
      } else if (mode === "poll") {
        dom.livePill.title = "实时流断开，正在轮询重试";
      } else if (mode === "offline") {
        dom.livePill.title = "离线演示模式（本地静态快照）";
      } else {
        dom.livePill.title = "实时只读数据源状态（0 Token 纯本地物理引擎）";
      }
    }
    if (mode === "error" && !state.effectiveSnapshot && dom.pipeEmpty) {
      dom.pipeEmpty.textContent = reason
        ? `数据拉取失败（${reason}），正在自动重试…`
        : "数据拉取失败，正在自动重试…";
      dom.pipeEmpty.hidden = false;
    }
  }

  function notifyParentCounts() {
    postToParent({
      type: "task-radar-counts",
      counts: {
        pending: state.liveCounts.pending,
        running: state.liveCounts.running,
        done: state.liveCounts.done,
        done_unarchived: state.liveCounts.done,
        requires_action: state.liveCounts.pending,
        action: state.liveCounts.pending,
        archived: state.liveCounts.archived,
      },
    });
  }

  /**
   * Build authoritative snapshot solely from `collector.py` backend telemetry.
   */
  function buildEffectiveSnapshot() {
    const backend = state.backendSnapshot;
    if (!backend) return null;
    const topics = Array.isArray(backend.topics) ? backend.topics : [];
    const counts = Physics.extractThreeCounts(backend.counts);
    const archived =
      backend.counts && Number.isFinite(Number(backend.counts.archived))
        ? Math.max(0, Math.round(Number(backend.counts.archived)))
        : topics.filter((t) => Physics.normalizeItemBucket(t) === "archived").length;
    return {
      source: "backend",
      counts: {
        pending: counts.pending,
        running: counts.running,
        done: counts.done,
        done_unarchived: counts.done,
        archived,
      },
      pulse: backend.pulse && typeof backend.pulse === "object" ? backend.pulse : null,
      topics,
    };
  }

  function applyEffectiveState(opts) {
    const rawSnap = buildEffectiveSnapshot();
    if (!rawSnap) return;
    const { snap, autoRestored } = applyLocalArchiveOverlay(rawSnap);
    if (!snap) return;
    state.activeDepDone = enrichSnapshotDependencies(snap.topics);
    state.effectiveSnapshot = snap;

    const unarchivedTopics = snap.topics.filter(
      (t) => Physics.normalizeItemBucket(t) !== "archived"
    );
    const diff = Physics.diffTopicBuckets(state.prevBucketMap, unarchivedTopics);
    const suppressFlow = Boolean(opts && opts.suppressFlow) || !state.hasBaseline;
    state.prevBucketMap = diff.nextMap;
    state.hasBaseline = true;

    state.liveCounts = {
      pending: snap.counts.pending,
      running: snap.counts.running,
      done: snap.counts.done,
      archived: snap.counts.archived,
    };

    setVesselTargets(
      state.liveCounts.pending,
      state.liveCounts.running,
      state.liveCounts.done
    );

    const transitions = diff.transitions.slice();
    const seenTrIds = new Set(transitions.map((tr) => tr.id));
    for (const ar of autoRestored) {
      if (ar.to === "pending" || ar.to === "running") {
        if (!seenTrIds.has(ar.id)) {
          seenTrIds.add(ar.id);
          transitions.push({ id: ar.id, title: ar.title, from: "done", to: ar.to });
        }
      } else if (ar.to === "done" && !suppressFlow && !state.reducedMotion) {
        spawnLandingRipple("done");
      }
    }

    if (!suppressFlow && !state.reducedMotion && transitions.length > 0) {
      transitions.slice(0, 3).forEach((tr, idx) => {
        if (idx === 0) {
          triggerLiquidFlow(tr.from, tr.to, tr.title);
        } else {
          window.setTimeout(() => {
            triggerLiquidFlow(tr.from, tr.to, tr.title);
          }, idx * 240);
        }
      });
    }

    notifyParentCounts();
    renderPulseStrip(snap.pulse || computeFallbackPulse(snap));
    updateFilterBar();
    renderPipeTree(snap);
  }

  function applyBackendSnapshot(snap) {
    if (!snap || typeof snap !== "object") return;
    state.backendSnapshot = snap;
    applyEffectiveState({ suppressFlow: !state.hasBaseline });
  }

  /* ---------- Data Transport (Same-Origin Snapshot + SSE + Fallback) ---------- */

  function resolveApiBase(pathnameOpt) {
    const p =
      typeof pathnameOpt === "string"
        ? pathnameOpt
        : (window.location && window.location.pathname) || "";
    const idx = p.indexOf("/_task_radar/");
    if (idx >= 0) {
      return p.slice(0, idx) + "/_task_radar";
    }
    if (p === "/_task_radar" || p.endsWith("/_task_radar")) {
      return p;
    }
    const pluginMatch = p.match(/^(\/plugins\/[^/]+)(?:\/|$)/);
    if (pluginMatch) {
      return pluginMatch[1] + "/_task_radar";
    }
    try {
      if (typeof window.__colliePluginProxyPrefix === "string") {
        const pref = window.__colliePluginProxyPrefix.replace(/\/+$/, "");
        if (pref) return pref + "/_task_radar";
      }
    } catch (_err) {
      // ignore
    }
    return "/_task_radar";
  }

  const API_BASE = resolveApiBase();

  async function fetchJsonSnapshot(url) {
    const resp = await fetch(url, {
      cache: "no-store",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return await resp.json();
  }

  function startPollFallback() {
    if (state.pollTimer) return;
    if (state.connMode !== "error") setConnStatus("poll");
    state.pollTimer = window.setInterval(async () => {
      try {
        const snap = await fetchJsonSnapshot(API_BASE + "/api/snapshot");
        setConnStatus("live");
        applyBackendSnapshot(snap);
        if (!state.eventSource) {
          connectLiveStream();
        }
      } catch (err) {
        setConnStatus("error", err && err.message ? err.message : "网络异常");
      }
    }, 4500);
  }

  function stopPollFallback() {
    if (state.pollTimer) {
      window.clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function connectLiveStream() {
    if (typeof window.EventSource !== "function") {
      startPollFallback();
      return;
    }
    if (state.eventSource) return;
    try {
      const es = new EventSource(API_BASE + "/api/stream");
      state.eventSource = es;
      es.addEventListener("open", () => {
        stopPollFallback();
        setConnStatus("live");
      });
      es.addEventListener("snapshot", (ev) => {
        try {
          const snap = JSON.parse(ev.data);
          stopPollFallback();
          setConnStatus("live");
          applyBackendSnapshot(snap);
        } catch (_err) {
          // ignore malformed frame
        }
      });
      es.addEventListener("error", () => {
        startPollFallback();
      });
    } catch (_err) {
      startPollFallback();
    }
  }

  function notifyParentReady() {
    postToParent({ type: "tr_iframe_ready", version: PLUGIN_VERSION });
  }

  async function bootstrapData() {
    const params = new URLSearchParams((window.location && window.location.search) || "");
    if (params.get("embed") === "1" && document.documentElement) {
      document.documentElement.dataset.embed = "1";
    }
    const initialTab = params.get("tab") || params.get("filter");
    const initialFocus = params.get("focus") || params.get("expand_topic");
    const expandFirst = params.get("expand_first") === "1";

    if (initialTab) {
      const nb = Physics.normalizeBucketName(initialTab);
      if (nb && nb !== "archived") {
        state.activeBucketFilter = nb;
      }
    }

    if (window.__TASK_RADAR_BOOTSTRAP__ && typeof window.__TASK_RADAR_BOOTSTRAP__ === "object") {
      setConnStatus("live");
      applyBackendSnapshot(window.__TASK_RADAR_BOOTSTRAP__);
    } else {
      try {
        const snap = await fetchJsonSnapshot(API_BASE + "/api/snapshot");
        setConnStatus("live");
        applyBackendSnapshot(snap);
        connectLiveStream();
      } catch (err) {
        setConnStatus("error", err && err.message ? err.message : "连接失败");
        startPollFallback();
      }
    }

    if (initialFocus) {
      jumpToTopicByName(initialFocus);
    } else if (expandFirst) {
      state.autoExpandFirstPending = true;
      if (state.forest.rows.length > 0) {
        const firstExpRow = state.forest.rows.find((r) => {
          const ups = [...(state.forest.upstreamMap.get(r.id) || [])];
          const downs = [...(state.forest.downstreamMap.get(r.id) || [])];
          return collectTopicExecutionState(r.topic, ups, downs, false).expandable;
        });
        if (firstExpRow) {
          state.pinnedTopic = firstExpRow.id;
          state.pinnedTopicTitle = firstExpRow.title;
        }
        state.autoExpandFirstPending = false;
        updatePipeHighlightAndGeometry();
      }
    }
  }

  /* ---------- Event Wiring ---------- */

  function bindEvents() {
    if (dom.btnTabAll) {
      dom.btnTabAll.addEventListener("click", () => setBucketTab(null));
    }

    // Braun burette readout columns (direct 3-state filter + synchronized canvas hover + keyboard nav)
    const buretteCols = [
      { key: "pending", el: dom.buretteColPending },
      { key: "running", el: dom.buretteColRunning },
      { key: "done", el: dom.buretteColDone },
    ];
    for (const item of buretteCols) {
      if (!item.el) continue;
      item.el.addEventListener("click", () => toggleBucketFilter(item.key));
      item.el.addEventListener("mouseenter", () => setHoveredChamber(item.key));
      item.el.addEventListener("mouseleave", () => {
        if (state.hoveredChamber === item.key) setHoveredChamber(null);
      });
    }
    if (dom.buretteReadouts) {
      dom.buretteReadouts.addEventListener("keydown", (ev) => {
        const idx = buretteCols.findIndex((b) => b.el === document.activeElement);
        if (idx < 0) return;
        let nextIdx = -1;
        if (ev.key === "ArrowRight") nextIdx = (idx + 1) % buretteCols.length;
        else if (ev.key === "ArrowLeft") nextIdx = (idx - 1 + buretteCols.length) % buretteCols.length;
        else if (ev.key === "Home") nextIdx = 0;
        else if (ev.key === "End") nextIdx = buretteCols.length - 1;
        if (nextIdx >= 0 && buretteCols[nextIdx].el && typeof buretteCols[nextIdx].el.focus === "function") {
          ev.preventDefault();
          buretteCols[nextIdx].el.focus();
        }
      });
    }

    // Layer 3: Capillary micro-connector & filter bar clear controls
    if (dom.btnCapillaryDep) {
      dom.btnCapillaryDep.addEventListener("click", toggleDepDoneFilter);
      dom.btnCapillaryDep.addEventListener("mouseenter", () => {
        state.hoveredDepNode = true;
        requestRenderFrame();
      });
      dom.btnCapillaryDep.addEventListener("mouseleave", () => {
        state.hoveredDepNode = false;
        requestRenderFrame();
      });
    }
    if (dom.btnDepFilterClear) {
      dom.btnDepFilterClear.addEventListener("click", () => setBucketTab(null));
    }

    // Hover & click directly on the 3 Braun burettes (and Layer 3 capillary micro-connector)
    if (dom.tanksCanvas) {
      dom.tanksCanvas.addEventListener("mousemove", (ev) => {
        const rect = dom.tanksCanvas.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        const x = ((ev.clientX - rect.left) / rect.width) * CANVAS_W;
        const y = ((ev.clientY - rect.top) / rect.height) * CANVAS_H;
        const onDep = hitTestDepNodeAtPoint(x, y);
        if (state.hoveredDepNode !== onDep) {
          state.hoveredDepNode = onDep;
          requestRenderFrame();
        }
        setHoveredChamber(onDep ? null : hitTestChamberAtPoint(x, y));
      });
      dom.tanksCanvas.addEventListener("mouseleave", () => {
        if (state.hoveredDepNode) {
          state.hoveredDepNode = false;
          requestRenderFrame();
        }
        setHoveredChamber(null);
      });
      dom.tanksCanvas.addEventListener("click", (ev) => {
        const rect = dom.tanksCanvas.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        const x = ((ev.clientX - rect.left) / rect.width) * CANVAS_W;
        const y = ((ev.clientY - rect.top) / rect.height) * CANVAS_H;
        if (hitTestDepNodeAtPoint(x, y)) {
          toggleDepDoneFilter();
          return;
        }
        const hit = hitTestChamberAtPoint(x, y);
        if (hit) {
          toggleBucketFilter(hit);
        }
      });
    }

    if (dom.btnArchiveToggle) {
      dom.btnArchiveToggle.addEventListener("click", () => {
        state.archiveExpanded = !state.archiveExpanded;
        if (dom.archiveList) dom.archiveList.hidden = !state.archiveExpanded;
        dom.btnArchiveToggle.setAttribute("aria-expanded", String(state.archiveExpanded));
      });
    }

    window.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") {
        if (state.pinnedTopic || state.hoveredTopic) {
          state.pinnedTopic = null;
          state.pinnedTopicTitle = null;
          state.hoveredTopic = null;
          updatePipeHighlightAndGeometry();
        } else if (state.activeBucketFilter || state.depDoneFilter) {
          setBucketTab(null);
        }
      }
    });

    window.addEventListener("resize", () => {
      forceCanvasRepaint();
    });

    window.addEventListener("pageshow", () => {
      forceCanvasRepaint();
    });

    if (typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") {
          forceCanvasRepaint();
          notifyParentReady();
        }
      });
    }

    if (typeof window.ResizeObserver === "function") {
      const canvasRoTarget = dom.tanksStage || dom.tanksCanvas || dom.rail;
      if (canvasRoTarget) {
        const canvasRo = new window.ResizeObserver((entries) => {
          let becameVisible = false;
          let isZero = false;
          for (const entry of entries || []) {
            const cr = entry && entry.contentRect;
            if (!cr) continue;
            if (cr.width <= 0 || cr.height <= 0) {
              isZero = true;
            } else if (
              state.vessels.wasZeroSized ||
              Math.abs(cr.width - state.vessels.lastCanvasCssW) > 0.5 ||
              Math.abs(cr.height - state.vessels.lastCanvasCssH) > 0.5
            ) {
              state.vessels.lastCanvasCssW = cr.width;
              state.vessels.lastCanvasCssH = cr.height;
              becameVisible = true;
            }
          }
          if (isZero && !becameVisible) {
            state.vessels.wasZeroSized = true;
          } else if (becameVisible) {
            forceCanvasRepaint();
          }
        });
        canvasRo.observe(canvasRoTarget);
      }

      if (dom.pipeNodes) {
        const ro = new window.ResizeObserver(() => {
          updatePipeHighlightAndGeometry();
        });
        ro.observe(dom.pipeNodes);
      }
    }

    if (typeof window.matchMedia === "function") {
      try {
        const motionMq = window.matchMedia("(prefers-reduced-motion: reduce)");
        state.reducedMotion = Boolean(motionMq.matches);
        if (motionMq && typeof motionMq.addEventListener === "function") {
          motionMq.addEventListener("change", (ev) => {
            state.reducedMotion = Boolean(ev && ev.matches);
            if (state.reducedMotion && state.vessels.rafId) {
              window.cancelAnimationFrame(state.vessels.rafId);
              state.vessels.rafId = 0;
              state.vessels.lastFrameAt = 0;
            }
            forceCanvasRepaint();
          });
        }
      } catch (_err) {
        state.reducedMotion = false;
      }
    }

    window.addEventListener("message", (ev) => {
      if (ev.origin !== window.location.origin || ev.source !== window.parent) return;
      const msg = ev && ev.data;
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "task-radar-set-theme" && VALID_THEMES.has(msg.theme)) {
        state.hasInjectParent = true;
        applyTheme(msg.theme, false);
      } else if (msg.type === "task-radar-expanded") {
        state.hasInjectParent = true;
        forceCanvasRepaint();
        if (typeof window.requestAnimationFrame === "function" && !state.reducedMotion) {
          window.requestAnimationFrame(() => {
            forceCanvasRepaint();
          });
        }
      } else if (msg.type === "task-radar-snapshot" && msg.snapshot) {
        state.hasInjectParent = true;
        setConnStatus("live");
        applyBackendSnapshot(msg.snapshot);
      } else if (msg.type === "task-radar-request-counts") {
        state.hasInjectParent = true;
        notifyParentCounts();
      } else if (msg.type === "task-radar-locate-result") {
        state.hasInjectParent = true;
        settleLocateRequest(String(msg.requestId || ""), msg);
      } else if (msg.type === "task-radar-set-tab") {
        state.hasInjectParent = true;
        setBucketTab(msg.tab || null);
      } else if (msg.type === "task-radar-expand-topic" && msg.topic) {
        state.hasInjectParent = true;
        jumpToTopicByName(msg.topic);
      }
    });
  }

  /* ---------- Init ---------- */

  window.TaskRadarSidebar = {
    PLUGIN_VERSION,
    VERSION,
    LOCAL_ARCHIVE_STORAGE_KEY,
    LOCAL_ARCHIVE_TTL_MS,
    resolveApiBase,
    forceCanvasRepaint,
    notifyParentReady,
    enrichSnapshotDependencies,
    toggleDepDoneFilter,
    jumpToTopicByName,
    locateTopicInDocument,
    locateTopicInParent,
    showLocateButtonFeedback,
    getLocalArchiveKey,
    readLocalArchivedMap,
    archiveTopicLocally,
    restoreTopicLocally,
    applyLocalArchiveOverlay,
    applyBackendSnapshot,
    getEffectiveSnapshot: () => state.effectiveSnapshot,
    getLiveCounts: () => Object.assign({}, state.liveCounts),
  };

  function init() {
    state.reducedMotion = isReducedMotionPreferred();
    try {
      applyTheme(resolveInitialTheme(), false);
    } catch (_err) {
      // ignore non-critical theme init failure
    }
    try {
      bindEvents();
    } catch (_err) {
      // ignore optional node bind failure
    }
    notifyParentReady();
    bootstrapData();
    requestRenderFrame();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }
})();

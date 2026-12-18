/**
 * task-radar v0.9.6 · Collie Live Left-Sidebar Zero-Destruction Mutual-Fold Injector
 *
 * Verified against live Collie Hub DOM (`http://127.0.0.1:7788/`):
 *   aside.side > #side-full
 *     ├── header.side-head           (brand bar — NEVER folded)
 *     ├── nav.side-nav
 *     │    ├── #nav-collie           (main chat entry — NEVER folded)
 *     │    ├── #tr-radar-toggle-row  (injected 1-line micro-strip trigger)
 *     │    └── #nav-auto             (NEVER folded — permanently visible in top nav)
 *     ├── #tr-radar-drawer           (injected iframe drawer, sibling of .side-scroll, before #side-plugins)
 *     ├── .side-scroll               (folded on expand)
 *     ├── #local-app                 (folded on expand)
 *     ├── #side-plugins              (NEVER folded — permanently visible at bottom)
 *     └── footer.side-foot           (NEVER folded — permanently visible at bottom)
 *
 * Strict invariants:
 * - Zero external CDN · Zero XSS sinks (no innerHTML / outerHTML / eval).
 * - Zero modification to native Collie core nodes; `?native=1` = zero injection.
 * - Collapsing removes all `data-tr-folded` & `data-tr-expanded` attributes for 100% spotless restore.
 * - Strict same-origin `postMessage` (`ev.source === iframeEl.contentWindow && ev.origin === window.location.origin`).
 */
(function (root, factory) {
  "use strict";
  const api = factory();
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === "object") {
    root.TaskRadarInject = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : typeof window !== "undefined" ? window : this, () => {
  "use strict";

  const PLUGIN_VERSION = "0.9.6";
  const VERSION = PLUGIN_VERSION;
  const LOCAL_ARCHIVE_STORAGE_KEY = "taskRadar.archivedTopics.v1";
  const LOCAL_ARCHIVE_TTL_MS = 30 * 86400 * 1000;
  const STYLE_ID = "tr-inject-style";
  const TOGGLE_ROW_ID = "tr-radar-toggle-row";
  const DRAWER_ID = "tr-radar-drawer";
  const IFRAME_ID = "tr-radar-iframe";
  const FOLD_ATTR = "data-tr-folded";
  const EXPANDED_ATTR = "data-tr-expanded";

  function isNativeBypassUrl(searchStr) {
    try {
      const qs = new URLSearchParams(searchStr || "");
      return qs.get("native") === "1";
    } catch (_err) {
      return false;
    }
  }

  function extractViewQuery(searchStr) {
    try {
      const qs = new URLSearchParams(searchStr || "");
      const tab = (qs.get("tr_tab") || qs.get("tab") || "").trim();
      const focus = (qs.get("tr_focus") || qs.get("expand_topic") || "").trim();
      const expandFirst = qs.get("tr_expand_first") === "1" || qs.get("expand_first") === "1";
      const expand =
        qs.get("tr_open") === "1" ||
        qs.get("radar") === "1" ||
        Boolean(tab) ||
        Boolean(focus) ||
        expandFirst;
      return { tab, focus, expandFirst, expand };
    } catch (_err) {
      return { tab: "", focus: "", expandFirst: false, expand: false };
    }
  }

  function resolveProxyPrefix(doc, loc) {
    try {
      if (typeof window !== "undefined" && typeof window.__colliePluginProxyPrefix === "string") {
        const p = window.__colliePluginProxyPrefix.replace(/\/+$/, "");
        if (p) return p;
      }
    } catch (_err) {
      // ignore
    }
    try {
      const pathname = (loc && loc.pathname) || "";
      const m = pathname.match(/^(\/plugins\/[^/]+)(?:\/|$)/);
      if (m) return m[1];
    } catch (_err) {
      // ignore
    }
    try {
      if (doc && doc.currentScript && doc.currentScript.src) {
        const u = new URL(doc.currentScript.src, (loc && loc.href) || "http://127.0.0.1:17799/");
        const idx = u.pathname.indexOf("/_task_radar/");
        if (idx > 0) return u.pathname.slice(0, idx);
      }
    } catch (_err) {
      // ignore
    }
    return "";
  }

  function detectCollieTheme(doc, win) {
    const html = doc && doc.documentElement;
    const rawThemeAttr =
      html && typeof html.getAttribute === "function" ? html.getAttribute("data-theme") : "";
    const rawCoatAttr =
      html && typeof html.getAttribute === "function" ? html.getAttribute("data-coat") : "";
    const rawTheme = String(
      (html && html.dataset && html.dataset.theme) || rawThemeAttr || ""
    ).toLowerCase();
    const coat = String(
      (html && html.dataset && html.dataset.coat) || rawCoatAttr || ""
    ).toLowerCase();

    let isDark = false;
    if (rawTheme === "dark") {
      isDark = true;
    } else if (rawTheme === "light") {
      isDark = false;
    } else if (win && typeof win.matchMedia === "function") {
      try {
        isDark = Boolean(win.matchMedia("(prefers-color-scheme: dark)").matches);
      } catch (_err) {
        isDark = false;
      }
    }

    if (isDark) {
      return coat === "shiba" ? "warm-dark" : "cool-dark";
    }
    if (coat === "husky" || coat === "russian-blue") {
      return "cool-light";
    }
    return "warm-light";
  }

  function _cleanText(raw) {
    return String(raw || "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function _cssEscape(raw) {
    const str = String(raw || "");
    if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
      return CSS.escape(str);
    }
    return str.replace(/([!"#$%&'()*+,./:;<=>?@[\\\]^`{|}~\s])/g, "\\$1");
  }

  function _hasClass(el, cls) {
    if (!el) return false;
    if (el.classList && typeof el.classList.contains === "function") {
      return el.classList.contains(cls);
    }
    const raw = String(el.className || "");
    return raw.split(/\s+/).includes(cls);
  }

  function _queryAll(root, selector) {
    if (!root || typeof root.querySelectorAll !== "function") return [];
    try {
      return Array.from(root.querySelectorAll(selector) || []);
    } catch (_err) {
      return [];
    }
  }

  function _queryOne(root, selector) {
    if (!root || typeof root.querySelector !== "function") return null;
    try {
      return root.querySelector(selector);
    } catch (_err) {
      return null;
    }
  }

  function _normalizeEpochSec(raw) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return n > 1e12 ? n / 1000 : n;
  }

  function _getTopicLatestEntryId(item) {
    if (!item || typeof item !== "object") return "";
    const nb = item.notebook && typeof item.notebook === "object" ? item.notebook : null;
    return _cleanText(item.latest_entry_id || (nb && nb.latest_entry_id) || "");
  }

  function _isNewerEntryId(curId, recId) {
    const cur = _cleanText(curId || "");
    const rec = _cleanText(recId || "");
    if (!cur || !rec || cur === rec) return false;
    const mCur = cur.match(/^([a-z]+)(\d+)$/i);
    const mRec = rec.match(/^([a-z]+)(\d+)$/i);
    if (mCur && mRec && mCur[1].toLowerCase() === mRec[1].toLowerCase()) {
      return Number(mCur[2]) > Number(mRec[2]);
    }
    return true;
  }

  function _isLocalArchiveEntryExpired(rec, nowMs) {
    if (!rec || typeof rec !== "object") return true;
    const rawArchivedAt = Number(rec.archivedAt);
    if (!Number.isFinite(rawArchivedAt) || rawArchivedAt <= 0) return false;
    const archivedAtMs = rawArchivedAt > 1e12 ? rawArchivedAt : rawArchivedAt * 1000;
    const refNowMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    return refNowMs - archivedAtMs > LOCAL_ARCHIVE_TTL_MS;
  }

  function _readLocalArchivedMap(win) {
    try {
      const storage = win && win.localStorage;
      if (!storage || typeof storage.getItem !== "function") return {};
      const raw = storage.getItem(LOCAL_ARCHIVE_STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch (_err) {
      return {};
    }
  }

  function _applyLocalArchiveToCounts(rawCounts, items, win, opts) {
    const c = extractThreeCounts(rawCounts);
    const src =
      rawCounts && rawCounts.counts && typeof rawCounts.counts === "object"
        ? rawCounts.counts
        : rawCounts || {};
    const baseArchived = Number.isFinite(Number(src.archived))
      ? Math.max(0, Math.round(Number(src.archived)))
      : 0;
    const list = Array.isArray(items) ? items : [];
    if (list.length === 0) {
      return { pending: c.pending, running: c.running, done: c.done, archived: baseArchived };
    }
    const store = _readLocalArchivedMap(win);
    if (Object.keys(store).length === 0) {
      return { pending: c.pending, running: c.running, done: c.done, archived: baseArchived };
    }
    const nowMs =
      opts && Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
    let hiddenDone = 0;
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const bkt = String(item.bucket || "").toLowerCase();
      if (bkt !== "done" && bkt !== "done_unarchived") continue;
      if (item.pinned_by_active_dep) continue;
      const k = _normMatchKey(item.title || item.topic || "") || _cleanText(item.id || "");
      const rec =
        k &&
        Object.prototype.hasOwnProperty.call(store, k) &&
        store[k] &&
        typeof store[k] === "object"
          ? store[k]
          : null;
      if (!rec || _isLocalArchiveEntryExpired(rec, nowMs)) continue;
      const curLastAt = _normalizeEpochSec(
        item.last_at_ts !== undefined && item.last_at_ts !== null ? item.last_at_ts : item._last_at
      );
      const curEntryId = _getTopicLatestEntryId(item);
      const recLastAt = _normalizeEpochSec(rec.lastAt);
      const recArchivedAt = _normalizeEpochSec(rec.archivedAt);
      const recEntryId = _cleanText(rec.latestEntryId || "");
      const hasNewerTs =
        recLastAt > 0
          ? curLastAt > recLastAt
          : curLastAt > 0 && recArchivedAt > 0 && curLastAt > recArchivedAt;
      const olderThanArchiveWithoutPrevTs =
        recLastAt === 0 && curLastAt > 0 && recArchivedAt > 0 && curLastAt <= recArchivedAt;
      const hasNewerEntry =
        !olderThanArchiveWithoutPrevTs && _isNewerEntryId(curEntryId, recEntryId);
      if (hasNewerTs || hasNewerEntry) {
        continue;
      }
      hiddenDone += 1;
    }
    return {
      pending: c.pending,
      running: c.running,
      done: Math.max(0, c.done - hiddenDone),
      archived: baseArchived + hiddenDone,
    };
  }

  function extractThreeCounts(raw) {
    const src = raw && raw.counts && typeof raw.counts === "object" ? raw.counts : raw || {};
    const pendingRaw =
      src.pending !== undefined
        ? src.pending
        : src.requires_action !== undefined
          ? src.requires_action
          : src.action !== undefined
            ? src.action
            : 0;
    const runningRaw = src.running !== undefined ? src.running : 0;
    const doneRaw =
      src.done_unarchived !== undefined
        ? src.done_unarchived
        : src.done !== undefined
          ? src.done
          : 0;
    return {
      pending: Math.max(0, Math.round(Number(pendingRaw) || 0)),
      running: Math.max(0, Math.round(Number(runningRaw) || 0)),
      done: Math.max(0, Math.round(Number(doneRaw) || 0)),
    };
  }

  function formatStripLabels(counts, expanded) {
    const c = extractThreeCounts(counts);
    return {
      summary: `待拍板 ${c.pending} · 工作中 ${c.running} · 已完成 ${c.done}`,
      action: expanded ? "收起 ▾" : "展开 ▸",
      pending: c.pending,
      running: c.running,
      done: c.done,
      actionCount: c.pending,
    };
  }

  function _normMatchKey(raw) {
    return String(raw || "")
      .toLowerCase()
      .replace(/[\s\[\]【】()（）「」『』:：\-_·—/|.,，。!！?？]+/g, "");
  }

  function _flashLocatedElement(el, win) {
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

  function _getRowAttr(el, dataKey, attrName) {
    if (!el) return "";
    const dsVal = el.dataset && dataKey ? el.dataset[dataKey] : "";
    if (dsVal) return _cleanText(dsVal);
    if (typeof el.getAttribute === "function" && attrName) {
      return _cleanText(el.getAttribute(attrName) || "");
    }
    return "";
  }

  function _isNavCollieActive(el) {
    if (!el) return false;
    const aria = typeof el.getAttribute === "function" ? _cleanText(el.getAttribute("aria-current") || "") : "";
    return aria === "page" || _hasClass(el, "on") || _hasClass(el, "active");
  }

  function _isInsideInertSubtree(el) {
    let cur = el;
    while (cur) {
      if (cur.inert === true) return true;
      if (typeof cur.hasAttribute === "function" && cur.hasAttribute("inert")) return true;
      cur = cur.parentElement || null;
    }
    return false;
  }

  function _matchCollieThreadRow(rows, rootId, idCandidates, normTitle) {
    if (!Array.isArray(rows) || rows.length === 0) return null;

    const extractIds = (r) => ({
      pick: _getRowAttr(r, "thPick", "data-th-pick"),
      threadRoot: _getRowAttr(r, "threadRoot", "data-thread-root"),
      rootAttr: _getRowAttr(r, "rootId", "data-root-id"),
      latest: _getRowAttr(r, "thLatest", "data-th-latest"),
      focus: _getRowAttr(r, "thFocus", "data-th-focus"),
      dataId: _getRowAttr(r, "id", "data-id"),
    });

    // Pass 1a: Exact rootId match against primary thread root attributes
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

    // Pass 1b: Exact match of any candidate ID (rootId / latest entryId / pending entryId)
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

    // Pass 2: Exact normalized title match against data-th-topic, child .th-pop-title (text / title), or row title attr
    if (normTitle) {
      for (const r of rows) {
        const thTopic = _getRowAttr(r, "thTopic", "data-th-topic");
        const titleEl = _queryOne(r, ".th-pop-title");
        const titleElText = _cleanText(titleEl ? titleEl.textContent : "");
        const titleElAttr =
          titleEl && typeof titleEl.getAttribute === "function"
            ? _cleanText(titleEl.getAttribute("title") || "")
            : "";
        const rowTitleAttr =
          typeof r.getAttribute === "function" ? _cleanText(r.getAttribute("title") || "") : "";
        const rowTitleBase = rowTitleAttr ? _cleanText(rowTitleAttr.split(" · ")[0]) : "";

        const titleCandidates = [thTopic, titleElText, titleElAttr, rowTitleAttr, rowTitleBase];
        for (const cand of titleCandidates) {
          if (cand && _normMatchKey(cand) === normTitle) {
            return { row: r, ids: extractIds(r) };
          }
        }
      }

      // Pass 3: Bounded prefix match when .th-pop-title is visibly ellipsized
      if (normTitle.length >= 4) {
        for (const r of rows) {
          const titleEl = _queryOne(r, ".th-pop-title");
          const rawTitle = _cleanText(titleEl ? titleEl.textContent : "");
          if (rawTitle && (rawTitle.endsWith("…") || rawTitle.endsWith("..."))) {
            const stripped = rawTitle.replace(/(?:…|\.{3})+$/, "");
            const normPrefix = _normMatchKey(stripped);
            if (normPrefix.length >= 4 && normTitle.startsWith(normPrefix)) {
              return { row: r, ids: extractIds(r) };
            }
          }
        }
      }
    }

    return null;
  }

  function _resolveThreadClickTarget(row) {
    if (!row) return null;
    const tag = String(row.tagName || "").toUpperCase();
    if (
      tag === "BUTTON" ||
      _hasClass(row, "th-pop-item") ||
      Boolean(_getRowAttr(row, "thPick", "data-th-pick"))
    ) {
      return row;
    }
    return _queryOne(row, "button.th-pop-item, button[data-th-pick], .th-pop-item") || row;
  }

  /**
   * Locate a topic in the Collie main chat via zero-destruction native interaction:
   * 1. Prefer clicking the matching `#collie-threads-list .th-pop-item` button (opens Collie's native thread drawer).
   * 2. Fallback to scrolling `.msg[data-id]` / `.event[data-id]` / `[data-entry-id]` into view.
   * 3. Fallback to clicking `#nav-collie` only if not already on the main chat view.
   */
  function locateTopicInMainChat(doc, win, payload) {
    if (!doc || !payload || typeof payload !== "object") {
      return { ok: false, method: "none" };
    }
    const topic = _cleanText(payload.topic || "");
    const rootId = _cleanText(payload.rootId || payload.root_id || "");
    const entryId = _cleanText(payload.entryId || payload.entry_id || "");
    const pendingEntryId = _cleanText(payload.pendingEntryId || payload.pending_entry_id || "");
    const normTitle = _normMatchKey(topic);
    const idCandidates = [];
    for (const cid of [rootId, entryId, pendingEntryId]) {
      if (cid && !idCandidates.includes(cid)) idCandidates.push(cid);
    }

    const navCollie =
      typeof doc.getElementById === "function" ? doc.getElementById("nav-collie") : null;
    let navSwitched = false;
    const ensureNavCollieActive = () => {
      if (navCollie && !_isNavCollieActive(navCollie) && typeof navCollie.click === "function") {
        navCollie.click();
        navSwitched = true;
      }
    };

    const collectThreadRows = () => {
      const listEl =
        typeof doc.getElementById === "function" ? doc.getElementById("collie-threads-list") : null;
      if (!listEl) return { listEl: null, rows: [] };
      const rawRows = _queryAll(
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
    if (rows.length === 0 && navCollie && !_isNavCollieActive(navCollie)) {
      ensureNavCollieActive();
      ({ listEl: threadsList, rows } = collectThreadRows());
    }
    if (threadsList && rows.length > 0) {
      let matched = _matchCollieThreadRow(rows, rootId, idCandidates, normTitle);
      if (matched && matched.row) {
        if (navCollie && !_isNavCollieActive(navCollie)) {
          ensureNavCollieActive();
          const refreshed = collectThreadRows();
          if (refreshed.listEl && refreshed.rows.length > 0) {
            threadsList = refreshed.listEl;
            matched = _matchCollieThreadRow(refreshed.rows, rootId, idCandidates, normTitle) || matched;
          }
        }
        if (_isInsideInertSubtree(matched.row)) {
          const inactiveToggle = _queryOne(
            threadsList,
            '[data-th-inactive-toggle][aria-expanded="false"]'
          );
          if (inactiveToggle && typeof inactiveToggle.click === "function") {
            inactiveToggle.click();
          }
        }
        const clickTarget = _resolveThreadClickTarget(matched.row);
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
      const escapedTid = _cssEscape(tid);
      const candidates = [
        ..._queryAll(doc, `.msg[data-id="${escapedTid}"]`),
        ..._queryAll(doc, `.event[data-id="${escapedTid}"]`),
        ..._queryAll(doc, `[data-entry-id="${escapedTid}"]`),
      ];
      if (candidates.length > 0) {
        ensureNavCollieActive();
        const msgEl = candidates[candidates.length - 1];
        if (typeof msgEl.scrollIntoView === "function") {
          msgEl.scrollIntoView({ behavior: "smooth", block: "center" });
        }
        _flashLocatedElement(msgEl, win);
        return { ok: true, method: "main-chat-entry", topic, entryId: tid };
      }
    }

    // Tier 3 (Last-resort fallback): Switch to `#nav-collie` only when leaving another view
    if (navSwitched) {
      return { ok: true, method: "nav-collie", topic };
    }
    if (navCollie && !_isNavCollieActive(navCollie) && typeof navCollie.click === "function") {
      navCollie.click();
      return { ok: true, method: "nav-collie", topic };
    }

    return { ok: false, method: "none", topic };
  }

  function ensureStyles(doc) {
    if (!doc || !doc.head) return;
    if (typeof doc.getElementById === "function" && doc.getElementById(STYLE_ID)) return;
    const style = doc.createElement("style");
    style.id = STYLE_ID;
    style.textContent = [
      `[${FOLD_ATTR}="1"] { display: none !important; }`,
      `#side-full[${EXPANDED_ATTR}="1"] > nav.side-nav { flex-shrink: 0; padding-bottom: 4px !important; margin-bottom: 0 !important; }`,
      `#${TOGGLE_ROW_ID} {`,
      `  display: flex; align-items: center; justify-content: space-between; gap: 5px;`,
      `  width: 100%; box-sizing: border-box;`,
      `  padding: 6px 8px; margin: 1px 0 0;`,
      `  border: 1px solid transparent; border-radius: 9px;`,
      `  background: transparent; color: var(--fg-2, #55554f);`,
      `  font: inherit; font-size: 11px; line-height: 1.25;`,
      `  cursor: pointer; text-align: left; user-select: none;`,
      `  transition: background 120ms ease, color 120ms ease, border-color 120ms ease, border-radius 120ms ease;`,
      `}`,
      `#${TOGGLE_ROW_ID}:hover {`,
      `  background: var(--st-tint, var(--bg-3, rgba(128,128,128,0.09)));`,
      `  color: var(--fg, #111111);`,
      `}`,
      `#${TOGGLE_ROW_ID}[aria-expanded="true"] {`,
      `  background: var(--st-tint-strong, var(--bg-3, rgba(128,128,128,0.12)));`,
      `  border-color: var(--line, rgba(128,128,128,0.18));`,
      `  color: var(--fg, #111111);`,
      `}`,
      `#${TOGGLE_ROW_ID} .tr-left {`,
      `  display: inline-flex; align-items: center; gap: 5px;`,
      `  min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis;`,
      `  font-variant-numeric: tabular-nums;`,
      `}`,
      `#${TOGGLE_ROW_ID} .tr-dot {`,
      `  width: 6px; height: 6px; border-radius: 1.8px; flex-shrink: 0;`,
      `  background: var(--fg-3, #8e8e88); transition: background 160ms ease, box-shadow 160ms ease;`,
      `}`,
      `#${TOGGLE_ROW_ID}[data-tr-tone="running"] .tr-dot {`,
      `  background: #2D6CB4; box-shadow: 0 0 0 2px rgba(45,108,180,0.16);`,
      `}`,
      `#${TOGGLE_ROW_ID}[data-tr-tone="action"] .tr-dot {`,
      `  background: #C87A2A; box-shadow: 0 0 0 2px rgba(200,122,42,0.18);`,
      `}`,
      `#${TOGGLE_ROW_ID}[data-tr-tone="done"] .tr-dot {`,
      `  background: #3D8B5E; box-shadow: 0 0 0 2px rgba(61,139,94,0.16);`,
      `}`,
      `#${TOGGLE_ROW_ID} .tr-sep {`,
      `  opacity: 0.34; flex-shrink: 0;`,
      `}`,
      `#${TOGGLE_ROW_ID} .tr-action {`,
      `  flex-shrink: 0; font-size: 10.5px; color: var(--fg-3, #8e8e88);`,
      `  white-space: nowrap; transition: color 120ms ease;`,
      `}`,
      `#${TOGGLE_ROW_ID}:hover .tr-action,`,
      `#${TOGGLE_ROW_ID}[aria-expanded="true"] .tr-action {`,
      `  color: var(--fg, #111111);`,
      `}`,
      `#side-full[${EXPANDED_ATTR}="1"] > #side-plugins,`,
      `#side-full[${EXPANDED_ATTR}="1"] > footer.side-foot { flex-shrink: 0; }`,
      `#${DRAWER_ID} {`,
      `  display: none; flex: 1 1 0; min-height: 0; width: 100%;`,
      `  margin: 0; padding: 0;`,
      `  flex-direction: column; overflow: hidden;`,
      `  border-top: 1px solid var(--line, rgba(128,128,128,0.16));`,
      `  opacity: 0; transform: translateY(-2px);`,
      `  transition: opacity 180ms ease, transform 180ms ease;`,
      `}`,
      `#${DRAWER_ID}[data-tr-open="1"] {`,
      `  display: flex; opacity: 1; transform: translateY(0);`,
      `}`,
      `#${IFRAME_ID} {`,
      `  width: 100%; height: 100%; flex: 1 1 0; min-height: 0; border: 0;`,
      `  margin: 0; padding: 0;`,
      `  display: block; background: transparent;`,
      `}`,
      `[data-tr-locate-flash="1"] {`,
      `  outline: 2px solid #F8BA3F !important; outline-offset: 2px;`,
      `  transition: outline-color 280ms ease;`,
      `}`,
    ].join("\n");
    doc.head.appendChild(style);
  }

  function findSidebarRoot(doc) {
    if (!doc) return null;
    return (
      (typeof doc.getElementById === "function" && doc.getElementById("side-full")) ||
      _queryOne(doc, "aside.side .side-full") ||
      _queryOne(doc, "aside.side") ||
      _queryOne(doc, ".side") ||
      null
    );
  }

  function findCollieAnchors(doc) {
    if (!doc) return null;
    const sideFull =
      (typeof doc.getElementById === "function" && doc.getElementById("side-full")) ||
      _queryOne(doc, "aside.side .side-full");
    const navCollie =
      (typeof doc.getElementById === "function" && doc.getElementById("nav-collie")) ||
      (sideFull && _queryOne(sideFull, 'nav.side-nav a[href="#/collie"]'));
    if (!sideFull || !navCollie) return null;
    const sideNav = navCollie.parentElement || _queryOne(sideFull, "nav.side-nav");
    if (!sideNav) return null;
    const sideHead = _queryOne(sideFull, "header.side-head");
    return { sideFull, sideHead, sideNav, navCollie };
  }

  function _isProtectedChromeNode(el) {
    if (!el) return false;
    if (el.id === "nav-auto" || _hasClass(el, "nav-auto-slim")) return true;
    if (el.id === "side-plugins" || _hasClass(el, "side-plugins")) return true;
    if (_hasClass(el, "side-foot") || String(el.tagName || "").toLowerCase() === "footer") return true;
    return false;
  }

  function _isFoldableMiddleNode(el, sideHead, sideNav, drawerEl) {
    if (!el || el === sideHead || el === sideNav || el === drawerEl) return false;
    if (_isProtectedChromeNode(el)) return false;
    return (
      _hasClass(el, "side-scroll") ||
      el.id === "local-app" ||
      _hasClass(el, "local-app")
    );
  }

  function foldSiblings(anchors, drawerEl) {
    const { sideFull, sideHead, sideNav } = anchors;
    const navChildren = Array.from(sideNav.children || []);
    for (const child of navChildren) {
      if (_isProtectedChromeNode(child) && typeof child.removeAttribute === "function") {
        child.removeAttribute(FOLD_ATTR);
      }
    }
    const fullChildren = Array.from(sideFull.children || []);
    for (const child of fullChildren) {
      if (_isFoldableMiddleNode(child, sideHead, sideNav, drawerEl)) {
        child.setAttribute(FOLD_ATTR, "1");
      } else if (_isProtectedChromeNode(child) && typeof child.removeAttribute === "function") {
        child.removeAttribute(FOLD_ATTR);
      }
    }
    sideFull.setAttribute(EXPANDED_ATTR, "1");
  }

  function unfoldSiblings(sideFull) {
    if (!sideFull) return;
    if (typeof sideFull.removeAttribute === "function") {
      sideFull.removeAttribute(EXPANDED_ATTR);
    }
    if (typeof sideFull.querySelectorAll !== "function") return;
    const folded = Array.from(sideFull.querySelectorAll(`[${FOLD_ATTR}]`));
    for (const el of folded) {
      el.removeAttribute(FOLD_ATTR);
    }
  }

  function mountController(options) {
    const opts = options || {};
    const doc = opts.document || (typeof document !== "undefined" ? document : null);
    const win = opts.window || (typeof window !== "undefined" ? window : null);
    if (!doc) return null;

    const anchors = findCollieAnchors(doc);
    if (!anchors) return null;

    ensureStyles(doc);

    const basePrefix =
      typeof opts.proxyPrefix === "string"
        ? opts.proxyPrefix.replace(/\/+$/, "")
        : resolveProxyPrefix(doc, win && win.location);

    const viewQuery = extractViewQuery(win && win.location && win.location.search);

    const state = {
      expanded: false,
      counts: { pending: 0, running: 0, done: 0, archived: 0 },
      theme: detectCollieTheme(doc, win),
      iframeMounted: false,
      iframeCountsReady: false,
      eventSource: null,
      pollTimer: null,
      sidebarDebounce: null,
      sidebarObserver: null,
    };

    let toggleBtn = typeof doc.getElementById === "function" ? doc.getElementById(TOGGLE_ROW_ID) : null;
    let summaryEl = null;
    let actionEl = null;
    if (!toggleBtn) {
      toggleBtn = doc.createElement("button");
      toggleBtn.type = "button";
      toggleBtn.id = TOGGLE_ROW_ID;
      toggleBtn.setAttribute("aria-expanded", "false");
      toggleBtn.setAttribute("aria-controls", DRAWER_ID);
      toggleBtn.setAttribute("data-tr-tone", "idle");

      const left = doc.createElement("span");
      left.className = "tr-left";

      const dot = doc.createElement("span");
      dot.className = "tr-dot";
      dot.setAttribute("aria-hidden", "true");

      summaryEl = doc.createElement("span");
      summaryEl.className = "tr-summary";
      summaryEl.textContent = "待拍板 0 · 工作中 0 · 已完成 0";

      left.appendChild(dot);
      left.appendChild(summaryEl);

      const sep = doc.createElement("span");
      sep.className = "tr-sep";
      sep.setAttribute("aria-hidden", "true");
      sep.textContent = "|";

      actionEl = doc.createElement("span");
      actionEl.className = "tr-action";
      actionEl.textContent = "展开 ▸";

      toggleBtn.appendChild(left);
      toggleBtn.appendChild(sep);
      toggleBtn.appendChild(actionEl);

      // Insert strictly right below `#nav-collie` inside `nav.side-nav`
      anchors.sideNav.insertBefore(toggleBtn, anchors.navCollie.nextSibling);
    } else {
      summaryEl = _queryOne(toggleBtn, ".tr-summary");
      actionEl = _queryOne(toggleBtn, ".tr-action");
    }

    let drawerEl = typeof doc.getElementById === "function" ? doc.getElementById(DRAWER_ID) : null;
    if (!drawerEl) {
      drawerEl = doc.createElement("section");
      drawerEl.id = DRAWER_ID;
      drawerEl.setAttribute("aria-label", "牧群总览侧栏");
      drawerEl.setAttribute("aria-hidden", "true");
      drawerEl.setAttribute("data-tr-open", "0");
      anchors.sideFull.insertBefore(drawerEl, anchors.sideNav.nextSibling);
    }

    let iframeEl = typeof doc.getElementById === "function" ? doc.getElementById(IFRAME_ID) : null;

    function getSameOriginTarget() {
      const origin = win && win.location && win.location.origin;
      if (!origin || origin === "null") return null;
      return origin;
    }

    function postToIframe(payload) {
      if (!iframeEl || !iframeEl.contentWindow || typeof iframeEl.contentWindow.postMessage !== "function") {
        return;
      }
      const targetOrigin = getSameOriginTarget();
      if (!targetOrigin) return;
      try {
        iframeEl.contentWindow.postMessage(payload, targetOrigin);
      } catch (_err) {
        // ignore cross-context errors
      }
    }

    function renderToggle() {
      const labels = formatStripLabels(state.counts, state.expanded);
      if (summaryEl) summaryEl.textContent = labels.summary;
      if (actionEl) actionEl.textContent = labels.action;
      toggleBtn.setAttribute("aria-expanded", String(state.expanded));
      toggleBtn.setAttribute(
        "title",
        state.expanded
          ? `收起牧群总览并还原 Collie 左侧栏（${labels.summary}）`
          : `展开牧群总览侧栏（${labels.summary}）`
      );
      const tone =
        labels.pending > 0
          ? "action"
          : labels.running > 0
            ? "running"
            : labels.done > 0
              ? "done"
              : "idle";
      toggleBtn.setAttribute("data-tr-tone", tone);
    }

    function syncThemeToIframe() {
      state.theme = detectCollieTheme(doc, win);
      postToIframe({ type: "task-radar-set-theme", theme: state.theme });
    }

    function buildIframeSrc() {
      const qs = new URLSearchParams();
      qs.set("v", PLUGIN_VERSION);
      qs.set("embed", "1");
      qs.set("theme", state.theme);
      if (viewQuery.tab) {
        qs.set("tab", viewQuery.tab);
      }
      if (viewQuery.focus) {
        qs.set("focus", viewQuery.focus);
      }
      if (viewQuery.expandFirst) {
        qs.set("expand_first", "1");
      }
      return `${basePrefix}/_task_radar/sidebar.html?${qs.toString()}`;
    }

    function ensureIframe() {
      if (iframeEl) return iframeEl;
      state.theme = detectCollieTheme(doc, win);
      iframeEl = doc.createElement("iframe");
      iframeEl.id = IFRAME_ID;
      iframeEl.setAttribute("title", "牧群总览侧栏");
      iframeEl.setAttribute("src", buildIframeSrc());
      iframeEl.addEventListener("load", () => {
        syncThemeToIframe();
        if (state.expanded) {
          postToIframe({ type: "task-radar-expanded", expanded: true, version: PLUGIN_VERSION });
        }
        postToIframe({ type: "task-radar-request-counts" });
      });
      drawerEl.appendChild(iframeEl);
      state.iframeMounted = true;
      return iframeEl;
    }

    function setExpanded(nextExpanded) {
      const target = Boolean(nextExpanded);
      const liveAnchors = findCollieAnchors(doc) || anchors;
      state.expanded = target;
      if (target) {
        ensureIframe();
        foldSiblings(liveAnchors, drawerEl);
        drawerEl.setAttribute("data-tr-open", "1");
        drawerEl.setAttribute("aria-hidden", "false");
        syncThemeToIframe();
        postToIframe({ type: "task-radar-expanded", expanded: true, version: PLUGIN_VERSION });
      } else {
        drawerEl.setAttribute("data-tr-open", "0");
        drawerEl.setAttribute("aria-hidden", "true");
        unfoldSiblings(liveAnchors.sideFull);
      }
      renderToggle();
      return state.expanded;
    }

    function applyCounts(raw) {
      if (!raw || typeof raw !== "object") return;
      const c = extractThreeCounts(raw);
      state.counts.pending = c.pending;
      state.counts.running = c.running;
      state.counts.done = c.done;
      const src = raw.counts && typeof raw.counts === "object" ? raw.counts : raw;
      if (Number.isFinite(Number(src.archived))) {
        state.counts.archived = Math.max(0, Math.round(Number(src.archived)));
      }
      renderToggle();
    }

    toggleBtn.addEventListener("click", () => {
      setExpanded(!state.expanded);
    });

    // Listen for strictly verified same-origin messages from our own embedded sidebar iframe
    if (win && typeof win.addEventListener === "function") {
      win.addEventListener("message", (ev) => {
        if (!iframeEl || ev.source !== iframeEl.contentWindow) return;
        const expectedOrigin = win.location && win.location.origin;
        if (!expectedOrigin || ev.origin !== expectedOrigin) return;
        const msg = ev && ev.data;
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "tr_iframe_ready") {
          syncThemeToIframe();
          if (state.expanded) {
            postToIframe({ type: "task-radar-expanded", expanded: true, version: PLUGIN_VERSION });
          }
        } else if (msg.type === "task-radar-counts" && msg.counts) {
          state.iframeCountsReady = true;
          applyCounts(msg.counts);
        } else if (msg.type === "task-radar-locate-topic") {
          const res = locateTopicInMainChat(doc, win, msg);
          postToIframe(
            Object.assign(
              { type: "task-radar-locate-result", requestId: String(msg.requestId || "") },
              res
            )
          );
        }
      });
    }

    // Observe Collie light/dark theme & coat changes to keep iframe synchronized
    if (win && typeof win.MutationObserver === "function" && doc.documentElement) {
      const themeObs = new win.MutationObserver(() => {
        syncThemeToIframe();
      });
      themeObs.observe(doc.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme", "data-coat"],
      });
    }
    if (win && typeof win.matchMedia === "function") {
      try {
        const mq = win.matchMedia("(prefers-color-scheme: dark)");
        if (mq && typeof mq.addEventListener === "function") {
          mq.addEventListener("change", syncThemeToIframe);
        }
      } catch (_err) {
        // ignore
      }
    }

    // Single debounced MutationObserver strictly scoped to the sidebar root (`#side-full` / `.side`)
    if (win && typeof win.MutationObserver === "function") {
      const sidebarRoot = findSidebarRoot(doc) || anchors.sideFull;
      const runSidebarSync = () => {
        if (state.expanded) {
          const liveAnchors = findCollieAnchors(doc);
          if (liveAnchors) {
            foldSiblings(liveAnchors, drawerEl);
          }
        }
      };
      const scheduleSidebarSync = () => {
        if (!state.expanded) return;
        if (typeof win.setTimeout !== "function") {
          runSidebarSync();
          return;
        }
        if (state.sidebarDebounce) return;
        state.sidebarDebounce = win.setTimeout(() => {
          state.sidebarDebounce = null;
          runSidebarSync();
        }, 60);
      };
      const sidebarObs = new win.MutationObserver(scheduleSidebarSync);
      sidebarObs.observe(sidebarRoot, {
        childList: true,
        subtree: true,
      });
      state.sidebarObserver = sidebarObs;
    }

    // Live counts hydration from same-origin backend snapshot + SSE
    if (opts.disableNetwork !== true && win && typeof win.fetch === "function") {
      const snapUrl = `${basePrefix}/_task_radar/api/snapshot`;
      const streamUrl = `${basePrefix}/_task_radar/api/stream`;

      const fetchOnce = () =>
        win
          .fetch(snapUrl, { cache: "no-store", credentials: "same-origin" })
          .then((r) => (r && r.ok ? r.json() : null))
          .then((data) => {
            if (data && !state.iframeCountsReady) {
              applyCounts(_applyLocalArchiveToCounts(data, data.topics, win));
            }
          })
          .catch(() => {
            // stay silent if telemetry endpoint is temporarily unreachable
          });

      const startPoll = () => {
        if (state.pollTimer || typeof win.setInterval !== "function") return;
        state.pollTimer = win.setInterval(fetchOnce, 12000);
      };

      const stopPoll = () => {
        if (state.pollTimer && typeof win.clearInterval === "function") {
          win.clearInterval(state.pollTimer);
          state.pollTimer = null;
        }
      };

      fetchOnce();
      if (typeof win.EventSource === "function") {
        try {
          const es = new win.EventSource(streamUrl);
          state.eventSource = es;
          es.addEventListener("open", stopPoll);
          es.addEventListener("snapshot", (ev) => {
            try {
              const snap = JSON.parse(ev.data);
              stopPoll();
              if (!state.iframeCountsReady) {
                applyCounts(_applyLocalArchiveToCounts(snap, snap && snap.topics, win));
              }
            } catch (_err) {
              // ignore malformed SSE frame
            }
          });
          es.addEventListener("error", startPoll);
        } catch (_err) {
          startPoll();
        }
      } else {
        startPoll();
      }
    }

    renderToggle();

    // Auto-expand if explicit `?tr_open=1` query is present (never on default `/`)
    if (viewQuery.expand && opts.disableAutoExpand !== true) {
      setExpanded(true);
    }

    return {
      isExpanded: () => state.expanded,
      setExpanded,
      toggle: () => setExpanded(!state.expanded),
      applyCounts,
      getCounts: () => Object.assign({}, state.counts),
      getTheme: () => state.theme,
      toggleBtn,
      drawerEl,
    };
  }

  function bootstrapBrowser() {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    if (window.__TASK_RADAR_INJECTED__) return;
    if (isNativeBypassUrl(window.location && window.location.search)) return;
    window.__TASK_RADAR_INJECTED__ = true;

    let ctrl = null;
    let bootTimer = null;
    const tryMount = () => {
      if (ctrl && document.getElementById(TOGGLE_ROW_ID)) return true;
      ctrl = mountController({ document, window });
      if (ctrl) {
        window.__TASK_RADAR_CTRL__ = ctrl;
        if (bootTimer) {
          window.clearInterval(bootTimer);
          bootTimer = null;
        }
        return true;
      }
      return false;
    };

    const startBoot = () => {
      if (tryMount()) return;
      // Lightweight bounded poll until Collie SPA mounts `#side-full` (avoids whole-body MutationObserver)
      let attempts = 0;
      bootTimer = window.setInterval(() => {
        attempts += 1;
        if (tryMount() || attempts >= 80) {
          window.clearInterval(bootTimer);
          bootTimer = null;
        }
      }, 150);
    };

    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", startBoot, { once: true });
    } else {
      startBoot();
    }
  }

  if (typeof window !== "undefined" && typeof document !== "undefined") {
    bootstrapBrowser();
  }

  return {
    PLUGIN_VERSION,
    VERSION,
    LOCAL_ARCHIVE_STORAGE_KEY,
    LOCAL_ARCHIVE_TTL_MS,
    STYLE_ID,
    TOGGLE_ROW_ID,
    DRAWER_ID,
    IFRAME_ID,
    FOLD_ATTR,
    EXPANDED_ATTR,
    isNativeBypassUrl,
    extractViewQuery,
    resolveProxyPrefix,
    detectCollieTheme,
    applyLocalArchiveToCounts: _applyLocalArchiveToCounts,
    locateTopicInMainChat,
    extractThreeCounts,
    formatStripLabels,
    findSidebarRoot,
    findCollieAnchors,
    mountController,
  };
});

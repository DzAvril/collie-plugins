/* Safe Markdown & Attachment Renderer for Collie Pasture Popovers:
   - Strictly HTML-escapes all raw text BEFORE Markdown formatting (XSS-proof)
   - Strict URL allowlist (http://, https://, / only — blocks javascript:, data:, vbscript:, //evil)
   - Zero inline event handlers & zero inline style attributes (strict CSP style-src/script-src 'self')
   - Aligned with Collie main app rich blocks:
     ```metrics (KPI strip), ```steps (timeline), ```svg (sanitized inline + lightbox),
     ```html-card / ```html preview (strict allowlist static card + source toggle),
     GitHub Callouts (> [!NOTE|TIP|IMPORTANT|WARNING|CAUTION]), <details>/<summary>,
     worker chips (◦ name ›), inline citations ([label](#eID)), external link arrows (↗),
     <kbd>, ==mark==, GFM tables (alignment + tabular-nums), task lists, and Collie 附件： image extraction
*/
(function (global) {
  "use strict";

  const IMG_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|bmp|avif)$/i;
  const MD_EXT_RE = /\.(?:md|markdown|mdx)$/i;
  const LOCAL_ABS_FS_RE = /^\/(?:home|Users|tmp|var|opt|mnt|data|root|workspace)\//;
  const INLINE_IMG_PATH_RE = /(?:^|[\s(（`"'：:，、,;；>])((?:~|\/)[^\s`"'()（）<>，、,;；]*\.(?:png|jpe?g|gif|webp|svg))(?=$|[\s)）`"'，。、,;；!?！？])/gim;
  const BARE_URL_RE = /(?<![A-Za-z0-9_/"'=])(https?:\/\/[^\s<>"'`　]+)/g;
  const TRAILING_PUNCT_RE = /[.,;:!?，。；：！？、）)】》」』]+$/;
  const INLINE_WORKER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

  const SVG_NS = "http://www.w3.org/2000/svg";
  const XLINK_NS = "http://www.w3.org/1999/xlink";
  const MERMAID_SCRIPT_URL = "../../vendor/mermaid/mermaid.min.js";
  const MERMAID_CACHE_MAX = 120;
  const svgSet = (s) => new Set(s.split(" "));

  // Strict script-free SVG element allowlist (aligned with Collie native, minus <style>/SMIL for strict CSP)
  const SVG_ALLOWED_TAGS = svgSet(
    "svg g defs symbol use switch title desc path rect circle ellipse line polyline polygon " +
    "text tspan lineargradient radialgradient stop clippath mask marker pattern " +
    "filter fegaussianblur fedropshadow feoffset femerge femergenode fecolormatrix feblend fecomposite a"
  );
  const SVG_CANONICAL_TAGS = {
    lineargradient: "linearGradient",
    radialgradient: "radialGradient",
    clippath: "clipPath",
    fegaussianblur: "feGaussianBlur",
    fedropshadow: "feDropShadow",
    feoffset: "feOffset",
    femerge: "feMerge",
    femergenode: "feMergeNode",
    fecolormatrix: "feColorMatrix",
    feblend: "feBlend",
    fecomposite: "feComposite",
  };
  const SVG_HREF_TAGS = svgSet("a use lineargradient radialgradient pattern filter");
  const SVG_PAINT_URL_ATTRS = svgSet("fill stroke filter clip-path mask marker-start marker-mid marker-end");
  const SVG_ALLOWED_ATTRS = svgSet(
    "id class lang role aria-label aria-labelledby aria-describedby aria-hidden aria-roledescription " +
    "xmlns xmlns:xlink version baseprofile xml:space viewbox preserveaspectratio " +
    "x y x1 y1 x2 y2 cx cy r rx ry width height d points pathlength dx dy rotate textlength lengthadjust " +
    "fill fill-opacity fill-rule stroke stroke-width stroke-opacity stroke-linecap stroke-linejoin " +
    "stroke-dasharray stroke-dashoffset stroke-miterlimit opacity color visibility display overflow " +
    "paint-order vector-effect shape-rendering text-rendering color-interpolation color-interpolation-filters " +
    "mix-blend-mode isolation font-family font-size font-weight font-style font-variant font-stretch " +
    "letter-spacing word-spacing text-anchor dominant-baseline alignment-baseline baseline-shift " +
    "text-decoration direction unicode-bidi writing-mode transform transform-origin transform-box " +
    "clip-path clip-rule clippathunits mask maskunits maskcontentunits marker-start marker-mid marker-end " +
    "markerwidth markerheight markerunits refx refy orient gradientunits gradienttransform spreadmethod " +
    "fx fy fr offset stop-color stop-opacity patternunits patterncontentunits patterntransform " +
    "filter filterunits primitiveunits in in2 result stddeviation edgemode flood-color flood-opacity " +
    "mode operator k1 k2 k3 k4 values type slope intercept href xlink:href"
  );
  const SVG_CANONICAL_ATTRS = {
    baseprofile: "baseProfile",
    viewbox: "viewBox",
    preserveaspectratio: "preserveAspectRatio",
    pathlength: "pathLength",
    textlength: "textLength",
    lengthadjust: "lengthAdjust",
    clippathunits: "clipPathUnits",
    maskunits: "maskUnits",
    maskcontentunits: "maskContentUnits",
    markerwidth: "markerWidth",
    markerheight: "markerHeight",
    markerunits: "markerUnits",
    refx: "refX",
    refy: "refY",
    gradientunits: "gradientUnits",
    gradienttransform: "gradientTransform",
    spreadmethod: "spreadMethod",
    patternunits: "patternUnits",
    patterncontentunits: "patternContentUnits",
    patterntransform: "patternTransform",
    filterunits: "filterUnits",
    primitiveunits: "primitiveUnits",
    stddeviation: "stdDeviation",
    edgemode: "edgeMode",
  };
  // Safe SVG presentation properties promoted from inline style="..." to presentation attributes
  // (keeps strict CSP style-src 'self' with zero inline style attributes)
  const SVG_STYLE_PROMOTE_ATTRS = svgSet(
    "fill fill-opacity fill-rule stroke stroke-width stroke-opacity stroke-linecap stroke-linejoin " +
    "stroke-dasharray stroke-dashoffset stroke-miterlimit opacity color visibility display overflow " +
    "paint-order vector-effect shape-rendering text-rendering mix-blend-mode isolation " +
    "font-family font-size font-weight font-style font-variant font-stretch letter-spacing word-spacing " +
    "text-anchor dominant-baseline alignment-baseline baseline-shift text-decoration direction writing-mode " +
    "clip-path clip-rule mask filter marker-start marker-mid marker-end stop-color stop-opacity " +
    "flood-color flood-opacity rx ry"
  );

  // Strict allowlist for sanitized ```html-card blocks (zero scripts, zero style=, zero event handlers)
  const HTML_CARD_ALLOWED_TAGS = svgSet(
    "div span section article header footer main aside nav p br hr " +
    "h1 h2 h3 h4 h5 h6 strong b em i u s del ins small sub sup mark kbd code pre blockquote " +
    "ul ol li dl dt dd table thead tbody tfoot tr th td caption details summary figure figcaption time abbr a"
  );
  const HTML_CARD_VOID_TAGS = svgSet("br hr");
  const HTML_CARD_DROP_CONTENT_TAGS = svgSet(
    "script style iframe object embed applet noscript template title head meta link base form input textarea select option button img audio video source canvas math foreignobject"
  );

  // Collie native crisp inline SVG icons for callouts, steps, citations, and tasks
  const ICON_STEP_DONE = '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 6.2 5 8.7 9.5 3.6"/></svg>';
  const ICON_STEP_ERR = '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 3.1v3.4"/><circle cx="6" cy="9" r=".8" fill="currentColor" stroke="none"/></svg>';
  const ICON_CITE_ARROW = '<svg class="cite-ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M11.2 11.2 4.8 4.8"/><path d="M9.6 4.8H4.8v4.8"/></svg>';
  const ICON_TASK_DONE = '<svg class="md-task-svg" viewBox="0 0 16 16" aria-hidden="true"><rect x="1.5" y="1.5" width="13" height="13" rx="4" fill="currentColor"/><path d="M4.6 8.2 6.9 10.5 11.4 5.6" fill="none" stroke="var(--bg)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const ICON_TASK_TODO = '<svg class="md-task-svg" viewBox="0 0 16 16" aria-hidden="true"><rect x="1.5" y="1.5" width="13" height="13" rx="4" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>';
  const ICON_FILE_CHIP = '<svg class="md-file-chip-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 2.5h5l3 3v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z"/><path d="M9 2.5v3h3"/></svg>';
  const ICON_MD_COPY = '<svg class="md-copy-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M3.5 10.5H3a1.5 1.5 0 0 1-1.5-1.5V3A1.5 1.5 0 0 1 3 1.5h6A1.5 1.5 0 0 1 10.5 3v.5"/></svg>';

  const CALLOUT_META = {
    NOTE: {
      label: "说明",
      icon: '<svg class="md-callout-ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/></svg>',
    },
    TIP: {
      label: "提示",
      icon: '<svg class="md-callout-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 18h6M10 22h4M12 2a7 7 0 0 0-4 12.7c.6.5 1 1.2 1 2h6c0-.8.4-1.5 1-2A7 7 0 0 0 12 2Z"/></svg>',
    },
    IMPORTANT: {
      label: "重要",
      icon: '<svg class="md-callout-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><path d="M12 7.5v4M12 14.5h.01"/></svg>',
    },
    WARNING: {
      label: "注意",
      icon: '<svg class="md-callout-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4 3 20h18L12 4Z"/><path d="M12 10v4.5M12 17.5h.01"/></svg>',
    },
    CAUTION: {
      label: "风险",
      icon: '<svg class="md-callout-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M7.86 2h8.28L22 7.86v8.28L16.14 22H7.86L2 16.14V7.86L7.86 2Z"/><path d="M12 8v5M12 16.5h.01"/></svg>',
    },
  };

  // Escaped-line patterns for <details>/<summary>, <kbd>, <br>, ==mark==
  const DETAILS_OPEN_ATTR = `(?:\\s+open(?:\\s*=\\s*(?:&quot;(?:open)?&quot;|&#39;(?:open)?&#39;|open)?)?)?`;
  const DETAILS_OPEN_RE = new RegExp(`^\\s*&lt;details(${DETAILS_OPEN_ATTR})\\s*&gt;(?:\\s*&lt;summary&gt;([\\s\\S]*?)&lt;\\/summary&gt;(?:\\s*(.*))?)?\\s*$`, "i");
  const DETAILS_CLOSE_RE = /^\s*&lt;\/details&gt;\s*$/i;
  const SUMMARY_LINE_RE = /^\s*&lt;summary&gt;([\s\S]*?)&lt;\/summary&gt;\s*$/i;
  const DETAILS_INLINE_RE = new RegExp(`^\\s*&lt;details(${DETAILS_OPEN_ATTR})\\s*&gt;\\s*(?:&lt;summary&gt;([\\s\\S]*?)&lt;\\/summary&gt;)?\\s*([\\s\\S]*?)&lt;\\/details&gt;\\s*$`, "i");
  const MD_KBD_RE = /&lt;kbd&gt;((?:(?!&lt;(?:\/?kbd\b|[a-z/!]))[^\n]){1,64})&lt;\/kbd&gt;/gi;
  const MD_BR_RE = /&lt;br[ \t]*(?:\/[ \t]*)?&gt;/gi;
  const MD_MARK_RE = /(?<![A-Za-z0-9_=])==(?![=\s])([^\n]*?(?<![=\s]))==(?![A-Za-z0-9_=])/g;
  const MD_STATUS_RE = /(?<!!)\[!(ok|warn|danger|info):([^\[\]\n\u0002]{1,160})\]([：:、，,。.;；）)！？!?】》」』”’—]*)/gi;
  const TABLE_NUM_RE = /^(?:[<>≤≥~≈±+\-−$€£¥]?\s*)?\d[\d,]*(?:\.\d+)?(?:\s*(?:%|ms|us|µs|ns|s|min|h|B|KB|MB|GB|TB|KiB|MiB|GiB|px|fps|FPS|QPS|x|×|\/s|次|行|列|条|个|张|天|小时|分钟|秒|万元\/年))?(?:\s*[–\-~→]\s*[+-]?\d[\d,]*(?:\.\d+)?(?:\s*(?:%|ms|s|KB|MB|GB|px|x|×))?)?$/;

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function escapeRegex(str) {
    return String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function unescapeHtmlEntities(escaped) {
    return String(escaped || "")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&#39;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, "&");
  }

  function unescapeAttrUrl(escaped) {
    return String(escaped || "")
      .replace(/&amp;/g, "&")
      .replace(/&#39;/g, "'")
      .replace(/&quot;/g, '"');
  }

  /**
   * Strict URL protocol allowlist: ONLY http://, https://, or single-slash relative path (/...).
   * Rejects javascript:, data:, vbscript:, file:, and protocol-relative //host URLs.
   */
  function isSafeUrl(rawUrl) {
    const s = String(rawUrl || "").trim();
    if (!s || /[\x00-\x1f\x7f]/.test(s)) return false;
    if (/^https?:\/\//i.test(s)) return true;
    if (s.startsWith("/") && !s.startsWith("//")) return true;
    return false;
  }

  function isImagePath(p) {
    const clean = String(p || "").split(/[?#]/)[0].trim();
    return IMG_EXT_RE.test(clean);
  }

  function isMarkdownPath(p) {
    const clean = String(p || "").split(/[?#]/)[0].trim();
    return MD_EXT_RE.test(clean);
  }

  /**
   * Parse an explicit local file link target from Markdown links:
   * supports file:///abs/path[#L10-L20], ~/rel/path, and unambiguous OS absolute paths
   * (/home/..., /Users/..., /tmp/..., etc.) without colliding with web routes like /plugins/...
   */
  function parseLocalFileLink(rawHref) {
    let s = String(rawHref || "").trim();
    if (!s || /[\x00-\x1f\x7f\\]/.test(s)) return null;
    let fromFileScheme = false;
    if (/^file:\/\//i.test(s)) {
      fromFileScheme = true;
      const rest = s.slice(7);
      if (/^localhost\//i.test(rest)) s = rest.slice(9);
      else if (rest.startsWith("/") || rest.startsWith("~/")) s = rest;
      else return null;
    } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) {
      return null;
    } else if (!s.startsWith("~/") && !LOCAL_ABS_FS_RE.test(s)) {
      return null;
    }

    let line = "";
    const hashIdx = s.indexOf("#");
    if (hashIdx >= 0) {
      const frag = s.slice(hashIdx + 1);
      const lm = frag.match(/^L(\d+(?:-L?\d+)?)$/i);
      if (lm) line = lm[1];
      s = s.slice(0, hashIdx);
    }
    const qIdx = s.indexOf("?");
    if (qIdx >= 0) s = s.slice(0, qIdx);
    if (!line) {
      const lm = s.match(/:(\d+(?:[-:]\d+)?)$/);
      if (lm) {
        line = lm[1];
        s = s.slice(0, -lm[0].length);
      }
    }
    if (!s || s.endsWith("/")) return null;
    const segs = [];
    for (const seg of s.split("/")) {
      if (/%00|%2f|%5c/i.test(seg)) return null;
      let dec = seg;
      try { dec = decodeURIComponent(seg); } catch (_) {}
      if (/[\x00-\x1f\x7f\/\\]/.test(dec) || dec === "..") return null;
      segs.push(dec);
    }
    const decoded = segs.join("/");
    if (!decoded || decoded === "/" || decoded === "~") return null;
    if (!fromFileScheme && !decoded.startsWith("~/") && !LOCAL_ABS_FS_RE.test(decoded)) return null;
    return { path: decoded, line };
  }

  function isLocalDiskPath(p) {
    const s = String(p || "").trim();
    if (!s) return false;
    if (s.startsWith("~/")) return true;
    if (s.startsWith("/") && s.slice(1).includes("/")) return true;
    return false;
  }

  /**
   * Split Collie native "附件：\n/path1\n/path2" block out of message text cleanly.
   * Mirrors Collie native web/js/20-input-menus-boot.js splitUserAttachmentBlock().
   */
  function splitAttachmentBlock(raw) {
    let t = String(raw || "");
    let suffix = "";
    const pickCut = t.indexOf("\n\n[The human picked");
    if (pickCut >= 0) {
      suffix = t.slice(pickCut);
      t = t.slice(0, pickCut);
    }
    const looksLikePath = (line) => /^(?:\/|~\/|\.\.?\/|[A-Za-z]:\\)/.test(line);
    let body = t;
    let paths = [];
    const mlIdx = t.lastIndexOf("附件：\n");
    const mlAltIdx = t.lastIndexOf("附件:\n");
    const blockIdx = Math.max(mlIdx, mlAltIdx);
    if (blockIdx >= 0 && (blockIdx === 0 || t[blockIdx - 1] === "\n")) {
      const after = t.slice(blockIdx + 4);
      const cand = after.split("\n").map((p) => p.trim()).filter(Boolean);
      if (cand.length > 0 && cand.every((line) => !line.startsWith("[The human picked"))) {
        body = t.slice(0, blockIdx).trimEnd();
        paths = cand;
      }
    } else {
      const m = t.match(/(?:^|\n)附件[：:][ \t]*((?:\/|~\/)[^\n]*(?:\n(?:\/|~\/)[^\n]*)*)\s*$/);
      if (m && m[1]) {
        const cand = m[1].split("\n").map((p) => p.trim()).filter((line) => line && looksLikePath(line));
        if (cand.length > 0) {
          body = t.slice(0, m.index).trimEnd();
          paths = cand;
        }
      }
    }
    return { body, paths, suffix };
  }

  /**
   * Extract unique local image paths referenced in text (outside fenced code blocks) + explicit files list.
   */
  function extractImagePaths(rawText, explicitFiles) {
    const out = [];
    const seen = new Set();
    const push = (p) => {
      const clean = String(p || "").trim();
      if (!clean || !isImagePath(clean) || !isLocalDiskPath(clean)) return;
      const key = clean.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push(clean);
      }
    };

    const { body, paths } = splitAttachmentBlock(rawText);
    for (const p of paths) push(p);
    if (Array.isArray(explicitFiles)) {
      for (const f of explicitFiles) push(f);
    }

    // Also pick up local image paths mentioned inline outside fenced code blocks
    const noFences = body.replace(/```[\s\S]*?```/g, " ");
    let m;
    INLINE_IMG_PATH_RE.lastIndex = 0;
    while ((m = INLINE_IMG_PATH_RE.exec(noFences)) !== null) {
      push(m[1]);
      if (out.length >= 16) break;
    }
    return out;
  }

  function extractNonImageFiles(rawText, explicitFiles) {
    const out = [];
    const seen = new Set();
    const push = (p) => {
      const clean = String(p || "").trim();
      if (!clean || isImagePath(clean)) return;
      const key = clean.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push(clean);
      }
    };
    const { paths } = splitAttachmentBlock(rawText);
    for (const p of paths) push(p);
    if (Array.isArray(explicitFiles)) {
      for (const f of explicitFiles) push(f);
    }
    return out;
  }

  function normalizeWorkerChipStatus(w) {
    if (!w) return "idle";
    const st = String(w.status || w.state || "").toLowerCase();
    if (w.ended || w.isEnded || w.state === "barn") {
      return (st === "error" || st === "failed") ? "error" : "ended";
    }
    if (st === "error" || st === "failed") return "error";
    if (st === "retrying") return "retrying";
    if (st === "blocked" || st === "attention") return "blocked";
    if (st === "waiting" || st === "scheduled") return "waiting";
    if (st === "done") return "done";
    if (st === "working" || st === "starting" || st === "running") return "working";
    return "idle";
  }

  function buildRenderContext(opts) {
    const o = opts || {};
    const workerMap = new Map();
    const registerWorker = (raw) => {
      if (!raw) return;
      if (typeof raw === "string") {
        const name = raw.trim();
        if (name && name !== "router" && name.length >= 2 && name.length <= 64 && INLINE_WORKER_NAME_RE.test(name)) {
          if (!workerMap.has(name)) workerMap.set(name, { name, label: name, status: "idle", paneId: "" });
        }
        return;
      }
      if (typeof raw === "object") {
        const name = String(raw.name || "").trim();
        if (!name || name === "router" || name.length < 2 || name.length > 64 || !INLINE_WORKER_NAME_RE.test(name)) return;
        const nextRec = {
          name,
          label: String(raw.label || name).trim() || name,
          status: normalizeWorkerChipStatus(raw),
          paneId: String(raw.paneId || raw.pane_id || "").trim(),
          ended: Boolean(raw.ended || raw.isEnded || raw.state === "barn"),
        };
        const prev = workerMap.get(name);
        if (!prev || (prev.ended && !nextRec.ended)) {
          workerMap.set(name, nextRec);
        }
      }
    };

    if (o.workers instanceof Map) {
      for (const [k, v] of o.workers.entries()) {
        if (typeof v === "object" && v) registerWorker({ name: k, ...v });
        else registerWorker(k);
      }
    } else if (Array.isArray(o.workers)) {
      for (const item of o.workers) registerWorker(item);
    } else if (o.workers && typeof o.workers === "object") {
      for (const [k, v] of Object.entries(o.workers)) {
        if (typeof v === "object" && v) registerWorker({ name: k, ...v });
        else registerWorker(k);
      }
    }

    const resolveWorker = (name) => {
      const clean = String(name || "").trim();
      if (!clean || clean === "router" || clean.length < 2 || clean.length > 64 || !INLINE_WORKER_NAME_RE.test(clean)) {
        return null;
      }
      if (typeof o.resolveWorker === "function") {
        const custom = o.resolveWorker(clean);
        if (custom) {
          return {
            name: String(custom.name || clean).trim() || clean,
            label: String(custom.label || custom.name || clean).trim() || clean,
            status: normalizeWorkerChipStatus(custom),
            paneId: String(custom.paneId || custom.pane_id || "").trim(),
          };
        }
      }
      return workerMap.get(clean) || null;
    };

    let bareWorkerRe = null;
    if (workerMap.size > 0) {
      const names = [...workerMap.keys()].sort((a, b) => (b.length - a.length) || (a < b ? -1 : a > b ? 1 : 0));
      const alt = names.map(escapeRegex).join("|");
      bareWorkerRe = new RegExp(`(^|[^A-Za-z0-9_\\-/.\\\\])(${alt})(?![A-Za-z0-9_\\-/\\\\]|\\.[A-Za-z0-9_])`, "g");
    }

    const resolveCite = typeof o.resolveCite === "function" ? o.resolveCite : null;
    return { resolveWorker, bareWorkerRe, resolveCite };
  }

  function renderWorkerChip(wk, labelHtml) {
    const name = String(wk.name || "").trim();
    const status = String(wk.status || "idle");
    const tipLabel = wk.label && wk.label !== name ? `${wk.label} (${name})` : name;
    const href = wk.paneId ? `#/p/${encodeURIComponent(wk.paneId)}` : `#/w/${encodeURIComponent(name)}`;
    return (
      `<a class="md-worker-chip" href="${href}" data-open-worker="${escapeHtml(name)}" data-worker-status="${escapeHtml(status)}" title="${escapeHtml(`查看任务：${tipLabel}`)}">` +
        `<code class="md-code-link">${labelHtml}</code>` +
      `</a>`
    );
  }

  function renderInlineCitePill(labelRaw, eid, ctx) {
    const meta = ctx && ctx.resolveCite ? ctx.resolveCite(eid, labelRaw) : null;
    const isPending = Boolean(meta && meta.isPending);
    const tip = (meta && meta.tip) ? String(meta.tip) : "跳转到历史消息";
    const aria = (meta && meta.aria)
      ? String(meta.aria)
      : (isPending ? `${labelRaw}（待拍板），跳转到历史消息` : `${labelRaw}，跳转到历史消息`);
    const dot = isPending ? '<span class="cite-pending-dot" aria-hidden="true"></span>' : "";
    return (
      `<a class="md-cite-pill" href="#${escapeHtml(eid)}" data-goto="${escapeHtml(eid)}" title="${escapeHtml(tip)}" aria-label="${escapeHtml(aria)}">` +
        `${ICON_CITE_ARROW}<span class="cite-lbl">${escapeHtml(labelRaw)}</span>${dot}` +
      `</a>`
    );
  }

  /**
   * Parse inline Markdown on ALREADY HTML-ESCAPED text.
   * Preserves inline code spans first so code tokens are never mutated by bold/link rules.
   */
  function formatInline(escapedLine, ctx) {
    const stash = [];
    const hold = (html) => `\u0002${stash.push(html) - 1}\u0002`;
    let s = String(escapedLine || "").replace(/\u0002/g, "");

    // 1. Inline code spans (supports single and multi-backtick spans) + worker chip resolution
    let scanned = "";
    for (let i = 0; i < s.length; ) {
      if (s[i] === "`") {
        let ticks = 1;
        while (s[i + ticks] === "`") ticks++;
        let close = -1;
        for (let j = i + ticks; j < s.length; j++) {
          if (s[j] !== "`") continue;
          let n = 1;
          while (s[j + n] === "`") n++;
          if (n === ticks) { close = j; break; }
          j += n - 1;
        }
        if (close > i + ticks) {
          let code = s.slice(i + ticks, close);
          if (code.length >= 2 && code[0] === " " && code[code.length - 1] === " " && /[^ ]/.test(code)) {
            code = code.slice(1, -1);
          }
          const prevOpenBr = s.lastIndexOf("[", i - 1);
          const prevCloseBr = s.lastIndexOf("]", i - 1);
          const nextCloseBr = s.indexOf("]", close + ticks);
          const insideMdLink = prevOpenBr > prevCloseBr && nextCloseBr >= close + ticks && s[nextCloseBr + 1] === "(";
          if (!insideMdLink && ctx && ctx.resolveWorker) {
            const rawCode = unescapeHtmlEntities(code).trim();
            const wk = ctx.resolveWorker(rawCode);
            if (wk) {
              scanned += hold(renderWorkerChip(wk, code));
              i = close + ticks;
              continue;
            }
          }
          scanned += hold(`<code class="md-code">${code}</code>`);
          i = close + ticks;
          continue;
        }
        scanned += s.slice(i, i + ticks);
        i += ticks;
        continue;
      }
      scanned += s[i];
      i++;
    }
    s = scanned;

    // 2. <kbd>...</kbd> keycaps
    s = s.replace(MD_KBD_RE, (m, inner) => {
      const t = String(inner || "").trim();
      if (!t || t.includes("\u0002")) return m;
      return hold(`<kbd class="md-kbd">${t}</kbd>`);
    });

    // 3. Markdown images: ![alt](url) -> safe inline link or local image placeholder
    s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (full, alt, rawHref) => {
      const url = unescapeAttrUrl(rawHref);
      if (isSafeUrl(url) && /^https?:\/\//i.test(url)) {
        return hold(`<a class="md-link" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${alt || "查看图片"}</a>`);
      }
      if (isLocalDiskPath(url) && isImagePath(url)) {
        return hold(`<span class="md-img-ref" data-img-path="${escapeHtml(url)}">${alt || url.split("/").pop()}</span>`);
      }
      return full;
    });

    // 3b. Semantic inline status badges: [!ok|warn|danger|info:label]
    s = s.replace(MD_STATUS_RE, (full, rawTier, innerEsc, tail) => {
      const rawLabel = unescapeHtmlEntities(innerEsc).trim();
      if (!rawLabel || rawLabel.length > 48) return full;
      const badge = `<span class="md-status is-${rawTier.toLowerCase()}">${escapeHtml(rawLabel)}</span>`;
      return hold(tail ? `<span class="md-nw">${badge}${tail}</span>` : badge);
    });

    // 4. Inline citations: [label](#e123)
    s = s.replace(/(?<!!)\[([^\]\n]{1,64})\]\(#(e\d+)\)/g, (full, labelEsc, eid) => {
      if (labelEsc.includes("\u0002")) return full;
      const labelRaw = unescapeHtmlEntities(labelEsc).trim();
      if (!labelRaw || labelRaw.length > 40) return full;
      return hold(renderInlineCitePill(labelRaw, eid, ctx));
    });

    // 5. Markdown links: [label](url) — supports local file links (preview modal) & balanced parentheses in URLs
    s = s.replace(/\[([^\]\n]+)\]\(((?:[^()\n]|\([^()\n]*\))+)\)/g, (full, label, rawHref) => {
      const url = unescapeAttrUrl(rawHref.trim());
      const localFile = parseLocalFileLink(url);
      if (localFile) {
        const safeLabel = formatInlineStylesOnly(label);
        const isImg = isImagePath(localFile.path);
        const cls = isImg ? "md-file-link is-img-link" : "md-file-link";
        const tip = isImg ? `预览图片：${localFile.path}` : `预览文档：${localFile.path}`;
        return hold(`<a class="${cls}" href="#" data-open-file="${escapeHtml(localFile.path)}" title="${escapeHtml(tip)}">${safeLabel}</a>`);
      }
      if (!isSafeUrl(url)) return label;
      const safeLabel = formatInlineStylesOnly(label);
      return hold(`<a class="md-link" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${safeLabel}</a>`);
    });

    // 6. <br> / <br/> tags inside inline text
    s = s.replace(MD_BR_RE, () => hold("<br>"));

    // 7. Bare http(s) URLs
    s = s.replace(BARE_URL_RE, (match) => {
      let clean = match;
      let suffix = "";
      const mTrail = clean.match(TRAILING_PUNCT_RE);
      if (mTrail) {
        suffix = mTrail[0];
        clean = clean.slice(0, -suffix.length);
      }
      while (clean.endsWith(")") && (clean.split("(").length - 1) < (clean.split(")").length - 1)) {
        suffix = ")" + suffix;
        clean = clean.slice(0, -1);
      }
      const rawUrl = unescapeAttrUrl(clean);
      if (!isSafeUrl(rawUrl)) return match;
      return hold(`<a class="md-link" href="${escapeHtml(rawUrl)}" target="_blank" rel="noopener noreferrer">${clean}</a>`) + suffix;
    });

    // 8. Bare worker references in prose (only when worker context is supplied)
    if (ctx && ctx.bareWorkerRe) {
      ctx.bareWorkerRe.lastIndex = 0;
      s = s.replace(ctx.bareWorkerRe, (full, pre, raw, offset, str) => {
        const nextCh = str[offset + full.length] || "";
        if (pre === "&" && nextCh === ";") return full;
        if (pre === "\u0002" && nextCh === "\u0002" && /^\d+$/.test(raw)) return full;
        const wk = ctx.resolveWorker(raw);
        if (!wk) return full;
        return `${pre}${hold(renderWorkerChip(wk, escapeHtml(raw)))}`;
      });
    }

    // 9. Bold, italic, strikethrough, soft highlight
    s = formatInlineStylesOnly(s);

    // Restore placeholders
    while (s.includes("\u0002")) {
      s = s.replace(/\u0002(\d+)\u0002/g, (_, idx) => stash[Number(idx)] ?? "");
    }
    return s;
  }

  function formatInlineStylesOnly(s) {
    return String(s || "")
      .replace(MD_MARK_RE, '<mark class="md-mark">$1</mark>')
      .replace(/\*\*\*([^*\n]+?)\*\*\*/g, "<strong><em>$1</em></strong>")
      .replace(/\*\*([^*\n]+?)\*\*/g, "<strong>$1</strong>")
      .replace(/__([^_\n]+?)__/g, "<strong>$1</strong>")
      .replace(/~~([^~\n]+?)~~/g, "<del>$1</del>")
      .replace(/(^|[^\w*])\*([^*\n]+?)\*(?!\*)/g, "$1<em>$2</em>")
      .replace(/(?<![A-Za-z0-9_\/])_(?!\s|_)([^_\n]+?)(?<!\s)_(?![A-Za-z0-9_\/])/g, "<em>$1</em>");
  }

  function parseTableCells(line) {
    let trimmed = String(line || "").trim();
    if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
    if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);
    return trimmed.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
  }

  function isTableSep(line) {
    const trimmed = String(line || "").trim();
    if (!trimmed.includes("|") || !trimmed.includes("-")) return false;
    return /^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?$/.test(trimmed);
  }

  function parseTableAlignments(sepLine) {
    return parseTableCells(sepLine).map((c) => {
      const left = c.startsWith(":");
      const right = c.endsWith(":");
      if (left && right) return "center";
      if (right) return "right";
      return "left";
    });
  }

  function extractTableCellText(cell, brSep) {
    if (!cell) return "";
    const hasBr = typeof cell.querySelector === "function" && cell.querySelector("br");
    if (hasBr && cell.childNodes && cell.childNodes.length) {
      let raw = "";
      const walk = (node) => {
        if (!node) return;
        if (node.nodeType === 3) { raw += node.nodeValue || ""; return; }
        if (node.nodeType === 1) {
          if (String(node.tagName || "").toUpperCase() === "BR") { raw += brSep; return; }
          for (const ch of node.childNodes || []) walk(ch);
        }
      };
      for (const ch of cell.childNodes) walk(ch);
      return raw.trim().replace(/[ \t]+/g, " ");
    }
    return String(cell.textContent || "").trim().replace(/\s+/g, " ");
  }

  function extractTableRows(table, mode) {
    if (!table || typeof table.querySelectorAll !== "function") return { rows: [], aligns: [] };
    const brSep = mode === "md" ? "<br>" : " ";
    const trs = Array.from(table.querySelectorAll("tr") || []);
    const aligns = [];
    const rows = trs.map((tr, ri) => {
      const cells = Array.from(tr.children || []);
      return cells.map((c, ci) => {
        if (ri === 0) {
          const isCenter = Boolean(c.classList && typeof c.classList.contains === "function" && c.classList.contains("is-align-center"));
          const isRight = Boolean(c.classList && typeof c.classList.contains === "function" && c.classList.contains("is-align-right"));
          aligns[ci] = isCenter ? ":---:" : isRight ? "---:" : "---";
        }
        return extractTableCellText(c, brSep);
      });
    });
    return { rows, aligns };
  }

  function isNumericTableCell(raw) {
    const clean = unescapeHtmlEntities(String(raw || "")).replace(/\*\*|__|~~|`|[*_]/g, "").trim();
    return Boolean(clean) && TABLE_NUM_RE.test(clean);
  }

  // ─── Rich Fenced Blocks: ```metrics, ```steps, ```html-card, ```svg ───

  function parseMetricTone(raw) {
    const t = String(raw || "").trim().toLowerCase();
    return (t === "ok" || t === "warn" || t === "danger" || t === "info") ? t : "";
  }

  function parseMetricsBlock(raw) {
    const items = [];
    for (const rawLine of String(raw || "").split("\n")) {
      const line = rawLine.trim().replace(/^[-*•]\s+/, "");
      if (!line) continue;
      if (/^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?$/.test(line)) continue;
      let label = "";
      let value = "";
      let delta = "";
      let tone = "";
      if (line.includes("|")) {
        const parts = line
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split(/(?<!\\)\|/)
          .map((s) => s.trim().replace(/\\\|/g, "|"));
        if (parts.length < 2) continue;
        label = parts[0];
        value = parts[1];
        let tail = parts.slice(2);
        if (parts.length >= 4) {
          const explicitTone = parseMetricTone(tail[tail.length - 1]);
          if (explicitTone) {
            tone = explicitTone;
            tail = tail.slice(0, -1);
          }
        }
        delta = tail.filter(Boolean).join(" · ");
      } else {
        const cm = line.match(/^([^:：]+?)\s*[:：]\s*(.+)$/);
        if (!cm) continue;
        label = cm[1].trim();
        value = cm[2].trim();
      }
      if (!label || !value) continue;
      items.push({ label, value, delta, tone });
    }
    return items.length ? items : null;
  }

  function classifyMetricDelta(delta) {
    const d = String(delta || "").trim();
    if (!d) return "";
    if (/^(?:[+↑▲↗])/.test(d)) return "is-pos";
    if (/^(?:[-−↓▼↘])/.test(d)) return "is-neg";
    return "";
  }

  function renderMetricsBlock(raw) {
    const items = parseMetricsBlock(raw);
    if (!items) return "";
    const n = items.length;
    const cols = n <= 4 ? n : (n <= 6 ? 3 : 4);
    const body = items.map((it) => {
      const deltaTone = it.tone ? "" : classifyMetricDelta(it.delta);
      const toneAttr = it.tone ? ` data-tone="${it.tone}"` : "";
      const deltaHtml = it.delta
        ? `<dd class="md-metric-delta${deltaTone ? " " + deltaTone : ""}">${escapeHtml(it.delta)}</dd>`
        : "";
      return (
        `<div class="md-metric"${toneAttr}>` +
          `<dt class="md-metric-label">${escapeHtml(it.label)}</dt>` +
          `<dd class="md-metric-val">${escapeHtml(it.value)}</dd>` +
          deltaHtml +
        `</div>`
      );
    }).join("");
    return `<div class="md-metrics" role="region" aria-label="核心指标" data-cols="${cols}" data-count="${n}"><dl class="md-metrics-grid">${body}</dl></div>`;
  }

  function parseStepsBlock(raw) {
    const items = [];
    for (const rawLine of String(raw || "").split("\n")) {
      const line = rawLine.trim();
      if (!line) continue;
      const m = line.match(/^(?:(?:[-*•]|\d+[.)])\s+)?\[([xX~*! ])\]\s+(.+)$/);
      if (!m) continue;
      const sig = m[1];
      const status = (sig === "x" || sig === "X")
        ? "done"
        : (sig === "~" || sig === "*")
          ? "active"
          : sig === "!"
            ? "error"
            : "todo";
      const rest = m[2].trim();
      const parts = rest.split(/(?<!\\)\|/).map((s) => s.trim().replace(/\\\|/g, "|"));
      const title = parts[0] || "";
      const note = parts.slice(1).filter(Boolean).join(" · ");
      if (!title) continue;
      items.push({ status, title, note });
    }
    return items.length ? items : null;
  }

  function renderStepsBlock(raw, ctx) {
    const items = parseStepsBlock(raw);
    if (!items) return "";
    const statusLabel = {
      done: "已完成",
      active: "进行中",
      error: "阻塞或失败",
      todo: "待办",
    };
    const lis = items.map((it) => {
      const icon = it.status === "done"
        ? ICON_STEP_DONE
        : it.status === "error"
          ? ICON_STEP_ERR
          : '<span class="md-step-dot" aria-hidden="true"></span>';
      const noteHtml = it.note ? `<div class="md-step-note">${formatInline(escapeHtml(it.note), ctx)}</div>` : "";
      return (
        `<li class="md-step is-${it.status}">` +
          `<span class="md-step-node" role="img" aria-label="${escapeHtml(statusLabel[it.status])}">${icon}</span>` +
          `<div class="md-step-body">` +
            `<div class="md-step-title">${formatInline(escapeHtml(it.title), ctx)}</div>` +
            noteHtml +
          `</div>` +
        `</li>`
      );
    }).join("");
    return `<ol class="md-steps" aria-label="执行步骤">${lis}</ol>`;
  }

  function parseHtmlCardInfo(info) {
    const raw = String(info || "").trim();
    if (!raw) return null;
    const tokens = raw.split(/\s+/);
    const first = tokens[0].toLowerCase().replace(/^language-/, "");
    let rest = [];
    if (first === "html-card") {
      rest = tokens.slice(1);
    } else if (first === "html" || first === "htm") {
      let matched = false;
      for (let i = 1; i < tokens.length; i++) {
        const low = tokens[i].toLowerCase();
        if (!matched && (low === "preview" || low === "card")) {
          matched = true;
        } else {
          rest.push(tokens[i]);
        }
      }
      if (!matched) return null;
    } else {
      return null;
    }
    let title = rest.join(" ").trim();
    const tm = title.match(/^title=(?:"([^"]*)"|'([^']*)'|(\S+))$/i);
    if (tm) title = (tm[1] ?? tm[2] ?? tm[3] ?? "").trim();
    return { title };
  }

  function decodeHtmlCardEntities(str) {
    return String(str ?? "").replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|(amp|lt|gt|quot|apos|nbsp));/gi, (m, hex, dec, named) => {
      if (named) {
        const low = named.toLowerCase();
        if (low === "amp") return "&";
        if (low === "lt") return "<";
        if (low === "gt") return ">";
        if (low === "quot") return '"';
        if (low === "apos") return "'";
        if (low === "nbsp") return " ";
      }
      const cp = hex ? parseInt(hex, 16) : parseInt(dec, 10);
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return "";
      try { return String.fromCodePoint(cp); } catch (_) { return ""; }
    });
  }

  /**
   * Strict allowlist sanitizer for ```html-card blocks.
   * Strips <script>, <style>, <iframe>, <form>, <input>, <img>, all inline style= and on* handlers.
   * Delegates inline <svg> subtrees to sanitizeSvgMarkup(). Compliant with strict CSP style-src 'self'.
   */
  function sanitizeHtmlCardMarkup(rawHtml) {
    const src = String(rawHtml || "").trim();
    if (!src) return null;
    const len = src.length;
    let pos = 0;
    const out = [];
    const openStack = [];
    let dropTag = "";
    let dropDepth = 0;
    let hasContent = false;
    let nodeCount = 0;
    const MAX_NODES = 3000;

    while (pos < len) {
      if (src.startsWith("<!--", pos)) {
        const end = src.indexOf("-->", pos + 4);
        pos = end < 0 ? len : end + 3;
        continue;
      }
      if (src.startsWith("<!", pos) || src.startsWith("<?", pos)) {
        const end = src.indexOf(">", pos + 2);
        pos = end < 0 ? len : end + 1;
        continue;
      }
      if (src[pos] === "<") {
        // Closing tag
        if (src[pos + 1] === "/") {
          const closeEnd = src.indexOf(">", pos + 2);
          if (closeEnd < 0) break;
          const closeTag = src.slice(pos + 2, closeEnd).trim().toLowerCase();
          pos = closeEnd + 1;
          if (dropTag) {
            if (closeTag === dropTag) {
              dropDepth--;
              if (dropDepth <= 0) {
                dropTag = "";
                dropDepth = 0;
              }
            }
            continue;
          }
          if (HTML_CARD_ALLOWED_TAGS.has(closeTag) && !HTML_CARD_VOID_TAGS.has(closeTag)) {
            const idx = openStack.lastIndexOf(closeTag);
            if (idx >= 0) {
              while (openStack.length > idx) {
                out.push(`</${openStack.pop()}>`);
              }
            }
          }
          continue;
        }

        // Opening tag
        const mTag = src.slice(pos).match(/^<([A-Za-z][A-Za-z0-9:-]*)/);
        if (!mTag) {
          if (!dropTag) {
            out.push("&lt;");
            hasContent = true;
          }
          pos++;
          continue;
        }
        const tag = mTag[1].toLowerCase();

        // Delegate <svg>...</svg> subtree to strict SVG sanitizer
        if (!dropTag && tag === "svg") {
          const svgCloseIdx = src.toLowerCase().indexOf("</svg>", pos);
          if (svgCloseIdx > pos) {
            const svgChunk = src.slice(pos, svgCloseIdx + 6);
            const cleanSvg = sanitizeSvgMarkup(svgChunk);
            if (cleanSvg) {
              out.push(cleanSvg);
              hasContent = true;
            }
            pos = svgCloseIdx + 6;
            continue;
          }
        }

        let cursor = pos + mTag[0].length;
        const attrs = [];
        let selfClosing = false;
        while (cursor < len) {
          while (cursor < len && /\s/.test(src[cursor])) cursor++;
          if (cursor >= len) break;
          if (src[cursor] === ">") {
            cursor++;
            break;
          }
          if (src[cursor] === "/" && src[cursor + 1] === ">") {
            selfClosing = true;
            cursor += 2;
            break;
          }
          const aStart = cursor;
          while (cursor < len && !/[\s=/>]/.test(src[cursor])) cursor++;
          const aName = src.slice(aStart, cursor).toLowerCase();
          if (!aName) { cursor++; continue; }
          while (cursor < len && /\s/.test(src[cursor])) cursor++;
          let aVal = "";
          if (src[cursor] === "=") {
            cursor++;
            while (cursor < len && /\s/.test(src[cursor])) cursor++;
            const q = src[cursor];
            if (q === '"' || q === "'") {
              cursor++;
              const vStart = cursor;
              const vEnd = src.indexOf(q, cursor);
              if (vEnd < 0) {
                aVal = src.slice(vStart);
                cursor = len;
              } else {
                aVal = src.slice(vStart, vEnd);
                cursor = vEnd + 1;
              }
            } else {
              const vStart = cursor;
              while (cursor < len && !/[\s>]/.test(src[cursor])) cursor++;
              aVal = src.slice(vStart, cursor);
            }
          }
          attrs.push({ name: aName, value: decodeHtmlCardEntities(aVal) });
        }
        pos = cursor;

        if (dropTag) {
          if (tag === dropTag && !selfClosing) dropDepth++;
          continue;
        }
        if (HTML_CARD_DROP_CONTENT_TAGS.has(tag)) {
          if (!selfClosing && tag !== "img" && tag !== "input" && tag !== "meta" && tag !== "link" && tag !== "base" && tag !== "source" && tag !== "embed") {
            dropTag = tag;
            dropDepth = 1;
          }
          continue;
        }
        if (!HTML_CARD_ALLOWED_TAGS.has(tag)) {
          continue;
        }

        nodeCount++;
        if (nodeCount > MAX_NODES) break;

        let attrStr = "";
        let linkAdded = false;
        for (const a of attrs) {
          if (/^on/i.test(a.name) || a.name === "style" || a.name === "srcdoc") continue;
          if (a.name === "href" && tag === "a") {
            const u = a.value.trim();
            if (isSafeUrl(u) && /^https?:\/\//i.test(u)) {
              attrStr += ` href="${escapeHtml(u)}" target="_blank" rel="noopener noreferrer"`;
              linkAdded = true;
            }
            continue;
          }
          if (a.name === "open" && tag === "details") {
            attrStr += " open";
            continue;
          }
          if ((a.name === "colspan" || a.name === "rowspan") && (tag === "td" || tag === "th")) {
            const n = parseInt(a.value, 10);
            if (Number.isFinite(n) && n >= 1 && n <= 20) attrStr += ` ${a.name}="${n}"`;
            continue;
          }
          if (a.name === "scope" && tag === "th" && /^(?:col|row|colgroup|rowgroup)$/i.test(a.value.trim())) {
            attrStr += ` scope="${escapeHtml(a.value.trim().toLowerCase())}"`;
            continue;
          }
          if (a.name === "title" || a.name === "aria-label" || a.name === "aria-hidden" || a.name === "role") {
            const clean = a.value.trim();
            if (clean && !isUnsafeSvgProtocol(clean)) {
              attrStr += ` ${a.name}="${escapeHtml(clean)}"`;
            }
          }
        }
        if (tag === "a" && linkAdded) attrStr += ' class="md-link"';
        if (HTML_CARD_VOID_TAGS.has(tag) || selfClosing) {
          out.push(`<${tag}${attrStr}>`);
        } else {
          out.push(`<${tag}${attrStr}>`);
          openStack.push(tag);
        }
        hasContent = true;
        continue;
      }

      // Text chunk
      const nextLt = src.indexOf("<", pos);
      const end = nextLt < 0 ? len : nextLt;
      const text = src.slice(pos, end);
      pos = end;
      if (!dropTag && text) {
        const decoded = decodeHtmlCardEntities(text);
        if (decoded.trim()) hasContent = true;
        out.push(escapeHtml(decoded));
      }
    }

    while (openStack.length) {
      out.push(`</${openStack.pop()}>`);
    }
    const result = out.join("").trim();
    return hasContent && result ? result : null;
  }

  function isUnsafeSvgProtocol(raw) {
    const norm = String(raw || "").replace(/[\u0000- ]+/g, "").toLowerCase();
    return /^(?:javascript|vbscript|data|file):/i.test(norm);
  }

  function decodeXmlEntities(str) {
    return String(str ?? "").replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|(amp|lt|gt|quot|apos|nbsp));/g, (m, hex, dec, named) => {
      if (named) {
        if (named === "amp") return "&";
        if (named === "lt") return "<";
        if (named === "gt") return ">";
        if (named === "quot") return '"';
        if (named === "apos") return "'";
        if (named === "nbsp") return "\u00a0";
      }
      const cp = hex ? parseInt(hex, 16) : parseInt(dec, 10);
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return "";
      try { return String.fromCodePoint(cp); } catch (_) { return ""; }
    });
  }

  function hashSvgScope(str) {
    let h = 2166136261;
    const s = String(str || "");
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return "psvg_" + (h >>> 0).toString(36);
  }

  function scopeSvgId(rawId, scopeId) {
    const clean = String(rawId || "").trim();
    if (!/^[A-Za-z_][A-Za-z0-9_.:-]*$/.test(clean)) return "";
    return clean.startsWith(scopeId + "_") ? clean : `${scopeId}_${clean}`;
  }

  function normalizeSvgCssValue(raw) {
    const s = String(raw || "").replace(/\u0000/g, "").replace(/\r\n?/g, "\n").replace(/\\\n/g, "");
    const stripComments = (str) => str.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, "");
    const decodeEscapes = (str) => str
      .replace(/\\([0-9a-fA-F]{1,6})[ \t\n\f]?/g, (_, hex) => {
        const cp = parseInt(hex, 16);
        if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return "";
        try { return String.fromCodePoint(cp); } catch (_) { return ""; }
      })
      .replace(/\\([^\n\f0-9a-fA-F])/g, "$1");
    return stripComments(decodeEscapes(stripComments(s)));
  }

  function sanitizeSvgUrlRefs(val, scopeId) {
    const s = String(val || "");
    if (!/\burl\s*\(/i.test(s)) return s;
    let out = "";
    let pos = 0;
    const re = /\burl\s*\(/gi;
    let m;
    while ((m = re.exec(s))) {
      out += s.slice(pos, m.index);
      const openEnd = m.index + m[0].length;
      const closeIdx = s.indexOf(")", openEnd);
      if (closeIdx < 0) return null;
      const inner = s.slice(openEnd, closeIdx).trim().replace(/^(['"])(.*)\1$/, "$2").trim();
      if (!inner.startsWith("#")) return null;
      const scoped = scopeSvgId(inner.slice(1), scopeId);
      if (!scoped) return null;
      out += `url(#${scoped})`;
      pos = closeIdx + 1;
      re.lastIndex = pos;
    }
    out += s.slice(pos);
    return out;
  }

  function parseSvgXmlTree(rawSvg) {
    let src = String(rawSvg || "").trim();
    if (!src) return null;
    src = src.replace(/^<\?xml\s[^?]*\?>\s*/i, "");
    if (/<!(?:DOCTYPE|ENTITY|ELEMENT|ATTLIST|\[CDATA\[)|<\?/i.test(src)) return null;
    if (!src.startsWith("<")) return null;

    const len = src.length;
    let pos = 0;
    const stack = [];
    let root = null;
    let nodeCount = 0;
    const MAX_NODES = 6000;
    const MAX_DEPTH = 64;

    while (pos < len) {
      if (src.startsWith("<!--", pos)) {
        const end = src.indexOf("-->", pos + 4);
        if (end < 0) return null;
        pos = end + 3;
        continue;
      }

      if (src[pos] === "<") {
        if (pos + 1 >= len) return null;
        if (src[pos + 1] === "/") {
          const closeEnd = src.indexOf(">", pos + 2);
          if (closeEnd < 0) return null;
          const closeName = src.slice(pos + 2, closeEnd).trim();
          if (!closeName || !stack.length) return null;
          const top = stack.pop();
          if (top.rawTag !== closeName) return null;
          pos = closeEnd + 1;
          continue;
        }

        if (root && stack.length === 0) return null;
        pos++;
        const nameStart = pos;
        while (pos < len && /[A-Za-z0-9_.:-]/.test(src[pos])) pos++;
        const rawTag = src.slice(nameStart, pos);
        if (!rawTag || !/^[A-Za-z_][A-Za-z0-9_.:-]*$/.test(rawTag)) return null;

        const attrs = [];
        const seenAttr = new Set();
        let selfClosing = false;

        while (pos < len) {
          while (pos < len && /\s/.test(src[pos])) pos++;
          if (pos >= len) return null;
          if (src[pos] === ">") {
            pos++;
            break;
          }
          if (src[pos] === "/" && src[pos + 1] === ">") {
            selfClosing = true;
            pos += 2;
            break;
          }
          const attrStart = pos;
          while (pos < len && /[A-Za-z0-9_.:-]/.test(src[pos])) pos++;
          const attrName = src.slice(attrStart, pos);
          if (!attrName || !/^[A-Za-z_:][A-Za-z0-9_.:-]*$/.test(attrName)) return null;
          while (pos < len && /\s/.test(src[pos])) pos++;
          if (src[pos] !== "=") return null;
          pos++;
          while (pos < len && /\s/.test(src[pos])) pos++;
          const quote = src[pos];
          if (quote !== '"' && quote !== "'") return null;
          pos++;
          const valStart = pos;
          const valEnd = src.indexOf(quote, pos);
          if (valEnd < 0) return null;
          const rawVal = src.slice(valStart, valEnd);
          pos = valEnd + 1;
          const lowName = attrName.toLowerCase();
          if (!seenAttr.has(lowName)) {
            seenAttr.add(lowName);
            attrs.push({ name: attrName, low: lowName, value: decodeXmlEntities(rawVal) });
          }
        }

        nodeCount++;
        if (nodeCount > MAX_NODES || stack.length >= MAX_DEPTH) return null;
        const el = { type: "element", rawTag, lowTag: rawTag.toLowerCase(), attrs, children: [] };
        if (stack.length === 0) {
          root = el;
        } else {
          stack[stack.length - 1].children.push(el);
        }
        if (!selfClosing) {
          stack.push(el);
        }
        continue;
      }

      const nextLt = src.indexOf("<", pos);
      const textEnd = nextLt < 0 ? len : nextLt;
      const chunk = src.slice(pos, textEnd);
      pos = textEnd;
      if (stack.length === 0) {
        if (chunk.trim()) return null;
      } else {
        stack[stack.length - 1].children.push({ type: "text", text: decodeXmlEntities(chunk) });
      }
    }

    if (stack.length !== 0 || !root || root.lowTag !== "svg") return null;
    return root;
  }

  function sanitizeSvgStylePropValue(prop, rawVal, scopeId) {
    let val = String(rawVal || "").trim().replace(/\s*!important\s*$/i, "").trim();
    if (!val) return null;
    if (/(?:https?|javascript|vbscript|data|file)\s*:|expression\s*\(|(?:behavior|-moz-binding)\b|(?:image-set|cross-fade|element)\s*\(|@import|[{};<>]/i.test(val)) {
      return null;
    }
    const urlChecked = sanitizeSvgUrlRefs(val, scopeId);
    if (urlChecked === null) return null;
    val = urlChecked;
    if ((prop === "rx" || prop === "ry") && /^\d+(?:\.\d+)?px$/i.test(val)) {
      val = val.slice(0, -2);
    }
    return val;
  }

  function parseMermaidCssBlocks(rawCss) {
    const css = normalizeSvgCssValue(rawCss);
    const blocks = [];
    const n = css.length;
    let i = 0;
    while (i < n) {
      while (i < n && /[\s;]/.test(css[i])) i++;
      if (i >= n) break;
      const start = i;
      let q = "";
      while (i < n) {
        const ch = css[i];
        if (q) { if (ch === q) q = ""; i++; continue; }
        if (ch === '"' || ch === "'") { q = ch; i++; continue; }
        if (ch === "{" || ch === ";") break;
        i++;
      }
      if (i >= n) break;
      const prelude = css.slice(start, i).trim();
      if (css[i] === ";") { i++; continue; }
      i++;
      const bodyStart = i;
      let depth = 1;
      q = "";
      while (i < n && depth > 0) {
        const ch = css[i];
        if (q) { if (ch === q) q = ""; i++; continue; }
        if (ch === '"' || ch === "'") { q = ch; i++; continue; }
        if (ch === "{") depth++;
        else if (ch === "}") depth--;
        if (depth > 0) i++;
      }
      if (depth !== 0) break;
      const body = css.slice(bodyStart, i);
      i++;
      if (prelude && !prelude.startsWith("@")) {
        blocks.push({ prelude, body });
      }
    }
    return blocks;
  }

  function splitTopLevelCss(str, sep) {
    const out = [];
    let start = 0;
    let depth = 0;
    let q = "";
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (q) { if (ch === q) q = ""; continue; }
      if (ch === '"' || ch === "'") { q = ch; continue; }
      if (ch === "(" || ch === "[") depth++;
      else if ((ch === ")" || ch === "]") && depth > 0) depth--;
      else if (ch === sep && depth === 0) {
        out.push(str.slice(start, i));
        start = i + 1;
      }
    }
    out.push(str.slice(start));
    return out;
  }

  function expandWhereIsSelector(rawSel) {
    const s = String(rawSel || "").trim();
    if (!s) return [];
    const m = s.match(/:(?:where|is)\(([^()]+)\)/i);
    if (!m) return [s];
    const before = s.slice(0, m.index);
    const after = s.slice(m.index + m[0].length);
    const inner = splitTopLevelCss(m[1], ",").map((p) => p.trim()).filter(Boolean);
    const expanded = [];
    for (const part of inner) {
      const combined = `${before}${part}${after}`.trim();
      for (const rec of expandWhereIsSelector(combined)) expanded.push(rec);
    }
    return expanded;
  }

  function parseCssCompound(token) {
    const raw = String(token || "").trim();
    if (!raw || raw.includes(":")) return null;
    if (raw === "*") return { tag: "*", id: "", classes: [], spec: [0, 0, 0] };
    let cursor = 0;
    let tag = "";
    let id = "";
    const classes = [];
    const attrs = [];
    while (cursor < raw.length) {
      const ch = raw[cursor];
      if (ch === "#") {
        const m = raw.slice(cursor + 1).match(/^[A-Za-z_][A-Za-z0-9_.:-]*/);
        if (!m) return null;
        id = m[0];
        cursor += 1 + m[0].length;
      } else if (ch === ".") {
        const m = raw.slice(cursor + 1).match(/^[A-Za-z_-][A-Za-z0-9_-]*/);
        if (!m) return null;
        classes.push(m[0]);
        cursor += 1 + m[0].length;
      } else if (ch === "[") {
        const end = raw.indexOf("]", cursor + 1);
        if (end < 0) return null;
        const inner = raw.slice(cursor + 1, end).trim();
        const am = inner.match(/^([A-Za-z_-][A-Za-z0-9_:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+)))?$/);
        if (!am) return null;
        attrs.push({ name: am[1].toLowerCase(), value: am[2] ?? am[3] ?? am[4] ?? null });
        cursor = end + 1;
      } else if (cursor === 0) {
        const m = raw.match(/^[A-Za-z][A-Za-z0-9_-]*/);
        if (!m) return null;
        tag = m[0].toLowerCase();
        cursor += m[0].length;
      } else {
        return null;
      }
    }
    if (!tag && !id && !classes.length && !attrs.length) return null;
    return {
      tag,
      id,
      classes,
      attrs,
      spec: [id ? 1 : 0, classes.length + attrs.length, tag ? 1 : 0],
    };
  }

  function parseMermaidCssSelector(rawSel) {
    const clean = String(rawSel || "").trim().replace(/\s*>\s*/g, " > ").replace(/\s+/g, " ");
    if (!clean || /[~+]|::|:(?!where\(|is\()/i.test(clean)) return null;
    const rawTokens = clean.split(" ");
    const parts = [];
    let pendingComb = "";
    let ids = 0;
    let cls = 0;
    let tags = 0;
    for (const tok of rawTokens) {
      if (tok === ">") {
        if (!parts.length || pendingComb === ">") return null;
        pendingComb = ">";
        continue;
      }
      const comp = parseCssCompound(tok);
      if (!comp) return null;
      parts.push({ comp, comb: parts.length ? (pendingComb || " ") : "" });
      ids += comp.spec[0];
      cls += comp.spec[1];
      tags += comp.spec[2];
      pendingComb = "";
    }
    if (!parts.length || pendingComb) return null;
    return { parts, spec: [ids, cls, tags] };
  }

  function parseMermaidCssRules(rawCss, scopeId) {
    const rules = [];
    let order = 0;
    for (const { prelude, body } of parseMermaidCssBlocks(rawCss)) {
      const decls = [];
      for (const item of splitTopLevelCss(body, ";")) {
        const colonIdx = item.indexOf(":");
        if (colonIdx <= 0) continue;
        const prop = item.slice(0, colonIdx).trim().toLowerCase();
        if (!SVG_STYLE_PROMOTE_ATTRS.has(prop)) continue;
        const rawVal = item.slice(colonIdx + 1).trim();
        const important = /\s*!important\s*$/i.test(rawVal);
        const safeVal = sanitizeSvgStylePropValue(prop, rawVal, scopeId);
        if (safeVal === null) continue;
        decls.push({ prop, val: safeVal, important });
      }
      if (!decls.length) continue;
      for (const rawSel of splitTopLevelCss(prelude, ",")) {
        for (const expanded of expandWhereIsSelector(rawSel)) {
          const parsedSel = parseMermaidCssSelector(expanded);
          if (!parsedSel) continue;
          rules.push({ sel: parsedSel, decls, order: order++ });
        }
      }
    }
    return rules;
  }

  function nodeMatchesCompound(node, comp) {
    if (!node || !comp) return false;
    if (comp.tag && comp.tag !== "*" && node.lowTag !== comp.tag) return false;
    if (comp.id) {
      const idAttr = node.attrs.find((a) => a.low === "id");
      if (!idAttr || idAttr.value.trim() !== comp.id) return false;
    }
    if (comp.classes.length) {
      const clsAttr = node.attrs.find((a) => a.low === "class");
      if (!clsAttr) return false;
      const clsList = clsAttr.value.trim().split(/\s+/);
      for (const c of comp.classes) {
        if (!clsList.includes(c)) return false;
      }
    }
    if (comp.attrs && comp.attrs.length) {
      for (const req of comp.attrs) {
        const hit = node.attrs.find((a) => a.low === req.name);
        if (!hit) return false;
        if (req.value !== null && hit.value !== req.value) return false;
      }
    }
    return true;
  }

  function nodeMatchesSelector(node, ancestors, sel) {
    const parts = sel.parts;
    if (!nodeMatchesCompound(node, parts[parts.length - 1].comp)) return false;
    const matchFrom = (partIdx, ancIdx) => {
      if (partIdx < 0) return true;
      const comb = parts[partIdx + 1].comb;
      const targetComp = parts[partIdx].comp;
      if (comb === ">") {
        if (ancIdx < 0) return false;
        return nodeMatchesCompound(ancestors[ancIdx], targetComp) && matchFrom(partIdx - 1, ancIdx - 1);
      }
      for (let k = ancIdx; k >= 0; k--) {
        if (nodeMatchesCompound(ancestors[k], targetComp) && matchFrom(partIdx - 1, k - 1)) {
          return true;
        }
      }
      return false;
    };
    return matchFrom(parts.length - 2, ancestors.length - 1);
  }

  function compareCssPriority(a, b) {
    for (let i = 0; i < 5; i++) {
      if (a[i] !== b[i]) return a[i] - b[i];
    }
    return 0;
  }

  function extractViewBoxWidthFromAttrs(outAttrs) {
    const vb = String(outAttrs.get("viewbox") || "").trim().split(/[\s,]+/).map(Number);
    if (vb.length === 4 && Number.isFinite(vb[2]) && vb[2] > 0) return vb[2];
    return 0;
  }

  /**
   * Strictly sanitize an SVG XML tree into CSP-safe inline SVG HTML.
   * When `mermaidCssRules` is provided, promotes matching safe CSS presentation declarations from Mermaid's
   * extracted <style> block onto SVG presentation attributes (zero <style>, zero inline style="").
   */
  function sanitizeSvgTree(root, scopeId, opts) {
    const o = opts || {};
    const mermaidCssRules = Array.isArray(o.mermaidCssRules) ? o.mermaidCssRules : null;
    const isMermaid = Boolean(o.isMermaid);
    const rootXmlns = root.attrs.find((a) => a.low === "xmlns");
    if (rootXmlns && rootXmlns.value.trim() !== SVG_NS) return null;

    const hasClass = (node, cls) => {
      const a = node && node.attrs ? node.attrs.find((x) => x.low === "class") : null;
      return Boolean(a && a.value.trim().split(/\s+/).includes(cls));
    };

    const sanitizeElement = (node, isRoot, ancestors) => {
      const tag = node.lowTag;
      if (tag.includes(":") || !SVG_ALLOWED_TAGS.has(tag)) return null;
      const explicitXmlns = node.attrs.find((a) => a.low === "xmlns");
      if (explicitXmlns && explicitXmlns.value.trim() !== SVG_NS) return null;

      const outAttrs = new Map();
      let rawStyle = "";
      let rootWidth = "";
      let rootHeight = "";
      let hasViewBox = false;
      let needsLinkRel = false;

      for (const attr of node.attrs) {
        const low = attr.low;
        const val = attr.value;
        if (/^on/i.test(low)) continue;
        if (low === "style") {
          rawStyle = val;
          continue;
        }
        if (low === "xmlns") {
          if (val.trim() === SVG_NS) outAttrs.set("xmlns", SVG_NS);
          continue;
        }
        if (low === "xmlns:xlink") {
          if (val.trim() === XLINK_NS) outAttrs.set("xmlns:xlink", XLINK_NS);
          continue;
        }
        if (low.startsWith("xmlns:")) continue;
        if (!SVG_ALLOWED_ATTRS.has(low)) continue;

        if (isRoot && low === "width") { rootWidth = val; continue; }
        if (isRoot && low === "height") { rootHeight = val; continue; }
        if (isRoot && low === "viewbox") hasViewBox = Boolean(val.trim());

        if (low === "id") {
          const scoped = scopeSvgId(val, scopeId);
          if (scoped) outAttrs.set("id", scoped);
          continue;
        }
        if (low === "aria-labelledby" || low === "aria-describedby") {
          const ids = val.trim().split(/\s+/).map((id) => scopeSvgId(id, scopeId)).filter(Boolean);
          if (ids.length) outAttrs.set(low, ids.join(" "));
          continue;
        }
        if (low === "href" || low === "xlink:href") {
          const trimmed = val.trim();
          if (isRoot || !SVG_HREF_TAGS.has(tag) || isUnsafeSvgProtocol(trimmed)) continue;
          if (trimmed.startsWith("#")) {
            const scoped = scopeSvgId(trimmed.slice(1), scopeId);
            if (scoped) outAttrs.set(low, "#" + scoped);
            continue;
          }
          if (tag === "a" && isSafeUrl(trimmed) && /^https?:\/\//i.test(trimmed)) {
            outAttrs.set("href", trimmed);
            needsLinkRel = true;
          }
          continue;
        }
        if (SVG_PAINT_URL_ATTRS.has(low)) {
          const normVal = normalizeSvgCssValue(val).trim();
          if (!normVal || isUnsafeSvgProtocol(normVal) || /(?:https?|javascript|vbscript|data|file)\s*:|expression\s*\(/i.test(normVal)) {
            continue;
          }
          const rewritten = sanitizeSvgUrlRefs(normVal, scopeId);
          if (rewritten !== null) outAttrs.set(low, rewritten);
          continue;
        }
        const compactVal = val.replace(/[\u0000- ]+/g, "");
        if (isUnsafeSvgProtocol(val) || /(?:javascript|vbscript|data|file)\s*:|expression\s*\(/i.test(compactVal)) {
          continue;
        }
        outAttrs.set(low, val);
      }

      // Apply matched Mermaid <style> presentation rules (sorted by CSS specificity & !important)
      const cssWinners = new Map();
      if (mermaidCssRules && mermaidCssRules.length) {
        for (const rule of mermaidCssRules) {
          if (!nodeMatchesSelector(node, ancestors, rule.sel)) continue;
          for (const d of rule.decls) {
            const prio = [d.important ? 1 : 0, rule.sel.spec[0], rule.sel.spec[1], rule.sel.spec[2], rule.order];
            const prev = cssWinners.get(d.prop);
            if (!prev || compareCssPriority(prio, prev.prio) >= 0) {
              cssWinners.set(d.prop, { val: d.val, important: d.important, prio });
            }
          }
        }
        for (const [prop, win] of cssWinners.entries()) {
          outAttrs.set(prop, win.val);
        }
      }

      // Promote safe presentation properties from inline style="..." into SVG presentation attributes
      // so the SVG remains 100% compliant with strict CSP `style-src 'self'`
      if (rawStyle) {
        const cleanCss = normalizeSvgCssValue(rawStyle);
        for (const decl of cleanCss.split(";")) {
          const colonIdx = decl.indexOf(":");
          if (colonIdx <= 0) continue;
          const prop = decl.slice(0, colonIdx).trim().toLowerCase();
          if (!SVG_STYLE_PROMOTE_ATTRS.has(prop)) continue;
          const rawPropVal = decl.slice(colonIdx + 1).trim();
          const inlineImportant = /\s*!important\s*$/i.test(rawPropVal);
          if (!isMermaid && outAttrs.has(prop)) continue;
          const cssWin = cssWinners.get(prop);
          if (cssWin && cssWin.important && !inlineImportant) continue;
          const safeVal = sanitizeSvgStylePropValue(prop, rawPropVal, scopeId);
          if (safeVal === null) continue;
          outAttrs.set(prop, safeVal);
        }
      }

      // Round Mermaid node/actor/cluster rectangles consistently with Collie main app
      if (isMermaid && tag === "rect") {
        const inCluster = ancestors.some((a) => hasClass(a, "cluster"));
        const inNode = ancestors.some((a) => hasClass(a, "node"));
        const isActor = hasClass(node, "actor");
        if (inCluster || inNode || isActor) {
          const rw = parseFloat(outAttrs.get("width") || "");
          const rh = parseFloat(outAttrs.get("height") || "");
          const curRx = parseFloat(outAttrs.get("rx") || "");
          if (Number.isFinite(rw) && rw >= 18 && Number.isFinite(rh) && rh >= 18 && (!Number.isFinite(curRx) || curRx <= 0)) {
            const radius = inCluster ? "10" : "8";
            outAttrs.set("rx", radius);
            outAttrs.set("ry", radius);
          }
        }
      }

      if (needsLinkRel) {
        outAttrs.set("target", "_blank");
        outAttrs.set("rel", "noopener noreferrer");
      }

      if (isRoot) {
        outAttrs.set("xmlns", SVG_NS);
        outAttrs.set("data-svg-scope", scopeId);
        if (!hasViewBox) {
          const rw = parseFloat(rootWidth);
          const rh = parseFloat(rootHeight);
          if (Number.isFinite(rw) && rw > 0 && Number.isFinite(rh) && rh > 0) {
            outAttrs.set("viewbox", `0 0 ${rw} ${rh}`);
          }
        }
        if (isMermaid) {
          const vbW = extractViewBoxWidthFromAttrs(outAttrs);
          const clsSet = new Set(String(outAttrs.get("class") || "").trim().split(/\s+/).filter(Boolean));
          clsSet.add("md-mermaid-svg");
          if (vbW > 880) clsSet.add("is-xwide");
          else if (vbW > 560) clsSet.add("is-wide");
          outAttrs.set("class", [...clsSet].join(" "));
        }
      }

      const canonicalTag = SVG_CANONICAL_TAGS[tag] || tag;
      let attrStr = "";
      for (const [k, v] of outAttrs.entries()) {
        const outName = SVG_CANONICAL_ATTRS[k] || k;
        attrStr += ` ${outName}="${escapeHtml(v)}"`;
      }

      const nextAncestors = [...ancestors, node];
      const childHtml = [];
      for (const ch of node.children) {
        if (ch.type === "text") {
          childHtml.push(escapeHtml(ch.text));
        } else if (ch.type === "element") {
          const rendered = sanitizeElement(ch, false, nextAncestors);
          if (rendered !== null) childHtml.push(rendered);
        }
      }
      return `<${canonicalTag}${attrStr}>${childHtml.join("")}</${canonicalTag}>`;
    };

    return sanitizeElement(root, true, []);
  }

  /**
   * Strictly sanitize a script-free SVG string into CSP-safe inline SVG HTML.
   * Returns sanitized `<svg ...>...</svg>` string, or `null` if invalid/malformed (caller falls back to code block).
   */
  function sanitizeSvgMarkup(rawSvg) {
    const root = parseSvgXmlTree(rawSvg);
    if (!root) return null;
    return sanitizeSvgTree(root, hashSvgScope(rawSvg), { isMermaid: false });
  }

  /**
   * Strictly sanitize Mermaid-rendered SVG output into CSP-safe (`style-src 'self'`) inline SVG HTML:
   * extracts <style> rules, strips <style> & <foreignObject>, promotes safe presentation declarations
   * into SVG presentation attributes, scopes IDs deterministically, and enforces the strict SVG allowlist.
   */
  function sanitizeMermaidSvgMarkup(rawSvg) {
    let src = String(rawSvg || "").trim();
    if (!src || !/<svg[\s>]/i.test(src)) return null;
    src = src.replace(/^<\?xml\s[^?]*\?>\s*/i, "");
    if (/<!(?:DOCTYPE|ENTITY|ELEMENT|ATTLIST|\[CDATA\[)|<\?/i.test(src)) return null;

    const cssChunks = [];
    src = src.replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gi, (_, cssBody) => {
      if (cssBody && cssBody.trim()) cssChunks.push(cssBody);
      return "";
    });
    // Strip <foreignObject> subtrees (XSS vector & may contain non-XML HTML tags)
    src = src.replace(/<foreignObject\b[^>]*>[\s\S]*?<\/foreignObject>/gi, "");
    src = src.replace(/<foreignObject\b[^>]*\/>/gi, "");

    const root = parseSvgXmlTree(src);
    if (!root) return null;
    const scopeId = hashSvgScope(rawSvg);
    const mermaidCssRules = cssChunks.length ? parseMermaidCssRules(cssChunks.join("\n"), scopeId) : [];
    return sanitizeSvgTree(root, scopeId, { isMermaid: true, mermaidCssRules });
  }

  // ─── Offline Lazy Mermaid Renderer (reuses Collie Hub's bundled vendor/mermaid/mermaid.min.js) ───

  const mermaidSvgCache = new Map();
  let mermaidLoadPromise = null;
  let mermaidQueue = Promise.resolve();
  let mermaidRenderSeq = 0;
  let mermaidInitTheme = "";
  let mermaidThemeBound = false;

  function hashMermaidSource(raw) {
    const s = String(raw || "");
    let h1 = 0x811c9dc5 >>> 0;
    let h2 = (0x9e3779b1 ^ s.length) >>> 0;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
      h2 = Math.imul(h2 ^ ((c + i) & 0xffff), 2246822519) >>> 0;
    }
    return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
  }

  function getCurrentThemeKey() {
    try {
      const ap = global.ColliePastureAppearance;
      if (ap && typeof ap.getState === "function") {
        const st = ap.getState();
        if (st && typeof st.dark === "boolean") return st.dark ? "dark" : "light";
      }
    } catch (_) {}
    if (typeof document !== "undefined" && document.documentElement) {
      const dt = document.documentElement.dataset && document.documentElement.dataset.theme;
      if (dt === "dark") return "dark";
      if (dt === "light") return "light";
    }
    try {
      if (typeof global.matchMedia === "function" && global.matchMedia("(prefers-color-scheme: dark)").matches) {
        return "dark";
      }
    } catch (_) {}
    return "light";
  }

  function buildMermaidConfig(isDark) {
    const sans = '"PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif';
    const bgCol = isDark ? "#13161b" : "#ffffff";
    const inkCol = isDark ? "#eef1ef" : "#1c1a17";
    const edgeInk = isDark ? "#b0b7b2" : "#524d44";
    const nodeStroke = isDark ? "#38404e" : "#cecec8";
    const clusterStroke = isDark ? "#2d3440" : "#dcdcd8";
    const linkCol = isDark ? "#7c8594" : "#787872";
    const arrowCol = isDark ? "#a2abb8" : "#3f3f3a";
    const actorLineCol = isDark ? "#2f3644" : "#dcdcd6";
    return {
      startOnLoad: false,
      securityLevel: "strict",
      suppressErrorRendering: true,
      logLevel: 5,
      fontFamily: sans,
      htmlLabels: false,
      theme: "base",
      themeVariables: isDark ? {
        darkMode: true,
        background: "#13161b",
        fontFamily: sans,
        fontSize: "14px",
        primaryColor: "#1d222b",
        primaryTextColor: "#eef1ef",
        primaryBorderColor: "#38404e",
        secondaryColor: "#232934",
        secondaryTextColor: "#eef1ef",
        secondaryBorderColor: "#465062",
        tertiaryColor: "#171b22",
        tertiaryTextColor: "#eef1ef",
        tertiaryBorderColor: "#2d3440",
        lineColor: "#7c8594",
        textColor: "#eef1ef",
        mainBkg: "#1d222b",
        nodeBorder: "#38404e",
        clusterBkg: "#171b22",
        clusterBorder: "#2d3440",
        defaultLinkColor: "#7c8594",
        titleColor: "#eef1ef",
        edgeLabelBackground: "#13161b",
        actorBkg: "#202631",
        actorBorder: "#465062",
        actorTextColor: "#eef1ef",
        actorLineColor: "#2f3644",
        signalColor: "#a2abb8",
        signalTextColor: "#eef1ef",
        labelBoxBkgColor: "#171b22",
        labelBoxBorderColor: "#2d3440",
        labelTextColor: "#eef1ef",
        loopTextColor: "#b0b7b2",
        noteBkgColor: "#1a2029",
        noteBorderColor: "#343d4c",
        noteTextColor: "#eef1ef",
        activationBkgColor: "#272f3d",
        activationBorderColor: "#566175",
        sequenceNumberColor: "#13161b",
        pie1: "#dce5dc", pie2: "#a6b8a8", pie3: "#7c8e83", pie4: "#52635a", pie5: "#36443d", pie6: "#252e2a",
        pieStrokeColor: "#13161b", pieStrokeWidth: "1px", pieOpacity: "0.95",
        pieSectionTextColor: "#13161b", pieTitleTextColor: "#eef1ef", pieLegendTextColor: "#c8d0ca",
        cScale0: "#1d222b", cScale1: "#232934", cScale2: "#2a313e", cScale3: "#353e4e",
        cScaleLabel0: "#eef1ef", cScaleLabel1: "#eef1ef", cScaleLabel2: "#eef1ef", cScaleLabel3: "#eef1ef",
      } : {
        darkMode: false,
        background: "#ffffff",
        fontFamily: sans,
        fontSize: "14px",
        primaryColor: "#ffffff",
        primaryTextColor: "#1c1a17",
        primaryBorderColor: "#cecec8",
        secondaryColor: "#f5f5f3",
        secondaryTextColor: "#1c1a17",
        secondaryBorderColor: "#b8b8b0",
        tertiaryColor: "#f7f7f6",
        tertiaryTextColor: "#1c1a17",
        tertiaryBorderColor: "#dcdcd8",
        lineColor: "#787872",
        textColor: "#1c1a17",
        mainBkg: "#ffffff",
        nodeBorder: "#cecec8",
        clusterBkg: "#f7f7f6",
        clusterBorder: "#dcdcd8",
        defaultLinkColor: "#787872",
        titleColor: "#1c1a17",
        edgeLabelBackground: "#ffffff",
        actorBkg: "#f4f4f2",
        actorBorder: "#b8b8b0",
        actorTextColor: "#1c1a17",
        actorLineColor: "#dcdcd6",
        signalColor: "#3f3f3a",
        signalTextColor: "#1c1a17",
        labelBoxBkgColor: "#ffffff",
        labelBoxBorderColor: "#dcdcd8",
        labelTextColor: "#1c1a17",
        loopTextColor: "#524d44",
        noteBkgColor: "#f7f7f5",
        noteBorderColor: "#dcdcd6",
        noteTextColor: "#1c1a17",
        activationBkgColor: "#efefec",
        activationBorderColor: "#a8a8a0",
        sequenceNumberColor: "#ffffff",
        pie1: "#2c4a35", pie2: "#52755d", pie3: "#7f9e88", pie4: "#b2c4b6", pie5: "#d6dfd8", pie6: "#edf1ee",
        pieStrokeColor: "#ffffff", pieStrokeWidth: "1px", pieOpacity: "0.95",
        pieSectionTextColor: "#ffffff", pieTitleTextColor: "#1c1a17", pieLegendTextColor: "#3f3f46",
        cScale0: "#ffffff", cScale1: "#f5f5f3", cScale2: "#ecece8", cScale3: "#dcdcd8",
        cScaleLabel0: "#1c1a17", cScaleLabel1: "#1c1a17", cScaleLabel2: "#1c1a17", cScaleLabel3: "#1c1a17",
      },
      themeCSS: [
        `.node rect, .node circle, .node ellipse, .node polygon, .node path, rect.actor, .note { stroke: ${nodeStroke}; stroke-width: 1px; }`,
        `.node rect, rect.actor, .note { rx: 8; ry: 8; }`,
        `.cluster rect { stroke: ${clusterStroke}; stroke-width: 1px; stroke-dasharray: 4 3; rx: 10; ry: 10; }`,
        `.flowchart-link, .edgePath path, .messageLine0, .messageLine1, .relation, .transition { fill: none; stroke: ${linkCol}; stroke-width: 1.25px; }`,
        `.arrowheadPath, .marker { fill: ${arrowCol}; stroke: ${arrowCol}; }`,
        `.actor-line { fill: none; stroke: ${actorLineCol}; stroke-width: 1px; stroke-dasharray: 3 3; }`,
        `.node text, .node tspan, text.actor > tspan { font-weight: 500; font-size: 14px; fill: ${inkCol}; }`,
        `.edgeLabel text, .edgeLabel tspan, .messageText { font-weight: 400; font-size: 12.5px; fill: ${edgeInk}; }`,
        `.edgeLabel rect, .labelBkg { fill: ${bgCol}; opacity: 1; rx: 4; ry: 4; }`,
        `.cluster-label text, .cluster-label tspan { font-weight: 500; font-size: 12px; fill: ${edgeInk}; }`,
      ].join("\n"),
      flowchart: { htmlLabels: false, curve: "basis", padding: 12, nodeSpacing: 24, rankSpacing: 36, useMaxWidth: false },
      sequence: { useMaxWidth: false, diagramMarginX: 12, diagramMarginY: 10, boxMargin: 10, actorMargin: 40, messageMargin: 32, mirrorActors: false },
      gantt: { useMaxWidth: false },
      er: { useMaxWidth: false },
      state: { useMaxWidth: false },
      class: { htmlLabels: false, useMaxWidth: false },
    };
  }

  function loadMermaid(customMermaid) {
    if (customMermaid && typeof customMermaid.render === "function") {
      return Promise.resolve(customMermaid);
    }
    const existing = global.mermaid;
    if (existing && typeof existing.render === "function") {
      return Promise.resolve(existing);
    }
    if (mermaidLoadPromise) return mermaidLoadPromise;
    if (typeof document === "undefined" || !document.head || typeof document.createElement !== "function") {
      return Promise.reject(new Error("Mermaid 运行环境不可用"));
    }
    mermaidLoadPromise = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = MERMAID_SCRIPT_URL;
      s.async = true;
      s.onload = () => {
        const m = global.mermaid;
        if (m && typeof m.render === "function") {
          resolve(m);
        } else {
          mermaidLoadPromise = null;
          reject(new Error("Mermaid 模块未初始化"));
        }
      };
      s.onerror = () => {
        mermaidLoadPromise = null;
        reject(new Error("本地 Mermaid 引擎加载失败"));
      };
      document.head.appendChild(s);
    });
    return mermaidLoadPromise;
  }

  function clearMermaidCache() {
    mermaidSvgCache.clear();
    mermaidInitTheme = "";
  }

  function formatMermaidErrorHint(err) {
    const raw = err && err.message ? String(err.message) : String(err || "");
    const firstLine = raw.replace(/\s+/g, " ").trim().split(/(?:\r?\n)/)[0].slice(0, 120);
    if (!firstLine) return "Mermaid 语法有误，已回退显示源码";
    if (/加载失败|不可用|未初始化/.test(firstLine)) return `${firstLine}，已回退显示源码`;
    return `Mermaid 渲染失败，已回退显示源码：${firstLine}`;
  }

  function applyMermaidResult(card, sanitizedSvg, themeKey, hash, opts) {
    const stage = card.querySelector(".md-mermaid-stage");
    const sourceEl = card.querySelector(".md-mermaid-source");
    const errEl = card.querySelector(".md-mermaid-error");
    const srcBtn = card.querySelector('[data-mermaid-action="source"]');
    const zoomBtn = card.querySelector('[data-mermaid-action="zoom"]');
    if (!stage) return;

    stage.innerHTML = sanitizedSvg;
    if (card.dataset) {
      card.dataset.mermaidTheme = themeKey;
      card.dataset.mermaidRendered = `${themeKey}:${hash}`;
    } else if (typeof card.setAttribute === "function") {
      card.setAttribute("data-mermaid-theme", themeKey);
      card.setAttribute("data-mermaid-rendered", `${themeKey}:${hash}`);
    }
    if (card.classList) {
      card.classList.remove("is-pending", "is-error");
      card.classList.add("is-ready");
    }
    if (errEl) {
      errEl.hidden = true;
      errEl.textContent = "";
    }
    const showingSource = Boolean(card.dataset && card.dataset.mermaidMode === "source");
    stage.hidden = showingSource;
    if (sourceEl) sourceEl.hidden = !showingSource;
    if (srcBtn) {
      srcBtn.hidden = false;
      srcBtn.setAttribute("aria-pressed", showingSource ? "true" : "false");
      srcBtn.textContent = showingSource ? "视图" : "源码";
      srcBtn.title = showingSource ? "返回 Mermaid 视图" : "查看 Mermaid 源码";
    }
    if (zoomBtn) {
      const canZoom = Boolean(opts && typeof opts.onOpenSvg === "function") || Boolean(card._mermaidOnOpenSvg);
      zoomBtn.hidden = !canZoom;
    }
    const onMedia = (opts && typeof opts.onMediaLoaded === "function") ? opts.onMediaLoaded : card._mermaidOnMediaLoaded;
    if (typeof onMedia === "function") onMedia();
  }

  function applyMermaidFallback(card, err, opts) {
    const stage = card.querySelector(".md-mermaid-stage");
    const sourceEl = card.querySelector(".md-mermaid-source");
    const errEl = card.querySelector(".md-mermaid-error");
    const srcBtn = card.querySelector('[data-mermaid-action="source"]');
    const zoomBtn = card.querySelector('[data-mermaid-action="zoom"]');
    if (card.classList) {
      card.classList.remove("is-pending", "is-ready");
      card.classList.add("is-error");
    }
    if (card.dataset) {
      card.dataset.mermaidRendered = "error";
    } else if (typeof card.setAttribute === "function") {
      card.setAttribute("data-mermaid-rendered", "error");
    }
    if (stage) stage.hidden = true;
    if (errEl) {
      errEl.textContent = formatMermaidErrorHint(err);
      errEl.hidden = false;
    }
    if (sourceEl) sourceEl.hidden = false;
    if (srcBtn) srcBtn.hidden = true;
    if (zoomBtn) zoomBtn.hidden = true;
    const onMedia = (opts && typeof opts.onMediaLoaded === "function") ? opts.onMediaLoaded : card._mermaidOnMediaLoaded;
    if (typeof onMedia === "function") onMedia();
  }

  function renderMermaidCard(card, opts) {
    if (!card) return Promise.resolve(false);
    const o = opts || {};
    if (typeof o.onOpenSvg === "function") card._mermaidOnOpenSvg = o.onOpenSvg;
    if (typeof o.onMediaLoaded === "function") card._mermaidOnMediaLoaded = o.onMediaLoaded;
    if (o.mermaid) card._mermaidCustomEngine = o.mermaid;

    const codeEl = card.querySelector(".md-mermaid-source code");
    const code = codeEl ? String(codeEl.textContent || "").trim() : "";
    const hash = (card.dataset && card.dataset.mermaidHash) ||
      (typeof card.getAttribute === "function" ? card.getAttribute("data-mermaid-hash") : "") ||
      hashMermaidSource(code);
    const themeKey = o.themeKey || getCurrentThemeKey();
    const cacheKey = `${themeKey}:${hash}`;
    const curRendered = (card.dataset && card.dataset.mermaidRendered) || "";

    if (!o.force && curRendered === cacheKey) return Promise.resolve(true);
    if (!o.force && curRendered === "error") return Promise.resolve(false);
    if (!code) {
      applyMermaidFallback(card, new Error("空的 Mermaid 代码块"), o);
      return Promise.resolve(false);
    }

    const cached = mermaidSvgCache.get(cacheKey);
    if (cached) {
      applyMermaidResult(card, cached, themeKey, hash, o);
      return Promise.resolve(true);
    }

    if (card.dataset && card.dataset.mermaidRendering === cacheKey) {
      return mermaidQueue.then(() => Boolean(card.dataset && card.dataset.mermaidRendered === cacheKey));
    }
    if (card.dataset) card.dataset.mermaidRendering = cacheKey;

    const task = mermaidQueue.then(async () => {
      if (card.isConnected === false) return false;
      const liveTheme = o.themeKey || getCurrentThemeKey();
      const liveKey = `${liveTheme}:${hash}`;
      const hitNow = mermaidSvgCache.get(liveKey);
      if (hitNow) {
        applyMermaidResult(card, hitNow, liveTheme, hash, o);
        return true;
      }

      let m;
      try {
        m = await loadMermaid(o.mermaid || card._mermaidCustomEngine);
      } catch (loadErr) {
        if (card.isConnected !== false) applyMermaidFallback(card, loadErr, o);
        return false;
      }
      if (card.isConnected === false) return false;

      const rid = `pasture-mmd-${++mermaidRenderSeq}`;
      let tempHost = null;
      const cleanupTemp = () => {
        if (tempHost && typeof tempHost.remove === "function") tempHost.remove();
        tempHost = null;
        if (typeof document !== "undefined" && typeof document.getElementById === "function") {
          const dEl = document.getElementById("d" + rid);
          if (dEl && typeof dEl.remove === "function") dEl.remove();
          const sEl = document.getElementById(rid);
          if (sEl && (!sEl.closest || !sEl.closest(".md-mermaid-stage")) && typeof sEl.remove === "function") {
            sEl.remove();
          }
        }
      };

      try {
        if (typeof m.initialize === "function" && (mermaidInitTheme !== liveTheme || o.forceInit)) {
          m.initialize(buildMermaidConfig(liveTheme === "dark"));
          mermaidInitTheme = liveTheme;
        }
        if (typeof m.parse === "function") {
          const parsedOk = await m.parse(code, { suppressErrors: false });
          if (parsedOk === false) {
            if (card.isConnected !== false) applyMermaidFallback(card, new Error("语法解析失败"), o);
            return false;
          }
        }
        if (typeof document !== "undefined" && document.body && typeof document.createElement === "function") {
          tempHost = document.createElement("div");
          tempHost.className = "md-mermaid-sandbox";
          if (typeof tempHost.setAttribute === "function") tempHost.setAttribute("aria-hidden", "true");
          document.body.appendChild(tempHost);
        }
        const res = await m.render(rid, code, tempHost || undefined);
        const rawSvg = typeof res === "string" ? res : (res && res.svg ? String(res.svg) : "");
        const sanitized = sanitizeMermaidSvgMarkup(rawSvg);
        if (!sanitized) {
          if (card.isConnected !== false) applyMermaidFallback(card, new Error("生成的 SVG 未通过安全校验"), o);
          return false;
        }
        if (mermaidSvgCache.size >= MERMAID_CACHE_MAX) {
          const oldest = mermaidSvgCache.keys().next().value;
          if (oldest !== undefined) mermaidSvgCache.delete(oldest);
        }
        mermaidSvgCache.set(liveKey, sanitized);
        if (card.isConnected !== false) {
          applyMermaidResult(card, sanitized, liveTheme, hash, o);
        }
        return true;
      } catch (renderErr) {
        if (card.isConnected !== false) applyMermaidFallback(card, renderErr, o);
        return false;
      } finally {
        if (card.dataset && card.dataset.mermaidRendering === cacheKey) {
          delete card.dataset.mermaidRendering;
        }
        cleanupTemp();
      }
    });

    mermaidQueue = task.catch(() => false);
    return task;
  }

  function refreshMermaidDiagrams(rootEl, opts) {
    const scope = rootEl || (typeof document !== "undefined" ? document : null);
    if (!scope || typeof scope.querySelectorAll !== "function") return Promise.resolve();
    const themeKey = (opts && opts.themeKey) || getCurrentThemeKey();
    const cards = scope.querySelectorAll('[data-md-mermaid="1"]');
    const jobs = [];
    for (const card of cards) {
      if (card.classList && card.classList.contains("is-error")) continue;
      const curTheme = card.dataset && card.dataset.mermaidTheme;
      if (curTheme !== themeKey || (opts && opts.force)) {
        jobs.push(renderMermaidCard(card, { ...(opts || {}), themeKey, force: true }));
      }
    }
    return Promise.all(jobs);
  }

  function ensureMermaidThemeListener() {
    if (mermaidThemeBound) return;
    if (typeof global.addEventListener !== "function") return;
    mermaidThemeBound = true;
    global.addEventListener("collie:theme", () => {
      refreshMermaidDiagrams();
    });
  }

  function renderFencedBlock(info, cleanCode, ctx) {
    const rawInfo = String(info || "").trim();
    const fenceTag = rawInfo.split(/[\s{:]/)[0].toLowerCase().replace(/^language-/, "");

    if (fenceTag === "mermaid" && cleanCode.trim()) {
      const hash = hashMermaidSource(cleanCode);
      return (
        `<div class="md-mermaid-wrap is-pending" data-md-mermaid="1" data-mermaid-hash="${hash}" data-mermaid-mode="diagram">` +
          `<div class="md-svg-bar md-mermaid-bar">` +
            `<span class="md-svg-tag md-mermaid-tag">MERMAID</span>` +
            `<div class="md-svg-acts md-mermaid-acts">` +
              `<button type="button" class="md-svg-btn" data-mermaid-action="source" aria-pressed="false" title="查看 Mermaid 源码">源码</button>` +
              `<button type="button" class="md-svg-btn" data-mermaid-action="zoom" title="放大查看原尺寸" hidden>放大</button>` +
              `<button type="button" class="md-svg-btn" data-mermaid-action="copy" title="复制 Mermaid 源码">复制</button>` +
            `</div>` +
          `</div>` +
          `<div class="md-mermaid-stage" role="button" tabindex="0" aria-label="点击放大查看 Mermaid 图表" title="点击放大查看原尺寸">` +
            `<div class="md-mermaid-skeleton" aria-hidden="true">渲染 Mermaid 图表中…</div>` +
          `</div>` +
          `<div class="md-mermaid-error" role="status" hidden></div>` +
          `<pre class="md-pre md-mermaid-source" hidden><code>${escapeHtml(cleanCode)}</code></pre>` +
        `</div>`
      );
    }

    if (fenceTag === "svg" && cleanCode.trim()) {
      const sanitizedSvg = sanitizeSvgMarkup(cleanCode);
      if (sanitizedSvg) {
        return (
          `<div class="md-svg-wrap" data-md-svg="1">` +
            `<div class="md-svg-bar">` +
              `<span class="md-svg-tag">SVG</span>` +
              `<div class="md-svg-acts">` +
                `<button type="button" class="md-svg-btn" data-svg-action="source" aria-pressed="false" title="查看 SVG 源码">源码</button>` +
                `<button type="button" class="md-svg-btn" data-svg-action="zoom" title="放大查看原尺寸">放大</button>` +
              `</div>` +
            `</div>` +
            `<div class="md-svg-stage" role="button" tabindex="0" aria-label="点击放大查看 SVG 图" title="点击放大查看原尺寸">${sanitizedSvg}</div>` +
            `<pre class="md-pre md-svg-source" hidden><code>${escapeHtml(cleanCode)}</code></pre>` +
          `</div>`
        );
      }
    }

    if (fenceTag === "metrics" && cleanCode.trim()) {
      const metricsHtml = renderMetricsBlock(cleanCode);
      if (metricsHtml) return metricsHtml;
    }

    if (fenceTag === "steps" && cleanCode.trim()) {
      const stepsHtml = renderStepsBlock(cleanCode, ctx);
      if (stepsHtml) return stepsHtml;
    }

    const htmlCard = parseHtmlCardInfo(rawInfo);
    if (htmlCard && cleanCode.trim()) {
      const sanitizedCard = sanitizeHtmlCardMarkup(cleanCode);
      if (sanitizedCard) {
        const label = htmlCard.title || "HTML 卡片";
        return (
          `<section class="md-html-card" data-md-html-card="1" aria-label="${escapeHtml(label)}">` +
            `<div class="md-html-card-bar">` +
              `<span class="md-html-card-title">${escapeHtml(label)}</span>` +
              `<div class="md-html-card-acts">` +
                `<button type="button" class="md-svg-btn" data-html-action="source" aria-pressed="false" title="查看 HTML 源码">源码</button>` +
              `</div>` +
            `</div>` +
            `<div class="md-html-card-stage">${sanitizedCard}</div>` +
            `<pre class="md-pre md-html-card-source" hidden><code>${escapeHtml(cleanCode)}</code></pre>` +
          `</section>`
        );
      }
    }

    const langToken = rawInfo.split(/\s+/)[0] || "";
    const safeLang = langToken ? `<div class="md-code-lang">${escapeHtml(langToken)}</div>` : "";
    const copyBtn = `<button type="button" class="md-copy-btn" data-copy-code="1" aria-label="复制代码">复制</button>`;
    return (
      `<div class="md-pre-wrap">` +
        `<div class="md-code-head">${safeLang}${copyBtn}</div>` +
        `<pre class="md-pre"><code>${escapeHtml(cleanCode)}</code></pre>` +
      `</div>`
    );
  }

  function extractFencedCodeBlocks(normalizedText, codeBlocks, ctx) {
    const lines = normalizedText.split("\n");
    const out = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const m = line.match(/^( {0,3})(`{3,}|~{3,})(.*)$/);
      if (m) {
        const indent = m[1].length;
        const fenceCh = m[2][0];
        const fenceLen = m[2].length;
        const info = m[3];
        if (!(fenceCh === "`" && info.includes("`"))) {
          const closeRe = new RegExp(`^ {0,3}${fenceCh}{${fenceLen},}[ \\t]*$`);
          const inlineCloseRe = new RegExp(`${fenceCh}{${fenceLen},}[ \\t]*$`);
          const bodyLines = [];
          let j = i + 1;
          let closed = false;
          for (; j < lines.length; j++) {
            if (closeRe.test(lines[j])) {
              closed = true;
              break;
            }
            let cl = lines[j];
            if (indent > 0) {
              let strip = 0;
              while (strip < indent && strip < cl.length && cl[strip] === " ") strip++;
              cl = cl.slice(strip);
            }
            bodyLines.push(cl);
          }
          if (!closed) {
            bodyLines.length = 0;
            for (j = i + 1; j < lines.length; j++) {
              let cl = lines[j];
              if (indent > 0) {
                let strip = 0;
                while (strip < indent && strip < cl.length && cl[strip] === " ") strip++;
                cl = cl.slice(strip);
              }
              if (inlineCloseRe.test(cl)) {
                const prefix = cl.replace(inlineCloseRe, "");
                if (prefix) bodyLines.push(prefix);
                closed = true;
                break;
              }
              bodyLines.push(cl);
            }
          }
          if (closed) {
            const idx = codeBlocks.length;
            codeBlocks.push(renderFencedBlock(info, bodyLines.join("\n"), ctx));
            out.push("");
            out.push(`\u0003CODEBLOCK_${idx}\u0003`);
            out.push("");
            i = j;
            continue;
          }
        }
      }
      out.push(line);
    }
    return out.join("\n");
  }

  /**
   * Render raw untrusted Markdown string into strictly sanitized HTML.
   * All HTML tags are escaped first; only safe Markdown structures & allowlisted URLs become elements.
   */
  function renderMarkdownToHtml(rawText, opts) {
    const normalized = String(rawText ?? "").replace(/\r\n?/g, "\n").replace(/\u0003/g, "");
    if (!normalized.trim()) return "";

    const ctx = buildRenderContext(opts);
    const codeBlocks = [];
    const withTokens = extractFencedCodeBlocks(normalized, codeBlocks, ctx);

    const parseBlockLines = (rawLines, depth) => {
      const out = [];
      let i = 0;

      while (i < rawLines.length) {
        const line = rawLines[i];
        const trimmed = line.trim();

        if (!trimmed) {
          i++;
          continue;
        }

        // Code / rich block placeholder
        const cbMatch = trimmed.match(/^\u0003CODEBLOCK_(\d+)\u0003$/);
        if (cbMatch) {
          out.push(codeBlocks[Number(cbMatch[1])] || "");
          i++;
          continue;
        }

        // <details>/<summary> (parsed strictly on HTML-escaped lines)
        if (depth < 2) {
          const escLine = escapeHtml(line);
          const dInline = escLine.match(DETAILS_INLINE_RE);
          if (dInline) {
            const isOpen = Boolean(dInline[1]);
            const rawSum = (dInline[2] || "").trim().replace(/^#{1,6}\s+/, "");
            const sumHtml = rawSum ? formatInline(rawSum, ctx) : "展开详情";
            const innerBody = unescapeHtmlEntities((dInline[3] || "").trim());
            const bodyHtml = innerBody ? parseBlockLines([innerBody], depth + 1) : "";
            out.push(`<details class="md-fold"${isOpen ? " open" : ""}><summary>${sumHtml}</summary><div class="md-fold-body">${bodyHtml}</div></details>`);
            i++;
            continue;
          }

          const dOpen = escLine.match(DETAILS_OPEN_RE);
          if (dOpen && !(dOpen[3] || "").includes("&lt;/details&gt;")) {
            const isOpen = Boolean(dOpen[1]);
            const inlineSum = dOpen[2];
            const inlineLead = unescapeHtmlEntities((dOpen[3] || "").trim());
            let nest = 1;
            let closeIdx = -1;
            for (let j = i + 1; j < rawLines.length; j++) {
              const ej = escapeHtml(rawLines[j]);
              if (DETAILS_INLINE_RE.test(ej)) continue;
              if (DETAILS_OPEN_RE.test(ej)) nest++;
              else if (DETAILS_CLOSE_RE.test(ej)) {
                nest--;
                if (nest === 0) { closeIdx = j; break; }
              }
            }
            if (closeIdx > i) {
              const innerLines = rawLines.slice(i + 1, closeIdx);
              let sumHtml = "展开详情";
              let bodyLines = innerLines;
              if (inlineSum !== undefined) {
                const rawSum = inlineSum.trim().replace(/^#{1,6}\s+/, "");
                if (rawSum) sumHtml = formatInline(rawSum, ctx);
                if (inlineLead) bodyLines = [inlineLead, ...innerLines];
              } else {
                let bodyStart = 0;
                while (bodyStart < innerLines.length && !innerLines[bodyStart].trim()) bodyStart++;
                if (bodyStart < innerLines.length) {
                  const sm = escapeHtml(innerLines[bodyStart]).match(SUMMARY_LINE_RE);
                  if (sm) {
                    const rawSum = (sm[1] || "").trim().replace(/^#{1,6}\s+/, "");
                    if (rawSum) sumHtml = formatInline(rawSum, ctx);
                    bodyStart++;
                  }
                }
                bodyLines = innerLines.slice(bodyStart);
              }
              const bodyHtml = parseBlockLines(bodyLines, depth + 1);
              out.push(`<details class="md-fold"${isOpen ? " open" : ""}><summary>${sumHtml}</summary><div class="md-fold-body">${bodyHtml}</div></details>`);
              i = closeIdx + 1;
              continue;
            }
          }
        }

        // Horizontal rule
        if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
          out.push('<hr class="md-hr">');
          i++;
          continue;
        }

        // Headings (#..######)
        const hMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
        if (hMatch) {
          const level = Math.min(6, Math.max(3, hMatch[1].length + 2));
          out.push(`<h${level} class="md-h md-h${hMatch[1].length}">${formatInline(escapeHtml(hMatch[2]), ctx)}</h${level}>`);
          i++;
          continue;
        }

        // Blockquote & GitHub-style Callout (> [!NOTE|TIP|IMPORTANT|WARNING|CAUTION])
        if (/^>\s?/.test(trimmed)) {
          const qLines = [];
          while (i < rawLines.length && /^>\s?/.test(rawLines[i].trim())) {
            qLines.push(rawLines[i].trim().replace(/^>\s?/, ""));
            i++;
          }
          const firstCallout = (qLines[0] || "").trim().match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\s+(.*))?$/i);
          if (firstCallout) {
            const kind = firstCallout[1].toUpperCase();
            const meta = CALLOUT_META[kind] || CALLOUT_META.NOTE;
            const extra = (firstCallout[2] || "").trim();
            const headHtml = extra ? `${meta.label} · ${formatInline(escapeHtml(extra), ctx)}` : meta.label;
            const bodyLines = qLines.slice(1);
            const bodyHtml = bodyLines.length
              ? (depth < 3
                ? parseBlockLines(bodyLines, depth + 1)
                : `<p class="md-p">${bodyLines.map((l) => formatInline(escapeHtml(l), ctx)).join("<br>")}</p>`)
              : "";
            out.push(
              `<blockquote class="md-quote md-quote-${kind.toLowerCase()}">` +
                `<div class="md-callout-head">${meta.icon}<span>${headHtml}</span></div>` +
                (bodyHtml ? `<div class="md-callout-body">${bodyHtml}</div>` : "") +
              `</blockquote>`
            );
          } else {
            const innerHtml = depth < 3
              ? parseBlockLines(qLines, depth + 1)
              : `<p class="md-p">${qLines.map((l) => formatInline(escapeHtml(l), ctx)).join("<br>")}</p>`;
            out.push(`<blockquote class="md-quote">${innerHtml}</blockquote>`);
          }
          continue;
        }

        // GFM Table (header row + separator row)
        if (line.includes("|") && i + 1 < rawLines.length && isTableSep(rawLines[i + 1])) {
          const headers = parseTableCells(line);
          const aligns = parseTableAlignments(rawLines[i + 1]);
          i += 2;
          const rows = [];
          while (i < rawLines.length && rawLines[i].trim() && rawLines[i].includes("|")) {
            rows.push(parseTableCells(rawLines[i]));
            i++;
          }
          const colNum = headers.map((_, ci) => {
            if (!rows.length) return false;
            const nonEmpty = rows.map((r) => r[ci] ?? "").filter((v) => v.trim());
            return nonEmpty.length > 0 && nonEmpty.every((v) => isNumericTableCell(v));
          });
          const cellCls = (ci, isHeader) => {
            const cls = [];
            if (aligns[ci] === "right") cls.push("is-align-right");
            else if (aligns[ci] === "center") cls.push("is-align-center");
            if (colNum[ci] && (!isHeader || aligns[ci] !== "center")) cls.push("is-num");
            return cls.length ? ` class="${cls.join(" ")}"` : "";
          };
          const ths = headers.map((c, ci) => `<th scope="col"${cellCls(ci, true)}>${formatInline(escapeHtml(c), ctx)}</th>`).join("");
          const trs = rows
            .map((row) => {
              const tds = headers.map((_, ci) => `<td${cellCls(ci, false)}>${formatInline(escapeHtml(row[ci] ?? ""), ctx)}</td>`).join("");
              return `<tr>${tds}</tr>`;
            })
            .join("");
          const colCount = headers.length;
          const rowCount = rows.length;
          out.push(
            `<div class="md-table-card" data-table-card="1" data-cols="${colCount}">` +
              `<div class="md-float-acts md-table-acts">` +
                `<button type="button" class="md-table-act-btn" data-copy-table="tsv" aria-label="复制表格（TSV）">${ICON_MD_COPY}<span class="md-copy-lbl">复制表格</span></button>` +
                `<button type="button" class="md-table-act-btn" data-copy-table="md" aria-label="复制 Markdown 表格"><span class="md-copy-lbl">MD</span></button>` +
              `</div>` +
              `<div class="md-table-wrap" tabindex="0" role="region" aria-label="${escapeHtml(`数据表格（${rowCount} 行 × ${colCount} 列）`)}">` +
                `<table class="md-table"><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>` +
              `</div>` +
            `</div>`
          );
          continue;
        }

        // Unordered list (- / * / +) & Task items
        if (/^[-*+]\s+/.test(trimmed)) {
          const items = [];
          while (i < rawLines.length && /^[-*+]\s+/.test(rawLines[i].trim())) {
            const rawItem = rawLines[i].trim().replace(/^[-*+]\s+/, "");
            const chk = rawItem.match(/^\[( |x|X|~|!)\]\s+(.*)$/);
            if (chk) {
              const sig = chk[1].toLowerCase();
              const isDone = sig === "x";
              const box = isDone
                ? ICON_TASK_DONE
                : sig === "~"
                  ? '<span class="md-task-mark">…</span>'
                  : sig === "!"
                    ? '<span class="md-task-mark is-err">!</span>'
                    : ICON_TASK_TODO;
              items.push(
                `<li class="md-task${isDone ? " is-done" : ""}">` +
                  `<span class="md-task-box" aria-hidden="true">${box}</span>` +
                  `<span class="md-task-text">${formatInline(escapeHtml(chk[2]), ctx)}</span>` +
                `</li>`
              );
            } else {
              items.push(`<li>${formatInline(escapeHtml(rawItem), ctx)}</li>`);
            }
            i++;
          }
          out.push(`<ul class="md-list">${items.join("")}</ul>`);
          continue;
        }

        // Ordered list (1. ...)
        if (/^\d+\.\s+/.test(trimmed)) {
          const firstNumMatch = trimmed.match(/^(\d+)\.\s+/);
          const startNum = firstNumMatch ? parseInt(firstNumMatch[1], 10) : 1;
          const items = [];
          while (i < rawLines.length && /^\d+\.\s+/.test(rawLines[i].trim())) {
            const rawItem = rawLines[i].trim().replace(/^\d+\.\s+/, "");
            items.push(`<li>${formatInline(escapeHtml(rawItem), ctx)}</li>`);
            i++;
          }
          const startAttr = Number.isFinite(startNum) && startNum > 1 ? ` start="${startNum}"` : "";
          out.push(`<ol class="md-list md-ol"${startAttr}>${items.join("")}</ol>`);
          continue;
        }

        // Paragraph (accumulate consecutive non-block lines)
        const pLines = [];
        while (i < rawLines.length) {
          const cur = rawLines[i];
          const ct = cur.trim();
          if (!ct) break;
          if (/^\u0003CODEBLOCK_\d+\u0003$/.test(ct)) break;
          if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(ct)) break;
          if (/^#{1,6}\s+/.test(ct)) break;
          if (/^>\s?/.test(ct)) break;
          if (/^[-*+]\s+/.test(ct) || /^\d+\.\s+/.test(ct)) break;
          if (cur.includes("|") && i + 1 < rawLines.length && isTableSep(rawLines[i + 1])) break;
          if (depth < 2) {
            const escCur = escapeHtml(cur);
            if (DETAILS_INLINE_RE.test(escCur) || DETAILS_OPEN_RE.test(escCur)) break;
          }
          pLines.push(formatInline(escapeHtml(cur), ctx));
          i++;
        }
        if (pLines.length) {
          out.push(`<p class="md-p">${pLines.join("<br>")}</p>`);
        }
      }

      return out.join("");
    };

    return parseBlockLines(withTokens.split("\n"), 0);
  }

  /**
   * Render Markdown + Collie attachments into a DOM container, lazily loading local images via fetchImageBlobUrl
   * and wiring interactive controls (SVG lightbox, HTML-card source toggle, code copy, worker chip, citations)
   * with zero inline event handlers.
   */
  function renderMarkdownInto(container, rawText, opts) {
    const o = opts || {};
    const allowLocalMedia = o.allowLocalMedia !== false;
    const { body } = allowLocalMedia ? splitAttachmentBlock(rawText) : { body: String(rawText || "") };
    const imgPaths = allowLocalMedia ? extractImagePaths(rawText, o.files) : [];
    const otherFiles = allowLocalMedia ? extractNonImageFiles(rawText, o.files) : [];

    container.replaceChildren();
    const mdWrap = document.createElement("div");
    mdWrap.className = "md-body";
    if (body.trim()) {
      mdWrap.innerHTML = renderMarkdownToHtml(body, o);
      if (typeof mdWrap.querySelectorAll === "function") {
        // 1. Wire SVG diagram source toggle & click-to-zoom lightbox
        const svgCards = mdWrap.querySelectorAll('[data-md-svg="1"]');
        for (const card of svgCards) {
          const stage = card.querySelector(".md-svg-stage");
          const sourceEl = card.querySelector(".md-svg-source");
          const srcBtn = card.querySelector('[data-svg-action="source"]');
          const zoomBtn = card.querySelector('[data-svg-action="zoom"]');
          const getSvgNode = () => (stage ? stage.querySelector("svg") : null);
          const getSvgTitle = () => {
            const svgEl = getSvgNode();
            const t = svgEl && typeof svgEl.querySelector === "function" ? svgEl.querySelector("title") : null;
            return (t && t.textContent && t.textContent.trim()) || "SVG 图表";
          };
          const openZoom = () => {
            const svgEl = getSvgNode();
            if (svgEl && typeof o.onOpenSvg === "function") {
              o.onOpenSvg(svgEl, getSvgTitle());
            }
          };
          if (srcBtn && stage && sourceEl) {
            srcBtn.addEventListener("click", (ev) => {
              if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
              const showingSource = !sourceEl.hidden;
              sourceEl.hidden = showingSource;
              stage.hidden = !showingSource;
              if (card.classList) card.classList.toggle("is-source", !showingSource);
              srcBtn.setAttribute("aria-pressed", showingSource ? "false" : "true");
              srcBtn.textContent = showingSource ? "源码" : "视图";
              srcBtn.title = showingSource ? "查看 SVG 源码" : "返回 SVG 视图";
            });
          }
          if (zoomBtn) {
            if (typeof o.onOpenSvg !== "function") {
              zoomBtn.hidden = true;
            } else {
              zoomBtn.addEventListener("click", (ev) => {
                if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
                openZoom();
              });
            }
          }
          if (stage && typeof o.onOpenSvg === "function") {
            stage.addEventListener("click", (ev) => {
              if (ev && ev.target && typeof ev.target.closest === "function" && ev.target.closest("a")) return;
              openZoom();
            });
            stage.addEventListener("keydown", (ev) => {
              if (ev && (ev.key === "Enter" || ev.key === " ")) {
                if (typeof ev.preventDefault === "function") ev.preventDefault();
                openZoom();
              }
            });
          }
        }

        // 1b. Wire Mermaid diagram lazy rendering, source toggle, copy & click-to-zoom lightbox
        const mermaidCards = mdWrap.querySelectorAll('[data-md-mermaid="1"]');
        if (mermaidCards && mermaidCards.length) {
          ensureMermaidThemeListener();
          for (const card of mermaidCards) {
            const stage = card.querySelector(".md-mermaid-stage");
            const sourceEl = card.querySelector(".md-mermaid-source");
            const srcBtn = card.querySelector('[data-mermaid-action="source"]');
            const zoomBtn = card.querySelector('[data-mermaid-action="zoom"]');
            const copyBtn = card.querySelector('[data-mermaid-action="copy"]');
            const getSvgNode = () => (stage ? stage.querySelector("svg") : null);
            const getMermaidTitle = () => {
              const svgEl = getSvgNode();
              const t = svgEl && typeof svgEl.querySelector === "function" ? svgEl.querySelector("title") : null;
              return (t && t.textContent && t.textContent.trim()) || "Mermaid 图表";
            };
            const openZoom = () => {
              const svgEl = getSvgNode();
              if (svgEl && typeof o.onOpenSvg === "function") {
                o.onOpenSvg(svgEl, getMermaidTitle());
              }
            };
            if (srcBtn && stage && sourceEl) {
              srcBtn.addEventListener("click", (ev) => {
                if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
                const showingSource = !sourceEl.hidden;
                sourceEl.hidden = showingSource;
                stage.hidden = !showingSource;
                if (card.dataset) card.dataset.mermaidMode = showingSource ? "diagram" : "source";
                if (card.classList) card.classList.toggle("is-source", !showingSource);
                srcBtn.setAttribute("aria-pressed", showingSource ? "false" : "true");
                srcBtn.textContent = showingSource ? "源码" : "视图";
                srcBtn.title = showingSource ? "查看 Mermaid 源码" : "返回 Mermaid 视图";
              });
            }
            if (zoomBtn) {
              if (typeof o.onOpenSvg !== "function") {
                zoomBtn.hidden = true;
              } else {
                zoomBtn.addEventListener("click", (ev) => {
                  if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
                  openZoom();
                });
              }
            }
            if (copyBtn && sourceEl) {
              copyBtn.addEventListener("click", (ev) => {
                if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
                const codeNode = typeof sourceEl.querySelector === "function" ? sourceEl.querySelector("code") : null;
                const text = codeNode ? String(codeNode.textContent || "") : "";
                if (!text) return;
                const nav = typeof navigator !== "undefined" ? navigator : null;
                if (nav && nav.clipboard && typeof nav.clipboard.writeText === "function") {
                  nav.clipboard.writeText(text).then(() => {
                    copyBtn.textContent = "已复制";
                    if (copyBtn.classList) copyBtn.classList.add("is-done");
                    setTimeout(() => {
                      copyBtn.textContent = "复制";
                      if (copyBtn.classList) copyBtn.classList.remove("is-done");
                    }, 1400);
                  }).catch(() => {});
                }
              });
            }
            if (stage && typeof o.onOpenSvg === "function") {
              stage.addEventListener("click", (ev) => {
                if (ev && ev.target && typeof ev.target.closest === "function" && ev.target.closest("a")) return;
                openZoom();
              });
              stage.addEventListener("keydown", (ev) => {
                if (ev && (ev.key === "Enter" || ev.key === " ")) {
                  if (typeof ev.preventDefault === "function") ev.preventDefault();
                  openZoom();
                }
              });
            }
            renderMermaidCard(card, {
              onOpenSvg: o.onOpenSvg,
              onMediaLoaded: o.onMediaLoaded,
              mermaid: o.mermaid,
              themeKey: o.themeKey,
            });
          }
        }

        // 2. Wire sanitized HTML-card source toggle
        const htmlCards = mdWrap.querySelectorAll('[data-md-html-card="1"]');
        for (const card of htmlCards) {
          const stage = card.querySelector(".md-html-card-stage");
          const sourceEl = card.querySelector(".md-html-card-source");
          const srcBtn = card.querySelector('[data-html-action="source"]');
          if (srcBtn && stage && sourceEl) {
            srcBtn.addEventListener("click", (ev) => {
              if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
              const showingSource = !sourceEl.hidden;
              sourceEl.hidden = showingSource;
              stage.hidden = !showingSource;
              if (card.classList) card.classList.toggle("is-source", !showingSource);
              srcBtn.setAttribute("aria-pressed", showingSource ? "false" : "true");
              srcBtn.textContent = showingSource ? "源码" : "预览";
              srcBtn.title = showingSource ? "查看 HTML 源码" : "返回卡片预览";
            });
          }
        }

        // 3. Wire fenced code block copy buttons
        const copyBtns = mdWrap.querySelectorAll('[data-copy-code="1"]');
        for (const btn of copyBtns) {
          btn.addEventListener("click", (ev) => {
            if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
            const wrap = typeof btn.closest === "function" ? btn.closest(".md-pre-wrap") : null;
            const codeEl = wrap && typeof wrap.querySelector === "function" ? wrap.querySelector("pre.md-pre code") : null;
            const text = codeEl ? String(codeEl.textContent || "") : "";
            if (!text) return;
            const nav = typeof navigator !== "undefined" ? navigator : null;
            if (nav && nav.clipboard && typeof nav.clipboard.writeText === "function") {
              nav.clipboard.writeText(text).then(() => {
                btn.textContent = "已复制";
                if (btn.classList) btn.classList.add("is-done");
                setTimeout(() => {
                  btn.textContent = "复制";
                  if (btn.classList) btn.classList.remove("is-done");
                }, 1400);
              }).catch(() => {});
            }
          });
        }

        // 3b. Wire GFM table copy actions (TSV / Markdown)
        const tableCopyBtns = mdWrap.querySelectorAll("[data-copy-table]");
        for (const btn of tableCopyBtns) {
          btn.addEventListener("click", (ev) => {
            if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
            if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
            const mode = (btn.dataset && btn.dataset.copyTable) || (typeof btn.getAttribute === "function" ? btn.getAttribute("data-copy-table") : "") || "tsv";
            const card = typeof btn.closest === "function" ? btn.closest("[data-table-card]") : null;
            const table = card && typeof card.querySelector === "function" ? card.querySelector("table") : null;
            const { rows, aligns } = extractTableRows(table, mode);
            if (!rows.length) return;
            let payload = "";
            if (mode === "md") {
              const [head, ...bodyRows] = rows;
              const escCell = (c) => c.replace(/\|/g, "\\|");
              const sep = head.map((_, ci) => aligns[ci] || "---");
              payload = [head.map(escCell), sep, ...bodyRows.map((r) => r.map(escCell))]
                .map((r) => "| " + r.join(" | ") + " |")
                .join("\n");
            } else {
              payload = rows.map((r) => r.map((c) => c.replace(/\t/g, " ")).join("\t")).join("\n");
            }
            const nav = typeof navigator !== "undefined" ? navigator : null;
            if (nav && nav.clipboard && typeof nav.clipboard.writeText === "function") {
              nav.clipboard.writeText(payload).then(() => {
                const lbl = typeof btn.querySelector === "function" ? btn.querySelector(".md-copy-lbl") : null;
                const origText = lbl ? lbl.textContent : btn.textContent;
                const doneText = mode === "tsv" ? "已复制" : "✓";
                if (lbl) lbl.textContent = doneText;
                else btn.textContent = doneText;
                if (btn.classList) btn.classList.add("is-done");
                if (card && card.classList) card.classList.add("is-copy-done");
                setTimeout(() => {
                  if (lbl) lbl.textContent = origText;
                  else btn.textContent = origText;
                  if (btn.classList) btn.classList.remove("is-done");
                  if (card && card.classList) card.classList.remove("is-copy-done");
                }, 1400);
              }).catch(() => {});
            }
          });
        }

        // 4. Wire inline worker chip navigation (◦ name ›)
        if (typeof o.onOpenWorker === "function") {
          const workerChips = mdWrap.querySelectorAll("a.md-worker-chip[data-open-worker]");
          for (const chip of workerChips) {
            chip.addEventListener("click", (ev) => {
              if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
              if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
              const wName = (chip.dataset && chip.dataset.openWorker) || (typeof chip.getAttribute === "function" ? chip.getAttribute("data-open-worker") : "") || "";
              if (wName) o.onOpenWorker(wName, ev);
            });
          }
        }

        // 5. Wire inline citation pills ([label](#eID))
        if (typeof o.onCiteClick === "function") {
          const citePills = mdWrap.querySelectorAll("a.md-cite-pill[data-goto]");
          for (const pill of citePills) {
            pill.addEventListener("click", (ev) => {
              if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
              if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
              const eid = (pill.dataset && pill.dataset.goto) || (typeof pill.getAttribute === "function" ? pill.getAttribute("data-goto") : "") || "";
              if (eid) o.onCiteClick(eid, ev);
            });
          }
        }

        // 6. Wire inline local file links ([doc.md](file:///...))
        if (typeof o.onOpenFile === "function") {
          const fileLinks = mdWrap.querySelectorAll("a.md-file-link[data-open-file]");
          for (const link of fileLinks) {
            link.addEventListener("click", (ev) => {
              if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
              if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
              const fp = (link.dataset && link.dataset.openFile) || (typeof link.getAttribute === "function" ? link.getAttribute("data-open-file") : "") || "";
              if (fp) {
                const name = fp.split("/").pop() || fp;
                o.onOpenFile(fp, { name, isImage: isImagePath(fp), event: ev });
              }
            });
          }
        }
      }
      container.appendChild(mdWrap);
    }

    if (imgPaths.length) {
      const gallery = document.createElement("div");
      gallery.className = "md-gallery";
      for (const path of imgPaths) {
        const name = path.split("/").pop() || "图片";
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "md-thumb-btn";
        btn.title = `${name}（点击查看大图）`;
        const placeholder = document.createElement("span");
        placeholder.className = "md-thumb-loading";
        placeholder.textContent = name.slice(0, 14);
        btn.appendChild(placeholder);
        gallery.appendChild(btn);

        if (typeof o.fetchImageBlobUrl === "function") {
          o.fetchImageBlobUrl(path).then((blobUrl) => {
            if (!blobUrl) {
              placeholder.textContent = `无法加载 ${name.slice(0, 12)}`;
              return;
            }
            const img = document.createElement("img");
            img.className = "md-thumb-img";
            if (typeof o.onMediaLoaded === "function") {
              img.addEventListener("load", () => o.onMediaLoaded(), { once: true });
            }
            img.src = blobUrl;
            img.alt = name;
            btn.replaceChildren(img);
            if (typeof o.onMediaLoaded === "function") o.onMediaLoaded();
            btn.addEventListener("click", () => {
              if (typeof o.onOpenImage === "function") o.onOpenImage(blobUrl, name, path);
            });
          }).catch(() => {
            placeholder.textContent = `图片不可达`;
          });
        }
      }
      container.appendChild(gallery);
    }

    if (otherFiles.length) {
      const chips = document.createElement("div");
      chips.className = "md-file-chips";
      const canOpen = typeof o.onOpenFile === "function";
      for (const path of otherFiles) {
        const name = path.split("/").pop() || path;
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = canOpen ? "md-file-chip is-clickable" : "md-file-chip";
        if (chip.dataset) chip.dataset.filePath = path;
        if (typeof chip.setAttribute === "function") {
          chip.setAttribute("data-file-path", path);
          chip.setAttribute("aria-label", `预览附件 ${name}`);
        }
        chip.title = canOpen ? `${path}（点击预览文档）` : path;
        chip.innerHTML = `${ICON_FILE_CHIP}<span class="md-file-chip-name">${escapeHtml(name)}</span>`;
        if (canOpen) {
          chip.addEventListener("click", (ev) => {
            if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
            if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
            o.onOpenFile(path, { name, isImage: false, event: ev });
          });
        }
        chips.appendChild(chip);
      }
      container.appendChild(chips);
    }
  }

  const api = Object.freeze({
    MERMAID_SCRIPT_URL,
    escapeHtml,
    isSafeUrl,
    isImagePath,
    isMarkdownPath,
    parseLocalFileLink,
    normalizeWorkerChipStatus,
    parseTableCells,
    isTableSep,
    parseTableAlignments,
    extractTableRows,
    parseMetricsBlock,
    classifyMetricDelta,
    renderMetricsBlock,
    parseStepsBlock,
    renderStepsBlock,
    parseHtmlCardInfo,
    sanitizeHtmlCardMarkup,
    sanitizeSvgMarkup,
    sanitizeMermaidSvgMarkup,
    buildMermaidConfig,
    getCurrentThemeKey,
    renderMermaidCard,
    refreshMermaidDiagrams,
    clearMermaidCache,
    splitAttachmentBlock,
    extractImagePaths,
    extractNonImageFiles,
    renderMarkdownToHtml,
    renderMarkdownInto,
  });

  global.ColliePastureMarkdown = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);

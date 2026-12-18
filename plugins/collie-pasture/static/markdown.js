/* Safe Markdown & Attachment Renderer for Collie Pasture Popovers:
   - Strictly HTML-escapes all raw text BEFORE Markdown formatting (XSS-proof)
   - Strict URL allowlist (http://, https://, / only — blocks javascript:, data:, vbscript:, //evil)
   - Zero inline event handlers (CSP style-src/script-src 'self' compliant)
   - Supports links, bare URLs, bold, italic, strikethrough, inline code, fenced code blocks,
     lists, headings, blockquotes, GFM tables, paragraph breaks, and Collie 附件： image extraction
*/
(function (global) {
  "use strict";

  const IMG_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|bmp|avif)$/i;
  const INLINE_IMG_PATH_RE = /(?:^|[\s(（`"'：:，、,;；>])((?:~|\/)[^\s`"'()（）<>，、,;；]*\.(?:png|jpe?g|gif|webp|svg))(?=$|[\s)）`"'，。、,;；!?！？])/gim;
  const BARE_URL_RE = /(?<![A-Za-z0-9_/"'=])(https?:\/\/[^\s<>"'`　]+)/g;
  const TRAILING_PUNCT_RE = /[.,;:!?，。；：！？、）)】》」』]+$/;

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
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

  /**
   * Parse inline Markdown on ALREADY HTML-ESCAPED text.
   * Preserves inline code spans first so code tokens are never mutated by bold/link rules.
   */
  function formatInline(escapedLine) {
    const stash = [];
    const hold = (html) => `\u0002${stash.push(html) - 1}\u0002`;
    let s = String(escapedLine || "").replace(/\u0002/g, "");

    // 1. Inline code spans: `...`
    s = s.replace(/`([^`\n]+)`/g, (_, code) => hold(`<code class="md-code">${code}</code>`));

    // 2. Markdown images: ![alt](url) -> safe inline link or local image placeholder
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

    // 3. Markdown links: [label](url) — supports balanced parentheses in URLs
    s = s.replace(/\[([^\]\n]+)\]\(([^)\n]+)\)/g, (full, label, rawHref) => {
      const url = unescapeAttrUrl(rawHref.trim());
      if (!isSafeUrl(url)) return label;
      const safeLabel = formatInlineStylesOnly(label);
      return hold(`<a class="md-link" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${safeLabel}</a>`);
    });

    // 4. Bare http(s) URLs
    s = s.replace(BARE_URL_RE, (match) => {
      let clean = match;
      let suffix = "";
      const mTrail = clean.match(TRAILING_PUNCT_RE);
      if (mTrail) {
        suffix = mTrail[0];
        clean = clean.slice(0, -suffix.length);
      }
      // Trim unmatched trailing ')'
      while (clean.endsWith(")") && (clean.split("(").length - 1) < (clean.split(")").length - 1)) {
        suffix = ")" + suffix;
        clean = clean.slice(0, -1);
      }
      const rawUrl = unescapeAttrUrl(clean);
      if (!isSafeUrl(rawUrl)) return match;
      return hold(`<a class="md-link" href="${escapeHtml(rawUrl)}" target="_blank" rel="noopener noreferrer">${clean}</a>`) + suffix;
    });

    // 5. Bold, strikethrough, italic
    s = formatInlineStylesOnly(s);

    // Restore placeholders
    while (s.includes("\u0002")) {
      s = s.replace(/\u0002(\d+)\u0002/g, (_, idx) => stash[Number(idx)] ?? "");
    }
    return s;
  }

  function formatInlineStylesOnly(s) {
    return String(s || "")
      .replace(/\*\*([^*\n]+?)\*\*/g, "<strong>$1</strong>")
      .replace(/__([^_\n]+?)__/g, "<strong>$1</strong>")
      .replace(/~~([^~\n]+?)~~/g, "<del>$1</del>")
      .replace(/(^|[^\w*])\*([^*\n]+?)\*(?!\*)/g, "$1<em>$2</em>");
  }

  function parseTableCells(line) {
    let trimmed = line.trim();
    if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
    if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
    return trimmed.split("|").map((c) => c.trim());
  }

  function isTableSep(line) {
    const trimmed = line.trim();
    if (!trimmed.includes("|") && !trimmed.includes("-")) return false;
    const cells = parseTableCells(trimmed);
    return cells.length >= 2 && cells.every((c) => /^:?-{3,}:?$/.test(c));
  }

  /**
   * Render raw untrusted Markdown string into strictly sanitized HTML.
   * All HTML tags are escaped first; only safe Markdown structures & allowlisted URLs become elements.
   */
  function renderMarkdownToHtml(rawText) {
    const normalized = String(rawText ?? "").replace(/\r\n?/g, "\n");
    if (!normalized.trim()) return "";

    // Extract fenced code blocks first so inner lines are untouched by block/inline parsers
    const codeBlocks = [];
    const withTokens = normalized.replace(/```([A-Za-z0-9_+-]*)[ \t]*\n([\s\S]*?)```/g, (_, lang, code) => {
      const idx = codeBlocks.length;
      const safeLang = lang ? `<div class="md-code-lang">${escapeHtml(lang)}</div>` : "";
      const cleanCode = code.endsWith("\n") ? code.slice(0, -1) : code;
      codeBlocks.push(`<div class="md-pre-wrap">${safeLang}<pre class="md-pre"><code>${escapeHtml(cleanCode)}</code></pre></div>`);
      return `\n\n\u0003CODEBLOCK_${idx}\u0003\n\n`;
    });

    const lines = withTokens.split("\n");
    const out = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();

      if (!trimmed) {
        i++;
        continue;
      }

      // Code block placeholder
      const cbMatch = trimmed.match(/^\u0003CODEBLOCK_(\d+)\u0003$/);
      if (cbMatch) {
        out.push(codeBlocks[Number(cbMatch[1])] || "");
        i++;
        continue;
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
        out.push(`<h${level} class="md-h md-h${hMatch[1].length}">${formatInline(escapeHtml(hMatch[2]))}</h${level}>`);
        i++;
        continue;
      }

      // Blockquote (> ...)
      if (/^>\s?/.test(trimmed)) {
        const qLines = [];
        while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
          qLines.push(lines[i].trim().replace(/^>\s?/, ""));
          i++;
        }
        const firstCallout = qLines[0].match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i);
        let calloutCls = "";
        let calloutHead = "";
        if (firstCallout) {
          const kind = firstCallout[1].toUpperCase();
          calloutCls = ` md-quote-${kind.toLowerCase()}`;
          calloutHead = `<div class="md-quote-tag">${escapeHtml(kind)}</div>`;
          qLines[0] = firstCallout[2] || "";
        }
        const qBody = qLines.filter((l, idx) => idx > 0 || l).map((l) => formatInline(escapeHtml(l))).join("<br>");
        out.push(`<blockquote class="md-quote${calloutCls}">${calloutHead}${qBody}</blockquote>`);
        continue;
      }

      // GFM Table (header row + separator row)
      if (line.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
        const headers = parseTableCells(line);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
          rows.push(parseTableCells(lines[i]));
          i++;
        }
        const ths = headers.map((c) => `<th>${formatInline(escapeHtml(c))}</th>`).join("");
        const trs = rows
          .map((row) => {
            const tds = headers.map((_, ci) => `<td>${formatInline(escapeHtml(row[ci] ?? ""))}</td>`).join("");
            return `<tr>${tds}</tr>`;
          })
          .join("");
        out.push(`<div class="md-table-wrap"><table class="md-table"><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table></div>`);
        continue;
      }

      // Unordered list (- / * / +)
      if (/^[-*+]\s+/.test(trimmed)) {
        const items = [];
        while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
          const rawItem = lines[i].trim().replace(/^[-*+]\s+/, "");
          const chk = rawItem.match(/^\[( |x|X|~|!)\]\s+(.*)$/);
          if (chk) {
            const mark = chk[1].toLowerCase() === "x" ? "✓" : chk[1] === "~" ? "…" : chk[1] === "!" ? "!" : "○";
            items.push(`<li class="md-task"><span class="md-task-mark">${mark}</span><span>${formatInline(escapeHtml(chk[2]))}</span></li>`);
          } else {
            items.push(`<li>${formatInline(escapeHtml(rawItem))}</li>`);
          }
          i++;
        }
        out.push(`<ul class="md-list">${items.join("")}</ul>`);
        continue;
      }

      // Ordered list (1. ...)
      if (/^\d+\.\s+/.test(trimmed)) {
        const items = [];
        while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
          const rawItem = lines[i].trim().replace(/^\d+\.\s+/, "");
          items.push(`<li>${formatInline(escapeHtml(rawItem))}</li>`);
          i++;
        }
        out.push(`<ol class="md-list md-ol">${items.join("")}</ol>`);
        continue;
      }

      // Paragraph (accumulate consecutive non-block lines)
      const pLines = [];
      while (i < lines.length) {
        const cur = lines[i];
        const ct = cur.trim();
        if (!ct) break;
        if (/^\u0003CODEBLOCK_\d+\u0003$/.test(ct)) break;
        if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(ct)) break;
        if (/^#{1,6}\s+/.test(ct)) break;
        if (/^>\s?/.test(ct)) break;
        if (/^[-*+]\s+/.test(ct) || /^\d+\.\s+/.test(ct)) break;
        if (cur.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) break;
        pLines.push(formatInline(escapeHtml(cur)));
        i++;
      }
      if (pLines.length) {
        out.push(`<p class="md-p">${pLines.join("<br>")}</p>`);
      }
    }

    return out.join("");
  }

  /**
   * Render Markdown + Collie attachments into a DOM container, lazily loading local images via fetchImageBlobUrl
   * and wiring click-to-preview lightbox without any inline event handlers.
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
      mdWrap.innerHTML = renderMarkdownToHtml(body);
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
      for (const path of otherFiles) {
        const chip = document.createElement("span");
        chip.className = "md-file-chip";
        chip.textContent = path.split("/").pop() || path;
        chip.title = path;
        chips.appendChild(chip);
      }
      container.appendChild(chips);
    }
  }

  const api = Object.freeze({
    escapeHtml,
    isSafeUrl,
    isImagePath,
    splitAttachmentBlock,
    extractImagePaths,
    extractNonImageFiles,
    renderMarkdownToHtml,
    renderMarkdownInto,
  });

  global.ColliePastureMarkdown = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);

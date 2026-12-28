(function () {
  "use strict";

  const SHORTCUT_CONFIG_SCHEMA = "collie_shortcuts_v1";
  const SHORTCUT_DOWNLOAD_URL = "./shortcut/collie-send.shortcut";
  const SHORTCUT_FILENAME = "collie-send.shortcut";
  const IMAGE_SHORTCUT_DOWNLOAD_URL = "./shortcut/collie-share-image.shortcut";
  const IMAGE_SHORTCUT_FILENAME = "collie-share-image.shortcut";
  const HEALTH_SHORTCUT_DOWNLOAD_URL = "./shortcut/collie-health.shortcut";
  const HEALTH_SHORTCUT_FILENAME = "collie-health.shortcut";
  const SCREENSHOT_SHORTCUT_DOWNLOAD_URL = "./shortcut/collie-screenshot.shortcut";
  const SCREENSHOT_SHORTCUT_FILENAME = "collie-screenshot.shortcut";
  const ICLOUD_URL_RE = /^https:\/\/(?:www\.)?icloud\.com\/shortcuts\/[A-Za-z0-9_-]{8,128}$/;

  const state = {
    data: null,
    netMode: "public",
    customUrl: null,
    hubToken: "",
    netModeInitialized: false,
    tokenVisible: false,
    toastTimer: null,
    editingIcloud: {},
  };

  const $ = (id) => document.getElementById(id);

  function isValidIcloudUrl(raw) {
    const val = (raw || "").trim().replace(/\/+$/, "");
    return ICLOUD_URL_RE.test(val);
  }

  function showToast(msg, isError) {
    const el = $("toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.toggle("is-error", !!isError);
    el.hidden = false;
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      el.hidden = true;
    }, 3200);
  }

  function flashCopiedButton(btn, label) {
    if (!btn) return;
    const orig = btn.dataset.origLabel || btn.textContent;
    btn.dataset.origLabel = orig;
    btn.textContent = label || "已复制 ✓";
    btn.classList.add("is-copied");
    if (btn._copyTimer) clearTimeout(btn._copyTimer);
    btn._copyTimer = setTimeout(() => {
      btn.textContent = orig;
      btn.classList.remove("is-copied");
    }, 1800);
  }

  function fallbackCopyText(text) {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.top = "0";
    ta.style.left = "0";
    ta.style.width = "2em";
    ta.style.height = "2em";
    ta.style.opacity = "0";
    ta.style.fontSize = "16px";
    document.body.appendChild(ta);
    let ok = false;
    try {
      // iOS Safari / WKWebView ignores programmatic selection on readonly textareas
      ta.contentEditable = "true";
      ta.readOnly = false;
      ta.focus();
      const range = document.createRange();
      range.selectNodeContents(ta);
      const sel = window.getSelection();
      if (sel) {
        sel.removeAllRanges();
        sel.addRange(range);
      }
      ta.setSelectionRange(0, text.length);
      ok = Boolean(document.execCommand("copy"));
    } catch (_) {
      ok = false;
    } finally {
      document.body.removeChild(ta);
    }
    return ok;
  }

  async function copyText(text, label, btn, buttonLabel) {
    if (!text) {
      showToast("暂无可复制的内容", true);
      return false;
    }
    let copied = false;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        copied = true;
      } catch (_) {
        copied = false;
      }
    }
    if (!copied) {
      copied = fallbackCopyText(text);
    }
    if (!copied) {
      showToast("复制失败，请检查浏览器剪贴板权限或手动复制", true);
      return false;
    }
    flashCopiedButton(btn, buttonLabel);
    if (label) showToast(`已复制：${label} ✓`);
    return true;
  }

  function formatUptime(sec) {
    const s = Math.max(0, Number(sec) || 0);
    if (s < 60) return `${s} 秒`;
    if (s < 3600) return `${Math.floor(s / 60)} 分 ${s % 60} 秒`;
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return `${h} 小时 ${m} 分`;
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n <= 0) return "";
    if (n < 1024) return `${n} B`;
    return `${(n / 1024).toFixed(1)} KB`;
  }

  function buildEndpoints(data) {
    const proxyPath = (data && data.proxy_path) || "/plugins/collie-shortcuts/api/send";
    const origin = (window.location && window.location.origin) || "";
    const isHttpsOrigin = origin.startsWith("https://");
    const isHttpOrigin = origin.startsWith("http://");

    const publicBase = (data && data.public_url) || (isHttpsOrigin ? origin : "");
    const lanBase = (data && data.lan_url) || (isHttpOrigin ? origin : "");

    const publicEndpoint = publicBase
      ? publicBase.replace(/\/$/, "") + proxyPath
      : (origin ? origin.replace(/\/$/, "") + proxyPath : proxyPath);
    const lanEndpoint = lanBase
      ? lanBase.replace(/\/$/, "") + proxyPath
      : `http://127.0.0.1:${(data && data.hub_port) || 7788}${proxyPath}`;

    return {
      publicEndpoint,
      lanEndpoint,
      hasPublic: Boolean(publicBase),
      hasLan: Boolean(lanBase),
    };
  }

  function currentInstallUrl() {
    if (state.customUrl !== null) {
      return state.customUrl.trim();
    }
    const { publicEndpoint, lanEndpoint } = buildEndpoints(state.data || {});
    return state.netMode === "lan" ? lanEndpoint : publicEndpoint;
  }

  function deriveBaseUrl(endpointUrl) {
    const raw = (endpointUrl || "").trim();
    if (!raw) return "";
    try {
      return new URL(raw).origin;
    } catch (_) {
      return raw.replace(/\/plugins\/collie-shortcuts\/api\/send\/?$/i, "").replace(/\/+$/, "");
    }
  }

  function formatHubBearer(raw) {
    const val = (raw || "").trim();
    if (!val) return "";
    if (/^Bearer\s+/i.test(val)) {
      const tok = val.replace(/^Bearer\s+/i, "").trim();
      return tok ? `Bearer ${tok}` : "";
    }
    return `Bearer ${val}`;
  }

  function maskHubBearer(bearer) {
    if (!bearer) return "Bearer <请先在上方填入 Token>";
    const tok = bearer.replace(/^Bearer\s+/i, "").trim();
    if (tok.length <= 8) return "Bearer ••••••••";
    return `Bearer ${tok.slice(0, 4)}••••••${tok.slice(-4)}`;
  }

  /**
   * Build the exact JSON config consumed by `collie-send.shortcut`
   * (generated by scripts/generate_shortcut.py):
   *   - Must contain marker "collie_shortcuts_v1"
   *   - Keys read via Get Dictionary Value: "url", "base_url", "authorization", "shortcuts_token"
   */
  function buildShortcutConfigObject() {
    const data = state.data || {};
    const endpointUrl = currentInstallUrl();
    return {
      schema: SHORTCUT_CONFIG_SCHEMA,
      url: endpointUrl,
      base_url: deriveBaseUrl(endpointUrl),
      authorization: formatHubBearer(state.hubToken),
      shortcuts_token: (data.token_value || "").trim(),
    };
  }

  function validateShortcutConfig(cfg) {
    if (!cfg.url || !/^https?:\/\/\S+$/i.test(cfg.url)) {
      return "请先确认接口地址有效（需以 http:// 或 https:// 开头）";
    }
    if (!cfg.authorization) {
      return "请先在上方输入框粘贴 Collie 鉴权 Token（可撤销设备 Token 或 Hub Token）";
    }
    if (!cfg.shortcuts_token) {
      return "未读取到插件独立 Token，请先刷新页面";
    }
    return "";
  }

  function triggerShortcutDownload(url, filename) {
    const a = document.createElement("a");
    a.href = url || SHORTCUT_DOWNLOAD_URL;
    a.download = filename || SHORTCUT_FILENAME;
    a.rel = "noopener";
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }

  async function handleOneClickDownload(ev, url, filename, label) {
    const btn = ev.currentTarget;
    const cfg = buildShortcutConfigObject();
    const errMsg = validateShortcutConfig(cfg);
    if (errMsg) {
      showToast(errMsg, true);
      return;
    }
    const payload = JSON.stringify(cfg, null, 2);
    const copied = await copyText(payload, "", btn, "已复制配置，正在下载…");
    if (!copied) {
      return;
    }
    showToast(`配置已复制，正在下载「${label}」…`);
    setTimeout(() => {
      triggerShortcutDownload(url, filename);
    }, 150);
  }

  function handleOneClickInstall(ev) {
    return handleOneClickDownload(ev, SHORTCUT_DOWNLOAD_URL, SHORTCUT_FILENAME, "发给 Collie");
  }

  function handleOneClickInstallImage(ev) {
    return handleOneClickDownload(ev, IMAGE_SHORTCUT_DOWNLOAD_URL, IMAGE_SHORTCUT_FILENAME, "发图给 Collie");
  }

  function handleOneClickInstallHealth(ev) {
    return handleOneClickDownload(ev, HEALTH_SHORTCUT_DOWNLOAD_URL, HEALTH_SHORTCUT_FILENAME, "同步健康给 Collie");
  }

  function handleOneClickInstallScreenshot() {
    showToast("正在下载「截屏发给 Collie」…（将直接复用已保存的 iCloud 配置）");
    triggerShortcutDownload(SCREENSHOT_SHORTCUT_DOWNLOAD_URL, SCREENSHOT_SHORTCUT_FILENAME);
  }

  async function handleCopyConfigOnly(ev) {
    const btn = ev.currentTarget;
    const cfg = buildShortcutConfigObject();
    const errMsg = validateShortcutConfig(cfg);
    if (errMsg) {
      showToast(errMsg, true);
      return;
    }
    const payload = JSON.stringify(cfg, null, 2);
    const copied = await copyText(payload, "", btn, "配置已复制 ✓");
    if (copied) {
      showToast("配置已复制 ✓，运行一次「发给 Collie」即可自动更新并清空剪贴板");
    }
  }

  function makeCopyButton(value, label, extraClass) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `btn ${extraClass || "btn-xs"} copy-btn`;
    btn.textContent = "复制";
    btn.addEventListener("click", () => copyText(value, label, btn));
    return btn;
  }

  function makeInlineCopyChip(value, label) {
    const wrap = document.createElement("span");
    wrap.className = "inline-copy-chip";
    const code = document.createElement("code");
    code.textContent = value;
    wrap.appendChild(code);
    wrap.appendChild(makeCopyButton(value, label, "btn-xs"));
    return wrap;
  }

  function renderHero() {
    const data = state.data || {};
    const urlInput = $("install-url-input");
    const urlHint = $("install-url-hint");
    const fileMeta = $("shortcut-file-meta");
    const signedPill = $("shortcut-signed-pill");
    const installBtn = $("btn-oneclick-install");

    document.querySelectorAll(".net-btn").forEach((btn) => {
      btn.classList.toggle("is-active", state.customUrl === null && btn.getAttribute("data-net") === state.netMode);
    });

    const activeUrl = currentInstallUrl();
    if (urlInput && document.activeElement !== urlInput) {
      urlInput.value = activeUrl;
    }

    if (urlHint) {
      if (state.customUrl !== null) {
        urlHint.textContent = "当前使用自定义地址（点右上角公网/局域网可重置）";
      } else if (state.netMode === "lan") {
        urlHint.textContent = "已识别局域网地址，支持直接微调";
      } else {
        urlHint.textContent = "已自动识别公网地址，支持直接微调";
      }
    }

    if (data.shortcut_available === false) {
      if (signedPill) {
        signedPill.textContent = "未找到签名文件";
        signedPill.classList.remove("is-ready");
      }
      if (installBtn) installBtn.disabled = true;
      if (fileMeta) fileMeta.textContent = "缺少 collie-send.shortcut";
    } else {
      if (signedPill) {
        signedPill.textContent = "Apple 已签名 · 0 手填";
        signedPill.classList.add("is-ready");
      }
      if (installBtn) installBtn.disabled = false;
      if (fileMeta) {
        const s = formatBytes(data.shortcut_size);
        fileMeta.textContent = s ? `${SHORTCUT_FILENAME} · ${s}` : SHORTCUT_FILENAME;
      }
    }

    const healthPill = $("health-shortcut-signed-pill");
    const healthBtn = $("btn-oneclick-install-health");
    const healthMeta = $("health-shortcut-file-meta");
    if (data.health_shortcut_available === false) {
      if (healthPill) {
        healthPill.textContent = "待签名发布";
        healthPill.classList.remove("is-ready");
      }
      if (healthBtn) healthBtn.disabled = true;
      if (healthMeta) healthMeta.textContent = "待放置签名版 collie-health.shortcut";
    } else {
      if (healthPill) {
        healthPill.textContent = "Apple 已签名 · 免重配";
        healthPill.classList.add("is-ready");
      }
      if (healthBtn) healthBtn.disabled = false;
      if (healthMeta) {
        const hs = formatBytes(data.health_shortcut_size);
        healthMeta.textContent = hs ? `${HEALTH_SHORTCUT_FILENAME} · ${hs}` : HEALTH_SHORTCUT_FILENAME;
      }
    }

    const shotPill = $("screenshot-shortcut-signed-pill");
    const shotBtn = $("btn-oneclick-install-screenshot");
    const shotMeta = $("screenshot-shortcut-file-meta");
    if (data.screenshot_shortcut_available === false) {
      if (shotPill) {
        shotPill.textContent = "待签名发布";
        shotPill.classList.remove("is-ready");
      }
      if (shotBtn) shotBtn.disabled = true;
      if (shotMeta) shotMeta.textContent = "待放置签名版 collie-screenshot.shortcut";
    } else {
      if (shotPill) {
        shotPill.textContent = "Apple 已签名 · 免重配";
        shotPill.classList.add("is-ready");
      }
      if (shotBtn) shotBtn.disabled = false;
      if (shotMeta) {
        const ss = formatBytes(data.screenshot_shortcut_size);
        shotMeta.textContent = ss ? `${SCREENSHOT_SHORTCUT_FILENAME} · ${ss}` : SCREENSHOT_SHORTCUT_FILENAME;
      }
    }
  }

  function renderWizard() {
    const data = state.data || {};
    const timeoutVal = String(data.default_timeout || 45);

    $("wizard-url").textContent = currentInstallUrl();
    $("wizard-hub-bearer").textContent = maskHubBearer(formatHubBearer(state.hubToken));
    $("wizard-plugin-token").textContent = data.token_masked || "••••••••••••";

    const step1Title = $("step1-title");
    const step1Body = $("step1-body");
    const bodyTypeLabel = $("body-type-label");
    const bodyTypeHint = $("body-type-hint");
    const bodyFieldsEl = $("wizard-body-fields");
    const step3Title = $("step3-title");
    const step3Body = $("step3-body");

    step1Body.innerHTML = "";
    bodyFieldsEl.innerHTML = "";
    step3Body.innerHTML = "";

    step1Title.textContent = "新建快捷指令并添加「听写文本」";
    const ol = document.createElement("ol");
    ol.className = "step-list";
    const li1 = document.createElement("li");
    li1.innerHTML = "打开 iPhone <strong>「快捷指令」</strong> App，点右上角 <strong>「+」</strong> 新建，顶部名称改为：";
    li1.appendChild(makeInlineCopyChip("问 Collie", "快捷指令名称"));
    const li2 = document.createElement("li");
    li2.innerHTML = "搜索并添加动作 <strong>「听写文本」</strong>（唤起 Siri 说话后自动转文字）。";
    ol.append(li1, li2);
    step1Body.appendChild(ol);

    bodyTypeLabel.textContent = "请求体：选择「JSON」";
    bodyTypeHint.textContent = "点「添加新字段」添加以下 3 行";
    const fields = [
      { type: "文本", key: "text", valDesc: "选变量「听写文本」", copyVal: "" },
      { type: "布尔值", key: "wait", valDesc: "选 是（True），同步等待 Collie 回复", copyVal: "" },
      { type: "数字", key: "timeout", valDesc: `填 ${timeoutVal}（等待秒数，上限 60）`, copyVal: timeoutVal },
    ];

    step3Title.textContent = "读取 display_reply 并让 Siri 朗读";
    const ol3 = document.createElement("ol");
    ol3.className = "step-list";
    const s3a = document.createElement("li");
    s3a.textContent = "搜索并添加「获取词典值」：操作选「值」，键填 ";
    s3a.appendChild(makeInlineCopyChip("display_reply", "键名 display_reply"));
    s3a.append("（已自动去除 Markdown 符号，朗读更自然），词典选上一步的「URL 内容」。");
    const s3b = document.createElement("li");
    s3b.innerHTML = "再添加 <strong>「朗读文本」</strong>，朗读上一步的 <strong>「词典值」</strong>。";
    const s3c = document.createElement("li");
    s3c.innerHTML = "点 <strong>「完成」</strong> 后直接喊 <strong>「嘿 Siri，问 Collie」</strong> 即可免提语音问答。";
    ol3.append(s3a, s3b, s3c);
    step3Body.appendChild(ol3);

    for (const f of fields) {
      const row = document.createElement("div");
      row.className = "body-field-row";

      const typeTag = document.createElement("span");
      typeTag.className = "type-tag";
      typeTag.textContent = f.type;

      const keyBox = document.createElement("span");
      keyBox.className = "field-key-box";
      const keyCode = document.createElement("code");
      keyCode.textContent = f.key;
      keyBox.append(keyCode, makeCopyButton(f.key, `键名 ${f.key}`));

      const valBox = document.createElement("span");
      valBox.className = "field-val-box";
      const valText = document.createElement("span");
      valText.textContent = f.valDesc;
      valBox.appendChild(valText);
      if (f.copyVal) {
        valBox.appendChild(makeCopyButton(f.copyVal, `值 ${f.copyVal}`));
      }

      row.append(typeTag, keyBox, valBox);
      bodyFieldsEl.appendChild(row);
    }
  }

  function renderIcloudCards(data) {
    const links = (data && data.icloud_links) || {};
    let configuredCount = 0;
    document.querySelectorAll(".install-item[data-icloud-key]").forEach((card) => {
      const key = card.getAttribute("data-icloud-key");
      const savedUrl = (links[key] || "").trim();
      if (savedUrl) configuredCount += 1;
      const isEditing = !!state.editingIcloud[key];
      const pill = card.querySelector('[data-role="pill"]');
      const configuredEl = card.querySelector('[data-role="configured"]');
      const editorEl = card.querySelector('[data-role="editor"]');
      const inputEl = card.querySelector('[data-role="input"]');
      const cancelBtn = card.querySelector('[data-action="cancel"]');

      if (savedUrl) {
        pill.textContent = "已配置";
        pill.classList.add("is-ready");
      } else {
        pill.textContent = "未配置";
        pill.classList.remove("is-ready");
      }

      if (savedUrl && !isEditing) {
        configuredEl.hidden = false;
        editorEl.hidden = true;
      } else {
        configuredEl.hidden = true;
        editorEl.hidden = false;
        if (document.activeElement !== inputEl) {
          inputEl.value = savedUrl;
        }
        cancelBtn.hidden = !savedUrl;
      }
    });
    const meta = $("fold-icloud-meta");
    if (meta) {
      meta.textContent = configuredCount > 0 ? `已配置 ${configuredCount}/3` : "可选";
    }
  }

  function renderRecent(list) {
    const tbody = $("recent-tbody");
    const countMeta = $("fold-recent-meta");
    const items = Array.isArray(list) ? list : [];
    if (countMeta) countMeta.textContent = `${items.length} 条`;

    tbody.innerHTML = "";
    if (items.length === 0) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 6;
      td.className = "empty-cell";
      td.textContent = "暂无投递记录，可点上方「一键测试连通」验证。";
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }

    const modeMap = {
      async: "异步秒回",
      sync: "同步等待",
      dry_run: "干跑测试",
      health: "健康同步",
      health_dry_run: "健康干跑",
      error: "请求错误",
    };
    const statusMap = { ok: "成功", timeout: "等待超时", degraded: "降级", invalid_request: "参数无效", hub_error: "Hub 异常" };

    for (const item of items) {
      const tr = document.createElement("tr");
      const cells = [
        item.at || "—",
        modeMap[item.mode] || item.mode || "—",
        statusMap[item.status] || item.status || "—",
        `${item.text_len ?? 0} 字`,
        item.has_attachment ? "有附件" : "无",
        item.topic || "默认",
      ];
      for (const text of cells) {
        const td = document.createElement("td");
        td.textContent = text;
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
  }

  function renderToken() {
    const data = state.data;
    if (!data) return;
    $("token-display").textContent = state.tokenVisible
      ? (data.token_value || "(未配置)")
      : (data.token_masked || "••••••••••••");
    $("btn-toggle-token").textContent = state.tokenVisible ? "隐藏明文" : "显示明文";
  }

  function renderState(data) {
    state.data = data;
    if (!state.netModeInitialized) {
      const eps = buildEndpoints(data);
      const origin = (window.location && window.location.origin) || "";
      if (!eps.hasPublic && origin.startsWith("http://")) {
        state.netMode = "lan";
      } else {
        state.netMode = "public";
      }
      state.netModeInitialized = true;
    }

    const badge = $("status-badge");
    if (data.hub_connected) {
      badge.textContent = "运行中";
      badge.className = "badge badge-ok";
    } else {
      badge.textContent = "Hub 未连通";
      badge.className = "badge badge-warn";
    }
    $("meta-version").textContent = `v${data.version || "0.9.5"}`;
    $("stat-hub").textContent = data.hub_connected ? "已连通" : "异常";
    $("stat-uptime").textContent = formatUptime(data.uptime_sec);
    $("stat-limit").textContent = `${data.max_upload_mb || 20} MB`;

    renderHero();
    renderWizard();
    renderToken();
    renderIcloudCards(data);
    renderRecent(data.recent);
  }

  async function apiCall(path, method, body) {
    const opts = {
      method: method || "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: {
        Accept: "application/json",
        "X-Requested-With": "collie-shortcuts-ui",
      },
    };
    if (body !== undefined) {
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(path, opts);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  async function refreshState() {
    try {
      const data = await apiCall("./api/ui/state", "GET");
      renderState(data);
    } catch (err) {
      const badge = $("status-badge");
      badge.textContent = "加载失败";
      badge.className = "badge badge-err";
      showToast(err.message || "状态加载失败", true);
    }
  }

  async function runDryRun() {
    const btn = $("btn-dry-run");
    btn.disabled = true;
    try {
      const res = await apiCall("./api/ui/test", "POST", {});
      $("dry-run-panel").hidden = false;
      $("dry-run-output").textContent = JSON.stringify(
        {
          ok: res.ok,
          mode: res.mode,
          token_ready: res.token_ready,
          hub_connected: res.hub_connected,
          message: res.message,
        },
        null,
        2
      );
      if (Array.isArray(res.recent)) {
        renderRecent(res.recent);
      }
      showToast(res.message || "连通性测试完成", !res.ok);
    } catch (err) {
      showToast(`测试失败：${err.message}`, true);
    } finally {
      btn.disabled = false;
    }
  }

  async function rotateToken() {
    if (!window.confirm("确认轮换快捷指令 Token？轮换后旧 Token 将立即失效，需点「仅复制配置」再运行一次快捷指令更新。")) {
      return;
    }
    const btn = $("btn-rotate-token");
    btn.disabled = true;
    try {
      const res = await apiCall("./api/ui/rotate-token", "POST", {});
      if (state.data) {
        state.data.token_masked = res.token_masked;
        state.data.token_value = res.token_value;
        renderToken();
        renderWizard();
      }
      showToast(res.message || "Token 已轮换");
    } catch (err) {
      showToast(`轮换失败：${err.message}`, true);
    } finally {
      btn.disabled = false;
    }
  }

  async function saveIcloudLink(key, rawUrl) {
    const cleaned = (rawUrl || "").trim();
    if (cleaned && !isValidIcloudUrl(cleaned)) {
      showToast("仅允许 https://www.icloud.com/shortcuts/... 或 https://icloud.com/shortcuts/... 链接", true);
      return false;
    }
    try {
      const res = await apiCall("./api/ui/icloud-links", "POST", { [key]: cleaned });
      if (state.data) {
        state.data.icloud_links = res.icloud_links || state.data.icloud_links || {};
      }
      state.editingIcloud[key] = false;
      renderIcloudCards(state.data);
      showToast(cleaned ? "iCloud 快捷指令链接已保存" : "已清空该模板的 iCloud 链接");
      return true;
    } catch (err) {
      showToast(`保存失败：${err.message}`, true);
      return false;
    }
  }

  async function installWithCopiedParams(key) {
    const links = (state.data && state.data.icloud_links) || {};
    const targetUrl = (links[key] || "").trim();
    if (!isValidIcloudUrl(targetUrl)) {
      showToast("该模板尚未配置有效的 iCloud 快捷指令链接", true);
      return;
    }
    const paramsText = JSON.stringify(buildShortcutConfigObject(), null, 2);
    await copyText(paramsText, "配置 JSON，正在打开 iCloud 快捷指令…");
    setTimeout(() => {
      const win = window.open(targetUrl, "_blank", "noopener,noreferrer");
      if (!win) {
        window.location.assign(targetUrl);
      }
    }, 180);
  }

  function bindEvents() {
    $("btn-refresh").addEventListener("click", refreshState);
    $("btn-oneclick-install").addEventListener("click", handleOneClickInstall);
    const installImgBtn = $("btn-oneclick-install-image");
    if (installImgBtn) {
      installImgBtn.addEventListener("click", handleOneClickInstallImage);
    }
    const installHealthBtn = $("btn-oneclick-install-health");
    if (installHealthBtn) {
      installHealthBtn.addEventListener("click", handleOneClickInstallHealth);
    }
    const installShotBtn = $("btn-oneclick-install-screenshot");
    if (installShotBtn) {
      installShotBtn.addEventListener("click", handleOneClickInstallScreenshot);
    }
    $("btn-copy-config-only").addEventListener("click", handleCopyConfigOnly);
    $("btn-dry-run").addEventListener("click", runDryRun);
    $("btn-rotate-token").addEventListener("click", rotateToken);

    const urlInput = $("install-url-input");
    if (urlInput) {
      urlInput.addEventListener("input", () => {
        state.customUrl = urlInput.value;
        renderHero();
        renderWizard();
      });
    }

    const hubTokenInput = $("hub-token-input");
    if (hubTokenInput) {
      hubTokenInput.addEventListener("input", () => {
        state.hubToken = hubTokenInput.value;
        renderWizard();
      });
    }

    document.querySelectorAll(".net-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.netMode = btn.getAttribute("data-net") || "public";
        state.customUrl = null;
        renderHero();
        renderWizard();
      });
    });

    $("btn-copy-wizard-url").addEventListener("click", (ev) => {
      copyText(currentInstallUrl(), "接口 URL", ev.currentTarget);
    });

    $("btn-copy-hub-bearer").addEventListener("click", (ev) => {
      const val = formatHubBearer(state.hubToken);
      if (!val) {
        showToast("请先在上方输入框粘贴 Collie 鉴权 Token", true);
        return;
      }
      copyText(val, "Authorization 值", ev.currentTarget);
    });

    $("btn-copy-plugin-token").addEventListener("click", (ev) => {
      const tok = state.data && state.data.token_value;
      copyText(tok, "X-Shortcuts-Token 值", ev.currentTarget);
    });

    document.querySelectorAll("[data-copy-static]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const val = btn.getAttribute("data-copy-static") || "";
        copyText(val, val, btn);
      });
    });

    $("btn-toggle-token").addEventListener("click", () => {
      state.tokenVisible = !state.tokenVisible;
      renderToken();
    });

    $("btn-copy-token-adv").addEventListener("click", (ev) => {
      const tok = state.data && state.data.token_value;
      copyText(tok, "插件 Token", ev.currentTarget);
    });

    $("btn-quick-copy-url").addEventListener("click", (ev) => {
      copyText(currentInstallUrl(), "接口 URL", ev.currentTarget);
    });

    $("btn-quick-copy-token").addEventListener("click", (ev) => {
      const tok = state.data && state.data.token_value;
      copyText(tok, "插件 Token", ev.currentTarget);
    });

    $("btn-quick-copy-params").addEventListener("click", (ev) => {
      const cfg = buildShortcutConfigObject();
      const errMsg = validateShortcutConfig(cfg);
      if (errMsg) {
        showToast(errMsg, true);
        return;
      }
      copyText(JSON.stringify(cfg, null, 2), "快捷指令配置 JSON", ev.currentTarget);
    });

    document.querySelectorAll(".install-item[data-icloud-key]").forEach((card) => {
      const key = card.getAttribute("data-icloud-key");
      const inputEl = card.querySelector('[data-role="input"]');
      card.querySelector('[data-action="install"]').addEventListener("click", () => {
        installWithCopiedParams(key);
      });
      card.querySelector('[data-action="edit"]').addEventListener("click", () => {
        state.editingIcloud[key] = true;
        renderIcloudCards(state.data);
        inputEl.focus();
      });
      card.querySelector('[data-action="cancel"]').addEventListener("click", () => {
        state.editingIcloud[key] = false;
        renderIcloudCards(state.data);
      });
      card.querySelector('[data-action="clear"]').addEventListener("click", () => {
        saveIcloudLink(key, "");
      });
      card.querySelector('[data-action="save"]').addEventListener("click", () => {
        saveIcloudLink(key, inputEl.value);
      });
    });
  }

  document.addEventListener("DOMContentLoaded", () => {
    bindEvents();
    renderHero();
    renderWizard();
    refreshState();
  });
})();

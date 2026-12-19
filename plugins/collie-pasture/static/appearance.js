/* Apply Collie native theme, coat, font, text size and built-in/external skin before first paint. */
"use strict";
(() => {
  const root = document.documentElement;
  const proxied = location.pathname.startsWith("/plugins/");
  const isEmbedded = window.self !== window.top || new URLSearchParams(location.search).get("embed") === "1";
  if (isEmbedded) root.setAttribute("data-embed", "1");
  else root.removeAttribute("data-embed");

  const coats = {
    "border-collie": ["#ffffff", "#111113"],
    shiba: ["#faf4e8", "#1c1713"],
    husky: ["#f4f7fa", "#11161d"],
    "russian-blue": ["#f3f6f6", "#111616"],
    ragdoll: ["#f8f7fb", "#14131b"],
    "black-cat": ["#f7f7f8", "#0d0d0f"],
  };
  const themes = ["system", "light", "dark"];
  const fonts = ["sans", "serif", "mono"];
  const sizes = ["small", "normal", "large"];
  const SKIN_STORAGE_KEY = "collie.pasture.skin";
  const KNOWN_SKINS_KEY = "collie.pasture.knownSkins";
  const SKIN_THEME_CACHE_KEY = "collie.pasture.skinThemeCache";
  const DEFAULT_SKIN = "pasture";
  const BUILTIN_SKINS = ["pasture", "shanshui"];
  const SKIN_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
  const ALLOWED_CSS_VARS = new Set([
    "--bg", "--bg-2", "--bg-3", "--line", "--line-2",
    "--glass-bg", "--glass-border", "--glass-shadow",
    "--fg", "--fg-2", "--fg-3", "--accent", "--on-accent",
    "--attn", "--attn-soft", "--attn-line",
    "--ok", "--ok-muted", "--ok-soft",
    "--sched", "--sched-soft", "--danger",
  ]);
  const SAFE_CSS_VAL_RE = /^[#a-zA-Z0-9(),.%\s+-]{1,140}$/;
  const DANGEROUS_CSS_RE = /(?:url\s*\(|expression\s*\(|javascript:|@import|[;{}<>\\])/i;

  let skins = [...BUILTIN_SKINS];
  const skinThemes = Object.create(null); // skinId -> { light: {...}, dark: {...} }
  const skinBadgeAccents = Object.create(null); // skinId -> "ok" | "attn"
  let appliedCustomProps = [];
  let darkMQ = null;
  let unsavedTheme = null;
  let unsavedSkin = null;
  let autoTheme = null; // Page-local environment day/night override ("light" | "dark" | null), never mutates Collie Hub localStorage
  let current = null;
  try { darkMQ = window.matchMedia("(prefers-color-scheme: dark)"); } catch (_) { /* ignore */ }

  function isValidSkinId(raw) {
    return typeof raw === "string" && SKIN_ID_RE.test(raw.trim().toLowerCase());
  }

  function sanitizeThemeObj(raw) {
    if (!raw || typeof raw !== "object") return null;
    const out = {};
    for (const mode of ["light", "dark"]) {
      const src = raw[mode];
      if (!src || typeof src !== "object") continue;
      const clean = {};
      let count = 0;
      for (const [k, v] of Object.entries(src)) {
        if (!ALLOWED_CSS_VARS.has(k) || typeof v !== "string") continue;
        const val = v.trim();
        if (!val || DANGEROUS_CSS_RE.test(val) || !SAFE_CSS_VAL_RE.test(val)) continue;
        clean[k] = val;
        count++;
      }
      if (count > 0) out[mode] = clean;
    }
    return Object.keys(out).length ? out : null;
  }

  // Hydrate previously discovered external skin IDs & theme cache so reload has zero flash
  try {
    const rawKnown = localStorage.getItem(KNOWN_SKINS_KEY);
    if (rawKnown) {
      const parsed = JSON.parse(rawKnown);
      if (Array.isArray(parsed)) {
        const merged = [...BUILTIN_SKINS];
        for (const id of parsed) {
          if (isValidSkinId(id)) {
            const norm = id.trim().toLowerCase();
            if (!merged.includes(norm)) merged.push(norm);
          }
        }
        skins = merged;
      }
    }
    const rawCache = localStorage.getItem(SKIN_THEME_CACHE_KEY);
    if (rawCache) {
      const parsed = JSON.parse(rawCache);
      if (parsed && typeof parsed === "object") {
        for (const [sid, entry] of Object.entries(parsed)) {
          if (!isValidSkinId(sid) || BUILTIN_SKINS.includes(sid)) continue;
          const clean = sanitizeThemeObj(entry && entry.theme ? entry.theme : entry);
          if (clean) skinThemes[sid] = clean;
          if (entry && (entry.badgeAccent === "attn" || entry.badgeAccent === "ok")) {
            skinBadgeAccents[sid] = entry.badgeAccent;
          }
        }
      }
    }
  } catch (_) { /* ignore */ }

  function readNative(key, allowed, fallback) {
    try {
      const raw = localStorage.getItem(`collie.${key}`);
      if (raw !== null) {
        const value = JSON.parse(raw);
        if (allowed.includes(value)) return { value, valid: true };
      }
    } catch (_) { /* ignore */ }
    return { value: fallback, valid: false };
  }

  function readRawStoredSkin() {
    try {
      const raw = localStorage.getItem(SKIN_STORAGE_KEY);
      if (raw !== null) {
        let parsed = raw;
        if (raw.startsWith('"')) {
          try { parsed = JSON.parse(raw); } catch (_) { parsed = raw; }
        }
        if (typeof parsed === "string") return parsed.trim().toLowerCase();
      }
    } catch (_) { /* ignore */ }
    return "";
  }

  function normalizeSkin(raw) {
    if (typeof raw !== "string") return DEFAULT_SKIN;
    const s = raw.trim().toLowerCase();
    return skins.includes(s) ? s : DEFAULT_SKIN;
  }

  function readSkin() {
    const raw = readRawStoredSkin();
    if (raw && skins.includes(raw)) return raw;
    return DEFAULT_SKIN;
  }

  function attribute(name, value, fallback) {
    if (value === fallback) root.removeAttribute(`data-${name}`);
    else root.setAttribute(`data-${name}`, value);
  }

  function applyCustomSkinThemeVars(skinId, effectiveTheme) {
    // Clear previously applied custom CSS variables cleanly before applying next skin
    if (root && root.style && typeof root.style.removeProperty === "function") {
      for (let i = 0; i < appliedCustomProps.length; i++) {
        root.style.removeProperty(appliedCustomProps[i]);
      }
    }
    appliedCustomProps = [];

    const accent = skinBadgeAccents[skinId];
    if (accent === "attn") root.setAttribute("data-game-badge-accent", "attn");
    else root.removeAttribute("data-game-badge-accent");

    if (BUILTIN_SKINS.includes(skinId)) return;
    const themeObj = skinThemes[skinId];
    if (!themeObj || !root || !root.style || typeof root.style.setProperty !== "function") return;
    const modeVars = themeObj[effectiveTheme] || themeObj.light || themeObj.dark;
    if (!modeVars) return;
    for (const [k, v] of Object.entries(modeVars)) {
      root.style.setProperty(k, v);
      appliedCustomProps.push(k);
    }
  }

  function applyLook(opts) {
    const manualToggle = Boolean(opts && opts.manualToggle);
    const nativeTheme = readNative("theme", themes, "system");
    const theme = autoTheme || unsavedTheme || nativeTheme.value;
    const coat = readNative("coat", Object.keys(coats), "border-collie").value;
    const font = readNative("font", fonts, "sans").value;
    const text = readNative("text", sizes, "normal").value;
    const skin = normalizeSkin(unsavedSkin || readSkin());
    const dark = theme === "dark" || (theme === "system" && Boolean(darkMQ && darkMQ.matches));
    const effectiveTheme = dark ? "dark" : "light";
    attribute("theme", theme, "system");
    attribute("coat", coat, "border-collie");
    attribute("font", font, "sans");
    attribute("text", text, "normal");
    attribute("skin", skin, DEFAULT_SKIN);
    applyCustomSkinThemeVars(skin, effectiveTheme);
    const scheme = theme === "system" ? "light dark" : theme;
    const schemeMeta = document.querySelector('meta[name="color-scheme"]');
    if (schemeMeta) schemeMeta.content = scheme;
    root.style.colorScheme = scheme;
    current = { theme, coat, font, text, skin, dark, effectiveTheme, autoTheme, manualToggle, proxied };
    window.dispatchEvent(new CustomEvent("collie:theme", { detail: { ...current } }));
    return { ...current };
  }

  function setAvailableSkins(nextIds, themeMap, badgeAccentMap) {
    const merged = [...BUILTIN_SKINS];
    if (Array.isArray(nextIds)) {
      for (const id of nextIds) {
        if (!isValidSkinId(id)) continue;
        const norm = id.trim().toLowerCase();
        if (!merged.includes(norm)) merged.push(norm);
      }
    }
    skins = merged;

    for (const k of Object.keys(skinThemes)) delete skinThemes[k];
    for (const k of Object.keys(skinBadgeAccents)) delete skinBadgeAccents[k];

    const cachePayload = {};
    if (themeMap && typeof themeMap === "object") {
      for (const [sid, rawT] of Object.entries(themeMap)) {
        const norm = String(sid || "").trim().toLowerCase();
        if (!merged.includes(norm) || BUILTIN_SKINS.includes(norm)) continue;
        const clean = sanitizeThemeObj(rawT);
        if (clean) {
          skinThemes[norm] = clean;
          cachePayload[norm] = { theme: clean };
        }
      }
    }
    if (badgeAccentMap && typeof badgeAccentMap === "object") {
      for (const [sid, acc] of Object.entries(badgeAccentMap)) {
        const norm = String(sid || "").trim().toLowerCase();
        if (!merged.includes(norm) || BUILTIN_SKINS.includes(norm)) continue;
        if (acc === "attn" || acc === "ok") {
          skinBadgeAccents[norm] = acc;
          cachePayload[norm] = { ...(cachePayload[norm] || {}), badgeAccent: acc };
        }
      }
    }

    try {
      const extIds = merged.filter((id) => !BUILTIN_SKINS.includes(id));
      localStorage.setItem(KNOWN_SKINS_KEY, JSON.stringify(extIds));
      localStorage.setItem(SKIN_THEME_CACHE_KEY, JSON.stringify(cachePayload));
    } catch (_) { /* ignore */ }

    if (unsavedSkin && !merged.includes(unsavedSkin)) {
      unsavedSkin = null;
    }
    const prevSkin = current ? current.skin : DEFAULT_SKIN;
    const next = applyLook({ manualToggle: false });
    if (next.skin !== prevSkin) {
      window.dispatchEvent(new CustomEvent("collie:skin", { detail: { skin: next.skin, state: { ...next } } }));
    }
    return next;
  }

  function setSkin(nextSkin) {
    const norm = normalizeSkin(nextSkin);
    unsavedSkin = norm;
    try {
      localStorage.setItem(SKIN_STORAGE_KEY, norm);
      if (readSkin() === norm) unsavedSkin = null;
    } catch (_) { /* keep in memory */ }
    const next = applyLook({ manualToggle: false });
    window.dispatchEvent(new CustomEvent("collie:skin", { detail: { skin: next.skin, state: { ...next } } }));
    return next;
  }

  function cycleSkin() {
    const cur = (current || applyLook()).skin || DEFAULT_SKIN;
    const idx = skins.indexOf(cur);
    const next = skins[(idx + 1) % skins.length] || DEFAULT_SKIN;
    return setSkin(next);
  }

  function setAutoTheme(mode) {
    const next = (mode === "light" || mode === "dark") ? mode : null;
    if (next === autoTheme && current) return { ...current };
    autoTheme = next;
    return applyLook({ manualToggle: false });
  }

  function toggleTheme() {
    const next = (current || applyLook()).dark ? "light" : "dark";
    autoTheme = null;
    unsavedTheme = next;
    try {
      localStorage.setItem("collie.theme", JSON.stringify(next));
      if (readNative("theme", themes, "system").value === next) unsavedTheme = null;
    } catch (_) { /* keep in memory */ }
    return applyLook({ manualToggle: true });
  }

  const api = {
    applyLook,
    setAutoTheme,
    toggleTheme,
    setSkin,
    cycleSkin,
    setAvailableSkins,
    getAvailableSkins: () => [...skins],
    getSkin: () => (current || applyLook()).skin || DEFAULT_SKIN,
    get skins() { return Object.freeze([...skins]); },
    SKIN_STORAGE_KEY,
    DEFAULT_SKIN,
    BUILTIN_SKINS: Object.freeze([...BUILTIN_SKINS]),
    coats: Object.keys(coats),
    getState: () => ({ ...(current || applyLook()) }),
  };
  window.ColliePastureAppearance = Object.freeze(api);

  window.addEventListener("storage", (event) => {
    if (event.key === null || ["collie.theme", "collie.coat", "collie.font", "collie.text", SKIN_STORAGE_KEY].includes(event.key)) {
      if (event.key === null || event.key === "collie.theme") unsavedTheme = null;
      if (event.key === null || event.key === SKIN_STORAGE_KEY) unsavedSkin = null;
      applyLook();
    }
  });
  if (darkMQ) {
    if (typeof darkMQ.addEventListener === "function") darkMQ.addEventListener("change", applyLook);
    else if (typeof darkMQ.addListener === "function") darkMQ.addListener(applyLook);
  }
  window.addEventListener("pageshow", applyLook);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) applyLook(); });
  applyLook();
})();

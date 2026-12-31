/* Sync Collie native appearance (theme, coat, font, text size, embed, theme-color) before first paint. */
"use strict";
(() => {
  const root = document.documentElement;
  const proxied = location.pathname.startsWith("/plugins/");
  const isEmbedded =
    window.self !== window.top ||
    new URLSearchParams(location.search).get("embed") === "1";

  if (isEmbedded) root.setAttribute("data-embed", "1");
  else root.removeAttribute("data-embed");

  if (!proxied) root.setAttribute("data-direct", "1");
  else root.removeAttribute("data-direct");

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
  let darkMQ = null;
  let unsavedTheme = null;
  let current = null;

  try {
    darkMQ = window.matchMedia("(prefers-color-scheme: dark)");
  } catch (_) {
    darkMQ = null;
  }

  function readNative(key, allowed, fallback) {
    try {
      const raw = localStorage.getItem(`collie.${key}`);
      if (raw !== null) {
        const parsed = JSON.parse(raw);
        if (allowed.includes(parsed)) return { value: parsed, valid: true };
      }
    } catch (_) {
      /* ignore unavailable storage */
    }
    return { value: fallback, valid: false };
  }

  function readLocalTheme() {
    try {
      const raw = localStorage.getItem("collie-wf-theme");
      return raw === "light" || raw === "dark" ? raw : "system";
    } catch (_) {
      return "system";
    }
  }

  function setAttr(name, value, fallback) {
    if (value === fallback) root.removeAttribute(`data-${name}`);
    else root.setAttribute(`data-${name}`, value);
  }

  function syncThemeColor(theme, dark, coat) {
    const pair = coats[coat] || coats["border-collie"];
    const [lightColor, darkColor] = pair;
    const color = dark ? darkColor : lightColor;
    const metas = Array.from(document.querySelectorAll('meta[name="theme-color"]'));
    if (metas.length === 0) return;
    if (theme === "system" && metas.length >= 2) {
      const lightMeta = metas.find((m) => m.dataset.themeColor === "light") || metas[0];
      const darkMeta = metas.find((m) => m.dataset.themeColor === "dark") || metas[1];
      lightMeta.setAttribute("media", "(prefers-color-scheme: light)");
      lightMeta.content = lightColor;
      darkMeta.setAttribute("media", "(prefers-color-scheme: dark)");
      darkMeta.content = darkColor;
      for (const m of metas) {
        if (m !== lightMeta && m !== darkMeta) {
          m.setAttribute("media", "not all");
          m.content = color;
        }
      }
    } else {
      metas.forEach((m, idx) => {
        if (idx === 0) m.removeAttribute("media");
        else m.setAttribute("media", "not all");
        m.content = color;
      });
    }
  }

  function applyLook() {
    const nativeTheme = readNative("theme", themes, "system");
    const theme =
      unsavedTheme ||
      (!proxied && !nativeTheme.valid ? readLocalTheme() : nativeTheme.value);
    const coat = readNative("coat", Object.keys(coats), "border-collie").value;
    const font = readNative("font", fonts, "sans").value;
    const text = readNative("text", sizes, "normal").value;
    const dark =
      theme === "dark" ||
      (theme === "system" && Boolean(darkMQ && darkMQ.matches));

    setAttr("theme", theme, "system");
    setAttr("coat", coat, "border-collie");
    setAttr("font", font, "sans");
    setAttr("text", text, "normal");

    const scheme = theme === "system" ? "light dark" : theme;
    const schemeMeta = document.querySelector('meta[name="color-scheme"]');
    if (schemeMeta) schemeMeta.content = scheme;
    root.style.colorScheme = scheme;
    syncThemeColor(theme, dark, coat);

    current = {
      theme,
      coat,
      font,
      text,
      dark,
      effectiveTheme: dark ? "dark" : "light",
      proxied,
      isEmbedded,
    };
    window.dispatchEvent(new Event("collie:theme"));
    return { ...current };
  }

  function toggleTheme() {
    const next = (current || applyLook()).dark ? "light" : "dark";
    const useNative = proxied || readNative("theme", themes, "system").valid;
    unsavedTheme = next;
    try {
      localStorage.setItem(
        useNative ? "collie.theme" : "collie-wf-theme",
        useNative ? JSON.stringify(next) : next
      );
      const persisted = useNative
        ? readNative("theme", themes, "system").value
        : readLocalTheme();
      if (persisted === next) unsavedTheme = null;
    } catch (_) {
      /* keep in-memory fallback */
    }
    return applyLook();
  }

  window.CollieWfAppearance = Object.freeze({
    applyLook,
    toggleTheme,
    getState: () => ({ ...(current || applyLook()) }),
  });

  window.addEventListener("storage", (ev) => {
    if (
      ev.key === null ||
      ["collie.theme", "collie.coat", "collie.font", "collie.text"].includes(
        ev.key
      ) ||
      (!proxied && ev.key === "collie-wf-theme")
    ) {
      if (
        ev.key === null ||
        ev.key === "collie.theme" ||
        ev.key === "collie-wf-theme"
      ) {
        unsavedTheme = null;
      }
      applyLook();
    }
  });

  if (darkMQ) {
    if (typeof darkMQ.addEventListener === "function") {
      darkMQ.addEventListener("change", applyLook);
    } else if (typeof darkMQ.addListener === "function") {
      darkMQ.addListener(applyLook);
    }
  }

  window.addEventListener("pageshow", applyLook);
  window.addEventListener("focus", applyLook);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) applyLook();
  });

  applyLook();
})();

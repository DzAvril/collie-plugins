/* Apply Collie native theme, coat, font and text size before first paint. */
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
  let darkMQ = null;
  let unsavedTheme = null;
  let autoTheme = null; // Page-local environment day/night override ("light" | "dark" | null), never mutates Collie Hub localStorage
  let current = null;
  try { darkMQ = window.matchMedia("(prefers-color-scheme: dark)"); } catch (_) { /* ignore */ }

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

  function attribute(name, value, fallback) {
    if (value === fallback) root.removeAttribute(`data-${name}`);
    else root.setAttribute(`data-${name}`, value);
  }

  function applyLook(opts) {
    const manualToggle = Boolean(opts && opts.manualToggle);
    const nativeTheme = readNative("theme", themes, "system");
    const theme = autoTheme || unsavedTheme || nativeTheme.value;
    const coat = readNative("coat", Object.keys(coats), "border-collie").value;
    const font = readNative("font", fonts, "sans").value;
    const text = readNative("text", sizes, "normal").value;
    const dark = theme === "dark" || (theme === "system" && Boolean(darkMQ && darkMQ.matches));
    attribute("theme", theme, "system");
    attribute("coat", coat, "border-collie");
    attribute("font", font, "sans");
    attribute("text", text, "normal");
    const scheme = theme === "system" ? "light dark" : theme;
    const schemeMeta = document.querySelector('meta[name="color-scheme"]');
    if (schemeMeta) schemeMeta.content = scheme;
    root.style.colorScheme = scheme;
    current = { theme, coat, font, text, dark, effectiveTheme: dark ? "dark" : "light", autoTheme, manualToggle, proxied };
    window.dispatchEvent(new CustomEvent("collie:theme", { detail: { ...current } }));
    return { ...current };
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

  window.ColliePastureAppearance = Object.freeze({
    applyLook,
    setAutoTheme,
    toggleTheme,
    coats: Object.keys(coats),
    getState: () => ({ ...(current || applyLook()) }),
  });

  window.addEventListener("storage", (event) => {
    if (event.key === null || ["collie.theme", "collie.coat", "collie.font", "collie.text"].includes(event.key)) {
      if (event.key === null || event.key === "collie.theme") unsavedTheme = null;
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

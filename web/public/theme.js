// Runs before first paint so a saved theme never flashes the wrong colours.
try {
  const p = JSON.parse(localStorage.getItem("vitals") || "{}");
  const d = document.documentElement.dataset;
  const dark = matchMedia("(prefers-color-scheme: dark)").matches;
  d.theme = !p.theme || p.theme === "system" ? (dark ? "dark" : "light") : p.theme;
  d.accent = p.accent || "blue";
  d.density = p.density || "comfortable";
} catch {}

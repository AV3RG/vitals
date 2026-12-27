// Runs before first paint so a saved theme never flashes the wrong colours.
try {
  const p = JSON.parse(localStorage.getItem("vitals") || localStorage.getItem("vitals-defaults") || "{}");
  const root = document.documentElement;
  const dark = matchMedia("(prefers-color-scheme: dark)").matches;
  const theme = !p.theme || p.theme === "system" ? (dark ? "dark" : "light") : p.theme;
  root.dataset.theme = theme;
  root.dataset.scheme = theme === "light" || theme === "solarized-light" ? "light" : "dark";
  if (p.size) root.style.fontSize = p.size + "px";
} catch {}

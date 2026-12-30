import { useEffect, useMemo, useState } from "react";
import { DEFAULT_LAYOUT, type Item } from "./layout";

export const COLUMN_NAMES = {
  cpu: "CPU", history: "History", rss: "Memory", swap: "Swap", read: "Disk read", write: "Disk write",
  read_total: "Total read", write_total: "Total written",
  gpu: "GPU", vram: "Video memory",
  threads: "Threads", user: "User", nice: "Niceness", age: "Running for", command: "Command",
} as const;
export type Column = keyof typeof COLUMN_NAMES;

/** How many levels of the process tree start open. */
export const LEVELS = ["1", "2", "3", "4", "all"];

export interface Prefs {
  theme: string; accent: string; density: string; font: string; size: number;
  range: number; refresh: number; smoothing: number; animate: boolean;
  lines: string; fill: string; gridlines: boolean; animateGraphs: boolean; chartHeight: string;
  tempUnit: string; memUnit: string; netUnit: string; clock: string; cpuScale: string;
  netVirtual: boolean;
  /** Hidden rather than shown, so a new disk appears. Paths, because names like sdb1 can move to another disk after a reboot. */
  hiddenMounts: string[];
  procGroup: string; procLevels: string; procRows: number; procKernel: boolean; procColumns: Column[];
  alerts: boolean; alertTemp: number; alertDisk: number; alertMemory: number; alertStorage: number; alertHidden: boolean;
  layout: Item[];
}
export const DEFAULTS: Prefs = {
  theme: "system", accent: "blue", density: "comfortable", font: "plex", size: 13,
  range: 5, refresh: 1, smoothing: 0, animate: false,
  lines: "normal", fill: "auto", gridlines: true, animateGraphs: true, chartHeight: "medium",
  tempUnit: "c", memUnit: "binary", netUnit: "bytes", clock: "auto", cpuScale: "thread",
  netVirtual: false,
  hiddenMounts: [],
  procGroup: "none", procLevels: "2", procRows: 100, procKernel: true, procColumns: ["cpu", "history", "rss", "swap", "read", "write", "command"],
  alerts: true, alertTemp: 80, alertDisk: 25, alertMemory: 10, alertStorage: 90, alertHidden: true,
  layout: DEFAULT_LAYOUT,
};

/** Time constants in seconds; 0 is off. */
export const SMOOTHING = [0, 1, 2, 4];
const LIGHT = ["light", "solarized-light"];

/** Keeps only known keys of the right type, so an old or edited save can't break the page. */
export function clean(saved: unknown): Prefs {
  const out: Record<string, unknown> = { ...DEFAULTS };
  if (typeof saved !== "object" || saved === null) return DEFAULTS;
  for (const [k, v] of Object.entries(saved)) {
    const d = (DEFAULTS as unknown as Record<string, unknown>)[k];
    if (d === undefined || typeof v !== typeof d || Array.isArray(v) !== Array.isArray(d)) continue;
    if (typeof v === "number" && !Number.isFinite(v)) continue;
    out[k] = v;
  }
  const p = out as unknown as Prefs;
  p.size = Math.min(18, Math.max(11, p.size));
  p.theme = p.theme === "midnight" ? "black" : p.theme;
  if (!SMOOTHING.includes(p.smoothing)) p.smoothing = 0;
  p.procColumns = p.procColumns.filter((c) => Object.hasOwn(COLUMN_NAMES, c));
  if (!LEVELS.includes(p.procLevels)) p.procLevels = DEFAULTS.procLevels;
  p.hiddenMounts = [...new Set(p.hiddenMounts.filter((m) => typeof m === "string" && m.startsWith("/")))];
  p.layout = p.layout.filter((i) => i && typeof i.i === "string" && [i.x, i.y, i.w, i.h].every(Number.isFinite));
  return p;
}

const RANGES = [1, 5, 15, 30, 60];
/** Time ranges the server keeps enough history for. */
export const ranges = (keep: number) => RANGES.filter((m) => m <= keep);

const stored = (key: string): unknown => {
  try { return JSON.parse(localStorage.getItem(key) ?? "null"); } catch { return null; }
};
const store = (key: string, value: unknown) => {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private window */ }
};
let base = DEFAULTS;
/** The server's defaults, or the built-in ones where it has none. */
export const defaultPrefs = () => base;

/** Nothing is saved until something is changed, so untouched browsers follow the server's defaults. */
export function usePrefs(server: Record<string, unknown> | undefined, keep: number) {
  const [saved, setSaved] = useState<Prefs | null>(() => { const s = stored("vitals"); return s ? clean(s) : null; });
  // The last known defaults, also read by theme.js, avoid a flash of other colours.
  const defaults = useMemo(() => clean(server ?? stored("vitals-defaults")), [server]);
  base = defaults;
  useEffect(() => { if (server) store("vitals-defaults", server); }, [server]);
  useEffect(() => { if (saved) store("vitals", saved); }, [saved]);
  const prefs = useMemo(() => {
    const p = saved ?? defaults;
    return p.range > keep ? { ...p, range: keep } : p;
  }, [saved, defaults, keep]);
  useEffect(() => {
    const media = matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      const root = document.documentElement;
      const theme = prefs.theme === "system" ? (media.matches ? "dark" : "light") : prefs.theme;
      Object.assign(root.dataset, {
        theme, scheme: LIGHT.includes(theme) ? "light" : "dark", accent: prefs.accent, density: prefs.density,
        font: prefs.font, lines: prefs.lines, gridlines: prefs.gridlines ? "on" : "off", charts: prefs.chartHeight,
        motion: prefs.animateGraphs ? "on" : "off",
      });
      root.style.fontSize = `${prefs.size}px`;
    };
    apply();
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [prefs]);
  return [prefs, (p: Partial<Prefs>) => setSaved((old) => ({ ...(old ?? defaults), ...p }))] as const;
}
export type SetPrefs = (p: Partial<Prefs>) => void;

// Formatting is used everywhere, so units live here instead of in every prop list.
let active = DEFAULTS;
let threads = 1;
let kernel = true;
/** `kernelSeen` is false in a container, where PID 2 is an ordinary process. */
export function configure(prefs: Prefs, cpuThreads: number, kernelSeen: boolean) {
  active = prefs;
  threads = cpuThreads || 1;
  kernel = kernelSeen;
}
export const fillMode = () => active.fill;
export const smoothing = () => active.smoothing;
export const graphsMove = () => active.animateGraphs;
export const animated = () => active.animate;
export const kernelSeen = () => kernel;
export const showKernel = () => active.procKernel;
export const isHidden = (mount: { path: string }) => active.hiddenMounts.includes(mount.path);
export const memBase = () => (active.memUnit === "decimal" ? 1000 : 1024);

const scaled = (v: number, step: number, units: string[]) => {
  let i = 0;
  while (v >= step && i < units.length - 1) { v /= step; i++; }
  return `${v >= 100 || i === 0 || Number.isInteger(v) ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
};
export const bytes = (v: number) =>
  active.memUnit === "decimal" ? scaled(v, 1000, ["B", "kB", "MB", "GB", "TB"]) : scaled(v, 1024, ["B", "KiB", "MiB", "GiB", "TiB"]);
export const rate = (v: number) => scaled(v, 1000, ["B/s", "kB/s", "MB/s", "GB/s"]);
export const netRate = (v: number) => (active.netUnit === "bits" ? scaled(v * 8, 1000, ["b/s", "kb/s", "Mb/s", "Gb/s"]) : rate(v));
export const pct = (v: number) => `${v > 0 && v < 9.95 ? v.toFixed(1) : Math.round(v)}%`;
/** A process's CPU, given as a percentage of one thread. */
export const cpuShare = (v: number) => (active.cpuScale === "machine" ? v / threads : v);
export const procCpu = (v: number) => pct(cpuShare(v));
export const temp = (v: number) => (active.tempUnit === "f" ? `${Math.round(v * 1.8 + 32)}°F` : `${Math.round(v)}°C`);
export const rpm = (v: number) => `${Math.round(v).toLocaleString()} RPM`;
export const watts = (v: number) => `${v > 0 && v < 9.95 ? v.toFixed(1) : Math.round(v)} W`;
export const cpus = (v: number | null | undefined) => (v == null ? "–" : `${+v.toFixed(2)} CPU${v === 1 ? "" : "s"}`);
export const mhz = (v: number) => `${Math.round(v).toLocaleString()} MHz`;
export const ms = (v: number) => `${v > 0 && v < 10 ? v.toFixed(1) : Math.round(v)} ms`;
export const count = (v: number) => Math.round(v).toLocaleString();
export const clock = (t: number) =>
  new Date(t).toLocaleTimeString(undefined, active.clock === "auto" ? {} : { hour12: active.clock === "12" });
export function duration(s: number) {
  const [d, h, m] = [Math.floor(s / 86400), Math.floor(s / 3600) % 24, Math.floor(s / 60) % 60];
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : m ? `${m}m` : `${Math.floor(s)}s`;
}

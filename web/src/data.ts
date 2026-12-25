import { useEffect, useState } from "react";

export interface Point {
  t: number;
  cpu: number; user: number; system: number; iowait: number; load1: number;
  threads: number[];
  mem_used: number; swap_used: number; swap_in: number; swap_out: number;
  disk_read: number; disk_write: number; disk_wait_ms: number; disk_util: number;
  net_rx: number; net_tx: number;
  cpu_temp: number | null;
  fans: number[];
  psi_cpu: number; psi_mem: number; psi_io: number;
}
interface Psi { some10: number; some60: number; full60: number }
export interface Sensor { chip: string; label: string; value: number }
export interface Snapshot {
  host: string; kernel: string; cpu_model: string; uptime: number;
  load: number[]; cores: number[]; core_mhz: number[]; max_mhz: number;
  mem_total: number; mem_available: number; mem_cached: number; swap_total: number;
  psi_cpu: Psi; psi_mem: Psi; psi_io: Psi;
  temps: Sensor[]; fans: Sensor[];
  mounts: { path: string; device: string; total: number; used: number }[];
  gpus: { name: string; asleep: boolean; busy: number | null; vram_used: number | null; vram_total: number | null }[];
  battery: { percent: number; status: string; watts: number | null; health: number | null } | null;
  ifaces: { name: string; rx: number; tx: number }[];
  power_profile: string | null; governor: string | null;
}
export interface Proc {
  pid: number; ppid: number; name: string; cmd: string; cwd: string | null; user: string;
  state: string; cpu: number; rss: number; swap: number; threads: number; nice: number;
  read: number | null; write: number | null; age: number;
}
export type Status = "connecting" | "live" | "lost" | "paused";

const KEEP_MS = 15 * 60_000;

export function useLive(paused: boolean) {
  const [points, setPoints] = useState<Point[]>([]);
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [procs, setProcs] = useState<Proc[] | null>(null);
  const [status, setStatus] = useState<Status>("connecting");

  useEffect(() => {
    if (paused) {
      setStatus("paused");
      return;
    }
    let source: EventSource | null = null;
    let closed = false;
    let lastSeen = Date.now();

    const add = (incoming: Point[]) =>
      setPoints((old) => {
        const last = old.at(-1)?.t ?? 0;
        const first = incoming[0]?.t ?? 0;
        // History overlaps what we have after a reconnect; keep one copy.
        const all = first > last ? [...old, ...incoming]
          : [...new Map([...old, ...incoming].map((p) => [p.t, p])).values()].sort((a, b) => a.t - b.t);
        const cut = all[all.length - 1].t - KEEP_MS;
        return all[0].t < cut ? all.filter((p) => p.t >= cut) : all;
      });

    const open = () => {
      if (source || closed) return;
      setStatus((s) => (s === "live" ? s : "connecting"));
      lastSeen = Date.now();
      source = new EventSource("/api/stream");
      source.onopen = () => {
        fetch("/api/history")
          .then((r) => r.json())
          .then((h: Point[]) => { if (!closed && h.length) add(h); })
          .catch(() => {}); // live samples still arrive without it
      };
      source.addEventListener("tick", (e) => {
        const m = JSON.parse(e.data) as { point: Point; snap: Snapshot };
        lastSeen = Date.now();
        add([m.point]);
        setSnap(m.snap);
        setStatus("live");
      });
      source.addEventListener("procs", (e) => setProcs(JSON.parse(e.data)));
    };
    const close = () => { source?.close(); source = null; };
    // A hidden tab disconnects, so the backend goes back to its idle cost.
    const visibility = () => (document.hidden ? close() : open());
    const watchdog = setInterval(() => {
      if (document.hidden || Date.now() - lastSeen < 6000) return;
      setStatus("lost");
      close();
      open();
      setStatus("lost");
    }, 2000);

    visibility();
    document.addEventListener("visibilitychange", visibility);
    return () => {
      closed = true;
      clearInterval(watchdog);
      document.removeEventListener("visibilitychange", visibility);
      close();
    };
  }, [paused]);

  return { points, snap, procs, status };
}

export interface Prefs {
  theme: "system" | "light" | "dark" | "midnight";
  accent: "blue" | "violet" | "green" | "orange" | "pink";
  density: "comfortable" | "compact";
  range: number;
}
const DEFAULTS: Prefs = { theme: "system", accent: "blue", density: "comfortable", range: 5 };

export function usePrefs() {
  const [prefs, setPrefs] = useState<Prefs>(() => {
    try {
      return { ...DEFAULTS, ...JSON.parse(localStorage.getItem("vitals") ?? "{}") };
    } catch {
      return DEFAULTS;
    }
  });
  useEffect(() => {
    try { localStorage.setItem("vitals", JSON.stringify(prefs)); } catch { /* private window */ }
    const media = matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      const d = document.documentElement.dataset;
      d.theme = prefs.theme === "system" ? (media.matches ? "dark" : "light") : prefs.theme;
      d.accent = prefs.accent;
      d.density = prefs.density;
    };
    apply();
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [prefs]);
  return [prefs, (p: Partial<Prefs>) => setPrefs((old) => ({ ...old, ...p }))] as const;
}

const scaled = (v: number, step: number, units: string[]) => {
  let i = 0;
  while (v >= step && i < units.length - 1) { v /= step; i++; }
  return `${v >= 100 || i === 0 || Number.isInteger(v) ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
};
export const bytes = (v: number) => scaled(v, 1024, ["B", "KiB", "MiB", "GiB", "TiB"]);
export const rate = (v: number) => scaled(v, 1000, ["B/s", "kB/s", "MB/s", "GB/s"]);
export const pct = (v: number) => `${v > 0 && v < 9.95 ? v.toFixed(1) : Math.round(v)}%`;
export const temp = (v: number) => `${Math.round(v)}°C`;
export const rpm = (v: number) => `${Math.round(v).toLocaleString()} RPM`;
export const clock = (t: number) => new Date(t).toLocaleTimeString();
export function duration(s: number) {
  const [d, h, m] = [Math.floor(s / 86400), Math.floor(s / 3600) % 24, Math.floor(s / 60) % 60];
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : m ? `${m}m` : `${Math.floor(s)}s`;
}

export type Level = "good" | "warning" | "critical";
export interface Finding { level: Level; title: string; detail: string }

/** Plain-language reading of the numbers, worst first. */
export function diagnose(s: Snapshot, points: Point[]): Finding[] {
  const out: Finding[] = [];
  const recent = points.slice(-60);
  const mean = (f: (p: Point) => number) => recent.reduce((a, p) => a + f(p), 0) / (recent.length || 1);
  const add = (level: Level, title: string, detail: string) => out.push({ level, title, detail });

  if (s.psi_mem.some60 > 10)
    add(s.psi_mem.full60 > 10 ? "critical" : "warning", "Memory is tight",
      `Work stalled waiting for memory ${pct(s.psi_mem.some60)} of the last minute. Closing something big will help most.`);
  if (s.psi_io.some60 > 25)
    add(s.psi_io.full60 > 25 ? "critical" : "warning", "Disk is slowing things down",
      `Something was waiting on the disk ${pct(s.psi_io.some60)} of the last minute.`);
  const hot = recent.length ? mean((p) => p.cpu_temp ?? 0) : 0;
  if (hot >= 80)
    add(hot >= 92 ? "critical" : "warning", "CPU is running hot", `Averaging ${temp(hot)} over the last minute.`);
  const busy = mean((p) => p.cpu);
  if (recent.length >= 30 && busy > 90)
    add("warning", "CPU is maxed out", `Averaging ${pct(busy)} busy over the last minute, with a load of ${s.load[0]} on ${s.cores.length} threads.`);
  for (const m of s.mounts) {
    const p = (m.used / m.total) * 100;
    if (p > 90) add(p > 96 ? "critical" : "warning", `${m.path} is almost full`, `${bytes(m.total - m.used)} left of ${bytes(m.total)}.`);
  }
  if (s.battery?.status === "Discharging" && s.battery.percent < 20)
    add(s.battery.percent < 8 ? "critical" : "warning", "Battery is low", `${s.battery.percent}% left.`);
  return out.sort((a, b) => Number(b.level === "critical") - Number(a.level === "critical"));
}

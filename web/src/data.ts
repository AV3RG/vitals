import { useEffect, useMemo, useState } from "react";
import { ProcHistory } from "./history";
import { type Prefs, bytes, duration, pct, temp } from "./prefs";
import { serverChanged } from "./server";

export interface Point {
  t: number;
  cpu: number; user: number; system: number; iowait: number; load1: number;
  threads: number[];
  /** Both include kernel threads. */
  proc_total: number | null; thread_total: number | null;
  mem_used: number; swap_used: number; swap_in: number; swap_out: number;
  disk_read: number; disk_write: number; disk_wait_ms: number; disk_util: number;
  net_rx: number; net_tx: number;
  /** [down, up] by interface; idle ones are left out, so read it with ifaceRate. */
  net: Record<string, [number, number]>;
  cpu_temp: number | null;
  /** All processor packages together; null when it can't be read. */
  cpu_watts: number | null;
  temps: Record<string, number>;
  fans: number[];
  /** Keyed by GPU id; a sleeping GPU has no entry. */
  gpus: Record<string, { busy: number | null; vram: number | null; watts: number | null; temp: number | null }>;
  psi_cpu: number; psi_mem: number; psi_io: number;
}
interface Psi { some10: number; some60: number; full60: number }
export interface Sensor { id: string; chip: string; label: string; value: number }
export interface Iface {
  name: string; rx: number; tx: number;
  rx_bytes: number; tx_bytes: number; rx_errors: number; tx_errors: number; rx_drops: number; tx_drops: number;
  physical: boolean; kind: string | null; state: string; speed: number | null;
  ipv4: string[]; ipv6: string[]; since: number;
}
export interface Gpu {
  id: string; name: string; supported: boolean; asleep: boolean;
  /** Run by NVIDIA's own driver. Resting is awake, but not read so that a GPU can fall asleep. */
  nvidia?: boolean; resting?: boolean;
  busy: number | null;
  vram_used: number | null; vram_total: number | null; gtt_used: number | null; gtt_total: number | null;
  watts: number | null; watts_limit: number | null; core_mhz: number | null; mem_mhz: number | null;
  temp: number | null; temp_hotspot: number | null; temp_mem: number | null;
  /** Current and highest PCIe generation and number of lanes. */
  pcie: { gen: number; width: number; max_gen: number; max_width: number } | null;
  /** Bytes a second to and from the GPU. */
  pcie_in: number | null; pcie_out: number | null;
  /** NVIDIA only: 0 (fastest) to 15. */
  perf_state: number | null;
}
export interface Snapshot {
  host: string; kernel: string; cpu_model: string; uptime: number;
  load: number[]; cores: number[]; core_mhz: number[]; max_mhz: number;
  /** Whether cpu_watts can be read. Denied means it exists, but only root may read it. */
  cpu_power: "unavailable" | "denied" | "readable";
  mem_total: number; mem_available: number; mem_cached: number; swap_total: number;
  /** Adds up to exactly mem_total. */
  memory: { used: number; reclaimable: number; free: number };
  psi_cpu: Psi; psi_mem: Psi; psi_io: Psi;
  temps: Sensor[]; fans: Sensor[];
  mounts: {
    path: string; device: string; total: number; used: number;
    /** Activity is for the whole device, so it also covers the mounts in `shared`. */
    block: string | null; activity: { read: number; write: number; util: number } | null; shared: string[];
  }[];
  gpus: Gpu[];
  battery: {
    percent: number; status: string; watts: number | null; health: number | null;
    /** Percent where charging is set to stop. */
    limit: number | null;
    /** Seconds until empty, and until the limit or else full. */
    time_left: number | null; time_to_charge: number | null;
  } | null;
  ifaces: Iface[];
  power_profile: string | null; governor: string | null;
}
export interface Proc {
  pid: number; ppid: number; name: string; cmd: string; cwd: string | null; user: string;
  state: string; cpu: number; rss: number; swap: number; threads: number; nice: number;
  read: number | null; write: number | null; age: number; start: number;
  /** Bytes since the process started; null means not readable. */
  read_total: number | null; write_total: number | null;
  /** Awake GPUs it uses; null means not readable. */
  gpus: { id: string; busy: number | null; vram: number | null; /** The driver gives no busy figure. */ memory_only?: boolean }[] | null;
}
export type Status = "connecting" | "live" | "lost" | "paused";

/** Sub-second points are kept this long; older ones give way to whole seconds. */
const FINE_MS = 60_000;
interface Kept { seconds: Point[]; fine: Point[] }
/** Adds points in time order, one per moment, and drops those older than `keep`. */
function extend(old: Point[], incoming: Point[], keep: number) {
  if (!incoming.length) return old;
  // History overlaps what we have after a reconnect; keep one copy.
  const all = incoming[0].t > (old.at(-1)?.t ?? 0) ? [...old, ...incoming]
    : [...new Map([...old, ...incoming].map((p) => [p.t, p])).values()].sort((a, b) => a.t - b.t);
  const cut = all[all.length - 1].t - keep;
  return all[0].t < cut ? all.filter((p) => p.t >= cut) : all;
}
/** Whole seconds, except that sub-second points replace the ones they cover in the last `recent` ms. */
function combine({ seconds, fine }: Kept, recent: number) {
  const end = Math.max(seconds.at(-1)?.t ?? 0, fine.at(-1)?.t ?? 0);
  const shown = fine.filter((p) => p.t > end - recent);
  if (!shown.length) return seconds;
  const covered = (t: number) => t >= shown[0].t && shown.some((p) => p.t > t - 1000 && p.t <= t);
  return [...seconds.filter((p) => !covered(p.t)), ...shown].sort((a, b) => a.t - b.t);
}

/**
 * `every` is seconds between screen updates; samples in between are kept, not lost.
 * Below 1, the backend is asked to measure that often. Longer ranges than a minute
 * have no room to show that, so they only get the newest sub-second points.
 * `keep` is minutes of history.
 */
export function useLive(paused: boolean, every: number, range: number, keep: number) {
  const [kept, setKept] = useState<Kept>({ seconds: [], fine: [] });
  const points = useMemo(() => combine(kept, range > 1 ? 1000 : FINE_MS), [kept, range]);
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [procs, setProcs] = useState<Proc[] | null>(null);
  const [status, setStatus] = useState<Status>("connecting");
  // Changed in place; views read it again whenever `procs` changes.
  const [history] = useState(() => new ProcHistory());

  useEffect(() => {
    if (paused) {
      setStatus("paused");
      return;
    }
    let source: EventSource | null = null;
    let closed = false;
    let lastSeen = Date.now();
    let waiting: Kept = { seconds: [], fine: [] }, past: Point[] = [];
    let drawn = 0, drawnProcs = 0;
    const due = (last: number) => Date.now() - last >= every * 1000 - Math.min(300, every * 300);

    const add = ({ seconds, fine }: Kept) =>
      setKept((old) => ({ seconds: extend(old.seconds, seconds, keep * 60_000), fine: extend(old.fine, fine, FINE_MS) }));

    const open = () => {
      if (source || closed) return;
      setStatus((s) => (s === "live" ? s : "connecting"));
      lastSeen = Date.now();
      source = new EventSource(every < 1 ? `/api/stream?every=${Math.max(0, Math.round(every * 1000))}` : "/api/stream");
      source.onopen = () => {
        serverChanged(); // it may have restarted
        fetch("/api/history")
          .then((r) => r.json())
          .then((h: Point[]) => { if (!closed) { past = h; drawn = 0; } })
          .catch(() => {}); // live samples still arrive without it
      };
      source.addEventListener("config", serverChanged);
      source.addEventListener("tick", (e) => {
        const m = JSON.parse(e.data) as { point: Point; snap: Snapshot };
        lastSeen = Date.now();
        (every < 1 ? waiting.fine : waiting.seconds).push(m.point);
        setStatus("live");
        if (!due(drawn)) return;
        drawn = Date.now();
        // History waits for a tick, so the last of `points` is the same reading as `snap`.
        const early = (p: Point) => p.t <= m.point.t;
        if (past.length) add({ seconds: past.filter(early), fine: [] });
        past = [];
        add({ ...waiting, seconds: waiting.seconds.filter(early) });
        waiting = { seconds: waiting.seconds.filter((p) => !early(p)), fine: [] };
        setSnap(m.snap);
      });
      // Only sent when ticks come faster: the average of each whole second.
      source.addEventListener("second", (e) => waiting.seconds.push(JSON.parse(e.data) as Point));
      source.addEventListener("procs", (e) => {
        const list = JSON.parse(e.data) as Proc[];
        history.record(list, Date.now());
        if (!due(drawnProcs)) return;
        drawnProcs = Date.now();
        setProcs(list);
      });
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
  }, [paused, every, keep, history]); // connecting again also fetches a longer history

  return { points, snap, procs, history, status };
}

/** Bytes per second at a moment: 0 while idle, null before the interface existed. */
export const ifaceRate = (i: Pick<Iface, "name" | "since">, p: Point, dir: 0 | 1) =>
  p.net[i.name]?.[dir] ?? (p.t >= i.since ? 0 : null);

const CHIPS: [RegExp, string][] = [
  [/^(k10temp|zenpower|coretemp)/, "CPU"], [/^(amdgpu|radeon|nouveau|nvidia|xe|i915)/, "Graphics"], [/^(nvme|drivetemp)/, "SSD"],
  [/^(mt7|iwlwifi|ath|rtw)/, "Wi-Fi"], [/^acpitz/, "System"], [/^BAT/, "Battery"],
];
const PARTS: Record<string, string> = { junction: "hotspot", mem: "memory" };
/** Readable names for driver names like k10temp; repeats get a number. */
export function nameSensors(sensors: Sensor[]): (Sensor & { name: string })[] {
  const seen = new Map<string, number>();
  return sensors.map((s) => {
    const chip = CHIPS.find(([re]) => re.test(s.chip))?.[1] ?? s.chip;
    const name = [chip, PARTS[s.label] ?? (/^(Core|Sensor) /.test(s.label) ? s.label.toLowerCase() : "")].join(" ").trim();
    const n = (seen.get(name) ?? 0) + 1;
    seen.set(name, n);
    return { ...s, name: n > 1 ? `${name} ${n}` : name };
  });
}
export type Level = "good" | "warning" | "critical";
export interface Finding { level: Level; title: string; detail: string }

/** Plain-language reading of the numbers, worst first. */
export function diagnose(s: Snapshot, points: Point[], limits: Prefs): Finding[] {
  const out: Finding[] = [];
  const recent = points.filter((p) => p.t > points[points.length - 1].t - 60_000);
  // Points can be closer than a second, so each counts for the time it covers.
  const covers = recent.map((p, i) => (i ? Math.min(1000, p.t - recent[i - 1].t) : 1000));
  const covered = covers.reduce((a, ms) => a + ms, 0);
  const mean = (f: (p: Point) => number) => recent.reduce((a, p, i) => a + f(p) * covers[i], 0) / (covered || 1);
  const add = (level: Level, title: string, detail: string) => out.push({ level, title, detail });

  if (s.psi_mem.some60 > limits.alertMemory)
    add(s.psi_mem.full60 > 10 ? "critical" : "warning", "Memory is tight",
      `Work stalled waiting for memory ${pct(s.psi_mem.some60)} of the last minute. Closing something big will help most.`);
  if (s.psi_io.some60 > limits.alertDisk)
    add(s.psi_io.full60 > 25 ? "critical" : "warning", "Disk is slowing things down",
      `Something was waiting on the disk ${pct(s.psi_io.some60)} of the last minute.`);
  const hot = recent.length ? mean((p) => p.cpu_temp ?? 0) : 0;
  if (hot >= limits.alertTemp)
    add(hot >= Math.max(92, limits.alertTemp + 5) ? "critical" : "warning", "CPU is running hot", `Averaging ${temp(hot)} over the last minute.`);
  const busy = mean((p) => p.cpu);
  if (covered > 29_500 && busy > 90)
    add("warning", "CPU is maxed out", `Averaging ${pct(busy)} busy over the last minute, with a load of ${s.load[0]} on ${s.cores.length} threads.`);
  for (const m of s.mounts) {
    const p = (m.used / m.total) * 100;
    const hidden = limits.hiddenMounts.includes(m.path);
    if (p > limits.alertStorage && (!hidden || limits.alertHidden))
      add(p > 96 ? "critical" : "warning", `${m.path} is almost full`,
        `${bytes(m.total - m.used)} left of ${bytes(m.total)}.${hidden ? " This disk is hidden. Warnings for hidden disks can be turned off on the disk page." : ""}`);
  }
  if (s.battery?.status === "Discharging" && s.battery.percent < 20)
    add(s.battery.percent < 8 ? "critical" : "warning", "Battery is low", `${s.battery.percent}% left${s.battery.time_left != null ? `, enough for about ${duration(s.battery.time_left)}` : ""}.`);
  return out.sort((a, b) => Number(b.level === "critical") - Number(a.level === "critical"));
}

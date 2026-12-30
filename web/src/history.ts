import type { Proc } from "./data";

/** Stays 15 minutes when the server keeps more: this costs memory for every process. */
export const PROC_MINUTES = 15;
const KEEP_MS = PROC_MINUTES * 60_000;
/** A process sample arrives every 2 s or slower, so this is a little over 15 minutes. */
const SLOTS = 480;

export interface ProcPoint {
  t: number; cpu: number | null; rss: number | null; read: number | null; write: number | null;
  gpu: number | null; vram: number | null;
}
export interface CpuPoint { t: number; cpu: number | null }

const known = (v: number) => (Number.isNaN(v) ? null : v);
const empty = () => new Float32Array(SLOTS).fill(NaN);
/** Over all its GPUs, like the figures in the list, but NaN when none gives a reading. */
const gpuReading = (p: Proc, k: "busy" | "vram") =>
  p.gpus?.reduce<number | null>((sum, g) => (g[k] == null ? sum : (sum ?? 0) + g[k]), null) ?? NaN;
const home = (p: string) => p.replace(/^\/home\/[^/]+/, "~");
/** PIDs are reused; the start time tells two processes with the same one apart. */
export const procId = (p: Proc) => `${p.pid}:${p.start}`;
export const GROUPS = {
  app: (p: Proc) => p.name,
  folder: (p: Proc) => (p.cwd ? home(p.cwd) : "Not readable (other users)"),
};
export type Grouping = keyof typeof GROUPS;
const GROUPINGS = Object.keys(GROUPS) as Grouping[];
/** Parents that are in the list too. One that started later only reused the PID; requiring an older one also rules out loops. */
export function parentsOf(procs: Proc[]): Map<Proc, Proc> {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const out = new Map<Proc, Proc>();
  for (const p of procs) {
    const parent = byPid.get(p.ppid);
    if (parent && (parent.start - p.start || parent.pid - p.pid) < 0) out.set(p, parent);
  }
  return out;
}
interface Track {
  cpu: Float32Array; rss: Float32Array; read: Float32Array; write: Float32Array;
  /** CPU including descendants. Recorded, or the past would shrink whenever a child exits. */
  branch: Float32Array; size: number;
  /** Only made once it uses a GPU, as most processes never do. */
  gpu?: { busy: Float32Array; vram: Float32Array };
}
interface Total { cpu: Float32Array; count: number; seen: number }

/**
 * The last 15 minutes of every running process, collected in the browser.
 * All series share one ring of sample times and each writes every slot, so nothing stale is left behind.
 */
export class ProcHistory {
  private times = new Float64Array(SLOTS);
  private taken = 0;
  private procs = new Map<string, Track>();
  /** Groups keep their own totals, or their past would shrink whenever a member exits. */
  private totals: Record<Grouping, Map<string, Total>> = { app: new Map(), folder: new Map() };

  record(procs: Proc[], now: number) {
    if (now < this.end()) { // the clock was set back
      this.taken = 0;
      this.procs.clear();
      for (const g of GROUPINGS) this.totals[g].clear();
    }
    const slot = this.taken++ % SLOTS;
    this.times[slot] = now;

    const running = new Map<string, Track>();
    for (const p of procs) {
      const id = procId(p);
      const track = this.procs.get(id) ?? { cpu: empty(), rss: empty(), read: empty(), write: empty(), branch: empty(), size: 0 };
      track.cpu[slot] = p.cpu;
      track.rss[slot] = p.rss;
      track.read[slot] = p.read ?? NaN;
      track.write[slot] = p.write ?? NaN;
      track.branch[slot] = track.size = 0;
      if (p.gpus?.length) track.gpu ??= { busy: empty(), vram: empty() };
      if (track.gpu) {
        track.gpu.busy[slot] = gpuReading(p, "busy");
        track.gpu.vram[slot] = gpuReading(p, "vram");
      }
      running.set(id, track);
    }
    this.procs = running;
    const parents = parentsOf(procs);
    for (const p of procs) for (let a: Proc | undefined = p; a; a = parents.get(a)) {
      const track = running.get(procId(a))!;
      track.branch[slot] += p.cpu;
      track.size++;
    }

    for (const g of GROUPINGS) {
      const totals = this.totals[g];
      for (const [key, total] of totals) {
        if (now - total.seen > KEEP_MS) totals.delete(key);
        total.count = 0;
        total.cpu[slot] = 0;
      }
      for (const p of procs) {
        const key = GROUPS[g](p);
        let total = totals.get(key);
        if (!total) totals.set(key, total = { cpu: empty(), count: 0, seen: now });
        total.cpu[slot] = (total.count++ ? total.cpu[slot] : 0) + p.cpu;
        total.seen = now;
      }
    }
  }

  private end() { return this.taken ? this.times[(this.taken - 1) % SLOTS] : 0; }

  private collect<T>(minutes: number, make: (t: number, slot: number) => T): T[] {
    const from = this.end() - Math.min(KEEP_MS, minutes * 60_000);
    const out: T[] = [];
    for (let i = Math.max(0, this.taken - SLOTS); i < this.taken; i++) {
      const slot = i % SLOTS;
      if (this.times[slot] >= from) out.push(make(this.times[slot], slot));
    }
    return out;
  }

  /** The chosen range, or less while there isn't that much yet, so new graphs aren't mostly blank. */
  span(range: number) {
    range = Math.min(range, PROC_MINUTES);
    const minutes = (this.end() - this.times[Math.max(0, this.taken - SLOTS) % SLOTS]) / 60_000;
    return { minutes: Math.min(range, Math.max(1, Math.ceil(minutes))), full: minutes >= range };
  }

  /** Samples of one process, from when it was first seen. */
  of(id: string, minutes: number): ProcPoint[] {
    const track = this.procs.get(id);
    return track ? this.collect(minutes, (t, i) => ({
      t, cpu: known(track.cpu[i]), rss: known(track.rss[i]), read: known(track.read[i]), write: known(track.write[i]),
      gpu: known(track.gpu?.busy[i] ?? NaN), vram: known(track.gpu?.vram[i] ?? NaN),
    })).filter((p) => p.cpu != null) : [];
  }

  /** CPU of one process, or summed over several. */
  cpu(ids: string[], minutes: number): CpuPoint[] {
    const tracks = ids.flatMap((id) => this.procs.get(id) ?? []);
    return this.collect(minutes, (t, i) => {
      let sum: number | null = null;
      for (const { cpu } of tracks) if (!Number.isNaN(cpu[i])) sum = (sum ?? 0) + cpu[i];
      return { t, cpu: sum };
    });
  }

  /** CPU of the first member and all its descendants, or of just the listed members when a filter hides some. */
  branchCpu(members: string[], minutes: number): CpuPoint[] {
    const track = this.procs.get(members[0]);
    return track?.size === members.length ? this.collect(minutes, (t, i) => ({ t, cpu: known(track.branch[i]) })) : this.cpu(members, minutes);
  }

  /** CPU of a whole group, or of just the listed members when a filter hides some. */
  groupCpu(by: Grouping, key: string, members: string[], minutes: number): CpuPoint[] {
    const total = this.totals[by].get(key);
    return total?.count === members.length ? this.collect(minutes, (t, i) => ({ t, cpu: known(total.cpu[i]) })) : this.cpu(members, minutes);
  }
}

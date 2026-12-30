import { useMemo } from "react";
import type { Proc } from "./data";
import { kernelSeen, showKernel } from "./prefs";
import { Link } from "./router";

const STATE_NAMES = {
  running: "Running", sleeping: "Sleeping", disk: "Waiting on disk", idle: "Idle kernel threads",
  stopped: "Stopped", zombie: "Zombie", other: "Other",
} as const;
export type ProcState = keyof typeof STATE_NAMES;
const CODES: Record<string, ProcState> = { R: "running", S: "sleeping", D: "disk", I: "idle", T: "stopped", t: "stopped", Z: "zombie" };

export const isKernel = (p: Proc) => kernelSeen() && (p.pid === 2 || p.ppid === 2); // kthreadd and its children
/** Every process has exactly one of these, so the counts add up to the total. */
export const stateOf = (p: Proc): ProcState => CODES[p.state] ?? "other";

function useCounts(procs: Proc[] | null, kernel: boolean) {
  return useMemo(() => {
    const states: Record<ProcState, number> = { running: 0, sleeping: 0, disk: 0, idle: 0, stopped: 0, zombie: 0, other: 0 };
    let total = 0, threads = 0;
    for (const p of procs ?? []) {
      if (!kernel && isKernel(p)) continue;
      total++;
      threads += p.threads;
      states[stateOf(p)]++;
    }
    const shown = (Object.keys(STATE_NAMES) as ProcState[])
      .filter((s) => states[s] > 0 || (s === "idle" ? kernel : s !== "other"));
    return { total, threads, states, shown, text: (n: number) => (procs ? n.toLocaleString() : "–") };
  }, [procs, kernel]);
}

const SHARE = 0.8;
/** Below this, in percent of one thread, a few clock ticks decide the answer, so it means nothing. */
const MIN_CPU = 5;
/** The fewest values that add up to 80% of the total, or null when the total is too small to say. */
function fewest(values: number[], min = 0): number | null {
  const total = values.reduce((a, b) => a + b, 0);
  if (total <= min) return null;
  const goal = total * SHARE * (1 - 1e-9); // rounding must not add a process to an even spread
  let n = 0, sum = 0;
  for (const v of values.sort((a, b) => b - a)) {
    if (sum >= goal) break;
    sum += v;
    n++;
  }
  return n;
}

/** Whether load comes from a few processes or many. Covers the same processes as the counts beside it. */
function Concentration({ procs, kernel }: { procs: Proc[] | null; kernel: boolean }) {
  const [cpu, memory] = useMemo(() => {
    const counted = (procs ?? []).filter((p) => kernel || !isKernel(p));
    return [fewest(counted.map((p) => p.cpu), MIN_CPU), fewest(counted.map((p) => p.rss))];
  }, [procs, kernel]);
  const say = (n: number | null, one: string, many: string, what: string, nothing: string) =>
    !procs ? `– processes ${many} 80% of ${what}.` : n == null ? nothing
      : `${n.toLocaleString()} ${n === 1 ? `process ${one}` : `processes ${many}`} 80% of ${what}.`;
  return (
    <p className="dim concentration" title={`The fewest processes that add up to 80% of what all processes use${kernel ? "" : ", not counting kernel threads"}. Shared memory counts towards every process using it.`}>
      <span>{say(cpu, "accounts for", "account for", "CPU use", "Processes are using almost no CPU.")}</span>{" "}
      <span>{say(memory, "holds", "hold", "process memory", "No process memory to compare.")}</span>
    </p>
  );
}

/** Counts for the whole machine; choosing a state filters the table below. */
export function StateFilter({ procs, kernel, state, onChange }: {
  procs: Proc[] | null; kernel: boolean; state: ProcState | null; onChange: (s: ProcState | null) => void;
}) {
  const { total, threads, states, shown, text } = useCounts(procs, kernel);
  // A chosen state stays on screen when its last process goes, so it can be cleared.
  const tiles = state && !shown.includes(state) ? [...shown, state] : shown;
  return (
    <>
      <div className="stats counts" role="group" aria-label="Filter by state">
        <div><span>Processes</span><strong>{text(total)}</strong></div>
        <div><span>Threads</span><strong>{text(threads)}</strong></div>
        {tiles.map((s) => (
          <button key={s} aria-pressed={state === s} onClick={() => onChange(state === s ? null : s)}>
            <span>{STATE_NAMES[s]}</span><strong>{text(states[s])}</strong>
          </button>
        ))}
      </div>
      <Concentration procs={procs} kernel={kernel} />
      {state === "zombie" && <p className="dim">{ZOMBIE_HELP} Select one in the list or tree to see its parent.</p>}
    </>
  );
}
export const ZOMBIE_HELP = "Zombies have finished and use no CPU or memory, but their parent process hasn't cleared them yet.";

export const nothingFound = (query: string, state: ProcState | null) =>
  !state ? `Nothing matches “${query}”.`
    : query.trim() ? `Nothing in “${STATE_NAMES[state]}” matches “${query}”.` : `Nothing in “${STATE_NAMES[state]}” right now.`;

export function ProcessCountsPanel({ procs }: { procs: Proc[] | null }) {
  const { total, threads, states, shown, text } = useCounts(procs, showKernel());
  const rows: [string, number][] = [["Processes", total], ["Threads", threads], ...shown.map((s): [string, number] => [STATE_NAMES[s], states[s]])];
  return (
    <section className="panel process-counts">
      <header><h2><Link to="processes">Process counts</Link></h2></header>
      <table>
        <tbody>{rows.map(([name, n]) => <tr key={name}><td>{name}</td><td className="n">{text(n)}</td></tr>)}</tbody>
      </table>
      <Concentration procs={procs} kernel={showKernel()} />
    </section>
  );
}

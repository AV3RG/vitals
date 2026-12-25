import { useMemo } from "react";
import type { Proc } from "./data";
import { showKernel } from "./prefs";
import { Link } from "./router";

const STATE_NAMES = {
  running: "Running", sleeping: "Sleeping", disk: "Waiting on disk", idle: "Idle kernel threads",
  stopped: "Stopped", zombie: "Zombie", other: "Other",
} as const;
export type ProcState = keyof typeof STATE_NAMES;
const CODES: Record<string, ProcState> = { R: "running", S: "sleeping", D: "disk", I: "idle", T: "stopped", t: "stopped", Z: "zombie" };

export const isKernel = (p: Proc) => p.pid === 2 || p.ppid === 2; // kthreadd and its children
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
    <section className="panel">
      <header><h2><Link to="processes">Process counts</Link></h2></header>
      <table>
        <tbody>{rows.map(([name, n]) => <tr key={name}><td>{name}</td><td className="n">{text(n)}</td></tr>)}</tbody>
      </table>
    </section>
  );
}

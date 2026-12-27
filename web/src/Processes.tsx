import { ArrowDown, ArrowUp, Check, Copy, X } from "lucide-react";
import { type ReactNode, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type ProcState, StateFilter, ZOMBIE_HELP, isKernel, nothingFound, stateOf } from "./ProcessCounts";
import { type Series, Sparkline, TimeChart } from "./charts";
import type { Proc } from "./data";
import { GROUPS, type Grouping, type ProcHistory, type ProcPoint, procId } from "./history";
import { COLUMN_NAMES, type Column, type Prefs, type SetPrefs, bytes, cpuShare, duration, memBase, pct, procCpu, rate } from "./prefs";

type ValueColumn = Exclude<Column, "command" | "history">;
export type SortKey = "name" | "count" | ValueColumn;
interface Row {
  key: string; name: string; count: number; depth: number; pid?: number; cmd: string;
  cpu: number; rss: number; swap: number; read: number | null; write: number | null; threads: number;
  read_total: number | null; write_total: number | null;
  gpu: number | null; vram: number | null;
  user: string | null; nice: number | null; age: number | null;
  /** History ids of the processes in this row. */
  members: string[];
}
const STATES: Record<string, string> = {
  R: "Running", S: "Sleeping", D: "Waiting on disk", Z: "Zombie", T: "Stopped", I: "Idle", t: "Traced",
};
const VIEWS = [["none", "List"], ["tree", "Tree"], ["app", "By app"], ["folder", "By folder"]] as const;
const plus = (a: number | null, b: number | null) => (a == null ? b : b == null ? a : a + b);
const none = <span className="dim">–</span>;
const io = (v: number | null, format = rate) => (v == null ? <span className="dim" title="Needs root to read">n/a</span> : v ? format(v) : none);
const CELLS: Record<ValueColumn, (r: Row) => ReactNode> = {
  cpu: (r) => procCpu(r.cpu), rss: (r) => bytes(r.rss), swap: (r) => (r.swap ? bytes(r.swap) : none),
  read: (r) => io(r.read), write: (r) => io(r.write),
  read_total: (r) => io(r.read_total, bytes), write_total: (r) => io(r.write_total, bytes), gpu: (r) => io(r.gpu, pct), vram: (r) => io(r.vram, bytes), threads: (r) => r.threads,
  user: (r) => r.user ?? none, nice: (r) => r.nice ?? none, age: (r) => (r.age == null ? none : duration(r.age)),
};

const command = (p: Proc) => p.cmd || (isKernel(p) ? "[kernel thread]" : p.state === "Z" ? "[ended, waiting for its parent to clear it]" : "[no command]");
const gpuSum = (p: Proc, k: "busy" | "vram") => p.gpus && p.gpus.reduce((sum, g) => sum + (g[k] ?? 0), 0);
const single = (p: Proc, depth = 0): Row => ({ ...p, gpu: gpuSum(p, "busy"), vram: gpuSum(p, "vram"), key: String(p.pid), cmd: command(p), count: 1, depth, members: [procId(p)] });

function grouped(procs: Proc[], keyOf: (p: Proc) => string): Row[] {
  const map = new Map<string, Row>();
  for (const p of procs) {
    const key = keyOf(p), r = map.get(key);
    if (!r) {
      map.set(key, { ...single(p), key, name: key, pid: undefined, user: null, nice: null, age: null });
      continue;
    }
    r.count++;
    r.members.push(procId(p));
    r.cpu += p.cpu; r.rss += p.rss; r.swap += p.swap; r.threads += p.threads;
    r.read = plus(r.read, p.read); r.write = plus(r.write, p.write);
    r.read_total = plus(r.read_total, p.read_total); r.write_total = plus(r.write_total, p.write_total);
    r.gpu = plus(r.gpu, gpuSum(p, "busy")); r.vram = plus(r.vram, gpuSum(p, "vram"));
  }
  return [...map.values()];
}

/** Children listed under their parent; anything whose parent is filtered out becomes a root. */
function tree(procs: Proc[], compare: (a: Row, b: Row) => number): Row[] {
  const pids = new Set(procs.map((p) => p.pid));
  const children = new Map<number, Row[]>();
  for (const p of procs) {
    const parent = pids.has(p.ppid) ? p.ppid : 0;
    children.set(parent, [...(children.get(parent) ?? []), single(p)]);
  }
  const out: Row[] = [];
  const visit = (pid: number, depth: number) => {
    for (const r of (children.get(pid) ?? []).sort(compare)) {
      out.push({ ...r, depth });
      visit(r.pid!, depth + 1);
    }
  };
  visit(0, 0);
  return out;
}

const CPU: Series<ProcPoint>[] = [{ label: "CPU", slot: 1, get: (p) => p.cpu && cpuShare(p.cpu) }];
const MEMORY: Series<ProcPoint>[] = [{ label: "Memory", slot: 1, get: (p) => p.rss }];
const DISK: Series<ProcPoint>[] = [
  { label: "Read", slot: 1, get: (p) => p.read },
  { label: "Write", slot: 2, get: (p) => p.write },
];
/** Follows how Linux keeps these counters: see /proc/PID/io in proc.rst, and wait_task_zombie(). */
const TOTALS = "Total read and written count disk use since the process started, plus child processes that ended and were cleared by it. "
  + "Written can include data deleted before it reached the disk.";
const NOTE = "Graphs start when this page opens.";
function Graphs({ proc, history, minutes }: { proc: Proc; history: ProcHistory; minutes: number }) {
  const points = useMemo(() => history.of(procId(proc), minutes), [proc, history, minutes]);
  const chart = { points, minutes };
  return (
    <>
      <p className="dim graph-note">{NOTE}</p>
      <TimeChart {...chart} title="CPU" series={CPU} format={pct} floor={cpuShare(100)} />
      <TimeChart {...chart} title="Memory" series={MEMORY} format={bytes} unit={memBase()} floor={memBase() ** 2} />
      {proc.read == null && proc.write == null
        ? <section className="panel"><header><h2>Disk</h2></header><p className="dim">Not readable for this process.</p></section>
        : <TimeChart {...chart} title="Disk" series={DISK} format={rate} floor={1e5} />}
    </>
  );
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch { /* Refused, or missing because the page is on plain HTTP: try the older way. */ }
  const focused = document.activeElement as HTMLElement | null;
  const area = document.createElement("textarea");
  area.value = text;
  area.readOnly = true;
  area.style.cssText = "position:fixed;top:0;opacity:0";
  document.body.append(area);
  area.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    area.remove();
    focused?.focus({ preventScroll: true });
  }
}

/** The collector cuts command lines at this many characters. */
const CMD_LIMIT = 600;
function CopyCommand({ cmd }: { cmd: string }) {
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    if (!result) return;
    const timer = setTimeout(() => setResult(null), 2500);
    return () => clearTimeout(timer);
  }, [result]);
  const copy = async () => {
    const ok = await copyText(cmd);
    setResult({ ok, text: !ok ? "Could not copy" : [...cmd].length < CMD_LIMIT ? "Copied" : `Copied the first ${CMD_LIMIT} characters` });
  };
  return (
    <>
      <button className="icon" onClick={copy} aria-label="Copy command" title="Copy command">{result?.ok ? <Check /> : <Copy />}</button>
      <span role="status" className="dim">{result?.text}</span>
    </>
  );
}

const sparkLabel = (now: number, peak: number) => `CPU now ${procCpu(now)}, peak ${procCpu(peak)}`;
const HistoryCell = memo(function HistoryCell({ row, group, history, minutes }: { row: Row; group: Grouping | null; history: ProcHistory; minutes: number }) {
  const read = useCallback(
    () => (group ? history.groupCpu(group, row.key, row.members, minutes) : history.cpu(row.members, minutes)).map((p) => ({ t: p.t, v: p.cpu })),
    [row, group, history, minutes],
  );
  return <td className="history"><Sparkline read={read} minutes={minutes} floor={100} label={sparkLabel} /></td>;
});

export function Processes({ procs, history, prefs, set, by: first = "cpu", counts }: {
  procs: Proc[] | null; history: ProcHistory; prefs: Prefs; set: SetPrefs; by?: SortKey; counts?: boolean;
}) {
  const [query, setQuery] = useState("");
  const [state, setState] = useState<ProcState | null>(null);
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: first, desc: true });
  const [extra, setExtra] = useState(0);
  const [selected, setSelected] = useState<number | null>(null);
  const search = useRef<HTMLInputElement>(null);
  const group = prefs.procGroup;
  const grouping = group === "app" || group === "folder" ? group : null;
  const summed = grouping != null;
  const { minutes, full } = history.span(prefs.range);
  const limit = prefs.procRows + extra;

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const typing = /^(INPUT|SELECT|TEXTAREA)$/.test((e.target as HTMLElement).tagName);
      if (e.key === "/" && !typing) { e.preventDefault(); search.current?.focus(); }
      if (e.key === "Escape") setSelected(null);
    };
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, []);

  // Live re-sorting would swap the row under the pointer just before a click,
  // so the order holds while the pointer is over the table.
  const hovering = useRef(false);
  const held = useRef<{ view: string; order: Map<string, number> }>({ view: "", order: new Map() });

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const match = (procs ?? []).filter((p) =>
      (prefs.procKernel || !isKernel(p))
      && (!state || stateOf(p) === state)
      && (!q || `${p.pid} ${p.name} ${p.cmd} ${p.cwd ?? ""} ${p.user}`.toLowerCase().includes(q)));
    const dir = sort.desc ? -1 : 1;
    const compare = (a: Row, b: Row) => {
      const x = a[sort.key], y = b[sort.key];
      const order = typeof x === "string" && typeof y === "string" ? x.localeCompare(y) : Number(x ?? -1) - Number(y ?? -1);
      return dir * (order || 0) || b.rss - a.rss;
    };
    const sorted = group === "tree" ? tree(match, compare)
      : (grouping ? grouped(match, GROUPS[grouping])
        : match.map((p) => single(p))).sort(compare);
    const view = JSON.stringify([q, state, group, sort, prefs.procKernel]);
    const { order } = held.current;
    if (hovering.current && held.current.view === view)
      return sorted.sort((a, b) => (order.get(a.key) ?? Infinity) - (order.get(b.key) ?? Infinity) || 0);
    held.current = { view, order: new Map(sorted.map((r, i) => [r.key, i])) };
    return sorted;
  }, [procs, query, state, group, sort, prefs.procKernel]);

  const detail = selected == null ? null : procs?.find((p) => p.pid === selected);
  const parent = detail && procs?.find((p) => p.pid === detail.ppid);
  const by = (key: SortKey) => setSort((s) => ({ key, desc: s.key === key ? !s.desc : key !== "name" && key !== "user" }));
  const columns = prefs.procColumns.filter((c): c is Exclude<Column, "command"> => c !== "command");
  const showCommand = !summed && prefs.procColumns.includes("command");
  const head = (k: SortKey, label: string) => (
    <th key={k} className={k === "name" ? "name" : "n"} aria-sort={sort.key === k ? (sort.desc ? "descending" : "ascending") : undefined}>
      <button onClick={() => by(k)}>{label}{sort.key === k && (sort.desc ? <ArrowDown /> : <ArrowUp />)}</button>
    </th>
  );

  return (
    <>
      {counts && <StateFilter procs={procs} kernel={prefs.procKernel} state={state} onChange={(s) => { setState(s); setExtra(0); }} />}
      <div className="toolbar">
        <label className="search">
          <input ref={search} value={query} onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter by name, command, folder or PID" aria-label="Filter processes" />
          {query ? <button className="icon" onClick={() => setQuery("")} aria-label="Clear filter"><X /></button> : <kbd>/</kbd>}
        </label>
        <div className="segmented" role="group" aria-label="Process view">
          {VIEWS.map(([k, l]) => <button key={k} aria-pressed={group === k} onClick={() => { set({ procGroup: k }); setExtra(0); }}>{l}</button>)}
        </div>
        <details className="menu">
          <summary className="btn">Columns</summary>
          <div className="popover checks">
            {(Object.entries(COLUMN_NAMES) as [Column, string][]).map(([c, l]) => (
              <label key={c}>
                <input type="checkbox" checked={prefs.procColumns.includes(c)} onChange={() => set({
                  procColumns: (Object.keys(COLUMN_NAMES) as Column[]).filter((k) => (k === c) !== prefs.procColumns.includes(k)),
                })} />{l}
              </label>
            ))}
          </div>
        </details>
        {!full && prefs.procColumns.includes("history") && <span className="dim">CPU history starts when this page opens.</span>}
      </div>
      <section className="panel table-panel">
        <div className="table-wrap">
          <table className={`procs ${showCommand ? "with-command" : ""}`} style={{ minWidth: 230 + columns.length * 96 + (columns.includes("history") ? 68 : 0) + (showCommand ? 260 : 0) }}>
            <thead>
              <tr>
                {head("name", "Name")}
                {columns.map((c) => (c === "history" ? <th key={c} className="history">CPU history, {minutes} min</th> : head(c, COLUMN_NAMES[c])))}
                {summed && head("count", "Processes")}
                {showCommand && <th className="cmd">Command</th>}
              </tr>
            </thead>
            <tbody onPointerEnter={() => { hovering.current = true; }} onPointerLeave={() => { hovering.current = false; }}>
              {rows.slice(0, limit).map((r) => (
                <tr key={r.key} className={r.pid ? "click" : ""} aria-selected={r.pid ? r.pid === selected : undefined}
                  onClick={() => r.pid && setSelected(r.pid)}>
                  <td className="name">
                    <span style={{ paddingLeft: Math.min(r.depth, 10) * 14 }}>
                      {r.pid ? <><button onClick={() => setSelected(r.pid!)}>{r.name}</button> <span className="pid">{r.pid}</span></> : r.name}
                    </span>
                  </td>
                  {columns.map((c) => (c === "history"
                    ? <HistoryCell key={c} row={r} group={grouping} history={history} minutes={minutes} />
                    : <td key={c} className="n">{CELLS[c](r)}</td>))}
                  {summed && <td className="n">{r.count}</td>}
                  {showCommand && <td className="cmd" title={r.cmd}>{r.cmd}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!procs && <p className="empty">Scanning processes…</p>}
        {procs && !rows.length && <p className="empty">{nothingFound(query, state)}</p>}
        <footer>
          <span>
            Showing {Math.min(limit, rows.length)} of {rows.length}. 100% CPU is {prefs.cpuScale === "machine" ? "the whole CPU" : "one full thread"}.
            Shared memory counts towards every process using it.
            {columns.includes("history") && " The top of a history graph is one full thread, or the peak if higher."}
            {(columns.includes("read_total") || columns.includes("write_total"))
              && ` ${TOTALS}${summed ? " Each row adds up only processes running now, so its total can fall when one exits." : ""}`}
          </span>
          {rows.length > limit && <button className="btn" onClick={() => setExtra(extra + 100)}>Show more</button>}
        </footer>
      </section>
      {selected != null && (
        <aside className="drawer" aria-label="Process details">
          <header>
            <h2>{detail?.name ?? "Process ended"}</h2>
            <button className="icon" onClick={() => setSelected(null)} aria-label="Close details"><X /></button>
          </header>
          {detail ? (
            <>
              <dl>
                {([
                  ["PID", detail.pid], ["Parent", parent ? <button className="link" onClick={() => setSelected(parent.pid)}>{parent.name} <span className="pid">{parent.pid}</span></button> : detail.ppid || "None"], ["User", detail.user],
                  ["State", STATES[detail.state] ?? detail.state], ["CPU", procCpu(detail.cpu)],
                  ["Memory", bytes(detail.rss)], ["Swap", bytes(detail.swap)], ["Threads", detail.threads],
                  ["Total read", io(detail.read_total, bytes)], ["Total written", io(detail.write_total, bytes)],
                  ["GPU", io(gpuSum(detail, "busy"), pct)], ["Video memory", io(gpuSum(detail, "vram"), bytes)],
                  ["Niceness", detail.nice], ["Running for", duration(detail.age)],
                ] as const).map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}
              </dl>
              {(detail.read_total != null || detail.write_total != null) && <p className="dim note">{TOTALS}</p>}
              {detail.state === "Z" && <p className="dim note">{ZOMBIE_HELP}</p>}
              <Graphs proc={detail} history={history} minutes={minutes} />
              <h3>Folder</h3><code>{detail.cwd ?? "Not readable"}</code>
              <div className="copy-head"><h3>Command</h3>{detail.cmd && <CopyCommand key={procId(detail)} cmd={detail.cmd} />}</div>
              <code>{command(detail)}</code>
            </>
          ) : <p className="empty">PID {selected} is no longer running.</p>}
        </aside>
      )}
    </>
  );
}

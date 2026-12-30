import { ArrowDown, ArrowUp, Check, ChevronDown, ChevronRight, Copy, LocateFixed, X } from "lucide-react";
import { type ReactNode, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type ProcState, StateFilter, ZOMBIE_HELP, isKernel, nothingFound, stateOf } from "./ProcessCounts";
import { SCAN_GAP_MS, type Series, Sparkline, TimeChart } from "./charts";
import { copyText } from "./copy";
import type { Proc } from "./data";
import { GROUPS, type Grouping, PROC_MINUTES, type ProcHistory, type ProcPoint, parentsOf, procId } from "./history";
import { COLUMN_NAMES, type Column, LEVELS, type Prefs, type SetPrefs, bytes, cpuShare, duration, memBase, pct, procCpu, rate } from "./prefs";

type ValueColumn = Exclude<Column, "command" | "history">;
export type SortKey = "name" | "count" | ValueColumn;
interface Row {
  key: string; name: string; count: number; depth: number; pid?: number; cmd: string;
  cpu: number; rss: number; swap: number; read: number | null; write: number | null; threads: number;
  read_total: number | null; write_total: number | null;
  gpu: number | null; vram: number | null;
  user: string | null; nice: number | null; age: number | null;
  /** History ids of the processes in this row; in the tree its own comes first. */
  members: string[];
  /** The process alone, when the row's numbers include its descendants. */
  own?: Row;
}
const STATES: Record<string, string> = {
  R: "Running", S: "Sleeping", D: "Waiting on disk", Z: "Zombie", T: "Stopped", I: "Idle", t: "Traced",
};
const VIEWS = [["none", "List"], ["tree", "Tree"], ["app", "By app"], ["folder", "By folder"]] as const;
const plus = (a: number | null, b: number | null) => (a == null ? b : b == null ? a : a + b);
const none = <span className="dim">–</span>;
const io = (v: number | null, format = rate) => (v == null ? <span className="dim" title="Needs root to read">n/a</span> : v ? format(v) : none);
/** With memory known, a missing figure isn't about permission. */
const gpuBusy = (busy: number | null, vram: number | null) =>
  busy == null && vram != null ? <span className="dim" title="The driver doesn't report this">n/a</span> : io(busy, pct);
const CELLS: Record<ValueColumn, (r: Row) => ReactNode> = {
  cpu: (r) => procCpu(r.cpu), rss: (r) => bytes(r.rss), swap: (r) => (r.swap ? bytes(r.swap) : none),
  read: (r) => io(r.read), write: (r) => io(r.write),
  read_total: (r) => io(r.read_total, bytes), write_total: (r) => io(r.write_total, bytes), gpu: (r) => gpuBusy(r.gpu, r.vram), vram: (r) => io(r.vram, bytes), threads: (r) => r.threads,
  user: (r) => r.user ?? none, nice: (r) => r.nice ?? none, age: (r) => (r.age == null ? none : duration(r.age)),
};

const command = (p: Proc) => p.cmd || (isKernel(p) ? "[kernel thread]" : p.state === "Z" ? "[ended, waiting for its parent to clear it]" : "[no command]");
const gpuSum = (p: Proc, k: "busy" | "vram") =>
  p.gpus && (k === "busy" && p.gpus.length && p.gpus.every((g) => g.memory_only) ? null : p.gpus.reduce((sum, g) => sum + (g[k] ?? 0), 0));
const single = (p: Proc, depth = 0): Row => ({ ...p, gpu: gpuSum(p, "busy"), vram: gpuSum(p, "vram"), key: String(p.pid), cmd: command(p), count: 1, depth, members: [procId(p)] });

function add(r: Row, p: Proc) {
  r.count++;
  r.members.push(procId(p));
  r.cpu += p.cpu; r.rss += p.rss; r.swap += p.swap; r.threads += p.threads;
  r.read = plus(r.read, p.read); r.write = plus(r.write, p.write);
  r.read_total = plus(r.read_total, p.read_total); r.write_total = plus(r.write_total, p.write_total);
  r.gpu = plus(r.gpu, gpuSum(p, "busy")); r.vram = plus(r.vram, gpuSum(p, "vram"));
}

function grouped(procs: Proc[], keyOf: (p: Proc) => string): Row[] {
  const map = new Map<string, Row>();
  for (const p of procs) {
    const key = keyOf(p), r = map.get(key);
    if (r) add(r, p);
    else map.set(key, { ...single(p), key, name: key, pid: undefined, user: null, nice: null, age: null });
  }
  return [...map.values()];
}

/**
 * Children listed under their parent, whose numbers include them; anything whose parent is filtered out becomes a root.
 * Folded rows are included, so that opening one doesn't have to sort again.
 */
function tree(procs: Proc[], compare: (a: Row, b: Row) => number): Row[] {
  const parents = parentsOf(procs);
  const rows = new Map(procs.map((p) => [p, single(p)]));
  const children = new Map<Row | undefined, Row[]>();
  for (const [p, r] of rows) {
    const parent = rows.get(parents.get(p)!);
    const siblings = children.get(parent);
    if (siblings) siblings.push(r); else children.set(parent, [r]);
    for (let a = parents.get(p); a; a = parents.get(a)) {
      const above = rows.get(a)!;
      above.own ??= single(a);
      add(above, p);
    }
  }
  const out: Row[] = [];
  const visit = (parent: Row | undefined, depth: number) => {
    for (const r of (children.get(parent) ?? []).sort(compare)) {
      r.depth = depth;
      out.push(r);
      visit(r, depth + 1);
    }
  };
  visit(undefined, 0);
  return out;
}

function ancestors(procs: Proc[], p: Proc): string[] {
  const parents = parentsOf(procs), ids: string[] = [];
  for (let a = parents.get(p); a; a = parents.get(a)) ids.push(procId(a));
  return ids;
}

function unfolded(rows: Row[], open: (r: Row) => boolean): Row[] {
  let closed = Infinity; // depth of the closed row being skipped through
  return rows.filter((r) => {
    if (r.depth > closed) return false;
    closed = r.own && !open(r) ? r.depth : Infinity;
    return true;
  });
}

const SUMMED: readonly Column[] = ["cpu", "rss", "swap", "read", "write", "read_total", "write_total", "gpu", "vram", "threads"];
function Cell({ row, column }: { row: Row; column: ValueColumn }) {
  const text = CELLS[column](row);
  if (!row.own || row[column] == null || !SUMMED.includes(column)) return <td className="n">{text}</td>;
  const own = CELLS[column](row.own);
  const alone = row.own[column] == null ? "not readable" : typeof own === "object" ? "0" : own;
  return <td className="n total" title={`Total of ${row.count} processes. This one alone: ${alone}`}>{text}<span className="sr-only"> total</span></td>;
}

const CPU: Series<ProcPoint>[] = [{ label: "CPU", slot: 1, get: (p) => p.cpu && cpuShare(p.cpu) }];
const MEMORY: Series<ProcPoint>[] = [{ label: "Memory", slot: 1, get: (p) => p.rss }];
const DISK: Series<ProcPoint>[] = [
  { label: "Read", slot: 1, get: (p) => p.read },
  { label: "Write", slot: 2, get: (p) => p.write },
];
const GPU: Series<ProcPoint>[] = [{ label: "GPU", slot: 1, get: (p) => p.gpu }];
const VRAM: Series<ProcPoint>[] = [{ label: "Video memory", slot: 1, get: (p) => p.vram }];
/** Follows how Linux keeps these counters: see /proc/PID/io in proc.rst, and wait_task_zombie(). */
const TOTALS = "Total read and written count disk use since the process started, plus child processes that ended and were cleared by it. "
  + "Written can include data deleted before it reached the disk.";
const NOTE = "Graphs start when this page opens.";
function Graphs({ proc, history, minutes }: { proc: Proc; history: ProcHistory; minutes: number }) {
  const points = useMemo(() => history.of(procId(proc), minutes), [proc, history, minutes]);
  const chart = { points, minutes, exact: true, gap: SCAN_GAP_MS, subject: procId(proc) }; // so they agree with the figures above
  // Readings can stop while a GPU sleeps, so this goes by the past and not just by now.
  const load = points.some((p) => p.gpu != null), vram = points.some((p) => p.vram != null);
  return (
    <>
      <p className="dim graph-note">{NOTE}</p>
      <TimeChart {...chart} title="CPU" series={CPU} format={pct} floor={cpuShare(100)} />
      <TimeChart {...chart} title="Memory" series={MEMORY} format={bytes} unit={memBase()} floor={memBase() ** 2} />
      {proc.read == null && proc.write == null
        ? <section className="panel"><header><h2>Disk</h2></header><p className="dim">Not readable for this process.</p></section>
        : <TimeChart {...chart} title="Disk" series={DISK} format={rate} floor={1e5} />}
      {load && <TimeChart {...chart} title="GPU" series={GPU} format={pct} floor={100} />}
      {vram && <TimeChart {...chart} title="Video memory" series={VRAM} format={bytes} unit={memBase()} floor={memBase() ** 2} />}
      {!load && !vram && !proc.gpus && <section className="panel"><header><h2>GPU</h2></header><p className="dim">Not readable for this process.</p></section>}
    </>
  );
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
const HistoryCell = memo(function HistoryCell({ row, group, history, minutes }: { row: Row; group: Grouping | "tree" | null; history: ProcHistory; minutes: number }) {
  const read = useCallback(
    () => (group === "tree" ? history.branchCpu(row.members, minutes) : group ? history.groupCpu(group, row.key, row.members, minutes) : history.cpu(row.members, minutes)).map((p) => ({ t: p.t, v: p.cpu })),
    [row, group, history, minutes],
  );
  return <td className="history"><Sparkline read={read} minutes={minutes} floor={100} label={sparkLabel} /></td>;
});

/** Where rows can be seen: below the top bar and above the follow bar. */
const visibleSpan = (bar: HTMLElement | null) => [
  document.querySelector(".topbar")?.getBoundingClientRect().bottom ?? 0,
  bar?.getBoundingClientRect().top ?? innerHeight,
];
function inView(row: HTMLElement, bar: HTMLElement | null) {
  const { top, bottom } = row.getBoundingClientRect(), [from, to] = visibleSpan(bar);
  return top >= from - 1 && bottom <= to + 1;
}
/** Scrolls as little as needed, but leaves room for the row to move a few places before it has to scroll again. */
function reveal(row: HTMLElement, bar: HTMLElement | null) {
  const { top, bottom, height } = row.getBoundingClientRect(), [from, to] = visibleSpan(bar);
  const room = Math.min(3 * height, (to - from - height) / 2);
  scrollBy({ top: top < from + room ? top - from - room : bottom - to + room, behavior: "instant" });
}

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
  const isTree = group === "tree";
  // Opened or closed by hand, by history id; these win over the chosen level.
  const [toggled, setToggled] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [followed, setFollowed] = useState<{ id: string; pid: number; name: string } | null>(null);
  /** The user went to look at something else, so leave the page where it is until they come back to the followed row. */
  const [away, setAway] = useState(false);
  const followedRow = useRef<HTMLTableRowElement>(null);
  const followBar = useRef<HTMLDivElement>(null);
  /** What the next change to the rows is due to: a request to see the followed row, or to see something else. */
  const intent = useRef<"follow" | "browse" | null>(null);
  const scrolledAt = useRef(-Infinity);
  const filtering = state != null || query.trim() !== "";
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

  const all = useMemo(() => {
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
    const view = JSON.stringify([q, state, group, sort, prefs.procKernel]);
    const { order } = held.current;
    const hold = hovering.current && held.current.view === view;
    const place = (a: Row, b: Row) => (hold && (order.get(a.key) ?? Infinity) - (order.get(b.key) ?? Infinity)) || compare(a, b);
    const sorted = group === "tree" ? tree(match, place)
      : (grouping ? grouped(match, GROUPS[grouping])
        : match.map((p) => single(p))).sort(place);
    if (!hold) held.current = { view, order: new Map(sorted.map((r, i) => [r.key, i])) };
    return sorted;
  }, [procs, query, state, group, sort, prefs.procKernel]);

  const target = followed && procs?.find((p) => procId(p) === followed.id);
  /** Processes above the followed one. Their branches are open unless closed by hand since. */
  const above = useMemo(() => new Set(target && procs ? ancestors(procs, target) : []), [procs, target]);
  const follow = (p: Proc) => {
    intent.current = "follow";
    setFollowed({ id: procId(p), pid: p.pid, name: p.name });
    setAway(false);
    const branch = ancestors(procs ?? [], p);
    setToggled(new Map([...toggled].filter(([id]) => !branch.includes(id))));
  };

  // A filter opens everything, so a match is never hidden inside a closed branch.
  const isOpen = useCallback(
    (r: Row) => filtering || (toggled.get(r.members[0]) ?? (above.has(r.members[0]) || prefs.procLevels === "all" || r.depth < Number(prefs.procLevels))),
    [filtering, toggled, above, prefs.procLevels],
  );
  const rows = useMemo(() => (isTree ? unfolded(all, isOpen) : all), [all, isTree, isOpen]);
  const isFollowed = (r: Row) => !summed && r.members[0] === followed?.id;
  const place = rows.findIndex(isFollowed);
  // Past the limit, the followed row comes last instead of bringing every row before it along.
  const shown = place >= limit ? [...rows.slice(0, limit), rows[place]] : rows.slice(0, limit);

  useLayoutEffect(() => {
    const row = followedRow.current, why = intent.current;
    intent.current = null;
    if (!row) return;
    if ((away && why !== "follow") || inView(row, followBar.current)) return;
    if (why === "follow") reveal(row, followBar.current);
    else if (why === "browse" || document.activeElement === search.current) setAway(true);
    // Not under the pointer, for the same reason the order holds there, nor halfway through a scroll.
    else if (!hovering.current && performance.now() - scrolledAt.current > 500) reveal(row, followBar.current);
  }, [rows, limit, followed]);

  // Following scrolls at once and always ends with the row in view, so only the user can scroll it out.
  useEffect(() => {
    if (!followed) return;
    const scrolled = () => {
      scrolledAt.current = performance.now();
      if (followedRow.current) setAway(!inView(followedRow.current, followBar.current));
    };
    addEventListener("scroll", scrolled, { passive: true });
    return () => removeEventListener("scroll", scrolled);
  }, [followed]);

  /** Why the followed row can't be seen, and what to do about it. */
  const missing = ((): { text: string; label?: string; fix?: () => void } | null => {
    if (!followed || !procs) return null;
    if (!target) return { text: "This process has ended." };
    if (summed) return { text: "This view has no rows for single processes.", label: "Show in list", fix: () => { set({ procGroup: "none" }); follow(target); } };
    if (!all.some(isFollowed)) return { text: "Hidden by the filter.", label: "Clear filter", fix: () => { setQuery(""); setState(null); follow(target); } };
    if (place < 0) return { text: "In a branch you closed.", label: "Open branch", fix: () => follow(target) };
    return away ? { text: "Paused while it is out of view.", label: "Go to row", fix: () => follow(target) } : null;
  })();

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
      {counts && <StateFilter procs={procs} kernel={prefs.procKernel} state={state} onChange={(s) => { intent.current = "browse"; setState(s); setExtra(0); }} />}
      <div className="toolbar">
        <label className="search">
          <input ref={search} value={query} onChange={(e) => { intent.current = "browse"; setQuery(e.target.value); }}
            placeholder="Filter by name, command, folder or PID" aria-label="Filter processes" />
          {query ? <button className="icon" onClick={() => setQuery("")} aria-label="Clear filter"><X /></button> : <kbd>/</kbd>}
        </label>
        <div className="segmented" role="group" aria-label="Process view">
          {VIEWS.map(([k, l]) => <button key={k} aria-pressed={group === k} onClick={() => { set({ procGroup: k }); setExtra(0); }}>{l}</button>)}
        </div>
        {isTree && (
          <select className="btn" aria-label="Tree levels open" value={prefs.procLevels} disabled={filtering}
            title={filtering ? "Everything is open while filtering" : undefined}
            onChange={(e) => { set({ procLevels: e.target.value }); setToggled(new Map()); setExtra(0); }}>
            {LEVELS.map((l) => <option key={l} value={l}>{l === "all" ? "All levels open" : l === "1" ? "1 level open" : `${l} levels open`}</option>)}
          </select>
        )}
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
        {prefs.range > PROC_MINUTES && prefs.procColumns.includes("history") && <span className="dim">CPU history of processes covers {PROC_MINUTES} minutes.</span>}
        {!full && prefs.procColumns.includes("history") && <span className="dim">CPU history starts when this page opens.</span>}
      </div>
      <section className="panel table-panel">
        <div className="table-wrap">
          <table className={`procs ${showCommand ? "with-command" : ""} ${isTree ? "tree" : ""}`} style={{ minWidth: (isTree ? 270 : 230) + columns.length * 96 + (columns.includes("history") ? 68 : 0) + (showCommand ? 260 : 0) }}>
            <thead>
              <tr>
                {head("name", "Name")}
                {columns.map((c) => (c === "history" ? <th key={c} className="history">CPU history, {minutes} min</th> : head(c, COLUMN_NAMES[c])))}
                {summed && head("count", "Processes")}
                {showCommand && <th className="cmd">Command</th>}
              </tr>
            </thead>
            <tbody onPointerEnter={() => { hovering.current = true; }} onPointerLeave={() => { hovering.current = false; }}>
              {shown.map((r, i) => (
                <tr key={r.key} ref={isFollowed(r) ? followedRow : undefined} className={`${r.pid ? "click" : ""} ${isFollowed(r) ? "followed" : ""} ${i >= limit ? "apart" : ""}`} aria-selected={r.pid ? r.pid === selected : undefined}
                  onClick={() => r.pid && setSelected(r.pid)}>
                  <td className="name">
                    <span style={{ paddingLeft: Math.min(r.depth, 10) * 14 }}>
                      {isTree && (r.own && !filtering ? (
                        <button className="fold" aria-expanded={isOpen(r)} aria-label={`Processes under ${r.name}, PID ${r.pid}`}
                          onClick={(e) => { e.stopPropagation(); intent.current = "browse"; setToggled(new Map(toggled).set(r.members[0], !isOpen(r))); }}>
                          {isOpen(r) ? <ChevronDown /> : <ChevronRight />}
                        </button>
                      ) : <span className="fold" />)}
                      {isFollowed(r) && <span className="mark" title="Following this process"><LocateFixed aria-hidden /><span className="sr-only">Following </span></span>}
                      {r.pid ? <><button onClick={() => setSelected(r.pid!)}>{r.name}</button> <span className="pid">{r.pid}</span></> : r.name}
                      {r.own && <span className="pid" title={`Processes under this one: ${r.count - 1}`}>+{r.count - 1}</span>}
                    </span>
                  </td>
                  {columns.map((c) => (c === "history"
                    ? <HistoryCell key={c} row={r} group={isTree ? "tree" : grouping} history={history} minutes={minutes} />
                    : <Cell key={c} row={r} column={c} />))}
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
            Showing {shown.length} of {rows.length}.{place >= limit && ` The last one shown is the followed process, which is number ${place + 1}.`}
            {all.length > rows.length && ` ${all.length - rows.length} more are in closed branches.`}
            {isTree && ` Bold numbers are totals for a process and everything under it${filtering ? " that matches the filter" : ""}, leaving out what can't be read.`}
            {" "}100% CPU is {prefs.cpuScale === "machine" ? "the whole CPU" : "one full thread"}.
            Shared memory counts towards every process using it.
            {columns.includes("history") && " The top of a history graph is one full thread, or the peak if higher."}
            {(columns.includes("read_total") || columns.includes("write_total"))
              && ` ${TOTALS}${summed || isTree ? " Each row adds up only processes running now, so its total can fall when one exits." : ""}`}
          </span>
          {rows.length > limit && <button className="btn" onClick={() => { intent.current = "browse"; setExtra(extra + 100); }}>Show more</button>}
        </footer>
      </section>
      {followed && (
        <div className="follow-bar" ref={followBar} role="group" aria-label="Followed process">
          <LocateFixed aria-hidden />
          <p>
            <b>{target ? "Following" : "Followed"} {target?.name ?? followed.name}</b> <span className="pid">{followed.pid}</span>{" "}
            <span className="dim">
              <span role="status">{missing?.text}</span>
              {!missing && place >= 0 && `Row ${place + 1} of ${rows.length}`}
            </span>
          </p>
          {missing?.fix && <button className="btn" onClick={missing.fix}>{missing.label}</button>}
          <button className="btn" onClick={() => setFollowed(null)}>{target ? "Stop following" : "Dismiss"}</button>
        </div>
      )}
      {selected != null && (
        <aside className="drawer" aria-label="Process details">
          <header>
            <h2>{detail?.name ?? "Process ended"}</h2>
            {detail && (followed?.id === procId(detail)
              ? <button className="btn" onClick={() => setFollowed(null)}>Stop following</button>
              : <button className="btn" title="Keep this process in view as the list re-sorts" onClick={() => follow(detail)}>Follow</button>)}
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
                  ["GPU", gpuBusy(gpuSum(detail, "busy"), gpuSum(detail, "vram"))], ["Video memory", io(gpuSum(detail, "vram"), bytes)],
                  ["Niceness", detail.nice], ["Running for", duration(detail.age)],
                ] as const).map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}
              </dl>
              {isTree && all.some((r) => r.own && r.pid === detail.pid) && <p className="dim note">For this process alone, without the ones under it.</p>}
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

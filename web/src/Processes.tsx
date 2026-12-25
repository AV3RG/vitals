import { ArrowDown, ArrowUp, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { type Proc, bytes, duration, pct, rate } from "./data";

type Group = "none" | "app" | "folder";
export type SortKey = "name" | "cpu" | "rss" | "swap" | "read" | "write";
interface Row {
  key: string; name: string; sub: string; count: number; pid?: number;
  cpu: number; rss: number; swap: number; read: number | null; write: number | null;
}
const STATES: Record<string, string> = {
  R: "Running", S: "Sleeping", D: "Waiting on disk", Z: "Zombie", T: "Stopped", I: "Idle", t: "Traced",
};
const COLS: [SortKey, string][] = [
  ["name", "Name"], ["cpu", "CPU"], ["rss", "Memory"], ["swap", "Swap"], ["read", "Disk read"], ["write", "Disk write"],
];
const home = (p: string) => p.replace(/^\/home\/[^/]+/, "~");
const plus = (a: number | null, b: number | null) => (a == null ? b : b == null ? a : a + b);

function toRows(procs: Proc[], group: Group): Row[] {
  if (group === "none")
    return procs.map((p) => ({ ...p, key: String(p.pid), sub: p.cmd || "[kernel thread]", count: 1 }));
  const map = new Map<string, Row>();
  for (const p of procs) {
    const key = group === "app" ? p.name : p.cwd ? home(p.cwd) : "Not readable (other users)";
    const r = map.get(key);
    if (!r) {
      map.set(key, { key, name: key, sub: "", count: 1, cpu: p.cpu, rss: p.rss, swap: p.swap, read: p.read, write: p.write });
    } else {
      r.count++;
      r.cpu += p.cpu; r.rss += p.rss; r.swap += p.swap;
      r.read = plus(r.read, p.read); r.write = plus(r.write, p.write);
    }
  }
  return [...map.values()];
}

export function Processes({ procs, by: first = "cpu" }: { procs: Proc[] | null; by?: SortKey }) {
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState<Group>("none");
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: first, desc: true });
  const [limit, setLimit] = useState(100);
  const [selected, setSelected] = useState<number | null>(null);
  const search = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const typing = (e.target as HTMLElement).tagName === "INPUT";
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
      !q || `${p.pid} ${p.name} ${p.cmd} ${p.cwd ?? ""} ${p.user}`.toLowerCase().includes(q));
    const dir = sort.desc ? -1 : 1;
    const sorted = toRows(match, group).sort((a, b) =>
      dir * (sort.key === "name" ? a.name.localeCompare(b.name) : (a[sort.key] ?? -1) - (b[sort.key] ?? -1))
      || b.rss - a.rss);
    const view = JSON.stringify([q, group, sort]);
    const { order } = held.current;
    if (hovering.current && held.current.view === view)
      return sorted.sort((a, b) => (order.get(a.key) ?? Infinity) - (order.get(b.key) ?? Infinity) || 0);
    held.current = { view, order: new Map(sorted.map((r, i) => [r.key, i])) };
    return sorted;
  }, [procs, query, group, sort]);

  const detail = selected == null ? null : procs?.find((p) => p.pid === selected);
  const by = (key: SortKey) => setSort((s) => ({ key, desc: s.key === key ? !s.desc : key !== "name" }));

  return (
    <>
      <div className="toolbar">
        <label className="search">
          <input ref={search} value={query} onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter by name, command, folder or PID" aria-label="Filter processes" />
          {query ? <button className="icon" onClick={() => setQuery("")} aria-label="Clear search"><X /></button> : <kbd>/</kbd>}
        </label>
        <div className="segmented" role="group" aria-label="Group processes">
          {([["none", "All"], ["app", "By app"], ["folder", "By folder"]] as const).map(([k, l]) => (
            <button key={k} aria-pressed={group === k} onClick={() => { setGroup(k); setLimit(100); }}>{l}</button>
          ))}
        </div>
      </div>
      <section className="panel table-panel">
        <div className="table-wrap">
          <table className={`procs ${group}`}>
            <thead>
              <tr>
                {COLS.map(([k, label]) => (
                  <th key={k} className={k === "name" ? "name" : "n"}
                    aria-sort={sort.key === k ? (sort.desc ? "descending" : "ascending") : undefined}>
                    <button onClick={() => by(k)}>
                      {label}{sort.key === k && (sort.desc ? <ArrowDown /> : <ArrowUp />)}
                    </button>
                  </th>
                ))}
                <th className={group === "none" ? "cmd" : "n"}>{group === "none" ? "Command" : "Processes"}</th>
              </tr>
            </thead>
            <tbody onPointerEnter={() => { hovering.current = true; }} onPointerLeave={() => { hovering.current = false; }}>
              {rows.slice(0, limit).map((r) => (
                <tr key={r.key} className={r.pid ? "click" : ""} aria-selected={r.pid ? r.pid === selected : undefined}
                  onClick={() => r.pid && setSelected(r.pid)}>
                  <td className="name">
                    {r.pid ? <><button onClick={() => setSelected(r.pid!)}>{r.name}</button> <span className="pid">{r.pid}</span></> : r.name}
                  </td>
                  <td className="n">{pct(r.cpu)}</td>
                  <td className="n">{bytes(r.rss)}</td>
                  <td className="n">{r.swap ? bytes(r.swap) : <span className="dim">–</span>}</td>
                  {[r.read, r.write].map((v, i) => (
                    <td key={i} className="n">{v == null ? <span className="dim" title="Needs root to read">n/a</span> : v ? rate(v) : <span className="dim">–</span>}</td>
                  ))}
                  {group === "none" ? <td className="cmd" title={r.sub}>{r.sub}</td> : <td className="n">{r.count}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!procs && <p className="empty">Scanning processes…</p>}
        {procs && !rows.length && <p className="empty">Nothing matches “{query}”.</p>}
        <footer>
          <span>Showing {Math.min(limit, rows.length)} of {rows.length}. 100% CPU is one full thread. Shared memory counts towards every process using it.</span>
          {rows.length > limit && <button className="btn" onClick={() => setLimit(limit + 100)}>Show more</button>}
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
                  ["PID", detail.pid], ["Parent", detail.ppid], ["User", detail.user],
                  ["State", STATES[detail.state] ?? detail.state], ["CPU", pct(detail.cpu)],
                  ["Memory", bytes(detail.rss)], ["Swap", bytes(detail.swap)], ["Threads", detail.threads],
                  ["Niceness", detail.nice], ["Running for", duration(detail.age)],
                ] as const).map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}
              </dl>
              <h3>Folder</h3><code>{detail.cwd ?? "Not readable"}</code>
              <h3>Command</h3><code>{detail.cmd || "None (kernel thread)"}</code>
            </>
          ) : <p className="empty">PID {selected} is no longer running.</p>}
        </aside>
      )}
    </>
  );
}

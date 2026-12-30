import { useEffect, useState } from "react";
import { Home } from "./Home";
import { steady } from "./Live";
import { Processes, type SortKey } from "./Processes";
import { Settings } from "./Settings";
import { CopyReadings } from "./copy";
import { type Status, useLive } from "./data";
import { Detail } from "./panels";
import { configure, ranges, usePrefs } from "./prefs";
import { Link, PAGES, type Page, usePage } from "./router";
import { useServer } from "./server";

const STATUS: Record<Status, string> = { connecting: "Connecting", live: "Live", lost: "Connection lost", paused: "Paused" };
/** Pages that end with the process list, and the column that matters there. */
const PROCESS_SORT: Partial<Record<Page, SortKey>> = { cpu: "cpu", memory: "rss", disk: "read", processes: "cpu" };

export function App() {
  const server = useServer();
  const keep = server?.history_minutes ?? 15;
  const [prefs, set] = usePrefs(server?.defaults, keep);
  const [paused, setPaused] = useState(false);
  const [editing, setEditing] = useState(false);
  const page = usePage();
  const { points, snap, procs, history, status } = useLive(paused, prefs.refresh, prefs.range, keep);
  const box = snap?.container;
  configure(prefs, box?.cpus ?? snap?.cores.length ?? 1, !box || box.host_processes);

  useEffect(() => { if (page) setEditing(false); }, [page]);
  const cpu = steady(points, (p) => p.cpu);
  useEffect(() => { document.title = cpu == null ? "Vitals" : `${Math.round(cpu)}% CPU – Vitals`; }, [cpu]);

  const view = snap && points.length ? { snap, points, procs, minutes: prefs.range } : null;
  const sort = page && PROCESS_SORT[page];
  return (
    <>
      <header className="topbar">
        <div className="title">
          <h1>
            {page ? <><Link to="">{snap?.host ?? "Vitals"}</Link> <span className="dim">/</span> {PAGES[page]}</> : snap?.host ?? "Vitals"}
          </h1>
          {box && (
            <span className="scope" title="Readings are for the container Vitals runs in, not the whole machine.">
              Container view{(box.host_processes || box.host_network) && `, but ${[box.host_processes && "processes", box.host_network && "network"].filter(Boolean).join(" and ")} of the host`}
            </span>
          )}
          {view && page !== "settings" && <CopyReadings point={view.points[view.points.length - 1]} snap={view.snap} />}
        </div>
        <div className="actions">
          <span className={`status ${status}`} role="status"><i />{STATUS[status]}</span>
          {page !== "settings" && (
            <div className="segmented" role="group" aria-label="Time range">
              {ranges(keep).map((m) => <button key={m} aria-pressed={prefs.range === m} onClick={() => set({ range: m })}>{m} min</button>)}
            </div>
          )}
          {page !== "settings" && <button className="btn" onClick={() => setPaused(!paused)}>{paused ? "Resume" : "Pause"}</button>}
          {!page && !editing && <button className="btn edit" onClick={() => setEditing(true)}>Edit layout</button>}
          {page !== "settings" && <Link to="settings" className="btn">Settings</Link>}
        </div>
      </header>
      <main className={status === "lost" ? "stale" : ""}>
        {page === "settings" ? <Settings prefs={prefs} set={set} server={server} points={points} snap={snap} />
          : !view ? <p className="empty">{status === "lost" ? "Can't reach the vitals service. Retrying…" : "Waiting for the first sample…"}</p>
          : !page ? <Home key={String(editing)} {...view} prefs={prefs} set={set} editing={editing} setEditing={setEditing} />
          : (
            <>
              <Detail key={page} {...view} page={page} prefs={prefs} set={set} />
              {sort && <Processes key={page} procs={procs} history={history} prefs={prefs} set={set} by={sort} counts={page === "processes"} />}
            </>
          )}
      </main>
    </>
  );
}

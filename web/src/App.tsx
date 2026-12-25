import { CircleAlert, TriangleAlert } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Processes } from "./Processes";
import { Link, PAGES, type Page, usePage } from "./router";
import { Meter, type Series, ThreadCharts, TimeChart } from "./charts";
import {
  type Point, type Prefs, type Proc, type Snapshot, type Status,
  bytes, diagnose, duration, pct, rate, rpm, temp, useLive, usePrefs,
} from "./data";

// Defined once so the memoised charts don't see new props every render.
const CPU: Series[] = [
  { label: "Apps", slot: 1, get: (p) => p.user },
  { label: "Kernel", slot: 2, get: (p) => p.system },
  { label: "Waiting on disk", slot: 3, get: (p) => p.iowait },
];
const MEMORY: Series[] = [
  { label: "RAM", slot: 1, get: (p) => p.mem_used },
  { label: "Swap", slot: 2, get: (p) => p.swap_used },
];
const DISK: Series[] = [
  { label: "Read", slot: 1, get: (p) => p.disk_read },
  { label: "Write", slot: 2, get: (p) => p.disk_write },
];
const SWAP: Series[] = [
  { label: "From swap", slot: 1, get: (p) => p.swap_in },
  { label: "To swap", slot: 2, get: (p) => p.swap_out },
];
const NET: Series[] = [
  { label: "Down", slot: 1, get: (p) => p.net_rx },
  { label: "Up", slot: 2, get: (p) => p.net_tx },
];
const PRESSURE: Series[] = [
  { label: "CPU", slot: 1, get: (p) => p.psi_cpu },
  { label: "Memory", slot: 2, get: (p) => p.psi_mem },
  { label: "Disk", slot: 3, get: (p) => p.psi_io },
];
const TEMP: Series[] = [{ label: "CPU", slot: 1, get: (p) => p.cpu_temp }];
const [CPU_STALL, MEM_STALL, DISK_STALL] = PRESSURE.map((s) => [{ ...s, label: "Stalled" }]);
const LATENCY: Series[] = [{ label: "Average wait", slot: 1, get: (p) => p.disk_wait_ms }];
const ms = (v: number) => `${v < 10 ? v.toFixed(1) : Math.round(v)} ms`;

function Stat({ to, label, value, sub }: { to: Page; label: string; value: string; sub: string }) {
  return <Link to={to}><span>{label}</span><strong>{value}</strong><span>{sub}</span></Link>;
}

function Alerts({ snap, points }: { snap: Snapshot; points: Point[] }) {
  const found = diagnose(snap, points);
  if (!found.length) return null;
  return (
    <ul className="alerts">
      {found.map((f) => (
        <li key={f.title} className={f.level}>
          {f.level === "critical" ? <CircleAlert aria-label="Critical" /> : <TriangleAlert aria-label="Warning" />}
          <b>{f.title}</b> <span>{f.detail}</span>
        </li>
      ))}
    </ul>
  );
}

function TopApps({ procs }: { procs: Proc[] | null }) {
  const rows = useMemo(() => {
    const map = new Map<string, { name: string; count: number; cpu: number; mem: number; swap: number; io: number }>();
    for (const p of procs ?? []) {
      const r = map.get(p.name) ?? { name: p.name, count: 0, cpu: 0, mem: 0, swap: 0, io: 0 };
      r.count++; r.cpu += p.cpu; r.mem += p.rss; r.swap += p.swap; r.io += (p.read ?? 0) + (p.write ?? 0);
      map.set(p.name, r);
    }
    return [...map.values()].sort((a, b) => b.cpu - a.cpu || b.mem - a.mem).slice(0, 10);
  }, [procs]);
  return (
    <section className="panel table-panel">
      <header><h2>Top applications by CPU</h2><Link to="processes">All processes</Link></header>
      <div className="table-wrap">
        <table>
          <thead><tr><th>Name</th><th className="n">Processes</th><th className="n">CPU</th><th className="n">Memory</th><th className="n">Swap</th><th className="n">Disk</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.name}>
                <td>{r.name}</td><td className="n">{r.count}</td><td className="n">{pct(r.cpu)}</td><td className="n">{bytes(r.mem)}</td>
                <td className="n">{r.swap ? bytes(r.swap) : <span className="dim">–</span>}</td>
                <td className="n">{r.io ? rate(r.io) : <span className="dim">–</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!procs && <p className="empty">Scanning processes…</p>}
    </section>
  );
}

const FAN_NAMES: Record<string, string> = { cpu_fan: "CPU fan", gpu_fan: "GPU fan" };
function useFanSeries(snap: Snapshot) {
  const names = snap.fans.slice(0, 3).map((f) => FAN_NAMES[f.label] ?? f.label).join("\n");
  return useMemo<Series[]>(
    () => names.split("\n").filter(Boolean).map((label, i) => ({ label, slot: (i + 1) as 1 | 2 | 3, get: (p) => p.fans[i] })),
    [names],
  );
}

function Facts({ items }: { items: [string, string | null | undefined][] }) {
  return <dl className="facts">{items.filter(([, v]) => v).map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>;
}

function Sensors({ snap, link }: { snap: Snapshot; link?: boolean }) {
  return (
    <section className="panel">
      <header><h2>{link ? <Link to="cooling">Temperature sensors</Link> : "Temperature sensors"}</h2></header>
      <table>
        <tbody>
          {snap.temps.map((s, i) => <tr key={i}><td>{s.chip} <span className="dim">{s.label}</span></td><td className="n">{temp(s.value)}</td></tr>)}
        </tbody>
      </table>
    </section>
  );
}

function Storage({ snap, link }: { snap: Snapshot; link?: boolean }) {
  return (
    <section className="panel">
      <header><h2>{link ? <Link to="disk">Storage</Link> : "Storage"}</h2></header>
      <div className="stack">
        {snap.mounts.map((m) => (
          <Meter key={m.path} value={(m.used / m.total) * 100} label={m.path} right={`${bytes(m.used)} of ${bytes(m.total)}`} />
        ))}
      </div>
    </section>
  );
}

function GraphicsAndBattery({ snap }: { snap: Snapshot }) {
  return (
    <section className="panel">
      <header><h2>Graphics and battery</h2></header>
      <table>
        <tbody>
          {snap.gpus.map((g, i) => (
            <tr key={i}>
              <td>{g.name}</td>
              <td className="n">{g.asleep ? <span className="dim">Asleep</span> : <>
                {g.busy != null && pct(g.busy)}
                {g.vram_used != null && g.vram_total != null && <span className="dim"> {bytes(g.vram_used)} of {bytes(g.vram_total)}</span>}
              </>}</td>
            </tr>
          ))}
          {snap.battery && <>
            <tr><td>Battery</td><td className="n">{snap.battery.percent}% <span className="dim">{snap.battery.status.toLowerCase()}</span></td></tr>
            {snap.battery.health != null && <tr><td>Battery health</td><td className="n">{pct(snap.battery.health)} <span className="dim">of original capacity</span></td></tr>}
          </>}
        </tbody>
      </table>
    </section>
  );
}

interface ViewProps { snap: Snapshot; points: Point[]; procs: Proc[] | null; minutes: number }

function Home({ snap, points, procs, minutes }: ViewProps) {
  const now = points[points.length - 1];
  const chart = { points, minutes };
  return (
    <>
      <Alerts snap={snap} points={points} />
      <div className="stats">
        <Stat to="cpu" label="CPU" value={pct(now.cpu)} sub={`Load ${snap.load.map((l) => l.toFixed(1)).join("  ")}`} />
        <Stat to="memory" label="Memory" value={pct((now.mem_used / snap.mem_total) * 100)} sub={`${bytes(snap.mem_available)} available`} />
        <Stat to="memory" label="Swap" value={snap.swap_total ? pct((now.swap_used / snap.swap_total) * 100) : "Off"} sub={`${bytes(now.swap_used)} of ${bytes(snap.swap_total)}`} />
        <Stat to="disk" label="Disk busy" value={pct(now.disk_util)} sub={`${ms(now.disk_wait_ms)} per request`} />
        <Stat to="cooling" label="CPU temperature" value={now.cpu_temp == null ? "–" : temp(now.cpu_temp)} sub={now.cpu_temp == null ? "No sensor" : "Package"} />
        <Stat to="cooling" label="Fans" value={now.fans.length ? rpm(Math.max(...now.fans)) : "–"} sub={now.fans.length ? now.fans.map((f) => f.toLocaleString()).join(" / ") : "No sensor"} />
      </div>
      <div className="panels three">
        <TimeChart {...chart} to="cpu" title="CPU" series={CPU} format={pct} max={100} hint="Share of total capacity" />
        <TimeChart {...chart} to="memory" title="Memory" series={MEMORY} format={bytes} unit={1024} hint="In use, not counting cache" />
        <TimeChart {...chart} title="Time stalled" series={PRESSURE} format={pct} max={100} hint="Share of time some work was stuck waiting, 10 second average" />
        <TimeChart {...chart} to="disk" title="Disk throughput" series={DISK} format={rate} floor={1e6} />
        <TimeChart {...chart} to="memory" title="Swap throughput" series={SWAP} format={rate} floor={1e6} />
        <TimeChart {...chart} to="network" title="Network" series={NET} format={rate} floor={1e5} hint="Physical interfaces only" />
      </div>
      <TopApps procs={procs} />
      <div className="panels three">
        <Sensors snap={snap} link />
        <Storage snap={snap} link />
        <GraphicsAndBattery snap={snap} />
      </div>
      <Facts items={[["Processor", snap.cpu_model], ["Kernel", snap.kernel], ["Uptime", duration(snap.uptime)], ["Power profile", snap.power_profile], ["CPU governor", snap.governor]]} />
    </>
  );
}

function Detail({ page, snap, points, procs, minutes }: ViewProps & { page: Page }) {
  const now = points[points.length - 1];
  const chart = { points, minutes };
  const fans = useFanSeries(snap);
  const stalled = { ...chart, title: "Time stalled", format: pct, max: 100, hint: "Share of time some work was stuck waiting, 10 second average" };
  switch (page) {
    case "cpu":
      return (
        <>
          <Facts items={[["Processor", snap.cpu_model], ["Load, 1 / 5 / 15 min", snap.load.join(" / ")], ["Threads", String(snap.cores.length)], ["Power profile", snap.power_profile], ["Governor", snap.governor]]} />
          <div className="panels two">
            <TimeChart {...chart} title="Usage" series={CPU} format={pct} max={100} />
            <TimeChart {...stalled} series={CPU_STALL} />
          </div>
          <ThreadCharts {...chart} mhz={snap.core_mhz} />
          <Processes procs={procs} by="cpu" />
        </>
      );
    case "memory":
      return (
        <>
          <Facts items={[["Installed", bytes(snap.mem_total)], ["In use", bytes(now.mem_used)], ["Available", bytes(snap.mem_available)], ["Cache", bytes(snap.mem_cached)], ["Swap", `${bytes(now.swap_used)} of ${bytes(snap.swap_total)}`]]} />
          <div className="panels three">
            <TimeChart {...chart} title="In use" series={MEMORY} format={bytes} unit={1024} />
            <TimeChart {...chart} title="Swap throughput" series={SWAP} format={rate} floor={1e6} />
            <TimeChart {...stalled} series={MEM_STALL} />
          </div>
          <Processes procs={procs} by="rss" />
        </>
      );
    case "disk":
      return (
        <>
          <div className="panels three">
            <TimeChart {...chart} title="Throughput" series={DISK} format={rate} floor={1e6} />
            <TimeChart {...chart} title="Response time" series={LATENCY} format={ms} floor={5} hint="Average time per request, including queueing" />
            <TimeChart {...stalled} series={DISK_STALL} />
          </div>
          <Storage snap={snap} />
          <Processes procs={procs} by="read" />
        </>
      );
    case "network":
      return (
        <>
          <TimeChart {...chart} title="Throughput" series={NET} format={rate} floor={1e5} hint="Physical interfaces only" />
          <section className="panel table-panel">
            <table>
              <thead><tr><th>Interface</th><th className="n">Down</th><th className="n">Up</th></tr></thead>
              <tbody>{snap.ifaces.map((i) => <tr key={i.name}><td>{i.name}</td><td className="n">{rate(i.rx)}</td><td className="n">{rate(i.tx)}</td></tr>)}</tbody>
            </table>
          </section>
        </>
      );
    case "cooling":
      return (
        <>
          <div className={`panels ${fans.length ? "two" : ""}`}>
            <TimeChart {...chart} title="CPU temperature" series={TEMP} format={temp} max={100} />
            {fans.length > 0 && <TimeChart {...chart} title="Fan speed" series={fans} format={rpm} floor={1000} />}
          </div>
          <Sensors snap={snap} />
        </>
      );
    case "processes":
      return <Processes procs={procs} />;
  }
}

const THEMES = [["system", "System"], ["light", "Light"], ["dark", "Dark"], ["midnight", "Black"]] as const;
const ACCENTS = ["blue", "violet", "green", "orange", "pink"] as const;

function Appearance({ prefs, set }: { prefs: Prefs; set: (p: Partial<Prefs>) => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: Event) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    addEventListener("pointerdown", away);
    addEventListener("keydown", esc);
    return () => { removeEventListener("pointerdown", away); removeEventListener("keydown", esc); };
  }, [open]);
  return (
    <div className="menu" ref={box}>
      <button className="btn" onClick={() => setOpen(!open)} aria-expanded={open}>Appearance</button>
      {open && (
        <div className="popover">
          <h3>Theme</h3>
          <div className="segmented fill">
            {THEMES.map(([k, l]) => <button key={k} aria-pressed={prefs.theme === k} onClick={() => set({ theme: k })}>{l}</button>)}
          </div>
          <h3>Accent</h3>
          <div className="swatches">
            {ACCENTS.map((a) => <button key={a} data-accent={a} aria-pressed={prefs.accent === a} aria-label={a} title={a} onClick={() => set({ accent: a })} />)}
          </div>
          <h3>Density</h3>
          <div className="segmented fill">
            {(["comfortable", "compact"] as const).map((d) => <button key={d} aria-pressed={prefs.density === d} onClick={() => set({ density: d })}>{d === "compact" ? "Compact" : "Comfortable"}</button>)}
          </div>
        </div>
      )}
    </div>
  );
}

const STATUS: Record<Status, string> = { connecting: "Connecting", live: "Live", lost: "Connection lost", paused: "Paused" };

export function App() {
  const [prefs, set] = usePrefs();
  const [paused, setPaused] = useState(false);
  const page = usePage();
  const { points, snap, procs, status } = useLive(paused);

  const cpu = points.at(-1)?.cpu;
  useEffect(() => { document.title = cpu == null ? "Vitals" : `${Math.round(cpu)}% CPU – Vitals`; }, [cpu]);

  return (
    <>
      <header className="topbar">
        <h1>
          {page ? <><Link to="">{snap?.host ?? "Vitals"}</Link> <span className="dim">/</span> {PAGES[page]}</> : snap?.host ?? "Vitals"}
        </h1>
        <div className="actions">
          <span className={`status ${status}`} role="status"><i />{STATUS[status]}</span>
          {page !== "processes" && (
            <div className="segmented" role="group" aria-label="Time range">
              {[1, 5, 15].map((m) => <button key={m} aria-pressed={prefs.range === m} onClick={() => set({ range: m })}>{m} min</button>)}
            </div>
          )}
          <button className="btn" onClick={() => setPaused(!paused)}>{paused ? "Resume" : "Pause"}</button>
          <Appearance prefs={prefs} set={set} />
        </div>
      </header>
      <main className={status === "lost" ? "stale" : ""}>
        {!snap || !points.length
          ? <p className="empty">{status === "lost" ? "Can't reach the vitals service. Retrying…" : "Waiting for the first sample…"}</p>
          : page ? <Detail key={page} page={page} snap={snap} points={points} procs={procs} minutes={prefs.range} />
          : <Home snap={snap} points={points} procs={procs} minutes={prefs.range} />}
      </main>
    </>
  );
}

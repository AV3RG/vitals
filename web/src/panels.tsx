import { CircleAlert, TriangleAlert } from "lucide-react";
import { type ReactNode, useMemo } from "react";
import { DiskMenu } from "./DiskMenu";
import { Live, steady } from "./Live";
import { MemoryBreakdown } from "./MemoryBreakdown";
import { ProcessCountsPanel, isKernel } from "./ProcessCounts";
import { Meter, type Series, SmallCharts, TimeChart } from "./charts";
import { type Gpu, type Iface, type Point, type Proc, type Snapshot, diagnose, ifaceRate, nameSensors } from "./data";
import { type Prefs, type SetPrefs, bytes, count, duration, isHidden, memBase, mhz, ms, netRate, pct, procCpu, rate, rpm, showKernel, temp, watts } from "./prefs";
import { Link, type Page } from "./router";

export interface ViewProps { snap: Snapshot; points: Point[]; procs: Proc[] | null; minutes: number }

// Defined once so the memoised charts don't see new props every render.
const CPU: Series[] = [
  { label: "Apps", slot: 1, get: (p) => p.user },
  { label: "Kernel", slot: 2, get: (p) => p.system },
  { label: "Waiting on disk", slot: 3, get: (p) => p.iowait },
];
const CPU_POWER: Series[] = [{ label: "Power", slot: 1, get: (p) => p.cpu_watts }];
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
const [CPU_STALL, MEM_STALL, DISK_STALL] = PRESSURE.map((s) => [{ ...s, label: "Stalled" }]);
const LATENCY: Series[] = [{ label: "Average wait", slot: 1, get: (p) => p.disk_wait_ms }];
// Separate graphs: there are several times more threads, which would flatten the process line.
const PROCESSES: Series[] = [{ label: "Processes", slot: 1, get: (p) => p.proc_total }];
const PROC_THREADS: Series[] = [{ label: "Threads", slot: 1, get: (p) => p.thread_total }];
function Stat({ to, label, value, sub }: { to: Page; label: string; value: ReactNode; sub: string }) {
  return <Link to={to}><span>{label}</span><strong>{value}</strong><span>{sub}</span></Link>;
}

export function Alerts({ snap, points, prefs }: { snap: Snapshot; points: Point[]; prefs: Prefs }) {
  const found = prefs.alerts ? diagnose(snap, points, prefs) : [];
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

const FAN_NAMES: Record<string, string> = { cpu_fan: "CPU fan", gpu_fan: "GPU fan" };
function useFanSeries(snap: Snapshot) {
  const names = snap.fans.slice(0, 3).map((f) => FAN_NAMES[f.label] ?? f.label).join("\n");
  return useMemo<Series[]>(
    () => names.split("\n").filter(Boolean).map((label, i) => ({ label, slot: (i + 1) as 1 | 2 | 3, get: (p) => p.fans[i] })),
    [names],
  );
}

/** The three parts worth watching together; every sensor is on its own page. */
function useTempSeries(snap: Snapshot) {
  const picked = nameSensors(snap.temps).filter((s) => ["CPU", "Graphics", "SSD"].includes(s.name)).map((s) => `${s.name}\t${s.id}`).join("\n");
  return useMemo<Series[]>(
    () => picked.split("\n").filter(Boolean).map((line) => {
      const [label, id] = line.split("\t");
      return { label, slot: label === "CPU" ? 1 : label === "Graphics" ? 2 : 3, get: (p) => p.temps[id] } satisfies Series;
    }).sort((a, b) => a.slot - b.slot),
    [picked],
  );
}

/** Load of the first three GPUs; all of them are on the GPU page. */
function useGpuSeries(snap: Snapshot) {
  const picked = snap.gpus.filter((g) => g.supported).slice(0, 3).map((g) => `${g.name}\t${g.id}\t${g.asleep ? "Asleep" : "–"}`).join("\n");
  return useMemo<Series[]>(
    () => picked.split("\n").filter(Boolean).map((line, i) => {
      const [label, id, none] = line.split("\t");
      return { label, none, slot: (i + 1) as 1 | 2 | 3, get: (p) => p.gpus[id]?.busy };
    }),
    [picked],
  );
}

function Facts({ items }: { items: [string, string | false | null | undefined][] }) {
  return <dl className="facts">{items.filter(([, v]) => v).map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>;
}

type AppRow = { name: string; count: number; cpu: number; mem: number; swap: number; io: number };
function TopApps({ title, procs, by }: { title: string; procs: Proc[] | null; by: (r: AppRow) => number }) {
  const rows = useMemo(() => {
    const map = new Map<string, AppRow>();
    for (const p of procs ?? []) {
      const r = map.get(p.name) ?? { name: p.name, count: 0, cpu: 0, mem: 0, swap: 0, io: 0 };
      r.count++; r.cpu += p.cpu; r.mem += p.rss; r.swap += p.swap; r.io += (p.read ?? 0) + (p.write ?? 0);
      map.set(p.name, r);
    }
    return [...map.values()].sort((a, b) => by(b) - by(a) || b.mem - a.mem).slice(0, 25);
  }, [procs, by]);
  return (
    <section className="panel table-panel">
      <header><h2>{title}</h2><Link to="processes">All processes</Link></header>
      <div className="table-wrap">
        <table className="apps">
          <thead><tr><th>Name</th><th className="n short">Count</th><th className="n short">CPU</th><th className="n">Memory</th><th className="n">Swap</th><th className="n">Disk</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.name}>
                <td>{r.name}</td><td className="n">{r.count}</td><td className="n">{procCpu(r.cpu)}</td><td className="n">{bytes(r.mem)}</td>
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
const byCpu = (r: AppRow) => r.cpu;
const byMemory = (r: AppRow) => r.mem;
const byDisk = (r: AppRow) => r.io;

function Sensors({ snap }: { snap: Snapshot }) {
  return (
    <section className="panel">
      <header><h2><Link to="temperature">Temperature sensors</Link></h2></header>
      <table>
        <tbody>
          {nameSensors(snap.temps).map((s) => <tr key={s.id}><td>{s.name} <span className="dim">{s.chip} {s.label}</span></td><td className="n">{temp(s.value)}</td></tr>)}
        </tbody>
      </table>
    </section>
  );
}

function Storage({ snap }: { snap: Snapshot }) {
  const shown = snap.mounts.filter((m) => !isHidden(m));
  const hidden = snap.mounts.length - shown.length;
  return (
    <section className="panel">
      <header><h2><Link to="disk">Storage</Link></h2>{hidden > 0 && <Link to="disk">{hidden} hidden</Link>}</header>
      {hidden > 0 && !shown.length && <p className="empty">All disks are hidden.</p>}
      <div className="stack">
        {shown.map((m) => (
          <Meter key={m.path} value={(m.used / m.total) * 100} label={m.path} right={`${bytes(m.used)} of ${bytes(m.total)}`} />
        ))}
      </div>
    </section>
  );
}

const NO_READING = <span className="dim">–</span>;
function Mounts({ snap, prefs, set }: { snap: Snapshot; prefs: Prefs; set: SetPrefs }) {
  const shown = snap.mounts.filter((m) => !isHidden(m));
  return (
    <section className="panel table-panel">
      <header><h2>Storage</h2><DiskMenu mounts={snap.mounts} prefs={prefs} set={set} /></header>
      {snap.mounts.length > 0 && !shown.length && <p className="empty">All disks are hidden. Use Choose disks to show them again.</p>}
      {shown.length > 0 && <div className="table-wrap">
        <table className="mounts">
          <thead><tr><th>Mounted at</th><th>Device</th><th className="space">Space</th><th className="n">Read</th><th className="n">Write</th><th className="n">Busy</th></tr></thead>
          <tbody>
            {shown.map((m) => (
              <tr key={m.device}>
                <td>
                  {m.path}
                  {m.shared.length > 0 && <div className="dim" title={m.shared.join("\n")}>Activity shared with {m.shared.slice(0, 3).join(", ")}{m.shared.length > 3 && ` and ${m.shared.length - 3} more`}</div>}
                </td>
                <td>{m.device.replace("/dev/", "")} {m.block && !m.device.endsWith(`/${m.block}`) && <span className="dim">{m.block}</span>}</td>
                <td><Meter value={(m.used / m.total) * 100} label={`${bytes(m.used)} used`} right={`of ${bytes(m.total)}`} /></td>
                <td className="n">{m.activity ? rate(m.activity.read) : NO_READING}</td>
                <td className="n">{m.activity ? rate(m.activity.write) : NO_READING}</td>
                <td className="n">{m.activity ? pct(m.activity.util) : NO_READING}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>}
      <footer>Read, write and busy are for the whole device, whichever mount caused them. A dash means the device can't be measured.</footer>
    </section>
  );
}

function BatteryRows({ battery: b }: { battery: NonNullable<Snapshot["battery"]> }) {
  const [using, charging] = [b.status === "Discharging", b.status === "Charging"];
  // Charging pauses a little below the limit, and what the status says then differs by laptop.
  const held = !using && !charging && b.limit != null && b.percent >= b.limit - 5 && b.percent <= b.limit + 1;
  const time = b.time_left ?? b.time_to_charge;
  return <>
    <tr><td>Battery</td><td className="n">{b.percent}% <span className="dim">{held ? `held at its ${b.limit}% limit` : b.status.toLowerCase()}</span></td></tr>
    {time != null && <tr><td>Battery time</td><td className="n">{duration(time)} <span className="dim">{using ? "left" : b.limit != null ? `until its ${b.limit}% limit` : "until full"}</span></td></tr>}
    {b.watts != null && <tr><td>Battery power</td><td className="n">{watts(b.watts)} <span className="dim">{using ? "being used" : charging && "going in"}</span></td></tr>}
    {b.health != null && <tr><td>Battery health</td><td className="n">{pct(b.health)} <span className="dim">of original capacity</span></td></tr>}
  </>;
}

function GraphicsAndBattery({ snap }: { snap: Snapshot }) {
  return (
    <section className="panel">
      <header><h2><Link to="gpu">Graphics and battery</Link></h2></header>
      <table>
        <tbody>
          {snap.gpus.map((g) => (
            <tr key={g.id}>
              <td>{g.name}</td>
              <td className="n">{g.asleep || g.resting ? <span className="dim">{g.asleep ? "Asleep" : "Not read"}</span> : <>
                {g.busy != null && pct(g.busy)}
                {g.vram_used != null && g.vram_total != null && <span className="dim"> {bytes(g.vram_used)} of {bytes(g.vram_total)}</span>}
              </>}</td>
            </tr>
          ))}
          {snap.battery && <BatteryRows battery={snap.battery} />}
        </tbody>
      </table>
    </section>
  );
}

function Interfaces({ snap }: { snap: Snapshot }) {
  return (
    <section className="panel">
      <header><h2><Link to="network">Network interfaces</Link></h2></header>
      <table>
        <thead><tr><th>Name</th><th className="n">Down</th><th className="n">Up</th></tr></thead>
        <tbody>{snap.ifaces.filter((i) => i.physical).map((i) => <tr key={i.name}><td>{i.name} <span className="dim">{i.kind}</span></td><td className="n">{netRate(i.rx)}</td><td className="n">{netRate(i.tx)}</td></tr>)}</tbody>
      </table>
    </section>
  );
}

const STATES: Record<string, string> = { up: "Up", down: "Down", unknown: "Not reported", dormant: "Waiting", lowerlayerdown: "Link down", notpresent: "Missing", testing: "Testing" };
const NET_NOTE = "Physical interfaces only. Docker and VPN traffic to other machines also crosses one of these, so adding it would count it twice.";
const inOut = (rx: number, tx: number) => (rx || tx ? `${rx.toLocaleString()} in, ${tx.toLocaleString()} out` : "0");

function IfaceChart({ name, kind, since, points, minutes }: Pick<Iface, "name" | "kind" | "since"> & Pick<ViewProps, "points" | "minutes">) {
  const series = useMemo<Series[]>(() => [
    { label: "Down", slot: 1, get: (p) => ifaceRate({ name, since }, p, 0) },
    { label: "Up", slot: 2, get: (p) => ifaceRate({ name, since }, p, 1) },
  ], [name, since]);
  return <TimeChart points={points} minutes={minutes} title={kind ? `${name} (${kind})` : name} series={series} format={netRate} floor={1e4} />;
}

function Network({ snap, points, minutes, prefs, set }: ViewProps & { prefs: Prefs; set: SetPrefs }) {
  const start = points[points.length - 1].t - minutes * 60_000;
  const visible = points.filter((p) => p.t >= start);
  const peak = (i: Iface, dir: 0 | 1) => visible.reduce((m, p) => Math.max(m, ifaceRate(i, p, dir) ?? 0), 0);
  const virtual = snap.ifaces.filter((i) => !i.physical).length;
  const rows = snap.ifaces.filter((i) => i.physical || prefs.netVirtual).map((i) => ({ ...i, peakDown: peak(i, 0), peakUp: peak(i, 1) }));
  return (
    <>
      <section className="panel table-panel">
        <header>
          <h2>Interfaces</h2>
          {virtual > 0 && (
            <label className="check">
              <input type="checkbox" role="switch" checked={prefs.netVirtual} onChange={(e) => set({ netVirtual: e.target.checked })} />
              Show virtual interfaces ({virtual})
            </label>
          )}
        </header>
        <div className="table-wrap">
          <table className="ifaces">
            <thead>
              <tr>
                <th>Name</th><th>State</th><th>Addresses</th>
                <th className="n">Down</th><th className="n">Up</th><th className="n">Peak down</th><th className="n">Peak up</th>
                <th className="n">Received</th><th className="n">Sent</th><th className="n">Errors</th><th className="n">Drops</th><th className="n">Link speed</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((i) => (
                <tr key={i.name}>
                  <td>{i.name} <span className="dim">{i.kind}</span></td>
                  <td>{STATES[i.state] ?? i.state}</td>
                  <td>{[...i.ipv4, ...i.ipv6].map((a) => <div key={a}>{a}</div>)}{!i.ipv4.length && !i.ipv6.length && <span className="dim">–</span>}</td>
                  <td className="n">{netRate(i.rx)}</td><td className="n">{netRate(i.tx)}</td>
                  <td className="n">{netRate(i.peakDown)}</td><td className="n">{netRate(i.peakUp)}</td>
                  <td className="n">{bytes(i.rx_bytes)}</td><td className="n">{bytes(i.tx_bytes)}</td>
                  <td className="n">{inOut(i.rx_errors, i.tx_errors)}</td><td className="n">{inOut(i.rx_drops, i.tx_drops)}</td>
                  {/* Bridges and veths report a made-up speed, so only hardware shows one. */}
                  <td className="n">{i.physical && i.speed ? netRate(i.speed * 1.25e5) : <span className="dim">–</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <footer>Peaks are from the last {minutes} min. Received, sent, errors and drops count since boot, or since the interface was created.</footer>
      </section>
      <div className="panels two">
        {rows.filter((i) => i.physical || i.peakDown || i.peakUp).map((i) =>
          <IfaceChart key={i.name} name={i.name} kind={i.kind} since={i.since} points={points} minutes={minutes} />)}
      </div>
    </>
  );
}

function Stats({ snap, points }: ViewProps) {
  const now = points[points.length - 1];
  const cpuTemp = steady(points, (p) => p.cpu_temp);
  const fans = now.fans.map((f, i) => steady(points, (p) => p.fans[i]) ?? f);
  return (
    <div className="stats">
      <Stat to="cpu" label="CPU" value={<Live value={steady(points, (p) => p.cpu)} format={pct} />} sub={`Load ${snap.load.map((l) => l.toFixed(1)).join("  ")}`} />
      <Stat to="memory" label="Memory" value={<Live value={(now.mem_used / snap.mem_total) * 100} format={pct} />} sub={`${bytes(snap.mem_available)} available`} />
      <Stat to="memory" label="Swap" value={snap.swap_total ? <Live value={(now.swap_used / snap.swap_total) * 100} format={pct} /> : "Off"} sub={`${bytes(now.swap_used)} of ${bytes(snap.swap_total)}`} />
      <Stat to="disk" label="Disk busy" value={<Live value={steady(points, (p) => p.disk_util)} format={pct} />} sub={`${ms(steady(points, (p) => p.disk_wait_ms) ?? 0)} per request`} />
      <Stat to="temperature" label="CPU temperature" value={<Live value={cpuTemp} format={temp} />} sub={cpuTemp == null ? "No sensor" : "Package"} />
      <Stat to="temperature" label="Fans" value={<Live value={fans.length ? Math.max(...fans) : null} format={rpm} />} sub={fans.length ? fans.map(count).join(" / ") : "No sensor"} />
    </div>
  );
}

type ChartView = Pick<ViewProps, "snap" | "points" | "minutes"> & { to?: Page };
const STALLED = { title: "Time stalled", format: pct, exact: true, max: 100, hint: "Share of time some work was stuck waiting, 10 second average" };
const Temperatures = ({ snap, ...c }: ChartView) =>
  <TimeChart {...c} title="Temperature" series={useTempSeries(snap)} format={temp} max={100} />;
const CpuPower = ({ points, minutes, to, title }: Omit<ChartView, "snap"> & { title: string }) =>
  <TimeChart points={points} minutes={minutes} to={to} title={title} series={CPU_POWER} format={watts} floor={10} hint="The whole processor package, which can include integrated graphics" />;
const Fans = ({ snap, ...c }: ChartView) =>
  <TimeChart {...c} title="Fan speed" series={useFanSeries(snap)} format={rpm} floor={1000} />;
const GpuLoad = ({ snap, ...c }: ChartView) =>
  <TimeChart {...c} title="GPU" series={useGpuSeries(snap)} format={pct} max={100} hint="How busy each GPU is" />;
const Threads = ({ snap, points, minutes }: ChartView) => (
  <SmallCharts points={points} minutes={minutes} title="Usage by thread" format={pct} items={snap.core_mhz.map((mhz, i) => ({
    key: String(i), name: `Thread ${i}`, note: mhz > 0 ? `${(mhz / 1000).toFixed(1)} GHz` : undefined, get: (p) => p.threads[i],
  }))} />
);
const SensorCharts = ({ snap, points, minutes }: ChartView) => (
  <SmallCharts points={points} minutes={minutes} title="Temperature by sensor" format={temp} min={20} range items={nameSensors(snap.temps).map((s) => ({
    key: s.id, name: s.name, note: `${s.chip} ${s.label}`, get: (p) => p.temps[s.id],
  }))} />
);

const GPU_CHARTS = [
  { key: "busy", title: "Load", format: pct, max: 100 },
  { key: "vram", title: "Video memory", label: "In use", format: bytes, exact: true, floor: 1e8 },
  { key: "watts", title: "Power", format: watts, floor: 10, hint: "As the driver reports it. For integrated graphics this can cover the whole processor." },
  { key: "temp", title: "Temperature", format: temp, max: 100 },
] as const;
const both = (used: number | null, total: number | null, format = bytes) => used != null && total != null && `${format(used)} of ${format(total)}`;
const maybe = (v: number | null, format: (v: number) => string) => v != null && format(v);
/** Links slow down when idle, so a lower speed must not look like a fault. */
function pcieLink({ gen, width, max_gen, max_width }: NonNullable<Gpu["pcie"]>) {
  const [now, max] = [`Gen ${gen} ×${width}`, `Gen ${max_gen} ×${max_width}`];
  return now === max ? `${now}, the maximum` : `${now}, up to ${max}${gen < max_gen ? ". Slows down when idle to save power" : ""}`;
}

const GPU_NOTE = "GPU is the busiest engine, such as 3D or video. Something shared by several processes counts once.";
const NVIDIA_NOTE = "NVIDIA's driver doesn't say reliably how busy each process keeps the GPU, so only memory is shown.";
function GpuProcesses({ gpu, procs }: { gpu: Gpu; procs: Proc[] | null }) {
  // The last scan can be from just before it fell asleep.
  const users = (gpu.asleep || gpu.resting ? [] : procs ?? []).flatMap((p) => p.gpus?.filter((g) => g.id === gpu.id).map((g) => ({ ...g, pid: p.pid, name: p.name })) ?? [])
    .sort((a, b) => (b.busy ?? 0) - (a.busy ?? 0) || (b.vram ?? 0) - (a.vram ?? 0));
  // NVIDIA's driver lists everyone's processes.
  const hidden = gpu.nvidia ? 0 : (procs ?? []).filter((p) => !p.gpus && !isKernel(p)).length;
  const rows = users.slice(0, 10);
  return (
    <section className="panel table-panel">
      <header><h2>Processes using this GPU</h2><Link to="processes">All processes</Link></header>
      {rows.length > 0 && (
        <div className="table-wrap">
          <table>
            <thead><tr><th>Name</th>{!gpu.nvidia && <th className="n">GPU</th>}<th className="n">Video memory</th></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.pid}>
                  <td>{r.name} <span className="pid">{r.pid}</span></td>
                  {!gpu.nvidia && <td className="n">{r.busy == null ? <span className="dim">–</span> : pct(r.busy)}</td>}
                  <td className="n">{r.vram == null ? <span className="dim">–</span> : bytes(r.vram)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {!rows.length && <p className="empty">{gpu.asleep ? "Not checked while the GPU is asleep." : gpu.resting ? "Not checked, so that idle GPUs can sleep." : !procs ? "Scanning processes…" : hidden ? "None that can be read." : gpu.nvidia ? "None reported by the driver." : "None right now."}</p>}
      {!gpu.asleep && !gpu.resting && procs && (
        <footer>
          <span>
            {users.length > rows.length && `Showing ${rows.length} of ${users.length}. `}{gpu.nvidia ? NVIDIA_NOTE : GPU_NOTE}
            {hidden > 0 && ` Processes not listed because they need root to read: ${hidden.toLocaleString()}.`}
          </span>
        </footer>
      )}
    </section>
  );
}

function GpuDetail({ gpu, points, minutes, procs }: Pick<ViewProps, "points" | "minutes" | "procs"> & { gpu: Gpu }) {
  const { id, asleep } = gpu;
  const charts = useMemo(() => GPU_CHARTS.map(({ key, ...c }) => ({
    ...c, key, series: [{ label: "label" in c ? c.label : c.title, none: asleep ? "Asleep" : undefined, slot: 1, get: (p) => p.gpus[id]?.[key] }] satisfies Series[],
  })), [id, asleep]);
  // The same figures as on the graphs.
  const now = (k: "busy" | "watts" | "temp") => gpu[k] == null ? null : steady(points, (p) => p.gpus[id]?.[k]) ?? gpu[k];
  // Asleep, there's no telling what it reports, so keep every graph.
  const shown = charts.filter((c) => gpu.supported && (asleep || points.some((p) => p.gpus[id]?.[c.key] != null)));
  return (
    <section className="gpu">
      <h2>{gpu.name}</h2>
      <Facts items={[
        ["State", asleep ? "Asleep to save power" : gpu.resting ? "Awake, but left unread so that idle GPUs can sleep" : "Awake"],
        ["Load", maybe(now("busy"), pct)],
        ["Video memory", both(gpu.vram_used, gpu.vram_total)],
        ["Shared memory", both(gpu.gtt_used, gpu.gtt_total)],
        ["Power", both(now("watts"), gpu.watts_limit, watts) || maybe(now("watts"), watts)],
        ["Core clock", maybe(gpu.core_mhz, mhz)],
        ["Memory clock", maybe(gpu.mem_mhz, mhz)],
        ["Temperature", maybe(now("temp"), temp)],
        ["Hotspot", maybe(gpu.temp_hotspot, temp)],
        ["Memory temperature", maybe(gpu.temp_mem, temp)],
        ["PCIe link", gpu.pcie && pcieLink(gpu.pcie)],
        ["PCIe traffic", gpu.pcie_in != null && gpu.pcie_out != null && `${rate(gpu.pcie_in)} in, ${rate(gpu.pcie_out)} out`],
        ["Performance state", maybe(gpu.perf_state, (p) => `P${p}, ${p ? "where P0 is the fastest" : "the fastest"}`)],
        ["Address", id],
      ]} />
      {shown.length > 0 && (
        <div className="panels two">
          {shown.map(({ key, ...c }) => <TimeChart key={key} {...c} points={points} minutes={minutes} unit={key === "vram" ? memBase() : undefined} />)}
        </div>
      )}
      {gpu.supported && <GpuProcesses gpu={gpu} procs={procs} />}
      {!gpu.supported && <p className="dim">{gpu.nvidia
        ? "NVIDIA's driver isn't answering, or its NVML library is missing. After a driver update, restart the machine. Vitals tries again every minute."
        : "This GPU's driver doesn't provide readings that Vitals can show."}</p>}
    </section>
  );
}

interface Panel { name: string; w: number; h: number; minW?: number; minH?: number; has?: (s: Snapshot) => boolean; render: (v: ViewProps) => ReactNode }
const chartOf = ({ points, minutes }: ViewProps) => ({ points, minutes });
const chart = (name: string, render: Panel["render"], has?: Panel["has"]): Panel => ({ name, w: 4, h: 12, minW: 2, minH: 8, has, render });

/** Everything that can go on the main screen. Saved layouts refer to these keys. */
export const PANELS: Record<string, Panel> = {
  stats: { name: "Key numbers", w: 12, h: 5, minW: 3, minH: 5, render: (v) => <Stats {...v} /> },
  cpu: chart("CPU", (v) => <TimeChart {...chartOf(v)} to="cpu" title="CPU" series={CPU} format={pct} max={100} hint="Share of total capacity" />),
  "cpu-power": chart("CPU power", (v) => <CpuPower {...chartOf(v)} to="cpu" title="CPU power" />, (s) => s.cpu_power === "readable"),
  memory: chart("Memory", (v) => <TimeChart {...chartOf(v)} to="memory" title="Memory" series={MEMORY} format={bytes} exact unit={memBase()} hint="In use, not counting cache" />),
  "memory-breakdown": { name: "Memory breakdown", w: 4, h: 18, minW: 2, minH: 5, render: (v) => <MemoryBreakdown snap={v.snap} link /> },
  stalled: chart("Time stalled", (v) => <TimeChart {...chartOf(v)} {...STALLED} series={PRESSURE} />),
  disk: chart("Disk throughput", (v) => <TimeChart {...chartOf(v)} to="disk" title="Disk throughput" series={DISK} format={rate} floor={1e6} />),
  swap: chart("Swap throughput", (v) => <TimeChart {...chartOf(v)} to="memory" title="Swap throughput" series={SWAP} format={rate} floor={1e6} />),
  network: chart("Network", (v) => <TimeChart {...chartOf(v)} to="network" title="Network" series={NET} format={netRate} floor={1.25e5} hint="Physical interfaces only" />),
  temperature: chart("Temperature", (v) => <Temperatures {...chartOf(v)} snap={v.snap} to="temperature" />, (s) => s.temps.length > 0),
  fans: chart("Fan speed", (v) => <Fans {...chartOf(v)} snap={v.snap} to="temperature" />, (s) => s.fans.length > 0),
  gpu: chart("GPU", (v) => <GpuLoad {...chartOf(v)} snap={v.snap} to="gpu" />, (s) => s.gpus.some((g) => g.supported)),
  latency: chart("Disk response time", (v) => <TimeChart {...chartOf(v)} to="disk" title="Disk response time" series={LATENCY} format={ms} floor={5} hint="Average time per request, including queueing" />),
  "top-cpu": { name: "Top applications by CPU", w: 6, h: 21, minW: 4, minH: 8, render: (v) => <TopApps title="Top applications by CPU" procs={v.procs} by={byCpu} /> },
  "top-memory": { name: "Top applications by memory", w: 6, h: 21, minW: 4, minH: 8, render: (v) => <TopApps title="Top applications by memory" procs={v.procs} by={byMemory} /> },
  "top-disk": { name: "Top applications by disk", w: 6, h: 21, minW: 4, minH: 8, render: (v) => <TopApps title="Top applications by disk" procs={v.procs} by={byDisk} /> },
  "process-counts": { name: "Process counts", w: 4, h: 17, minW: 2, minH: 5, render: (v) => <ProcessCountsPanel procs={v.procs} /> },
  "process-history": chart("Processes over time", (v) => <TimeChart {...chartOf(v)} to="processes" title="Processes over time" series={PROCESSES} format={count} exact floor={10} note={showKernel() ? undefined : "Includes kernel threads."} />),
  threads: { name: "Usage by thread", w: 12, h: 26, minW: 4, minH: 8, render: (v) => <Threads {...v} /> },
  "sensor-charts": { name: "Temperature by sensor", w: 12, h: 21, minW: 4, minH: 9, has: (s) => s.temps.length > 0, render: (v) => <SensorCharts {...v} /> },
  sensors: { name: "Temperature sensors", w: 4, h: 14, minW: 2, minH: 5, has: (s) => s.temps.length > 0, render: (v) => <Sensors snap={v.snap} /> },
  storage: { name: "Storage", w: 4, h: 14, minW: 2, minH: 5, render: (v) => <Storage snap={v.snap} /> },
  power: { name: "Graphics and battery", w: 4, h: 14, minW: 2, minH: 5, render: (v) => <GraphicsAndBattery snap={v.snap} /> },
  interfaces: { name: "Network interfaces", w: 4, h: 14, minW: 2, minH: 5, render: (v) => <Interfaces snap={v.snap} /> },
  system: {
    name: "System", w: 12, h: 5, minW: 3, minH: 4,
    render: ({ snap }) => <Facts items={[["Processor", snap.cpu_model], ["Kernel", snap.kernel], ["Uptime", duration(snap.uptime)], ["Power profile", snap.power_profile], ["CPU governor", snap.governor]]} />,
  },
};

export function Detail({ page, prefs, set, ...v }: ViewProps & { page: Page; prefs: Prefs; set: SetPrefs }) {
  const { snap, points } = v;
  const now = points[points.length - 1];
  const chart = chartOf(v);
  switch (page) {
    case "cpu":
      return (
        <>
          <Facts items={[["Processor", snap.cpu_model], ["Load, 1 / 5 / 15 min", snap.load.join(" / ")], ["Threads", String(snap.cores.length)], ["Power", maybe(steady(points, (p) => p.cpu_watts), watts)], ["Power profile", snap.power_profile], ["Governor", snap.governor]]} />
          <div className="panels two">
            <TimeChart {...chart} title="Usage" series={CPU} format={pct} max={100} />
            <TimeChart {...chart} {...STALLED} series={CPU_STALL} />
            {points.some((p) => p.cpu_watts != null) && <CpuPower {...chart} title="Power" />}
          </div>
          {snap.cpu_power === "denied" && <p className="dim">This processor reports its power use, but Vitals isn't allowed to read it. "CPU power" in the README explains how to allow that, and the risk.</p>}
          <Threads {...v} />
        </>
      );
    case "memory":
      return (
        <>
          <Facts items={[["Installed", bytes(snap.mem_total)], ["In use", bytes(now.mem_used)], ["Available", bytes(snap.mem_available)], ["Cache", bytes(snap.mem_cached)], ["Swap", `${bytes(now.swap_used)} of ${bytes(snap.swap_total)}`]]} />
          <MemoryBreakdown snap={snap} />
          <div className="panels three">
            <TimeChart {...chart} title="In use" series={MEMORY} format={bytes} exact unit={memBase()} />
            <TimeChart {...chart} title="Swap throughput" series={SWAP} format={rate} floor={1e6} />
            <TimeChart {...chart} {...STALLED} series={MEM_STALL} />
          </div>
        </>
      );
    case "disk":
      return (
        <>
          <div className="panels three">
            <TimeChart {...chart} title="Throughput" series={DISK} format={rate} floor={1e6} />
            <TimeChart {...chart} title="Response time" series={LATENCY} format={ms} floor={5} hint="Average time per request, including queueing" />
            <TimeChart {...chart} {...STALLED} series={DISK_STALL} />
          </div>
          <Mounts snap={snap} prefs={prefs} set={set} />
        </>
      );
    case "network":
      return (
        <>
          <TimeChart {...chart} title="Throughput" series={NET} format={netRate} floor={1.25e5} note={NET_NOTE} />
          <Network {...v} prefs={prefs} set={set} />
        </>
      );
    case "temperature":
      return (
        <>
          <div className={`panels ${snap.fans.length ? "two" : ""}`}>
            <Temperatures {...chart} snap={snap} />
            {snap.fans.length > 0 && <Fans {...chart} snap={snap} />}
          </div>
          <SensorCharts {...v} />
        </>
      );
    case "gpu":
      return snap.gpus.length
        ? snap.gpus.map((g) => <GpuDetail key={g.id} gpu={g} points={points} minutes={v.minutes} procs={v.procs} />)
        : <p className="empty">Nothing to show. No GPU was found on this machine.</p>;
    case "processes":
      return (
        <>
          <div className="panels two short">
            <TimeChart {...chart} title="Processes over time" series={PROCESSES} format={count} exact floor={10} />
            <TimeChart {...chart} title="Threads over time" series={PROC_THREADS} format={count} exact floor={10} />
          </div>
          {!prefs.procKernel && <p className="dim">The graphs include kernel threads, which are hidden from the counts and list below.</p>}
        </>
      );
    default:
      return null;
  }
}

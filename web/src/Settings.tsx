import { type ReactNode, useRef, useState } from "react";
import { COLUMN_NAMES, type Column, LEVELS, type Prefs, SMOOTHING, type SetPrefs, clean, defaultPrefs, ranges } from "./prefs";
import { type Change, type Server, saveServer } from "./server";

const THEMES: [string, string][] = [
  ["system", "Match system"], ["light", "Light"], ["dark", "Dark"], ["black", "Black"], ["nord", "Nord"],
  ["gruvbox", "Gruvbox"], ["solarized-light", "Solarized light"], ["solarized-dark", "Solarized dark"],
];
const ACCENTS = ["blue", "violet", "green", "orange", "pink", "grey"];

function Row({ label, help, children }: { label: string; help?: string; children: ReactNode }) {
  return <div className="setting"><div><b>{label}</b>{help && <p>{help}</p>}</div><div className="control">{children}</div></div>;
}

function ServerSettings({ server, prefs }: { server: Server; prefs: Prefs }) {
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);
  const save = async (change: Change) => {
    setSaving(true);
    setMessage("Saving…");
    setMessage(await saveServer(change) ?? "Saved.");
    setSaving(false);
  };
  const off = saving || !server.editable;
  const choice = (k: "history_minutes" | "process_seconds", label: string, options: number[], unit: string, help: string) => (
    <Row label={label} help={server.flags[k] ? `${help} Set by --${k.replace("_", "-")} when the server started, so it can't be changed here.` : help}>
      <div className="segmented" role="group" aria-label={label}>
        {options.map((v) => <button key={v} disabled={off || server.flags[k]} aria-pressed={server[k] === v} onClick={() => void save({ [k]: v })}>{v} {unit}</button>)}
      </div>
    </Row>
  );
  const own = Object.fromEntries(Object.entries(prefs).filter(([k]) => server.default_keys.includes(k)));
  const some = Object.keys(server.defaults).length > 0;
  return (
    <section className="panel">
      <h2>Server</h2>
      <p className="dim server-note">
        Applies to everyone who opens this dashboard, right away. Saved in the server's config file.
        {!server.editable && <><br /><b>Read only: page editing is off on this server.</b></>}
      </p>
      {choice("history_minutes", "History kept", [15, 30, 60], "min", "In memory, for the whole machine. Graphs of single processes cover 15 minutes at most.")}
      {choice("process_seconds", "Scan processes every", [2, 3, 5], "s", "Slower is lighter on the CPU. Only while someone is watching.")}
      <Row label="Default settings" help={`For browsers where nothing has been changed yet, including the layout. ${some ? "Set on this server." : "Now the built-in ones."}`}>
        <button className="btn" disabled={off} onClick={() => void save({ defaults: own })}>Use mine</button>
        <button className="btn" disabled={off || !some} onClick={() => void save({ defaults: {} })}>Use built-in</button>
      </Row>
      <p role="status" className="dim">{message}</p>
    </section>
  );
}

export function Settings({ prefs, set, server }: { prefs: Prefs; set: SetPrefs; server: Server | null }) {
  const file = useRef<HTMLInputElement>(null);
  const [message, setMessage] = useState("");

  const choice = <K extends keyof Prefs>(k: K, label: string, options: [Prefs[K], string][], help?: string) => (
    <Row label={label} help={help}>
      <div className="segmented" role="group" aria-label={label}>
        {options.map(([v, l]) => <button key={l} aria-pressed={prefs[k] === v} onClick={() => set({ [k]: v } as Partial<Prefs>)}>{l}</button>)}
      </div>
    </Row>
  );
  const toggle = (k: "animate" | "gridlines" | "procKernel" | "alerts" | "alertHidden", label: string, help?: string) => (
    <Row label={label} help={help}>
      <input type="checkbox" role="switch" aria-label={label} checked={prefs[k]} disabled={k === "alertHidden" && !prefs.alerts} onChange={(e) => set({ [k]: e.target.checked })} />
    </Row>
  );
  const slider = (k: "alertTemp" | "alertDisk" | "alertMemory" | "alertStorage", label: string, min: number, max: number, unit: string, help: string) => (
    <Row label={label} help={help}>
      <input type="range" aria-label={label} min={min} max={max} value={prefs[k]} disabled={!prefs.alerts} onChange={(e) => set({ [k]: Number(e.target.value) })} />
      <output>{prefs[k]}{unit}</output>
    </Row>
  );
  const save = () => {
    const url = URL.createObjectURL(new Blob([JSON.stringify(prefs, null, 2)], { type: "application/json" }));
    Object.assign(document.createElement("a"), { href: url, download: "vitals-settings.json" }).click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const load = async (f?: File) => {
    if (!f) return;
    try {
      const data: unknown = JSON.parse(await f.text());
      if (typeof data !== "object" || data === null || Array.isArray(data)) throw new Error();
      set(clean(data));
      setMessage("Settings loaded.");
    } catch {
      setMessage("That file isn't a Vitals settings file. Nothing was changed.");
    }
  };
  const column = (c: Column) => set({
    procColumns: (Object.keys(COLUMN_NAMES) as Column[]).filter((k) => (k === c ? !prefs.procColumns.includes(c) : prefs.procColumns.includes(k))),
  });

  return (
    <div className="settings">
      <section className="panel">
        <h2>Appearance</h2>
        <Row label="Theme">
          <select className="btn" aria-label="Theme" value={prefs.theme} onChange={(e) => set({ theme: e.target.value })}>
            {THEMES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </Row>
        <Row label="Accent" help="Used for links and selection. Chart colours stay the same.">
          <div className="swatches">
            {ACCENTS.map((a) => <button key={a} data-accent={a} aria-pressed={prefs.accent === a} aria-label={a} title={a} onClick={() => set({ accent: a })} />)}
          </div>
        </Row>
        {choice("font", "Font", [["plex", "IBM Plex"], ["system", "System"], ["mono", "Monospace"]])}
        {choice("size", "Text size", [[12, "12"], [13, "13"], [14, "14"], [15, "15"], [16, "16"]])}
        {choice("density", "Spacing", [["comfortable", "Comfortable"], ["compact", "Compact"]])}
      </section>
      <section className="panel">
        <h2>Charts</h2>
        {choice("range", "Time range", ranges(server?.history_minutes ?? 15).map((m) => [m, `${m} min`]), "Also in the top bar.")}
        {choice("lines", "Line thickness", [["thin", "Thin"], ["normal", "Normal"], ["bold", "Bold"]])}
        {choice("fill", "Fill under lines", [["auto", "Single lines"], ["always", "Always"], ["never", "Never"]])}
        {choice("chartHeight", "Chart height", [["small", "Small"], ["medium", "Medium"], ["large", "Large"]], "On the detail pages. Main screen charts follow their panel size.")}
        {toggle("gridlines", "Grid lines")}
      </section>
      <section className="panel">
        <h2>Updates and units</h2>
        {choice("refresh", "Update the screen every", [[0.25, "250 ms"], [0.5, "500 ms"], [1, "1 s"], [2, "2 s"], [5, "5 s"], [10, "10 s"]], "Below 1 s, CPU, memory, disk and network are measured that often, which uses more CPU. The rest is still measured every second, and processes less often.")}
        {choice("smoothing", "Smooth numbers over", SMOOTHING.map((s) => [s, s ? `${s} s` : "Off"]), "Steadies current CPU, GPU, disk, network, temperature and fan readings in the key numbers and beside graphs. Longer is calmer but slower to react. Graph lines, tables, warnings, memory in use, load, stalled time, counts and process details stay exact.")}
        {toggle("animate", "Animate numbers", "The large key numbers and the current values beside graphs count to each new value. Off while your system asks for reduced motion.")}
        {choice("tempUnit", "Temperature", [["c", "°C"], ["f", "°F"]])}
        {choice("memUnit", "Memory and storage", [["binary", "GiB"], ["decimal", "GB"]])}
        {choice("netUnit", "Network speed", [["bytes", "Bytes"], ["bits", "Bits"]])}
        {choice("clock", "Clock", [["auto", "Match system"], ["12", "12 hour"], ["24", "24 hour"]])}
        {choice("cpuScale", "100% CPU for a process means", [["thread", "One thread"], ["machine", "Whole CPU"]])}
      </section>
      <section className="panel">
        <h2>Processes</h2>
        {choice("procGroup", "Show as", [["none", "List"], ["tree", "Tree"], ["app", "By app"], ["folder", "By folder"]])}
        {choice("procLevels", "Tree levels open at first", LEVELS.map((l) => [l, l === "all" ? "All" : l]), "Each branch can also be opened and closed in the tree.")}
        {choice("procRows", "Rows shown at first", [[25, "25"], [50, "50"], [100, "100"], [250, "250"]])}
        {toggle("procKernel", "Kernel threads", "Include the system's own background threads.")}
        <Row label="Columns">
          <div className="checks">
            {(Object.entries(COLUMN_NAMES) as [Column, string][]).map(([c, l]) => (
              <label key={c}><input type="checkbox" checked={prefs.procColumns.includes(c)} onChange={() => column(c)} />{l}</label>
            ))}
          </div>
        </Row>
      </section>
      <section className="panel">
        <h2>Warnings</h2>
        {toggle("alerts", "Show warnings", "At the top of the main screen.")}
        {slider("alertTemp", "CPU temperature", 60, 100, "°C", "Average over the last minute.")}
        {slider("alertDisk", "Waiting on disk", 5, 90, "%", "Share of the last minute.")}
        {slider("alertMemory", "Waiting on memory", 5, 90, "%", "Share of the last minute.")}
        {slider("alertStorage", "Storage used", 50, 99, "%", "For each drive.")}
        {toggle("alertHidden", "Storage warnings for hidden disks", "Disks are hidden on the disk page.")}
      </section>
      <section className="panel">
        <h2>Layout and backup</h2>
        <Row label="Main screen layout" help="Puts every panel back where it started.">
          <button className="btn" onClick={() => { set({ layout: defaultPrefs().layout }); setMessage("Layout reset."); }}>Reset layout</button>
        </Row>
        <Row label="Settings file" help="Settings are saved in this browser. Use a file to move them to another.">
          <button className="btn" onClick={save}>Export</button>
          <button className="btn" onClick={() => file.current?.click()}>Import</button>
          <input ref={file} type="file" accept="application/json" hidden onChange={(e) => { void load(e.target.files?.[0]); e.target.value = ""; }} />
        </Row>
        <Row label="Everything" help="Keeps your layout.">
          <button className="btn" onClick={() => { set({ ...defaultPrefs(), layout: prefs.layout }); setMessage("Settings reset."); }}>Reset all settings</button>
        </Row>
        <p role="status" className="dim">{message}</p>
      </section>
      {server && <ServerSettings server={server} prefs={prefs} />}
    </div>
  );
}

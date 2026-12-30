import { RotateCcw, X } from "lucide-react";
import { type MouseEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { Live, steady } from "./Live";
import { type Series, TimeChart } from "./charts";
import type { Point, Snapshot } from "./data";
import { COLUMN_NAMES, type Column, LEVELS, type Prefs, SMOOTHING, type SetPrefs, bytes, clean, clock, defaultPrefs, netRate, pct, ranges, schemeOf, temp } from "./prefs";
import { type Change, type Server, saveServer } from "./server";

const THEMES: [string, string][] = [
  ["system", "Match system"], ["light", "Light"], ["dark", "Dark"], ["black", "Black"],
  // In pairs, which the grid keeps side by side.
  ["nord-light", "Nord light"], ["nord", "Nord dark"],
  ["gruvbox-light", "Gruvbox light"], ["gruvbox", "Gruvbox dark"],
  ["solarized-light", "Solarized light"], ["solarized-dark", "Solarized dark"],
  ["everforest-light", "Everforest light"], ["everforest-dark", "Everforest dark"],
  ["catppuccin-light", "Catppuccin light"], ["catppuccin-dark", "Catppuccin dark"],
  ["rose-pine-light", "Rosé Pine light"], ["rose-pine-dark", "Rosé Pine dark"],
];
const ACCENTS = ["blue", "violet", "green", "orange", "pink", "grey"];
const COLUMNS = Object.entries(COLUMN_NAMES) as [Column, string][];

interface Item {
  label: string;
  help?: string;
  control: ReactNode;
  /** Preferences it changes, which get a button to put them back. */
  keys?: (keyof Prefs)[];
  /** Names of the choices, so that search finds them too. */
  words?: string[];
  /** The control needs a line of its own. */
  wide?: boolean;
  /** Has no effect at the moment. */
  off?: boolean;
}
interface Section { id: string; title: string; about?: ReactNode; preview?: ReactNode; items: Item[] }
interface Notice { text: string; undo?: () => void }

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function Row({ item, prefs, set }: { item: Item; prefs: Prefs; set: SetPrefs }) {
  const { label, help, control, keys = [], wide, off } = item;
  const defaults = defaultPrefs();
  const changed = keys.some((k) => !same(prefs[k], defaults[k]));
  const reset = (e: MouseEvent<HTMLButtonElement>) => {
    // The button goes away, so keep the keyboard in this row.
    e.currentTarget.closest(".setting")!.querySelector<HTMLElement>(".control :is(button, input)")?.focus();
    set(Object.fromEntries(keys.map((k) => [k, defaults[k]])) as Partial<Prefs>);
  };
  return (
    <div className={`setting${wide ? " wide" : ""}${off ? " off" : ""}`}>
      <div className="about"><b>{label}</b>{help && <p>{help}</p>}</div>
      {changed && <button className="icon reset" title="Back to default" aria-label={`${label}: back to default`} onClick={reset}><RotateCcw /></button>}
      <div className="control">{control}</div>
    </div>
  );
}

/** A small page drawn in a theme's own colours. */
function ThemeArt({ theme }: { theme: string }) {
  return (
    <span className="art" data-theme={theme} data-scheme={schemeOf(theme)}>
      <span><i /><i /><svg viewBox="0 0 60 16" preserveAspectRatio="none"><path className="line" d="M0 13L10 9L18 11L28 4L38 8L48 3L60 6" /></svg></span>
    </span>
  );
}

// Defined once so the memoised charts don't see new props every render.
const ONE_LINE: Series[] = [{ label: "CPU", slot: 1, get: (p) => p.cpu }];
const TWO_LINES: Series[] = [{ label: "Down", slot: 1, get: (p) => p.net_rx }, { label: "Up", slot: 2, get: (p) => p.net_tx }];

function Sample({ items }: { items: [string, ReactNode][] }) {
  return <dl className="facts sample" aria-label="Preview">{items.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>;
}

const hash = () => location.hash.slice(1);

export function Settings({ prefs, set: apply, server, points, snap }: {
  prefs: Prefs; set: SetPrefs; server: Server | null; points: Point[]; snap: Snapshot | null;
}) {
  const [at, setAt] = useState(hash);
  const [query, setQuery] = useState("");
  const [notice, setNotice] = useState<Notice | null>(null);
  const [saving, setSaving] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const search = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const move = () => { setAt(hash()); setNotice(null); };
    const key = (e: KeyboardEvent) => {
      const typing = (e.target as HTMLElement).matches("input:not([type=checkbox], [type=range]), select, textarea");
      if (e.key === "/" && !typing) { e.preventDefault(); search.current?.focus(); }
    };
    addEventListener("hashchange", move);
    addEventListener("keydown", key);
    return () => { removeEventListener("hashchange", move); removeEventListener("keydown", key); };
  }, []);

  // An undo puts everything back, so it is only offered until the next change.
  const set: SetPrefs = (p) => { setNotice(null); apply(p); };
  const replace = (p: Partial<Prefs>, text: string) => {
    apply(p);
    setNotice({ text, undo: () => { apply(prefs); setNotice({ text: "Undone." }); } });
  };

  const segments = <V extends string | number>(label: string, options: [V, string][], value: V, pick: (v: V) => void, disabled = false) => (
    <div className="segmented" role="group" aria-label={label}>
      {options.map(([v, l]) => <button key={l} disabled={disabled} aria-pressed={value === v} onClick={() => pick(v)}>{l}</button>)}
    </div>
  );
  const choice = <K extends "font" | "size" | "density" | "range" | "lines" | "fill" | "chartHeight" | "refresh" | "smoothing" | "tempUnit" | "memUnit" | "netUnit" | "clock" | "cpuScale" | "procGroup" | "procLevels" | "procRows">(
    k: K, label: string, options: [Prefs[K], string][], help?: string,
  ): Item => ({
    label, help, keys: [k], words: options.map(([, l]) => l),
    control: segments(label, options, prefs[k], (v) => set({ [k]: v } as Partial<Prefs>)),
  });
  const toggle = (k: "animate" | "animateGraphs" | "gridlines" | "procKernel" | "alerts" | "alertHidden", label: string, help?: string, off = false): Item => ({
    label, help, off, keys: [k],
    control: <input type="checkbox" role="switch" aria-label={label} checked={prefs[k]} disabled={off} onChange={(e) => set({ [k]: e.target.checked })} />,
  });
  const slider = (k: "alertTemp" | "alertDisk" | "alertMemory" | "alertStorage", label: string, min: number, max: number, format: (v: number) => string, help: string): Item => ({
    label, help, off: !prefs.alerts, keys: [k],
    control: (
      <>
        <input type="range" aria-label={label} aria-valuetext={format(prefs[k])} min={min} max={max} value={prefs[k]} disabled={!prefs.alerts}
          onChange={(e) => set({ [k]: Number(e.target.value) })} />
        <output>{format(prefs[k])}</output>
      </>
    ),
  });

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
      replace(clean(data), "Settings imported.");
    } catch {
      setNotice({ text: "That file isn't a Vitals settings file. Nothing was changed." });
    }
  };
  const column = (c: Column) => set({
    procColumns: COLUMNS.map(([k]) => k).filter((k) => prefs.procColumns.includes(k) !== (k === c)),
  });

  const saveShared = async (change: Change, undo?: Change) => {
    setSaving(true);
    setNotice({ text: "Saving…" });
    const problem = await saveServer(change);
    setNotice(problem ? { text: problem } : { text: "Saved for everyone.", undo: undo && (() => void saveShared(undo)) });
    setSaving(false);
  };
  const shared = (s: Server, k: "history_minutes" | "process_seconds", label: string, options: number[], unit: string, help: string): Item => ({
    label, help: s.flags[k] ? `${help} Set by --${k.replace("_", "-")} when the server started, so it can't be changed here.` : help,
    control: s.editable && !s.flags[k]
      ? segments(label, options.map((v) => [v, `${v} ${unit}`]), s[k], (v) => void saveShared({ [k]: v }, { [k]: s[k] }), saving)
      : <span className="fixed">{s[k]} {unit}</span>,
  });
  const serverSection = (s: Server): Section => {
    const own = Object.fromEntries(Object.entries(prefs).filter(([k]) => s.default_keys.includes(k)));
    const some = Object.keys(s.defaults).length > 0;
    return {
      id: "server", title: "Server",
      about: s.editable ? "Shared by everyone who opens this dashboard. Changes apply right away."
        : <>Shared by everyone who opens this dashboard, and read only here. Change these in the server's config file, usually <code>~/.config/vitals/config.toml</code>, then restart Vitals.</>,
      items: [
        shared(s, "history_minutes", "History kept", [15, 30, 60], "min", "In memory, for the whole machine. Graphs of single processes cover 15 minutes at most."),
        shared(s, "process_seconds", "Scan processes every", [2, 3, 5], "s", "Slower is lighter on the CPU. Only while someone is watching."),
        {
          label: "Default settings", help: `Used by browsers where nothing has been changed yet, including the layout.${s.editable ? ` Now ${some ? "set on this server" : "the built-in ones"}.` : ""}`,
          control: s.editable ? (
            <>
              <button className="btn" disabled={saving} onClick={() => void saveShared({ defaults: own }, { defaults: s.defaults })}>Use my settings</button>
              <button className="btn" disabled={saving || !some} onClick={() => void saveShared({ defaults: {} }, { defaults: s.defaults })}>Use built-in</button>
            </>
          ) : <span className="fixed">{some ? "Set on this server" : "Built-in"}</span>,
        },
      ],
    };
  };

  const now = points.at(-1);
  const threads = snap?.cores.length ?? 0;
  const percent = (v: number) => `${v}%`;
  const sections: Section[] = [
    {
      id: "appearance", title: "Appearance",
      items: [
        {
          label: "Theme", keys: ["theme"], wide: true, words: THEMES.flat(),
          control: (
            <div className="themes" role="group" aria-label="Theme">
              {THEMES.map(([v, l]) => (
                <button key={v} aria-pressed={prefs.theme === v} onClick={() => set({ theme: v })}>
                  <span className="arts" aria-hidden="true">{(v === "system" ? ["light", "dark"] : [v]).map((t) => <ThemeArt key={t} theme={t} />)}</span>
                  {l}
                </button>
              ))}
            </div>
          ),
        },
        {
          label: "Accent", help: "For links and selection. Graph colours stay the same.", keys: ["accent"], words: ACCENTS,
          control: (
            <div className="swatches" role="group" aria-label="Accent">
              {ACCENTS.map((a) => <button key={a} data-accent={a} aria-pressed={prefs.accent === a} aria-label={a} title={a} onClick={() => set({ accent: a })} />)}
            </div>
          ),
        },
        choice("font", "Font", [["plex", "IBM Plex"], ["system", "System"], ["mono", "Monospace"]]),
        choice("size", "Text size", [[12, "12"], [13, "13"], [14, "14"], [15, "15"], [16, "16"]]),
        choice("density", "Spacing", [["comfortable", "Comfortable"], ["compact", "Compact"]]),
      ],
    },
    {
      id: "graphs", title: "Graphs",
      // Keyed, as the charts otherwise only redraw with the next reading.
      preview: now && (
        <div className="panels two" key={prefs.fill}>
          <TimeChart title="CPU" points={points} minutes={prefs.range} series={ONE_LINE} format={pct} max={100} />
          <TimeChart title="Network" points={points} minutes={prefs.range} series={TWO_LINES} format={netRate} floor={1000} />
        </div>
      ),
      items: [
        choice("range", "Time range", ranges(server?.history_minutes ?? 15).map((m) => [m, `${m} min`]), "Also in the top bar of every other page."),
        choice("chartHeight", "Height", [["small", "Small"], ["medium", "Medium"], ["large", "Large"]], "On the detail pages. Main screen graphs follow their panel size."),
        choice("lines", "Line thickness", [["thin", "Thin"], ["normal", "Normal"], ["bold", "Bold"]]),
        choice("fill", "Fill under lines", [["auto", "Single lines"], ["always", "Always"], ["never", "Never"]]),
        toggle("gridlines", "Grid lines"),
        toggle("animateGraphs", "Animate graphs", "Lines glide along and bars grow, instead of jumping at each update. Uses a little more CPU. Off while your system asks for reduced motion."),
      ],
    },
    {
      id: "updates", title: "Updates",
      preview: now && <Sample items={[
        ["CPU", <Live key="cpu" value={steady(points, (p) => p.cpu)} format={pct} />],
        ["Download", <Live key="down" value={steady(points, (p) => p.net_rx)} format={netRate} />],
        ["CPU temperature", <Live key="temp" value={steady(points, (p) => p.cpu_temp)} format={temp} />],
      ]} />,
      items: [
        choice("refresh", "Update every", [[0.25, "250 ms"], [0.5, "500 ms"], [1, "1 s"], [2, "2 s"], [5, "5 s"], [10, "10 s"]], "Below 1 s, CPU, memory, disk and network are measured more often, which uses more CPU."),
        choice("smoothing", "Smooth numbers over", SMOOTHING.map((s) => [s, s ? `${s} s` : "Off"]), "Steadies the key numbers and the values beside graphs. Graph lines, tables and warnings stay exact."),
        toggle("animate", "Animate numbers", "Count to each new value. Off while your system asks for reduced motion."),
      ],
    },
    {
      id: "units", title: "Units",
      preview: now && <Sample items={[
        ["CPU temperature", now.cpu_temp == null ? "–" : temp(now.cpu_temp)],
        ["Memory in use", bytes(now.mem_used)],
        ["Download", netRate(now.net_rx)],
        ["Time", clock(now.t)],
      ]} />,
      items: [
        choice("tempUnit", "Temperature", [["c", "°C"], ["f", "°F"]]),
        choice("memUnit", "Memory and storage", [["binary", "GiB"], ["decimal", "GB"]], "1 GiB is 1024³ bytes; 1 GB is 1000³."),
        choice("netUnit", "Network speed", [["bytes", "Bytes"], ["bits", "Bits"]]),
        choice("clock", "Clock", [["auto", "Match system"], ["12", "12 hour"], ["24", "24 hour"]]),
        choice("cpuScale", "100% CPU for a process", [["thread", "One thread"], ["machine", "Whole CPU"]],
          threads > 2 ? `A process keeping two threads busy shows as ${prefs.cpuScale === "machine" ? pct(200 / threads) : "200%"}.` : undefined),
      ],
    },
    {
      id: "processes", title: "Processes",
      items: [
        choice("procGroup", "Show as", [["none", "List"], ["tree", "Tree"], ["app", "By app"], ["folder", "By folder"]]),
        choice("procLevels", "Tree levels open at first", LEVELS.map((l) => [l, l === "all" ? "All" : l])),
        choice("procRows", "Rows shown at first", [[25, "25"], [50, "50"], [100, "100"], [250, "250"]]),
        toggle("procKernel", "Kernel threads", "Include the system's own background threads."),
        {
          label: "Columns", keys: ["procColumns"], wide: true, words: COLUMNS.map(([, l]) => l),
          control: (
            <div className="checks" role="group" aria-label="Columns">
              {COLUMNS.map(([c, l]) => <label key={c}><input type="checkbox" checked={prefs.procColumns.includes(c)} onChange={() => column(c)} />{l}</label>)}
            </div>
          ),
        },
      ],
    },
    {
      id: "warnings", title: "Warnings",
      items: [
        toggle("alerts", "Show warnings", "At the top of the main screen, when something passes a limit below."),
        slider("alertTemp", "CPU temperature", 60, 100, temp, "Average over the last minute."),
        slider("alertDisk", "Waiting on disk", 5, 90, percent, "Share of the last minute."),
        slider("alertMemory", "Waiting on memory", 5, 90, percent, "Share of the last minute."),
        slider("alertStorage", "Storage used", 50, 99, percent, "For each drive."),
        toggle("alertHidden", "Include hidden disks", "Storage warnings for disks you hid on the disk page.", !prefs.alerts),
      ],
    },
    {
      id: "backup", title: "Backup and reset",
      about: "Settings are saved in this browser only. Export them to a file to use them in another.",
      items: [
        {
          label: "Settings file", help: "Includes the main screen layout.", words: ["Export", "Import"],
          control: (
            <>
              <button className="btn" onClick={save}>Export</button>
              <button className="btn" onClick={() => file.current?.click()}>Import</button>
              <input ref={file} type="file" accept="application/json" hidden onChange={(e) => { void load(e.target.files?.[0]); e.target.value = ""; }} />
            </>
          ),
        },
        {
          label: "Main screen layout", help: "Puts every panel back where it started.",
          control: <button className="btn" onClick={() => replace({ layout: defaultPrefs().layout }, "Layout reset.")}>Reset layout</button>,
        },
        {
          label: "All settings", help: "Everything except the layout, including which disks are hidden.",
          control: <button className="btn" onClick={() => replace({ ...defaultPrefs(), layout: prefs.layout }, "All settings reset.")}>Reset settings</button>,
        },
      ],
    },
    ...(server ? [serverSection(server)] : []),
  ];

  const wanted = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (s: Section, i: Item) => {
    const text = [s.title, i.label, i.help, ...(i.words ?? [])].join(" ").toLowerCase();
    return wanted.every((w) => text.includes(w));
  };
  const open = sections.find((s) => s.id === at) ?? sections[0];
  const shown = wanted.length ? sections.map((s) => ({ ...s, preview: null, items: s.items.filter((i) => matches(s, i)) })).filter((s) => s.items.length) : [open];
  const found = shown.reduce((n, s) => n + s.items.length, 0);

  return (
    <div className="settings">
      <div className="side">
        <label className="search">
          <input ref={search} value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") setQuery(""); }}
            placeholder="Find a setting" aria-label="Find a setting" />
          {query ? <button className="icon" onClick={() => { setQuery(""); search.current?.focus(); }} aria-label="Clear search"><X /></button> : <kbd>/</kbd>}
        </label>
        <nav aria-label="Settings">
          {sections.map((s) => (
            <a key={s.id} href={`#${s.id}`} aria-current={!wanted.length && s === open ? "page" : undefined} onClick={() => setQuery("")}>{s.title}</a>
          ))}
        </nav>
      </div>
      <div className="sections">
        <p className="sr-only" role="status">{wanted.length > 0 && `${found} ${found === 1 ? "setting" : "settings"} found`}</p>
        {!shown.length && <p className="empty">No settings match “{query.trim()}”.</p>}
        {shown.map((s) => (
          <section key={s.id} aria-labelledby={`in-${s.id}`}>
            <h2 id={`in-${s.id}`}>{s.title}</h2>
            {s.about && <p className="dim">{s.about}</p>}
            {s.preview}
            <div className="panel">{s.items.map((i) => <Row key={i.label} item={i} prefs={prefs} set={set} />)}</div>
          </section>
        ))}
        <div className="notice" role="status">
          {notice && <p>{notice.text}{notice.undo && <button className="btn" onClick={notice.undo}>Undo</button>}</p>}
        </div>
      </div>
    </div>
  );
}

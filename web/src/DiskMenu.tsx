import type { KeyboardEvent } from "react";
import type { Snapshot } from "./data";
import type { Prefs, SetPrefs } from "./prefs";

export function DiskMenu({ mounts, prefs, set }: { mounts: Snapshot["mounts"]; prefs: Prefs; set: SetPrefs }) {
  const hidden = prefs.hiddenMounts;
  const listed = mounts.filter((m) => hidden.includes(m.path)).length;
  const away = hidden.filter((path) => !mounts.some((m) => m.path === path)).length;
  const toggle = (path: string) => set({ hiddenMounts: hidden.includes(path) ? hidden.filter((h) => h !== path) : [...hidden, path] });
  const close = (e: KeyboardEvent<HTMLDetailsElement>) => {
    if (e.key !== "Escape") return;
    e.currentTarget.open = false;
    e.currentTarget.querySelector("summary")?.focus();
  };
  return (
    <details className="menu disk-menu" onKeyDown={close}>
      <summary className="btn">Choose disks{listed > 0 && ` (${listed} hidden)`}</summary>
      <div className="popover checks">
        {mounts.map((m) => (
          <label key={m.device}>
            <input type="checkbox" checked={!hidden.includes(m.path)} onChange={() => toggle(m.path)} />
            <span>{m.path} <span className="dim">{m.device.replace("/dev/", "")}</span></span>
          </label>
        ))}
        {away > 0 && <p className="dim">Hidden but not connected: {away}. Still hidden when connected again.</p>}
        <button className="btn" disabled={!hidden.length} onClick={() => set({ hiddenMounts: [] })}>Show all disks</button>
        <label className="rule">
          <input type="checkbox" checked={prefs.alertHidden} disabled={!prefs.alerts} onChange={(e) => set({ alertHidden: e.target.checked })} />
          Warn when a hidden disk is almost full
        </label>
        {!prefs.alerts && <p className="dim">All warnings are turned off in settings.</p>}
        <p className="dim">Applies to the storage lists here and on the main screen. Disks are remembered by where they are mounted. Graphs and disk activity totals always cover every physical disk.</p>
      </div>
    </details>
  );
}

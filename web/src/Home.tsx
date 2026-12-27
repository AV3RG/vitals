import { X } from "lucide-react";
import { type KeyboardEvent, useMemo, useState } from "react";
import GridLayout, { useContainerWidth } from "react-grid-layout";
import "react-grid-layout/css/styles.css";
import { COLS, type Item, nudge } from "./layout";
import { Alerts, PANELS, type ViewProps } from "./panels";
import { type Prefs, type SetPrefs, defaultPrefs } from "./prefs";

const GAP = 10;
const ARROWS: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
const strip = ({ i, x, y, w, h }: Item): Item => ({ i, x, y, w, h });
const reading = (a: Item, b: Item) => a.y - b.y || a.x - b.x;

export function Home({ prefs, set, editing, setEditing, ...view }: ViewProps & {
  prefs: Prefs; set: SetPrefs; editing: boolean; setEditing: (on: boolean) => void;
}) {
  const { width, containerRef, mounted } = useContainerWidth();
  const [before] = useState(prefs.layout);
  const layout = prefs.layout;
  const available = (id: string) => Object.hasOwn(PANELS, id) && (PANELS[id].has?.(view.snap) ?? true);
  const shown = layout.filter((l) => available(l.i));
  const absent = layout.filter((l) => !available(l.i));
  const hidden = Object.keys(PANELS).filter((id) => available(id) && !layout.some((l) => l.i === id));
  const items = useMemo(
    () => shown.map((l) => ({ ...l, minW: PANELS[l.i].minW, minH: PANELS[l.i].minH })),
    [JSON.stringify(shown)],
  );
  const narrow = width < 900;

  // Panels this machine can't show right now keep their saved place.
  const save = (next: Item[]) => set({ layout: [...next, ...absent] });
  const remove = (id: string) => save(shown.filter((l) => l.i !== id));
  const add = (id: string) => {
    const { w, h } = PANELS[id];
    save([{ i: id, x: 0, y: 0, w, h }, ...shown.map((l) => ({ ...l, y: l.y + h }))]);
    scrollTo({ top: 0 });
  };
  const key = (e: KeyboardEvent, id: string) => {
    if (!editing || e.target !== e.currentTarget) return;
    if (e.key === "Delete") return remove(id);
    const d = ARROWS[e.key];
    if (!d) return;
    e.preventDefault();
    if (!e.shiftKey) return save(nudge(shown, id, ...d));
    const { minW = 2, minH = 4 } = PANELS[id];
    save(shown.map((l) => (l.i !== id ? l : {
      ...l, w: Math.min(COLS - l.x, Math.max(minW, l.w + d[0])), h: Math.max(minH, l.h + d[1]),
    })));
  };

  return (
    <>
      {editing && (
        <div className="editbar">
          <p>Drag a panel to move it, or its bottom right corner to resize it. With the keyboard, select a panel and use the arrow keys, or Shift and the arrow keys to resize.</p>
          <select className="btn" value="" onChange={(e) => add(e.target.value)} disabled={!hidden.length} aria-label="Add a panel">
            <option value="">{hidden.length ? "Add panel" : "All panels added"}</option>
            {hidden.map((id) => <option key={id} value={id}>{PANELS[id].name}</option>)}
          </select>
          <button className="btn" onClick={() => set({ layout: defaultPrefs().layout })}>Reset</button>
          <button className="btn" onClick={() => { set({ layout: before }); setEditing(false); }}>Cancel</button>
          <button className="btn primary" onClick={() => setEditing(false)}>Done</button>
        </div>
      )}
      {!editing && <Alerts snap={view.snap} points={view.points} prefs={prefs} />}
      <div ref={containerRef} className={`board ${narrow ? "stacked" : ""} ${editing ? "editing" : ""}`}>
        {mounted && narrow && [...shown].sort(reading).map((l) => <div key={l.i} className="cell">{PANELS[l.i].render(view)}</div>)}
        {mounted && !narrow && (
          <GridLayout
            width={width}
            layout={items}
            gridConfig={{ cols: COLS, rowHeight: Math.round((20 * prefs.size) / 13) - GAP, margin: [GAP, GAP], containerPadding: [0, 0] }}
            dragConfig={{ enabled: editing, cancel: ".remove" }}
            resizeConfig={{ enabled: editing, handles: ["se"] }}
            onLayoutChange={(next) => {
              const plain = next.map(strip);
              if (editing && JSON.stringify(plain) !== JSON.stringify(shown.map(strip))) save(plain);
            }}
          >
            {shown.map((l) => (
              <div key={l.i} className="cell" tabIndex={editing ? 0 : undefined} onKeyDown={(e) => key(e, l.i)}
                role={editing ? "group" : undefined} aria-label={editing ? `${PANELS[l.i].name} panel` : undefined}>
                <div className="body" inert={editing}>{PANELS[l.i].render(view)}</div>
                {editing && <button className="remove" onClick={() => remove(l.i)} aria-label={`Remove ${PANELS[l.i].name}`} title="Remove"><X /></button>}
              </div>
            ))}
          </GridLayout>
        )}
        {!shown.length && !editing && <p className="empty">No panels here. Use Edit layout to add some.</p>}
      </div>
    </>
  );
}

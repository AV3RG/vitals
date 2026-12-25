import { type KeyboardEvent, type PointerEvent, type ReactNode, memo, useLayoutEffect, useRef, useState } from "react";
import type { Point } from "./data";
import { clock, fillMode } from "./prefs";
import { Link, type Page } from "./router";

export interface Series {
  label: string; slot: 1 | 2 | 3; get: (p: Point) => number | null | undefined;
  /** Shown in place of the current value when there is none. */
  none?: string;
}
interface ChartProps {
  title: string;
  hint?: string;
  /** Page the title opens. */
  to?: Page;
  points: Point[];
  minutes: number;
  series: Series[];
  format: (v: number) => string;
  /** Fixed top of the axis; otherwise it fits the data, but never below `floor`. */
  max?: number;
  floor?: number;
  /** 1024 for memory, so ticks land on round GiB. */
  unit?: number;
}

const TOP = 8, BOTTOM = 20, LEFT = 66, RIGHT = 4;
const GAP_MS = 5000;

function niceMax(v: number, unit: number) {
  const scale = unit ** Math.max(0, Math.floor(Math.log(Math.max(v, 1)) / Math.log(unit)));
  const x = v / scale;
  const mag = 10 ** Math.floor(Math.log10(Math.max(x, 1e-9)));
  return [1, 2, 3, 4, 6, 8, 10].find((s) => s * mag >= x)! * mag * scale;
}

function useSize() {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, H: 0 });
  useLayoutEffect(() => {
    const el = ref.current!;
    const ro = new ResizeObserver(() => setSize({ width: el.clientWidth, H: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, size] as const;
}

/** At most `n` evenly spaced points, always keeping the newest. */
function thin(points: Point[], n: number) {
  const step = Math.ceil(points.length / n);
  return step <= 1 ? points : points.filter((_, i) => (points.length - 1 - i) % step === 0);
}

function linePath(points: Point[], get: Series["get"], x: (t: number) => number, y: (v: number) => number, gap: number) {
  let d = "", last = -Infinity;
  for (const p of points) {
    const v = get(p);
    if (v == null) continue;
    d += `${p.t - last > gap ? "M" : "L"}${x(p.t).toFixed(1)} ${y(v).toFixed(1)}`;
    last = p.t;
  }
  return d;
}

export const TimeChart = memo(function TimeChart(props: ChartProps) {
  const { title, hint, to, points, minutes, series, format, floor = 1, unit = 1000 } = props;
  const [ref, { width, H }] = useSize();
  const [hoverT, setHoverT] = useState<number | null>(null);
  const [table, setTable] = useState(false);

  const end = points.at(-1)?.t ?? 0;
  const start = end - minutes * 60_000;
  const visible = points.filter((p) => p.t >= start);
  const plotted = thin(visible, 300);
  const peak = Math.max(floor, ...visible.flatMap((p) => series.map((s) => s.get(p) ?? 0)));
  const max = props.max ?? niceMax(peak, unit);
  const x = (t: number) => LEFT + ((t - start) / (end - start || 1)) * (width - LEFT - RIGHT);
  const y = (v: number) => TOP + (1 - Math.min(v, max) / max) * (H - TOP - BOTTOM);
  const gap = Math.max(GAP_MS, ((plotted[1]?.t ?? 0) - (plotted[0]?.t ?? 0)) * 2.5);

  const nearest = (t: number) =>
    visible.reduce<Point | null>((best, p) => (!best || Math.abs(p.t - t) < Math.abs(best.t - t) ? p : best), null);
  const hover = hoverT == null ? null : nearest(hoverT);
  const latest = visible.at(-1);

  const move = (e: PointerEvent<SVGSVGElement>) => {
    const px = e.clientX - e.currentTarget.getBoundingClientRect().left;
    setHoverT(start + ((px - LEFT) / (width - LEFT - RIGHT)) * (end - start));
  };
  const key = (e: KeyboardEvent) => {
    const dir = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
    if (!dir) return;
    e.preventDefault();
    setHoverT(Math.min(end, Math.max(start, (hover?.t ?? end) + dir * (minutes * 1000))));
  };

  return (
    <section className="panel chart">
      <header>
        <h2 title={hint}>{to ? <Link to={to}>{title}</Link> : title}</h2>
        <button className="quiet" onClick={() => setTable(!table)} aria-label={`Show ${title} as a ${table ? "chart" : "table"}`}>
          {table ? "Chart" : "Table"}
        </button>
      </header>
      <div ref={ref} className="plot">
        {table ? (
          <div className="scroll" tabIndex={0}>
            <table>
              <thead><tr><th>Time</th>{series.map((s) => <th key={s.label} className="n">{s.label}</th>)}</tr></thead>
              <tbody>
                {thin(visible, 60).reverse().map((p) => (
                  <tr key={p.t}>
                    <td>{clock(p.t)}</td>
                    {series.map((s) => <td key={s.label} className="n">{s.get(p) == null ? "–" : format(s.get(p)!)}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : width > 0 && H > TOP + BOTTOM && (
          <>
            <svg width={width} height={H} role="img" tabIndex={0}
              aria-label={`${title}, last ${minutes} minutes. Use the arrow keys to read values.`}
              onPointerMove={move} onPointerLeave={() => setHoverT(null)} onBlur={() => setHoverT(null)} onKeyDown={key}>
              {(H > 240 ? [0, 0.25, 0.5, 0.75, 1] : [0, 0.5, 1]).map((f) => (
                <g key={f}>
                  <line className={f ? "grid" : "axis"} x1={LEFT} x2={width - RIGHT} y1={y(max * f)} y2={y(max * f)} />
                  <text className="tick" x={LEFT - 8} y={y(max * f)} dy="0.32em" textAnchor="end">{format(max * f)}</text>
                </g>
              ))}
              <text className="tick" x={LEFT} y={H - 5}>−{minutes} min</text>
              <text className="tick" x={width - RIGHT} y={H - 5} textAnchor="end">Now</text>
              {series.map((s) => {
                const d = linePath(plotted, s.get, x, y, gap);
                const whole = plotted.length > 1 && s.get(plotted[0]) != null && s.get(plotted[plotted.length - 1]) != null && !d.slice(1).includes("M");
                return (
                  <g key={s.label} style={{ color: `var(--series-${s.slot})` }}>
                    {(fillMode() === "always" || (fillMode() === "auto" && series.length === 1)) && whole && (
                      <path d={`${d}L${x(end)} ${y(0)}L${x(plotted[0].t)} ${y(0)}Z`} fill="currentColor" opacity={0.1} />
                    )}
                    <path d={d} className="line" />
                  </g>
                );
              })}
              {hover && (
                <>
                  <line className="cross" x1={x(hover.t)} x2={x(hover.t)} y1={TOP} y2={H - BOTTOM} />
                  {series.map((s) => s.get(hover) != null && (
                    <circle key={s.label} className="dot" cx={x(hover.t)} cy={y(s.get(hover)!)} r={4}
                      style={{ fill: `var(--series-${s.slot})` }} />
                  ))}
                </>
              )}
            </svg>
            {hover && (
              <div className="tip" style={x(hover.t) > width / 2 ? { right: width - x(hover.t) + 12 } : { left: x(hover.t) + 12 }}>
                <small>{clock(hover.t)}</small>
                {series.map((s) => (
                  <div key={s.label}>
                    <i style={{ background: `var(--series-${s.slot})` }} />
                    <b>{s.get(hover) == null ? "–" : format(s.get(hover)!)}</b> {s.label}
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>
      <ul className="legend">
        {series.map((s) => (
          <li key={s.label}>
            <i style={{ background: `var(--series-${s.slot})` }} />
            {s.label} <b>{latest && s.get(latest) != null ? format(s.get(latest)!) : s.none ?? "–"}</b>
          </li>
        ))}
      </ul>
    </section>
  );
});

export interface Small { key: string; name: string; note?: string; get: (p: Point) => number | undefined }

/** One small graph per item, sharing a scale, a time axis and a crosshair. */
export function SmallCharts({ title, points, minutes, items, format, min = 0, max = 100, range = false }: {
  title: string; points: Point[]; minutes: number; items: Small[]; format: (v: number) => string;
  min?: number; max?: number;
  /** Show the lowest and highest value of the period. */
  range?: boolean;
}) {
  const [hoverT, setHoverT] = useState<number | null>(null);
  const end = points.at(-1)?.t ?? 0;
  const start = end - minutes * 60_000;
  const visible = points.filter((p) => p.t >= start);
  const plotted = thin(visible, 150);
  const gap = Math.max(GAP_MS, ((plotted[1]?.t ?? 0) - (plotted[0]?.t ?? 0)) * 2.5);
  const x = (t: number) => ((t - start) / (end - start || 1)) * 100;
  const y = (v: number) => 100 - ((Math.min(max, Math.max(min, v)) - min) / (max - min)) * 100;
  const hover = hoverT == null ? null
    : visible.reduce<Point | null>((best, p) => (!best || Math.abs(p.t - hoverT) < Math.abs(best.t - hoverT) ? p : best), null);
  const shown = hover ?? visible.at(-1);
  const show = (v: number | undefined) => (v == null ? "–" : format(v));
  const move = (e: PointerEvent<SVGSVGElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    setHoverT(start + ((e.clientX - box.left) / box.width) * (end - start));
  };
  return (
    <section className="panel">
      <header>
        <h2>{title}</h2>
        <span className="dim">{hover ? clock(hover.t) : `Last ${minutes} min, scale ${format(min)} to ${format(max)}`}</span>
      </header>
      <ol className={`small ${items.length > 9 ? "four" : "three"}`}>
        {items.map(({ key, name, note, get }) => {
          const d = linePath(plotted, get, x, y, gap);
          const whole = plotted.length > 1 && get(plotted[0]) != null && get(plotted[plotted.length - 1]) != null && !d.slice(1).includes("M");
          const values = range ? visible.map(get).filter((v) => v != null) : [];
          return (
            <li key={key}>
              <div>
                <span>{name}</span>
                {note && !hover && <span className="dim">{note}</span>}
                <b>{shown && show(get(shown))}</b>
              </div>
              <svg viewBox="0 0 100 100" preserveAspectRatio="none" role="img" aria-label={`${name}, now ${shown && show(get(shown))}`}
                onPointerMove={move} onPointerLeave={() => setHoverT(null)}>
                <line className="grid" x1={0} x2={100} y1={50} y2={50} />
                {whole && fillMode() !== "never" && <path d={`${d}L100 100L${x(plotted[0].t)} 100Z`} className="area" />}
                <path d={d} className="line" />
                {hover && <line className="cross" x1={x(hover.t)} x2={x(hover.t)} y1={0} y2={100} />}
              </svg>
              {values.length > 0 && <p>Low {format(Math.min(...values))}, high {format(Math.max(...values))}</p>}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

export function Meter({ value, label, right, warn = 80, crit = 92 }: {
  value: number; label: ReactNode; right: ReactNode; warn?: number; crit?: number;
}) {
  const level = value >= crit ? "critical" : value >= warn ? "warning" : "normal";
  return (
    <div className="meter">
      <div><span>{label}</span><span className="n">{right}</span></div>
      <div className={`track ${level}`}><i style={{ width: `${Math.min(100, value)}%` }} /></div>
    </div>
  );
}

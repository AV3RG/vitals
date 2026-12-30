import { type KeyboardEvent, type PointerEvent, type ReactNode, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Live, steady } from "./Live";
import type { Point } from "./data";
import { Glide, LEAD_MS } from "./motion";
import { clock, fillMode, graphsMove } from "./prefs";
import { Link, type Page } from "./router";

interface Timed { t: number }
export interface Series<P = Point> {
  label: string; slot: 1 | 2 | 3; get: (p: P) => number | null | undefined;
  /** Shown in place of the current value when there is none. */
  none?: string;
}
interface ChartProps<P> {
  title: string;
  hint?: string;
  /** Always shown under the chart, unlike `hint`. */
  note?: string;
  /** Page the title opens. */
  to?: Page;
  points: P[];
  minutes: number;
  series: Series<P>[];
  format: (v: number) => string;
  /** Fixed top of the axis; otherwise it fits the data, but never below `floor`. */
  max?: number;
  floor?: number;
  /** Never smooth the current values. */
  exact?: boolean;
  /** What is being measured, if that can change: values don't count from one to another. */
  subject?: string;
  /** Milliseconds without a point that leave a hole in the line. */
  gap?: number;
  /** 1024 for memory, so ticks land on round GiB. */
  unit?: number;
}

const TOP = 8, BOTTOM = 20, LEFT = 66, RIGHT = 4;
const GAP_MS = 5000;
/** Process scans can be 5 s apart. */
export const SCAN_GAP_MS = 12_500;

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

/** A little over 5 minutes of seconds, so that range is drawn whole. */
const PLOTTED = 320;
/**
 * About `n` points for a range, always keeping the newest. Points can be unevenly
 * spaced, so this keeps the last of each time slot. Slots don't move with the
 * range, or the line would change shape on every update.
 */
function thin<P extends Timed>(points: P[], minutes: number, n: number) {
  if (points.length <= n) return points;
  const slot = (p: P) => Math.floor((p.t * n) / (minutes * 60_000));
  return points.filter((p, i) => i === points.length - 1 || slot(p) !== slot(points[i + 1]));
}
/** The points on screen, and those that slide out of it. */
const withLead = <P extends Timed>(points: P[], start: number) => points.filter((p) => p.t >= start - (graphsMove() ? LEAD_MS : 0));
const gapFor = (minutes: number, n: number, least = GAP_MS) => Math.max(least, ((minutes * 60_000) / n) * 2.5);

function linePath<P extends Timed>(points: P[], get: Series<P>["get"], x: (t: number) => number, y: (v: number) => number, gap: number) {
  let d = "", last = -Infinity;
  for (const p of points) {
    const v = get(p);
    if (v == null) continue;
    d += `${p.t - last > gap ? "M" : "L"}${x(p.t).toFixed(1)} ${y(v).toFixed(1)}`;
    last = p.t;
  }
  return d;
}

export const TimeChart = memo(function TimeChart<P extends Timed>(props: ChartProps<P>) {
  const { title, hint, note, to, points, minutes, series, format, exact, subject, floor = 1, unit = 1000 } = props;
  const [ref, { width, H }] = useSize();
  const [hoverT, setHoverT] = useState<number | null>(null);
  const [table, setTable] = useState(false);

  const end = points.at(-1)?.t ?? 0;
  const start = end - minutes * 60_000;
  const visible = points.filter((p) => p.t >= start);
  const plotted = thin(withLead(points, start), minutes, PLOTTED);
  const peak = Math.max(floor, ...visible.flatMap((p) => series.map((s) => s.get(p) ?? 0)));
  const max = props.max ?? niceMax(peak, unit);
  const x = (t: number) => LEFT + ((t - start) / (end - start || 1)) * (width - LEFT - RIGHT);
  const y = (v: number) => TOP + (1 - Math.min(v, max) / max) * (H - TOP - BOTTOM);
  const plotWidth = width - LEFT - RIGHT;
  const gap = gapFor(minutes, PLOTTED, props.gap);

  const nearest = (t: number) =>
    visible.reduce<P | null>((best, p) => (!best || Math.abs(p.t - t) < Math.abs(best.t - t) ? p : best), null);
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
              <thead><tr><th>Time</th>{series.map((s) => <th key={s.label} className={props.max === 100 ? "n short" : "n"}>{s.label}</th>)}</tr></thead>
              <tbody>
                {thin(visible, minutes, 60).reverse().map((p) => (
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
            </svg>
            <Glide end={end} span={minutes * 60_000} max={max} base={y(0)} grain={50 / plotWidth} hold={hover != null}
              viewBox={`${LEFT} 0 ${plotWidth + 1} ${H}`} style={{ left: LEFT, width: plotWidth + 1, height: H }}>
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
            </Glide>
            {hover && (
              <svg className="marks" width={width} height={H} aria-hidden="true">
                <line className="cross" x1={x(hover.t)} x2={x(hover.t)} y1={TOP} y2={H - BOTTOM} />
                {series.map((s) => s.get(hover) != null && (
                  <circle key={s.label} className="dot" cx={x(hover.t)} cy={y(s.get(hover)!)} r={4}
                    style={{ fill: `var(--series-${s.slot})` }} />
                ))}
              </svg>
            )}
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
            {s.label} <b><Live key={subject} value={exact ? latest && s.get(latest) : steady(visible, s.get)} format={format} none={s.none} /></b>
          </li>
        ))}
      </ul>
      {note && <p className="dim note">{note}</p>}
    </section>
  );
}) as <P extends Timed = Point>(props: ChartProps<P>) => ReactNode; // memo() drops the type parameter

/** Line for a table cell. `read` must keep its identity while the data is unchanged; it only runs on screen. */
export const Sparkline = memo(function Sparkline({ read, minutes, floor, label }: {
  read: () => { t: number; v: number | null }[]; minutes: number; floor: number; label: (now: number, peak: number) => string;
}) {
  const ref = useRef<SVGSVGElement>(null);
  const [onScreen, setOnScreen] = useState(false);
  useEffect(() => {
    const io = new IntersectionObserver((e) => setOnScreen(e[e.length - 1].isIntersecting), { rootMargin: "100px" });
    io.observe(ref.current!);
    return () => io.disconnect();
  }, []);
  const drawn = useMemo(() => {
    const points = onScreen ? read() : [];
    if (!points.length) return null;
    const end = points[points.length - 1].t, start = end - minutes * 60_000;
    const peak = Math.max(0, ...points.map((p) => p.v ?? 0));
    const x = (t: number) => ((t - start) / (end - start)) * 100;
    const d = linePath(points, (p) => p.v, x, (v) => 100 - (v / Math.max(floor, peak)) * 100, SCAN_GAP_MS);
    const first = points.find((p) => p.v != null);
    const area = first && fillMode() !== "never" && !d.slice(1).includes("M") ? `${d}L100 100L${x(first.t)} 100Z` : null;
    return { d, area, text: label(points[points.length - 1].v ?? 0, peak) };
  }, [onScreen, read, minutes, floor, label]);
  return (
    <svg ref={ref} className="spark" viewBox="0 0 100 100" preserveAspectRatio="none" role="img" aria-label={drawn?.text}>
      {drawn && <><title>{drawn.text}</title>{drawn.area && <path d={drawn.area} className="area" />}<path d={drawn.d} className="line" /></>}
    </svg>
  );
});

export interface Small { key: string; name: string; note?: string; /** Kept whole where `note` has no room. */ extra?: string; get: (p: Point) => number | undefined }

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
  const plotted = thin(withLead(points, start), minutes, 150);
  const gap = gapFor(minutes, 150);
  const x = (t: number) => ((t - start) / (end - start || 1)) * 100;
  const y = (v: number) => 100 - ((Math.min(max, Math.max(min, v)) - min) / (max - min)) * 100;
  const hover = hoverT == null ? null
    : visible.reduce<Point | null>((best, p) => (!best || Math.abs(p.t - hoverT) < Math.abs(best.t - hoverT) ? p : best), null);
  const show = (v: number | null | undefined) => (v == null ? "–" : format(v));
  const move = (e: PointerEvent<HTMLElement>) => {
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
        {items.map(({ key, name, note, extra, get }) => {
          const d = linePath(plotted, get, x, y, gap);
          const whole = plotted.length > 1 && get(plotted[0]) != null && get(plotted[plotted.length - 1]) != null && !d.slice(1).includes("M");
          const now = hover ? get(hover) : steady(visible, get);
          const values = range ? visible.map(get).filter((v) => v != null) : [];
          return (
            <li key={key}>
              <div>
                <span>{name}</span>
                {extra && !hover && <span className="extra">{extra}</span>}
                {note && !hover && <span className="dim">{note}</span>}
                <b>{hover ? show(now) : <Live value={now} format={format} />}</b>
              </div>
              <div className="frame" role="img" aria-label={`${name}, now ${show(now)}`} onPointerMove={move} onPointerLeave={() => setHoverT(null)}>
                <svg viewBox="0 0 100 100" preserveAspectRatio="none"><line className="grid" x1={0} x2={100} y1={50} y2={50} /></svg>
                <Glide end={end} span={minutes * 60_000} max={max - min} base={100} grain={0.15} hold={hover != null} viewBox="0 0 100 100">
                  {whole && fillMode() !== "never" && <path d={`${d}L100 100L${x(plotted[0].t)} 100Z`} className="area" />}
                  <path d={d} className="line" />
                </Glide>
                {hover && <svg viewBox="0 0 100 100" preserveAspectRatio="none"><line className="cross" x1={x(hover.t)} x2={x(hover.t)} y1={0} y2={100} /></svg>}
              </div>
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

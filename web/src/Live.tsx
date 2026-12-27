import { useLayoutEffect, useRef } from "react";
import { animated, smoothing } from "./prefs";

/** Samples further apart than this aren't averaged together. */
const GAP_MS = 5000;

/**
 * The newest value, averaged with the ones before it if smoothing is on.
 * Worked out from the samples each time, so it doesn't depend on how often the screen updates.
 */
export function steady<P extends { t: number }>(points: P[], get: (p: P) => number | null | undefined): number | null {
  const last = points.length - 1, tau = smoothing() * 1000;
  const now = last < 0 ? null : get(points[last]) ?? null;
  if (now == null || !tau) return now;
  // Older samples would count for under 1%. Leaving them out lets it land exactly on a value that holds, such as 0.
  const from = points[last].t - 5 * tau;
  let i = last;
  while (i > 0 && points[i - 1].t >= from && points[i].t - points[i - 1].t <= GAP_MS && get(points[i - 1]) != null) i--;
  let v = get(points[i])!;
  while (++i <= last) v += (get(points[i])! - v) * (1 - Math.exp((points[i - 1].t - points[i].t) / tau));
  return v;
}

// Each step repaints, which is most of the cost, so there are only a few.
const STEP_MS = 80, COUNT_MS = 400;
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
const still = () => reduced.matches || document.hidden;

// One timer for every number, running only while some are moving.
const moving = new Set<(now: number) => void>();
let timer = 0;
function start(step: (now: number) => void) {
  moving.add(step);
  timer ||= window.setInterval(() => {
    const now = performance.now();
    for (const s of moving) s(now);
    if (!moving.size) { clearInterval(timer); timer = 0; }
  }, STEP_MS);
}

/** The true value is always in the page, for layout and screen readers; the count is drawn over it. */
function Counting({ value, format }: { value: number; format: (v: number) => string }) {
  const box = useRef<HTMLSpanElement>(null);
  const shown = useRef({ value, since: performance.now() });
  useLayoutEffect(() => {
    const el = box.current!, over = el.lastElementChild!, s = shown.current;
    const from = s.value, began = performance.now();
    // Done well before the next value, however fast they come.
    const length = Math.min(COUNT_MS, (began - s.since) * 0.6);
    if (from === value) return;
    s.since = began;
    if (still() || format(from) === format(value)) { s.value = value; return; }
    const stop = () => { moving.delete(step); el.classList.remove("moving"); delete el.dataset.from; over.textContent = ""; };
    const step = (now: number) => {
      const left = 1 - (now - began) / length;
      if (!(left > 0) || still()) { s.value = value; stop(); return; }
      s.value = value + (from - value) * left ** 3;
      const text = format(s.value);
      if (over.textContent !== text) over.textContent = text;
    };
    el.classList.add("moving");
    over.textContent = el.dataset.from = format(from);
    start(step);
    return stop;
  }, [value]);
  return <span ref={box} className="num"><span>{format(value)}</span><span aria-hidden="true" /></span>;
}

/** A current reading, which counts to each new value if that is turned on. */
export function Live({ value, format, none = "–" }: { value: number | null | undefined; format: (v: number) => string; none?: string }) {
  if (value == null) return none;
  return animated() ? <Counting value={value} format={format} /> : format(value);
}

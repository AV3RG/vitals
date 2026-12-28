import { type CSSProperties, type ReactNode, useLayoutEffect, useRef } from "react";
import { graphsMove } from "./prefs";

const reduced = matchMedia("(prefers-reduced-motion: reduce)");
export const still = () => reduced.matches || document.hidden;

type Step = (now: number) => void;
/** One timer for everything that moves at a pace, running only while something does. */
export function ticker(every: number) {
  const moving = new Set<Step>();
  let timer = 0;
  return {
    start(step: Step) {
      moving.add(step);
      timer ||= window.setInterval(() => {
        const now = performance.now();
        for (const s of moving) s(now);
        if (!moving.size) { clearInterval(timer); timer = 0; }
      }, every);
    },
    stop: (step: Step) => { moving.delete(step); },
  };
}

/** Every step costs a repaint; 20 a second still looks smooth. */
const STEP_MS = 50;
const frames = ticker(STEP_MS);
const SCALE_MS = 300;
/** Longest slide: with slow updates the newest reading shouldn't take as long to appear. */
const SLIDE_MS = 1000;
/** A longer jump, as after a pause, isn't slid over. Process scans can be 5 s apart and the screen can update every 10. */
export const LEAD_MS = 12_000;

/** Whether each graph is near the screen; one that isn't needn't move. */
const near = new WeakMap<Element, boolean>();
const watcher = new IntersectionObserver((entries) => { for (const e of entries) near.set(e.target, e.isIntersecting); }, { rootMargin: "100px" });

/**
 * Holds a graph's lines, and slides them along as time passes instead of jumping.
 * They are drawn where they end up and then moved back, so they need points up to
 * LEAD_MS before the left edge.
 *
 * Drawing lines is the costly part, so they get a layer of their own: the browser
 * draws it once for each reading, and then only moves the picture.
 */
export function Glide({ end, span, max, base, grain, hold, viewBox, style, children }: {
  /** Time at the right edge, and how much fits between the edges. */
  end: number; span: number;
  /** Top of the scale, and where its zero is drawn. */
  max: number; base: number;
  /** Smallest move worth showing, in hundredths of the width. */
  grain: number;
  /** Stay put, as while values are being read off. */
  hold: boolean;
  viewBox: string;
  style?: CSSProperties;
  children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const layer = useRef<SVGSVGElement>(null);
  const g = useRef<SVGGElement>(null);
  const last = useRef({ end, span, max, at: 0, x: 0, scale: 1 });
  useLayoutEffect(() => {
    const el = box.current!;
    watcher.observe(el);
    return () => watcher.unobserve(el);
  }, []);
  useLayoutEffect(() => {
    const s = last.current, now = performance.now();
    const passed = end - s.end;
    const slides = s.span === span && passed >= 0 && passed <= LEAD_MS;
    const go = s.at > 0 && slides && graphsMove() && !hold && !still() && near.get(box.current!) !== false;
    const x = go ? s.x + (passed / span) * 100 : 0;
    const scale = go ? (s.scale * max) / s.max : 1;
    // Slightly longer than the wait, so that it is still moving when the next reading comes.
    const length = Math.min(SLIDE_MS, now - s.at) * 1.05;
    last.current = { end, span, max, at: passed || !s.at ? now : s.at, x, scale };

    // The browser runs this without waking the page. Each step is a repaint, so there are no more than can be seen.
    const steps = Math.ceil(Math.min(length / STEP_MS, x / grain));
    const slide = steps > 0 ? layer.current!.animate({ transform: [`translateX(${x}%)`, "translateX(0)"] }, { duration: length, easing: `steps(${steps})` }) : null;

    const draw = () => {
      const k = last.current.scale;
      if (k === 1) g.current!.removeAttribute("transform");
      else g.current!.setAttribute("transform", `translate(0 ${(base * (1 - k)).toFixed(3)}) scale(1 ${k.toFixed(4)})`);
    };
    draw();
    const step = (t: number) => {
      const eased = still() ? 1 : Math.min(1, (t - now) / SCALE_MS);
      last.current.scale = eased === 1 ? 1 : 1 + (scale - 1) * (1 - eased) ** 3;
      draw();
      if (eased === 1) frames.stop(step);
    };
    if (scale !== 1) frames.start(step);
    return () => {
      frames.stop(step);
      slide?.cancel();
      last.current.x = length > 0 ? x * Math.max(0, 1 - (performance.now() - now) / length) : 0;
    };
  }, [end, span, max, base, grain, hold]);
  return (
    <div ref={box} className="glide" style={style} aria-hidden="true">
      <svg ref={layer} viewBox={viewBox} preserveAspectRatio="none"><g ref={g}>{children}</g></svg>
    </div>
  );
}

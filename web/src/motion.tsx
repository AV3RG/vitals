import { type ReactNode, useLayoutEffect, useRef } from "react";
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

// Each step repaints, which is most of the cost: 20 a second still looks smooth.
const frames = ticker(50);
const SCALE_MS = 300;
/** Longest slide: with slow updates the newest reading shouldn't take as long to appear. */
const SLIDE_MS = 1000;
/** A longer jump, as after a pause, isn't slid over. Process scans can be 5 s apart and the screen can update every 10. */
export const LEAD_MS = 12_000;

/**
 * Holds a graph's lines, and slides them along as time passes instead of jumping.
 * They are drawn where they end up and then moved back, so they need points up to
 * LEAD_MS before the left edge, and something that clips them at both edges.
 */
export function Glide({ end, perMs, max, base, grain, hold, children }: {
  /** Time at the right edge. */
  end: number;
  /** Width of a millisecond. */
  perMs: number;
  /** Top of the scale, and where its zero is drawn. */
  max: number; base: number;
  /** Smallest move worth a repaint. */
  grain: number;
  /** Stay put, as while values are being read off. */
  hold: boolean;
  children: ReactNode;
}) {
  const g = useRef<SVGGElement>(null);
  const last = useRef({ end, perMs, max, at: 0, x: 0, scale: 1 });
  useLayoutEffect(() => {
    const el = g.current!, s = last.current, now = performance.now();
    const passed = end - s.end;
    const slides = s.perMs === perMs && passed >= 0 && passed <= LEAD_MS;
    const go = s.at > 0 && slides && graphsMove() && !hold && !still();
    const x = go ? s.x + passed * perMs : 0;
    const scale = go ? (s.scale * max) / s.max : 1;
    // Slightly longer than the wait, so that it is still moving when the next reading comes.
    const length = Math.min(SLIDE_MS, now - s.at) * 1.05;
    last.current = { end, perMs, max, at: passed || !s.at ? now : s.at, x, scale };
    let drawn = "";
    const draw = () => {
      const { x, scale } = last.current;
      const at = Math.round(x / grain) * grain;
      const next = at || scale !== 1 ? `translate(${at.toFixed(3)} ${(base * (1 - scale)).toFixed(3)}) scale(1 ${scale.toFixed(4)})` : "";
      if (next === drawn && el.hasAttribute("transform") === !!next) return;
      drawn = next;
      if (next) el.setAttribute("transform", next); else el.removeAttribute("transform");
    };
    draw();
    if (!x && scale === 1) return;
    const step = (t: number) => {
      const stop = still();
      const along = stop ? 1 : Math.min(1, (t - now) / length), eased = stop ? 1 : Math.min(1, (t - now) / SCALE_MS);
      last.current.x = x * (1 - along);
      last.current.scale = 1 + (scale - 1) * (1 - eased) ** 3;
      draw();
      if (along === 1 && eased === 1) frames.stop(step);
    };
    frames.start(step);
    return () => frames.stop(step);
  }, [end, perMs, max, base, grain, hold]);
  return <g ref={g}>{children}</g>;
}

export interface Item { i: string; x: number; y: number; w: number; h: number }
export const COLS = 12;

export const DEFAULT_LAYOUT: Item[] = [
  { i: "stats", x: 0, y: 0, w: 12, h: 5 },
  { i: "cpu", x: 0, y: 5, w: 4, h: 12 },
  { i: "memory", x: 4, y: 5, w: 4, h: 12 },
  { i: "stalled", x: 8, y: 5, w: 4, h: 12 },
  { i: "disk", x: 0, y: 17, w: 4, h: 12 },
  { i: "swap", x: 4, y: 17, w: 4, h: 12 },
  { i: "network", x: 8, y: 17, w: 4, h: 12 },
  { i: "temperature", x: 0, y: 29, w: 4, h: 12 },
  { i: "fans", x: 4, y: 29, w: 4, h: 12 },
  { i: "latency", x: 8, y: 29, w: 4, h: 12 },
  { i: "top-cpu", x: 0, y: 41, w: 6, h: 21 },
  { i: "top-memory", x: 6, y: 41, w: 6, h: 21 },
  { i: "sensors", x: 0, y: 62, w: 4, h: 14 },
  { i: "storage", x: 4, y: 62, w: 4, h: 14 },
  { i: "power", x: 8, y: 62, w: 4, h: 14 },
  { i: "system", x: 0, y: 76, w: 12, h: 5 },
];

const overlap = (a: number, al: number, b: number, bl: number) => a < b + bl && b < a + al;

/** Keyboard move: trades places with the neighbour in that direction. */
export function nudge(layout: Item[], id: string, dx: number, dy: number): Item[] {
  const me = layout.find((l) => l.i === id);
  if (!me) return layout;
  const put = (changes: Record<string, Partial<Item>>) => layout.map((l) => ({ ...l, ...changes[l.i] }));
  if (dy) {
    const inColumn = layout.filter((l) => l.i !== id && overlap(l.x, l.w, me.x, me.w));
    const next = dy < 0
      ? inColumn.filter((l) => l.y < me.y).sort((a, b) => b.y - a.y)[0]
      : inColumn.filter((l) => l.y > me.y).sort((a, b) => a.y - b.y)[0];
    if (!next) return layout;
    return dy < 0 ? put({ [id]: { y: next.y }, [next.i]: { y: next.y + me.h } })
      : put({ [next.i]: { y: me.y }, [id]: { y: me.y + next.h } });
  }
  const beside = layout.find((l) => l.i !== id && l.w === me.w && overlap(l.y, l.h, me.y, me.h)
    && (dx < 0 ? l.x + l.w === me.x : me.x + me.w === l.x));
  if (beside) return put({ [id]: { x: beside.x }, [beside.i]: { x: me.x } });
  return put({ [id]: { x: Math.min(COLS - me.w, Math.max(0, me.x + dx)) } });
}

import { inside } from "./outline";

/**
 * Where the names of a section's pieces go: round the part, each on the side
 * its line gets to by the shortest way across the fewest other pieces, as a
 * line that lies across a pin names that pin as much as its own; in the order
 * their pieces come, and none over another.
 */

interface Point {
  x: number;
  y: number;
}

interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export type Side = "left" | "right" | "top" | "bottom";

export interface Label {
  key: string;
  /** Where its piece is, px: each place its line can end. */
  at: readonly Point[];
  width: number;
  height: number;
}

export interface Laid {
  key: string;
  side: Side;
  /** Its top left corner, px. */
  left: number;
  top: number;
  /** Where its line ends. */
  to: Point;
}

/** A piece's outline on the stage, px, and whose it is. */
export interface Face {
  key: string | null;
  loop: readonly Point[];
}

/** What counts against a side, a line all across another piece being one: its length, of the part's; names over and under a part with room beside it, which are read less easily; the room of a side those there already take; a line that crosses another's. And mild hysteresis for the side it is on, so it stays steady near the middle without sticking on the far side while orbiting. */
const COST = { long: 1.0, upright: 0.18, crowd: 0.3, crossed: 2, stays: -0.14 };

/** Between the part and a name, the least of that where the stage is tight, and between two names, px. */
const GAP = { part: 26, least: 12, name: 8 };

/** The names of one side, in order along it, and where each starts: its middle by its piece, moved on past the one before it, and back from the end as far as those before leave room. */
function spaced<T>(names: readonly T[], place: (l: T) => number, size: (l: T) => number, lo: number, hi: number): Array<[T, number]> {
  const along = [...names].sort((a, b) => place(a) - place(b));
  const starts: number[] = [];
  let least = lo;
  for (const l of along) {
    const start = Math.max(least, place(l) - size(l) / 2);
    starts.push(start);
    least = start + size(l) + GAP.name;
  }
  let most = hi;
  for (let i = along.length - 1; i >= 0; i--) {
    starts[i] = Math.max(lo, Math.min(starts[i]!, most - size(along[i]!)));
    most = starts[i]! - GAP.name;
  }
  return along.map((l, i) => [l, starts[i]!]);
}

/** How far across `loop` the line from `a` to `b` goes, of the piece's size: a pin it runs through is all of it, a wall it steps over next to none. */
function across(a: Point, b: Point, loop: readonly Point[]): number {
  const [xs, ys] = [loop.map((p) => p.x), loop.map((p) => p.y)];
  const [left, right, top, bottom] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  if (Math.max(a.x, b.x) < left || Math.min(a.x, b.x) > right || Math.max(a.y, b.y) < top || Math.min(a.y, b.y) > bottom) return 0;
  const at = [0, 1];
  loop.forEach((p, i) => {
    const t = met(a, b, p, loop[(i + 1) % loop.length]!);
    if (t !== null) at.push(t);
  });
  at.sort((s, t) => s - t);
  const flat = loop.map(({ x, y }) => [x, y] as const);
  const within = at.slice(1).reduce((sum, t, i) => (inside([a.x + ((t + at[i]!) / 2) * (b.x - a.x), a.y + ((t + at[i]!) / 2) * (b.y - a.y)], flat) ? sum + t - at[i]! : sum), 0);
  return Math.min(1, (within * Math.hypot(b.x - a.x, b.y - a.y)) / Math.max(right - left, bottom - top, 1));
}

/** How far along the line from `a` to `b` the one from `c` to `d` crosses it, null where it does not. */
function met(a: Point, b: Point, c: Point, d: Point): number | null {
  const [abx, aby, cdx, cdy] = [b.x - a.x, b.y - a.y, d.x - c.x, d.y - c.y];
  const by = abx * cdy - aby * cdx;
  if (!by) return null;
  const [t, s] = [((c.x - a.x) * cdy - (c.y - a.y) * cdx) / by, ((c.x - a.x) * aby - (c.y - a.y) * abx) / by];
  return t > 0 && t < 1 && s >= 0 && s <= 1 ? t : null;
}

/** `room` is what the names may take of the stage, `was` the sides they were on, and `faces` what a line should not lie across. */
export function layLabels(labels: readonly Label[], part: Box, room: Box, was: ReadonlyMap<string, Side> = new Map(), faces: readonly Face[] = []): Laid[] {
  const free: Record<Side, number> = { right: room.right - part.right, left: part.left - room.left, top: part.top - room.top, bottom: room.bottom - part.bottom };
  const rows = sided(labels, part, free, ["right", "left", "top", "bottom"], was, faces);
  // A row that does not fit across the stage is worse than names over the part's ends.
  const fits = [rows.top, rows.bottom].every((row) => row.reduce((sum, l) => sum + l.width + GAP.name, -GAP.name) <= room.right - room.left);
  const laid = fits ? rows : sided(labels, part, free, ["right", "left"], was, faces);
  return (Object.entries(laid) as Array<[Side, Array<Label & { to: Point }>]>).flatMap(([side, names]) =>
    side === "top" || side === "bottom"
      ? spaced(names, (l) => l.to.x, (l) => l.width, room.left, room.right).map(([l, left]): Laid => ({ key: l.key, side, left, top: side === "bottom" ? Math.min(room.bottom - l.height, part.bottom + GAP.part) : Math.max(room.top, part.top - GAP.part - l.height), to: l.to }))
      : spaced(names, (l) => l.to.y, (l) => l.height, room.top, room.bottom).map(([l, top]): Laid => ({ key: l.key, side, left: side === "right" ? Math.min(room.right - l.width, part.right + GAP.part) : Math.max(room.left, part.left - GAP.part - l.width), top, to: l.to })),
  );
}

/** The names shared out among those of `sides` that have room for them, `free` px of it, each with where its line ends: at the place of its piece nearest the name. One no side has room for lies over the part's ends. */
function sided(labels: readonly Label[], part: Box, free: Record<Side, number>, sides: readonly Side[], was: ReadonlyMap<string, Side>, faces: readonly Face[]): Record<Side, Array<Label & { to: Point }>> {
  const out: ReturnType<typeof sided> = { right: [], left: [], top: [], bottom: [] };
  const span = Math.max(part.right - part.left, part.bottom - part.top, 1);
  const lines: Array<[Point, Point]> = [];
  for (const l of labels) {
    let best: { side: Side; to: Point; edge: Point; cost: number } | null = null;
    const room = sides.filter((s) => free[s] >= (s === "left" || s === "right" ? l.width : l.height) + GAP.least);
    const beside = room.includes("left") && room.includes("right");
    for (const side of room.length ? room : (["right", "left"] as const)) {
      const axis = side === "left" || side === "right" ? "x" : "y";
      const far = side === "right" || side === "bottom";
      const to = l.at.reduce((a, b) => ((far ? b[axis] > a[axis] : b[axis] < a[axis]) ? b : a));
      const edge = { ...to, [axis]: far ? Math.max(to[axis], part[side]) : Math.min(to[axis], part[side]) };
      const cost =
        faces.reduce((sum, f) => (f.key === l.key || f.loop.length < 3 ? sum : sum + across(to, edge, f.loop)), 0) +
        (COST.long * Math.abs(edge[axis] - to[axis])) / span +
        (axis === "y" && beside ? COST.upright : 0) +
        (COST.crowd * out[side].reduce((sum, o) => sum + (axis === "x" ? o.height : o.width), 0)) / span +
        COST.crossed * lines.filter(([c, d]) => met(to, edge, c, d) !== null).length +
        (was.get(l.key) === side ? COST.stays : 0);
      if (!best || cost < best.cost - 1e-6) best = { side, to, edge, cost };
    }
    out[best!.side].push({ ...l, to: best!.to });
    lines.push([best!.to, best!.edge]);
  }
  return out;
}

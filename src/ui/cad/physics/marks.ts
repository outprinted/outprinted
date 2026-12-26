/**
 * Where the marks of Try it are laid over the stage: each a label by its point
 * of the part, joined to it by a line. None covers another, its line included,
 * nor the dock and the numbers, nor leaves the stage; one that fits nowhere is
 * not shown. A label over the part would hide what it is about, so it stands
 * beside the part and only its line goes in, and it lies on the part only where
 * that leaves no room beside it.
 */

export interface Size {
  w: number;
  h: number;
}

export interface Rect extends Size {
  x: number;
  y: number;
}

export interface Mark {
  id: string;
  /** Where its point is on the stage, px. */
  at: { x: number; y: number };
  label: Size;
}

/** Which way its label is from its point. */
type Side = "up" | "down" | "left" | "right";

export interface Placed {
  label: Rect;
  /** From the point to the label. */
  line: Rect;
  side: Side;
}

const EDGE = 10;
const APART = 8;
const LINES = [38, 66, 100, 140];
/** How much farther a line may be before it goes another way than up. */
const RATHER_UP = 24;

const apart = (a: Rect, b: Rect, by = APART) => a.x + a.w + by <= b.x || b.x + b.w + by <= a.x || a.y + a.h + by <= b.y || b.y + b.h + by <= a.y;

/** The box round `points`; none where there are none. */
export function round(points: ReadonlyArray<{ x: number; y: number }>): Rect | undefined {
  if (!points.length) return undefined;
  const [x, y] = [Math.min(...points.map((p) => p.x)), Math.min(...points.map((p) => p.y))];
  return { x, y, w: Math.max(...points.map((p) => p.x)) - x, h: Math.max(...points.map((p) => p.y)) - y };
}

/** The line from a mark's point to its label. */
function lineTo({ x, y }: Mark["at"], side: Side, label: Rect): Rect {
  if (side === "up") return { x: x - 1, y: label.y + label.h, w: 2, h: y - label.y - label.h };
  if (side === "down") return { x: x - 1, y, w: 2, h: label.y - y };
  if (side === "left") return { x: label.x + label.w, y: y - 1, w: x - label.x - label.w, h: 2 };
  return { x, y: y - 1, w: label.x - x, h: 2 };
}

/** The box round all of `rects`. */
const about = (...rects: Rect[]): Rect => round(rects.flatMap(({ x, y, w, h }) => [{ x, y }, { x: x + w, y: y + h }]))!;

/** What a mark takes up beside its label and slider: its point, and the line that goes to it. */
const pointOf = ({ at }: Mark, ...line: Rect[]): Rect => about({ x: at.x - 5, y: at.y - 5, w: 10, h: 10 }, ...line);

/** Every way a mark can be laid over the part, the ones that read best first. */
function* over(m: Mark): Generator<Placed> {
  const { w, h } = m.label;
  const { x, y } = m.at;
  for (const side of ["up", "down"] as const)
    for (const long of LINES)
      for (const dx of [0, -w * 0.38, w * 0.38]) {
        const label = { x: x - w / 2 + dx, y: side === "up" ? y - long - h : y + long, w, h };
        yield { label, line: lineTo(m.at, side, label), side };
      }
}

/** Every way it can be laid beside `part`, its own point in that, the shortest line first. */
function beside(m: Mark, part: Rect): Placed[] {
  const { w, h } = m.label;
  const { x, y } = m.at;
  const ways: Array<Omit<Placed, "line"> & { far: number }> = [];
  for (const more of [0, 28, 56, 96]) {
    const off = APART + 6 + more;
    for (const dx of [0, -w * 0.38, w * 0.38])
      for (const side of ["up", "down"] as const) {
        const label = { x: x - w / 2 + dx, y: side === "up" ? part.y - off - h : part.y + part.h + off, w, h };
        ways.push({ label, side, far: side === "up" ? y - label.y - h : label.y - y + RATHER_UP });
      }
    for (const dy of [0, -h * 0.3, h * 0.3])
      for (const side of ["right", "left"] as const) {
        const label = { x: side === "right" ? part.x + part.w + off : part.x - off - w, y: y - h / 2 + dy, w, h };
        ways.push({ label, side, far: (side === "right" ? label.x - x : x - label.x - w) + RATHER_UP });
      }
  }
  return ways.sort((a, b) => a.far - b.far).map(({ label, side }) => ({ label, side, line: lineTo(m.at, side, label) }));
}

/**
 * Lays `marks`, the first before the rest, on a stage of `area` round what is
 * `taken` of it and the `part` they are of, and off the `things` that stand by
 * that where there is a way. `was` keeps a mark on the side it had where it
 * still fits there, so it does not jump about as the view turns.
 */
export function placeMarks(marks: readonly Mark[], area: Size, taken: readonly Rect[], was: ReadonlyMap<string, Placed> = new Map(), part?: Rect, things: readonly Rect[] = []): Map<string, Placed> {
  const placed = new Map<string, Placed>();
  const used = [...taken];
  const lines: Rect[] = [];
  const inside = (r: Rect) => r.x >= EDGE && r.y >= EDGE && r.x + r.w <= area.w - EDGE && r.y + r.h <= area.h - EDGE;
  for (const m of marks) {
    const point = pointOf(m);
    if (!inside(point) || !taken.every((r) => apart(point, r))) continue;
    // A line over the words of another mark hides them as surely as its label would.
    const fits = ({ label, line }: Placed) => inside(label) && used.every((u) => apart(label, u) && apart(pointOf(m, line), u, 2)) && lines.every((u) => apart(label, u, 2));
    const side = was.get(m.id)?.side;
    const laid = (ways: readonly Placed[]) => ways.find((p) => p.side === side) ?? ways[0];
    // What the part is sent to, or the end of what it is laid on, may be off it: a label over that hides it as well.
    const free = part ? beside(m, about(part, point)).filter(fits) : [];
    // Where there is no room beside the part, a label on it is better than none.
    const best = laid(free.filter((p) => things.every((t) => apart(p.label, t, 0)))) ?? laid(free) ?? laid([...over(m)].filter(fits));
    if (!best) continue;
    placed.set(m.id, best);
    used.push(best.label);
    lines.push(pointOf(m, best.line));
  }
  return placed;
}

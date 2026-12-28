import type { StudyInput } from "../../../cad/study/types";
import type { Drawn } from "./cut";
import type { CutFace, Point } from "./outline";

/**
 * What fills a piece, as its cut shows it: a sheet on the plane from one of
 * the piece's walls to the other, all the way it ever stands, of which the
 * drawing shows as much as it does now. It reaches under the walls' own cut
 * faces, so it meets them however they lean.
 */

/** One stretch across the piece at a place along the way it fills. */
export interface Row {
  at: number;
  lo: number;
  hi: number;
}

/** Which way on the plane it fills: along its right or its up, and whether that runs as the axis does. */
export function alongOf(axis: "x" | "y" | "z", on: Pick<Drawn, "right" | "up">): { across: 0 | 1; way: 1 | -1 } | null {
  const c = { x: 0, y: 1, z: 2 }[axis];
  if (on.up[c]) return { across: 0, way: on.up[c] > 0 ? 1 : -1 };
  return on.right[c] ? { across: 1, way: on.right[c] > 0 ? 1 : -1 } : null;
}

/** How near two places along the way are one, of its length. */
const SAME = 1 / 600;

/** The sheet in the piece `faces` are the cut of, by rows along `axis`; none where the plane is across the axis. */
export function filling(faces: readonly CutFace[], { axis, from, to }: NonNullable<StudyInput["fill"]>, on: Pick<Drawn, "right" | "up">): Row[] {
  const along = alongOf(axis, on);
  const loops = faces.flatMap((f) => [f.outline, ...f.holes]);
  if (!along || !loops.length) return [];
  const { across, way } = along;
  const s = (p: Point) => way * p[1 - across]!;
  const places = loops.flatMap((l) => l.map(s)).sort((a, b) => a - b);
  const [low, high] = [places[0]!, places.at(-1)!];
  const same = SAME * (high - low) || 1;
  const middle = loops.flat().reduce(([a, b], p) => [Math.min(a, p[across]!), Math.max(b, p[across]!)] as const, [Infinity, -Infinity] as const);
  const center = (middle[0] + middle[1]) / 2;
  /** The stretches across the piece that are solid at `at`. */
  const solidAt = (at: number): Array<[number, number]> => {
    const met: number[] = [];
    for (const loop of loops)
      for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
        const [a, b] = [s(loop[j]!), s(loop[i]!)];
        if (a > at !== b > at) met.push(loop[j]![across]! + ((loop[i]![across]! - loop[j]![across]!) * (at - a)) / (b - a));
      }
    met.sort((a, b) => a - b);
    return Array.from({ length: Math.floor(met.length / 2) }, (_, i) => [met[2 * i]!, met[2 * i + 1]!]);
  };
  const real = to.filter((v) => v !== null);
  const least = from === "low" ? Math.min(...real) : Math.max(...real);
  let bottom: number | null = null;
  const rows: Array<Row | { at: number }> = [];
  // Either side of each corner, where the outline turns.
  for (let i = 0, last = -Infinity; i < places.length; i++) {
    if (places[i]! - last < same) continue;
    last = places[i]!;
    for (const at of [last - same / 8, last + same / 8]) {
      const solid = solidAt(at);
      if (!solid.length) continue;
      // It stands on the last thing across its middle short of where it stands at the least.
      if (solid.some(([a, b]) => a <= center && b >= center) && (from === "low" ? at <= least + same : at >= least - same) && (bottom === null || from === "low")) bottom = at;
      // A wall with a hole in it at this place goes on past the hole.
      rows.push(solid[0]![0] < center && solid.at(-1)![1] > center ? { at, lo: solid[0]![0], hi: solid.at(-1)![1] } : { at });
    }
  }
  const whole = rows.filter((r): r is Row => "lo" in r);
  if (!whole.length) return [];
  const out = rows.map((r): Row => {
    if ("lo" in r) return r;
    const [a, b] = [whole.filter((w) => w.at < r.at).at(-1), whole.find((w) => w.at > r.at)];
    if (!a || !b) return { ...(a ?? b)!, at: r.at };
    const t = (r.at - a.at) / (b.at - a.at);
    return { at: r.at, lo: a.lo + t * (b.lo - a.lo), hi: a.hi + t * (b.hi - a.hi) };
  });
  // Past the piece's own end it goes on as wide: more than the piece holds is drawn as more.
  const [least2, most] = [Math.min(low, ...real), Math.max(high, ...real)];
  if (most > out.at(-1)!.at) out.push({ ...out.at(-1)!, at: most });
  if (least2 < out[0]!.at) out.unshift({ ...out[0]!, at: least2 });
  return out.filter((r) => bottom === null || (from === "low" ? r.at >= bottom : r.at <= bottom));
}

/** The shader's level along a sheet (`rows` ascending): signed so filled is `<= level`, and at the empty end where `to` is missing. */
export function fillLevel(rows: readonly Row[], from: "low" | "high", to: number | null): number {
  const sign = from === "low" ? 1 : -1;
  return sign * (to ?? (from === "low" ? rows[0]!.at : rows.at(-1)!.at));
}

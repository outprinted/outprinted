import { cellsOf } from "../cells";
import type { V3 } from "../measure";
import type { Work } from "../spread";
import type { Drawn } from "./cut";

/**
 * Where a piece the cut misses is seen, facing the cut: a name's line that
 * ended at the middle of its box would end on whatever lies there, as a lever
 * at a slant has nothing of itself in the middle of its own. So what is in
 * front at each place of a coarse picture is worked out, and the line ends in
 * the middle of the widest place that is the piece's.
 */

/** Three points to a triangle, and whose they are. */
export interface Drawing {
  of: number;
  points: ArrayLike<number>;
}

/** How fine the picture is: cells along the longer side of the part. */
const CELLS = 240;

/** A place narrower than this of the widest is none to end a line on. */
const WIDE = 0.4;

/** Of `over` drawn on `under`, nearer things in front in each, the place each of `wanted` is seen widest, and how wide, in cells; not there where nothing of it is seen. */
export function* seenAt(under: readonly Drawing[], over: readonly Drawing[], on: Drawn, wanted: ReadonlySet<number>): Work<Map<number, { at: V3; wide: number }>> {
  const out = new Map<number, { at: V3; wide: number }>();
  const put = (p: ArrayLike<number>, i: number): V3 => {
    const [x, y, z] = [p[i]!, p[i + 1]!, p[i + 2]!];
    return [x * on.right[0] + y * on.right[1] + z * on.right[2], x * on.up[0] + y * on.up[1] + z * on.up[2], on.behind(x, y, z)];
  };
  let [u0, v0, u1, v1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const { points } of [...under, ...over]) {
    yield;
    for (let i = 0; i < points.length; i += 3) {
      const [u, v] = put(points, i);
      [u0, v0, u1, v1] = [Math.min(u0, u), Math.min(v0, v), Math.max(u1, u), Math.max(v1, v)];
    }
  }
  const cell = Math.max(u1 - u0, v1 - v0) / CELLS;
  if (!(cell > 0)) return out;
  // A cell of nothing all round, so a place at the part's edge ends there.
  const [w, h] = [Math.ceil((u1 - u0) / cell) + 3, Math.ceil((v1 - v0) / cell) + 3];
  const whose = new Int32Array(w * h).fill(-1);
  const depth = new Float32Array(w * h);
  function* draw(all: readonly Drawing[]): Work<void> {
    depth.fill(Infinity);
    for (const { of, points } of all)
      for (let i = 0; i < points.length; i += 9) {
        if (i % 36864 === 0) yield;
        const [a, b, c] = [put(points, i), put(points, i + 3), put(points, i + 6)].map(([u, v, d]): V3 => [(u - u0) / cell + 1, (v - v0) / cell + 1, d]) as [V3, V3, V3];
        cellsOf(...a, ...b, ...c, w, h, (k, d) => {
          if (d < depth[k]!) [depth[k], whose[k]] = [d, of];
        });
      }
  }
  yield* draw(under);
  const deep = depth.slice();
  yield* draw(over);
  yield;
  // How far each cell is from the nearest that is another's: a step across is 3, one aslant 4.
  const far = new Int32Array(w * h);
  const from = (k: number, near: readonly number[]) => {
    for (const [n, step] of [[near[0]!, 3], [near[1]!, 3], [near[2]!, 4], [near[3]!, 4]] as const) far[k] = Math.min(far[k]!, whose[n] === whose[k] ? far[n]! + step : 3);
  };
  for (let y = 1; y < h - 1; y++)
    for (let x = 1; x < w - 1; x++) {
      const k = y * w + x;
      far[k] = 1e9;
      from(k, [k - 1, k - w, k - w - 1, k - w + 1]);
    }
  for (let y = h - 2; y > 0; y--)
    for (let x = w - 2; x > 0; x--) {
      const k = y * w + x;
      from(k, [k + 1, k + w, k + w + 1, k + w - 1]);
      const of = whose[k]!;
      if (!wanted.has(of) || far[k]! / 3 <= (out.get(of)?.wide ?? 0)) continue;
      const [u, v] = [u0 + (x - 0.5) * cell, v0 + (y - 0.5) * cell];
      const toward = on.behind(0, 0, 0) - (depth[k] === Infinity ? deep[k]! : depth[k]!);
      out.set(of, { at: [0, 1, 2].map((c) => on.right[c]! * u + on.up[c]! * v + on.toward[c]! * toward) as V3, wide: far[k]! / 3 });
    }
  return out;
}

/** Of a piece's places, those near as wide as its widest. */
export const widest = (places: ReadonlyArray<{ at: V3; wide: number }>): V3[] => places.filter(({ wide }) => wide >= WIDE * Math.max(...places.map((p) => p.wide))).sort((a, b) => b.wide - a.wide).map(({ at }) => at);

import { cellsOf } from "./cells";
import type { FaceGroup } from "./mesh";
import type { Work } from "./spread";

/**
 * What the pieces of a part hide of each other. A piece's box says nothing of
 * it: an open frame's holds all that stands in the frame, in plain sight. So
 * the part is looked at from all round, each piece as a coarse picture of its
 * own, and at each place of a picture it is counted which pieces are in front
 * of which.
 */
export interface Hides {
  /** How many pieces there are, by their bodies. */
  count: number;
  /** Of each piece's own picture, from all round, how much is left with the others there; 1 for one too small to be in any. */
  seen: Float32Array;
  /** Of piece `b`'s own picture, how much piece `a` alone is in front of, at `a * count + b`: from all round, and `over` it from where a part that stands on something is looked at, level or from above. */
  by: Float32Array;
  over: Float32Array;
  /** Of piece `b`'s own picture, how much piece `a` is round: in front of it and behind it too. */
  round: Float32Array;
}

/** How fine a picture is: cells along the longer side of the part. */
const CELLS = 96;

/** How much nearer a piece is than another where it is in front of it, in cells: two that lie flush, neither is. */
const NEARER = 0.02;

/** What is looked along, up or level: the sides of a cube, its edges and its corners. Each picture has two ends, the far one seen from above, or as level as the near one. */
const ALONG = [[1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 1, 0], [1, -1, 0], [1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1], [1, 1, 1], [-1, 1, 1], [1, -1, 1], [-1, -1, 1]].map((v) => v.map((c) => c / Math.hypot(...v)) as [number, number, number]);

/** A list of numbers that doubles as it fills. */
const longer = <A extends Float32Array | Int32Array>(list: A): A => {
  const out = new (list.constructor as new (length: number) => A)(2 * list.length);
  out.set(list);
  return out;
};

/** Worked out of a part as it is built: its points, its triangles, and the runs of them each of its `count` bodies has. */
export function* hidesOf(positions: ArrayLike<number>, index: ArrayLike<number>, bodies: ReadonlyMap<number, readonly FaceGroup[]>, count: number): Work<Hides> {
  const own = new Float32Array(count), level = new Float32Array(count), seen = new Float32Array(count);
  const by = new Float32Array(count * count), over = new Float32Array(count * count), round = new Float32Array(count * count);
  const at = new Float32Array(positions.length);
  // What each piece covers, cell by cell: whose it is, its two ends there, and the next at the same cell.
  let whose = new Int32Array(4096), next = new Int32Array(4096), lo = new Float32Array(4096), hi = new Float32Array(4096);
  for (const [dx, dy, dz] of ALONG) {
    yield;
    const flat = Math.hypot(dx, dy);
    // Across the picture level, and up it square to both.
    const rx = flat ? -dy / flat : 1, ry = flat ? dx / flat : 0;
    const ux = -dz * ry, uy = dz * rx, uz = dx * ry - dy * rx;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < at.length; i += 3) {
      const x = positions[i]!, y = positions[i + 1]!, z = positions[i + 2]!;
      const u = x * rx + y * ry, v = x * ux + y * uy + z * uz;
      at[i] = u;
      at[i + 1] = v;
      at[i + 2] = x * dx + y * dy + z * dz;
      if (u < x0) x0 = u;
      if (u > x1) x1 = u;
      if (v < y0) y0 = v;
      if (v > y1) y1 = v;
    }
    const cell = Math.max(x1 - x0, y1 - y0) / CELLS;
    if (!(cell > 0)) continue;
    const w = Math.ceil((x1 - x0) / cell) + 1, h = Math.ceil((y1 - y0) / cell) + 1;
    const near = new Float32Array(w * h).fill(Infinity), far = new Float32Array(w * h).fill(-Infinity);
    const first = new Int32Array(w * h).fill(-1), covered = new Int32Array(w * h);
    let listed = 0, cells = 0;
    const put = (k: number, depth: number) => {
      if (near[k] === Infinity) covered[cells++] = k;
      if (depth < near[k]!) near[k] = depth;
      if (depth > far[k]!) far[k] = depth;
    };
    for (const [body, groups] of bodies) {
      yield;
      cells = 0;
      for (const { start, count: long } of groups)
        for (let i = start; i < start + long; i += 3) {
          const a = 3 * index[i]!, b = 3 * index[i + 1]!, c = 3 * index[i + 2]!;
          cellsOf((at[a]! - x0) / cell, (at[a + 1]! - y0) / cell, at[a + 2]!, (at[b]! - x0) / cell, (at[b + 1]! - y0) / cell, at[b + 2]!, (at[c]! - x0) / cell, (at[c + 1]! - y0) / cell, at[c + 2]!, w, h, put);
        }
      for (let c = 0; c < cells; c++) {
        if (listed === whose.length) [whose, next, lo, hi] = [longer(whose), longer(next), longer(lo), longer(hi)];
        const k = covered[c]!;
        whose[listed] = body;
        lo[listed] = near[k]!;
        hi[listed] = far[k]!;
        next[listed] = first[k]!;
        first[k] = listed++;
        near[k] = Infinity;
        far[k] = -Infinity;
      }
    }
    yield;
    const less = NEARER * cell;
    // A narrow picture has smaller cells, which count for no more than there is in them.
    const size = cell * cell;
    for (const start of first)
      for (let i = start; i >= 0; i = next[i]!) {
        const b = whose[i]!;
        let nearest = 1, farthest = 1;
        for (let j = start; j >= 0; j = next[j]!) {
          if (j === i) continue;
          const pair = whose[j]! * count + b;
          const before = lo[j]! < lo[i]! - less, behind = hi[j]! > hi[i]! + less;
          if (before) {
            nearest = 0;
            by[pair]! += size;
            if (!dz) over[pair]! += size;
          }
          if (behind) {
            farthest = 0;
            by[pair]! += size;
            over[pair]! += size;
          }
          if (before && behind) round[pair]! += 2 * size;
        }
        own[b]! += 2 * size;
        level[b]! += dz ? size : 2 * size;
        seen[b]! += (nearest + farthest) * size;
      }
  }
  for (let b = 0; b < count; b++) {
    seen[b] = own[b] ? seen[b]! / own[b]! : 1;
    for (let a = 0; a < count; a++) {
      by[a * count + b]! /= own[b] || 1;
      over[a * count + b]! /= level[b] || 1;
      round[a * count + b]! /= own[b] || 1;
    }
  }
  return { count, seen, by, over, round };
}

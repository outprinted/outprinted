import type { Made } from "../build123d/poses";
import { gapSquared, type Solid } from "../making/shape";
import type { Vec3 } from "./types";

/**
 * What each bought thing goes along with, in a program that says nothing of
 * bodies: a magnet with the lid it is glued in, a propeller with the motor on
 * the frame. It goes with what it touches most, and so does what touches it.
 */

/** Skins no further apart than this touch, mm: glue and the play of a hole are less. */
const TOUCHES = 0.3;
/** What touches nothing but has something this near is held by that: a screw in a wide hole, a battery on tape that is not drawn. */
const NEAR = 2;
/** How many triangles of a thing are looked at for that, spread over all it has: threads have thousands. */
const LOOKED_AT = 400;

/** Into how many boxes a side what two things share is parted, to look at a point only against what is by it. */
const PARTED = 24;

/** How far `p` is from the triangle whose corners start at `i`, squared. */
function offSquared([px, py, pz]: Vec3, t: Float32Array, i: number): number {
  const [ax, ay, az, bx, by, bz, cx, cy, cz] = [t[i]!, t[i + 1]!, t[i + 2]!, t[i + 3]!, t[i + 4]!, t[i + 5]!, t[i + 6]!, t[i + 7]!, t[i + 8]!];
  // The nearest point of it, by which of its corners, edges or its face that is on.
  const [abx, aby, abz, acx, acy, acz, apx, apy, apz] = [bx - ax, by - ay, bz - az, cx - ax, cy - ay, cz - az, px - ax, py - ay, pz - az];
  const to = (v: number, w: number) => (apx - abx * v - acx * w) ** 2 + (apy - aby * v - acy * w) ** 2 + (apz - abz * v - acz * w) ** 2;
  const [d1, d2] = [abx * apx + aby * apy + abz * apz, acx * apx + acy * apy + acz * apz];
  if (d1 <= 0 && d2 <= 0) return to(0, 0);
  const [bb, ab, cc] = [abx * abx + aby * aby + abz * abz, abx * acx + aby * acy + abz * acz, acx * acx + acy * acy + acz * acz];
  const [d3, d4, d5, d6] = [d1 - bb, d2 - ab, d1 - ab, d2 - cc];
  if (d3 >= 0 && d4 <= d3) return to(1, 0);
  if (d6 >= 0 && d5 <= d6) return to(0, 1);
  const [va, vb, vc] = [d3 * d6 - d5 * d4, d5 * d2 - d1 * d6, d1 * d4 - d3 * d2];
  if (vc <= 0 && d1 >= 0 && d3 <= 0) return to(d1 / (d1 - d3), 0);
  if (vb <= 0 && d2 >= 0 && d6 <= 0) return to(0, d2 / (d2 - d6));
  if (va <= 0 && d4 >= d3 && d5 >= d6) return to((d5 - d6) / (d4 - d3 + d5 - d6), (d4 - d3) / (d4 - d3 + d5 - d6));
  const all = va + vb + vc;
  return all ? to(vb / all, vc / all) : to(0, 0);
}

/** How much of the skin of `a` is no further than `within` from `b`'s, mm², by some of its triangles. */
function skinNear(a: Solid, b: Solid, within: number): number {
  // The room both have, a little over: nothing outside it is by the other.
  const low = [0, 1, 2].map((k) => Math.max(a.min[k]!, b.min[k]!) - within) as Vec3;
  const wide = [0, 1, 2].map((k) => (Math.min(a.max[k]!, b.max[k]!) + within - low[k]!) / PARTED) as Vec3;
  if (wide.some((w) => w <= 0)) return 0;
  const high = low.map((v, k) => v + wide[k]! * PARTED) as Vec3;
  const middleAt = (i: number, k: number) => (a.tris[i + k]! + a.tris[i + k + 3]! + a.tris[i + k + 6]!) / 3;
  const inside = (v: number, k: number) => v >= low[k]! && v < high[k]!;
  const of: number[] = [];
  for (let i = 0; i < a.tris.length; i += 9) if (inside(middleAt(i, 0), 0) && inside(middleAt(i, 1), 1) && inside(middleAt(i, 2), 2)) of.push(i);
  if (!of.length) return 0;
  const parts = new Map<number, number[]>();
  const [from, to]: [Vec3, Vec3] = [[0, 0, 0], [0, 0, 0]];
  const t = b.tris;
  next: for (let j = 0; j < t.length; j += 9) {
    for (let k = 0; k < 3; k++) {
      const x = t[j + k]!, y = t[j + k + 3]!, z = t[j + k + 6]!;
      const least = Math.min(x, y, z) - within, most = Math.max(x, y, z) + within;
      if (most < low[k]! || least > high[k]!) continue next;
      from[k] = Math.max(0, Math.floor((least - low[k]!) / wide[k]!));
      to[k] = Math.min(PARTED - 1, Math.floor((most - low[k]!) / wide[k]!));
    }
    for (let x = from[0]; x <= to[0]; x++) for (let y = from[1]; y <= to[1]; y++) for (let z = from[2]; z <= to[2]; z++) {
      const at = (x * PARTED + y) * PARTED + z, part = parts.get(at);
      if (part) part.push(j);
      else parts.set(at, [j]);
    }
  }
  const step = Math.max(1, of.length / LOOKED_AT);
  let near = 0;
  for (let n = 0; n < of.length; n += step) {
    const i = of[Math.floor(n)]!, t = a.tris;
    const middle: Vec3 = [middleAt(i, 0), middleAt(i, 1), middleAt(i, 2)];
    const [x, y, z] = middle.map((v, k) => Math.floor((v - low[k]!) / wide[k]!)) as Vec3;
    if (!parts.get((x * PARTED + y) * PARTED + z)?.some((j) => offSquared(middle, b.tris, j) <= within * within)) continue;
    const [u, v] = [3, 6].map((o) => [0, 1, 2].map((k) => t[i + o + k]! - t[i + k]!));
    near += (step * Math.hypot(u![1]! * v![2]! - u![2]! * v![1]!, u![2]! * v![0]! - u![0]! * v![2]!, u![0]! * v![1]! - u![1]! * v![0]!)) / 2;
  }
  return near;
}

/** `made.pieces`, with the number of the piece it goes along with for each bought solid; its own number where it stands by itself, all solids of one thing the same. What stays put by design holds nothing that moves. */
export function goesWith({ pieces, bought, boughtOf, fixed }: Pick<Made, "pieces" | "bought" | "boughtOf" | "fixed">, solids: readonly Solid[]): number[] {
  const printed = pieces.length - bought;
  const goes = [...pieces];
  if (!bought || !printed) return goes;
  const still = new Set(fixed);
  const things = new Map<number, number[]>();
  for (let i = printed; i < pieces.length; i++) if (!still.has(i)) things.set(boughtOf?.[i - printed] ?? i, [...(things.get(boughtOf?.[i - printed] ?? i) ?? []), i]);
  for (const of of things.values()) for (const i of of) goes[i] = pieces[of[0]!]!;
  const placed = Array.from({ length: printed }, (_, i) => i);
  /** How much each thing that is still loose has of its skin by each piece, up to those of `placed` it has been held against. */
  const seen = new Map<string, number>();
  const by = (thing: readonly number[], within: number) => {
    const most = new Map<number, number>();
    for (const i of thing)
      for (const j of placed) {
        if (!solids[i] || !solids[j] || gapSquared(solids[i], solids[j]) > within * within) continue;
        const key = `${i} ${j} ${within}`;
        if (!seen.has(key)) seen.set(key, skinNear(solids[i], solids[j], within) + skinNear(solids[j], solids[i], within));
        most.set(goes[j]!, (most.get(goes[j]!) ?? 0) + seen.get(key)!);
      }
    return [...most].filter(([, skin]) => skin > 0).sort((a, b) => b[1] - a[1])[0]?.[0];
  };
  while (things.size) {
    // All that touch what has its place already, and only where none does, those near it.
    let found: Array<[number, number]> = [];
    for (const within of [TOUCHES, NEAR]) if (!found.length) found = [...things].flatMap(([name, of]): Array<[number, number]> => { const host = by(of, within); return host === undefined ? [] : [[name, host]]; });
    if (!found.length) break;
    for (const [name, host] of found) {
      const of = things.get(name)!;
      for (const i of of) goes[i] = host;
      placed.push(...of);
      things.delete(name);
    }
  }
  return goes;
}

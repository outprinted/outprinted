import type { ExplodeMap } from "../../cad/pieces";
import { eigenSymmetric3x3 } from "../../cad/physics/inertia";
import type { V3 } from "./measure";
import type { FaceGroup } from "./mesh";

/**
 * Where the pieces of an assembly are as it comes apart. What slides out of
 * others lengthwise, a pin, an axle, a screw, is what keeps the rest
 * together: it goes first, and only once it is out does the rest move off. All
 * at once, a bed would leave its hinge with the pin still through both.
 */

/** How many times as long as it is thick a piece is that slides out lengthwise. */
const LONG = 2;

/** How much of its length is in others, for it to be what slides out of them. */
const IN = 0.5;

/** From how nearly the same way two pieces run, as the cosine between, they slide past each other. */
const ALIKE = 0.9;

/** Where along its length that is looked at. */
const ALONG = Array.from({ length: 21 }, (_, i) => i / 20);

/** By when what slides out is out, and from when the rest moves, as shares of the whole way: together for a moment, so that it is one movement. */
const OUT_BY = 0.4;
const OFF_FROM = 0.32;

const smooth = (x: number) => x * x * (3 - 2 * x);

/** A way a piece reaches, from where to where along it. */
interface Reach {
  axis: V3;
  from: number;
  to: number;
}

/** A piece by its own length, however it lies in the part: how far it reaches along it and across it, both ways, the farthest first, and the two ends of the line through its middle. */
export interface Length {
  reach: readonly [Reach, Reach, Reach];
  ends: [V3, V3];
}

const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const far = (r: Reach) => r.to - r.from;

/**
 * How long each body of a part is, and which way, null for one with no
 * surface. A piece is square to the ways its faces look, whichever way it
 * lies: those are found first, and the one it reaches farthest along is its
 * length. Where its bulk lies would not do: a pin with a handle to one side
 * would come out aslant.
 */
export function lengthsOf(positions: ArrayLike<number>, index: ArrayLike<number>, bodies: ReadonlyMap<number, readonly FaceGroup[]>, count: number): Array<Length | null> {
  return Array.from({ length: count }, (_, body) => {
    const runs = bodies.get(body) ?? [];
    // How much of its surface looks each way (a matrix, by its upper half), and the middle of it.
    let xx = 0, xy = 0, xz = 0, yy = 0, yz = 0, zz = 0, mx = 0, my = 0, mz = 0, area = 0;
    for (const { start, count: long } of runs)
      for (let i = start; i < start + long; i += 3) {
        const a = 3 * index[i]!, b = 3 * index[i + 1]!, c = 3 * index[i + 2]!;
        const ax = positions[a]!, ay = positions[a + 1]!, az = positions[a + 2]!;
        const bx = positions[b]! - ax, by = positions[b + 1]! - ay, bz = positions[b + 2]! - az;
        const cx = positions[c]! - ax, cy = positions[c + 1]! - ay, cz = positions[c + 2]! - az;
        const x = by * cz - bz * cy, y = bz * cx - bx * cz, z = bx * cy - by * cx;
        const size = Math.sqrt(x * x + y * y + z * z);
        if (!size) continue;
        area += size;
        mx += size * (ax + (bx + cx) / 3);
        my += size * (ay + (by + cy) / 3);
        mz += size * (az + (bz + cz) / 3);
        xx += (x * x) / size;
        xy += (x * y) / size;
        xz += (x * z) / size;
        yy += (y * y) / size;
        yz += (y * z) / size;
        zz += (z * z) / size;
      }
    if (!area) return null;
    const { vectors } = eigenSymmetric3x3([xx, xy, xz, xy, yy, yz, xz, yz, zz].map((l) => l / area));
    const reach = [0, 1, 2].map((k): Reach => {
      const [x, y, z] = [vectors[k]!, vectors[3 + k]!, vectors[6 + k]!];
      let from = Infinity, to = -Infinity;
      for (const { start, count: long } of runs)
        for (let i = start; i < start + long; i++) {
          const c = 3 * index[i]!, d = positions[c]! * x + positions[c + 1]! * y + positions[c + 2]! * z;
          if (d < from) from = d;
          if (d > to) to = d;
        }
      return { axis: [x, y, z], from, to };
    });
    const sides = reach.sort((a, b) => far(b) - far(a)) as [Reach, Reach, Reach];
    const [{ axis, from, to }] = sides, mid: V3 = [mx / area, my / area, mz / area];
    const end = (d: number) => mid.map((m, i) => m + (d - dot(mid, axis)) * axis[i]!) as V3;
    return { reach: sides, ends: [end(from), end(to)] };
  });
}

/** Of the line through the middle of `a`, where it is in `b`, as a box round it the way it lies: nowhere where `b` is no thicker, which has nothing in it. */
const inOther = (a: Length, b: Length): boolean[] =>
  ALONG.map((t) => far(b.reach[1]) > far(a.reach[1]) && b.reach.every(({ axis, from, to }) => {
    const d = dot(a.ends[0], axis) + t * (dot(a.ends[1], axis) - dot(a.ends[0], axis));
    return d >= from && d <= to;
  }));

/** Of the ways `vectors` that the pieces go, the parts that are lengthwise out of others they are in, and free to go before those do. */
function outOf(vectors: readonly V3[], lengths: ReadonlyArray<Length | null>): V3[] {
  const slides = lengths.map((own, b) => {
    if (!own || !vectors[b] || far(own.reach[0]) < LONG * far(own.reach[1])) return false;
    const inside = lengths.flatMap((other) => (other && other !== own ? [inOther(own, other)] : []));
    return ALONG.filter((_, i) => inside.some((at) => at[i])).length >= IN * ALONG.length;
  });
  return vectors.map((v, b): V3 => {
    const own = lengths[b];
    if (!own || !slides[b]) return [0, 0, 0];
    const { axis } = own.reach[0], along = dot(v, axis);
    const waits = lengths.some((other, i) => {
      const way = vectors[i];
      if (!other || !way || i === b) return false;
      // An arm waits for the pin across it, however far it is in its fork.
      if (slides[i] && Math.abs(dot(other.reach[0].axis, axis)) < ALIKE && inOther(other, own).some(Boolean)) return true;
      // A barrel waits for the shroud round its end that goes as far the same way: it would come out through that, to be caught up.
      return dot(way, axis) * Math.sign(along) >= Math.abs(along) * (1 - 1e-6) && inOther(own, other).some(Boolean);
    });
    return waits ? [0, 0, 0] : (axis.map((a) => along * a) as V3);
  });
}

const outs = new WeakMap<readonly V3[], V3[]>();

/** How far each piece is from where it stands with the slider at `value`, as `vectors` have it move (`map.vectors` or `map.statements`); null where all are at rest. */
export function apart(map: Pick<ExplodeMap, "rest" | "max">, vectors: readonly V3[], lengths: () => ReadonlyArray<Length | null>, value: number): V3[] | null {
  const span = map.max - map.rest;
  const way = (value - map.rest) / span;
  if (!way) return null;
  let first = outs.get(vectors);
  if (!first) outs.set(vectors, (first = outOf(vectors, lengths())));
  // Rounding is no way to go: a piece moved square to its length does not go first by a hair.
  const staged = first.some((o, b) => Math.hypot(...o) > 1e-3 * Math.hypot(...vectors[b]!));
  const out = staged ? smooth(Math.min(1, way / OUT_BY)) : way;
  const off = staged ? smooth(Math.max(0, (way - OFF_FROM) / (1 - OFF_FROM))) : way;
  return vectors.map((v, b): V3 => {
    const o = first[b]!;
    const at = (i: 0 | 1 | 2) => span * (o[i] * out + (v[i] - o[i]) * off);
    return [at(0), at(1), at(2)];
  });
}

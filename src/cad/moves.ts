/**
 * Rigid 3×4 row-major transform math (translation in mm) for posing assembly
 * pieces and annotations between cached motion keyframes in the browser.
 */

/** No move: the piece where it is built. */
export const IDENTITY: readonly number[] = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];

/** `a` after `b`: the piece moved by `b`, then by `a`. */
export function compose(a: readonly number[], b: readonly number[]): number[] {
  const o = new Array<number>(12);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 4; c++) {
      let v = c === 3 ? a[r * 4 + 3] : 0;
      for (let k = 0; k < 3; k++) v += a[r * 4 + k] * b[k * 4 + c];
      o[r * 4 + c] = v;
    }
  }
  return o;
}

/** The move back: a rigid move's turn transposed, and its offset turned back. */
export function inverse(m: readonly number[]): number[] {
  const o = new Array<number>(12);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) o[r * 4 + c] = m[c * 4 + r];
  for (let r = 0; r < 3; r++) o[r * 4 + 3] = -(o[r * 4] * m[3] + o[r * 4 + 1] * m[7] + o[r * 4 + 2] * m[11]);
  return o;
}

/** A turn of `radians` about the axis along unit `w` through `p`. */
function turn(w: readonly number[], radians: number, p: readonly number[]): number[] {
  const [x, y, z] = w;
  const c = Math.cos(radians), s = Math.sin(radians), C = 1 - c;
  const R = [x * x * C + c, x * y * C - z * s, x * z * C + y * s, y * x * C + z * s, y * y * C + c, y * z * C - x * s, z * x * C - y * s, z * y * C + x * s, z * z * C + c];
  const t = [0, 1, 2].map((r) => p[r] - (R[r * 3] * p[0] + R[r * 3 + 1] * p[1] + R[r * 3 + 2] * p[2]));
  return [R[0], R[1], R[2], t[0], R[3], R[4], R[5], t[1], R[6], R[7], R[8], t[2]];
}

/**
 * The move a share `s` of the way from `a` to `b`, along the screw motion
 * between them: a turn about one axis and a slide along it, which is how
 * any rigid piece gets from one place to another. Exact where the piece
 * turns about a fixed axis or slides along a fixed line between the two (a
 * hinge, a wheel, a slide, a gear), close for anything else (a crank's
 * slider: 0.23 mm off with 25 kept positions, 20 mm crank, 60 mm rod).
 * Takes the shorter way round, so two kept moments are less than half a
 * turn apart.
 */
export function between(a: readonly number[], b: readonly number[], s: number): number[] {
  if (s <= 0) return [...a];
  if (s >= 1) return [...b];
  const d = compose(inverse(a), b);
  const theta = Math.acos(Math.min(1, Math.max(-1, (d[0] + d[5] + d[10] - 1) / 2)));
  const t = [d[3], d[7], d[11]];
  if (theta < 1e-9) return compose(a, [1, 0, 0, t[0] * s, 0, 1, 0, t[1] * s, 0, 0, 1, t[2] * s]);
  const w = [d[9] - d[6], d[2] - d[8], d[4] - d[1]].map((v) => v / (2 * Math.sin(theta)));
  // The slide along the axis, and the point the axis passes through, from the rest of the offset.
  const along = w[0] * t[0] + w[1] * t[1] + w[2] * t[2];
  const across = t.map((v, i) => v - along * w[i]);
  const cross = [w[1] * across[2] - w[2] * across[1], w[2] * across[0] - w[0] * across[2], w[0] * across[1] - w[1] * across[0]];
  const cot = 1 / Math.tan(theta / 2);
  const p = across.map((v, i) => (v + cot * cross[i]) / 2);
  const m = turn(w, s * theta, p);
  for (let r = 0; r < 3; r++) m[r * 4 + 3] += s * along * w[r];
  return compose(a, m);
}

/** A motion's kept positions, evenly along its range with both ends among them, each its pieces' moves in the build's order (null for a piece at rest there); null from a position its program failed at. */
export type Moments = Array<Array<number[] | null> | null>;

/**
 * Each piece's move at `t` of a motion's range, 0 at its start and 1 at
 * its end, between the two kept positions around it; null for a piece at
 * rest. Null where the program failed at the position before `t`; where it
 * failed at the one after, the one before holds.
 */
export function movesAt(moments: Moments, t: number): Array<number[] | null> | null {
  const f = Math.min(1, Math.max(0, t)) * (moments.length - 1);
  const k = Math.floor(f);
  const a = moments[k], b = moments[k + 1];
  const share = f - k;
  if (!a) return null;
  if (!b || share === 0) return a;
  return a.map((m, i) => (m || b[i] ? between(m ?? IDENTITY, b[i] ?? IDENTITY, share) : null));
}

/**
 * Each piece's move where motions put it at these values, by name, the
 * others at 0: combined in the program's order, the first outermost (each
 * piece's move that of the first after that of the next, and so on); none
 * for a piece none of them moves.
 */
export function posedBy(motions: ReadonlyArray<{ name: string; from: number; to: number; moments: Moments }>, values: Readonly<Record<string, number>>): Array<number[] | undefined> {
  const moves: Array<number[] | undefined> = [];
  for (const m of motions) {
    const v = values[m.name] ?? 0;
    if (!v) continue;
    // Match GLB export (explode.ts `assembled`): at or past a failed frame, hold the last valid pose instead of snapping back to rest.
    const firstNull = m.moments.indexOf(null);
    const fallback = firstNull > 0 ? m.moments[firstNull - 1] : null;
    const at = movesAt(m.moments, (v - m.from) / (m.to - m.from)) ?? fallback ?? [];
    at.forEach((move, k) => {
      if (move) moves[k] = moves[k] ? compose(moves[k]!, move) : move;
    });
  }
  return moves;
}

/** A slide by `v`, turning nothing. */
export const slid = (v: readonly number[]): number[] => [1, 0, 0, v[0], 0, 1, 0, v[1], 0, 0, 1, v[2]];

/** A point moved by `m`. */
export const moved = (m: readonly number[], p: readonly number[]): [number, number, number] => [m[0] * p[0] + m[1] * p[1] + m[2] * p[2] + m[3], m[4] * p[0] + m[5] * p[1] + m[6] * p[2] + m[7], m[8] * p[0] + m[9] * p[1] + m[10] * p[2] + m[11]];

/** A motion's value at `phase` of its sweep, 0 to 1 and round: across its range for one that comes back to its start, from one end to the other and back, easing at each, for any other. */
export function swept(m: { from: number; to: number; loops: boolean }, phase: number): number {
  const f = ((phase % 1) + 1) % 1;
  return m.loops ? m.from + (m.to - m.from) * f : m.from + ((m.to - m.from) * (1 - Math.cos(2 * Math.PI * f))) / 2;
}

/** Where in its sweep a motion is at `value`: on the way out, for one that goes there and back. */
export function phaseOf(m: { from: number; to: number; loops: boolean }, value: number): number {
  const share = Math.min(1, Math.max(0, (value - m.from) / (m.to - m.from)));
  return m.loops ? share : Math.acos(1 - 2 * share) / (2 * Math.PI);
}

/** How long one sweep of a motion takes at 1×, in seconds: a turn, or there and back. */
export const sweepSeconds = (m: { loops: boolean }): number => (m.loops ? 1 : 2);

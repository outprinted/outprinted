import type * as THREE from "three";
import type { Work } from "../spread";

/**
 * A plate's pieces cut into layers, as the printer at work is drawn putting
 * them down: the outlines of each layer from the mesh itself, and the lines
 * that fill them. A picture of a print and not a slice of one: its layers are
 * thicker than the printer's, so they can be seen, and nothing here is timed
 * or weighed.
 */

/** One closed line of a layer, what is inside on its left. */
export interface Loop {
  /** x and y of each point in turn, mm. */
  points: Float64Array;
  /** Linear, of the piece it is on. */
  color: readonly [number, number, number];
  /** What it encloses, mm²: below zero for a hole. */
  area: number;
}

/** How many heights the triangles are sorted by. */
const STEPS = 64;

/** How many points or triangles are gone through before the work can be left off. */
const RUN = 8192;

/** A mesh cut at any height: the triangles that cross each, found once. */
export class Cutter {
  private readonly at: ArrayLike<number>;
  private readonly corner: Uint32Array;
  private readonly weld: Uint32Array;
  private readonly rgb: ArrayLike<number> | null;
  private readonly plain: Loop["color"];
  private buckets: Uint32Array[] = [];
  top = 0;

  private constructor(geometry: THREE.BufferGeometry, plain: Loop["color"]) {
    this.plain = plain;
    const position = geometry.getAttribute("position");
    this.at = position.array;
    this.rgb = geometry.getAttribute("color")?.array ?? null;
    this.corner = geometry.index ? Uint32Array.from(geometry.index.array) : Uint32Array.from({ length: position.count }, (_, i) => i);
    this.weld = new Uint32Array(position.count);
  }

  /** The cutter of `geometry`; `plain` is the color of what has none of its own. */
  static *of(geometry: THREE.BufferGeometry, plain: Loop["color"]): Work<Cutter> {
    const cutter = new Cutter(geometry, plain);
    yield* cutter.join();
    yield* cutter.sort();
    return cutter;
  }

  /** Points two faces share are one point: what is cut is chained from triangle to triangle by it. */
  private *join(): Work<void> {
    const met = new Map<number, number>();
    const near = (mm: number, bits: number) => (Math.round(mm * 250) + 4096) & ((1 << bits) - 1);
    for (let v = 0; v < this.weld.length; v++) {
      if (v % RUN === RUN - 1) yield;
      const z = this.at[3 * v + 2]!;
      const key = (near(this.at[3 * v]!, 18) * 2 ** 18 + near(this.at[3 * v + 1]!, 18)) * 2 ** 17 + near(z, 17);
      const first = met.get(key);
      if (first === undefined) met.set(key, v);
      this.weld[v] = first ?? v;
      if (z > this.top) this.top = z;
    }
  }

  /** Each triangle to every height it crosses. */
  private *sort(): Work<void> {
    const count = new Uint32Array(STEPS);
    const each = function* (this: Cutter, does: (step: number, triangle: number) => void): Work<void> {
      for (let t = 0; t < this.corner.length; t += 3) {
        if (t % (3 * RUN) === 3 * (RUN - 1)) yield;
        const [a, b, c] = [this.high(t), this.high(t + 1), this.high(t + 2)];
        const [low, high] = [Math.min(a, b, c), Math.max(a, b, c)];
        if (high === low) continue;
        for (let s = this.step(low); s <= this.step(high); s++) does(s, t);
      }
    }.bind(this);
    yield* each((s) => count[s]!++);
    this.buckets = Array.from(count, (n) => new Uint32Array(n));
    count.fill(0);
    yield* each((s, t) => void (this.buckets[s]![count[s]!++] = t));
  }

  private high(i: number): number {
    return this.at[3 * this.corner[i]! + 2]!;
  }

  private step(z: number): number {
    return Math.min(STEPS - 1, Math.max(0, Math.floor((z / (this.top || 1)) * STEPS)));
  }

  /** The outlines at height `z`, each point no nearer than `fine` to the line it would be left out of. */
  loops(z: number, fine: number): Loop[] {
    const { at, corner, weld } = this;
    // The cut goes through each triangle from the side that comes down through the height to the one that goes up, which leaves what is inside on its left; a side is the next triangle's too, the other way, so one cut leads to the next. Where two walls only touch, a post against the side of its box, more than one goes by the same side: the others wait behind it (`also`), and each is gone round in its turn.
    type Cut = { to: number; x: number; y: number; v: number; also?: Cut };
    const cuts = new Map<number, Cut>();
    const span = at.length / 3;
    for (const t of this.buckets[this.step(z)]!) {
      let [down, up, x, y] = [-1, -1, 0, 0];
      for (let k = 0; k < 3; k++) {
        const [p, q] = [corner[t + k]!, corner[t + ((k + 1) % 3)]!];
        const falls = at[3 * p + 2]! >= z;
        if (falls === at[3 * q + 2]! >= z) continue;
        const [a, b] = [Math.min(weld[p]!, weld[q]!), Math.max(weld[p]!, weld[q]!)];
        if (falls) {
          const s = (z - at[3 * a + 2]!) / (at[3 * b + 2]! - at[3 * a + 2]!);
          down = a * span + b;
          x = at[3 * a]! + s * (at[3 * b]! - at[3 * a]!);
          y = at[3 * a + 1]! + s * (at[3 * b + 1]! - at[3 * a + 1]!);
        } else up = a * span + b;
      }
      if (down >= 0 && up >= 0) cuts.set(down, { to: up, x, y, v: corner[t]!, also: cuts.get(down) });
    }
    const loops: Loop[] = [];
    while (cuts.size) {
      const start = cuts.keys().next().value!;
      const xy: number[] = [];
      let side = start;
      let v = 0;
      for (let cut = cuts.get(side); cut; cut = side === start ? undefined : cuts.get(side)) {
        if (cut.also) cuts.set(side, cut.also);
        else cuts.delete(side);
        xy.push(cut.x, cut.y);
        v = cut.v;
        side = cut.to;
      }
      // A mesh with a gap in it leaves a line with two ends: nothing to print.
      if (side !== start) continue;
      const points = simpler(xy, fine);
      const area = enclosed(points);
      if (points.length < 6 || Math.abs(area) < 0.05) continue;
      loops.push({ points, area, color: this.rgb ? [this.rgb[3 * v]!, this.rgb[3 * v + 1]!, this.rgb[3 * v + 2]!] : this.plain });
    }
    return loops;
  }
}

/** How far it is round an outline, mm. */
export function around({ points: p }: Loop): number {
  let long = 0;
  for (let i = 0, j = p.length - 2; i < p.length; j = i, i += 2) long += Math.hypot(p[i]! - p[j]!, p[i + 1]! - p[j + 1]!);
  return long;
}

/** The point `far` along outlines that are gone round one after another. */
export function along(loops: readonly Loop[], far: number): readonly [number, number] {
  let at: readonly [number, number] = [0, 0];
  for (const { points: p } of loops)
    for (let i = 0; i < p.length; i += 2) {
      const j = (i + 2) % p.length;
      const [x0, y0, x1, y1] = [p[i]!, p[i + 1]!, p[j]!, p[j + 1]!];
      const long = Math.hypot(x1 - x0, y1 - y0);
      at = [x1, y1];
      if (far <= long) return [x0 + ((x1 - x0) * far) / (long || 1), y0 + ((y1 - y0) * far) / (long || 1)];
      far -= long;
    }
  return at;
}

/** What a closed line encloses, mm²; below zero the other way round. */
function enclosed(p: ArrayLike<number>): number {
  let twice = 0;
  for (let i = 0, j = p.length - 2; i < p.length; j = i, i += 2) twice += p[j]! * p[i + 1]! - p[i]! * p[j + 1]!;
  return twice / 2;
}

/** A closed line without the points that lie within `fine` of the line between those kept, starting from its rearmost, where a printer puts its seam. */
function simpler(xy: number[], fine: number): Float64Array {
  const n = xy.length / 2;
  let back = 0;
  for (let i = 1; i < n; i++) if (xy[2 * i + 1]! - 0.01 * xy[2 * i]! > xy[2 * back + 1]! - 0.01 * xy[2 * back]!) back = i;
  const x = (i: number) => xy[2 * ((back + i) % n)]!;
  const y = (i: number) => xy[2 * ((back + i) % n) + 1]!;
  let far = 0;
  for (let i = 1; i < n; i++) if (Math.hypot(x(i) - x(0), y(i) - y(0)) > Math.hypot(x(far) - x(0), y(far) - y(0))) far = i;
  const keep = new Uint8Array(n);
  keep[0] = keep[far] = 1;
  const todo: Array<[number, number]> = [[0, far], [far, n]];
  for (let run = todo.pop(); run; run = todo.pop()) {
    const [a, b] = run;
    const [dx, dy] = [x(b) - x(a), y(b) - y(a)];
    const long = Math.hypot(dx, dy) || 1;
    let [most, at] = [fine, -1];
    for (let i = a + 1; i < b; i++) {
      const off = Math.abs((x(i) - x(a)) * dy - (y(i) - y(a)) * dx) / long;
      if (off > most) [most, at] = [off, i];
    }
    if (at < 0) continue;
    keep[at] = 1;
    todo.push([a, at], [at, b]);
  }
  const kept: number[] = [];
  for (let i = 0; i < n; i++) if (keep[i]) kept.push(x(i), y(i));
  return Float64Array.from(kept);
}

/** Pairs of where a line goes into and out of what is filled, along it, in order, with the loop each goes in by. */
type Spans = Array<{ a: number; b: number; loop: number }>;

/** What each of a set of parallel lines crosses of a layer: line `i` runs `i · step` across, in a frame turned by `angle`. */
export class Hatch {
  private readonly lines = new Map<number, Array<{ at: number; loop: number }>>();
  private readonly c: number;
  private readonly s: number;
  private readonly step: number;

  constructor(loops: readonly Loop[], angle: number, step: number) {
    this.step = step;
    [this.c, this.s] = [Math.cos(angle), Math.sin(angle)];
    loops.forEach(({ points: p }, loop) => {
      for (let i = 0, j = p.length - 2; i < p.length; j = i, i += 2) {
        const [u0, w0, u1, w1] = [this.u(p[j]!, p[j + 1]!), this.w(p[j]!, p[j + 1]!), this.u(p[i]!, p[i + 1]!), this.w(p[i]!, p[i + 1]!)];
        if (w0 === w1) continue;
        const [low, high] = [Math.min(w0, w1), Math.max(w0, w1)];
        for (let l = Math.ceil(low / step); l * step < high; l++) {
          let line = this.lines.get(l);
          if (!line) this.lines.set(l, (line = []));
          line.push({ at: u0 + ((l * step - w0) / (w1 - w0)) * (u1 - u0), loop });
        }
      }
    });
    for (const line of this.lines.values()) line.sort((a, b) => a.at - b.at);
  }

  private u(x: number, y: number): number {
    return this.c * x + this.s * y;
  }

  private w(x: number, y: number): number {
    return this.c * y - this.s * x;
  }

  /** Every line that crosses the layer, in order across it. */
  every(): number[] {
    return [...this.lines.keys()].sort((a, b) => a - b);
  }

  spans(line: number): Spans {
    const met = this.lines.get(line) ?? [];
    const spans: Spans = [];
    for (let i = 0; i + 1 < met.length; i += 2) spans.push({ a: met[i]!.at, b: met[i + 1]!.at, loop: met[i]!.loop });
    return spans;
  }

  /** The point `along` a line. */
  point(line: number, along: number): [number, number] {
    const across = line * this.step;
    return [this.c * along - this.s * across, this.s * along + this.c * across];
  }
}

/** What is in both. */
export function both(a: Spans, b: Spans): Spans {
  const out: Spans = [];
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    const [p, q] = [a[i]!, b[j]!];
    const [from, to] = [Math.max(p.a, q.a), Math.min(p.b, q.b)];
    if (to > from) out.push({ a: from, b: to, loop: p.loop });
    if (p.b < q.b) i++;
    else j++;
  }
  return out;
}

/** What is in the first alone. */
export function without(a: Spans, b: Spans): Spans {
  const out: Spans = [];
  for (const { a: from, b: to, loop } of a) {
    let at = from;
    for (const cut of b) {
      if (cut.b <= at || cut.a >= to) continue;
      if (cut.a > at) out.push({ a: at, b: cut.a, loop });
      at = Math.max(at, cut.b);
    }
    if (at < to) out.push({ a: at, b: to, loop });
  }
  return out;
}

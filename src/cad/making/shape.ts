import { readMesh } from "../mesh/meshbin";
import type { Vec3 } from "../shapes";
import type { Straight } from "./held";

/**
 * The build's solids as the plan of making it weighs them: each one's
 * triangles and size, and which way it can go in past what is there already.
 * The step a part goes in at, and the way it comes from, follow from that,
 * so the page never plays a part through another where a clear way in exists.
 */
export interface Solid {
  /** Its triangles' corners, nine numbers each. */
  tris: Float32Array;
  min: Vec3;
  max: Vec3;
  /** The axis most of its round faces share, and a point on it: a screw's, a wheel's; none for one with no round face. */
  axis?: { along: Vec3; at: Vec3 };
  /** The ways its flat faces look, the largest first: the ways a tilted panel slides. */
  faces: Vec3[];
}

export const dot = (a: readonly number[], b: readonly number[]): number => a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
export const scaled = (v: readonly number[], by: number): Vec3 => [v[0]! * by, v[1]! * by, v[2]! * by];
export const unit = (v: readonly number[]): Vec3 => scaled(v, 1 / (Math.hypot(...v) || 1));
const across = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/** A mesh's solids, by their places in it. */
export function solidsOf(bytes: Uint8Array): Solid[] {
  const { mesh } = readMesh(bytes);
  const by: Array<typeof mesh.groups> = [];
  for (const g of mesh.groups) (by[g.body] ??= []).push(g);
  return Array.from(by, (groups = []) => {
    const tris = new Float32Array(groups.reduce((n, g) => n + g.count, 0) * 3);
    const min: Vec3 = [Infinity, Infinity, Infinity], max: Vec3 = [-Infinity, -Infinity, -Infinity];
    let o = 0;
    for (const g of groups) {
      for (let i = g.start; i < g.start + g.count; i++) {
        for (let k = 0; k < 3; k++) {
          const v = mesh.positions[mesh.index[i]! * 3 + k]!;
          tris[o++] = v;
          if (v < min[k]!) min[k] = v;
          if (v > max[k]!) max[k] = v;
        }
      }
    }
    const lines: Array<{ along: Vec3; at: Vec3; area: number }> = [];
    const faces: Array<{ way: Vec3; area: number }> = [];
    for (const { surface, area } of groups) {
      if (surface?.kind === "cylinder" || surface?.kind === "cone") {
        const at = (surface.kind === "cone" ? surface.apex : surface.at) as Vec3;
        const along = unit(surface.axis);
        const same = lines.find((l) => Math.abs(dot(l.along, along)) > 0.999 && Math.hypot(...across([at[0] - l.at[0], at[1] - l.at[1], at[2] - l.at[2]], l.along)) < 0.05);
        if (same) same.area += area;
        else lines.push({ along, at, area });
      } else if (surface?.kind === "plane") {
        const way = unit(surface.normal);
        const same = faces.find((f) => Math.abs(dot(f.way, way)) > 0.999);
        if (same) same.area += area;
        else faces.push({ way, area });
      }
    }
    const line = lines.sort((a, b) => b.area - a.area)[0];
    return { tris, min, max, ...(line ? { axis: { along: line.along, at: line.at } } : {}), faces: faces.sort((a, b) => b.area - a.area).map((f) => f.way) };
  });
}

/** The box round some solids. */
export function boxOf(solids: readonly Solid[]): { min: Vec3; max: Vec3; middle: Vec3; size: Vec3 } {
  const min = [0, 1, 2].map((k) => Math.min(...solids.map((s) => s.min[k]!))) as Vec3;
  const max = [0, 1, 2].map((k) => Math.max(...solids.map((s) => s.max[k]!))) as Vec3;
  return { min, max, middle: [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2], size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]] };
}

/** How far apart two boxes are, squared; 0 where they meet. */
export const gapSquared = (a: Pick<Solid, "min" | "max">, b: Pick<Solid, "min" | "max">): number =>
  [0, 1, 2].reduce((n, k) => n + Math.max(0, a.min[k]! - b.max[k]!, b.min[k]! - a.max[k]!) ** 2, 0);

/** Further than this from everything else, mm, and what stands there is one of a set, fitted to none of the others: a coaster, a second box with its lid. */
const BESIDE = 2;

/** Whether two things stand together, by the boxes round their solids. */
export const beside = (a: readonly Solid[], b: readonly Solid[]): boolean => a.some((s) => b.some((o) => gapSquared(s, o) <= BESIDE ** 2));

/**
 * Whether two solids actually come within `limit` mm of each other by their
 * triangle runs rather than only their outer bounding boxes (e.g. a battery
 * sitting in the open space inside a U-shaped halo ring is not touching it).
 */
export function nearSolids(a: Solid, b: Solid, limit = BESIDE): boolean {
  const maxSq = limit * limit;
  if (gapSquared(a, b) > maxSq) return false;
  const ra = runsOf(a.tris), rb = runsOf(b.tris);
  const ta = a.tris, tb = b.tris;
  const triBox = (t: Float32Array, o: number): Pick<Solid, "min" | "max"> => ({
    min: [Math.min(t[o]!, t[o + 3]!, t[o + 6]!), Math.min(t[o + 1]!, t[o + 4]!, t[o + 7]!), Math.min(t[o + 2]!, t[o + 5]!, t[o + 8]!)],
    max: [Math.max(t[o]!, t[o + 3]!, t[o + 6]!), Math.max(t[o + 1]!, t[o + 4]!, t[o + 7]!), Math.max(t[o + 2]!, t[o + 5]!, t[o + 8]!)],
  });
  for (const x of ra) {
    for (const y of rb) {
      if (gapSquared(x, y) > maxSq) continue;
      for (let i = x.from; i < x.to; i += 9) {
        const ba = triBox(ta, i);
        if (gapSquared(ba, y) > maxSq) continue;
        for (let j = y.from; j < y.to; j += 9) if (gapSquared(ba, triBox(tb, j)) <= maxSq) return true;
      }
    }
  }
  return false;
}

/** Things in the sets they stand in, each `near` another of its own and to none of the rest. */
export function setsOf<T>(of: readonly T[], near: (a: T, b: T) => boolean): T[][] {
  const left = new Set(of);
  const sets: T[][] = [];
  for (const first of left) {
    left.delete(first);
    const set = [first];
    for (const u of set) for (const o of left) if (near(u, o)) left.delete(o) && set.push(o);
    sets.push(set);
  }
  return sets;
}

/** How far along `way` from `from` a line meets some triangles, behind it below 0. */
function metAlong(tris: Float32Array, from: Vec3, way: Vec3): number[] {
  const met: number[] = [];
  for (let i = 0; i < tris.length; i += 9) {
    const a: Vec3 = [tris[i]!, tris[i + 1]!, tris[i + 2]!];
    const ab: Vec3 = [tris[i + 3]! - a[0], tris[i + 4]! - a[1], tris[i + 5]! - a[2]], ac: Vec3 = [tris[i + 6]! - a[0], tris[i + 7]! - a[1], tris[i + 8]! - a[2]];
    const p = across(way, ac), det = dot(ab, p);
    if (Math.abs(det) < 1e-12) continue;
    const to: Vec3 = [from[0] - a[0], from[1] - a[1], from[2] - a[2]], q = across(to, ab);
    const u = dot(to, p) / det, v = dot(way, q) / det;
    if (u >= 0 && v >= 0 && u + v <= 1) met.push(dot(ac, q) / det);
  }
  return met;
}

/** How much a solid is made of, mm³, and whether it is a wire laid in bends: no thicker than a lead or a coax, longer than the box round it is from corner to corner, and no plate. */
function madeOf({ tris, min, max, faces }: Solid): { bulk: number; wire: boolean } {
  let [volume, area, flat] = [0, 0, 0];
  for (let i = 0; i < tris.length; i += 9) {
    const a: Vec3 = [tris[i]!, tris[i + 1]!, tris[i + 2]!], ab: Vec3 = [tris[i + 3]! - a[0], tris[i + 4]! - a[1], tris[i + 5]! - a[2]], ac: Vec3 = [tris[i + 6]! - a[0], tris[i + 7]! - a[1], tris[i + 8]! - a[2]];
    const n = across(ab, ac);
    area += Math.hypot(...n) / 2;
    volume += dot(a, n) / 6;
    if (faces[0] && Math.abs(dot(faces[0], n)) > 0.99 * Math.hypot(...n)) flat += Math.hypot(...n) / 2;
  }
  // As thick as a round wire of as much under as much skin.
  const bulk = Math.abs(volume), thick = (4 * bulk) / area, long = bulk / ((Math.PI * thick ** 2) / 4);
  return { bulk, wire: flat < 0.4 * area && thick < 5 && long > 6 * thick && long > 1.1 * Math.hypot(...max.map((v, k) => v - min[k]!)) };
}

/** What of a thing keeps its shape as it goes in: all of it but the wires it trails, which bend out of the way; a thing that is mostly wire is all of it. */
export function stiffOf(solids: readonly Solid[]): readonly Solid[] {
  if (solids.length < 2) return solids;
  const made = solids.map(madeOf), sum = (wire: boolean) => made.reduce((n, m) => n + (m.wire === wire ? m.bulk : 0), 0);
  return sum(true) && sum(false) > sum(true) ? solids.filter((_, k) => !made[k]!.wire) : solids;
}

/** Whether `at` is in what `solid` is made of: a line out from it comes through the surface an odd number of times. */
function within({ tris, min, max }: Solid, at: Vec3): boolean {
  if (at.some((v, k) => v < min[k]! || v > max[k]!)) return false;
  // Along no face or edge a part is likely to have.
  return metAlong(tris, at, unit([0.5773, 0.6211, 0.5301])).filter((far) => far > 0).length % 2 === 1;
}

/** Whether a six-sided nut or hex head is kept from turning by what is round it: turned a twelfth at its widest cross-section, two of its corners or more would be in that. In a round recess, or on a flat face, none would. */
export function keptFromTurning(nut: Solid, round: readonly Solid[]): boolean {
  if (!nut.axis) return false;
  const { along, at } = nut.axis;
  let corner: Vec3 = [0, 0, 0];
  let maxR = 0;
  for (let i = 0; i < nut.tris.length; i += 3) {
    const d: Vec3 = [nut.tris[i]! - at[0], nut.tris[i + 1]! - at[1], nut.tris[i + 2]! - at[2]];
    const off = dot(d, along), out: Vec3 = [d[0] - off * along[0], d[1] - off * along[1], d[2] - off * along[2]];
    const r = Math.hypot(...out);
    if (r > maxR) [corner, maxR] = [out, r];
  }
  if (maxR < 1e-6) return false;
  // Measure at the middle of the hex head/body (where vertices reach the widest radius), not the middle of a long bolt shank.
  let [lo, hi] = [Infinity, -Infinity];
  for (let i = 0; i < nut.tris.length; i += 3) {
    const d: Vec3 = [nut.tris[i]! - at[0], nut.tris[i + 1]! - at[1], nut.tris[i + 2]! - at[2]];
    const off = dot(d, along), r = Math.hypot(d[0] - off * along[0], d[1] - off * along[1], d[2] - off * along[2]);
    if (r >= 0.95 * maxR) {
      if (off < lo) lo = off;
      if (off > hi) hi = off;
    }
  }
  const side = across(along, corner), half = Number.isFinite(lo) ? (lo + hi) / 2 : (spanOf([nut], along)[0] + spanOf([nut], along)[1]) / 2 - dot(at, along);
  const turned = [1, 3, 5, 7, 9, 11].map((k) => {
    const [c, s] = [0.99 * Math.cos((k * Math.PI) / 6), 0.99 * Math.sin((k * Math.PI) / 6)];
    return at.map((v, i) => v + half * along[i]! + c * corner[i]! + s * side[i]!) as Vec3;
  });
  return turned.filter((p) => round.some((s) => within(s, p))).length >= 2;
}

/** Where some solids start and end along `way`. */
export function spanOf(solids: readonly Solid[], way: Vec3): [number, number] {
  let lo = Infinity, hi = -Infinity;
  for (const { tris } of solids) {
    for (let i = 0; i < tris.length; i += 3) {
      const d = tris[i]! * way[0] + tris[i + 1]! * way[1] + tris[i + 2]! * way[2];
      if (d < lo) lo = d;
      if (d > hi) hi = d;
    }
  }
  return [lo, hi];
}

/** How far a part is pulled back before it goes in at the least, mm: enough to see it come, on a part as large as this. */
export const standoff = (of: readonly Solid[]): number => (of.length ? Math.max(16, Math.min(46, Math.hypot(...boxOf(of).size) * 0.24)) : 24);

/** Rays across a piece's shadow, each way: a wall of a hundredth of the piece's width is still met. */
const RAYS = 96;
/** How far a face may stand proud of the one it touches and still let it by, mm: what a mesh's chords and a press fit's bite come to. */
const TOUCH = 0.15;

const lower = (a: number, b: number) => Math.min(a, b), higher = (a: number, b: number) => Math.max(a, b);

/** Triangles that follow each other in a mesh lie by each other: how many go in one box, to be passed over together. */
const RUN = 96;
const runs = new WeakMap<Float32Array, Array<{ from: number; to: number; min: Vec3; max: Vec3 }>>();

/** A solid's triangles in runs, each with the box round it. */
function runsOf(tris: Float32Array) {
  const had = runs.get(tris);
  if (had) return had;
  const out = Array.from({ length: Math.ceil(tris.length / 9 / RUN) }, (_, k) => {
    const [from, to] = [k * RUN * 9, Math.min(tris.length, (k + 1) * RUN * 9)], min: Vec3 = [Infinity, Infinity, Infinity], max: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (let i = from; i < to; i++) {
      const c = i % 3, v = tris[i]!;
      if (v < min[c]!) min[c] = v;
      if (v > max[c]!) max[c] = v;
    }
    return { from, to, min, max };
  });
  runs.set(tris, out);
  return out;
}

/** A piece's shadow along `way`, as rays that run that way through it: what of some solids stands in them past the piece's foot, and how to weigh some solids' faces, each at its depth, on every ray they meet. */
function shadowOf(piece: readonly Solid[], way: Vec3) {
  const u = unit(across(way, Math.abs(way[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0]));
  const v = across(way, u);
  const box = (of: readonly Solid[]) => {
    const [a, b, c] = [spanOf(of, u), spanOf(of, v), spanOf(of, way)];
    return { u: a, v: b, d: c };
  };
  const seen = box(piece);
  const du = (seen.u[1] - seen.u[0]) / RAYS || 1, dv = (seen.v[1] - seen.v[0]) / RAYS || 1;
  // By the box round it, which is as wide as it is or wider: the rays settle the rest.
  const reach = (s: Pick<Solid, "min" | "max">, w: Vec3) => [0, 1].map((end) => w.reduce((n, c, k) => n + c * ((c > 0) === (end === 1) ? s.max[k]! : s.min[k]!), 0)) as [number, number];
  const meets = (s: Pick<Solid, "min" | "max">) => {
    const [a, b] = [reach(s, u), reach(s, v)];
    return a[1] >= seen.u[0] && a[0] <= seen.u[1] && b[1] >= seen.v[0] && b[0] <= seen.v[1];
  };
  const nearOf = (there: readonly Solid[]) => there.filter((s) => reach(s, way)[1] > seen.d[0] + TOUCH && meets(s));
  const drawn = (of: readonly Solid[], none: number, keep: (was: number, depth: number, ray: number) => number): Float64Array => {
    const into = new Float64Array(RAYS * RAYS).fill(none);
    for (const { tris } of of) {
      for (const run of runsOf(tris)) if (reach(run, way)[1] >= seen.d[0] && meets(run)) for (let i = run.from; i < run.to; i += 9) {
        const at = (k: number, w: Vec3) => tris[i + k]! * w[0] + tris[i + k + 1]! * w[1] + tris[i + k + 2]! * w[2];
        const ax = (at(0, u) - seen.u[0]) / du - 0.5, bx = (at(3, u) - seen.u[0]) / du - 0.5, cx = (at(6, u) - seen.u[0]) / du - 0.5;
        const x0 = Math.max(0, Math.ceil(Math.min(ax, bx, cx))), x1 = Math.min(RAYS - 1, Math.floor(Math.max(ax, bx, cx)));
        if (x0 > x1) continue;
        const ay = (at(0, v) - seen.v[0]) / dv - 0.5, by = (at(3, v) - seen.v[0]) / dv - 0.5, cy = (at(6, v) - seen.v[0]) / dv - 0.5;
        const y0 = Math.max(0, Math.ceil(Math.min(ay, by, cy))), y1 = Math.min(RAYS - 1, Math.floor(Math.max(ay, by, cy)));
        if (y0 > y1) continue;
        const twice = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay);
        if (Math.abs(twice) < 1e-9) continue;
        const ad = at(0, way), bd = at(3, way), cd = at(6, way);
        for (let y = y0; y <= y1; y++) {
          for (let x = x0; x <= x1; x++) {
            const b = ((x - ax) * (cy - ay) - (cx - ax) * (y - ay)) / twice;
            const c = ((bx - ax) * (y - ay) - (x - ax) * (by - ay)) / twice;
            if (b < 0 || c < 0 || b + c > 1) continue;
            const ray = y * RAYS + x;
            into[ray] = keep(into[ray]!, ad + b * (bd - ad) + c * (cd - ad), ray);
          }
        }
      }
    }
    return into;
  };
  return { nearOf, drawn };
}

/** Which rays of a piece's shadow each of some things blocks: how many the piece has, and a bit for each of them by a thing that blocks any, worked out as it is asked for. */
export interface Shade {
  rays: number;
  by(thing: number): Uint32Array | undefined;
}

/**
 * What blocks a piece's shadow along `way`, as it leaves its place that way:
 * rays along the way, each blocked by a thing that stands higher on it than
 * the piece's own lowest point. `over` its highest instead asks only what
 * covers it: a screw is drawn through solid material as often as through a
 * hole, and what it bites into is in nobody's way. By each of `things` on
 * its own, so what is there and what is not yet is asked of it afterwards
 * (`shut`) without weighing the part again.
 */
export function shadeOf(piece: readonly Solid[], things: ReadonlyArray<readonly Solid[]>, way: Vec3, over: "foot" | "top" = "foot"): Shade {
  const { nearOf, drawn } = shadowOf(piece, way);
  const none = over === "foot" ? Infinity : -Infinity;
  const own = drawn(piece, none, over === "foot" ? lower : higher);
  let rays = 0;
  for (const depth of own) if (depth !== none) rays++;
  const known = new Map<number, Uint32Array | undefined>();
  const blockedBy = (thing: readonly Solid[]): Uint32Array | undefined => {
    const of = nearOf(thing);
    if (!of.length) return undefined;
    const top = drawn(of, -Infinity, higher), bits = new Uint32Array(Math.ceil(own.length / 32));
    let met = false;
    for (let i = 0; i < own.length; i++) {
      if (own[i] === none || top[i]! <= own[i]! + TOUCH) continue;
      bits[i >> 5]! |= 1 << (i & 31);
      met = true;
    }
    return met ? bits : undefined;
  };
  return { rays, by: (k) => (known.has(k) ? known.get(k) : known.set(k, blockedBy(things[k]!)).get(k)) };
}

const ones = (v: number): number => {
  v -= (v >>> 1) & 0x55555555;
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
};

/** How much of a shade's piece is blocked, 0 to 1, by those of its things that are `there`, by their places. */
export function shut({ rays, by }: Shade, there: readonly number[]): number {
  const of = there.flatMap((k) => by(k) ?? []);
  if (!of.length || !rays) return 0;
  let met = 0;
  for (let i = 0; i < of[0]!.length; i++) met += ones(of.reduce((n, bits) => n | bits[i]!, 0));
  return met / rays;
}

/** How much of a piece's shadow along `way` is blocked by what is there, 0 to 1. */
export const blocked = (piece: readonly Solid[], there: readonly Solid[], way: Vec3): number => shut(shadeOf(piece, [there], way), [0]);

/** Less of a shadow than this blocked is nothing in the way: a thread's bite, a snap's nose, a chord. */
export const CLEAR = 0.06;

/** The ways along the axes. */
export const STRAIGHT: readonly Vec3[] = [[0, 0, 1], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, -1]];

/** How far a piece can go along `way` before what is there stops it, mm; as far as it likes where nothing does. `past` its top asks only what it meets once it is out of what it is in, as a screw is. */
export function roomAlong(piece: readonly Solid[], there: readonly Solid[], way: Vec3, past: "foot" | "top" = "foot"): number {
  const { nearOf, drawn } = shadowOf(piece, way);
  const foot = drawn(piece, Infinity, lower), top = drawn(piece, -Infinity, higher);
  const next = drawn(nearOf(there), Infinity, (was, depth, ray) => (depth > (past === "foot" ? foot : top)[ray]! + TOUCH ? Math.min(was, depth) : was));
  const rooms = [...next].flatMap((depth, ray) => (top[ray] === -Infinity ? [] : [Math.max(0, depth - top[ray]!)])).sort((a, b) => a - b);
  return rooms[Math.floor(rooms.length * CLEAR)] ?? Infinity;
}

/**
 * The way in for a piece that no one line leads out for, a foot on a ball
 * under a clamp's arm: straight off what it sits on, as far as there is room,
 * and out from there to the side. `off` is how far it is lifted, `aside` the
 * way it goes on.
 */
export function offAndAside(piece: readonly Solid[], there: readonly Solid[]): { off: Vec3; aside: Vec3 } | undefined {
  for (const way of STRAIGHT) {
    const [lo, hi] = spanOf(piece, way);
    const far = Math.min(roomAlong(piece, there, way) - 2 * TOUCH, (hi - lo) * 1.5 + 4);
    if (far < 1) continue;
    const off = scaled(way, far), aside = asideFrom(piece, there, off);
    if (aside.blocked <= CLEAR) return { off, aside: aside.way };
  }
  return undefined;
}

/** The clearest way on for a piece, square to the way it has come, from where that has it `off` its place. */
export function asideFrom(piece: readonly Solid[], there: readonly Solid[], off: Vec3): WayIn {
  const lifted = piece.map((s): Solid => ({ ...s, tris: s.tris.map((v, i) => v + off[i % 3]!), min: s.min.map((v, k) => v + off[k]!) as Vec3, max: s.max.map((v, k) => v + off[k]!) as Vec3 }));
  return wayIn(STRAIGHT.filter((w) => Math.abs(dot(w, unit(off))) < 0.3), (w) => blocked(lifted, there, w));
}

/** A way a piece can go in: the direction it leaves by, out of the part, and how much of it is blocked. */
export interface WayIn {
  way: Vec3;
  blocked: number;
}

/** Less than this blocked, a way is clear of everything. */
const FREE = 0.01;

/**
 * The way a piece goes in, by how much of it is `shut` each way: the first of
 * `ways` that is clear, or else the least blocked of them. The ways come in
 * the order they are liked, so a clear one liked more is never passed over
 * for one as clear; but what would graze something on it, and less from
 * above, comes from above.
 */
export function wayIn(ways: readonly Vec3[], shut: (way: Vec3) => number): WayIn {
  let best: WayIn | undefined;
  for (const way of ways) {
    const share = shut(way);
    if (share <= CLEAR) {
      const above = share > FREE && ways.includes(STRAIGHT[0]!) ? shut(STRAIGHT[0]!) : share;
      return above < share ? { way: STRAIGHT[0]!, blocked: above } : { way, blocked: share };
    }
    if (!best || share < best.blocked - 0.02) best = { way, blocked: share };
  }
  return best ?? { way: [0, 0, 1], blocked: 0 };
}

/**
 * The ways worth trying for a piece, the ones liked most first: the ways the
 * program pulls it apart, straight up and off the top as a hand would, away
 * from the middle of what is there, then the rest of the straight ways and
 * the ways its own faces look, up before down. A program pulls things a
 * little aside so each is seen; the hand goes straight all the same.
 */
export function waysOf(piece: readonly Solid[], there: readonly Solid[], apart: readonly Vec3[] = []): Vec3[] {
  const largest = piece.reduce((a, b) => (b.tris.length > a.tris.length ? b : a));
  const from = there.length ? boxOf(there) : null, own = boxOf(piece);
  const out: Vec3 = from ? [own.middle[0] - from.middle[0], own.middle[1] - from.middle[1], own.middle[2] - from.middle[2]] : [0, 0, 1];
  // How far out it sits, as a share of what is there: a wheel at the side leaves sideways, a lid on top leaves up.
  const share = from ? out.map((v, k) => v / (from.size[k]! / 2 || 1)) : out;
  const own2 = [...(largest.axis ? [largest.axis.along] : []), ...largest.faces.slice(0, 3)].flatMap((f): Vec3[] => [f, scaled(f, -1)]);
  const liked = (w: Vec3) => dot(w, share) + 0.15 * w[2];
  const rest = [...STRAIGHT, ...own2].sort((a, b) => liked(b) - liked(a));
  const ways = [...apart.flatMap((p) => [...STRAIGHT.filter((w) => dot(w, p) > 0.85), p]), ...rest];
  return ways.filter((w, i) => !ways.slice(0, i).some((o) => dot(o, w) > 0.999));
}

/** Where some solids are cut by the flat square to `along` at `depth`, as lines in it: four numbers each, by `u` and `v`. */
function cutAt(solids: readonly Solid[], along: Vec3, depth: number, u: Vec3, v: Vec3): number[] {
  const lines: number[] = [];
  for (const { tris, min, max } of solids) {
    if (along.reduce((n, c, k) => n + c * (c > 0 ? min[k]! : max[k]!), 0) > depth || along.reduce((n, c, k) => n + c * (c > 0 ? max[k]! : min[k]!), 0) < depth) continue;
    for (let i = 0; i < tris.length; i += 9) {
      const p = [0, 3, 6].map((o): Vec3 => [tris[i + o]!, tris[i + o + 1]!, tris[i + o + 2]!]), d = p.map((q) => dot(q, along) - depth);
      const ends: number[] = [];
      for (const [a, b] of [[0, 1], [1, 2], [2, 0]] as const) {
        if (d[a]! < 0 === d[b]! < 0) continue;
        const s = d[a]! / (d[a]! - d[b]!), at = p[a]!.map((c, k) => c + s * (p[b]![k]! - c)) as Vec3;
        ends.push(dot(at, u), dot(at, v));
      }
      if (ends.length === 4) lines.push(...ends);
    }
  }
  return lines;
}

/** How far off `at` some lines are met, each way round it: `ways` of them, evenly; Infinity where none is. */
function metRound(lines: readonly number[], [x, y]: readonly [number, number], ways: number): number[] {
  return Array.from({ length: ways }, (_, k) => {
    const [c, s] = [Math.cos((2 * Math.PI * k) / ways), Math.sin((2 * Math.PI * k) / ways)];
    let near = Infinity;
    for (let i = 0; i < lines.length; i += 4) {
      const [ax, ay, bx, by] = [lines[i]! - x, lines[i + 1]! - y, lines[i + 2]! - x, lines[i + 3]! - y];
      const [p, q] = [c * ay - s * ax, c * by - s * bx];
      if (p < 0 === q < 0) continue;
      const t = p / (p - q), far = c * (ax + t * (bx - ax)) + s * (ay + t * (by - ay));
      if (far > 0 && far < near) near = far;
    }
    return near;
  });
}

/** A thing closed round others: the line through its middle, and which of some things it goes round, by their places. */
export interface Loop {
  at: Vec3;
  along: Vec3;
  round: number[];
}

/** The loop a tie or a strap is drawn as, closed all round and open through its middle, and what of `things` is inside it; none where it is no such thing, or goes round nothing. */
export function loopOf(piece: readonly Solid[], things: ReadonlyArray<readonly Solid[]>): Loop | undefined {
  const ways = [...STRAIGHT, ...piece.flatMap((s) => [...(s.axis ? [s.axis.along] : []), ...s.faces])];
  for (const along of ways.filter((w, i) => !ways.slice(0, i).some((o) => Math.abs(dot(o, w)) > 0.99))) {
    const u = unit(across(along, Math.abs(along[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0])), v = across(along, u);
    const [lo, hi] = spanOf(piece, along);
    for (const depth of [0.5, 0.3, 0.7].map((s) => lo + (hi - lo) * s)) {
      const lines = cutAt(piece, along, depth, u, v);
      if (!lines.length) continue;
      const [us, vs] = [0, 1].map((o) => lines.filter((_, i) => i % 2 === o));
      const middle = [us!, vs!].map((c) => (Math.min(...c) + Math.max(...c)) / 2) as [number, number];
      const wall = metRound(lines, middle, 48);
      if (wall.some((far) => far === Infinity)) continue;
      const round = things.flatMap((thing, k) => (metRound(cutAt(thing, along, depth, u, v), middle, 48).some((far, i) => far < wall[i]!) ? [k] : []));
      if (round.length) return { at: [0, 1, 2].map((k) => middle[0] * u[k]! + middle[1] * v[k]! + depth * along[k]!) as Vec3, along, round };
    }
  }
  return undefined;
}

/** Room for the fingers round a handle, and for a shaft to be put in by eye, mm. */
const [FINGERS, BY_EYE] = [2.5, 1];

/** How much of a tool held on `at` along `way` is in what stands round there: how many of the lines along its shaft and its handle come through that. */
function inWayOf({ shaft, long, grip, end, over }: Straight, at: Vec3, way: Vec3, there: readonly Solid[]): number {
  const a = unit(across(way, Math.abs(way[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0])), b = across(way, a);
  const near = there.filter((s) => gapSquared(s, { min: at, max: at }) < end ** 2);
  // A shaft starts off the face it stands on, and a socket round what it is on, whose bolt comes up inside it.
  const parts = [{ thick: over ? shaft : shaft + BY_EYE, from: over ? -over : 4, to: long, hollow: !!over }, { thick: grip + FINGERS, from: long, to: end, hollow: false }];
  return parts.reduce((n, { thick, from, to, hollow }) => n + Array.from({ length: 13 }, (_, k) => {
    if (!k && hollow) return false;
    const [c, s] = k ? [thick * Math.cos((k * Math.PI) / 6), thick * Math.sin((k * Math.PI) / 6)] : [0, 0];
    const start = at.map((p, i) => p + way[i]! * from + a[i]! * c + b[i]! * s) as Vec3;
    return near.some((s) => metBox(start, way, to - from, s.min, s.max) && (within(s, start) || metAlong(s.tris, start, way).some((d) => d > 0 && d < to - from)));
  }).filter(Boolean).length, 0);
}

/** Whether a tool held straight out from `at` has room to turn there. */
export const roomFor = (tool: Straight, at: Vec3, out: Vec3, there: readonly Solid[]): boolean => !inWayOf(tool, at, out, there);

/** How a driver is held on a screw's head at `at`, `out` the way the screw comes: along that, or, where a part is in the way of it there, aslant by no more than a ball end takes, as little as it can be and the clearest of that. */
export function heldClear(tool: Straight, at: Vec3, out: Vec3, there: readonly Solid[]): Vec3 {
  const u = unit(across(out, Math.abs(out[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0])), v = across(out, u);
  let best = { way: out, met: inWayOf(tool, at, out, there) };
  for (const lean of [8, 16, 24, 30]) {
    if (!best.met) break;
    const [c, s] = [Math.cos((lean * Math.PI) / 180), Math.sin((lean * Math.PI) / 180)];
    for (let k = 0; k < 12 && best.met; k++) {
      const [x, y] = [Math.cos((k * Math.PI) / 6) * s, Math.sin((k * Math.PI) / 6) * s];
      const way = out.map((p, i) => p * c + u[i]! * x + v[i]! * y) as Vec3, met = inWayOf(tool, at, way, there);
      if (met < best.met) best = { way, met };
    }
  }
  return best.way;
}

/** Whether a line from `from` along `way` comes through a box within `long`. */
function metBox(from: Vec3, way: Vec3, long: number, min: Vec3, max: Vec3): boolean {
  let [a, b] = [0, long];
  for (let k = 0; k < 3; k++) {
    if (Math.abs(way[k]!) < 1e-9) {
      if (from[k]! < min[k]! || from[k]! > max[k]!) return false;
      continue;
    }
    const ends = [(min[k]! - from[k]!) / way[k]!, (max[k]! - from[k]!) / way[k]!];
    a = Math.max(a, Math.min(...ends));
    b = Math.min(b, Math.max(...ends));
  }
  return a <= b;
}

/** Whether a screw, a nut or a washer goes through a thing: its axis comes through that along its own length, or the edge of a hole round it is as near as its head is wide. */
export function holds(screw: readonly Solid[], thing: readonly Solid[]): boolean {
  const axis = screw.find((s) => s.axis)?.axis;
  if (!axis || !screw.some((a) => thing.some((b) => gapSquared(a, b) === 0))) return false;
  const { along, at } = axis, foot = dot(at, along);
  const [lo, hi] = spanOf(screw, along).map((v) => v - foot) as [number, number];
  const beside = (far: number) => far >= lo - TOUCH && far <= hi + TOUCH;
  const off = (tris: Float32Array, i: number) => {
    const far = tris[i]! * along[0] + tris[i + 1]! * along[1] + tris[i + 2]! * along[2] - foot;
    return { far, wide: Math.hypot(tris[i]! - at[0] - far * along[0], tris[i + 1]! - at[1] - far * along[1], tris[i + 2]! - at[2] - far * along[2]) };
  };
  let wide = 0;
  for (const { tris } of screw) for (let i = 0; i < tris.length; i += 3) wide = Math.max(wide, off(tris, i).wide);
  return thing.some(({ tris }) => {
    for (let i = 0; i < tris.length; i += 3) {
      const p = off(tris, i);
      if (p.wide <= wide + TOUCH && beside(p.far)) return true;
    }
    return metAlong(tris, at, along).some(beside);
  });
}

import * as THREE from "three";
import type { V3 } from "./director";

/**
 * A tie or a strap, drawn closed round what it holds, opened to go onto it
 * from one side: the side it comes from stays as it is, and the two arms from
 * there unbend, every corner by the same share of its turn, so nothing of it
 * stretches. It is cut through at the far side, where its ends meet.
 */

type V2 = readonly [number, number];

/** A straight stretch of an arm: where it starts, how long it is, which way it goes, and how far that is turned from the arm's first. */
interface Stretch {
  at: V2;
  long: number;
  way: number;
  turned: number;
}

/** What one corner of a triangle is. */
interface Corner {
  p: THREE.Vector3;
  n: THREE.Vector3;
  c: V3;
}

export class Band {
  readonly geometry = new THREE.BufferGeometry();
  /** Into the loop's own axes, and out: x the way it comes from, z along the line through its middle. */
  private readonly into: THREE.Matrix4;
  private readonly out: THREE.Matrix4;
  /** The corners as they are closed, each with the arm it is on, by its side in y, and the stretch of that. */
  private readonly corners: Array<Corner & { side: 1 | -1; on: number }>;
  private readonly arms: Record<1 | -1, Stretch[]>;
  private shown = Number.NaN;

  /** `round` is the line through the loop's middle, and `from` the way it comes from, out of the part. */
  constructor(of: THREE.BufferGeometry, round: { at: readonly number[]; along: readonly number[] }, from: readonly number[]) {
    const z = new THREE.Vector3(...(round.along as V3)).normalize(), way = new THREE.Vector3(...(from as V3));
    const x = way.addScaledVector(z, -z.dot(way)).normalize();
    this.out = new THREE.Matrix4().makeBasis(x, new THREE.Vector3().crossVectors(z, x), z).setPosition(...(round.at as V3));
    this.into = this.out.clone().invert();
    const triangles = this.halved(of);
    const outline = hull(triangles.flat().map(({ p }) => [p.x, p.y] as const));
    this.arms = { 1: armOf(outline, 1), [-1]: armOf(outline, -1) } as Record<1 | -1, Stretch[]>;
    this.corners = triangles.flatMap((t) => {
      const side = t.reduce((sum, { p }) => sum + p.y, 0) < 0 ? -1 : 1;
      return t.map((corner) => ({ ...corner, side, on: nearest(this.arms[side], [corner.p.x, side * corner.p.y]) }) as const);
    });
    for (const name of ["position", "normal"]) this.geometry.setAttribute(name, new THREE.BufferAttribute(new Float32Array(3 * this.corners.length), 3));
    if (of.getAttribute("color")) this.geometry.setAttribute("color", new THREE.Float32BufferAttribute(this.corners.flatMap(({ c }) => c), 3));
    this.geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(...(round.at as V3)), this.long);
    this.open(0);
  }

  /** How long it is from end to end. */
  get long(): number {
    return [...this.arms[1], ...this.arms[-1]].reduce((sum, s) => sum + s.long, 0);
  }

  /** Its triangles in the loop's own axes, those on both sides of it cut in two between them. */
  private halved(of: THREE.BufferGeometry): Corner[][] {
    const [at, normal, tint] = ["position", "normal", "color"].map((name) => of.getAttribute(name) as THREE.BufferAttribute | undefined);
    const index = of.index!.array, turn = new THREE.Matrix3().setFromMatrix4(this.into);
    const out: Corner[][] = [];
    for (let i = 0; i < index.length; i += 3) {
      const t = [0, 1, 2].map((k): Corner => {
        const v = index[i + k]!;
        return { p: new THREE.Vector3().fromBufferAttribute(at!, v).applyMatrix4(this.into), n: new THREE.Vector3().fromBufferAttribute(normal!, v).applyMatrix3(turn), c: tint ? [tint.getX(v), tint.getY(v), tint.getZ(v)] : [1, 1, 1] };
      });
      const left = t.map(({ p }) => p.y > 0), lone = [0, 1, 2].find((k) => left[k] !== left[(k + 1) % 3] && left[k] !== left[(k + 2) % 3]);
      if (lone === undefined) {
        out.push(t);
        continue;
      }
      const [a, b, c] = [t[lone]!, t[(lone + 1) % 3]!, t[(lone + 2) % 3]!];
      const between = (o: Corner): Corner => {
        const s = a.p.y / (a.p.y - o.p.y);
        return { p: a.p.clone().lerp(o.p, s).setY(0), n: a.n.clone().lerp(o.n, s), c: a.c.map((v, k) => v + (o.c[k]! - v) * s) as V3 };
      };
      const [ab, ac] = [between(b), between(c)];
      out.push([a, ab, ac], [ab, b, c], [ab, c, ac]);
    }
    return out;
  }

  /** Opens it by `open`: 0 closed as it is drawn, 1 laid out straight. */
  open(open: number): void {
    if (open === this.shown) return;
    this.shown = open;
    const places = Object.fromEntries(([1, -1] as const).map((side) => {
      let [x, y] = this.arms[side][0]!.at;
      return [side, this.arms[side].map(({ at, long, way, turned }) => {
        const back = turned * open;
        const place = { at, x, y, cos: Math.cos(back), sin: -Math.sin(back) };
        x += long * Math.cos(way - back);
        y += long * Math.sin(way - back);
        return place;
      })];
    })) as Record<1 | -1, Array<{ at: V2; x: number; y: number; cos: number; sin: number }>>;
    const [position, normal] = ["position", "normal"].map((name) => this.geometry.getAttribute(name) as THREE.BufferAttribute);
    const v = new THREE.Vector3();
    this.corners.forEach(({ p, n, side, on }, i) => {
      const { at, x, y, cos, sin } = places[side][on]!;
      const [px, py, ny] = [p.x - at[0], side * p.y - at[1], side * n.y];
      v.set(x + cos * px - sin * py, side * (y + sin * px + cos * py), p.z).applyMatrix4(this.out);
      position!.setXYZ(i, v.x, v.y, v.z);
      v.set(cos * n.x - sin * ny, side * (sin * n.x + cos * ny), n.z).transformDirection(this.out);
      normal!.setXYZ(i, v.x, v.y, v.z);
    });
    position!.needsUpdate = normal!.needsUpdate = true;
  }
}

/** The points round the outside of some, turning left. */
function hull(points: readonly V2[]): V2[] {
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const half = (of: readonly V2[]) => {
    const out: V2[] = [];
    for (const p of of) {
      while (out.length > 1) {
        const [a, b] = [out.at(-2)!, out.at(-1)!];
        if ((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]) > 1e-6) break;
        out.pop();
      }
      out.push(p);
    }
    return out.slice(0, -1);
  };
  return [...half(sorted), ...half([...sorted].reverse())];
}

/** The loop's arm on one side of the x axis, seen with that side up: from where the outline crosses the axis ahead to where it does behind. */
function armOf(outline: readonly V2[], side: 1 | -1): Stretch[] {
  const seen = outline.map(([x, y]): V2 => [x, side * y]);
  if (side < 0) seen.reverse();
  const n = seen.length, next = (i: number) => seen[(i + 1) % n]!;
  const crossing = (a: V2, b: V2): V2 => [a[0] + ((b[0] - a[0]) * a[1]) / (a[1] - b[1]), 0];
  const start = seen.findIndex((p, i) => p[1] <= 0 && next(i)[1] > 0);
  const points = [crossing(seen[start]!, next(start))];
  let i = start + 1;
  for (; seen[i % n]![1] > 0; i++) points.push(seen[i % n]!);
  points.push(crossing(seen[(i - 1) % n]!, seen[i % n]!));
  const out: Stretch[] = [];
  for (const [k, p] of points.slice(0, -1).entries()) {
    const q = points[k + 1]!, long = Math.hypot(q[0] - p[0], q[1] - p[1]);
    if (long < 1e-6) continue;
    const way = Math.atan2(q[1] - p[1], q[0] - p[0]), was = out.at(-1);
    // It turns left all the way round.
    out.push({ at: p, long, way, turned: was ? was.turned + ((way - was.way + 4 * Math.PI) % (2 * Math.PI)) : 0 });
  }
  return out;
}

/** The stretch of an arm a point is nearest to. */
function nearest(arm: readonly Stretch[], [x, y]: V2): number {
  let best = 0, least = Infinity;
  arm.forEach(({ at, long, way }, k) => {
    const [c, s] = [Math.cos(way), Math.sin(way)];
    const t = Math.min(long, Math.max(0, (x - at[0]) * c + (y - at[1]) * s)), far = Math.hypot(x - at[0] - t * c, y - at[1] - t * s);
    if (far < least - 1e-6) [best, least] = [k, far];
  });
  return best;
}

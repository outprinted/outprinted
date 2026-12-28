import { SECTION_AXES, type SectionPlane, sectionClip } from "../../../cad/section";
import type { DeclaredStudy } from "../../../cad/study/types";
import type { Work } from "../spread";
import { areaOf, type CutFace, facesOf, inside, outlines, type Point } from "./outline";

/**
 * A part cut open on a plane, for good: the triangles past it gone, those
 * across it split, and the cut itself filled with faces of its own. A plane
 * that only clips what is drawn leaves the pieces hollow, and stays where it
 * is as they move apart; this goes with them. The half kept is the one the
 * editor's section keeps (cad/section.ts), looked at from the side that went.
 */

/** A mesh as it is cut: its points and normals, its triangles, and each solid's runs of them in `index`. */
export interface Solids {
  positions: ArrayLike<number>;
  normals: ArrayLike<number>;
  index: ArrayLike<number>;
  runs: ReadonlyArray<ReadonlyArray<{ start: number; count: number }>>;
}

export interface CutSolid {
  /** The half kept, three points to a triangle, xyz. */
  points: number[];
  normals: number[];
  faces: CutFace[];
  /** Whether any of it stood past the plane, and any of it stayed. */
  went: boolean;
  stayed: boolean;
}

/** How near the plane a point is on it, mm. */
const ON = 1e-5;

/** The plane as it is looked at: which way is right and up on it, and out of it toward the eye. */
export interface Drawn {
  right: [number, number, number];
  up: [number, number, number];
  toward: [number, number, number];
  /** How far a point is behind the plane, mm: below nothing, it is on the side that went. */
  behind(x: number, y: number, z: number): number;
}

export function drawnOn(plane: SectionPlane): Drawn {
  const { normal, constant } = sectionClip(plane);
  const toward = normal.map((n) => (n ? -n : 0)) as [number, number, number];
  const up: [number, number, number] = plane.axis === "z" ? [0, 1, 0] : [0, 0, 1];
  const right: [number, number, number] = [up[1] * toward[2] - up[2] * toward[1], up[2] * toward[0] - up[0] * toward[2], up[0] * toward[1] - up[1] * toward[0]];
  return { right, up, toward, behind: (x, y, z) => normal[0] * x + normal[1] * y + normal[2] * z + constant };
}

const dot = (a: readonly number[], x: number, y: number, z: number) => a[0]! * x + a[1]! * y + a[2]! * z;

/** One solid of the mesh cut on `on`. */
export function* cutSolid(mesh: Solids, solid: number, on: Drawn): Work<CutSolid> {
  const { positions: p, normals: n, index } = mesh;
  const points: number[] = [];
  const normals: number[] = [];
  const rim: Array<[Point, Point]> = [];
  let [went, stayed] = [false, false];
  const d = [0, 0, 0];
  // A corner of what is kept: a point of the mesh, or where the edge from one kept to one gone meets the plane. That is worked
  // out from the kept end every time, so the two triangles that share the edge meet it at the very same point.
  const put = (kept: number, gone: number, t: number): [number, number, number] => {
    const out: [number, number, number] = [0, 0, 0];
    for (let c = 0; c < 3; c++) {
      out[c] = p[3 * kept + c]! + (gone < 0 ? 0 : t * (p[3 * gone + c]! - p[3 * kept + c]!));
      normals.push(n[3 * kept + c]! + (gone < 0 ? 0 : t * (n[3 * gone + c]! - n[3 * kept + c]!)));
    }
    points.push(...out);
    return out;
  };
  const onPlane = (at: readonly [number, number, number]): Point => [dot(on.right, ...at), dot(on.up, ...at)];
  for (const { start, count } of mesh.runs[solid] ?? [])
    for (let i = start; i < start + count; i += 3) {
      if (i % 12288 === 0) yield;
      const corner = [index[i]!, index[i + 1]!, index[i + 2]!];
      let gone = 0;
      let deepest = -Infinity;
      for (let c = 0; c < 3; c++) {
        const v = 3 * corner[c]!;
        d[c] = on.behind(p[v]!, p[v + 1]!, p[v + 2]!);
        if (d[c]! < -ON) gone++;
        deepest = Math.max(deepest, d[c]!);
      }
      if (gone) went = true;
      if (deepest > ON) stayed = true;
      if (gone === 3) continue;
      if (!gone) {
        // A face in the plane that looks away from the eye bounds what went: the cut fills its place.
        if (deepest <= ON && dot(on.toward, n[3 * corner[0]!]!, n[3 * corner[0]! + 1]!, n[3 * corner[0]! + 2]!) < 0) continue;
        for (const v of corner) put(v, -1, 0);
        continue;
      }
      const kept = [0, 1, 2].filter((c) => d[c]! >= -ON);
      const cross = (k: number, g: number) => Math.max(0, d[k]!) / (Math.max(0, d[k]!) - d[g]!);
      if (kept.length === 1) {
        const k = kept[0]!;
        const [a, b] = [(k + 1) % 3, (k + 2) % 3];
        if (d[k]! <= ON) continue;
        put(corner[k]!, -1, 0);
        const from = put(corner[k]!, corner[a]!, cross(k, a));
        const to = put(corner[k]!, corner[b]!, cross(k, b));
        rim.push([onPlane(from), onPlane(to)]);
      } else {
        const g = [0, 1, 2].find((c) => d[c]! < -ON)!;
        const [a, b] = [(g + 1) % 3, (g + 2) % 3];
        const [ta, tb] = [cross(a, g), cross(b, g)];
        put(corner[a]!, -1, 0);
        put(corner[b]!, -1, 0);
        const to = put(corner[b]!, corner[g]!, tb);
        put(corner[a]!, -1, 0);
        put(corner[b]!, corner[g]!, tb);
        const from = put(corner[a]!, corner[g]!, ta);
        rim.push([onPlane(from), onPlane(to)]);
      }
    }
  // A solid that only touches the plane from the side that went is gone with it, whatever its last face says.
  if (!stayed) return { points: [], normals: [], faces: [], went, stayed };
  return { points, normals, faces: went ? facesOf(outlines(rim)) : [], went, stayed };
}

function centerOf(loop: readonly Point[]): Point {
  const area = areaOf(loop);
  let [x, y] = [0, 0];
  // From one of its own points: far from the origin, what is summed would lose its last figures to what cancels.
  const [ox, oy] = loop[0]!;
  for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
    const [ax, ay, bx, by] = [loop[j]![0] - ox, loop[j]![1] - oy, loop[i]![0] - ox, loop[i]![1] - oy];
    const w = ax * by - bx * ay;
    x += (ax + bx) * w;
    y += (ay + by) * w;
  }
  return [ox + x / (6 * area), oy + y / (6 * area)];
}

/** Of a piece's cut faces, those near as wide as its widest are places its name's line can end. */
const WIDE = 0.4;

/** Where in each of some faces a line to a name can end, the widest face first: its middle, or where that is not on it (a cup's, a ring's) the middle of its widest place, the largest circle in any of its triangles. */
export function middlesOf(faces: readonly CutFace[]): Point[] {
  const found = faces.flatMap(({ outline, holes, triangles }) => {
    const points = [...outline, ...holes.flat()];
    let [at, r]: [Point, number] = [[0, 0], 0];
    for (const [i, j, k] of triangles) {
      const [a, b, c] = [points[i!]!, points[j!]!, points[k!]!];
      const far = (p: Point, q: Point) => Math.hypot(p[0] - q[0], p[1] - q[1]);
      const [la, lb, lc] = [far(b, c), far(a, c), far(a, b)];
      const round = la + lb + lc;
      const own = round ? (2 * Math.abs(areaOf([a, b, c]))) / round : 0;
      if (own > r) [at, r] = [[(la * a[0] + lb * b[0] + lc * c[0]) / round, (la * a[1] + lb * b[1] + lc * c[1]) / round], own];
    }
    const middle = centerOf(outline);
    if (inside(middle, outline) && !holes.some((h) => inside(middle, h))) at = middle;
    return r ? [{ at, r }] : [];
  });
  found.sort((a, b) => b.r - a.r);
  return found.filter(({ r }) => r >= WIDE * found[0]!.r).map(({ at }) => at);
}

/** Each solid's box, as [least x, y, z, most x, y, z]. */
export function boxesOf({ positions: p, index, runs }: Solids): number[][] {
  return runs.map((own) => {
    const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    for (const { start, count } of own)
      for (let i = start; i < start + count; i++)
        for (let c = 0; c < 3; c++) {
          const v = p[3 * index[i]! + c]!;
          box[c] = Math.min(box[c]!, v);
          box[c + 3] = Math.max(box[c + 3]!, v);
        }
    return box;
  });
}

/**
 * The plane a study's part is cut on: the one it says, else the one across
 * most of its pieces, those its values are about counting for more. Tried
 * through the middle of the part and of each piece it names, across y first,
 * as a drawing's section is seen from the front, and never across the way its
 * input fills one or pushes on it, which would show neither.
 */
export function bestCut(study: Pick<DeclaredStudy, "section" | "values" | "input">, boxes: readonly number[][]): SectionPlane {
  if (study.section) return { axis: study.section.axis, offset: study.section.at };
  const { fill, push } = study.input;
  const named = new Set([...(fill?.solids ?? []), ...study.values.flatMap((v) => v.solids ?? [])]);
  const real = boxes.filter((b) => b[0]! <= b[3]!);
  const all = [0, 1, 2].map((c) => (Math.min(...real.map((b) => b[c]!)) + Math.max(...real.map((b) => b[c + 3]!))) / 2);
  let best: { plane: SectionPlane; score: number } | null = null;
  for (const c of [1, 0, 2].filter((c) => SECTION_AXES[c] !== fill?.axis && !(Math.abs(push?.way[c] ?? 0) > 0.9)))
    for (const at of [all[c]!, ...[...named].flatMap((s) => (boxes[s] ? [(boxes[s]![c]! + boxes[s]![c + 3]!) / 2] : []))]) {
      let score = 0;
      boxes.forEach((b, s) => {
        if (b[c]! < at - ON && b[c + 3]! > at + ON) score += named.has(s) ? 3 : 1;
      });
      if (!best || score > best.score) best = { plane: { axis: SECTION_AXES[c]!, offset: at }, score };
    }
  return best!.plane;
}

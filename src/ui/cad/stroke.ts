import * as THREE from "three";
import { moved } from "../../cad/moves";
import { faceForTriangle, type FaceGroup } from "./mesh";
import type { V3 } from "./measure";

/**
 * The geometry of a stroke on the screen, for what of the part Draw's ink
 * is on: which triangles it took in, and those triangles summed up for the
 * model.
 */

/** The triangles a stroke circled or crossed, summed up for the model. */
interface Region {
  /** The faces those triangles belong to, most area first. */
  faces: FaceGroup[];
  /** Their area in mm². */
  area: number;
  /** Axis-aligned bounds of the triangles: [min, max]. */
  bounds: [V3, V3];
}

const tri = new THREE.Triangle();
const nearest = new THREE.Vector3();
const normal = new THREE.Vector3();

/** Load triangle `t` of an indexed geometry into `tri`. */
function loadTriangle(pos: THREE.BufferAttribute, index: THREE.BufferAttribute, t: number) {
  const a = index.getX(t * 3), b = index.getX(t * 3 + 1), c = index.getX(t * 3 + 2);
  tri.a.set(pos.getX(a), pos.getY(a), pos.getZ(a));
  tri.b.set(pos.getX(b), pos.getY(b), pos.getZ(b));
  tri.c.set(pos.getX(c), pos.getY(c), pos.getZ(c));
}

/**
 * The triangles of `geometry` a stroke took in, seen through `camera` on a
 * canvas of `size` pixels: those facing the camera whose center, projected to
 * the screen, lies within `near` pixels of the ink itself, or, where it is
 * taken `inside`, inside the stroke closed end to start. So a loop circles a
 * region, and a line crosses one, and either may take in nothing at all.
 * The far side of a wall never counts, however the stroke goes.
 */
export function trianglesUnderLasso(geometry: THREE.BufferGeometry, camera: THREE.Camera, size: [number, number], points: Array<[number, number]>, near: number, inside: boolean): number[] {
  const pos = geometry.getAttribute("position") as THREE.BufferAttribute;
  const index = geometry.getIndex()!;
  const out: number[] = [];
  if (points.length < 2) return out;
  let lo = [Infinity, Infinity], hi = [-Infinity, -Infinity];
  for (const [x, y] of points) { lo = [Math.min(lo[0], x), Math.min(lo[1], y)]; hi = [Math.max(hi[0], x), Math.max(hi[1], y)]; }
  const eye = camera.getWorldPosition(new THREE.Vector3());
  const n = index.count / 3;
  for (let t = 0; t < n; t++) {
    loadTriangle(pos, index, t);
    tri.getMidpoint(nearest);
    if (tri.getNormal(normal).dot(nearest.clone().sub(eye)) > 0) continue;
    nearest.project(camera);
    if (nearest.z > 1) continue; // behind the camera
    const x = ((nearest.x + 1) / 2) * size[0], y = ((1 - nearest.y) / 2) * size[1];
    if (x < lo[0] - near || x > hi[0] + near || y < lo[1] - near || y > hi[1] + near) continue;
    if ((inside && insidePolygon(points, x, y)) || distanceToPolyline(points, x, y) <= near) out.push(t);
  }
  return out;
}

/** Even-odd test of a point against the polygon `points` closed end to start. */
function insidePolygon(points: Array<[number, number]>, x: number, y: number): boolean {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const [xi, yi] = points[i], [xj, yj] = points[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function distanceToPolyline(points: Array<[number, number]>, x: number, y: number): number {
  let best = Infinity;
  for (let i = 1; i < points.length; i++) {
    const [ax, ay] = points[i - 1], [bx, by] = points[i];
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const u = len2 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / len2)) : 0;
    best = Math.min(best, Math.hypot(x - (ax + u * dx), y - (ay + u * dy)));
  }
  return best;
}

/**
 * Area, bounds, the faces touched and the bodies they are of, from the
 * triangles a stroke took in. `rest` moves each triangle by its face's move
 * first (moves.ts, a 3×4 matrix): a piece pulled apart or posed, put back
 * where the program has it.
 */
export function regionOf(geometry: THREE.BufferGeometry, groups: FaceGroup[], triangles: number[], rest: (face: FaceGroup) => readonly number[]): { region: Region; bodies: number[] } {
  const pos = geometry.getAttribute("position") as THREE.BufferAttribute;
  const index = geometry.getIndex()!;
  const lo = new THREE.Vector3(Infinity, Infinity, Infinity);
  const hi = new THREE.Vector3(-Infinity, -Infinity, -Infinity);
  const byFace = new Map<FaceGroup, number>();
  const byBody = new Map<number, number>();
  let area = 0;
  for (const t of triangles) {
    loadTriangle(pos, index, t);
    const face = faceForTriangle(groups, t);
    if (face) {
      const m = rest(face);
      for (const v of [tri.a, tri.b, tri.c]) v.set(...moved(m, [v.x, v.y, v.z]));
    }
    for (const v of [tri.a, tri.b, tri.c]) { lo.min(v); hi.max(v); }
    const w = tri.getArea();
    area += w;
    if (!face) continue;
    byFace.set(face, (byFace.get(face) ?? 0) + w);
    byBody.set(face.body, (byBody.get(face.body) ?? 0) + w);
  }
  const v3 = (v: THREE.Vector3): V3 => [v.x, v.y, v.z];
  return { region: { faces: mostFirst(byFace), area, bounds: [v3(lo), v3(hi)] }, bodies: mostFirst(byBody) };
}

/** The keys of a tally, largest first. */
function mostFirst<K>(tally: Map<K, number>): K[] {
  return [...tally.entries()].sort((x, y) => y[1] - x[1]).map(([k]) => k);
}

import type { ParsedMesh } from "./triangles";
import type { Vec3 } from "../shapes";

/** Synthetic triangle-mesh builders for tests (axis-aligned boxes and arbitrary triangle lists). */

/** An axis-aligned box's twelve triangles, wound outward, two per side: bottom, top, front, right, back, left. */
export function boxFaces(min: Vec3, max: Vec3): Vec3[][] {
  const [x0, y0, z0] = min, [x1, y1, z1] = max;
  const v: Vec3[] = [
    [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
    [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
  ];
  const quads = [
    [0, 3, 2, 1], [4, 5, 6, 7], // bottom, top
    [0, 1, 5, 4], [1, 2, 6, 5], // front, right
    [2, 3, 7, 6], [3, 0, 4, 7], // back, left
  ];
  return quads.flatMap(([a, b, c, d]) => [[v[a], v[b], v[c]], [v[a], v[c], v[d]]]);
}

/** Triangles, each three corners, as a mesh all of one color. */
export function mesh(faces: Vec3[][], color: string | null = null): ParsedMesh {
  const tris = new Float32Array(faces.length * 9);
  faces.forEach((f, t) => f.forEach((p, k) => tris.set(p, t * 9 + k * 3)));
  return { tris, count: faces.length, colors: faces.map(() => color) };
}

/** A closed box from min to max, all of one color. */
export const box = (min: Vec3, max: Vec3, color: string | null = null): ParsedMesh => mesh(boxFaces(min, max), color);

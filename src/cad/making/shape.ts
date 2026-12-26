import { readMesh } from "../mesh/meshbin";
import type { Vec3 } from "../shapes";

/**
 * The build's solids as they are weighed against each other: each one's
 * triangles and size.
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

const dot = (a: readonly number[], b: readonly number[]): number => a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
const scaled = (v: readonly number[], by: number): Vec3 => [v[0]! * by, v[1]! * by, v[2]! * by];
const unit = (v: readonly number[]): Vec3 => scaled(v, 1 / (Math.hypot(...v) || 1));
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

/** How far apart two boxes are, squared; 0 where they meet. */
export const gapSquared = (a: Pick<Solid, "min" | "max">, b: Pick<Solid, "min" | "max">): number =>
  [0, 1, 2].reduce((n, k) => n + Math.max(0, a.min[k]! - b.max[k]!, b.min[k]! - a.max[k]!) ** 2, 0);

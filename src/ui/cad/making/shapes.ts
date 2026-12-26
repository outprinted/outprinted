import * as THREE from "three";
import type { MakingPlan } from "../../../cad/making/types";
import type { Look } from "../../../cad/mesh/triangles";
import { moved } from "../../../cad/moves";
import type { BuildMesh } from "../mesh";
import type { Work } from "../spread";
import { Band } from "./band";
import type { Body, Move, V3 } from "./director";

/** The build's mesh cut into what moves as one, for the director to move and the scene to draw. */

/** A body as it is drawn: its triangles out of the build's own, whose points they share. */
export interface Drawn extends Body {
  geometry: THREE.BufferGeometry;
  bought: boolean;
  look?: Look;
  /** Its program gave it a color; a bought part without one is drawn as bare metal. */
  colored: boolean;
  /** What opens it, where it is a tie or a strap: its geometry is the band's. */
  band?: Band;
}

/** Ways to look for the furthest points of a body: all round, evenly, and straight along each axis, so it is stood on the mat on its true lowest point. */
const WAYS: V3[] = [
  [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
  ...Array.from({ length: 58 }, (_, i): V3 => {
    const z = 1 - (2 * i + 1) / 58, r = Math.sqrt(1 - z * z), a = i * Math.PI * (3 - Math.sqrt(5));
    return [r * Math.cos(a), r * Math.sin(a), z];
  }),
];

/** The solids' triangles, as places in the build's index, by each solid's number. */
function trianglesOf({ geometry, groups }: BuildMesh): Map<number, number[]> {
  const index = geometry.index!.array;
  const by = new Map<number, number[]>();
  for (const g of groups) {
    const of = by.get(g.body) ?? by.set(g.body, []).get(g.body)!;
    for (let i = g.start; i < g.start + g.count; i++) of.push(index[i]!);
  }
  return by;
}

/** What moves as one in a plan, with what draws it. */
export function bodiesOf(plan: MakingPlan, mesh: BuildMesh): Drawn[] {
  const triangles = trianglesOf(mesh);
  const at = mesh.geometry.getAttribute("position");
  const colors = new Map(mesh.groups.map((g) => [g.body, g.color]));
  const closing = new Map(plan.steps.flatMap((s) => s.moves.flat()).flatMap((m) => (m.round ? m.solids.map((i) => [i, { round: m.round!, from: m.from }] as const) : [])));
  return plan.pieces.flatMap((p) =>
    p.copies.flatMap((solids): Drawn[] => {
      const index = solids.flatMap((s) => triangles.get(s) ?? []);
      if (!index.length) return [];
      const far = new Float64Array(WAYS.length).fill(-Infinity);
      const points: V3[] = WAYS.map(() => [0, 0, 0]);
      for (const i of new Set(index)) {
        const [x, y, z] = [at.getX(i), at.getY(i), at.getZ(i)];
        WAYS.forEach((w, k) => {
          const d = x * w[0] + y * w[1] + z * w[2];
          if (d > far[k]!) {
            far[k] = d;
            points[k] = [x, y, z];
          }
        });
      }
      const geometry = new THREE.BufferGeometry();
      for (const name of ["position", "normal", "color"]) {
        const attribute = mesh.geometry.getAttribute(name);
        if (attribute) geometry.setAttribute(name, attribute);
      }
      geometry.setIndex(index);
      // Its own, not that of the whole build whose points it shares.
      geometry.boundingSphere = new THREE.Sphere().setFromPoints(points.map((v) => new THREE.Vector3(...v)));
      const look = mesh.looks?.[solids[0]!];
      const closes = closing.get(solids[0]!), band = closes && new Band(geometry, closes.round, closes.from);
      return [{ piece: p.id, solids, points, geometry: band?.geometry ?? geometry, bought: p.process === "buy", colored: solids.some((s) => !!colors.get(s)), ...(look ? { look } : {}), ...(band ? { band } : {}) }];
    }),
  );
}

/** Some solids as one geometry of their own, each moved to where it lies: what a machine is given to make. */
export function* loadOf(mesh: BuildMesh, lies: ReadonlyArray<{ solid: number; move: Move }>): Work<THREE.BufferGeometry> {
  const triangles = trianglesOf(mesh);
  const [at, normal, color] = ["position", "normal", "color"].map((n) => mesh.geometry.getAttribute(n) as THREE.BufferAttribute | undefined);
  const positions: number[] = [], normals: number[] = [], colors: number[] = [], index: number[] = [];
  for (const { solid, move } of lies) {
    const seen = new Map<number, number>();
    const o = moved(move, [0, 0, 0]);
    for (const i of triangles.get(solid) ?? []) {
      let v = seen.get(i);
      if (v === undefined) {
        v = positions.length / 3;
        seen.set(i, v);
        positions.push(...moved(move, [at!.getX(i), at!.getY(i), at!.getZ(i)]));
        const n = moved(move, [normal!.getX(i), normal!.getY(i), normal!.getZ(i)]);
        normals.push(n[0] - o[0], n[1] - o[1], n[2] - o[2]);
        if (color) colors.push(color.getX(i), color.getY(i), color.getZ(i));
      }
      index.push(v);
      if (index.length % 12288 === 0) yield;
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
  if (color) geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  geometry.setIndex(index);
  geometry.computeBoundingBox();
  return geometry;
}

/** The color most of some solids are, `#rrggbb`. */
export function colorOf(mesh: BuildMesh, solids: readonly number[]): string {
  const area = new Map<string, number>();
  for (const g of mesh.groups) if (g.color && solids.includes(g.body)) area.set(g.color, (area.get(g.color) ?? 0) + g.count);
  return [...area].sort((a, b) => b[1] - a[1])[0]?.[0].slice(0, 7) ?? "#d3d6dc";
}

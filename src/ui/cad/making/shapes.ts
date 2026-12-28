import * as THREE from "three";
import { computeFlexWeights } from "../../../cad/flex";
import type { MakingPlan } from "../../../cad/making/types";
import type { Look } from "../../../cad/mesh/triangles";
import { moved } from "../../../cad/moves";
import type { BuildMesh } from "../mesh";
import type { Work } from "../spread";
import { Band } from "./band";
import type { Body, Move, V3 } from "./director";

/** The build's mesh cut into what moves as one, for the director to move and the scene to draw. */

/** Live pinned-end flexing controller for a `gives_way = True` sub-solid inside a Build it body. */
interface FlexSubMesh {
  /** Rest bounding box `[minX, minY, minZ, maxX, maxY, maxZ]` of the flexible solid in assembled CAD mm. */
  restBox: [number, number, number, number, number, number];
  /** Deform the flexible sub-solid's center by `delta` (mm in assembled CAD coords) while keeping both ends pinned. */
  setDeflect(delta: V3): void;
}

/** A body as it is drawn: its triangles out of the build's own, whose points they share. */
export interface Drawn extends Body {
  geometry: THREE.BufferGeometry;
  bought: boolean;
  look?: Look;
  /** Its program gave it a color; a bought part without one is drawn as bare metal. */
  colored: boolean;
  /** What opens it, where it is a tie or a strap: its geometry is the band's. */
  band?: Band;
  /** Pinned-end flexing deformation for a `gives_way = True` sub-solid inside this body. */
  flex?: FlexSubMesh;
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
  const flexSolids = new Set(plan.flexible ?? []);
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
      const flexHit = solids.length > 1 ? solids.filter((s) => flexSolids.has(s)) : [];
      let geometry: THREE.BufferGeometry;
      let flex: FlexSubMesh | undefined;
      if (flexHit.length > 0 && !closing.has(solids[0]!)) {
        // Clone only this body's vertices into a dedicated BufferGeometry so live flexing never mutates the shared build mesh.
        const posAttr = mesh.geometry.getAttribute("position") as THREE.BufferAttribute;
        const normAttr = mesh.geometry.getAttribute("normal") as THREE.BufferAttribute | undefined;
        const colAttr = mesh.geometry.getAttribute("color") as THREE.BufferAttribute | undefined;
        const flexVerts = new Set<number>();
        for (const fs of flexHit) for (const vi of triangles.get(fs) ?? []) flexVerts.add(vi);
        const remap = new Map<number, number>();
        const unique: number[] = [];
        const localIdx = new Uint32Array(index.length);
        for (let k = 0; k < index.length; k++) {
          const ov = index[k]!;
          let nv = remap.get(ov);
          if (nv === undefined) {
            nv = unique.length;
            remap.set(ov, nv);
            unique.push(ov);
          }
          localIdx[k] = nv;
        }
        const restPos = new Float32Array(unique.length * 3);
        const livePos = new Float32Array(unique.length * 3);
        const norms = normAttr ? new Float32Array(unique.length * 3) : null;
        const cols = colAttr ? new Float32Array(unique.length * 3) : null;
        const flexLocalIdx: number[] = [];
        const restBox: [number, number, number, number, number, number] = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
        for (let i = 0; i < unique.length; i++) {
          const ov = unique[i]!;
          const x = posAttr.getX(ov), y = posAttr.getY(ov), z = posAttr.getZ(ov);
          restPos[i * 3] = livePos[i * 3] = x;
          restPos[i * 3 + 1] = livePos[i * 3 + 1] = y;
          restPos[i * 3 + 2] = livePos[i * 3 + 2] = z;
          if (norms && normAttr) {
            norms[i * 3] = normAttr.getX(ov);
            norms[i * 3 + 1] = normAttr.getY(ov);
            norms[i * 3 + 2] = normAttr.getZ(ov);
          }
          if (cols && colAttr) {
            cols[i * 3] = colAttr.getX(ov);
            cols[i * 3 + 1] = colAttr.getY(ov);
            cols[i * 3 + 2] = colAttr.getZ(ov);
          }
          if (flexVerts.has(ov)) {
            flexLocalIdx.push(i);
            if (x < restBox[0]) restBox[0] = x;
            if (y < restBox[1]) restBox[1] = y;
            if (z < restBox[2]) restBox[2] = z;
            if (x > restBox[3]) restBox[3] = x;
            if (y > restBox[4]) restBox[4] = y;
            if (z > restBox[5]) restBox[5] = z;
          }
        }
        geometry = new THREE.BufferGeometry();
        const posBuf = new THREE.BufferAttribute(livePos, 3);
        geometry.setAttribute("position", posBuf);
        if (norms) geometry.setAttribute("normal", new THREE.BufferAttribute(norms, 3));
        if (cols) geometry.setAttribute("color", new THREE.BufferAttribute(cols, 3));
        geometry.setIndex(new THREE.BufferAttribute(localIdx, 1));
        geometry.boundingSphere = new THREE.Sphere().setFromPoints(points.map((v) => new THREE.Vector3(...v)));

        if (flexLocalIdx.length > 0 && restBox[0] <= restBox[3]) {
          const ext = [restBox[3] - restBox[0], restBox[4] - restBox[1], restBox[5] - restBox[2]];
          const spanIdx = ext[1]! >= ext[0]! && ext[1]! >= ext[2]! ? 1 : ext[0]! >= ext[2]! ? 0 : 2;
          const spanAxis: V3 = spanIdx === 0 ? [1, 0, 0] : spanIdx === 1 ? [0, 1, 0] : [0, 0, 1];
          const center: V3 = [0.5 * (restBox[0] + restBox[3]), 0.5 * (restBox[1] + restBox[4]), 0.5 * (restBox[2] + restBox[5])];
          const halfSpan = Math.max(5, 0.5 * ext[spanIdx]!);
          const subRest = new Float32Array(flexLocalIdx.length * 3);
          for (let k = 0; k < flexLocalIdx.length; k++) {
            const vi = flexLocalIdx[k]! * 3;
            subRest[k * 3] = restPos[vi]!;
            subRest[k * 3 + 1] = restPos[vi + 1]!;
            subRest[k * 3 + 2] = restPos[vi + 2]!;
          }
          const weights = computeFlexWeights(subRest, center, spanAxis, halfSpan, 0.28);
          let lastDx = 0, lastDy = 0, lastDz = 0;
          flex = {
            restBox,
            setDeflect([dx, dy, dz]) {
              if (Math.abs(dx - lastDx) < 1e-3 && Math.abs(dy - lastDy) < 1e-3 && Math.abs(dz - lastDz) < 1e-3) return;
              lastDx = dx; lastDy = dy; lastDz = dz;
              for (let k = 0; k < flexLocalIdx.length; k++) {
                const vi = flexLocalIdx[k]! * 3;
                const w = weights[k]!;
                livePos[vi] = restPos[vi]! + dx * w;
                livePos[vi + 1] = restPos[vi + 1]! + dy * w;
                livePos[vi + 2] = restPos[vi + 2]! + dz * w;
              }
              posBuf.needsUpdate = true;
              geometry.computeVertexNormals();
            },
          };
        }
      } else {
        geometry = new THREE.BufferGeometry();
        for (const name of ["position", "normal", "color"]) {
          const attribute = mesh.geometry.getAttribute(name);
          if (attribute) geometry.setAttribute(name, attribute);
        }
        geometry.setIndex(index);
        // Its own, not that of the whole build whose points it shares.
        geometry.boundingSphere = new THREE.Sphere().setFromPoints(points.map((v) => new THREE.Vector3(...v)));
      }
      const look = mesh.looks?.[solids[0]!];
      const closes = closing.get(solids[0]!), band = closes && new Band(geometry, closes.round, closes.from);
      return [{ piece: p.id, solids, points, geometry: band?.geometry ?? geometry, bought: p.process === "buy", colored: solids.some((s) => !!colors.get(s)), ...(look ? { look } : {}), ...(band ? { band } : {}), ...(flex ? { flex } : {}) }];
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

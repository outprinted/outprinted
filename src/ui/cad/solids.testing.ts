import * as THREE from "three";
import type { FaceGroup } from "./mesh";

/** `solids` as one mesh with a body each, as a build has them. */
export function built(solids: readonly THREE.BufferGeometry[]): { geometry: THREE.BufferGeometry; groups: FaceGroup[]; bodies: Map<number, FaceGroup[]> } {
  const at: number[] = [], index: number[] = [], groups: FaceGroup[] = [];
  solids.forEach((g, body) => {
    const from = at.length / 3, start = index.length;
    at.push(...g.getAttribute("position").array);
    index.push(...(g.getIndex() ? [...g.getIndex()!.array] : Array.from({ length: g.getAttribute("position").count }, (_, i) => i)).map((i) => i + from));
    groups.push({ faceId: `f${body}`, body, start, count: index.length - start, kind: "planar", area: 1, center: [0, 0, 0] });
  });
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(at), 3));
  geometry.setAttribute("color", new THREE.BufferAttribute(new Float32Array(at.length).fill(0.5), 3));
  geometry.setIndex(index);
  geometry.computeVertexNormals();
  return { geometry, groups, bodies: new Map(groups.map((g) => [g.body, [g]])) };
}

/** A block `w` by `d` by `h`, its low corner at `x`, `y`, `z`. */
export const block = (x: number, y: number, z: number, w: number, d: number, h: number): THREE.BufferGeometry => new THREE.BoxGeometry(w, d, h).translate(x + w / 2, y + d / 2, z + h / 2);

/** Several solids that are one body, such as the walls of a box. */
export function joined(...solids: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const { geometry } = built(solids);
  return geometry;
}

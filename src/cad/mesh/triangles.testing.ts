import type { Look, ParsedMesh, Surface } from "./triangles";

/**
 * A mesh's arithmetic as the tests do it, where the engine does it for the
 * app (its core/mesh.hpp): a triangle's tetrahedron with the origin, the box
 * a triangle grows, and several meshes as one, which a test builds its
 * parts of.
 */

/**
 * Signed volume of the tetrahedron triangle t makes with the origin. Summed
 * over a closed mesh, that is its volume, exactly.
 */
function tetVolume(tris: Float32Array, t: number): number {
  const o = t * 9;
  const ax = tris[o], ay = tris[o + 1], az = tris[o + 2];
  const bx = tris[o + 3], by = tris[o + 4], bz = tris[o + 5];
  const cx = tris[o + 6], cy = tris[o + 7], cz = tris[o + 8];
  return (ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)) / 6;
}

/** Add triangle t's tetrahedron to a running volume and volume-weighted centroid (divide by the volume at the end); returns its volume. */
export function addTetrahedron(tris: Float32Array, t: number, into: { volume: number; centroid: number[] }): number {
  const o = t * 9;
  const v = tetVolume(tris, t);
  into.volume += v;
  into.centroid[0] += v * (tris[o] + tris[o + 3] + tris[o + 6]) / 4;
  into.centroid[1] += v * (tris[o + 1] + tris[o + 4] + tris[o + 7]) / 4;
  into.centroid[2] += v * (tris[o + 2] + tris[o + 5] + tris[o + 8]) / 4;
  return v;
}

/** Grow the box from min to max to hold the point at p[o], p[o + 1], p[o + 2]: a corner, t * 9 + k * 3. */
function growPoint(min: number[], max: number[], p: Float32Array, o: number): void {
  for (let a = 0; a < 3; a++) {
    const v = p[o + a];
    if (v < min[a]) min[a] = v;
    if (v > max[a]) max[a] = v;
  }
}

/** Grow the box from min to max to hold triangle t. */
export function growBox(min: number[], max: number[], tris: Float32Array, t: number): void {
  growPoint(min, max, tris, t * 9);
  growPoint(min, max, tris, t * 9 + 3);
  growPoint(min, max, tris, t * 9 + 6);
}

/** Several meshes as one, in order; one mesh is itself, since nothing edits a mesh once it is made. */
export function concatMeshes(meshes: ParsedMesh[]): ParsedMesh {
  if (meshes.length === 1) return meshes[0];
  const count = meshes.reduce((n, m) => n + m.count, 0);
  const tris = new Float32Array(count * 9);
  let at = 0;
  for (const m of meshes) {
    tris.set(m.tris.subarray(0, m.count * 9), at);
    at += m.count * 9;
  }
  // concat, not push(...colors): spread into a call, 200 000 colors overflow the stack.
  const colors = ([] as Array<string | null>).concat(...meshes.map((m) => m.colors.slice(0, m.count)));
  // Faces only where every mesh has them, each mesh's numbered after the one before's.
  if (!meshes.length || !meshes.every((m) => m.faces)) return { tris, count, colors };
  const faces = new Int32Array(count);
  // Surfaces only where every mesh has them, each mesh's after the one before's; looks and materials where any has them, none for a mesh without.
  const surfaces: Array<Surface | null> | undefined = meshes.every((m) => m.surfaces) ? [] : undefined;
  const looks: Array<Look | null> | undefined = meshes.some((m) => m.looks) ? [] : undefined;
  const materials: Array<string | null> | undefined = meshes.some((m) => m.materials) ? [] : undefined;
  let next = 0;
  at = 0;
  for (const m of meshes) {
    let most = -1;
    for (let t = 0; t < m.count; t++) {
      faces[at + t] = m.faces![t] < 0 ? -1 : m.faces![t] + next;
      most = Math.max(most, m.faces![t]);
    }
    if (surfaces) for (let f = 0; f <= most; f++) surfaces.push(m.surfaces![f] ?? null);
    if (looks) for (let f = 0; f <= most; f++) looks.push(m.looks?.[f] ?? null);
    if (materials) for (let f = 0; f <= most; f++) materials.push(m.materials?.[f] ?? null);
    next += most + 1;
    at += m.count;
  }
  return { tris, count, colors, faces, ...(surfaces ? { surfaces } : {}), ...(looks ? { looks } : {}), ...(materials ? { materials } : {}) };
}

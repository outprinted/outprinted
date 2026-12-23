import type { Vec3 } from "../shapes";
import type { Look, ParsedMesh, Surface } from "./triangles";

/**
 * A build's objects read back as they were written (the engine's
 * core/mesh.hpp `objects_of` says the format): what a test reads the
 * objects a build123d run writes beside its STEP with; and meshes
 * written so, which a test hands the box as a build's objects.
 */

const MAGIC = [0x56, 0x58, 0x4f, 0x42];
const VERSION = 1;

/** A solid's volume, center of mass and box as its kernel measured the solid, which the engine reports in place of its triangles'. */
export interface Exact {
  volume: number;
  center: Vec3;
  min: Vec3;
  max: Vec3;
}

/** One object of the head. */
interface Head {
  name: string;
  count: number;
  vertices: number;
  color: string | null;
  aside?: true;
  surfaces?: Array<Surface | null>;
  look?: Look;
  exact?: Exact;
}

const isObjects = (bytes: Uint8Array): boolean => bytes.length >= 12 && MAGIC.every((b, i) => bytes[i] === b);

/**
 * The objects `bytes` hold, as the run wrote them: each its name, its
 * triangles one by one, each one's color and face, its faces' surfaces, a look for each of its faces where it has one,
 * and whether it is held aside. Null where the bytes are not a build's
 * objects (`isObjects`), or not all of them.
 */
export function readObjects(bytes: Uint8Array): Array<{ name: string; mesh: ParsedMesh }> | null {
  if (!isObjects(bytes)) return null;
  // Arrays start where four bytes do: a copy where these do not.
  const b = bytes.byteOffset % 4 ? bytes.slice() : bytes;
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (view.getUint32(4, true) !== VERSION) return null;
  const length = view.getUint32(8, true);
  if (12 + length > b.length) return null;
  const { objects: heads } = JSON.parse(new TextDecoder().decode(b.subarray(12, 12 + length))) as { objects: Head[] };
  let at = b.byteOffset + 12 + length;
  const end = b.byteOffset + b.length;
  const objects: Array<{ name: string; mesh: ParsedMesh }> = [];
  for (const h of heads) {
    if (at + (h.vertices * 3 + h.count * 4) * 4 > end) return null;
    const vertices = new Float32Array(b.buffer, at, h.vertices * 3);
    const corners = new Uint32Array(b.buffer, at + h.vertices * 12, h.count * 3);
    const faces = new Int32Array(b.buffer, at + h.vertices * 12 + h.count * 12, h.count).slice();
    at += (h.vertices * 3 + h.count * 4) * 4;
    const tris = new Float32Array(h.count * 9);
    for (let c = 0; c < h.count * 3; c++) {
      const v = corners[c] * 3;
      tris[c * 3] = vertices[v];
      tris[c * 3 + 1] = vertices[v + 1];
      tris[c * 3 + 2] = vertices[v + 2];
    }
    const faceCount = faces.reduce((most, f) => Math.max(most, f), -1) + 1;
    objects.push({
      name: h.name,
      mesh: {
        tris,
        count: h.count,
        colors: new Array<string | null>(h.count).fill(h.color),
        faces,
        ...(h.surfaces ? { surfaces: h.surfaces } : {}),
        ...(h.look ? { looks: new Array<Look>(faceCount).fill(h.look) } : {}),
        ...(h.aside ? { aside: true as const } : {}),
      },
    });
  }
  return objects;
}

/** Meshes as a build's objects, each its name and mesh, welded as a run writes them: its vertices once each, in the order its triangles first meet them, one color an object, its first triangle's, and each triangle's face, -1 where it says none; and its solid's exact measures where it is given them. */
export function writeObjects(objects: Array<{ name: string; mesh: ParsedMesh; exact?: Exact }>): Uint8Array {
  const heads: Head[] = [];
  const arrays: ArrayBufferView[] = [];
  for (const { name, mesh, exact } of objects) {
    const index = new Map<string, number>();
    const vertices: number[] = [];
    const corners: number[] = [];
    for (let c = 0; c < mesh.count * 3; c++) {
      const at = [mesh.tris[c * 3], mesh.tris[c * 3 + 1], mesh.tris[c * 3 + 2]];
      const key = at.join(" ");
      if (!index.has(key)) {
        index.set(key, index.size);
        vertices.push(...at);
      }
      corners.push(index.get(key)!);
    }
    heads.push({ name, count: mesh.count, vertices: vertices.length / 3, color: mesh.colors[0] ?? null, ...(exact ? { exact } : {}) });
    arrays.push(Float32Array.from(vertices), Uint32Array.from(corners), mesh.faces ? Int32Array.from(mesh.faces) : new Int32Array(mesh.count).fill(-1));
  }
  const text = new TextEncoder().encode(JSON.stringify({ objects: heads }));
  const head = new Uint8Array(Math.ceil(text.length / 4) * 4).fill(0x20);
  head.set(text);
  const out = new Uint8Array(12 + head.length + arrays.reduce((n, a) => n + a.byteLength, 0));
  const view = new DataView(out.buffer);
  out.set(MAGIC);
  view.setUint32(4, VERSION, true);
  view.setUint32(8, head.length, true);
  out.set(head, 12);
  let at = 12 + head.length;
  for (const a of arrays) {
    out.set(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), at);
    at += a.byteLength;
  }
  return out;
}

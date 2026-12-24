import { CORNERS, type Corner, type Vec3 } from "../cad/shapes";

/**
 * The corner a published part's picture is taken from. A desk, a wall or a
 * phone drawn with the part may stand in front of it from the corner the
 * viewport opens at, and the picture is what a shared link shows of it.
 */

/** Pixels a side of the square each corner is looked at in: a part is told from what hides it, not drawn. */
const SIDE = 160;

/** Another corner is taken where it shows this many times what the one before it does: a part turned round for a sliver more would lose the front its author gave it. */
const WORTH = 1.5;

interface Drawn {
  bought: boolean;
  /** Flat xyz of each vertex, mm, as the program has them. */
  points: Float32Array;
  index: Uint32Array;
}

/** The pieces of a part.glb as the engine writes it (engine/exports/glb.cpp): each a node of its own under the one that turns them all to glTF's axes. */
function piecesOf(glb: Uint8Array): Drawn[] {
  const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  const json = view.getUint32(12, true);
  const data = glb.byteOffset + 20 + json + 8;
  const gltf = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + json))) as {
    nodes: Array<{ mesh?: number; extras?: { hardware?: boolean } }>;
    meshes: Array<{ primitives: Array<{ attributes: { POSITION: number }; indices: number }> }>;
    accessors: Array<{ bufferView: number; byteOffset?: number; count: number }>;
    bufferViews: Array<{ byteOffset?: number }>;
  };
  // Copied out: a file read into a larger buffer may start where a float may not.
  const read = (accessor: number, each: number) => {
    const { bufferView, byteOffset = 0, count } = gltf.accessors[accessor]!;
    const at = data + (gltf.bufferViews[bufferView]!.byteOffset ?? 0) + byteOffset;
    return glb.buffer.slice(at, at + count * each * 4) as ArrayBuffer;
  };
  return gltf.nodes.flatMap(({ mesh, extras }) =>
    mesh === undefined
      ? []
      : gltf.meshes[mesh]!.primitives.map((p) => ({ bought: extras?.hardware === true, points: new Float32Array(read(p.attributes.POSITION, 3)), index: new Uint32Array(read(p.indices, 1)) })),
  );
}

/** How many pixels of the printed pieces are seen from a corner, past what is bought. */
function seenFrom(corner: Corner, pieces: readonly Drawn[]): number {
  // The way the engine looks from it (engine/cad/pictures.cpp isometric_from).
  const from: Vec3 = [corner.endsWith("right") ? 1 : -1, corner.startsWith("front") ? -1.2 : 1.2, 0.9];
  const flat = Math.hypot(from[0], from[1]);
  const long = Math.hypot(flat, from[2]);
  const right = [-from[1] / flat, from[0] / flat];
  const screens = pieces.map(({ points }) => {
    const out = new Float32Array(points.length);
    for (let i = 0; i < points.length; i += 3) {
      const [x, y, z] = [points[i]!, points[i + 1]!, points[i + 2]!];
      const outward = (x * from[0] + y * from[1]) / flat;
      out[i] = x * right[0]! + y * right[1]!;
      out[i + 1] = (z * flat - outward * from[2]) / long;
      out[i + 2] = (outward * flat + z * from[2]) / long;
    }
    return out;
  });
  const low = [Infinity, Infinity];
  const high = [-Infinity, -Infinity];
  for (const s of screens)
    for (let i = 0; i < s.length; i++) {
      if (i % 3 === 2) continue;
      low[i % 3] = Math.min(low[i % 3]!, s[i]!);
      high[i % 3] = Math.max(high[i % 3]!, s[i]!);
    }
  const scale = SIDE / Math.max(high[0]! - low[0]!, high[1]! - low[1]!, 1e-6);
  const nearest = new Float32Array(SIDE * SIDE).fill(-Infinity);
  const printed = new Uint8Array(SIDE * SIDE);
  pieces.forEach(({ bought, index }, n) => {
    const s = screens[n]!;
    const at = (corner: number, axis: 0 | 1) => (s[index[corner]! * 3 + axis]! - low[axis]!) * scale - 0.5;
    for (let t = 0; t < index.length; t += 3) {
      const [ax, ay, bx, by, cx, cy] = [at(t, 0), at(t, 1), at(t + 1, 0), at(t + 1, 1), at(t + 2, 0), at(t + 2, 1)];
      const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
      if (Math.abs(area) < 1e-12) continue;
      const [da, db, dc] = [s[index[t]! * 3 + 2]!, s[index[t + 1]! * 3 + 2]!, s[index[t + 2]! * 3 + 2]!];
      for (let y = Math.max(0, Math.ceil(Math.min(ay, by, cy))); y <= Math.min(SIDE - 1, Math.max(ay, by, cy)); y++)
        for (let x = Math.max(0, Math.ceil(Math.min(ax, bx, cx))); x <= Math.min(SIDE - 1, Math.max(ax, bx, cx)); x++) {
          const b = ((x - ax) * (cy - ay) - (y - ay) * (cx - ax)) / area;
          const c = ((bx - ax) * (y - ay) - (by - ay) * (x - ax)) / area;
          if (b < 0 || c < 0 || b + c > 1) continue;
          const depth = da + b * (db - da) + c * (dc - da);
          if (depth <= nearest[y * SIDE + x]!) continue;
          nearest[y * SIDE + x] = depth;
          printed[y * SIDE + x] = bought ? 0 : 1;
        }
    }
  });
  return printed.reduce((sum, p) => sum + p, 0);
}

/** The corner to take the picture of a part.glb from: the viewport's, unless what is drawn with the part hides it there and another shows it. */
export function pictureCorner(glb: Uint8Array): Corner {
  const pieces = piecesOf(glb);
  if (!pieces.some((p) => p.bought)) return CORNERS[0];
  const seen = CORNERS.map((corner) => seenFrom(corner, pieces));
  const most = Math.max(...seen);
  return CORNERS[seen.findIndex((n) => n * WORTH >= most)]!;
}

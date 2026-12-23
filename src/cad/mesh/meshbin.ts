import { BARE, colorLight, type Surface } from "./triangles";
import { MESH_FORMAT, type MeshPayload } from "../shapes";

/**
 * Binary mesh decoder (`readMesh`) and header splicer (`withFields`) for the
 * LEB128/zigzag-encoded viewport mesh format written by `engine/cad/viewport.cpp`.
 * Stores coordinates in micrometres and reconstructs area-weighted vertex
 * normals, face group metadata, and linear vertex colors on read.
 */

/** A position's step: a micrometre. */
const STEPS_PER_MM = 1000;
const TEXT_DECODER = new TextDecoder();
const TEXT_ENCODER = new TextEncoder();

/**
 * A mesh's bytes read back: the mesh as the page draws, picks and measures
 * it, and the rest of its header — what the box wrote and the fields the
 * route added. A mesh of another format is refused, not misread.
 */
export function readMesh(bytes: Uint8Array): { mesh: MeshPayload; header: Record<string, any> } {
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true);
  const header = JSON.parse(TEXT_DECODER.decode(bytes.subarray(4, 4 + length)));
  if (header.format !== MESH_FORMAT) throw new Error(`the mesh is in format ${header.format ?? 1} and this page reads format ${MESH_FORMAT}: reload the page`);
  const { vertices, triangles, groups: groupCount, lines: lineCount, chains } = header.counts as Record<string, number>;
  const palette = header.colors as string[];
  const r = new Reader(bytes, 4 + length);

  const back = new Uint32Array(vertices);
  for (let v = 0; v < vertices; v++) back[v] = r.unsigned();
  const positions = new Float32Array(vertices * 3);
  // The vertex each point was first met at.
  const firstAt = new Uint32Array(vertices);
  let met = 0, x = 0, y = 0, z = 0;
  for (let v = 0; v < vertices; v++) {
    if (back[v]) {
      const src = firstAt[met - back[v]] * 3;
      const dst = v * 3;
      positions[dst] = positions[src];
      positions[dst + 1] = positions[src + 1];
      positions[dst + 2] = positions[src + 2];
      continue;
    }
    x += r.signed();
    y += r.signed();
    z += r.signed();
    positions[v * 3] = x / STEPS_PER_MM;
    positions[v * 3 + 1] = y / STEPS_PER_MM;
    positions[v * 3 + 2] = z / STEPS_PER_MM;
    firstAt[met++] = v;
  }

  const index = new Uint32Array(triangles * 3);
  for (let i = 0, next = 0; i < index.length; i++) {
    index[i] = next - r.unsigned();
    if (index[i] === next) next++;
  }

  const groups: MeshPayload["groups"] = [];
  let start = 0, body = 0;
  for (let i = 0; i < groupCount; i++) {
    const count = r.unsigned() * 3;
    body += r.signed();
    const flags = r.unsigned();
    const color = palette[Math.floor(flags / 2) - 1];
    groups.push({ body, faceId: "", start, count, kind: flags % 2 ? "planar" : "other", area: 0, center: [0, 0, 0], ...(color ? { color } : {}) });
    start += count;
  }
  for (const [i, surface] of (header.surfaces ?? []) as Array<[number, Surface]>) if (groups[i]) groups[i].surface = surface;

  const lines = new Uint32Array(lineCount * 2);
  for (let i = 0, first = 0; i < lines.length; i += 2) {
    lines[i] = first += r.signed();
    lines[i + 1] = first + r.signed();
  }
  const starts = new Uint32Array(chains + 1);
  const closed = new Uint8Array(chains);
  for (let c = 0; c < chains; c++) {
    const n = r.unsigned();
    starts[c + 1] = starts[c] + Math.floor(n / 2);
    closed[c] = n % 2;
  }
  if (r.at !== bytes.length) throw new Error(`the mesh is ${bytes.length} bytes, and its counts say ${r.at}`);

  const normals = facesOf(positions, index, groups);
  let colors: Float32Array | undefined;
  if (palette.length) {
    colors = new Float32Array(vertices * 3);
    const rgbCache = new Map<string, [number, number, number]>();
    for (const g of groups) {
      let rgb: [number, number, number];
      if (!g.color) {
        rgb = BARE;
      } else {
        let cached = rgbCache.get(g.color);
        if (!cached) {
          cached = colorLight(g.color);
          rgbCache.set(g.color, cached);
        }
        rgb = cached;
      }
      const r = rgb[0], gg = rgb[1], b = rgb[2];
      for (let i = g.start, end = g.start + g.count; i < end; i++) {
        const o = index[i] * 3;
        colors[o] = r;
        colors[o + 1] = gg;
        colors[o + 2] = b;
      }
    }
  }
  return { mesh: { positions, normals, index, groups, colors, edges: { lines, starts, closed } }, header };
}

/**
 * Each vertex's normal, and each face group's area, center and name, from
 * its triangles: a triangle counts by its area, as its cross product's
 * length is twice it. A vertex is one face group's, so its normal is that
 * group's surface there. A vertex of no triangle but degenerate ones has
 * none.
 */
function facesOf(positions: Float32Array, index: Uint32Array, groups: MeshPayload["groups"]): Float32Array {
  const sum = new Float64Array(positions.length);
  groups.forEach((g, i) => {
    let twice = 0, cx = 0, cy = 0, cz = 0;
    for (let k = g.start; k < g.start + g.count; k += 3) {
      const a = index[k] * 3, b = index[k + 1] * 3, c = index[k + 2] * 3;
      const ux = positions[b] - positions[a], uy = positions[b + 1] - positions[a + 1], uz = positions[b + 2] - positions[a + 2];
      const vx = positions[c] - positions[a], vy = positions[c + 1] - positions[a + 1], vz = positions[c + 2] - positions[a + 2];
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      sum[a] += nx; sum[a + 1] += ny; sum[a + 2] += nz;
      sum[b] += nx; sum[b + 1] += ny; sum[b + 2] += nz;
      sum[c] += nx; sum[c + 1] += ny; sum[c + 2] += nz;
      const w = Math.sqrt(nx * nx + ny * ny + nz * nz);
      twice += w;
      cx += ((positions[a] + positions[b] + positions[c]) * w) / 3;
      cy += ((positions[a + 1] + positions[b + 1] + positions[c + 1]) * w) / 3;
      cz += ((positions[a + 2] + positions[b + 2] + positions[c + 2]) * w) / 3;
    }
    g.area = twice / 2;
    g.center = [cx / (twice || 1), cy / (twice || 1), cz / (twice || 1)];
    g.faceId = `m${i}@${g.center.map((c) => c.toFixed(1)).join(",")}`;
  });
  const normals = new Float32Array(positions.length);
  for (let o = 0; o < sum.length; o += 3) {
    const sx = sum[o], sy = sum[o + 1], sz = sum[o + 2];
    const l = Math.sqrt(sx * sx + sy * sy + sz * sz) || 1;
    normals[o] = sx / l;
    normals[o + 1] = sy / l;
    normals[o + 2] = sz / l;
  }
  return normals;
}

class Reader {
  private readonly bytes: Uint8Array;
  public at: number;
  constructor(bytes: Uint8Array, at: number) {
    this.bytes = bytes;
    this.at = at;
  }
  unsigned(): number {
    let x = 0, scale = 1, c: number;
    do {
      c = this.bytes[this.at++];
      x += (c & 127) * scale;
      scale *= 128;
    } while (c & 128);
    return x;
  }
  signed(): number {
    const u = this.unsigned();
    return u % 2 ? -(u + 1) / 2 : u / 2;
  }
}

/** A header's JSON object, as it is read whatever space it is written with; none for anything else. */
function headerOf(bytes: Uint8Array): Record<string, unknown> | undefined {
  try {
    const header: unknown = JSON.parse(TEXT_DECODER.decode(bytes));
    return header && typeof header === "object" && !Array.isArray(header) ? (header as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A stored mesh as it streams, with `fields` added to its header: the
 * header's JSON object read and written again with them, its length said
 * again, and the numbers after it passed on as they come.
 */
export function withFields(stored: ReadableStream<Uint8Array>, fields: Record<string, unknown>): ReadableStream<Uint8Array> {
  const reader = stored.getReader();
  const held: Uint8Array[] = [];
  let length = 0;
  let headed = false;
  return new ReadableStream<Uint8Array>({
    async pull(out) {
      if (headed) {
        const next = await reader.read();
        if (next.done) out.close();
        else out.enqueue(next.value);
        return;
      }
      // Read until the header is in, then send it with the fields and what came after it.
      let size = Infinity;
      for (;;) {
        if (size === Infinity && length >= 4) {
          const start = joined(held, length);
          held.splice(0, held.length, start);
          size = new DataView(start.buffer, start.byteOffset, 4).getUint32(0, true);
        }
        if (length >= 4 + size) {
          const all = joined(held, length);
          const was = headerOf(all.subarray(4, 4 + size));
          if (!was) return out.error(new Error("a stored mesh's header is not a JSON object"));
          const header = TEXT_ENCODER.encode(JSON.stringify({ ...was, ...fields }));
          const prefix = new Uint8Array(4);
          new DataView(prefix.buffer).setUint32(0, header.length, true);
          headed = true;
          out.enqueue(prefix);
          out.enqueue(header);
          if (length > 4 + size) out.enqueue(all.subarray(4 + size));
          held.length = 0;
          return;
        }
        const next = await reader.read();
        if (next.done) return out.error(new Error("a stored mesh ends inside its header"));
        held.push(next.value);
        length += next.value.length;
      }
    },
    cancel(why) {
      return reader.cancel(why);
    },
  });
}

/** Pieces as one array of `length` bytes. */
function joined(pieces: Uint8Array[], length: number): Uint8Array {
  if (pieces.length === 1) return pieces[0];
  const out = new Uint8Array(length);
  let at = 0;
  for (const p of pieces) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

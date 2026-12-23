import { BARE, type ParsedMesh } from "./triangles";
import { concatMeshes } from "./triangles.testing";
import { describe, expect, it } from "vitest";
import { MESH_FORMAT } from "../shared";
import type { Vec3 } from "../shapes";
import { readMesh, withFields } from "./meshbin";
import { box, boxFaces, mesh } from "./mesh.testing";
import { cadJob } from "../jobs.testing";

/**
 * A closed cylinder of `n` facets about the z axis, standing on z = 0, its
 * facets cut corner to corner one way and the next the other, so each
 * vertex of its side has as much of the facet on its left as on its right.
 */
function cylinder(r: number, h: number, n: number): Vec3[][] {
  const at = (i: number, z: number): Vec3 => [r * Math.cos((2 * Math.PI * i) / n), r * Math.sin((2 * Math.PI * i) / n), z];
  return Array.from({ length: n }, (_, i) => [
    ...(i % 2
      ? [[at(i, 0), at(i + 1, 0), at(i, h)], [at(i + 1, 0), at(i + 1, h), at(i, h)]]
      : [[at(i, 0), at(i + 1, 0), at(i + 1, h)], [at(i, 0), at(i + 1, h), at(i, h)]]),
    [[0, 0, 0], at(i + 1, 0), at(i, 0)],
    [[0, 0, h], at(i, h), at(i + 1, h)],
  ] as Vec3[][]).flat();
}

/**
 * A red box of round numbers, a bare one where no coordinate is a whole
 * micrometre, and a cylinder of 48 facets: flat faces, a smooth side, two
 * colors, three bodies.
 */
const parts = concatMeshes([box([0, 0, 0], [10, 20, 30], "#ff0000"), box([100.00037, 0.12345, -7.7777], [130.5, 15.25, 3.3]), mesh(cylinder(20, 50, 48).map((f) => f.map(([x, y, z]) => [x - 60, y, z] as Vec3)))]);

describe("the mesh the page is sent", async () => {
  const { mesh: read, header } = readMesh(await cadJob("meshBytes", parts));
  const vertices = read.positions.length / 3;
  const at = (p: ArrayLike<number>, v: number): Vec3 => [p[v * 3], p[v * 3 + 1], p[v * 3 + 2]];
  /** A point by its micrometres. */
  const key = (p: Vec3) => p.map((c) => Math.round(c * 1000)).join(",");

  it("reads back the triangles, each corner within half a micrometre, and a point groups share in one place", () => {
    expect(header.format).toBe(MESH_FORMAT);
    expect(read.index.length / 3).toBe(parts.count);
    const corners = new Map<string, Vec3>();
    for (let k = 0; k < parts.count * 3; k++) corners.set(key(at(parts.tris, k)), at(parts.tris, k));
    let worst = 0;
    for (let v = 0; v < vertices; v++) {
      const was = corners.get(key(at(read.positions, v)));
      expect(was).toBeDefined();
      for (let a = 0; a < 3; a++) worst = Math.max(worst, Math.abs(read.positions[v * 3 + a] - was![a]));
    }
    // Half a micrometre, and what float32 rounds at 130 mm.
    expect(worst).toBeLessThanOrEqual(0.0005 + 1e-5);
    // Round numbers come back as they were.
    expect(at(read.positions, read.index[0])).toEqual(at(parts.tris, 0));
    // Where face groups meet, their vertices are at one point: no crack opens between faces.
    const first = new Map<string, Vec3>();
    for (let v = 0; v < vertices; v++) {
      const p = at(read.positions, v), seen = first.get(key(p));
      if (seen) expect(p).toEqual(seen);
      else first.set(key(p), p);
    }
    expect(first.size).toBeLessThan(vertices);
  });

  it("keeps the face groups, their colors and the feature lines, and makes each group's area and center", () => {
    // Each box's six sides, and the cylinder's two ends and its side.
    expect(read.groups).toHaveLength(15);
    expect(read.groups.filter((g) => g.color === "#ff0000")).toHaveLength(6);
    expect(new Set(read.groups.map((g) => g.faceId)).size).toBe(read.groups.length);
    // The red box's top: 10 × 20 at z = 30.
    const top = read.groups.find((g) => g.color === "#ff0000" && Math.abs(g.center[2] - 30) < 1e-9)!;
    expect(top.area).toBeCloseTo(200, 9);
    expect(top.center.map((c) => +c.toFixed(6))).toEqual([5, 10, 30]);
    expect(top.kind).toBe("planar");
    // The cylinder's side is one smooth face.
    expect(read.groups.filter((g) => g.kind === "other")).toHaveLength(1);
    // Each box's twelve edges a line each, and the cylinder's two rims, closed, of a line a facet.
    const chains = Array.from({ length: read.edges.closed.length }, (_, c) => [read.edges.starts[c + 1] - read.edges.starts[c], read.edges.closed[c]]);
    expect(chains.filter(([n, closed]) => n === 1 && !closed)).toHaveLength(24);
    expect(chains.filter(([n, closed]) => n === 48 && closed)).toHaveLength(2);
    expect(chains).toHaveLength(26);
    // Each vertex is its face's color, and the bare ones the bare material's.
    for (const g of read.groups) for (let i = g.start; i < g.start + g.count; i++) expect(Array.from(at(read.colors!, read.index[i]))).toEqual(g.color ? [1, 0, 0] : BARE.map(Math.fround));
  });

  it("shades a flat face flat and a smooth side round", () => {
    const side = read.groups.find((g) => g.kind === "other")!;
    for (let i = side.start; i < side.start + side.count; i++) {
      const v = read.index[i];
      const [x, y] = at(read.positions, v);
      const out: Vec3 = [(x + 60) / 20, y / 20, 0];
      // Straight out from the axis, where a facet's own normal is 3.75° off: to 0.03°, as half a micrometre tilts a facet 2.6 mm wide.
      at(read.normals, v).forEach((n, a) => expect(n).toBeCloseTo(out[a], 3));
    }
    const top = read.groups.find((g) => g.color === "#ff0000" && Math.abs(g.center[2] - 30) < 1e-9)!;
    for (let i = top.start; i < top.start + top.count; i++) expect(at(read.normals, read.index[i])).toEqual([0, 0, 1]);
  });

  it("refuses a mesh of another format, saying so", () => {
    // A mesh as the page was sent it before format 2: a header with no format, then floats.
    const header = new TextEncoder().encode(JSON.stringify({ counts: { positions: 0, normals: 0, index: 0, colors: 0, lines: 0, chains: 0 }, groups: [] }));
    const old = new Uint8Array(4 + header.length + 4);
    new DataView(old.buffer).setUint32(0, header.length, true);
    old.set(header, 4);
    expect(() => readMesh(old)).toThrow(`the mesh is in format 1 and this page reads format ${MESH_FORMAT}: reload the page`);
  });
});

describe("the groups of a mesh of solids that have faces", () => {
  /** The page's mesh of a render's triangles, and of an exact build's solids, each solid a body. */
  const groups = async (m: ParsedMesh) => readMesh(await cadJob("meshBytes", m)).mesh.groups.length;
  const solids = async (...objects: ParsedMesh[]) => readMesh(await cadJob("exactMesh", objects)).mesh;

  it("are its solids' faces, a flat face split in two staying two, where a mesh without them makes one group of it", async () => {
    // A square of two triangles, as one face and as two.
    const square = mesh([[[0, 0, 0], [10, 0, 0], [10, 10, 0]], [[0, 0, 0], [10, 10, 0], [0, 10, 0]]]);
    expect(await groups(square)).toBe(1);
    expect(await groups({ ...square, faces: Int32Array.from([0, 1]) })).toBe(2);
    expect(await groups({ ...square, faces: Int32Array.from([3, 3]) })).toBe(1);
  });

  // Two cubes side by side, each a solid of six faces, two triangles a face, the second the first mirrored across x = 10: there the two are cut alike, four triangles to each edge.
  const faces = Int32Array.from({ length: 12 }, (_, t) => t >> 1);
  const mirrored = boxFaces([0, 0, 0], [10, 10, 10]).map(([a, b, c]) => [c, b, a].map(([x, y, z]) => [20 - x, y, z] as Vec3));
  const both = [{ ...box([0, 0, 0], [10, 10, 10]), faces }, { ...mesh(mirrored), faces }];

  it("are each solid's faces where two solids' faces lie on one another, cut alike, as a cap's on its ball or an inlay's in its pocket", async () => {
    expect((await solids(...both)).groups.length).toBe(12);
  });

  it("draw a line round where the two meet, not across it: the triangles of a seam inside the part are no feature line", async () => {
    const { edges, positions } = await solids(...both);
    // Each cube's twelve edges, the four round the face they share once, and no diagonal of that face.
    expect(edges.lines.length / 2).toBe(20);
    const at = (v: number) => [0, 1, 2].map((k) => positions[v * 3 + k]);
    const diagonal = (p: number[], q: number[]) => p[0] === 10 && q[0] === 10 && p[1] !== q[1] && p[2] !== q[2];
    for (let i = 0; i < edges.lines.length; i += 2) expect(diagonal(at(edges.lines[i]), at(edges.lines[i + 1]))).toBe(false);
  });
});

describe("a stored mesh sent with the route's fields", () => {
  const stored = (header: string, rest: number[]) => {
    const head = new TextEncoder().encode(header);
    const out = new Uint8Array(4 + head.length + rest.length);
    new DataView(out.buffer).setUint32(0, head.length, true);
    out.set(head, 4);
    out.set(rest, 4 + head.length);
    return out;
  };
  /** Sent as the store streams it, a few bytes at a time, so the header comes in pieces. */
  const sent = async (bytes: Uint8Array, fields: Record<string, unknown>) => {
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < bytes.length; i += 5) c.enqueue(bytes.slice(i, i + 5));
        c.close();
      },
    });
    return new Uint8Array(await new Response(withFields(stream, fields)).arrayBuffer());
  };

  it("has them in its header however its JSON is spaced, and the numbers after it as they were", async () => {
    const bytes = await sent(stored('{"format": 2, "colors": ["#ff0000"]}  \n', [7, 8, 9]), { key: "k" });
    const length = new DataView(bytes.buffer).getUint32(0, true);
    expect(JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + length)))).toEqual({ format: 2, colors: ["#ff0000"], key: "k" });
    expect([...bytes.subarray(4 + length)]).toEqual([7, 8, 9]);
  });

  it("is refused where its header is no JSON object", async () => {
    await expect(sent(stored("[1, 2]", []), { key: "k" })).rejects.toThrow(/not a JSON object/);
  });
});

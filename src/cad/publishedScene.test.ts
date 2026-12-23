import { describe, expect, it } from "vitest";
import { MESH_FORMAT } from "./shapes";
import { isMeshBinary, readPublishedScene } from "./publishedScene";

function makeMeshHeader(counts: Record<string, number>, bodyBytes: number, format = MESH_FORMAT): Uint8Array {
  const header = new TextEncoder().encode(JSON.stringify({ format, counts, colors: [] }));
  const out = new Uint8Array(4 + header.length + bodyBytes);
  new DataView(out.buffer).setUint32(0, header.length, true);
  out.set(header, 4);
  return out;
}

describe("native viewport mesh and scene metadata", () => {
  it("validates binary viewport mesh headers and rejects count-inflation DoS payloads", () => {
    const counts = { vertices: 8, triangles: 12, groups: 6, lines: 12, chains: 12 };
    const minBody = 8 + 36 + 18 + 24 + 12;
    expect(isMeshBinary(makeMeshHeader(counts, minBody))).toBe(true);
    // Body shorter than minimum 1 byte per encoded count is refused.
    expect(isMeshBinary(makeMeshHeader(counts, minBody - 1))).toBe(false);
    // Tiny file declaring huge vertex count is refused before readMesh can allocate.
    expect(isMeshBinary(makeMeshHeader({ vertices: 300_000_000, triangles: 0, groups: 0, lines: 0, chains: 0 }, 16))).toBe(false);
    expect(isMeshBinary(Uint8Array.from([1, 2, 3, 4]))).toBe(false);
    expect(isMeshBinary(makeMeshHeader({ vertices: 0, triangles: 0, groups: 0, lines: 0, chains: 0 }, 0, MESH_FORMAT + 1))).toBe(false);
  });

  it("validates scene.json", () => {
    const scene = {
      format: 1,
      hasHardware: true,
      parts: [{ id: "printed:body", name: "body", kind: "printed", count: 1, bodies: [0], solidNames: ["body"] }],
      motions: [{ name: "spin", from: 0, to: 360, about: "Spin", loops: true, hardwareOnly: true }],
    };
    expect(readPublishedScene(JSON.stringify(scene))).toEqual(scene);
    expect(readPublishedScene(JSON.stringify({ format: 2 }))).toBeUndefined();
    expect(readPublishedScene(JSON.stringify({ format: 1, parts: [{ id: "" }] }))).toBeUndefined();
    expect(readPublishedScene("not json")).toBeUndefined();
  });
});

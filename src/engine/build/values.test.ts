import { describe, expect, it } from "vitest";
import { decode, encode } from "./values";

/**
 * Values as bytes on the box's wire (values.ts): what a geometry job is
 * handed and makes comes back as it went, each typed array as its own kind
 * with its own bytes, whatever view of a larger buffer it was sent as.
 */
describe("values as bytes", () => {
  it("come back as they went: a mesh's typed arrays, plain objects and the numbers JSON has no word for", () => {
    const backing = new Float32Array([9, 1.5, -2.25, 3, 9]);
    const value = {
      mesh: { positions: backing.subarray(1, 4), indices: new Uint32Array([0, 1, 2]), colors: new Uint8Array([255, 0, 7]) },
      pieces: { lid: { volume: 1.25, faces: new Int32Array([-1, 4]) } },
      odd: [NaN, Infinity, -Infinity, -0, undefined, null],
      raw: new Uint8Array([1, 2, 3]).buffer,
      text: "a\u0000b",
    };
    // As the wire hands them over: a Buffer of the whole answer, whose slices share its memory.
    const back = decode(Buffer.concat([Buffer.from(encode(value))])) as typeof value;
    expect(back).toEqual(value);
    expect(back.mesh.positions).toBeInstanceOf(Float32Array);
    expect([...back.mesh.positions]).toEqual([1.5, -2.25, 3]);
    expect(back.pieces.lid.faces).toBeInstanceOf(Int32Array);
    expect(Object.is(back.odd[3], -0)).toBe(true);
    // Each holds its own bytes and no more: not the whole answer once for every file a map of them holds.
    expect(back.mesh.colors.buffer.byteLength).toBe(3);
  });

  it("refuses what the engine reads none of, where it would cross as something else", () => {
    for (const v of [new Map([["lid", 1]]), new Set([1]), new Date(0), 10n]) expect(() => encode({ v })).toThrow(/cannot be sent/);
  });
});

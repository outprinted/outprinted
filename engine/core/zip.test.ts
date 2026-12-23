import { createHash, randomBytes } from "node:crypto";
import { crc32, deflateRawSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ParsedMesh } from "../../src/cad/mesh/triangles";
import { zip } from "@platform/shared/zip.ts";
import { unzip } from "../../src/shared/unzip.testing";
import { type Engine, startEngine } from "../../src/engine/build/engine";
import { ROOT } from "../../src/shared/env";

/**
 * The engine's zips and 3MFs (core/zip.hpp, core/threemf.hpp), exercised
 * through the compiled-in `standin.*` test jobs (`--testing`). A zip reads back
 * by the platform's inflate, every file as it was given, on data of each
 * kind — none, a byte, a long run, text, bytes that do not compress, a
 * mesh's floats —, deflated to a little of what repeats and to hardly more
 * than what does not; each local header says what the directory says of
 * its file, its checksum, sizes, date and name, a name that is not ASCII
 * flagged UTF-8; and the same files at the same time are the same bytes
 * again. A zip of another's making reads back too: stored, deflated and
 * zip64, zip64's field holding what is too large for its own alone; one
 * whose places or sizes lie is refused before any of it is inflated, and
 * one whose file is not the bytes its CRC-32 says as it is read. A 3MF is
 * its package's three files, its model pinned, and is read inflating only
 * what its reader reads.
 */

/** One moment for both: a zip says when each file was written, to two seconds. */
const MTIME = Date.parse("2026-11-12T10:00:00Z");

let engine: Engine;
beforeAll(async () => {
  engine = await startEngine(ROOT, { testing: true });
});
afterAll(() => engine?.end());

const job = async (name: string, ...args: unknown[]) => (await engine.compute(`standin.${name}`, args)).result;
/** The start of a file's SHA-256, as each pinned here is. */
const sha = (bytes: unknown) => createHash("sha256").update(bytes as Uint8Array).digest("hex").slice(0, 16);
const utf8 = (s: string) => new TextEncoder().encode(s);

/** Text like a 3MF's model, `n` bytes of it: vertices of numbers that repeat in part. */
const text = (n: number) => Array.from({ length: Math.ceil(n / 40) }, (_, i) => `<vertex x="${(i * 0.37) % 50}" y="${i % 17}" z="1.5"/>`).join("").slice(0, n);

/** What a zip's directory says of each file, each local header held to say the same: its name, whether it is flagged UTF-8, its checksum, its sizes, and its date (ms, local time). */
function entries(zip: Uint8Array) {
  const v = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const end = zip.length - 22;
  expect(v.getUint32(end, true)).toBe(0x06054b50);
  const out: Array<{ name: string; utf8: boolean; crc: number; packed: number; size: number; at: number }> = [];
  for (let k = 0, o = v.getUint32(end + 16, true); k < v.getUint16(end + 10, true); k++) {
    expect(v.getUint32(o, true)).toBe(0x02014b50);
    const length = v.getUint16(o + 28, true), local = v.getUint32(o + 42, true);
    // The local header, from the version it needs to its name's length and its name, is the directory's.
    expect(v.getUint32(local, true)).toBe(0x04034b50);
    expect(zip.subarray(local + 4, local + 28)).toEqual(zip.subarray(o + 6, o + 30));
    expect(zip.subarray(local + 30, local + 30 + length)).toEqual(zip.subarray(o + 46, o + 46 + length));
    const dos = v.getUint32(o + 12, true);
    const at = new Date(1980 + (dos >>> 25), ((dos >> 21) & 15) - 1, (dos >> 16) & 31, (dos >> 11) & 31, (dos >> 5) & 63, (dos & 31) * 2).getTime();
    out.push({ name: new TextDecoder().decode(zip.subarray(o + 46, o + 46 + length)), utf8: (v.getUint16(o + 8, true) & 0x800) !== 0, crc: v.getUint32(o + 16, true), packed: v.getUint32(o + 20, true), size: v.getUint32(o + 24, true), at });
    o += 46 + length + v.getUint16(o + 30, true) + v.getUint16(o + 32, true);
  }
  return out;
}

describe("a zip the engine writes", () => {
  // Each with the most its file may take deflated.
  it.each([
    ["nothing", new Uint8Array(0), 8],
    ["one byte", Uint8Array.of(65), 8],
    ["a run of one byte, its longest matches", new Uint8Array(400_000), 4_000],
    ["a line of text", utf8(text(100)), 93],
    ["text past a block's symbols", utf8(text(600_000)), 120_000],
    ["bytes that do not compress", new Uint8Array(randomBytes(100_000)), 100_100],
    ["floats of a mesh", new Uint8Array(Float32Array.from({ length: 30_000 }, (_, i) => Math.sin(i) * 40).buffer), 120_000],
  ] as const)("reads back, deflated, its headers saying each file's checksum, sizes, date and name, and is the same bytes again: %s", async (_, data, most) => {
    const files = [{ name: "a.bin", data }, { name: "folder/b.txt", data: utf8("short") }];
    const made = (await job("zip", files, MTIME)) as Uint8Array;
    expect([...(await unzip(made))]).toEqual(files.map((f) => [f.name, f.data]));
    const said = entries(made);
    expect(said).toEqual(files.map((f) => ({ name: f.name, utf8: false, crc: crc32(f.data), packed: expect.any(Number), size: f.data.length, at: MTIME })));
    expect(said[0].packed).toBeLessThanOrEqual(most);
    expect(await job("zip", files, MTIME)).toEqual(made);
  });

  it("flags a name that is not ASCII as UTF-8, and dates each file now where it is given no time", async () => {
    const before = Date.now();
    const made = (await job("zip", [{ name: "plätte/ö.txt", data: utf8("ä") }, { name: "plain.txt", data: utf8("a") }])) as Uint8Array;
    const said = entries(made);
    expect(said.map((e) => [e.name, e.utf8])).toEqual([["plätte/ö.txt", true], ["plain.txt", false]]);
    // Within a minute: a zip dates in steps of 2 s, a machine's clock may be set back while the job runs, and a date left out or of another time zone is further off.
    for (const { at } of said) expect(Math.abs(at - before)).toBeLessThan(60_000);
  });

  it("is read back in its order, stored files and deflated ones, a zip64's too, a name met again its last bytes in its first place", async () => {
    const bytes = new Uint8Array(randomBytes(500));
    const deflated = await zip([{ name: "a.txt", data: text(20_000) }, { name: "b.bin", data: bytes }, { name: "a.txt", data: "again" }]);
    expect(await job("unzip", deflated)).toEqual([
      { name: "a.txt", data: utf8("again") },
      { name: "b.bin", data: bytes },
    ]);
    // A file stored, its name flagged UTF-8.
    const stored = Buffer.from("UEsDBBQAAAgAALCYbF2DFtyMAQAAAAEAAAAGAAAAw7YudHh0eFBLAQIUABQAAAgAALCYbF2DFtyMAQAAAAEAAAAGAAAAAAAAAAAAAAAAAAAAAADDti50eHRQSwUGAAAAAAEAAQA0AAAAJQAAAAAA", "base64");
    expect(await job("unzip", new Uint8Array(stored))).toEqual([{ name: "ö.txt", data: utf8("x") }]);
    // Where its directory's place, and a file's sizes and place, are in zip64's records, as lib3mf writes a 3MF.
    expect(await job("unzip", zip64("3D/3dmodel.model", utf8("<model/>")))).toEqual([{ name: "3D/3dmodel.model", data: utf8("<model/>") }]);
    await expect(job("unzip", utf8("no zip at all, though long enough to be one"))).rejects.toThrow(/no zip/);
  });

  it("reads a zip of 65,535 files, as many as one without zip64 holds, as one without zip64", async () => {
    const files = Array.from({ length: 65_535 }, (_, i) => ({ name: `f${i}`, data: utf8(String(i)) }));
    const read = (await job("unzip", await job("zip", files, MTIME))) as Array<{ name: string }>;
    expect(read.length).toBe(65_535);
    expect(read.at(-1)).toEqual({ name: "f65534", data: utf8("65534") });
  });

  it("holds each file's place and sizes to the archive's bytes before inflating any: one saying it holds more than deflate makes of them, names for one file past 2 GiB between them, a zip64 size wrapping its place back into the archive", async () => {
    // Bytes of a few words that said 4 GB were given 4 GB before they were inflated.
    await expect(job("unzip", archive([{ names: ["a.txt"], data: new Uint8Array(deflateRawSync("a few words")), size: 0xfffffff0 }]))).rejects.toThrow(/a\.txt says it holds more than its bytes inflate to/);
    // Three names for one file of 1 MiB, each as large as deflate could make of it: refused unread, not inflated three times.
    await expect(job("unzip", archive([{ names: ["a.bin", "b.bin", "c.bin"], data: new Uint8Array(1 << 20), size: 2 ** 30 }]))).rejects.toThrow(/inflate to more than 2 GiB/);
    await expect(job("unzip", zip64("3D/3dmodel.model", utf8("<model/>"), { packed: 2n ** 64n - 45n }))).rejects.toThrow(/ends early/);
  });

  it("reads zip64's field for what is too large for its own field alone, in zip64's order, after the extra field's other blocks, with or without zip64's end record", async () => {
    const data = utf8("<model/>");
    const read = [{ name: "a.model", data }];
    for (const in64 of [["local"], ["size"], ["packed"], ["packed", "local"], ["size", "local"]] as const) {
      expect(await job("unzip", zip64("a.model", data, { in64 }))).toEqual(read);
      expect(await job("unzip", zip64("a.model", data, { in64, end64: false }))).toEqual(read);
    }
    // An extended timestamp's block, five bytes, first.
    expect(await job("unzip", zip64("a.model", data, { before: Uint8Array.of(0x55, 0x54, 5, 0, 1, 0, 0, 0, 0) }))).toEqual(read);
  });

  it("refuses a zip64 field that is not there or is cut short, searching no further than the file's extra field", async () => {
    const data = utf8("<model/>");
    // A timestamp's block alone, past which is zip64's end record, not the file's.
    await expect(job("unzip", zip64("a.model", data, { extra: Uint8Array.of(0x55, 0x54, 5, 0, 1, 0, 0, 0, 0) }))).rejects.toThrow(/in no zip64 field/);
    // A block saying it is longer than the extra field.
    await expect(job("unzip", zip64("a.model", data, { extra: Uint8Array.of(1, 0, 24, 0, 8, 0, 0, 0, 0, 0, 0, 0) }))).rejects.toThrow(/in no zip64 field/);
    // Eight bytes, where three fields are too large for their own.
    await expect(job("unzip", zip64("a.model", data, { extra: Uint8Array.of(1, 0, 8, 0, 8, 0, 0, 0, 0, 0, 0, 0) }))).rejects.toThrow(/cut short/);
  });

  it("refuses a file that is not the bytes its CRC-32 says, stored, deflated or zip64's", async () => {
    const words = utf8("a few words");
    await expect(job("unzip", archive([{ names: ["a.txt"], data: words, size: words.length, stored: true, crc: crc32(words) ^ 1 }]))).rejects.toThrow(/a\.txt is not the bytes its CRC-32 says/);
    await expect(job("unzip", archive([{ names: ["b.txt"], data: new Uint8Array(deflateRawSync(words)), size: words.length, crc: crc32(utf8("a few birds")) }]))).rejects.toThrow(/b\.txt is not the bytes its CRC-32 says/);
    await expect(job("unzip", zip64("c.model", words, { crc: 0 }))).rejects.toThrow(/c\.model is not the bytes its CRC-32 says/);
    expect(await job("unzip", archive([{ names: ["b.txt"], data: new Uint8Array(deflateRawSync(words)), size: words.length, crc: crc32(words) }]))).toEqual([{ name: "b.txt", data: words }]);
  });
});

/** An archive of files each placed once, as their bytes are, and listed under each of its names, saying it inflates to `size` and its CRC-32 is `crc` (its bytes' where it is not given): deflated, or stored where `stored`. */
function archive(files: Array<{ names: string[]; data: Uint8Array; size: number; stored?: boolean; crc?: number }>): Uint8Array {
  const parts: Uint8Array[] = [];
  const le = (length: number, fill: (v: DataView) => void) => {
    const v = new DataView(new ArrayBuffer(length));
    fill(v);
    parts.push(new Uint8Array(v.buffer));
  };
  const places: number[] = [];
  let at = 0;
  for (const { data, size, stored, crc = crc32(data) } of files) {
    places.push(at);
    le(30, (v) => (v.setUint32(0, 0x04034b50, true), v.setUint16(8, stored ? 0 : 8, true), v.setUint32(14, crc, true), v.setUint32(18, data.length, true), v.setUint32(22, size, true)));
    parts.push(data);
    at += 30 + data.length;
  }
  let listed = 0;
  files.forEach(({ names, data, size, stored, crc = crc32(data) }, k) => {
    for (const name of names) {
      const n = utf8(name);
      le(46, (v) => (v.setUint32(0, 0x02014b50, true), v.setUint16(10, stored ? 0 : 8, true), v.setUint32(16, crc, true), v.setUint32(20, data.length, true), v.setUint32(24, size, true), v.setUint16(28, n.length, true), v.setUint32(42, places[k], true)));
      parts.push(n);
      listed += 46 + n.length;
    }
  });
  const count = files.reduce((n, f) => n + f.names.length, 0);
  le(22, (v) => (v.setUint32(0, 0x06054b50, true), v.setUint16(8, count, true), v.setUint16(10, count, true), v.setUint32(12, listed, true), v.setUint32(16, at, true)));
  return new Uint8Array(Buffer.concat(parts));
}

/** Each field zip64's may hold, in the order it holds them. */
const ZIP64 = ["size", "packed", "local"] as const;

/**
 * A file stored in a zip64 archive, its directory's place in zip64's own end record, which the end record's place says (or
 * in the end record alone, where not `end64`): those of its sizes and its place that `in64` names in zip64's field of its
 * directory's extra field, after `before`'s blocks, the rest in their own fields (or `extra` for its extra field); its
 * stored size `packed`, and its CRC-32 `crc`, where they are given.
 */
function zip64(
  name: string,
  data: Uint8Array,
  { packed = BigInt(data.length), in64 = ZIP64, before = new Uint8Array(0), extra, end64 = true, crc = crc32(data) }: { packed?: bigint; in64?: ReadonlyArray<(typeof ZIP64)[number]>; before?: Uint8Array; extra?: Uint8Array; end64?: boolean; crc?: number } = {},
): Uint8Array {
  const n = utf8(name), parts: Uint8Array[] = [];
  const le = (size: number, fill: (v: DataView) => void) => {
    const v = new DataView(new ArrayBuffer(size));
    fill(v);
    parts.push(new Uint8Array(v.buffer));
  };
  le(30, (v) => (v.setUint32(0, 0x04034b50, true), v.setUint16(4, 45, true), v.setUint32(14, crc, true), v.setUint32(18, data.length, true), v.setUint32(22, data.length, true), v.setUint16(26, n.length, true)));
  parts.push(n, data);
  const directory = 30 + n.length + data.length;
  const values = { size: BigInt(data.length), packed, local: 0n };
  const held = ZIP64.filter((f) => in64.includes(f));
  const field = (f: (typeof ZIP64)[number]) => (held.includes(f) ? 0xffffffff : Number(values[f]));
  const block = extra ?? new Uint8Array(before.length + 4 + 8 * held.length);
  if (!extra) {
    block.set(before);
    const v = new DataView(block.buffer, before.length);
    v.setUint16(0, 1, true);
    v.setUint16(2, 8 * held.length, true);
    held.forEach((f, k) => v.setBigUint64(4 + 8 * k, values[f], true));
  }
  le(46, (v) => (v.setUint32(0, 0x02014b50, true), v.setUint16(6, 45, true), v.setUint32(16, crc, true), v.setUint32(20, field("packed"), true), v.setUint32(24, field("size"), true), v.setUint16(28, n.length, true), v.setUint16(30, block.length, true), v.setUint32(42, field("local"), true)));
  parts.push(n, block);
  const listed = 46 + n.length + block.length;
  if (end64) {
    const end = directory + listed;
    le(56, (v) => (v.setUint32(0, 0x06064b50, true), v.setBigUint64(4, 44n, true), v.setBigUint64(24, 1n, true), v.setBigUint64(32, 1n, true), v.setBigUint64(40, BigInt(listed), true), v.setBigUint64(48, BigInt(directory), true)));
    le(20, (v) => (v.setUint32(0, 0x07064b50, true), v.setBigUint64(8, BigInt(end), true), v.setUint32(16, 1, true)));
    le(22, (v) => (v.setUint32(0, 0x06054b50, true), v.setUint16(8, 0xffff, true), v.setUint16(10, 0xffff, true), v.setUint32(12, 0xffffffff, true), v.setUint32(16, 0xffffffff, true)));
  } else {
    le(22, (v) => (v.setUint32(0, 0x06054b50, true), v.setUint16(8, 1, true), v.setUint16(10, 1, true), v.setUint32(12, listed, true), v.setUint32(16, directory, true)));
  }
  return new Uint8Array(Buffer.concat(parts));
}

/** A box's triangles in a color, each face of it two triangles, as a build's objects have them. */
function cube(at: number, color: string | null, extra: Partial<ParsedMesh> = {}): ParsedMesh {
  const v = (x: number, y: number, z: number) => [at + x * 10.1, y * 10, z * 1e-3];
  const quads = [[[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]], [[0, 0, 1], [0, 1, 1], [1, 1, 1], [1, 0, 1]], [[0, 0, 0], [0, 0, 1], [1, 0, 1], [1, 0, 0]], [[0, 1, 0], [1, 1, 0], [1, 1, 1], [0, 1, 1]], [[0, 0, 0], [0, 1, 0], [0, 1, 1], [0, 0, 1]], [[1, 0, 0], [1, 0, 1], [1, 1, 1], [1, 1, 0]]];
  const tris = quads.flatMap(([a, b, c, d]) => [a, b, c, a, c, d].flatMap(([x, y, z]) => v(x, y, z)));
  return { tris: Float32Array.from(tris), count: 12, colors: Array.from({ length: 12 }, (_, t) => (t < 4 ? color : null)), ...extra };
}

/** A ball's triangles, `seg` round and half as many from pole to pole, in one color. */
function ball(seg: number, r: number): ParsedMesh {
  const at = (i: number, j: number) => {
    const la = Math.PI * (j / (seg / 2) - 0.5), lo = (2 * Math.PI * i) / seg;
    return [r * Math.cos(la) * Math.cos(lo), r * Math.cos(la) * Math.sin(lo), r * Math.sin(la)];
  };
  const tris: number[] = [];
  for (let j = 0; j < seg / 2; j++)
    for (let i = 0; i < seg; i++) {
      const [a, b, c, d] = [at(i, j), at(i + 1, j), at(i + 1, j + 1), at(i, j + 1)];
      tris.push(...a, ...b, ...c, ...a, ...c, ...d);
    }
  return { tris: Float32Array.from(tris), count: tris.length / 9, colors: new Array<string | null>(tris.length / 9).fill("#ff0000") };
}

describe("a 3MF the engine writes", () => {
  it("is read whatever else its package holds: the files its reader does not read are neither inflated nor checked, a slicer's G-code past 2 GiB, its CRC-32 its deflated bytes', among them", async () => {
    const model = utf8(
      `<?xml version="1.0"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object id="1" name="leg" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object></resources><build><item objectid="1"/></build></model>`,
    );
    const gcode = { names: [1, 2, 3].map((p) => `Metadata/plate_${p}.gcode`), data: new Uint8Array(1 << 20), size: 2 ** 30 };
    const read = (await job("read3mf", archive([{ names: ["3D/3dmodel.model"], data: model, size: model.length, stored: true }, gcode]))) as Array<{ name: string; mesh: ParsedMesh }>;
    expect(read.map((o) => [o.name, o.mesh.count])).toEqual([["leg", 1]]);
  });
  it.each([
    ["a render's objects laid out on the plate", [{ name: "lid <&\">", mesh: cube(0, "#ff0000") }, { name: "box", mesh: cube(30, "#00FF00") }], "the app", "f99acafa4b993849"],
    ["one object alone", [{ name: "only", mesh: cube(5, null) }], "the app", "e2b3c8bfe6e695c9"],
    ["a ball of many triangles", [{ name: "ball", mesh: ball(22, 20) }], "the app", "49391ecea4752395"],
  ] as const)("is its package's content types, relationships and model, laid out on the plate: %s", async (_, objects, application, model) => {
    const files = await unzip((await job("threemf", objects, application, false)) as Uint8Array);
    expect([...files].map(([name, data]) => [name, sha(data)])).toEqual([["[Content_Types].xml", "ec0f198c3805b3ed"], ["_rels/.rels", "465f67e7a55f044d"], ["3D/3dmodel.model", model]]);
  });

  it("names each object's own material, its first triangle's, as the core spec has an object whose triangles name materials do", async () => {
    const files = await unzip((await job("threemf", [{ name: "lid", mesh: cube(0, "#ff0000") }, { name: "box", mesh: cube(30, "#00FF00") }], "the app", false)) as Uint8Array);
    const model = new TextDecoder().decode(files.get("3D/3dmodel.model"));
    expect(model.match(/<object [^>]*>|<base [^>]*>/g)).toEqual([
      '<base name="color 1" displaycolor="#FF0000FF"/>',
      '<base name="Default" displaycolor="#C8CCD4FF"/>',
      '<base name="color 3" displaycolor="#00FF00FF"/>',
      '<object id="2" name="lid" type="model" pid="1" pindex="0">',
      '<object id="3" name="box" type="model" pid="1" pindex="2">',
    ]);
  });

  it("of an exact build is its triangles and colors alone, a part held aside left out: the 3MF of the same triangles with nothing more", async () => {
    const exact = {
      faces: Int32Array.from({ length: 12 }, (_, t) => t >> 1),
      surfaces: [{ kind: "plane", normal: [0, 0, -1] }, null, { kind: "cylinder", radius: 2.5 }, null, null, null],
      looks: Array.from({ length: 6 }, () => ({ finish: "matte", alpha: 0.5 })),
    } as unknown as Partial<ParsedMesh>;
    const written = (objects: Array<{ name: string; mesh: ParsedMesh }>) => job("threemf", objects, "the app build123d C++", true, MTIME).then(sha);
    expect(await written([{ name: "a", mesh: cube(0, "#3a3c40", exact) }, { name: "bought", mesh: cube(20, null, { ...exact, aside: true }) }])).toBe(await written([{ name: "a", mesh: cube(0, "#3a3c40") }]));
  });

  it("parses CDATA sections and rejects unterminated attribute entities and malformed numeric references in 3MF XML", async () => {
    const wrap = (xml: string) => {
      const data = utf8(xml);
      return archive([{ names: ["3D/3dmodel.model"], data, size: data.length, stored: true }]);
    };
    const withCdata = `<?xml version="1.0"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><metadata name="Title"><![CDATA[part <1> & 2]]></metadata><resources><object id="1" name="ok" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object></resources><build><item objectid="1"/></build></model>`;
    const ok = (await job("read3mf", wrap(withCdata))) as Array<{ name: string; mesh: ParsedMesh }>;
    expect(ok.map((o) => [o.name, o.mesh.count])).toEqual([["ok", 1]]);

    // Unterminated `&` in one attribute must not scan into a `;` in a later attribute.
    const crossAttr = `<?xml version="1.0"?><model unit="millimeter"><resources><object id="1" name="&amp" type="a;b"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object></resources><build><item objectid="1"/></build></model>`;
    await expect(job("read3mf", wrap(crossAttr))).rejects.toThrow(/unterminated entity/);

    // Invalid numeric character entities (NUL, negative sign, UTF-16 surrogate) must be rejected.
    for (const ref of ["&#0;", "&#-1;", "&#xD800;"]) {
      const badRef = `<?xml version="1.0"?><model unit="millimeter"><resources><object id="1" name="${ref}" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object></resources><build><item objectid="1"/></build></model>`;
      await expect(job("read3mf", wrap(badRef))).rejects.toThrow(/malformed character entity/);
    }
  });
});

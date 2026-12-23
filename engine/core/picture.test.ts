import { crc32, deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { inBox } from "../../src/engine/build/box";
import { jpegOf, pixelsOf } from "../../src/engine/build/standin.testing";

/**
 * An 8 × 8 picture in four quadrants — top left, top right, bottom left,
 * bottom right — in every way a PNG keeps its pixels, and as a JPEG: the
 * area read_file asks for (picture.cpp, asked of the box as read_file asks
 * it) is cut from where it is, in its colors, at the size asked, and comes
 * back in the picture's own format. Ported from the TypeScript it replaced
 * (src/engine/build/picture.ts until the engine's step 2), whose every PNG
 * kind, enlarged and shrunk, it matched to the pixel on the same inputs.
 */
const pictureArea = (bytes: Uint8Array, mimeType: string, region: readonly number[], longest: number, most: number, options?: { grid?: boolean; brighten?: boolean }) =>
  options ? inBox("pictureArea", bytes, mimeType, region, longest, most, options) : inBox("pictureArea", bytes, mimeType, region, longest, most);
const SIDE = 8;
const quadrant = (x: number, y: number) => (y < SIDE / 2 ? 0 : 2) + (x < SIDE / 2 ? 0 : 1);
const pixels = (channels: number, value: (q: number) => number[]) => Uint8Array.from({ length: SIDE * SIDE * channels }, (_, i) => value(quadrant(Math.floor(i / channels) % SIDE, Math.floor(i / channels / SIDE)))[i % channels]);

const RGB = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 255]];
const GRAY = [0, 85, 170, 255];

/** A picture as a PNG keeps it: its size, its channels and their depth, each row's samples (16 bits as numbers, fewer than 8 packed in bytes), and its palette. */
interface ImageData {
  width: number;
  height: number;
  channels: number;
  depth: number;
  data: Uint8Array | Uint16Array;
  palette?: Array<[number, number, number]>;
}

/** A PNG of `image`, each row unfiltered: every kind of PNG the cases need, which the engine writes none of but RGB and RGBA. */
function encodePng({ width, height, channels, depth, data, palette }: ImageData): Uint8Array {
  const kind = palette ? 3 : [0, 0, 4, 2, 6][channels];
  const row = Math.ceil((width * channels * depth) / 8);
  const samples = depth === 16 ? Buffer.from(Uint8Array.from(Array.from(data).flatMap((v) => [v >> 8, v & 255]))) : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const rows = Buffer.alloc((row + 1) * height);
  for (let y = 0; y < height; y++) samples.copy(rows, y * (row + 1) + 1, y * row, (y + 1) * row);
  const chunk = (type: string, body: Uint8Array) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(body.length);
    head.write(type, 4, "latin1");
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])));
    return Buffer.concat([head, body, tail]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header.set([depth, kind, 0, 0, 0], 8);
  return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), ...(palette ? [chunk("PLTE", Uint8Array.from(palette.flat()))] : []), chunk("IDAT", deflateSync(rows)), chunk("IEND", new Uint8Array(0))]));
}

/** Each PNG's quadrants, and what their top-left and bottom-right quadrants are as RGBA. */
const PNGS: Array<[string, ImageData, number[], number[]]> = [
  ["RGB", { width: SIDE, height: SIDE, channels: 3, depth: 8, data: pixels(3, (q) => RGB[q]) }, [255, 0, 0, 255], [255, 255, 255, 255]],
  ["RGBA", { width: SIDE, height: SIDE, channels: 4, depth: 8, data: pixels(4, (q) => [...RGB[q], q === 3 ? 0 : 255]) }, [255, 0, 0, 255], [255, 255, 255, 0]],
  ["gray", { width: SIDE, height: SIDE, channels: 1, depth: 8, data: pixels(1, (q) => [GRAY[q]]) }, [0, 0, 0, 255], [255, 255, 255, 255]],
  ["gray and alpha", { width: SIDE, height: SIDE, channels: 2, depth: 8, data: pixels(2, (q) => [GRAY[q], 128]) }, [0, 0, 0, 128], [255, 255, 255, 128]],
  ["16-bit gray", { width: SIDE, height: SIDE, channels: 1, depth: 16, data: Uint16Array.from(pixels(1, (q) => [GRAY[q]]), (v) => v * 257) }, [0, 0, 0, 255], [255, 255, 255, 255]],
  // One bit a pixel, packed eight to a byte: the left half black, the right white.
  ["1-bit gray", { width: SIDE, height: SIDE, channels: 1, depth: 1, data: new Uint8Array(SIDE).fill(0b00001111) }, [0, 0, 0, 255], [255, 255, 255, 255]],
  ["a palette", { width: SIDE, height: SIDE, channels: 1, depth: 8, data: pixels(1, (q) => [q]), palette: RGB as [number, number, number][] }, [255, 0, 0, 255], [255, 255, 255, 255]],
];

/** A PNG the engine wrote, read: its size, its channels (RGB, or RGBA where it keeps transparency, as its header says), and each pixel's. */
const rgbaOf = async (png: Uint8Array) => {
  const d = await pixelsOf(png, "image/png");
  const channels = png[25] === 6 ? 4 : 3;
  return { width: d.width, height: d.height, channels, at: (x: number, y: number) => [...d.data.slice((y * d.width + x) * 4, (y * d.width + x) * 4 + channels)] };
};

describe("an area of a picture", () => {
  it.each(PNGS)("of a PNG kept as %s: a quadrant cut from where it is, in its colors, enlarged to the size asked, as a PNG", async (_, image, topLeft, bottomRight) => {
    const png = encodePng(image);
    const corner = await pictureArea(png, "image/png", [0, 0, 0.5, 0.5], 16, 4);
    if ("unread" in corner) throw new Error(corner.unread);
    expect([corner.mimeType, corner.of, corner.cut, corner.size, corner.scale]).toEqual(["image/png", [8, 8], [4, 4], [16, 16], 4]);
    const read = await rgbaOf(corner.data);
    const alpha = topLeft[3] !== 255 || bottomRight[3] !== 255;
    // As RGB, or RGBA where the picture has transparency.
    expect(read.channels).toBe(alpha ? 4 : 3);
    const as = (rgba: number[]) => (alpha ? rgba : rgba.slice(0, 3));
    for (const [x, y] of [[0, 0], [15, 15], [7, 9]]) expect(read.at(x, y)).toEqual(as(topLeft));
    const far = await pictureArea(png, "image/png", [0.5, 0.5, 1, 1], 16, 4);
    if ("unread" in far) throw new Error(far.unread);
    expect((await rgbaOf(far.data)).at(0, 0)).toEqual(as(bottomRight));
  });

  it("is enlarged to the longer side asked, by no more than the most asked, and shrunk to it by averaging", async () => {
    const png = encodePng(PNGS[0][1]);
    // Across a seam, as large as it is: the left half red, the right green.
    const seam = await pictureArea(png, "image/png", [0.25, 0, 0.75, 0.5], 4, 4);
    if ("unread" in seam) throw new Error(seam.unread);
    expect([seam.cut, seam.size]).toEqual([[4, 4], [4, 4]]);
    const seamRead = await rgbaOf(seam.data);
    expect([0, 1, 2, 3].map((x) => seamRead.at(x, 0))).toEqual([[255, 0, 0], [255, 0, 0], [0, 255, 0], [0, 255, 0]]);
    // A longer side of 1568 asked of 4 pixels: enlarged four times, no more.
    const small = await pictureArea(png, "image/png", [0, 0, 0.5, 0.5], 1568, 4);
    expect("unread" in small ? small : [small.size, small.scale]).toEqual([[16, 16], 4]);
    // The whole picture in 2 × 2: each pixel the mean of its quadrant.
    const shrunk = await pictureArea(png, "image/png", [0, 0, 1, 1], 2, 4);
    if ("unread" in shrunk) throw new Error(shrunk.unread);
    expect([shrunk.size, shrunk.scale]).toEqual([[2, 2], 0.25]);
    const shrunkRead = await rgbaOf(shrunk.data);
    expect([[0, 0], [1, 0], [0, 1], [1, 1]].map(([x, y]) => shrunkRead.at(x, y))).toEqual(RGB);
  });

  it("of a JPEG comes back a JPEG, its quadrant's color kept", async () => {
    const photo = await jpegOf(Uint8Array.from({ length: 64 * 64 * 4 }, (_, i) => [...RGB[quadrant(Math.floor((i >> 2) % 64 / 8), Math.floor((i >> 2) / 64 / 8))], 255][i & 3]), SIDE * 8, SIDE * 8, 100);
    const corner = await pictureArea(new Uint8Array(photo), "image/jpeg", [0.5, 0, 1, 0.5], 64, 4);
    if ("unread" in corner) throw new Error(corner.unread);
    expect([corner.mimeType, corner.of, corner.cut, corner.size]).toEqual(["image/jpeg", [64, 64], [32, 32], [64, 64]]);
    const back = await pixelsOf(corner.data, "image/jpeg");
    const [r, g, b] = back.data.slice((32 * 64 + 32) * 4);
    expect([r, g, b].map((v, k) => Math.abs(v - RGB[1][k]) <= 8)).toEqual([true, true, true]);
  });

  it("says why a file that is not the picture its name says cannot be read", async () => {
    expect(await pictureArea(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), "image/png", [0, 0, 1, 1], 16, 4)).toEqual({ unread: expect.stringMatching(/^it could not be decoded as a PNG: /) });
    expect(await pictureArea(new Uint8Array([1, 2, 3]), "image/jpeg", [0, 0, 1, 1], 16, 4)).toEqual({ unread: expect.stringMatching(/^it could not be decoded as a JPEG: /) });
  });

  it("reads a progressive JPEG, and refuses one whose scans repeat or run past 500, each a pass over the whole picture", async () => {
    const plain = await pictureArea(progressive([[0, 0, 0, 0], [1, 63, 0, 0]]), "image/jpeg", [0, 0, 1, 1], 64, 4);
    if ("unread" in plain) throw new Error(plain.unread);
    expect([...(await pixelsOf(plain.data, "image/jpeg")).data.slice(0, 3)].every((v) => Math.abs(v - 128) <= 2)).toBe(true);
    // One refinement 300 times over, which the code before read through, a pass of the picture each.
    const repeated = progressive([[0, 0, 0, 0], [1, 63, 0, 1], ...Array.from({ length: 300 }, () => [1, 63, 1, 0] as Scan)]);
    expect(await pictureArea(repeated, "image/jpeg", [0, 0, 1, 1], 64, 4)).toEqual({ unread: expect.stringMatching(/^it could not be decoded as a JPEG: Inconsistent progression sequence/) });
    // Each coefficient sent a bit at a time, the most of them a JPEG of 8 bits has: 704 scans, none repeated.
    const bits = (ss: number, se: number): Scan[] => [[ss, se, 0, 10], ...Array.from({ length: 10 }, (_, k): Scan => [ss, se, 10 - k, 9 - k])];
    const every = progressive(Array.from({ length: 64 }, (_, i) => bits(i, i)).flat());
    expect(await pictureArea(every, "image/jpeg", [0, 0, 1, 1], 64, 4)).toEqual({ unread: "it could not be decoded as a JPEG: it has more than 500 scans" });
  });

  it("brightens dark shadows smoothly while keeping 0, 255, and alpha intact", async () => {
    const dark = [
      [0, 0, 0, 255],
      [20, 20, 20, 128],
      [128, 64, 32, 200],
      [255, 255, 255, 0],
    ];
    const png = encodePng({ width: SIDE, height: SIDE, channels: 4, depth: 8, data: pixels(4, (q) => dark[q]) });
    const out = await pictureArea(png, "image/png", [0, 0, 1, 1], SIDE, 1, { brighten: true });
    if ("unread" in out) throw new Error(out.unread);
    expect([out.gridStep, out.origin]).toEqual([undefined, undefined]);
    const read = await rgbaOf(out.data);
    expect(read.channels).toBe(4);
    expect(read.at(0, 0)).toEqual([0, 0, 0, 255]);
    const lifted = read.at(6, 1);
    expect(lifted[0]).toBeGreaterThan(50);
    expect(lifted[0]).toBeLessThan(80);
    expect(lifted).toEqual([lifted[0], lifted[0], lifted[0], 128]);
    const mid = read.at(1, 6);
    expect(mid[0]).toBeGreaterThan(128);
    expect(mid[1]).toBeGreaterThan(64);
    expect(mid[2]).toBeGreaterThan(32);
    expect(mid[0] > mid[1] && mid[1] > mid[2]).toBe(true);
    expect(mid[3]).toBe(200);
    expect(read.at(6, 6)).toEqual([255, 255, 255, 0]);
  });

  it("overlays a numbered coordinate grid in original-image pixels and supports brighten before grid", async () => {
    const W = 400;
    const H = 200;
    const solid = new Uint8Array(W * H * 3);
    for (let i = 0; i < solid.length; i += 3) solid[i] = solid[i + 1] = solid[i + 2] = 20;
    const png = encodePng({ width: W, height: H, channels: 3, depth: 8, data: solid });

    const full = await pictureArea(png, "image/png", [0, 0, 1, 1], 400, 1, { grid: true });
    if ("unread" in full) throw new Error(full.unread);
    expect([full.of, full.cut, full.size, full.gridStep, full.origin]).toEqual([[400, 200], [400, 200], [400, 200], 50, [0, 0]]);
    const fullRead = await rgbaOf(full.data);
    // Vertical grid line at x = 100 and horizontal grid line at y = 100 carry the cyan overlay; off-grid stays dark.
    const onV = fullRead.at(100, 125);
    const onH = fullRead.at(175, 100);
    expect(onV[2]).toBeGreaterThan(140);
    expect(onV[1]).toBeGreaterThan(120);
    expect(onH[2]).toBeGreaterThan(140);
    expect(fullRead.at(75, 125)).toEqual([20, 20, 20]);
    // White bitmap digits appear in the top coordinate pill over x = 100.
    let whiteInTopPill = 0;
    for (let y = 4; y < 28; y++)
      for (let x = 75; x < 125; x++) {
        const [r, g, b] = fullRead.at(x, y);
        if (r === 255 && g === 255 && b === 255) whiteInTopPill++;
      }
    expect(whiteInTopPill).toBeGreaterThan(10);

    // Cropped region reports original-image origin and draws lines at original-pixel multiples.
    const crop = await pictureArea(png, "image/png", [0.25, 0.25, 0.75, 0.75], 800, 4, { grid: true, brighten: true });
    if ("unread" in crop) throw new Error(crop.unread);
    expect([crop.cut, crop.size, crop.gridStep, crop.origin]).toEqual([[200, 100], [800, 400], 10, [100, 50]]);
    const cropRead = await rgbaOf(crop.data);
    // Off-grid pixel is brightened from 20 to >50; x = 110 original maps to ox = 40 with cyan overlay.
    const bg = cropRead.at(20, 220);
    expect(bg[0]).toBeGreaterThan(50);
    expect(bg).toEqual([bg[0], bg[0], bg[0]]);
    const line = cropRead.at(40, 220);
    expect(line[2]).toBeGreaterThan(line[0] + 100);
  });

  it("clamps out-of-range crop bounds safely to [0, 1] without crashing", async () => {
    const png = encodePng(PNGS[0][1]);
    const wide = await pictureArea(png, "image/png", [-0.5, -0.5, 1.5, 1.5], 16, 4);
    if ("unread" in wide) throw new Error(wide.unread);
    expect([wide.of, wide.cut, wide.size]).toEqual([[8, 8], [8, 8], [16, 16]]);

    const past = await pictureArea(png, "image/png", [2, 2, 3, 3], 16, 4);
    if ("unread" in past) throw new Error(past.unread);
    expect([past.of, past.cut]).toEqual([[8, 8], [1, 1]]);
  });
});

/** A progressive scan: the first and last coefficient it holds, the bit it sent last of them and the one it sends. */
type Scan = [ss: number, se: number, ah: number, al: number];

/**
 * A progressive JPEG of 64 × 64 gray pixels, each 128, in these scans, which
 * the engine writes none of: every coefficient of it 0, so each scan of the
 * DC sends one bit a block, its first a code of one bit for a difference of
 * none, and each of the AC ends the band of all 64 blocks in one run, a code
 * of one bit and its six of extra.
 */
function progressive(scans: Scan[]): Uint8Array {
  const out: number[] = [0xff, 0xd8];
  const segment = (marker: number, body: number[]) => out.push(0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 255, ...body);
  const table = (kind: number, symbol: number) => segment(0xc4, [kind, 1, ...new Array<number>(15).fill(0), symbol]);
  segment(0xdb, [0, ...new Array<number>(64).fill(1)]);
  segment(0xc2, [8, 0, 64, 0, 64, 1, 1, 0x11, 0]);
  for (const [ss, se, ah, al] of scans) {
    if (ss > 0) table(0x10, 0x60);
    else if (ah === 0) table(0x00, 0);
    segment(0xda, [1, 1, 0x00, ss, se, (ah << 4) | al]);
    out.push(...(ss > 0 ? [0x01] : new Array<number>(8).fill(0)));
  }
  out.push(0xff, 0xd9);
  return Uint8Array.from(out);
}

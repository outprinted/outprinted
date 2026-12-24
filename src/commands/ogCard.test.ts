import { deflateSync, inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { renderOgCard } from "./ogCard";

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length), false);
  return out;
}

/** Synthesize a valid engine-style PNG with `#15171b` background, grid lines, and an optional subject rectangle. */
function makeEnginePng(
  width: number,
  height: number,
  subject?: { x0: number; y0: number; x1: number; y1: number; color: [number, number, number]; edge?: [number, number, number] },
): Uint8Array {
  const raw = new Uint8Array(height * (width * 3 + 1));
  for (let y = 0; y < height; y++) {
    const rowOff = y * (width * 3 + 1);
    raw[rowOff] = 0;
    for (let x = 0; x < width; x++) {
      let r = 21;
      let g = 23;
      let b = 27;
      if (x % 40 === 0 || y % 40 === 0) {
        r = 42;
        g = 46;
        b = 54;
      } else if (x % 10 === 0 || y % 10 === 0) {
        r = 29;
        g = 32;
        b = 38;
      }
      if (subject && x >= subject.x0 && x <= subject.x1 && y >= subject.y0 && y <= subject.y1) {
        const onBorder = x === subject.x0 || x === subject.x1 || y === subject.y0 || y === subject.y1;
        [r, g, b] = onBorder && subject.edge ? subject.edge : subject.color;
      }
      const p = rowOff + 1 + x * 3;
      raw[p] = r;
      raw[p + 1] = g;
      raw[p + 2] = b;
    }
  }
  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, width, false);
  iv.setUint32(4, height, false);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const sig = Uint8Array.from(PNG_SIG);
  const c1 = makeChunk("IHDR", ihdr);
  const c2 = makeChunk("IDAT", deflateSync(raw));
  const c3 = makeChunk("IEND", new Uint8Array(0));
  const out = new Uint8Array(sig.length + c1.length + c2.length + c3.length);
  let pos = 0;
  for (const part of [sig, c1, c2, c3]) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

/** Independently parse an 8-bit RGB PNG emitted by `renderOgCard` to verify signature, IHDR, CRCs, and pixels. */
function inspectRgbPng(bytes: Uint8Array): { width: number; height: number; rgb: Uint8Array } {
  expect([...bytes.subarray(0, 8)]).toEqual(PNG_SIG);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  let colorType = -1;
  const idats: Uint8Array[] = [];
  let off = 8;
  while (off + 12 <= bytes.length) {
    const len = view.getUint32(off, false);
    const type = String.fromCharCode(bytes[off + 4]!, bytes[off + 5]!, bytes[off + 6]!, bytes[off + 7]!);
    const storedCrc = view.getUint32(off + 8 + len, false);
    expect(storedCrc).toBe(crc32(bytes, off + 4, off + 8 + len));
    if (type === "IHDR") {
      width = view.getUint32(off + 8, false);
      height = view.getUint32(off + 12, false);
      expect(bytes[off + 16]).toBe(8);
      colorType = bytes[off + 17]!;
    } else if (type === "IDAT") {
      idats.push(bytes.subarray(off + 8, off + 8 + len));
    }
    off += 12 + len;
  }
  expect(colorType).toBe(2);
  const total = idats.reduce((s, p) => s + p.length, 0);
  const comp = new Uint8Array(total);
  let p = 0;
  for (const chunk of idats) {
    comp.set(chunk, p);
    p += chunk.length;
  }
  const raw = inflateSync(comp);
  const stride = width * 3;
  const rgb = new Uint8Array(height * stride);
  const paeth = (a: number, b: number, c: number) => {
    const pr = a + b - c;
    const pa = Math.abs(pr - a);
    const pb = Math.abs(pr - b);
    const pc = Math.abs(pr - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    const prev = (y - 1) * stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[src + x]!;
      const a = x >= 3 ? rgb[dst + x - 3]! : 0;
      const b = y > 0 ? rgb[prev + x]! : 0;
      const c = x >= 3 && y > 0 ? rgb[prev + x - 3]! : 0;
      rgb[dst + x] =
        filter === 0 ? v : filter === 1 ? (v + a) & 0xff : filter === 2 ? (v + b) & 0xff : filter === 3 ? (v + ((a + b) >>> 1)) & 0xff : (v + paeth(a, b, c)) & 0xff;
    }
  }
  return { width, height, rgb };
}

function countBrightPixels(rgb: Uint8Array, width: number, x0: number, y0: number, x1: number, y1: number, minLuma: number): number {
  let count = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * width + x) * 3;
      const luma = 0.2126 * rgb[i]! + 0.7152 * rgb[i + 1]! + 0.0722 * rgb[i + 2]!;
      if (luma >= minLuma) count++;
    }
  }
  return count;
}

describe("branded social preview card (og.png)", () => {
  it("produces a valid, deterministic 1200x630 PNG with typography on the left and the framed part on the right", () => {
    const input = makeEnginePng(320, 240, { x0: 100, y0: 70, x1: 230, y1: 180, color: [242, 149, 43] });
    const part = {
      name: "Pelican on a bicycle",
      size: [190.27, 72, 194.26] as [number, number, number],
      pieces: 25,
      sliders: Array.from({ length: 18 }, (_, i) => ({ name: `p${i}`, heading: `P ${i}`, value: "1" })),
    };

    const first = renderOgCard(input, part, { hasProgram: true });
    const second = renderOgCard(input, part, { hasProgram: true });
    expect(Buffer.compare(first, second)).toBe(0);

    const { width, height, rgb } = inspectRgbPng(first);
    expect(width).toBe(1200);
    expect(height).toBe(630);

    // Top-left studio corner stays matte obsidian.
    expect([rgb[0], rgb[1], rgb[2]]).toEqual([13, 14, 17]);

    // Left editorial column renders bright brand mark, title, metadata, and accent pill.
    const leftBright = countBrightPixels(rgb, width, 60, 100, 540, 540, 120);
    expect(leftBright).toBeGreaterThan(8_000);

    // Right showcase renders the orange 3D subject prominently in the hero area.
    let orangePixels = 0;
    for (let y = 40; y < 590; y++) {
      for (let x = 580; x < 1160; x++) {
        const i = (y * width + x) * 3;
        if (rgb[i]! > 200 && rgb[i + 1]! > 110 && rgb[i + 2]! < 80) orangePixels++;
      }
    }
    expect(orangePixels).toBeGreaterThan(15_000);
  });

  it("illuminates the studio backdrop behind dark models without tinting the part interior", () => {
    const darkInput = makeEnginePng(320, 240, {
      x0: 90,
      y0: 80,
      x1: 240,
      y1: 170,
      color: [66, 68, 72],
      edge: [12, 14, 18],
    });
    const out = renderOgCard(
      darkInput,
      { name: "Linea Micra tamping station", size: [336, 168, 141.1], pieces: 12, sliders: [] },
      { hasProgram: false },
    );
    const { width, height, rgb } = inspectRgbPng(out);
    expect([width, height]).toEqual([1200, 630]);

    // Studio halo directly above the centered dark part is brighter than the far outer studio corner.
    const haloIdx = (120 * width + 870) * 3;
    const cornerIdx = (10 * width + 1190) * 3;
    expect(rgb[haloIdx + 2]!).toBeGreaterThan(rgb[cornerIdx + 2]! + 10);

    // Dark part interior stays neutral charcoal rather than picking up blue backlight tint.
    const centerIdx = (315 * width + 870) * 3;
    expect(Math.abs(rgb[centerIdx + 2]! - rgb[centerIdx]!)).toBeLessThan(12);
  });

  it("lights no see-through part as if it were the backdrop it is drawn over", () => {
    const at = (color: [number, number, number]) => {
      const { width, rgb } = inspectRgbPng(renderOgCard(makeEnginePng(320, 240, { x0: 90, y0: 80, x1: 240, y1: 170, color }), { name: "Ear cup", size: [96, 96, 48], pieces: 1, sliders: [] }));
      return rgb[(315 * width + 870) * 3 + 2]!;
    };
    // A clear dark cup over the backdrop, next to one as light as its grid's main lines.
    expect(at([43, 44, 48])).toBeLessThan(60);
    expect(at([42, 46, 54])).toBeGreaterThan(80);
  });

  it("handles long titles, Unicode punctuation, emoji fallback, zero dimensions, single piece, and empty renders cleanly", () => {
    const emptyInput = makeEnginePng(240, 180);
    const out = renderOgCard(
      emptyInput,
      {
        name: "Super-Long Parametric “Café” Organizer 🚀 with an UnbrokenTokenThatExceedsSingleLineWidthForTruncationChecks",
        size: [0, 0, 0],
        pieces: 1,
        sliders: [],
      },
      { hasProgram: false },
    );
    const { width, height, rgb } = inspectRgbPng(out);
    expect([width, height]).toEqual([1200, 630]);

    // Title stays confined to the left text column without spilling across the curtain onto the right stage.
    const leftText = countBrightPixels(rgb, width, 60, 100, 550, 540, 140);
    const rightLeak = countBrightPixels(rgb, width, 560, 100, 700, 540, 140);
    expect(leftText).toBeGreaterThan(5_000);
    expect(rightLeak).toBe(0);
  });

  it("distinguishes shared-program cards from non-program cards visually", () => {
    const input = makeEnginePng(240, 180, { x0: 80, y0: 50, x1: 160, y1: 130, color: [180, 190, 200] });
    const part = { name: "Test bracket", size: [40, 20, 10] as [number, number, number], pieces: 1, sliders: [] };
    const withProg = renderOgCard(input, part, { hasProgram: true });
    const withoutProg = renderOgCard(input, part, { hasProgram: false });
    expect(Buffer.compare(withProg, withoutProg)).not.toBe(0);
  });
});

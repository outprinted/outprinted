import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { brotliDecompressSync, deflateSync, inflateSync } from "node:zlib";
import type { Brand } from "@platform/shared/brand.ts";
import { fmt, plural } from "@platform/shared/fmt.ts";
import { fontsIn, pythonUnder } from "../cad/build123d/locate";
import { brand } from "../shared/built";
import { ROOT } from "../shared/env";
import type { PublishedPart } from "../shared/published";
import { SPACE_GROTESK_BOLD_BR_B64, SPACE_GROTESK_REGULAR_BR_B64 } from "./ogFont.gen";

/**
 * Branded 1200x630 social preview card (`og.png`) composited in pure TypeScript
 * from the published isometric render (`part.png`) and part metadata, using
 * bundled Space Grotesk TrueType outlines with analytic anti-aliasing so output
 * is identical across macOS, Windows, and Linux without native image deps.
 */

const OG_WIDTH = 1200;
const OG_HEIGHT = 630;

type OgPartInfo = Pick<PublishedPart, "name" | "size" | "pieces" | "sliders">;

interface OgCardOptions {
  /** Whether `program.json` is shared alongside the part. */
  hasProgram?: boolean;
  /** Override brand metadata when invoking outside a built server bundle. */
  brand?: Pick<Brand, "name" | "logo">;
}

interface DecodedImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

interface Point {
  x: number;
  y: number;
}

interface Segment {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

type Rgb = readonly [number, number, number];

/* ------------------------------------------------------------ palette */

const BG_OBS: Rgb = [13, 14, 17];
const TEXT_PRIMARY: Rgb = [236, 234, 228];
const TEXT_MUTED: Rgb = [163, 165, 171];
const TEXT_DIM: Rgb = [146, 152, 162];
const ACCENT: Rgb = [87, 182, 245];
const LOGO_WHITE: Rgb = [255, 255, 255];
const LOGO_LIGHT: Rgb = [123, 200, 255];
const LOGO_MAIN: Rgb = [61, 164, 247];
const LOGO_DEEP: Rgb = [27, 116, 209];
const PILL_PROG_BG: Rgb = [19, 27, 38];
const PILL_PROG_BORDER: Rgb = [37, 56, 78];
const PILL_PROG_TEXT: Rgb = [204, 226, 246];
const PILL_FREE_BG: Rgb = [21, 24, 30];
const PILL_FREE_BORDER: Rgb = [40, 45, 55];

/* ------------------------------------------------------------ PNG codec */

const PNG_SIG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes: Uint8Array): DecodedImage {
  if (bytes.length < 33 || !PNG_SIG.every((b, i) => bytes[i] === b)) {
    throw new Error("ogCard: input is not a valid PNG");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatParts: Uint8Array[] = [];

  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset, false);
    const type = String.fromCharCode(bytes[offset + 4]!, bytes[offset + 5]!, bytes[offset + 6]!, bytes[offset + 7]!);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) break;
    if (type === "IHDR") {
      width = view.getUint32(dataStart, false);
      height = view.getUint32(dataStart + 4, false);
      bitDepth = bytes[dataStart + 8]!;
      colorType = bytes[dataStart + 9]!;
      const interlace = bytes[dataStart + 12]!;
      if (interlace !== 0) throw new Error("ogCard: interlaced PNGs are not supported");
    } else if (type === "PLTE") {
      palette = bytes.subarray(dataStart, dataEnd);
    } else if (type === "tRNS") {
      trns = bytes.subarray(dataStart, dataEnd);
    } else if (type === "IDAT") {
      idatParts.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0 || idatParts.length === 0) {
    throw new Error("ogCard: PNG missing IHDR or IDAT");
  }
  if (bitDepth !== 8 && bitDepth !== 16) {
    throw new Error(`ogCard: unsupported PNG bit depth ${bitDepth}`);
  }

  const totalIdat = idatParts.reduce((s, p) => s + p.length, 0);
  const compressed = new Uint8Array(totalIdat);
  let pos = 0;
  for (const part of idatParts) {
    compressed.set(part, pos);
    pos += part.length;
  }
  const raw = inflateSync(compressed);

  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 || colorType === 3 ? 1 : 0;
  if (channels === 0) throw new Error(`ogCard: unsupported PNG color type ${colorType}`);
  const sampleBytes = bitDepth / 8;
  const bpp = channels * sampleBytes;
  const stride = width * bpp;
  if (raw.length < height * (stride + 1)) {
    throw new Error("ogCard: truncated PNG pixel data");
  }

  const unfiltered = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const srcRow = y * (stride + 1) + 1;
    const dstRow = y * stride;
    const prevRow = (y - 1) * stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[srcRow + x]!;
      const a = x >= bpp ? unfiltered[dstRow + x - bpp]! : 0;
      const b = y > 0 ? unfiltered[prevRow + x]! : 0;
      const c = x >= bpp && y > 0 ? unfiltered[prevRow + x - bpp]! : 0;
      let out = v;
      if (filter === 1) out = (v + a) & 0xff;
      else if (filter === 2) out = (v + b) & 0xff;
      else if (filter === 3) out = (v + ((a + b) >>> 1)) & 0xff;
      else if (filter === 4) out = (v + paeth(a, b, c)) & 0xff;
      unfiltered[dstRow + x] = out;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const s = i * bpp;
    const d = i * 4;
    if (colorType === 2) {
      rgba[d] = unfiltered[s]!;
      rgba[d + 1] = unfiltered[s + sampleBytes]!;
      rgba[d + 2] = unfiltered[s + sampleBytes * 2]!;
      rgba[d + 3] = 255;
    } else if (colorType === 6) {
      rgba[d] = unfiltered[s]!;
      rgba[d + 1] = unfiltered[s + sampleBytes]!;
      rgba[d + 2] = unfiltered[s + sampleBytes * 2]!;
      rgba[d + 3] = unfiltered[s + sampleBytes * 3]!;
    } else if (colorType === 0) {
      const g = unfiltered[s]!;
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = 255;
    } else if (colorType === 4) {
      const g = unfiltered[s]!;
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = unfiltered[s + sampleBytes]!;
    } else if (colorType === 3 && palette) {
      const idx = unfiltered[s]!;
      rgba[d] = palette[idx * 3] ?? 0;
      rgba[d + 1] = palette[idx * 3 + 1] ?? 0;
      rgba[d + 2] = palette[idx * 3 + 2] ?? 0;
      rgba[d + 3] = trns && idx < trns.length ? trns[idx]! : 255;
    }
  }
  return { width, height, rgba };
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length), false);
  return out;
}

function encodeRgbPng(rgb: Uint8Array, width: number, height: number): Uint8Array {
  const stride = width * 3;
  const raw = new Uint8Array(height * (stride + 1));
  // Try None, Sub, Up, and Paeth per row and pick the smallest residual sum to keep social cards compact.
  const cand = [new Uint8Array(stride), new Uint8Array(stride), new Uint8Array(stride), new Uint8Array(stride)] as const;
  for (let y = 0; y < height; y++) {
    const rowOff = y * stride;
    const prevOff = (y - 1) * stride;
    let s0 = 0;
    let s1 = 0;
    let s2 = 0;
    let s4 = 0;
    for (let x = 0; x < stride; x++) {
      const v = rgb[rowOff + x]!;
      const a = x >= 3 ? rgb[rowOff + x - 3]! : 0;
      const b = y > 0 ? rgb[prevOff + x]! : 0;
      const c = x >= 3 && y > 0 ? rgb[prevOff + x - 3]! : 0;
      const r0 = v;
      const r1 = (v - a) & 0xff;
      const r2 = (v - b) & 0xff;
      const r4 = (v - paeth(a, b, c)) & 0xff;
      cand[0][x] = r0;
      cand[1][x] = r1;
      cand[2][x] = r2;
      cand[3][x] = r4;
      s0 += r0 < 128 ? r0 : 256 - r0;
      s1 += r1 < 128 ? r1 : 256 - r1;
      s2 += r2 < 128 ? r2 : 256 - r2;
      s4 += r4 < 128 ? r4 : 256 - r4;
    }
    let bestFilter = 0;
    let bestIdx = 0;
    let bestSum = s0;
    if (s1 < bestSum) { bestSum = s1; bestFilter = 1; bestIdx = 1; }
    if (s2 < bestSum) { bestSum = s2; bestFilter = 2; bestIdx = 2; }
    if (s4 < bestSum) { bestFilter = 4; bestIdx = 3; }
    const outOff = y * (stride + 1);
    raw[outOff] = bestFilter;
    raw.set(cand[bestIdx]!, outOff + 1);
  }

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8;
  ihdr[9] = 2;

  const idat = deflateSync(raw, { level: 6 });
  const cIhdr = pngChunk("IHDR", ihdr);
  const cIdat = pngChunk("IDAT", idat);
  const cIend = pngChunk("IEND", new Uint8Array(0));

  const out = new Uint8Array(PNG_SIG.length + cIhdr.length + cIdat.length + cIend.length);
  let p = 0;
  for (const part of [PNG_SIG, cIhdr, cIdat, cIend]) {
    out.set(part, p);
    p += part.length;
  }
  return out;
}

/* ------------------------------------------------------------ TrueType font */

interface GlyphPoint {
  x: number;
  y: number;
  on: boolean;
}

interface TrueTypeFont {
  unitsPerEm: number;
  ascent: number;
  descent: number;
  glyphId(cp: number): number;
  advance(gid: number): number;
  kerning(leftGid: number, rightGid: number): number;
  contours(gid: number): GlyphPoint[][];
}

function parseTrueType(buf: Uint8Array): TrueTypeFont {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const numTables = view.getUint16(4, false);
  const tables = new Map<string, { offset: number; length: number }>();
  for (let i = 0; i < numTables; i++) {
    const rec = 12 + i * 16;
    const tag = String.fromCharCode(buf[rec]!, buf[rec + 1]!, buf[rec + 2]!, buf[rec + 3]!);
    tables.set(tag, { offset: view.getUint32(rec + 8, false), length: view.getUint32(rec + 12, false) });
  }
  const need = (tag: string) => {
    const t = tables.get(tag);
    if (!t) throw new Error(`ogCard: font missing table ${tag}`);
    return t;
  };

  const head = need("head");
  const unitsPerEm = view.getUint16(head.offset + 18, false);
  const indexToLocFormat = view.getInt16(head.offset + 50, false);

  const hhea = need("hhea");
  const ascent = view.getInt16(hhea.offset + 4, false);
  const descent = view.getInt16(hhea.offset + 6, false);
  const numHMetrics = view.getUint16(hhea.offset + 34, false);

  const maxp = need("maxp");
  const numGlyphs = view.getUint16(maxp.offset + 4, false);

  const hmtx = need("hmtx");
  const advances = new Uint16Array(numGlyphs);
  const lastAdv = numHMetrics > 0 ? view.getUint16(hmtx.offset + (numHMetrics - 1) * 4, false) : unitsPerEm;
  for (let g = 0; g < numGlyphs; g++) {
    advances[g] = g < numHMetrics ? view.getUint16(hmtx.offset + g * 4, false) : lastAdv;
  }

  const loca = need("loca");
  const glyf = need("glyf");
  const glyphOffsets = new Uint32Array(numGlyphs + 1);
  for (let g = 0; g <= numGlyphs; g++) {
    glyphOffsets[g] = indexToLocFormat === 0
      ? view.getUint16(loca.offset + g * 2, false) * 2
      : view.getUint32(loca.offset + g * 4, false);
  }

  // Parse cmap: prefer Format 12 (full Unicode), fallback to Format 4 (BMP).
  const cmap = need("cmap");
  const numSubtables = view.getUint16(cmap.offset + 2, false);
  let format12Off = -1;
  let format4Off = -1;
  for (let i = 0; i < numSubtables; i++) {
    const rec = cmap.offset + 4 + i * 8;
    const platformID = view.getUint16(rec, false);
    const encodingID = view.getUint16(rec + 2, false);
    const subOff = cmap.offset + view.getUint32(rec + 4, false);
    const fmtId = view.getUint16(subOff, false);
    if (fmtId === 12 && (platformID === 3 || platformID === 0)) format12Off = subOff;
    if (fmtId === 4 && (platformID === 3 && encodingID === 1 || platformID === 0) && format4Off < 0) format4Off = subOff;
  }

  const glyphId = (cp: number): number => {
    if (format12Off >= 0) {
      const nGroups = view.getUint32(format12Off + 12, false);
      let lo = 0;
      let hi = nGroups - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const gOff = format12Off + 16 + mid * 12;
        const start = view.getUint32(gOff, false);
        const end = view.getUint32(gOff + 4, false);
        if (cp < start) hi = mid - 1;
        else if (cp > end) lo = mid + 1;
        else return view.getUint32(gOff + 8, false) + (cp - start);
      }
      return 0;
    }
    if (format4Off >= 0 && cp <= 0xffff) {
      const segCount = view.getUint16(format4Off + 6, false) >>> 1;
      const endStart = format4Off + 14;
      const startStart = endStart + segCount * 2 + 2;
      const deltaStart = startStart + segCount * 2;
      const rangeStart = deltaStart + segCount * 2;
      let lo = 0;
      let hi = segCount - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const end = view.getUint16(endStart + mid * 2, false);
        if (cp > end) {
          lo = mid + 1;
          continue;
        }
        const start = view.getUint16(startStart + mid * 2, false);
        if (cp < start) {
          hi = mid - 1;
          continue;
        }
        const idRangeOff = view.getUint16(rangeStart + mid * 2, false);
        if (idRangeOff === 0) return (cp + view.getInt16(deltaStart + mid * 2, false)) & 0xffff;
        const gidPos = rangeStart + mid * 2 + idRangeOff + (cp - start) * 2;
        const rawGid = view.getUint16(gidPos, false);
        return rawGid === 0 ? 0 : (rawGid + view.getInt16(deltaStart + mid * 2, false)) & 0xffff;
      }
    }
    return 0;
  };

  // Parse optional kern Format 0 pair table into a fast lookup map.
  const kernPairs = new Map<number, number>();
  const kern = tables.get("kern");
  if (kern && kern.length >= 4) {
    const version = view.getUint16(kern.offset, false);
    const nTables = version === 0 ? view.getUint16(kern.offset + 2, false) : view.getUint32(kern.offset + 4, false);
    let pos = kern.offset + (version === 0 ? 4 : 8);
    for (let t = 0; t < nTables && pos + 6 <= kern.offset + kern.length; t++) {
      const subLen = version === 0 ? view.getUint16(pos + 2, false) : view.getUint32(pos, false);
      const coverage = version === 0 ? view.getUint16(pos + 4, false) : view.getUint16(pos + 4, false);
      const format = version === 0 ? coverage >>> 8 : coverage & 0xff;
      const isHorizontal = version === 0 ? (coverage & 1) !== 0 : (coverage & 0x8000) === 0;
      if (format === 0 && isHorizontal) {
        const hdr = version === 0 ? 6 : 8;
        const nPairs = view.getUint16(pos + hdr, false);
        let p = pos + hdr + 8;
        for (let i = 0; i < nPairs && p + 6 <= kern.offset + kern.length; i++, p += 6) {
          const left = view.getUint16(p, false);
          const right = view.getUint16(p + 2, false);
          const value = view.getInt16(p + 4, false);
          if (value !== 0) kernPairs.set(left * 65536 + right, value);
        }
      }
      if (subLen <= 0) break;
      pos += subLen;
    }
  }

  const contourCache = new Map<number, GlyphPoint[][]>();

  const readContours = (gid: number, depth = 0): GlyphPoint[][] => {
    if (gid < 0 || gid >= numGlyphs || depth > 8) return [];
    if (depth === 0) {
      const hit = contourCache.get(gid);
      if (hit) return hit;
    }
    const start = glyphOffsets[gid]!;
    const end = glyphOffsets[gid + 1]!;
    if (start >= end || glyf.offset + start + 10 > buf.length) return [];

    const off = glyf.offset + start;
    const numContours = view.getInt16(off, false);
    const out: GlyphPoint[][] = [];

    if (numContours > 0) {
      let p = off + 10;
      const endPts: number[] = [];
      for (let i = 0; i < numContours; i++, p += 2) endPts.push(view.getUint16(p, false));
      const numPts = endPts[numContours - 1]! + 1;
      const instrLen = view.getUint16(p, false);
      p += 2 + instrLen;

      const flags = new Uint8Array(numPts);
      for (let i = 0; i < numPts; ) {
        const f = buf[p++]!;
        flags[i++] = f;
        if (f & 8) {
          const rep = buf[p++]!;
          for (let r = 0; r < rep && i < numPts; r++) flags[i++] = f;
        }
      }

      const xs = new Int32Array(numPts);
      let x = 0;
      for (let i = 0; i < numPts; i++) {
        const f = flags[i]!;
        if (f & 2) {
          const dx = buf[p++]!;
          x += (f & 16) ? dx : -dx;
        } else if (!(f & 16)) {
          x += view.getInt16(p, false);
          p += 2;
        }
        xs[i] = x;
      }

      const ys = new Int32Array(numPts);
      let y = 0;
      for (let i = 0; i < numPts; i++) {
        const f = flags[i]!;
        if (f & 4) {
          const dy = buf[p++]!;
          y += (f & 32) ? dy : -dy;
        } else if (!(f & 32)) {
          y += view.getInt16(p, false);
          p += 2;
        }
        ys[i] = y;
      }

      let ptStart = 0;
      for (const ptEnd of endPts) {
        const contour: GlyphPoint[] = [];
        for (let i = ptStart; i <= ptEnd; i++) {
          contour.push({ x: xs[i]!, y: ys[i]!, on: (flags[i]! & 1) !== 0 });
        }
        if (contour.length >= 2) out.push(contour);
        ptStart = ptEnd + 1;
      }
    } else if (numContours < 0) {
      let p = off + 10;
      let more = true;
      while (more && p + 4 <= glyf.offset + end) {
        const flags = view.getUint16(p, false);
        const childGid = view.getUint16(p + 2, false);
        p += 4;
        let dx = 0;
        let dy = 0;
        if (flags & 1) {
          dx = (flags & 2) ? view.getInt16(p, false) : 0;
          dy = (flags & 2) ? view.getInt16(p + 2, false) : 0;
          p += 4;
        } else {
          dx = (flags & 2) ? view.getInt8(p) : 0;
          dy = (flags & 2) ? view.getInt8(p + 1) : 0;
          p += 2;
        }
        let a = 1;
        let b = 0;
        let c = 0;
        let d = 1;
        if (flags & 8) {
          a = d = view.getInt16(p, false) / 16384;
          p += 2;
        } else if (flags & 64) {
          a = view.getInt16(p, false) / 16384;
          d = view.getInt16(p + 2, false) / 16384;
          p += 4;
        } else if (flags & 128) {
          a = view.getInt16(p, false) / 16384;
          b = view.getInt16(p + 2, false) / 16384;
          c = view.getInt16(p + 4, false) / 16384;
          d = view.getInt16(p + 6, false) / 16384;
          p += 8;
        }
        for (const child of readContours(childGid, depth + 1)) {
          out.push(child.map((pt) => ({ x: a * pt.x + c * pt.y + dx, y: b * pt.x + d * pt.y + dy, on: pt.on })));
        }
        more = (flags & 32) !== 0;
      }
    }

    if (depth === 0) contourCache.set(gid, out);
    return out;
  };

  return {
    unitsPerEm,
    ascent,
    descent,
    glyphId,
    advance: (gid) => advances[gid] ?? 0,
    kerning: (l, r) => kernPairs.get(l * 65536 + r) ?? 0,
    contours: (gid) => readContours(gid, 0),
  };
}

interface FontPair {
  bold: TrueTypeFont;
  regular: TrueTypeFont;
  fallbackBold: TrueTypeFont | null;
  fallbackRegular: TrueTypeFont | null;
}

let cachedFonts: FontPair | null = null;

function fonts(): FontPair {
  if (cachedFonts) return cachedFonts;
  const bold = parseTrueType(brotliDecompressSync(Buffer.from(SPACE_GROTESK_BOLD_BR_B64, "base64")));
  const regular = parseTrueType(brotliDecompressSync(Buffer.from(SPACE_GROTESK_REGULAR_BR_B64, "base64")));
  let fallbackBold: TrueTypeFont | null = null;
  let fallbackRegular: TrueTypeFont | null = null;
  // Optional fallback to the shipped Liberation Sans TTFs for non-Latin scripts (Greek, Cyrillic, etc.).
  const py = pythonUnder(ROOT);
  if (py) {
    const dir = fontsIn(py.dir);
    const load = (file: string): TrueTypeFont | null => {
      const at = join(dir, file);
      if (!existsSync(at)) return null;
      try {
        return parseTrueType(readFileSync(at));
      } catch {
        return null;
      }
    };
    fallbackBold = load("LiberationSans-Bold.ttf");
    fallbackRegular = load("LiberationSans-Regular.ttf");
  }
  cachedFonts = { bold, regular, fallbackBold, fallbackRegular };
  return cachedFonts;
}

/* ------------------------------------------------------------ analytic rasterizer */

function flattenQuad(out: Segment[], x0: number, y0: number, cx: number, cy: number, x1: number, y1: number, depth = 0): void {
  const mx = (x0 + x1) * 0.5;
  const my = (y0 + y1) * 0.5;
  const err = Math.hypot(cx - mx, cy - my) * 0.5;
  if (err <= 0.12 || depth >= 8) {
    if (y0 !== y1 || x0 !== x1) out.push({ x0, y0, x1, y1 });
    return;
  }
  const ax = (x0 + cx) * 0.5;
  const ay = (y0 + cy) * 0.5;
  const bx = (cx + x1) * 0.5;
  const by = (cy + y1) * 0.5;
  const px = (ax + bx) * 0.5;
  const py = (ay + by) * 0.5;
  flattenQuad(out, x0, y0, ax, ay, px, py, depth + 1);
  flattenQuad(out, px, py, bx, by, x1, y1, depth + 1);
}

function glyphSegments(contours: GlyphPoint[][], ox: number, baselineY: number, scale: number): Segment[] {
  const segs: Segment[] = [];
  const px = (x: number) => ox + x * scale;
  const py = (y: number) => baselineY - y * scale;

  for (const pts of contours) {
    const n = pts.length;
    if (n < 2) continue;
    let startIdx = 0;
    let curX = 0;
    let curY = 0;
    const first = pts[0]!;
    const last = pts[n - 1]!;
    if (first.on) {
      curX = px(first.x);
      curY = py(first.y);
      startIdx = 1;
    } else if (last.on) {
      curX = px(last.x);
      curY = py(last.y);
      startIdx = 0;
    } else {
      curX = px((first.x + last.x) * 0.5);
      curY = py((first.y + last.y) * 0.5);
      startIdx = 0;
    }
    const initX = curX;
    const initY = curY;

    let i = startIdx;
    const endCount = startIdx === 1 ? n - 1 : n;
    let step = 0;
    while (step < endCount) {
      const pt = pts[i % n]!;
      i++;
      step++;
      if (pt.on) {
        const nx = px(pt.x);
        const ny = py(pt.y);
        if (nx !== curX || ny !== curY) segs.push({ x0: curX, y0: curY, x1: nx, y1: ny });
        curX = nx;
        curY = ny;
      } else {
        const cx = px(pt.x);
        const cy = py(pt.y);
        if (step < endCount) {
          const next = pts[i % n]!;
          if (next.on) {
            i++;
            step++;
            const nx = px(next.x);
            const ny = py(next.y);
            flattenQuad(segs, curX, curY, cx, cy, nx, ny);
            curX = nx;
            curY = ny;
          } else {
            const nx = px((pt.x + next.x) * 0.5);
            const ny = py((pt.y + next.y) * 0.5);
            flattenQuad(segs, curX, curY, cx, cy, nx, ny);
            curX = nx;
            curY = ny;
          }
        } else {
          flattenQuad(segs, curX, curY, cx, cy, initX, initY);
          curX = initX;
          curY = initY;
        }
      }
    }
    if (curX !== initX || curY !== initY) {
      segs.push({ x0: curX, y0: curY, x1: initX, y1: initY });
    }
  }
  return segs;
}

function polygonSegments(points: readonly Point[]): Segment[] {
  const segs: Segment[] = [];
  for (let i = 0; i < points.length; i++) {
    const a = points[i]!;
    const b = points[(i + 1) % points.length]!;
    if (a.x !== b.x || a.y !== b.y) segs.push({ x0: a.x, y0: a.y, x1: b.x, y1: b.y });
  }
  return segs;
}

function roundedRectSegments(x: number, y: number, w: number, h: number, r: number): Segment[] {
  const rad = Math.min(r, w * 0.5, h * 0.5);
  const segs: Segment[] = [];
  const x0 = x;
  const y0 = y;
  const x1 = x + w;
  const y1 = y + h;
  const arc = (cx: number, cy: number, a0: number, a1: number) => {
    const steps = 10;
    for (let i = 0; i < steps; i++) {
      const t0 = a0 + ((a1 - a0) * i) / steps;
      const t1 = a0 + ((a1 - a0) * (i + 1)) / steps;
      segs.push({
        x0: cx + Math.cos(t0) * rad,
        y0: cy + Math.sin(t0) * rad,
        x1: cx + Math.cos(t1) * rad,
        y1: cy + Math.sin(t1) * rad,
      });
    }
  };
  segs.push({ x0: x0 + rad, y0: y0, x1: x1 - rad, y1: y0 });
  arc(x1 - rad, y0 + rad, -Math.PI / 2, 0);
  segs.push({ x0: x1, y0: y0 + rad, x1: x1, y1: y1 - rad });
  arc(x1 - rad, y1 - rad, 0, Math.PI / 2);
  segs.push({ x0: x1 - rad, y0: y1, x1: x0 + rad, y1: y1 });
  arc(x0 + rad, y1 - rad, Math.PI / 2, Math.PI);
  segs.push({ x0: x0, y0: y1 - rad, x1: x0, y1: y0 + rad });
  arc(x0 + rad, y0 + rad, Math.PI, Math.PI * 1.5);
  return segs;
}

class Canvas {
  readonly width: number;
  readonly height: number;
  readonly rgb: Uint8Array;
  private readonly area: Float32Array;
  private readonly cover: Float32Array;

  constructor(width: number, height: number, fill: Rgb) {
    this.width = width;
    this.height = height;
    this.rgb = new Uint8Array(width * height * 3);
    for (let i = 0; i < width * height; i++) {
      this.rgb[i * 3] = fill[0];
      this.rgb[i * 3 + 1] = fill[1];
      this.rgb[i * 3 + 2] = fill[2];
    }
    this.area = new Float32Array(width + 2);
    this.cover = new Float32Array(width + 2);
  }

  /** Fill closed contours using exact analytic nonzero-winding scanline coverage. */
  fillSegments(segs: readonly Segment[], color: Rgb, opacity = 1): void {
    if (segs.length === 0 || opacity <= 0) return;
    let minY = this.height;
    let maxY = -1;
    let minX = this.width;
    let maxX = -1;
    for (const s of segs) {
      if (s.y0 === s.y1) continue;
      if (s.y0 < minY) minY = s.y0;
      if (s.y1 < minY) minY = s.y1;
      if (s.y0 > maxY) maxY = s.y0;
      if (s.y1 > maxY) maxY = s.y1;
      if (s.x0 < minX) minX = s.x0;
      if (s.x1 < minX) minX = s.x1;
      if (s.x0 > maxX) maxX = s.x0;
      if (s.x1 > maxX) maxX = s.x1;
    }
    const yStart = Math.max(0, Math.floor(minY));
    const yEnd = Math.min(this.height - 1, Math.floor(maxY));
    if (yStart > yEnd) return;
    const xStart = Math.max(0, Math.floor(minX));
    const xEnd = Math.min(this.width - 1, Math.ceil(maxX));
    if (xStart > xEnd) return;

    const area = this.area;
    const cover = this.cover;
    const [cr, cg, cb] = color;

    for (let y = yStart; y <= yEnd; y++) {
      area.fill(0, xStart, xEnd + 2);
      cover.fill(0, xStart, xEnd + 2);
      const yTop = y;
      const yBot = y + 1;

      for (const s of segs) {
        if (s.y0 === s.y1) continue;
        let ax: number;
        let ay: number;
        let bx: number;
        let by: number;
        let dir: number;
        if (s.y1 > s.y0) {
          ax = s.x0;
          ay = s.y0;
          bx = s.x1;
          by = s.y1;
          dir = 1;
        } else {
          ax = s.x1;
          ay = s.y1;
          bx = s.x0;
          by = s.y0;
          dir = -1;
        }
        if (by <= yTop || ay >= yBot) continue;

        const sy0 = ay < yTop ? yTop : ay;
        const sy1 = by > yBot ? yBot : by;
        const invDy = 1 / (by - ay);
        const sx0 = ax + (bx - ax) * (sy0 - ay) * invDy;
        const sx1 = ax + (bx - ax) * (sy1 - ay) * invDy;

        if (sx0 === sx1) {
          const ix = Math.floor(sx0);
          const subDy = (sy1 - sy0) * dir;
          if (ix < 0) {
            cover[0]! += subDy;
          } else if (ix < this.width) {
            area[ix]! += (1 - (sx0 - ix)) * subDy;
            cover[ix + 1]! += subDy;
          }
          continue;
        }

        const xLo = Math.min(sx0, sx1);
        const xHi = Math.max(sx0, sx1);
        const colStart = Math.floor(xLo);
        const colEnd = Math.ceil(xHi) - 1;
        const invDx = 1 / (sx1 - sx0);
        const leftToRight = sx1 > sx0;

        for (let col = colStart; col <= colEnd; col++) {
          const px0 = leftToRight ? Math.max(sx0, col) : Math.min(sx0, col + 1);
          const px1 = leftToRight ? Math.min(sx1, col + 1) : Math.max(sx1, col);
          if (px0 === px1) continue;
          const py0 = sy0 + (sy1 - sy0) * (px0 - sx0) * invDx;
          const py1 = sy0 + (sy1 - sy0) * (px1 - sx0) * invDx;
          const subDy = (py1 - py0) * dir;
          if (col < 0) {
            cover[0]! += subDy;
          } else if (col < this.width) {
            const midX = (px0 + px1) * 0.5 - col;
            area[col]! += (1 - midX) * subDy;
            cover[col + 1]! += subDy;
          }
        }
      }

      let winding = xStart === 0 ? 0 : cover[0]!;
      const rowOff = y * this.width * 3;
      for (let x = xStart; x <= xEnd; x++) {
        winding += cover[x]!;
        const cov = Math.min(1, Math.abs(winding + area[x]!)) * opacity;
        if (cov <= 0.002) continue;
        const idx = rowOff + x * 3;
        if (cov >= 0.998) {
          this.rgb[idx] = cr;
          this.rgb[idx + 1] = cg;
          this.rgb[idx + 2] = cb;
        } else {
          const inv = 1 - cov;
          this.rgb[idx] = Math.round(this.rgb[idx]! * inv + cr * cov);
          this.rgb[idx + 1] = Math.round(this.rgb[idx + 1]! * inv + cg * cov);
          this.rgb[idx + 2] = Math.round(this.rgb[idx + 2]! * inv + cb * cov);
        }
      }
    }
  }

  fillRoundedRect(x: number, y: number, w: number, h: number, r: number, color: Rgb, opacity = 1): void {
    this.fillSegments(roundedRectSegments(x, y, w, h, r), color, opacity);
  }

  strokeRoundedRect(x: number, y: number, w: number, h: number, r: number, strokeWidth: number, color: Rgb, opacity = 1): void {
    const outer = roundedRectSegments(x, y, w, h, r);
    // Reverse inner contour so nonzero winding punches out the interior cleanly.
    const inner = roundedRectSegments(x + strokeWidth, y + strokeWidth, w - strokeWidth * 2, h - strokeWidth * 2, Math.max(0, r - strokeWidth))
      .reverse()
      .map((s) => ({ x0: s.x1, y0: s.y1, x1: s.x0, y1: s.y0 }));
    this.fillSegments([...outer, ...inner], color, opacity);
  }

  fillCircle(cx: number, cy: number, radius: number, color: Rgb, opacity = 1): void {
    const pts: Point[] = [];
    const steps = 28;
    for (let i = 0; i < steps; i++) {
      const a = (i / steps) * Math.PI * 2;
      pts.push({ x: cx + Math.cos(a) * radius, y: cy + Math.sin(a) * radius });
    }
    this.fillSegments(polygonSegments(pts), color, opacity);
  }
}

/* ------------------------------------------------------------ text layout */

/** Normalize common Unicode punctuation so typographic quotes and spaces render cleanly across Latin subsets. */
function normalizeText(input: string): string {
  return input
    .replace(/[\u2018\u2019\u201A\u2032]/g, "'")
    .replace(/[\u201C\u201D\u201E\u2033]/g, '"')
    .replace(/[\u00A0\u2000-\u200B\u202F\u205F\u3000]/g, " ")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

interface GlyphRunItem {
  font: TrueTypeFont;
  gid: number;
  x: number;
  scale: number;
}

function layoutLine(
  text: string,
  primary: TrueTypeFont,
  fallback: TrueTypeFont | null,
  fontSize: number,
  trackingPx: number,
): { items: GlyphRunItem[]; width: number } {
  const items: GlyphRunItem[] = [];
  let cursor = 0;
  let prevFont: TrueTypeFont | null = null;
  let prevGid = 0;

  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp < 32) continue;
    let font = primary;
    let gid = primary.glyphId(cp);
    if (gid === 0 && cp !== 32) {
      if (fallback) {
        const fbGid = fallback.glyphId(cp);
        if (fbGid !== 0) {
          font = fallback;
          gid = fbGid;
        }
      }
      // Skip unsupported symbols (e.g. emoji) cleanly instead of drawing empty tofu boxes.
      if (gid === 0) continue;
    }
    const scale = fontSize / font.unitsPerEm;
    if (prevFont === font && prevGid !== 0 && gid !== 0) {
      cursor += font.kerning(prevGid, gid) * scale;
    }
    items.push({ font, gid, x: cursor, scale });
    cursor += font.advance(gid) * scale + trackingPx;
    prevFont = font;
    prevGid = gid;
  }
  if (items.length > 0) cursor -= trackingPx;
  return { items, width: Math.max(0, cursor) };
}

function measureWidth(text: string, primary: TrueTypeFont, fallback: TrueTypeFont | null, fontSize: number, trackingPx: number): number {
  return layoutLine(text, primary, fallback, fontSize, trackingPx).width;
}

function drawText(
  canvas: Canvas,
  text: string,
  x: number,
  baselineY: number,
  primary: TrueTypeFont,
  fallback: TrueTypeFont | null,
  fontSize: number,
  trackingPx: number,
  color: Rgb,
): number {
  const { items, width } = layoutLine(text, primary, fallback, fontSize, trackingPx);
  const segs: Segment[] = [];
  for (const item of items) {
    const contours = item.font.contours(item.gid);
    if (contours.length === 0) continue;
    for (const s of glyphSegments(contours, x + item.x, baselineY, item.scale)) segs.push(s);
  }
  canvas.fillSegments(segs, color, 1);
  return width;
}

function truncateLine(text: string, primary: TrueTypeFont, fallback: TrueTypeFont | null, fontSize: number, trackingPx: number, maxWidth: number): string {
  const ellipsis = "…";
  if (measureWidth(text, primary, fallback, fontSize, trackingPx) <= maxWidth) return text;
  const chars = [...text];
  while (chars.length > 1) {
    chars.pop();
    let stem = chars.join("").trimEnd();
    // Avoid leaving a 1-2 character word stub right before the ellipsis when a cleaner word boundary is nearby.
    const lastSpace = stem.lastIndexOf(" ");
    if (lastSpace > 0 && stem.length - lastSpace - 1 <= 2) {
      stem = stem.slice(0, lastSpace).trimEnd();
    }
    const candidate = `${stem}${ellipsis}`;
    if (measureWidth(candidate, primary, fallback, fontSize, trackingPx) <= maxWidth) return candidate;
  }
  return ellipsis;
}

function wrapText(
  raw: string,
  primary: TrueTypeFont,
  fallback: TrueTypeFont | null,
  fontSize: number,
  trackingPx: number,
  maxWidth: number,
  maxLines: number,
): { lines: string[]; truncated: boolean } {
  const text = normalizeText(raw) || "Untitled part";
  const words = text.split(" ");
  const lines: string[] = [];
  let cur = "";
  let truncated = false;

  const pushHard = (word: string) => {
    let rest = word;
    while (rest.length > 0) {
      if (lines.length === maxLines - 1) {
        lines.push(truncateLine(rest, primary, fallback, fontSize, trackingPx, maxWidth));
        truncated = true;
        return;
      }
      const chars = [...rest];
      let cut = chars.length;
      while (cut > 1 && measureWidth(chars.slice(0, cut).join(""), primary, fallback, fontSize, trackingPx) > maxWidth) cut--;
      lines.push(chars.slice(0, cut).join(""));
      rest = chars.slice(cut).join("");
    }
  };

  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    const next = cur ? `${cur} ${word}` : word;
    if (measureWidth(next, primary, fallback, fontSize, trackingPx) <= maxWidth) {
      cur = next;
      continue;
    }
    if (cur) {
      if (lines.length === maxLines - 1) {
        const remaining = words.slice(i).join(" ");
        lines.push(truncateLine(`${cur} ${remaining}`, primary, fallback, fontSize, trackingPx, maxWidth));
        truncated = true;
        cur = "";
        break;
      }
      lines.push(cur);
      cur = "";
    }
    if (measureWidth(word, primary, fallback, fontSize, trackingPx) <= maxWidth) {
      cur = word;
    } else {
      pushHard(word);
      if (truncated) break;
    }
  }
  if (cur) lines.push(cur);

  // Balance two-line wraps so a short orphan word does not hang awkwardly alone when a cleaner split fits.
  if (!truncated && lines.length === 2) {
    const all = text.split(" ");
    let bestSplit = -1;
    let bestDiff = Math.abs(
      measureWidth(lines[0]!, primary, fallback, fontSize, trackingPx) -
      measureWidth(lines[1]!, primary, fallback, fontSize, trackingPx),
    );
    for (let k = 1; k < all.length; k++) {
      const a = all.slice(0, k).join(" ");
      const b = all.slice(k).join(" ");
      const wa = measureWidth(a, primary, fallback, fontSize, trackingPx);
      const wb = measureWidth(b, primary, fallback, fontSize, trackingPx);
      if (wa <= maxWidth && wb <= maxWidth && wa >= wb * 0.8) {
        const diff = Math.abs(wa - wb);
        if (diff + 12 < bestDiff) {
          bestDiff = diff;
          bestSplit = k;
        }
      }
    }
    if (bestSplit > 0) {
      lines[0] = all.slice(0, bestSplit).join(" ");
      lines[1] = all.slice(bestSplit).join(" ");
    }
  }

  return { lines: lines.slice(0, maxLines), truncated };
}

function chooseTitleLayout(title: string, f: FontPair, maxWidth: number): { lines: string[]; fontSize: number; lineHeight: number; tracking: number } {
  const candidates: Array<{ fontSize: number; lineHeight: number; maxLines: number }> = [
    { fontSize: 58, lineHeight: 64, maxLines: 2 },
    { fontSize: 50, lineHeight: 56, maxLines: 2 },
    { fontSize: 44, lineHeight: 50, maxLines: 3 },
    { fontSize: 39, lineHeight: 45, maxLines: 3 },
  ];
  for (const c of candidates) {
    const tracking = -c.fontSize * 0.024;
    const wrapped = wrapText(title, f.bold, f.fallbackBold, c.fontSize, tracking, maxWidth, c.maxLines);
    if (!wrapped.truncated) {
      return { lines: wrapped.lines, fontSize: c.fontSize, lineHeight: c.lineHeight, tracking };
    }
  }
  const last = candidates[candidates.length - 1]!;
  const tracking = -last.fontSize * 0.024;
  const wrapped = wrapText(title, f.bold, f.fallbackBold, last.fontSize, tracking, maxWidth, last.maxLines);
  return { lines: wrapped.lines, fontSize: last.fontSize, lineHeight: last.lineHeight, tracking };
}

/* ------------------------------------------------------------ brand mark */

function parseHexRgb(hex: string): Rgb | null {
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const v = Number.parseInt(m[1]!, 16);
  return [(v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff];
}

function drawBrandLogo(canvas: Canvas, logo: Brand["logo"], x: number, y: number, size: number): void {
  const vb = logo.viewBox.trim().split(/[\s,]+/).map(Number);
  const vx = vb[0] ?? 0;
  const vy = vb[1] ?? 0;
  const vw = vb[2] || 24;
  const vh = vb[3] || 24;
  const scale = size / Math.max(vw, vh);
  const ox = x + (size - vw * scale) * 0.5;
  const oy = y + (size - vh * scale) * 0.5;

  const polyRegex = /<polygon\b([^>]*)\/?>/gi;
  for (const match of logo.body.matchAll(polyRegex)) {
    const attrs = match[1] ?? "";
    const ptsAttr = /\bpoints="([^"]+)"/i.exec(attrs)?.[1];
    if (!ptsAttr) continue;
    const nums = ptsAttr.trim().split(/[\s,]+/).map(Number);
    const pts: Point[] = [];
    for (let i = 0; i + 1 < nums.length; i += 2) {
      if (Number.isFinite(nums[i]) && Number.isFinite(nums[i + 1])) {
        pts.push({ x: ox + (nums[i]! - vx) * scale, y: oy + (nums[i + 1]! - vy) * scale });
      }
    }
    if (pts.length < 3) continue;

    const cls = /\bclass="([^"]+)"/i.exec(attrs)?.[1] ?? "";
    const fillAttr = /\bfill="([^"]+)"/i.exec(attrs)?.[1] ?? "";
    const opAttr = /\bopacity="([^"]+)"/i.exec(attrs)?.[1];
    const opacity = opAttr !== undefined ? Number(opAttr) : 1;

    let color: Rgb;
    const explicit = parseHexRgb(fillAttr);
    if (explicit) {
      color = explicit;
    } else if (cls.split(/\s+/).includes("foreground")) {
      color = LOGO_WHITE;
    } else if (opacity >= 0.7) {
      color = LOGO_MAIN;
    } else if (opacity >= 0.45) {
      color = LOGO_LIGHT;
    } else {
      color = LOGO_DEEP;
    }
    canvas.fillSegments(polygonSegments(pts), color, 1);
  }
}

/* ------------------------------------------------------------ 3D showcase */

/**
 * Classify pixels from `engine/cad/pictures.cpp` background (`#15171b`) and
 * perspective floor grid (`#1d2026` minor, `#2a2e36` major). Even pure-black
 * filament renders lighter on lit faces (lifted by DARK_FLOOR) and darker on
 * crease edges (`#0a0c10`), so it sits strictly outside this ramp.
 */
function isEngineBgOrGrid(r: number, g: number, b: number, corner: Rgb): boolean {
  if (Math.abs(r - corner[0]) <= 5 && Math.abs(g - corner[1]) <= 5 && Math.abs(b - corner[2]) <= 5) {
    return true;
  }
  return (
    r >= 19 &&
    r <= 45 &&
    g >= 21 &&
    g <= 49 &&
    b >= 25 &&
    b <= 57 &&
    g >= r - 1 &&
    b >= g - 1 &&
    g - r <= 6 &&
    b - g <= 10
  );
}

/**
 * Build a soft 0..1 backdrop mask for `img` by flood-filling background/grid
 * pixels from the image border, plus interior pockets that match the pure
 * `#15171b`..`#1d2026` backdrop (openings like wheel spokes or handle arches).
 * Keeping dark shadowed part faces out of this mask prevents studio backlight
 * tint from bleeding onto black-filament models.
 */
function buildBackdropMask(img: DecodedImage, corner: Rgb): Float32Array {
  const { width, height, rgba } = img;
  const total = width * height;
  const mask = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;

  const trySeed = (idx: number) => {
    if (mask[idx]) return;
    const p = idx * 4;
    if (rgba[p + 3]! < 16 || isEngineBgOrGrid(rgba[p]!, rgba[p + 1]!, rgba[p + 2]!, corner)) {
      mask[idx] = 1;
      queue[tail++] = idx;
    }
  };

  for (let x = 0; x < width; x++) {
    trySeed(x);
    trySeed((height - 1) * width + x);
  }
  for (let y = 1; y < height - 1; y++) {
    trySeed(y * width);
    trySeed(y * width + width - 1);
  }

  while (head < tail) {
    const idx = queue[head++]!;
    const x = idx % width;
    const y = (idx - x) / width;
    if (x > 0) trySeed(idx - 1);
    if (x + 1 < width) trySeed(idx + 1);
    if (y > 0) trySeed(idx - width);
    if (y + 1 < height) trySeed(idx + width);
  }

  // Also include interior cutouts strictly matching the base background or minor grid (below dark-filament shadow range).
  for (let i = 0; i < total; i++) {
    if (mask[i]) continue;
    const p = i * 4;
    const r = rgba[p]!;
    const g = rgba[p + 1]!;
    const b = rgba[p + 2]!;
    if (
      r >= 20 &&
      r <= 31 &&
      g >= 22 &&
      g <= 34 &&
      b >= 26 &&
      b <= 40 &&
      g >= r &&
      b >= g &&
      g - r <= 4 &&
      b - g <= 7
    ) {
      mask[i] = 1;
    }
  }

  // Smooth one pixel around silhouettes so anti-aliased part edges transition cleanly without a harsh halo.
  const soft = new Float32Array(total);
  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - 1);
    const y1 = Math.min(height - 1, y + 1);
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      if (mask[idx] === 0) continue;
      const x0 = Math.max(0, x - 1);
      const x1 = Math.min(width - 1, x + 1);
      let sum = 0;
      let count = 0;
      for (let yy = y0; yy <= y1; yy++) {
        const ro = yy * width;
        for (let xx = x0; xx <= x1; xx++) {
          sum += mask[ro + xx]!;
          count++;
        }
      }
      soft[idx] = sum / count;
    }
  }
  return soft;
}

function sampleBackdrop(mask: Float32Array, width: number, height: number, sx: number, sy: number): number {
  if (sx < 0 || sy < 0 || sx > width - 1 || sy > height - 1) return 1;
  const ix = Math.floor(sx);
  const iy = Math.floor(sy);
  const nx = Math.min(width - 1, ix + 1);
  const ny = Math.min(height - 1, iy + 1);
  const fx = sx - ix;
  const fy = sy - iy;
  const w00 = (1 - fx) * (1 - fy);
  const w10 = fx * (1 - fy);
  const w01 = (1 - fx) * fy;
  const w11 = fx * fy;
  return (
    mask[iy * width + ix]! * w00 +
    mask[iy * width + nx]! * w10 +
    mask[ny * width + ix]! * w01 +
    mask[ny * width + nx]! * w11
  );
}

function detectPartBounds(img: DecodedImage): { minX: number; minY: number; maxX: number; maxY: number; meanLuma: number } {
  const { width, height, rgba } = img;
  const corner: Rgb = [rgba[0] ?? 21, rgba[1] ?? 23, rgba[2] ?? 27];
  const rowCounts = new Int32Array(height);
  const colCounts = new Int32Array(width);
  let fgCount = 0;
  let lumaSum = 0;

  for (let y = 0; y < height; y++) {
    const rowOff = y * width * 4;
    for (let x = 0; x < width; x++) {
      const i = rowOff + x * 4;
      const a = rgba[i + 3]!;
      if (a < 16) continue;
      const r = rgba[i]!;
      const g = rgba[i + 1]!;
      const b = rgba[i + 2]!;
      if (!isEngineBgOrGrid(r, g, b, corner)) {
        rowCounts[y]!++;
        colCounts[x]!++;
        fgCount++;
        lumaSum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
      }
    }
  }

  const threshold = fgCount > 40 ? 2 : 1;
  let minX = width;
  let maxX = -1;
  let minY = height;
  let maxY = -1;
  for (let x = 0; x < width; x++) {
    if (colCounts[x]! >= threshold) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
    }
  }
  for (let y = 0; y < height; y++) {
    if (rowCounts[y]! >= threshold) {
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }

  if (maxX <= minX || maxY <= minY) {
    return { minX: 0, minY: 0, maxX: width - 1, maxY: height - 1, meanLuma: 128 };
  }
  return { minX, minY, maxX, maxY, meanLuma: fgCount > 0 ? lumaSum / fgCount : 128 };
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function sampleImage(img: DecodedImage, sx: number, sy: number, scale: number, out: [number, number, number]): void {
  const { width, height, rgba } = img;
  const cx = Math.max(0, Math.min(width - 1, sx));
  const cy = Math.max(0, Math.min(height - 1, sy));

  // When downscaling, average a 2x2 footprint so crisp CAD crease lines stay sharp without shimmer.
  if (scale < 0.92) {
    const half = 0.5 / scale;
    const x0 = Math.max(0, Math.floor(cx - half));
    const x1 = Math.min(width - 1, Math.ceil(cx + half));
    const y0 = Math.max(0, Math.floor(cy - half));
    const y1 = Math.min(height - 1, Math.ceil(cy + half));
    let r = 0;
    let g = 0;
    let b = 0;
    let n = 0;
    for (let y = y0; y <= y1; y++) {
      const ro = y * width * 4;
      for (let x = x0; x <= x1; x++) {
        const i = ro + x * 4;
        r += rgba[i]!;
        g += rgba[i + 1]!;
        b += rgba[i + 2]!;
        n++;
      }
    }
    const inv = 1 / Math.max(1, n);
    out[0] = r * inv;
    out[1] = g * inv;
    out[2] = b * inv;
    return;
  }

  const ix = Math.floor(cx);
  const iy = Math.floor(cy);
  const nx = Math.min(width - 1, ix + 1);
  const ny = Math.min(height - 1, iy + 1);
  const fx = cx - ix;
  const fy = cy - iy;
  const a = (iy * width + ix) * 4;
  const b = (iy * width + nx) * 4;
  const c = (ny * width + ix) * 4;
  const d = (ny * width + nx) * 4;
  const w00 = (1 - fx) * (1 - fy);
  const w10 = fx * (1 - fy);
  const w01 = (1 - fx) * fy;
  const w11 = fx * fy;
  out[0] = rgba[a]! * w00 + rgba[b]! * w10 + rgba[c]! * w01 + rgba[d]! * w11;
  out[1] = rgba[a + 1]! * w00 + rgba[b + 1]! * w10 + rgba[c + 1]! * w01 + rgba[d + 1]! * w11;
  out[2] = rgba[a + 2]! * w00 + rgba[b + 2]! * w10 + rgba[c + 2]! * w01 + rgba[d + 2]! * w11;
}

function compositePartShowcase(canvas: Canvas, img: DecodedImage): void {
  const bounds = detectPartBounds(img);
  const corner: Rgb = [img.rgba[0] ?? 21, img.rgba[1] ?? 23, img.rgba[2] ?? 27];
  const backdrop = buildBackdropMask(img, corner);
  const partW = Math.max(1, bounds.maxX - bounds.minX + 1);
  const partH = Math.max(1, bounds.maxY - bounds.minY + 1);
  const partCx = (bounds.minX + bounds.maxX) * 0.5;
  const partCy = (bounds.minY + bounds.maxY) * 0.5;

  const stageLeft = 582;
  const stageRight = 1154;
  const stageTop = 44;
  const stageBottom = 586;
  const stageW = stageRight - stageLeft;
  const stageH = stageBottom - stageTop;
  const stageCx = (stageLeft + stageRight) * 0.5;
  const stageCy = (stageTop + stageBottom) * 0.5;

  const scale = Math.min(stageW / partW, stageH / partH, 1.35);
  const darkPart = bounds.meanLuma < 86;
  // Give dark-filament models a stronger cool studio backlight so matte-black silhouettes separate crisply.
  const glowR = darkPart ? 30 : 20;
  const glowG = darkPart ? 37 : 25;
  const glowB = darkPart ? 50 : 35;

  const sample: [number, number, number] = [0, 0, 0];
  const curtainStart = 420;
  const curtainEnd = 574;

  for (let y = 0; y < OG_HEIGHT; y++) {
    const rowOff = y * OG_WIDTH * 3;
    const dyGlow = (y - (stageCy - 12)) / 290;
    for (let x = curtainStart; x < OG_WIDTH; x++) {
      const fadeX = smoothstep(curtainStart, curtainEnd, x);
      const sx = partCx + (x - stageCx) / scale;
      const sy = partCy + (y - stageCy) / scale;

      let r = corner[0];
      let g = corner[1];
      let b = corner[2];
      if (sx >= 0 && sx <= img.width - 1 && sy >= 0 && sy <= img.height - 1) {
        sampleImage(img, sx, sy, scale, sample);
        r = sample[0];
        g = sample[1];
        b = sample[2];
      }

      const bgW = sampleBackdrop(backdrop, img.width, img.height, sx, sy);
      const dxGlow = (x - stageCx) / 355;
      const d2 = dxGlow * dxGlow + dyGlow * dyGlow;
      const glow = Math.exp(-d2 * 1.05);
      // Gently vignette far outer background corners down toward obsidian while brightening the studio halo behind the part.
      const edgeDim = smoothstep(1.15, 2.85, d2) * 0.36;

      if (bgW > 0) {
        const bgR = (r + glowR * glow) * (1 - edgeDim) + BG_OBS[0] * edgeDim;
        const bgG = (g + glowG * glow) * (1 - edgeDim) + BG_OBS[1] * edgeDim;
        const bgB = (b + glowB * glow) * (1 - edgeDim) + BG_OBS[2] * edgeDim;
        r = r * (1 - bgW) + bgR * bgW;
        g = g * (1 - bgW) + bgG * bgW;
        b = b * (1 - bgW) + bgB * bgW;
      }

      if (darkPart && bgW < 0.5) {
        // Subtle shadow-detail lift on dark filament models so sculpted edges stay clear after social-card compression.
        const fgW = 1 - bgW * 2;
        const lift = (v: number) => (v > 22 ? Math.pow(v / 255, 0.9) * 255 : v);
        r = r * (1 - fgW * 0.65) + lift(r) * (fgW * 0.65);
        g = g * (1 - fgW * 0.65) + lift(g) * (fgW * 0.65);
        b = b * (1 - fgW * 0.65) + lift(b) * (fgW * 0.65);
      }

      const outR = BG_OBS[0] * (1 - fadeX) + r * fadeX;
      const outG = BG_OBS[1] * (1 - fadeX) + g * fadeX;
      const outB = BG_OBS[2] * (1 - fadeX) + b * fadeX;

      const idx = rowOff + x * 3;
      canvas.rgb[idx] = Math.max(0, Math.min(255, Math.round(outR)));
      canvas.rgb[idx + 1] = Math.max(0, Math.min(255, Math.round(outG)));
      canvas.rgb[idx + 2] = Math.max(0, Math.min(255, Math.round(outB)));
    }
  }
}

/* ------------------------------------------------------------ public API */

const fmtDim = (n: number) => (Math.abs(n) >= 100 ? String(Math.round(n)) : fmt(n, 1));

/** Render a branded 1200x630 Open Graph PNG card from `part.png` and published part metadata. */
export function renderOgCard(partPng: Uint8Array, part: OgPartInfo, opts: OgCardOptions = {}): Uint8Array {
  const f = fonts();
  const b = opts.brand ?? brand();
  const hasProgram = opts.hasProgram ?? part.sliders.length > 0;
  const img = decodePng(partPng);
  const canvas = new Canvas(OG_WIDTH, OG_HEIGHT, BG_OBS);

  compositePartShowcase(canvas, img);

  const leftX = 72;
  const maxTextW = 472;

  const logoSize = 34;
  const wordmarkSize = 31;
  const brandRowH = logoSize;

  const title = chooseTitleLayout(part.name, f, maxTextW);

  const metaLines: string[] = [];
  const piecesText = plural(Math.max(1, Math.round(part.pieces)), "piece");
  metaLines.push(part.sliders.length > 0 ? `${plural(part.sliders.length, "slider")} · ${piecesText}` : piecesText);
  const hasDims = part.size.some((n) => Number.isFinite(n) && n > 0);
  if (hasDims) {
    metaLines.push(`${part.size.map((n) => fmtDim(Math.max(0, n))).join(" × ")} mm`);
  }

  const metaSize = 21.5;
  const metaLineStep = 31;
  const pillH = 40;
  const gapBrandToTitle = 38;
  const gapTitleToMeta = 26;
  const gapMetaToPill = 30;

  const titleBlockH = title.lines.length * title.lineHeight;
  const metaBlockH = (metaLines.length - 1) * metaLineStep + 22;
  const totalH = brandRowH + gapBrandToTitle + titleBlockH + gapTitleToMeta + metaBlockH + gapMetaToPill + pillH;

  let cursorY = Math.max(54, Math.round((OG_HEIGHT - totalH) * 0.5) - 4);

  // 1. Brand mark + wordmark
  drawBrandLogo(canvas, b.logo, leftX, cursorY, logoSize);
  drawText(
    canvas,
    b.name,
    leftX + logoSize + 14,
    cursorY + Math.round(logoSize * 0.74),
    f.bold,
    f.fallbackBold,
    wordmarkSize,
    -0.5,
    TEXT_PRIMARY,
  );
  cursorY += brandRowH + gapBrandToTitle;

  // 2. Part title
  const titleAscent = Math.round((f.bold.ascent / f.bold.unitsPerEm) * title.fontSize * 0.82);
  for (let i = 0; i < title.lines.length; i++) {
    drawText(
      canvas,
      title.lines[i]!,
      leftX,
      cursorY + titleAscent + i * title.lineHeight,
      f.bold,
      f.fallbackBold,
      title.fontSize,
      title.tracking,
      TEXT_PRIMARY,
    );
  }
  cursorY += titleBlockH + gapTitleToMeta;

  // 3. Compact metadata lines
  const metaAscent = Math.round((f.regular.ascent / f.regular.unitsPerEm) * metaSize * 0.82);
  for (let i = 0; i < metaLines.length; i++) {
    drawText(
      canvas,
      metaLines[i]!,
      leftX,
      cursorY + metaAscent + i * metaLineStep,
      f.regular,
      f.fallbackRegular,
      metaSize,
      -0.1,
      i === 0 ? TEXT_MUTED : TEXT_DIM,
    );
  }
  cursorY += metaBlockH + gapMetaToPill;

  // 4. Bottom pill badge
  const pillText = hasProgram ? "build123d Python · STL & 3MF" : "Free 3D-printable part";
  const pillFontSize = 17.5;
  const pillTextW = measureWidth(pillText, f.regular, f.fallbackRegular, pillFontSize, 0);
  const dotSpace = hasProgram ? 18 : 0;
  const pillPadX = 18;
  const pillW = Math.min(maxTextW, Math.round(pillPadX * 2 + dotSpace + pillTextW));
  const pillR = pillH / 2;

  canvas.fillRoundedRect(leftX, cursorY, pillW, pillH, pillR, hasProgram ? PILL_PROG_BG : PILL_FREE_BG, 1);
  canvas.strokeRoundedRect(leftX, cursorY, pillW, pillH, pillR, 1.2, hasProgram ? PILL_PROG_BORDER : PILL_FREE_BORDER, 1);
  if (hasProgram) {
    canvas.fillCircle(leftX + pillPadX + 4, cursorY + pillH * 0.5, 4, ACCENT, 1);
  }
  drawText(
    canvas,
    pillText,
    leftX + pillPadX + dotSpace,
    cursorY + Math.round(pillH * 0.5 + pillFontSize * 0.35),
    f.regular,
    f.fallbackRegular,
    pillFontSize,
    0,
    hasProgram ? PILL_PROG_TEXT : TEXT_MUTED,
  );

  return encodeRgbPng(canvas.rgb, OG_WIDTH, OG_HEIGHT);
}

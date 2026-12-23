import { readFileSync, realpathSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, extname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { BUILD123D } from "../cad/build123d/names";
import { fontHint } from "../cad/build123d/run";
import { aboutModel } from "../cad/import/convert";
import { inBox } from "../engine/build/box";
import { pathProblem } from "../store/files";
import { PAGES, PICTURE, type PdfRead, pdfText, readPdf, type Region, regionProblem, regionWords } from "./pdf";

/**
 * CAD-specific asset inspection (`inspect_file`) over a document's workspace
 * folder, keeping only what native coding-agent file tools lack:
 * - PDF page rendering & zoomed region crops via pypdfium2 (`readPdf`)
 * - High-resolution PNG/JPEG zoomed region crops via the native engine (`picture.cpp`)
 * - TrueType/OpenType (`.ttf`/`.otf`) font family & style extraction (`fontName`)
 * - CAD model metadata (`aboutModel` for STEP/STL/3MF/OBJ/etc.)
 */

const FONTS = new Set([".ttf", ".otf"]);

/** Image extensions `inspect_file` and `read_document` show directly as images. */
export const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

/** Image MIME types the native engine crops via `pictureArea`. */
const AREAS: ReadonlySet<string | undefined> = new Set(["image/png", "image/jpeg"]);

/** Max magnification factor when zooming an image region. */
const ENLARGED = 4;

export const inspectFileSchema = z
  .object({
    path: z.string().describe("project path (PDF, PNG/JPEG, .ttf/.otf, CAD)"),
    pages: z.string().optional().describe(`PDF pages, e.g. "1" or "1-4" (max ${PAGES})`),
    search: z.string().min(1).optional().describe("PDF text search"),
    region: z
      .array(z.number().min(0).max(1))
      .length(4)
      .optional()
      .describe("crop [l, t, r, b] in 0..1"),
    grid: z.boolean().optional().describe("pixel grid (PNG/JPEG)"),
    brighten: z.boolean().optional().describe("lift darks (PNG/JPEG)"),
  })
  .strict();

export type InspectFileArgs = z.infer<typeof inspectFileSchema>;

export const inspectFileDescription = (shown: string) =>
  `Inspect binary/CAD assets: render PDF pages (max ${PAGES}, text + images ${shown}), zoom into image/PDF regions, overlay a numbered pixel grid or brighten dark photos (PNG/JPEG), read font names (.ttf/.otf), or CAD metadata. Use native tools for text/code.`;

/** A picture or PDF rendered by `inspect_file` for MCP to return as image blocks. */
export type Shown =
  | { kind: "image"; mimeType: string; path: string; data: Uint8Array; words?: string }
  | { kind: "pdf"; path: string; read: PdfRead };

class FileError extends Error {
  readonly code: string;
  constructor(message: string, code: string) {
    super(message);
    this.code = code;
  }
}

const codeOf = (e: unknown) => (e && typeof e === "object" && "code" in e ? (e as { code: unknown }).code : undefined);
const notFound = (path: string) => new FileError(`File not found: ${path}`, "ENOENT");

/** Parse `pages` ("1" or "2-5") into a 1-based starting page and bounded page count. */
function parsePages(pages: string | undefined): { first: number; count: number } {
  if (pages === undefined) return { first: 1, count: PAGES };
  const m = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(pages.trim());
  if (!m) throw new FileError(`invalid pages "${pages}": pass a 1-based page number or range like "1" or "1-4"`, "EINVAL");
  const first = Number(m[1]);
  const last = m[2] ? Number(m[2]) : first;
  if (first < 1 || last < first) throw new FileError(`invalid pages "${pages}": page numbers must be >= 1 with end >= start`, "EINVAL");
  return { first, count: Math.min(last - first + 1, PAGES) };
}

/** TrueType/OpenType family and style from the `name` table (IDs 1 and 2), Windows English first. */
function fontName(b: Buffer): { family: string; style: string } | undefined {
  try {
    for (let t = 0; t < b.readUInt16BE(4); t++) {
      if (b.toString("latin1", 12 + 16 * t, 16 + 16 * t) !== "name") continue;
      const table = b.readUInt32BE(20 + 16 * t);
      const strings = table + b.readUInt16BE(table + 4);
      const found: Record<number, { rank: number; text: string }> = {};
      for (let r = 0; r < b.readUInt16BE(table + 2); r++) {
        const [platform, , language, id, length, offset] = [0, 2, 4, 6, 8, 10].map((o) => b.readUInt16BE(table + 6 + 12 * r + o));
        if (id !== 1 && id !== 2) continue;
        const rank = platform === 3 ? (language === 0x409 ? 0 : 1) : platform === 0 ? 2 : 3;
        if (found[id] && found[id].rank <= rank) continue;
        const raw = b.subarray(strings + offset, strings + offset + length);
        found[id] = { rank, text: platform === 1 ? raw.toString("latin1") : String.fromCharCode(...Array.from({ length: raw.length >> 1 }, (_, i) => raw.readUInt16BE(2 * i))) };
      }
      return found[1]?.text ? { family: found[1].text, style: found[2]?.text || "Regular" } : undefined;
    }
  } catch {
    // Offsets past the end: not a font.
  }
  return undefined;
}

function expandTilde(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return join(homedir(), p.slice(2));
  return p;
}

const within = (path: string, root: string) => {
  const inside = relative(root, path);
  return !inside.startsWith("..") && !isAbsolute(inside);
};

function resolvedAsFar(path: string): string | undefined {
  let at = path;
  for (;;) {
    try {
      const real = realpathSync(at);
      return at === path ? real : join(real, relative(at, path));
    } catch (e) {
      if (codeOf(e) !== "ENOENT") return undefined;
    }
    const up = dirname(at);
    if (up === at) return undefined;
    at = up;
  }
}

async function onDisk(root: string, path: string): Promise<{ full: string; real: string; realRoot: string }> {
  const expanded = expandTilde(path);
  const full = isAbsolute(expanded) ? normalize(expanded) : resolve(root, expanded);
  if (!within(full, root)) {
    const real = resolvedAsFar(full);
    const realRoot = resolvedAsFar(root);
    if (!real || !realRoot || !within(real, realRoot)) throw new FileError(`Permission denied: path is outside the workspace (${path})`, "EACCES");
  }
  let target: string;
  try {
    target = await realpath(full);
  } catch (e) {
    if (codeOf(e) === "ENOENT") throw notFound(path);
    throw e;
  }
  const realRoot = await realpath(root);
  if (target !== realRoot && !target.startsWith(realRoot + sep)) throw new FileError(`Permission denied: access on ${full}`, "EACCES");
  return { full, real: target, realRoot };
}

async function areaOf(
  path: string,
  mimeType: string,
  data: Uint8Array,
  region: Region,
  options?: { grid?: boolean; brighten?: boolean },
): Promise<Shown> {
  const wrong = regionProblem(region, "picture");
  if (wrong) throw new FileError(`${path}: ${wrong}`, "EINVAL");
  const opts = options?.grid || options?.brighten ? { ...(options.grid ? { grid: true } : {}), ...(options.brighten ? { brighten: true } : {}) } : undefined;
  const area = opts
    ? await inBox("pictureArea", data, mimeType, region, PICTURE, ENLARGED, opts)
    : await inBox("pictureArea", data, mimeType, region, PICTURE, ENLARGED);
  if ("unread" in area) throw new FileError(`${path} cannot be pictured: ${area.unread}`, "EINVAL");
  const [[w, h], [cw, ch], [ow, oh]] = [area.of, area.cut, area.size];
  const extras: string[] = [];
  if (area.origin) {
    const [x0, y0] = area.origin;
    extras.push(`x=${x0}..${x0 + cw}, y=${y0}..${y0 + ch} px`);
  }
  if (area.gridStep !== undefined) extras.push(`grid every ${area.gridStep} px`);
  if (options?.brighten) extras.push("brightened");
  const suffix = extras.length ? `; ${extras.join(", ")}` : "";
  return {
    kind: "image",
    mimeType: area.mimeType,
    path,
    data: area.data,
    words: `${path} (${w} × ${h} px), ${regionWords(region)}, ${cw} × ${ch} px of it pictured at ${area.scale.toFixed(2)} px a pixel, ${ow} × ${oh} px${suffix}`,
  };
}

/** Read PNG or JPEG pixel dimensions from file header bytes without decoding the whole image. */
function imageDimensions(bytes: Uint8Array, mimeType: string): [number, number] | undefined {
  if (mimeType === "image/png" && bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return [view.getUint32(16), view.getUint32(20)];
  }
  if (mimeType === "image/jpeg" && bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2;
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) {
        i++;
        continue;
      }
      const marker = bytes[i + 1]!;
      if (marker === 0xd9 || marker === 0xda) break;
      const len = (bytes[i + 2]! << 8) | bytes[i + 3]!;
      if (len < 2) break;
      if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
        const h = (bytes[i + 5]! << 8) | bytes[i + 6]!;
        const w = (bytes[i + 7]! << 8) | bytes[i + 8]!;
        return [w, h];
      }
      i += 2 + len;
    }
  }
  return undefined;
}

/** Inspect one asset inside `dir`: PDF pages/search/regions, PNG/JPEG zoomed regions, fonts, or CAD model metadata. */
export async function inspectFile(dir: string, args: InspectFileArgs): Promise<string | Shown> {
  const root = resolve(expandTilde(dir));
  const ext = extname(args.path).toLowerCase();
  const image = IMAGE_TYPES[ext];
  if ((args.pages !== undefined || args.search !== undefined) && ext !== ".pdf") {
    throw new FileError(`${args.path} is not a PDF: pages and search apply only to PDF files`, "EINVAL");
  }
  if ((args.grid || args.brighten) && !AREAS.has(image)) {
    throw new FileError(`${args.path}: grid and brighten apply only to PNG and JPEG images`, "EINVAL");
  }
  if (args.region && ext !== ".pdf" && !AREAS.has(image)) {
    throw new FileError(`${args.path} is no PNG, JPEG or PDF: region is an area of one`, "EINVAL");
  }

  const { full, real, realRoot } = await onDisk(root, args.path);
  let st;
  try {
    st = await stat(real);
  } catch (e) {
    throw codeOf(e) === "ENOENT" ? notFound(args.path) : e;
  }
  if (st.isDirectory()) throw new FileError(`Path is a directory: ${args.path}`, "EISDIR");

  if (image || ext === ".pdf") {
    const bad =
      (within(full, root) ? pathProblem(relative(root, full).split(sep).join("/")) : undefined) ??
      pathProblem(relative(realRoot, real).split(sep).join("/"));
    if (bad) throw new FileError(`not a file of the project: ${bad}`, "EACCES");
    if (image) {
      const data = new Uint8Array(readFileSync(real));
      if (args.region || args.grid || args.brighten) {
        return areaOf(args.path, image, data, args.region ?? [0, 0, 1, 1], { grid: args.grid, brighten: args.brighten });
      }
      const dims = imageDimensions(data, image);
      return { kind: "image", mimeType: image, path: args.path, data, ...(dims ? { words: `${args.path} (${dims[0]} × ${dims[1]} px)` } : {}) };
    }
    if (args.search !== undefined) {
      const read = await pdfText(real);
      if ("unread" in read) throw new FileError(`${args.path}: ${read.unread}`, "EINVAL");
      const q = args.search.trim().toLowerCase();
      const hits: string[] = [];
      for (let i = 0; i < read.pages.length; i++) {
        const text = read.pages[i]!;
        const idx = text.toLowerCase().indexOf(q);
        if (idx < 0) continue;
        const snippet = text.slice(Math.max(0, idx - 80), Math.min(text.length, idx + q.length + 140)).replace(/\s+/g, " ").trim();
        hits.push(`- page ${i + 1}: …${snippet}…`);
        if (hits.length >= 20) break;
      }
      if (!hits.length) return `${args.path} (${read.pages.length} page${read.pages.length === 1 ? "" : "s"}${read.whole ? "" : ", partial text"}): no text matches "${args.search}".`;
      return `${args.path}: "${args.search}" found on ${hits.length} page${hits.length === 1 ? "" : "s"} (inspect_file with pages to view):\n${hits.join("\n")}`;
    }
    const { first, count } = parsePages(args.pages);
    return {
      kind: "pdf",
      path: args.path,
      read: await readPdf(real, {
        name: args.path,
        bytes: st.size,
        first,
        count,
        region: args.region,
        next: (page) => `inspect_file with pages "${page}-${page + PAGES - 1}"`,
      }),
    };
  }

  const about = aboutModel(args.path);
  if (about) return `${args.path} (${st.size} bytes): ${about.is}.${about.next ? ` ${about.next}.` : ""}`;

  if (FONTS.has(ext)) {
    const name = fontName(readFileSync(real));
    if (!name) return `${args.path} (${st.size} bytes): named as a font, but no font family can be read from it.`;
    const lines = fontHint(args.path);
    return `${args.path} (${st.size} bytes): a font, family "${name.family}", style "${name.style}". ${BUILD123D.main} uses it with ${lines.map((line) => `\`${line}\``).join(" and ")}.`;
  }

  return `${args.path} (${st.size} bytes): regular file — read or edit it directly in the workspace folder using your own native file tools. inspect_file is for PDFs, zoomed image regions, TrueType/OpenType fonts (.ttf/.otf), and CAD model files.`;
}

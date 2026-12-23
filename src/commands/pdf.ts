import { copyFileSync, createReadStream, existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { size } from "@platform/shared/fmt.ts";
import PDF_PY from "../../build123d/pdf.py?raw";
import { pythonBootstrap, pythonUnder } from "../cad/build123d/locate";
import { removeRun, run } from "../engine/build/box";
import { ROOT } from "../shared/env";

/**
 * PDF text and page/region rendering via `pypdfium2` (`build123d/pdf.py`), run
 * in the engine's isolated child box (`engine/build/box.ts`) on the standalone
 * CPython runtime. Pages are capped at `PICTURE` px on their longer side (or
 * `FINEST` px/pt for cropped regions) so small drawing dimensions stay legible
 * to vision models.
 */

const PDF_ARGS = ["-I", "-B", "-X", "utf8", "-c", pythonBootstrap("_CAD_PDF", "<build123d/pdf.py>", "job.json")];

/** How many pages a read gives at most: four sheets' pictures are about 8,500 of a model's tokens (1568 × 1015 px each), their text a few thousand more, under the 25,000 Claude Code takes of a tool's result. */
export const PAGES = 4;

/** A picture's longer side, px: as large as a provider takes one without scaling it down (1568 px a side). An area of a picture read with a region is pictured as large (files.ts). */
export const PICTURE = 1568;

/** The finest a region is pictured, px a point: a drawing's smallest print reads at about 8, and finer only enlarges what a page has. A region smaller than PICTURE / FINEST points across is pictured smaller than PICTURE. */
const FINEST = 12;

/** How much of a page's text is given, characters: a page of small print is about 5,000. */
const PAGE_TEXT = 10_000;

/**
 * How much of a page's text is read, characters, and how much of a PDF's in
 * all where a phrase is looked for in every page: bounds memory and disk
 * writes even on pathological multi-thousand-page PDFs with shared streams.
 */
const PAGE_READ = 1_000_000;
const PDF_READ = 16 * 2 ** 20;

const TIMEOUT = 60_000;

/**
 * What the PDF worker may add to its run folder, bytes: four times the most of
 * a PDF's text the server reads (`PDF_READ`, 16 MB), capping rendered PNGs and
 * extracted text even on hostile inputs.
 */
const WRITES = 64 * 2 ** 20;

/** An area of a page or a picture: [left, top, right, bottom], fractions of it from its top left. */
export type Region = readonly number[];

/** What is wrong with a region, said as a model is told; none for one that is an area. */
export function regionProblem(region: Region, of: string): string | undefined {
  if (region.length === 4 && region[0] < region[2] && region[1] < region[3] && region.every((v) => v >= 0 && v <= 1)) return undefined;
  return `a region is [left, top, right, bottom], fractions of the ${of} from its top left, each from 0 to 1, left before right and top before bottom, not [${region.join(", ")}]`;
}

/** Where a region is, in the words both a page's and a picture's area are said in. */
export function regionWords([left, top, right, bottom]: Region): string {
  const percent = (v: number) => `${Math.round(v * 100)}%`;
  return `from ${percent(left)} to ${percent(right)} across and ${percent(top)} to ${percent(bottom)} down`;
}

/** What a read of a PDF gives the model: a line on the file and what of it was read, then each page read, its words and its picture. */
export interface PdfRead {
  head: string;
  pages: Array<{ page: number; words: string; png: Uint8Array }>;
}

interface PdfReadResult {
  pages?: number;
  items?: Array<{ page: number; width: number; height: number; scale: number; px: [number, number] }>;
  whole?: boolean;
  error?: string;
}

/**
 * Pages `first` on of the PDF, `count` of them and at most PAGES, or with
 * `region` that area of page `first`, in the words a model is given at
 * every door: `name` and `bytes` say what file it is, and `next` how to ask
 * for the pages after these (files.ts: `inspect_file with pages "5-8"`). What cannot be read
 * — a page past the last, a region that is none, PDFium failing on the
 * file — is said in the head, with no pages.
 */
export async function readPdf(path: string, { name, bytes, first = 1, count = PAGES, region, next }: { name: string; bytes: number; first?: number; count?: number; region?: Region; next: (page: number) => string }): Promise<PdfRead> {
  const file = `${name}: a PDF of ${size(bytes)}`;
  const none = (why: string): PdfRead => ({ head: `${file}, of which nothing is read: ${why}.`, pages: [] });
  const wrong = region && regionProblem(region, "page");
  if (wrong) return none(wrong);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cad-pdf-")));
  try {
    copyFileSync(path, join(dir, "in.pdf"));
    const last = region ? first : first + Math.max(1, Math.min(count, PAGES)) - 1;
    const readCap = PAGE_TEXT * 4;
    const ran = await runPdf(
      dir,
      { mode: "read", first, last, picture: PICTURE, finest: FINEST, ...(region ? { region: [...region] } : {}), pageRead: readCap, maxTotal: PAGES * readCap },
      ["result.json", "text.txt", "pages"],
    );
    if ("unread" in ran) return none(ran.unread);
    if (ran.result.error) return none(ran.result.error);
    const pages = ran.result.pages ?? 0;
    if (first > pages) return none(`it has ${pages} page${pages === 1 ? "" : "s"}, so none from page ${first}`);
    const of = `${file}, ${pages} page${pages === 1 ? "" : "s"}`;
    const pt = (w: number, h: number) => `${Math.round(w)} × ${Math.round(h)} pt`;
    const told = (text: string) => (text.length > PAGE_TEXT ? `${text.slice(0, PAGE_TEXT)}\n[the rest of its text is in its picture]` : text) || "no text; what it says is drawn, in its picture";
    const texts = (await pagesOf(dir, PAGES * PAGE_READ)).pages.map(squeezed);
    const items = ran.result.items ?? [];

    if (region) {
      const item = items[0];
      if (!item) return none(`page ${first} could not be pictured`);
      const png = new Uint8Array(readFileSync(join(dir, "pages", `p-${item.page}.png`)));
      return {
        head: `${of}. An area of page ${first}, its text and a picture of it.`,
        pages: [
          {
            page: item.page,
            words: `page ${item.page} (${pt(item.width, item.height)}), ${regionWords(region)}, pictured at ${item.scale.toFixed(1)} px a point (${Math.round(item.scale * 72)} dpi), ${item.px[0]} × ${item.px[1]} px:\n${told(texts[0] ?? "")}`,
            png,
          },
        ],
      };
    }

    const read = items.map((item, i) => ({
      page: item.page,
      words: `page ${item.page} (${pt(item.width, item.height)}, pictured at ${item.scale.toFixed(1)} px a point):\n${told(texts[i] ?? "")}`,
      png: new Uint8Array(readFileSync(join(dir, "pages", `p-${item.page}.png`))),
    }));
    const end = read.at(-1)?.page ?? first;
    const span = (from: number, to: number) => (from === to ? `Page ${from}` : `Pages ${from} to ${to}`);
    return { head: `${of}. ${span(first, end)}, each its text and a picture of it.${end < pages ? ` ${span(end + 1, pages)}: ${next(end + 1)}.` : ""}`, pages: read };
  } finally {
    void removeRun(dir);
  }
}

/**
 * The text of the PDF at `path`, page by page, as far as `PDF_READ` characters
 * of it in all: what `inspect_file`'s search finds a phrase in (`files.ts`),
 * and whether that is every page's; or why it cannot be read.
 */
export async function pdfText(path: string): Promise<{ pages: string[]; whole: boolean } | { unread: string }> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cad-pdf-")));
  try {
    copyFileSync(path, join(dir, "in.pdf"));
    const ran = await runPdf(dir, { mode: "text", pageRead: PAGE_READ, maxTotal: PDF_READ }, ["result.json", "text.txt"]);
    if ("unread" in ran) return ran;
    if (ran.result.error) return { unread: `PDF reader could not read it: ${ran.result.error}` };
    if (ran.result.pages === 0) return { pages: [], whole: true };
    const read = await pagesOf(dir, PDF_READ);
    return { pages: read.pages, whole: read.whole && ran.result.whole !== false };
  } finally {
    void removeRun(dir);
  }
}

/** Run `build123d/pdf.py` inside the engine's isolated child box on `dir`. */
async function runPdf(dir: string, job: Record<string, unknown>, outputs: string[]): Promise<{ result: PdfReadResult } | { unread: string }> {
  const py = pythonUnder(ROOT);
  if (!py) return { unread: "build123d's Python runtime is not installed (run `pnpm setup:build123d`)" };
  writeFileSync(join(dir, "job.json"), JSON.stringify({ code: PDF_PY, ...job }));
  const env: Record<string, string> =
    process.platform === "win32"
      ? { HOME: dir, TEMP: dir, TMP: dir }
      : { PATH: "/usr/bin:/bin", HOME: dir, LC_ALL: "C.UTF-8" };
  const ran = await run({ kind: "pdf", now: true, bin: py.bin, args: PDF_ARGS, env, run: dir, outputs, timeout: TIMEOUT, maxOutput: 1 << 20, maxWritten: WRITES });
  if (ran.end === "exited" && ran.code === 0 && existsSync(join(dir, "result.json"))) {
    return { result: JSON.parse(readFileSync(join(dir, "result.json"), "utf8")) as PdfReadResult };
  }
  const why =
    ran.end === "timeout"
      ? `it ran past ${TIMEOUT / 1000} s`
      : ran.end === "wrote"
        ? `it ${ran.error}`
        : (ran.stderr.trim().split("\n").at(-1) ?? "") || (ran.end === "exited" ? `it ended with ${ran.code ?? "a signal"}` : ran.error) || `it ended with ${ran.end}`;
  return { unread: `PDF reader could not read it: ${why}` };
}

/**
 * The pages of text `pdf.py` wrote, each separated by a form feed, read a
 * piece at a time: each page's first `PAGE_READ` characters, and pages as long
 * as `most` characters in all have not been read, and whether every page was.
 */
async function pagesOf(dir: string, most: number): Promise<{ pages: string[]; whole: boolean }> {
  const pages: string[] = [];
  const textPath = join(dir, "text.txt");
  if (!existsSync(textPath)) return { pages, whole: true };
  let page = "";
  let read = 0;
  const file = createReadStream(textPath, { encoding: "utf8", highWaterMark: 1 << 20 });
  try {
    for await (const piece of file as AsyncIterable<string>) {
      piece.split("\f").forEach((part, i) => {
        if (i) {
          pages.push(page);
          page = "";
        }
        const kept = part.slice(0, Math.max(0, Math.min(PAGE_READ - page.length, most - read)));
        page += kept;
        read += kept.length;
      });
      // The page being read when the bound is reached counts, as far as it was read.
      if (read >= most) return { pages: [...pages, page], whole: false };
    }
  } finally {
    file.destroy();
  }
  pages.push(page);
  return { pages, whole: true };
}

/**
 * A page's extracted text, its runs of spaces and blank lines squeezed, the
 * columns kept apart. A line's trailing spaces are matched from the start of
 * their run only so long runs never cause quadratic backtracking on the server
 * thread.
 */
const squeezed = (text: string) =>
  text
    .replace(/(?<![ \t])[ \t]+$/gm, "")
    .replace(/ {3,}/g, "  ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

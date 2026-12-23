import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { pdfText, readPdf } from "./pdf";
import { pdfOfSheets } from "./pdf.testing";

const DIR = mkdtempSync(join(tmpdir(), "cad-pdf-test-"));
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

/** The PDF written where a project's file would be, its path as pdf.ts reads it. */
const saved = (name: string, pdf: Buffer) => {
  const path = join(DIR, name);
  writeFileSync(path, pdf);
  return path;
};

/** Read PNG width and height from its IHDR chunk. */
const pngSize = (png: Uint8Array): [number, number] => {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return [view.getUint32(16, false), view.getUint32(20, false)];
};

/**
 * Four sheets 14,400 points square, as large as a PDF's page may be, each
 * drawing 470 lines of Helvetica across the whole sheet, each with a letter
 * at its far right on the line under it. 6 kB.
 */
const wideSheets = () =>
  pdfOfSheets(
    4,
    [14_400, 14_400],
    `BT /F1 10 Tf\n${Array.from({ length: 470 }, (_, i) => `1 0 0 1 0 ${14_380 - i * 30} Tm (${"a".repeat(2582)}) Tj 1 0 0 1 14370 ${14_365 - i * 30} Tm (b) Tj`).join("\n")}\nET`,
  );

/** Build a multi-page PDF with custom page dictionaries (e.g. `/Rotate`, `/CropBox`). */
function customPdf(pages: Array<{ dict: string; stream: string }>): Buffer {
  const objects: string[] = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(" ")}] /Count ${pages.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  for (let i = 0; i < pages.length; i++) {
    const contentId = 5 + i * 2;
    objects.push(`<< /Type /Page /Parent 2 0 R ${pages[i]!.dict} /Contents ${contentId} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`);
    objects.push(`<< /Length ${pages[i]!.stream.length} >>\nstream\n${pages[i]!.stream}\nendstream`);
  }
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((body, i) => {
    const at = pdf.length;
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

describe("readPdf", () => {
  it("reads four sheets of text in columns thousands of characters apart without holding the server's thread", async () => {
    const pdf = wideSheets();
    let last = performance.now();
    let held = 0;
    const tick = setInterval(() => {
      held = Math.max(held, performance.now() - last);
      last = performance.now();
    }, 10);
    const read = await readPdf(saved("wide.pdf", pdf), { name: "wide.pdf", bytes: pdf.length, next: (page) => `pages ${page}` });
    // A tick after the read, so a hold at its end is seen.
    await new Promise((resolve) => setTimeout(resolve, 30));
    clearInterval(tick);
    expect(held).toBeLessThan(1000);
    expect(read.pages.map((p) => p.words.split("\n").slice(0, 3))).toEqual(Array(4).fill([expect.stringMatching(/^page \d \(14400 × 14400 pt/), "a".repeat(2582), "b"]));
  });

  it("handles wide-column sheets cleanly and bounds multi-megabyte shared-stream text bombs to the read cap", async () => {
    // Wide-column sheets do not amplify into space-padded output under PDFium.
    const wide = pdfOfSheets(100, [14_400, 14_400], `BT /F1 10 Tf\n1 0 0 1 0 14380 Tm (${"a".repeat(2582)}) Tj\n${Array.from({ length: 470 }, (_, i) => `1 0 0 1 14370 ${14_365 - i * 30} Tm (b) Tj`).join("\n")}\nET`);
    const t0 = performance.now();
    const wideOut = await pdfText(saved("wide-100.pdf", wide));
    expect("unread" in wideOut).toBe(false);
    if ("unread" in wideOut) throw new Error(wideOut.unread);
    expect(wideOut.pages).toHaveLength(100);
    expect(wideOut.whole).toBe(true);
    expect(performance.now() - t0).toBeLessThan(20_000);

    // 250 pages sharing one ~100 kB text stream (~25 MB total) stop at the 16 MiB cap with whole: false.
    const denseLine = "x".repeat(200);
    const denseStream = `BT /F1 4 Tf\n${Array.from({ length: 500 }, (_, i) => `1 0 0 1 10 ${14_300 - i * 10} Tm (${denseLine}) Tj`).join("\n")}\nET`;
    const bomb = pdfOfSheets(250, [14_400, 14_400], denseStream);
    const t1 = performance.now();
    const capped = await pdfText(saved("bomb.pdf", bomb));
    expect("unread" in capped).toBe(false);
    if ("unread" in capped) throw new Error(capped.unread);
    expect(capped.whole).toBe(false);
    expect(capped.pages.length).toBeLessThan(250);
    expect(performance.now() - t1).toBeLessThan(20_000);
  });

  it("refuses a cropped region cleanly when a page reports a 0 × 0 size instead of dividing by zero", async () => {
    const pdf = Buffer.from(pdfOfSheets(1, [10, 10], "").toString("latin1").replace("/MediaBox [0 0 10 10]", "/MediaBox [10 10 10 10]"), "latin1");
    const read = await readPdf(saved("zero.pdf", pdf), { name: "zero.pdf", bytes: pdf.length, region: [0, 0, 0.5, 0.5], next: (page) => `pages ${page}` });
    expect(read.pages).toEqual([]);
    expect(read.head).toContain("of which nothing is read: page 1 has no size");
  });

  it("crops rotated pages (0, 90, 180, 270 degrees) in visual top-left coordinates for both image and text", async () => {
    const stream = [
      "BT /F1 18 Tf 40 300 Td (UNROT_TL) Tj ET",
      "BT /F1 18 Tf 340 300 Td (UNROT_TR) Tj ET",
      "BT /F1 18 Tf 40 100 Td (UNROT_BL) Tj ET",
      "BT /F1 18 Tf 340 100 Td (UNROT_BR) Tj ET",
    ].join("\n");
    const pdf = customPdf([0, 90, 180, 270].map((rot) => ({ dict: `/MediaBox [0 0 600 400] /Rotate ${rot}`, stream })));
    const file = saved("rotated.pdf", pdf);
    const expected: Array<[number, [number, number], string]> = [
      [1, [1568, 1045], "UNROT_TL"],
      [2, [1045, 1568], "UNROT_BL"],
      [3, [1568, 1045], "UNROT_BR"],
      [4, [1045, 1568], "UNROT_TR"],
    ];
    for (const [page, dims, label] of expected) {
      const read = await readPdf(file, { name: "rotated.pdf", bytes: pdf.length, first: page, region: [0, 0, 0.5, 0.5], next: (p) => `pages ${p}` });
      expect(read.pages).toHaveLength(1);
      expect(pngSize(read.pages[0]!.png)).toEqual(dims);
      expect(read.pages[0]!.words).toContain(label);
    }
  });

  it("renders and extracts text within CropBox when narrower than MediaBox", async () => {
    const stream = [
      "BT /F1 16 Tf 120 400 Td (INSIDE_TL) Tj ET",
      "BT /F1 16 Tf 500 80 Td (INSIDE_BR) Tj ET",
      "BT /F1 16 Tf 20 550 Td (OUTSIDE_ABOVE) Tj ET",
      "BT /F1 16 Tf 20 15 Td (OUTSIDE_BELOW) Tj ET",
    ].join("\n");
    const pdf = customPdf([{ dict: "/MediaBox [0 0 800 600] /CropBox [100 50 700 450]", stream }]);
    const file = saved("cropbox.pdf", pdf);

    const read = await readPdf(file, { name: "cropbox.pdf", bytes: pdf.length, next: (p) => `pages ${p}` });
    expect(read.pages).toHaveLength(1);
    expect(pngSize(read.pages[0]!.png)).toEqual([1568, 1045]);
    expect(read.pages[0]!.words).toContain("600 × 400 pt");
    expect(read.pages[0]!.words).toContain("INSIDE_TL");
    expect(read.pages[0]!.words).toContain("INSIDE_BR");
    expect(read.pages[0]!.words).not.toContain("OUTSIDE_ABOVE");
    expect(read.pages[0]!.words).not.toContain("OUTSIDE_BELOW");

    const text = await pdfText(file);
    expect("unread" in text).toBe(false);
    if ("unread" in text) throw new Error(text.unread);
    expect(text.pages[0]).toContain("INSIDE_TL");
    expect(text.pages[0]).not.toContain("OUTSIDE_ABOVE");
  });
});

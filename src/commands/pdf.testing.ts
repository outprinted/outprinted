import { deflateSync } from "node:zlib";

/**
 * A PDF the tests read (pdf.ts, at each door): half-letter pages, each a
 * line of `lines` in Helvetica and a line drawn under it, as a drawing's
 * dimension is, its objects where its table of them says; with `pad`, a
 * stream of that many bytes no page uses, so the file is as large as a
 * catalog while its pages stay few.
 */
export function pdfOf(lines: string[], pad = 0): Buffer {
  const pages = lines.map((_, i) => 3 + 2 * i);
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pages.map((n) => `${n} 0 R`).join(" ")}] /Count ${lines.length} >>`,
    ...lines.flatMap((line, i) => {
      const stream = `BT /F1 24 Tf 72 300 Td (${line}) Tj ET\n72 280 m 540 280 l S\n`;
      return [`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 396] /Contents ${pages[i] + 1} 0 R /Resources << /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >> >>`, `<< /Length ${stream.length} >>\nstream\n${stream}endstream`];
    }),
    ...(pad ? [`<< /Length ${pad} >>\nstream\n${" ".repeat(pad)}\nendstream`] : []),
  ];
  return assembled(objects);
}

/**
 * A PDF of `pages` sheets `width` by `height` points that all draw one
 * content stream, deflated, `content`, in Helvetica as F1: a few bytes for
 * as much text on each sheet as the stream draws.
 */
export function pdfOfSheets(pages: number, [width, height]: [number, number], content: string): Buffer {
  const stream = deflateSync(content);
  return assembled([
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${Array.from({ length: pages }, (_, i) => `${5 + i} 0 R`).join(" ")}] /Count ${pages} >>`,
    `<< /Length ${stream.length} /Filter /FlateDecode >>\nstream\n${stream.toString("latin1")}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ...Array(pages).fill(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Contents 3 0 R /Resources << /Font << /F1 4 0 R >> >> >>`),
  ]);
}

/** The objects numbered from 1 as a PDF, its table of them where they are, the first the catalog. */
function assembled(objects: string[]): Buffer {
  let pdf = "%PDF-1.4\n";
  const at = objects.map((body, i) => {
    const offset = pdf.length;
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const table = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${at.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${table}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

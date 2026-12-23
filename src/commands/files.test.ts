import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { jpegOf, pixelsOf } from "../engine/build/standin.testing";
import { inspectFile, inspectFileSchema } from "./files";
import { pdfOf } from "./pdf.testing";

/** Build a minimal valid TrueType font buffer containing a single Windows-English `name` table. */
function minimalTtf(family: string, style: string): Buffer {
  const entries = [
    { id: 1, bytes: utf16be(family) },
    { id: 2, bytes: utf16be(style) },
  ];
  const headerSize = 12 + 16; // offset table + 1 table record
  const nameHeaderSize = 6 + 12 * entries.length;
  const strings = Buffer.concat(entries.map((e) => e.bytes));
  const buf = Buffer.alloc(headerSize + nameHeaderSize + strings.length);
  // Offset table: sfntVersion + numTables = 1
  buf.writeUInt32BE(0x00010000, 0);
  buf.writeUInt16BE(1, 4);
  // Table record for "name"
  buf.write("name", 12, "latin1");
  buf.writeUInt32BE(headerSize, 20);
  buf.writeUInt32BE(nameHeaderSize + strings.length, 24);
  // Name table header
  buf.writeUInt16BE(0, headerSize);
  buf.writeUInt16BE(entries.length, headerSize + 2);
  buf.writeUInt16BE(nameHeaderSize, headerSize + 4);
  let strOff = 0;
  entries.forEach((e, i) => {
    const rec = headerSize + 6 + 12 * i;
    buf.writeUInt16BE(3, rec); // platformID: Windows
    buf.writeUInt16BE(1, rec + 2); // encodingID: Unicode BMP
    buf.writeUInt16BE(0x0409, rec + 4); // languageID: en-US
    buf.writeUInt16BE(e.id, rec + 6);
    buf.writeUInt16BE(e.bytes.length, rec + 8);
    buf.writeUInt16BE(strOff, rec + 10);
    strOff += e.bytes.length;
  });
  strings.copy(buf, headerSize + nameHeaderSize);
  return buf;
}

function utf16be(text: string): Buffer {
  const out = Buffer.alloc(text.length * 2);
  for (let i = 0; i < text.length; i++) out.writeUInt16BE(text.charCodeAt(i), i * 2);
  return out;
}

const PNG_1X1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

describe("inspectFile", () => {
  let root: string;
  let outside: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "cad-files-test-"));
    outside = mkdtempSync(join(tmpdir(), "cad-files-outside-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it("renders PDF pages bounded to 4 per call and zooms into a requested page region", async () => {
    mkdirSync(join(root, "assets"), { recursive: true });
    writeFileSync(join(root, "assets/drawing.pdf"), pdfOf([1, 2, 3, 4, 5].map((n) => `Sheet ${n}: 71.85 mm`)));

    const first = await inspectFile(root, { path: "assets/drawing.pdf" });
    expect(typeof first).toBe("object");
    if (typeof first === "string" || first.kind !== "pdf") throw new Error("expected pdf");
    expect(first.read.head).toMatch(/^assets\/drawing\.pdf: a PDF of [\d.]+ k?B, 5 pages\. Pages 1 to 4, each its text and a picture of it\. Page 5: inspect_file with pages "5-8"\.$/);
    expect(first.read.pages.map((p) => p.page)).toEqual([1, 2, 3, 4]);
    expect(first.read.pages[0].words).toContain("Sheet 1: 71.85 mm");

    const last = await inspectFile(root, { path: "assets/drawing.pdf", pages: "5" });
    if (typeof last === "string" || last.kind !== "pdf") throw new Error("expected pdf");
    expect(last.read.pages.map((p) => p.page)).toEqual([5]);
    expect(last.read.head).toMatch(/Page 5, each its text and a picture of it\.$/);

    const past = await inspectFile(root, { path: "assets/drawing.pdf", pages: "7" });
    if (typeof past === "string" || past.kind !== "pdf") throw new Error("expected pdf");
    expect(past.read.pages).toEqual([]);
    expect(past.read.head).toMatch(/it has 5 pages, so none from page 7\.$/);

    const quarter = await inspectFile(root, { path: "assets/drawing.pdf", pages: "2", region: [0, 0, 0.5, 0.5] });
    if (typeof quarter === "string" || quarter.kind !== "pdf") throw new Error("expected pdf");
    expect(quarter.read.head).toMatch(/An area of page 2, its text and a picture of it\.$/);
    expect(quarter.read.pages).toHaveLength(1);
    expect(quarter.read.pages[0].words).toContain("from 0% to 50% across and 0% to 50% down");

    await expect(inspectFile(root, { path: "assets/drawing.pdf", pages: "0" })).rejects.toThrow(/invalid pages/);
    await expect(inspectFile(root, { path: "assets/drawing.pdf", pages: "4-2" })).rejects.toThrow(/invalid pages/);
  });

  it("returns whole images and crops zoomed PNG/JPEG regions while rejecting invalid regions", async () => {
    writeFileSync(join(root, "ref.png"), PNG_1X1);
    writeFileSync(join(root, "sheet.jpg"), await jpegOf(new Uint8Array(1600 * 900 * 4).fill(255), 1600, 900, 80));
    writeFileSync(join(root, "anim.gif"), Buffer.from("GIF89a"));
    writeFileSync(join(root, "main.py"), "show(Box(1, 1, 1))\n");

    const whole = await inspectFile(root, { path: "ref.png" });
    expect(whole).toMatchObject({ kind: "image", mimeType: "image/png", path: "ref.png" });

    const corner = await inspectFile(root, { path: "sheet.jpg", region: [0.9, 0, 1, 0.1] });
    if (typeof corner === "string" || corner.kind !== "image") throw new Error("expected image");
    expect(corner.words).toBe("sheet.jpg (1600 × 900 px), from 90% to 100% across and 0% to 10% down, 160 × 90 px of it pictured at 4.00 px a pixel, 640 × 360 px");
    const dim = await pixelsOf(corner.data, corner.mimeType as "image/jpeg" | "image/png");
    expect([dim.width, dim.height]).toEqual([640, 360]);

    await expect(inspectFile(root, { path: "anim.gif", region: [0, 0, 1, 1] })).rejects.toThrow(/is no PNG, JPEG or PDF/);
    await expect(inspectFile(root, { path: "sheet.jpg", region: [0.5, 0, 0.2, 1] })).rejects.toThrow(/left before right/);
    await expect(inspectFile(root, { path: "main.py", region: [0, 0, 1, 1] })).rejects.toThrow(/is no PNG, JPEG or PDF/);
    await expect(inspectFile(root, { path: "ref.png", pages: "1" })).rejects.toThrow(/is not a PDF/);
  });

  it("overlays a pixel grid and brightens PNG/JPEG images, reports pixel coordinates, and rejects non-PNG/JPEG or unknown schema keys", async () => {
    const darkJpg = await jpegOf(new Uint8Array(1600 * 900 * 4).map((_, i) => (i % 4 === 3 ? 255 : 24)), 1600, 900, 95);
    writeFileSync(join(root, "dark.jpg"), darkJpg);
    writeFileSync(join(root, "anim.gif"), Buffer.from("GIF89a"));
    writeFileSync(join(root, "doc.pdf"), pdfOf(["Page 1"]));
    writeFileSync(join(root, "main.py"), "show(Box(1, 1, 1))\n");

    const gridded = await inspectFile(root, { path: "dark.jpg", grid: true });
    if (typeof gridded === "string" || gridded.kind !== "image") throw new Error("expected image");
    expect(gridded.words).toContain("x=0..1600, y=0..900 px");
    expect(gridded.words).toContain("grid every 100 px");
    expect(gridded.words).not.toContain("brightened");

    const brightCrop = await inspectFile(root, { path: "dark.jpg", region: [0.5, 0.5, 0.75, 0.75], grid: true, brighten: true });
    if (typeof brightCrop === "string" || brightCrop.kind !== "image") throw new Error("expected image");
    expect(brightCrop.words).toContain("x=800..1200, y=450..675 px");
    expect(brightCrop.words).toContain("grid every 20 px");
    expect(brightCrop.words).toContain("brightened");
    const brightPixels = await pixelsOf(brightCrop.data, "image/jpeg");
    const sample = brightPixels.data.slice((200 * brightPixels.width + 200) * 4, (200 * brightPixels.width + 200) * 4 + 3);
    expect(sample[0]).toBeGreaterThan(50);

    const brightOnly = await inspectFile(root, { path: "dark.jpg", brighten: true });
    if (typeof brightOnly === "string" || brightOnly.kind !== "image") throw new Error("expected image");
    expect(brightOnly.words).toContain("brightened");
    expect(brightOnly.words).not.toContain("grid every");

    await expect(inspectFile(root, { path: "doc.pdf", grid: true })).rejects.toThrow(/grid and brighten apply only to PNG and JPEG images/);
    await expect(inspectFile(root, { path: "anim.gif", brighten: true })).rejects.toThrow(/grid and brighten apply only to PNG and JPEG images/);
    await expect(inspectFile(root, { path: "main.py", grid: true })).rejects.toThrow(/grid and brighten apply only to PNG and JPEG images/);

    expect(inspectFileSchema.safeParse({ path: "dark.jpg", grid: true, brighten: true, region: [0, 0, 1, 1] }).success).toBe(true);
    expect(inspectFileSchema.safeParse({ path: "dark.jpg", region: { x: 0, y: 0, w: 0.5, h: 0.5 } }).success).toBe(false);
    expect(inspectFileSchema.safeParse({ path: "dark.jpg", unknownKey: true }).success).toBe(false);
  });

  it("reads TrueType font family and style names and handles corrupt font files", async () => {
    mkdirSync(join(root, "assets"), { recursive: true });
    writeFileSync(join(root, "assets/Inter-Regular.ttf"), minimalTtf("Inter", "Regular"));
    writeFileSync(join(root, "assets/Inter-Bold.ttf"), minimalTtf("Inter", "Bold"));
    writeFileSync(join(root, "assets/broken.ttf"), Buffer.from("not-a-font"));

    const regular = await inspectFile(root, { path: "assets/Inter-Regular.ttf" });
    expect(regular).toContain('family "Inter", style "Regular"');

    const bold = await inspectFile(root, { path: "assets/Inter-Bold.ttf" });
    expect(bold).toContain('family "Inter", style "Bold"');

    const broken = await inspectFile(root, { path: "assets/broken.ttf" });
    expect(broken).toContain("no font family can be read from it");
  });

  it("reports CAD model metadata and points regular files to native workspace tools", async () => {
    mkdirSync(join(root, "assets"), { recursive: true });
    writeFileSync(join(root, "assets/bracket.step"), "ISO-10303-21;\nEND-ISO-10303-21;\n");
    writeFileSync(join(root, "main.py"), "show(Box(1, 1, 1))\n");

    const model = await inspectFile(root, { path: "assets/bracket.step" });
    expect(typeof model).toBe("string");
    expect(model).toContain("assets/bracket.step");
    expect(model).toContain("import_model");

    const code = await inspectFile(root, { path: "main.py" });
    expect(typeof code).toBe("string");
    expect(code).toContain("regular file");
    expect(code).toContain("native file tools");
  });

  it("enforces workspace containment and reports missing paths and directories", async () => {
    writeFileSync(join(outside, "secret.png"), PNG_1X1);
    symlinkSync(join(outside, "secret.png"), join(root, "escape.png"));
    mkdirSync(join(root, ".git"));
    writeFileSync(join(root, ".git", "hidden.png"), PNG_1X1);
    symlinkSync(join(root, ".git", "hidden.png"), join(root, "git-link.png"));
    mkdirSync(join(root, "assets"));
    writeFileSync(join(root, "assets", "ok.png"), PNG_1X1);
    symlinkSync(join(root, "assets", "ok.png"), join(root, ".git", "out-link.png"));
    mkdirSync(join(root, "subdir"));

    await expect(inspectFile(root, { path: "../secret.png" })).rejects.toThrow(/Permission denied/);
    await expect(inspectFile(root, { path: join(outside, "secret.png") })).rejects.toThrow(/Permission denied/);
    await expect(inspectFile(root, { path: "escape.png" })).rejects.toThrow(/Permission denied/);
    await expect(inspectFile(root, { path: "git-link.png" })).rejects.toThrow(/not a file of the project/);
    await expect(inspectFile(root, { path: ".git/out-link.png" })).rejects.toThrow(/not a file of the project/);
    await expect(inspectFile(root, { path: "missing.pdf" })).rejects.toThrow(/File not found/);
    await expect(inspectFile(root, { path: "subdir" })).rejects.toThrow(/Path is a directory/);

    // Absolute path through the real target of a symlinked workspace root is still inside the workspace.
    const rootLink = join(outside, "root-link");
    symlinkSync(root, rootLink);
    const viaReal = await inspectFile(rootLink, { path: join(root, "assets", "ok.png") });
    expect(typeof viaReal === "object" && viaReal.kind === "image").toBe(true);
  });
});

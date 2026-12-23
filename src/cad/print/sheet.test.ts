import { describe, expect, it } from "vitest";
import { cannotRender } from "../../engine/build/runner";
import type { BuildState } from "../../engine/build/state";
import { exportFile } from "../../engine/output/export";
import { storeFiles } from "../../store/project";
import { installed } from "../../testing/restart";
import { block, py } from "../build123d/programs.testing";
import { buildPart } from "../kind.testing";
import { MEASUREMENTS, withSheet } from "../measure/sheet";
import type { SheetStep } from "../measure/types";
import { cannotSlice, sliceOf } from "./slice";

await installed();

const utf8 = (s: string) => new TextEncoder().encode(s);

let seq = 0;
async function sheetDoc(code: string, title: string, files?: Map<string, Uint8Array>): Promise<BuildState> {
  const id = `print-sheet-${Date.now()}-${seq++}`;
  const filesId = files ? await storeFiles(id, files) : undefined;
  const { report, build } = await buildPart({ code, ...(filesId ? { filesId } : {}) });
  expect(report.ok, report.error).toBe(true);
  return { id, code, ...(filesId ? { filesId } : {}), title, history: [], report, shown: build };
}

async function exportHtml(s: BuildState): Promise<string> {
  const res = await exportFile(s, "sheet");
  expect(res && "body" in res && typeof res.body === "string").toBe(true);
  const file = res as { body: string; contentType: string; filename: string };
  expect(file.contentType).toBe("text/html; charset=utf-8");
  expect(file.filename).toMatch(/ sheet\.html$/);
  return file.body;
}

describe.skipIf(!!cannotRender())("print sheet export", () => {
  it("renders a self-contained A4 document with unsliced notice, overrides, and left-off parts", async () => {
    const code = py(
      `arm = ${block(40, 15, 10)}\narm.label = "bracket_arm"\narm.color = Color("#5e83a8")
cap = Pos(50, 0, 0) * ${block(20, 14, 6)}\ncap.label = "decorative_cap"\ncap.color = Color("#e4c236")
clip = Pos(80, 0, 0) * ${block(10, 10, 5)}\nclip.label = "spare_clip"
show(Compound(children=[arm, cap, clip], label="bracket"))`,
      "# [Print]\nwalls_bracket_arm = 4\ninfill_bracket_arm = 40\nplate_decorative_cap = 2\ncount_spare_clip = 0\n# [Hidden]",
    );
    const html = await exportHtml(await sheetDoc(code, "Shelf bracket"));
    expect(html).toContain("@page { size: A4; margin: 12mm; }");
    expect(html).toContain("Shelf bracket");
    expect(html).toContain("v1");
    expect(html).toContain("Not sliced yet");
    expect(html).toContain("Wall loops 4 · Sparse infill density 40%");
    expect(html).toContain('<tr class="off">');
    expect(html).toContain("Assembled");
    expect(html).toContain("Exploded");
    expect(html).not.toMatch(/<script\b/i);
    expect(html).not.toMatch(/https?:\/\//i);
  }, 60_000);

  it("includes sliced metrics, pauses, bought parts, measured sizes, checks, and evaluated steps", async () => {
    const steps: SheetStep[] = [
      { id: "shelf_t", kind: "number", title: "Shelf thickness", how: "Measure shelf", tool: "outside" },
      { id: "bore", kind: "number", title: "Screw bore", how: "Measure bore", tool: "inside" },
    ];
    const measured = withSheet(undefined, {
      n: 1,
      title: "Sheet 1",
      steps,
      answers: { shelf_t: { at: 1, values: [18.2] }, bore: { at: 1, values: [4.5], unsure: true } },
      at: 0,
      door: "mcp",
      done: Date.UTC(2026, 11, 17),
    }).text;
    const howToPrint = [
      "# Assembly",
      "Let parts cool first.",
      "",
      "## Snap cap",
      "Press **cap** onto `bracket_arm`.",
      "- Check flush",
      "- Done",
    ].join("\n");
    const files = new Map([
      [MEASUREMENTS, utf8(measured)],
      ["how-to-print.md", utf8(howToPrint)],
    ]);
    const code = py(
      `arm = ${block(40, 15, 10)}\narm.label = "bracket_arm"\narm.color = Color("#5e83a8")
screw = hardware(Pos(0, 0, 12) * Cylinder(2, 10), "M4×25 screw", url="https://example.com/screw", price=0.25)
anchor = hardware(Pos(10, 0, 12) * Cylinder(3, 10), "Wall anchor", have=True)
show(arm, screw, anchor)`,
      "# [Print]\nwalls = 3\ninfill = 20\nbrim = True\nsupports = True\npauses = [4.2]\nwalls_ghost = 5\n# [Hidden]",
    );
    const s = await sheetDoc(code, "Shelf bracket", files);
    if (!cannotSlice()) await sliceOf(s);
    const html = await exportHtml(s);
    expect(html).toContain("Wall loops 3");
    expect(html).toContain("Sparse infill density 20%");
    expect(html).toContain("Brim ");
    expect(html).toContain("Enable support On");
    expect(html).toContain("Pause at 4.4 mm");
    expect(html).toContain('href="https://example.com/screw"');
    expect(html).toContain("tag-buy");
    expect(html).toContain("tag-have");
    expect(html).toContain("Shelf thickness");
    expect(html).toContain("not sure");
    expect(html).toContain("Unconfirmed measurement: Screw bore");
    expect(html).toContain("walls_ghost");
    expect(html).toContain("<strong>cap</strong>");
    expect(html).toContain("<code>bracket_arm</code>");
    expect(html).toContain("<ul><li>Check flush</li><li>Done</li></ul>");
    if (!cannotSlice()) {
      expect(html).not.toContain("Not sliced yet");
      expect(html).toMatch(/\$\d+\.\d{2}\+/);
    }
  }, 120_000);

  it("escapes user HTML and rejects unsafe URLs", async () => {
    const howToPrint = "# <b>Step</b>\n\n## Test\n<script>evil()</script>\n\n```\n<b>raw</b>\n```\n";
    const files = new Map([["how-to-print.md", utf8(howToPrint)]]);
    const code = py(
      `part = ${block(15, 15, 10)}\npart.label = '<img src=x onerror=alert(1)>'
other = Pos(20, 0, 0) * ${block(8, 8, 8)}\nother.label = "ok"
bad = hardware(Pos(35, 0, 0) * ${block(5)}, "Bad link", url="javascript:alert(1)")
show(part, other, bad)`,
    );
    const html = await exportHtml(await sheetDoc(code, '<script>alert(1)</script> & "box"', files));
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("javascript:");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("<pre><code>&lt;b&gt;raw&lt;/b&gt;</code></pre>");
  }, 60_000);
});

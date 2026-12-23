import { describe, expect, it } from "vitest";
import { buildPart } from "../../cad/kind.testing";
import { cannotRender } from "../build/runner";
import type { BuildState } from "../build/state";
import { buildLine } from "../../cad/checks";
import { printJob } from "../../cad/print/jobs.testing";
import type { CadReport } from "../../cad/shared";
import { triangles } from "../../cad/state";
import { exportFile } from "./export";
import { news, type Reader, reported, whole } from "./report";
import { installed } from "../../testing/restart";
import { block, py } from "../../cad/build123d/programs.testing";

// Whether anything renders here is the box's to say, which the plugins answer: installed before it is asked, as the file is collected.
await installed();

describe.skipIf(cannotRender())("a round solid, measured", () => {
  // Its triangles' chords fall inside its round face: they made a Ø20 one 19.99 across and short of π r² h.
  it("is said by its solid's volume, box and center of mass, not its triangles'", async () => {
    const code = py("show(Cylinder(10, 6))");
    const { report: built, build } = await buildPart({ code });
    const s: BuildState = { id: "report-cylinder", code, history: [], report: built, shown: build };
    expect(built.volume).toBeCloseTo(Math.PI * 10 ** 2 * 6, 2);
    expect((await reported(s, built, undefined, new Set())).lines[0]).toBe("volume 1884.96 mm³ (1.9 cm³) · bounding box 20 × 20 × 6 mm, from (-10, -10, -3) to (10, 10, 3) · center of mass (0, 0, 0)");
  });

  it("is given the volume it has where the kernel's is off, in its report and on its drawing", async () => {
    // A slab 8 mm thick, its long edges round, cut to an ellipse: 3% over by the kernel, its center half a millimeter off.
    const code = py("show(extrude(Plane.YZ * SlotOverall(57, 8), 137, both=True) & extrude(Pos(0, 0, -8) * Ellipse(137, 30), 16))");
    const strips = Array.from({ length: 20_000 }, (_, i) => Math.abs((57 * (i + 0.5)) / 20_000 - 28.5));
    const volume = strips.reduce((sum, y) => sum + 2 * 137 * Math.sqrt(1 - (y / 30) ** 2) * (y < 24.5 ? 8 : 2 * Math.sqrt(16 - (y - 24.5) ** 2)) * (57 / 20_000), 0);
    const { report: built, build } = await buildPart({ code });
    const { volume: said, centerOfMass } = built as CadReport;
    expect(Math.abs(said! / volume - 1)).toBeLessThan(0.002);
    for (const at of centerOfMass!) expect(at).toBeCloseTo(0, 1);
    const drawing = await exportFile({ id: "report-slab", code, history: [], report: built, shown: build }, "svg");
    expect(Buffer.from((drawing as { body: Uint8Array }).body).toString("utf8")).toContain(`${(said! / 1000).toFixed(2)} cm³`);
  });
});

describe.skipIf(cannotRender())("a name plate in two colors, counted", () => {
  // Three 20 mm squares stand in for letters, 1 mm deep in pockets of a 100 × 40 × 4 mm plate.
  const plate = (floor: number) =>
    py(
      `plate = ${block(100, 40, 4)}
for x in (10.0, 40.0, 70.0):
    plate = plate - Pos(x - fit, 10 - fit, 4 - depth - ${floor}) * ${block("20 + 2 * fit", "20 + 2 * fit", "depth + 1")}
plate.color = Color("#f2f2f2")
letters = Pos(10, 10, 4 - depth) * ${block(20, 20, "depth")} + Pos(40, 10, 4 - depth) * ${block(20, 20, "depth")} + Pos(70, 10, 4 - depth) * ${block(20, 20, "depth")}
letters.color = Color("#1a1a1a")
name = Compound(label="name plate", children=[plate, letters])
name.one_piece = True
show(name)`,
      "fit = 0.02\ndepth = 1",
    );
  const said = async (code: string) => {
    const { report: built, build } = await buildPart({ code });
    const s: BuildState = { id: "report-plate", code, history: [], report: built, shown: build };
    return { counts: (await reported(s, built, undefined, new Set())).lines[1], status: buildLine(built), objects: (await printJob("printedOf", [{ name: "", mesh: triangles(build!) }])).reduce((n, row) => n + row.count, 0) };
  };

  it("counts letters with clearance all round as inserts of the one piece, which is how the 3MF and the Print tab have them", async () => {
    const { counts, status } = await said(plate(0.02));
    expect(counts).toMatch(/^4 bodies, 3 of them colored inserts \(14771\.1; inserts 400, 400, 400 mm³\) · 1 piece pulled apart: name plate · colors #f2f2f2, #1a1a1a · /);
    expect(status).toBe("100 × 40 × 4 mm · 16 cm³ · 1 body + 3 inserts");
  });

  it("counts a second color stacked on the plate a fit apart as its insert, one piece as the 3MF has it", async () => {
    const stacked = (gap: number) => py(`plate = ${block(100, 40, 4)}\nplate.color = Color("#f2f2f2")\ntop = Pos(0, 0, 4 + ${gap}) * ${block(100, 40, 1)}\ntop.color = Color("#1a1a1a")\nboth = Compound(label="plate", children=[plate, top])\nboth.one_piece = True\nshow(both)`);
    expect(await said(stacked(0.02))).toMatchObject({ counts: expect.stringMatching(/^2 bodies, 1 of them colored insert \(16000; insert 4000 mm³\) · /), status: "100 × 40 × 5 mm · 20 cm³ · 1 body + 1 insert", objects: 1 });
  });

  it("counts the small solid as the insert of the large one, whichever the program lists first", async () => {
    const pinned = py(`pin = Pos(0, 0, 20) * ${block(4, 4, 4)}\npin.color = Color("#1a1a1a")\nholder = ${block(60, 60, 20)}\nholder.color = Color("#f2f2f2")\nboth = Compound(label="holder", children=[pin, holder])\nboth.one_piece = True\nshow(both)`);
    expect(await said(pinned)).toMatchObject({ counts: expect.stringMatching(/^2 bodies, 1 of them colored insert \(72000; insert 64 mm³\) · /), status: "60 × 60 × 24 mm · 72.1 cm³ · 1 body + 1 insert" });
  });
});

describe.skipIf(cannotRender())("an assembly's faults, reported", () => {
  const given = async (code: string) => {
    const { report: built, build } = await buildPart({ code });
    const s: BuildState = { id: "report-faults", code, history: [], report: built, shown: build };
    return reported(s, built, undefined, new Set());
  };

  it("are said once each, by the name the piece is listed under", async () => {
    const r = await given(py(`films = [Pos(30 * i, 0, 0) * ${block(20, 20, 0.001)} for i in range(2)]\nfor film in films:\n    film.label = "film"\nbase = Pos(0, 40, 0) * ${block(20, 20, 20)}\nbase.label = "base"\nshow(base, *films)`));
    expect(r.lines.join("\n")).toMatch(/3 pieces pulled apart: base, film 1, film 2 /);
    expect(r.lines.filter((l) => l.includes("zero-thickness"))).toEqual([expect.stringMatching(/^ {2}- film 1: /), expect.stringMatching(/^ {2}- film 2: /)]);
    expect(r.faults).toBe(2);
  });

  it("come first in a report of many pieces, before their names cut short and the advice alike for each told once", async () => {
    const r = await given(py(`ticks = [Rot(0, 0, 9 * i) * Pos(40, 0, 0) * ${block(3, 0.6, 2)} for i in range(40)]\nfor i, tick in enumerate(ticks):\n    tick.label = f"observatory frame/horizon tick {9 * i:03d}"\nbase = Pos(-10, -10, 0) * ${block(20, 20, 20)}\nbase.label = "base"\nlid = Pos(-10, -10, 18) * ${block(20, 20, 4)}\nlid.label = "lid"\nshow(base, lid, *ticks)`));
    expect(r.lines.slice(0, 3)).toEqual(["faults of pieces:", expect.stringMatching(/^ {2}- pieces inside each other as the program stands: base and lid share 800 mm³ /), expect.stringMatching(/^volume /)]);
    expect(r.lines[3]).toMatch(/ · 42 pieces pulled apart: base, lid, observatory frame\/horizon tick \d{3}, .*, … \d+ more · /);
    const advice = r.lines.slice(r.lines.indexOf("printing advice:") + 1, r.lines.indexOf("printing advice:") + 5);
    expect(advice).toEqual([
      expect.stringMatching(/^ {2}- observatory frame\/horizon tick 000: thinnest wall is about 0.6 mm at /),
      expect.stringMatching(/^ {2}- observatory frame\/horizon tick 009: /),
      expect.stringMatching(/^ {2}- observatory frame\/horizon tick 018: /),
      expect.stringMatching(/^ {2}- 37 more like it: observatory frame\/horizon tick 027, .*, … \d+ more$/),
    ]);
    expect(r.lines.join("\n").length).toBeLessThan(4000);
    // The report as a tool returns it keeps every one.
    expect([(r.report.pieceNames as string[]).length, (r.report.printing as string[]).length]).toEqual([42, 40]);
  });
});

describe("a report given to a reader who has the last one", () => {
  const said = (sections: NonNullable<Reader["had"]>, ok = true) => ({ report: { ok }, sections, lines: ["all of it"], faults: 0 });
  const wall = (mm: number, at: string) => `lid: thinnest wall is about ${mm} mm at ${at}; under 0.8 mm prints poorly`;
  const at = (volume: number, since: number, advice: string[], more: NonNullable<Reader["had"]> = []) =>
    said([...more, { lines: [`volume ${volume} mm³, +${since} since the last build`, "1 body"], facts: [`volume ${volume} mm³`, "1 body"] }, { title: "observations", lines: ["moves: lid", "echo: gap = 0.2"] }, ...(advice.length ? [{ title: "printing advice", lines: advice }] : [])]);

  it("is whole the first time, then one line where nothing of it is new: what changed since the build before it is not", () => {
    const reader: Reader = {};
    expect(news(at(1000, 400, []), reader)).toEqual(["all of it"]);
    expect(news(at(1000, 0, []), reader)).toEqual(["(Its report is the last one you were given, line for line; build_project gives it whole.)"]);
    // A build's is given whole, whatever its reader has, and is the one they have from then on.
    expect(whole(at(900, -100, []), reader)).toEqual(["all of it"]);
    expect(news(at(900, 0, []), reader)).toEqual([expect.stringMatching(/^\(Its report is the last one/)]);
  });

  it("is the lines that are new, each list's under its title, what the last one alone had, and how many are the same", () => {
    const reader: Reader = {};
    whole(at(1000, 0, [wall(0.5, "(1, 2, 3)")]), reader);
    // The same advice with other numbers is new, and nothing of it is gone.
    expect(news(at(1000, 0, [wall(0.6, "(4, 5, 6)")]), reader)).toEqual(["printing advice:", `  - ${wall(0.6, "(4, 5, 6)")}`, "(4 more lines are as in the last report you were given; build_project gives a whole one.)"]);
    expect(news(at(1200, 200, [], [{ title: "faults", lines: ["echo: \"WARNING: loose\""] }]), reader)).toEqual([
      "faults:",
      '  - echo: "WARNING: loose"',
      "volume 1200 mm³, +200 since the last build",
      "no longer said:",
      `  - printing advice: ${wall(0.6, "(4, 5, 6)")}`,
      "(3 more lines are as in the last report you were given; build_project gives a whole one.)",
    ]);
    // A long list gone is told by its first few.
    whole(said([{ title: "observations", lines: Array.from("abcdefgh", (c) => `part ${c} floats`) }]), reader);
    expect(news(said([]), reader)).toEqual(["no longer said:", ...Array.from("abcdef", (c) => `  - observations: part ${c} floats`), "  - … 2 more"]);
  });

  it("of a build that failed is whole, and leaves them with the last of one that did not", () => {
    const reader: Reader = {};
    whole(at(1000, 0, []), reader);
    expect(news(said([{ lines: ["error: no"] }], false), reader)).toEqual(["all of it"]);
    expect(news(at(1000, 0, []), reader)).toEqual([expect.stringMatching(/^\(Its report is the last one/)]);
  });
});

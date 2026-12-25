import { describe, expect, it } from "vitest";
import { fixRequest, problemsOf, worst } from "./checks";
import { sweepChecks } from "../../cad/checks/sweepReport";
import { buildChecks, surfaceCheck } from "../../cad/checks";
import type { CadReport } from "../../cad/shared";

const report = (p: Partial<NonNullable<CadReport["printability"]>>, diagnostics: CadReport["diagnostics"] = []): CadReport => ({
  ok: true,
  volume: 32000,
  bbox: { min: [0, 0, 0], max: [80, 40, 10], size: [80, 40, 10] },
  solidCount: 1,
  bodyVolumes: [32000],
  diagnostics,
  printability: { manifold: true, openEdges: 0, nonManifoldEdges: 0, overhangArea: 0, overhangFraction: 0, base: { area: 3200, z: 0 }, minWall: 10, diagnostics: [], ...p },
});

/** The engine's own note of what overhangs (engine/cad/printability.cpp `standing`). */
const OVERHANG: CadReport["diagnostics"][number] = { code: "overhang", category: "printing", severity: "info", message: "30% of the surface slopes less than 31° from the horizontal and would need support in PLA" };

describe("surface classification", () => {
  it("never counts non-manifold edges as open edges", () => {
    const s = surfaceCheck({ openEdges: 0, nonManifoldEdges: 4 })!;
    expect(s.level).toBe("warn");
    expect(s.title).toBe("4 non-manifold edges");
    expect(s.title).not.toMatch(/open|watertight/);
  });

  it("names open edges as a hole, and lists touching edges beside them, not added to them", () => {
    const s = surfaceCheck({ openEdges: 3, nonManifoldEdges: 2 })!;
    expect(s.level).toBe("error");
    expect(s.title).toBe("not watertight — 3 open edges, 2 non-manifold edges");
  });

  it("a closed surface is watertight; a clean piece adds nothing", () => {
    expect(surfaceCheck({ openEdges: 0, nonManifoldEdges: 0 })?.level).toBe("ok");
    expect(surfaceCheck({ openEdges: 0, nonManifoldEdges: 0 }, "lid")).toBeNull();
  });

  it("names the piece a fault belongs to", () => {
    const items = buildChecks(report({}), [{ name: "lid", manifold: false, openEdges: 2, minWall: 0.4 }]);
    expect(items.filter((i) => i.title.startsWith("lid: ")).map((i) => i.title)).toEqual(["lid: not watertight — 2 open edges", "lid: thinnest wall about 0.4 mm"]);
    expect(items.find((i) => i.id === "wall:lid")?.advice).toBe(true);
    expect(worst(items)).toBe("error");
  });

  it("reads the report's typed facts: levels from severity, printing as advice, a reader's tally left to the agent", () => {
    const diagnostics: CadReport["diagnostics"] = [
      { code: "separate-bodies", category: "geometry", severity: "info", message: "2 separate bodies (35061 mm³, 15857 mm³)" },
      { code: "long-bridge", category: "printing", severity: "info", message: "a 40 mm bridge with nothing under it" },
      { code: "fragment-candidate", category: "geometry", severity: "warning", message: "a small disconnected body of 0.20 mm³" },
      { code: "off-panel", category: "parameters", severity: "warning", message: "a color literal in the geometry", line: 12 },
      { code: "counted", category: "tally", severity: "info", message: "counted: 3× clip" },
    ];
    const whole = buildChecks(report({}, diagnostics)).filter((i) => i.id.startsWith("diag"));
    expect(whole.map((i) => [i.level, i.advice ?? false])).toEqual([["info", false], ["info", true], ["warn", false], ["warn", false]]);
    // Said once, where its first sentence is all it says.
    expect(whole[0].detail).toBeUndefined();
    expect(whole[3].detail).toMatch(/\(line 12\)$/);
  });

  it("counts separate bodies only where they are not the assembly's own pieces, titled before its list of them", () => {
    const listed = "2 separate bodies besides any colored inserts (15288 mm³ at (0, 3.2, 8.5), 60×46.4×17 mm; 5739 mm³ at (0, 3.2, 15.5), 60×46.4×9 mm)";
    const bodies = (n: number): CadReport["diagnostics"] => [
      { code: "separate-bodies", category: "geometry", severity: "info", message: `${listed}, in an assembly of 2 pieces — separate pieces if the request is for pieces; if these should be one piece, they do not touch`, measurements: { bodies: n, inserts: 0 } },
    ];
    const said = (n: number, named: number) => buildChecks(report({}, bodies(n)), [], undefined, named).filter((i) => i.id.startsWith("diag"));
    // A box and its lid, two pieces as asked: the build line's "2 pieces" says it.
    expect(said(2, 2)).toEqual([]);
    // A third body where two pieces were named, or two bodies of one part: said, titled before the list its first ";" is inside.
    expect(said(3, 2).map((i) => i.title)).toEqual(["2 separate bodies besides any colored inserts"]);
    expect(said(2, 0).map((i) => i.title)).toEqual(["2 separate bodies besides any colored inserts"]);
  });

  it("carries where on the part an item is, named short for its mark: the thinnest wall, a hole, a piece's wall, a finding of the build, letters too small", () => {
    const diagnostics: CadReport["diagnostics"] = [
      { code: "open-surface", category: "geometry", severity: "warning", message: "not watertight: 4 open edges at (5, 5, 10), 10×10×0 mm", where: "at (5, 5, 10), 10×10×0 mm", at: [5, 5, 10] },
      { code: "fragment-candidate", category: "geometry", severity: "warning", message: "a small disconnected body of 0.06 mm³ at (60.2, 0.2, 0.2)", at: [60.2, 0.2, 0.2] },
      { code: "separate-bodies", category: "geometry", severity: "info", message: "2 separate bodies" },
      { code: "small-letters", category: "printing", severity: "warning", message: "these letters are too small to print: make them at least 13 mm tall — a stroke only 0.13 mm thick at (3.6, 0.3, 2), thinner than one 0.4 mm extrusion line, which a slicer leaves out; bolder letters can be smaller", at: [3.6, 0.3, 2], line: 3 },
    ];
    const items = buildChecks(report({ openEdges: 4, minWall: 0.3, minWallAt: [30, 12, 4] }, diagnostics), [{ name: "lid", manifold: true, minWall: 0.5, minWallAt: [1, 2, 3] }]);
    expect(items.find((i) => i.id === "surface")?.spot).toEqual({ at: [5, 5, 10], name: "open edges" });
    expect(items.find((i) => i.id === "wall")?.spot).toEqual({ at: [30, 12, 4], name: "thinnest wall" });
    expect(items.find((i) => i.id === "wall:lid")?.spot).toEqual({ at: [1, 2, 3], name: "thinnest wall" });
    expect(items.find((i) => i.id.startsWith("diag:fragment-candidate"))?.spot).toEqual({ at: [60.2, 0.2, 0.2], name: "loose body" });
    // Titled with the size the letters need, and the line that draws them under it.
    expect(items.find((i) => i.id.startsWith("diag:small-letters"))).toMatchObject({ title: "these letters are too small to print: make them at least 13 mm tall", detail: expect.stringMatching(/can be smaller \(line 3\)$/), spot: { at: [3.6, 0.3, 2], name: "small letters" } });
    // What says no place has none to show.
    expect(items.find((i) => i.id.startsWith("diag:separate-bodies"))?.spot).toBeUndefined();
    expect(items.filter((i) => i.spot).every((i) => i.spot!.name.length <= 14)).toBe(true);
  });

  it("says a wall it could not measure was not measured, never that it passed", () => {
    expect(buildChecks(report({ minWall: null })).find((i) => i.id === "wall")).toMatchObject({ level: "info", title: "Wall thickness not measured" });
  });

  it("keeps printing advice apart from faults", () => {
    const items = buildChecks(report({ minWall: 0.5, base: null }, [OVERHANG]));
    expect(items.filter((i) => i.advice).map((i) => i.id)).toEqual(["wall", "overhang", "base"]);
    expect(items.find((i) => i.id === "overhang")?.title).toBe(OVERHANG.message);
    expect(worst(items)).toBe("info");
  });

  it("a failed render has no build checks to show", () => {
    expect(buildChecks({ ok: false, error: "syntax error", diagnostics: [] })).toEqual([]);
  });
});

describe("the Fix request", () => {
  it("sends the faults and warnings the status bar counts, each said once, and no advice", () => {
    const diagnostics: CadReport["diagnostics"] = [{ code: "off-panel", category: "parameters", severity: "warning", message: "a color literal in the geometry. The panel cannot show it", line: 12 }];
    const items = [
      ...buildChecks(report({ nonManifoldEdges: 4 }, [...diagnostics, OVERHANG])),
      ...sweepChecks({
        baseline: { value: { kind: "string", value: "default" }, literal: "the defaults", ok: true, faults: [], ms: 1 },
        renders: 2,
        ms: 5,
        panel: [],
        still: [],
        swept: [
          {
            name: "hole",
            group: "",
            line: 1,
            range: { min: 2, max: 30 },
            annotated: true,
            slider: true,
            samples: [2, 30].map((value) => ({ value: { kind: "number", value }, literal: `hole = ${value}`, ok: true, faults: [], ms: 1 })),
            domain: { min: 2, max: 12 },
            faults: [
              { kind: "broke", message: "hole = 30: the render failed" },
              { kind: "refused", message: "hole = 2: the program refuses what its range offers — too small for an M3 screw, at line 9" },
            ],
          },
        ],
        skipped: [],
      }),
    ];
    const problems = problemsOf(items);
    expect(problems.map((p) => p.level)).toEqual(["warn", "warn", "warn", "warn"]);
    expect(fixRequest(problems, 7)).toBe(
      [
        "Fix all 4 problems the checks flag on version #7:",
        "- 4 non-manifold edges: Two walls only just meet along an edge. The surface is closed, and slicers repair this; overlapping them slightly, or parting them, removes it.",
        "- a color literal in the geometry. The panel cannot show it (line 12)",
        "- hole = 30: the render failed",
        "- hole = 2: the program refuses what its range offers: too small for an M3 screw, at line 9. Sampled: 2, 30.",
      ].join("\n"),
    );
    expect(fixRequest(problems.slice(0, 1), 7)).toMatch(/^Fix the problem the checks flag on version #7:\n- 4 non-manifold edges/);
  });
});

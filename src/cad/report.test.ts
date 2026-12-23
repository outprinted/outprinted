import { describe, expect, it } from "vitest";
import type { BuildState } from "../engine/build/state";
import { HEAD } from "./build123d/programs.testing";
import { told } from "./report";
import type { CadReport } from "./shared";

const okReport: CadReport = {
  ok: true,
  volume: 1000,
  bbox: { min: [0, 0, 0], max: [10, 10, 10], size: [10, 10, 10] },
  centerOfMass: [5, 5, 5],
  solidCount: 1,
  bodyVolumes: [1000],
  diagnostics: [],
  printability: { manifold: true, openEdges: 0, nonManifoldEdges: 0, overhangArea: 0, overhangFraction: 0, base: { area: 100, z: 0 }, minWall: 10, diagnostics: [] },
};

const docOf = (code: string): BuildState => ({ id: "report-params", code, history: [], report: okReport });

describe("a build that failed", () => {
  it("says the last good part still shows only where there is one", async () => {
    const failed = { ok: false, error: "TypeError", diagnostics: [] };
    const none = docOf(`${HEAD}show(Box(1, 2))\n`);
    expect((await told(none, failed, null)).lines).toEqual(["The program did not build, so there is no part to show yet; the program is kept for you to repair."]);
    const shown = { code: `${HEAD}show(Box(10, 10, 10))\n`, output: "k", report: okReport, read: {}, values: {}, points: {}, unread: {}, ms: 1 };
    expect((await told({ ...none, shown }, failed, null)).lines).toEqual(["The program did not build, so the previous geometry is still showing; the program is kept for you to repair."]);
  });
});

describe("build report parameter summary", () => {
  it("lists visible panel parameters while excluding hidden and inactive ones", async () => {
    const code = `${HEAD}# [Body]
width = 20  # [10:50]
units = "mm"  # [mm, inch]
inch_w = 1
# [Hidden]
magic = 42

show(Box(inch_w * 25.4 if units == "inch" else width, 10, 10))
`;
    const out = await told(docOf(code), okReport, null);
    expect(out.fields.parameters).toEqual(["width", "units"]);
    expect(out.lines[2]).toBe("parameters (2): width, units");
  });

  it("omits the parameters line when the program exposes none", async () => {
    const code = `${HEAD}show(Box(10, 10, 10))\n`;
    const out = await told(docOf(code), okReport, null);
    expect(out.fields.parameters).toBeUndefined();
    expect(out.lines).toHaveLength(2);
  });

  it("truncates parameter names cleanly past twenty while preserving the total count", async () => {
    const decls = Array.from({ length: 23 }, (_, i) => `p${i} = ${i + 1}`).join("\n");
    const sum = Array.from({ length: 23 }, (_, i) => `p${i}`).join(" + ");
    const code = `${HEAD}${decls}\n\nshow(Box(${sum}, 10, 10))\n`;
    const out = await told(docOf(code), okReport, null);
    expect(out.fields.parameters).toHaveLength(23);
    expect(out.lines[2]).toMatch(/^parameters \(23\): p0, p1, .*, p19, …$/);
  });
});

import type { ParsedMesh } from "../mesh/triangles";
import { type Held, output } from "../mesh/names";
import { describe, expect, it } from "vitest";
import { describeComparison } from "./inspect";
import type { ImportJobs } from "./jobs";
import { importJob, solidsIn } from "./jobs.testing";
import { cannotRender } from "../../engine/build/runner";
import { installed } from "../../testing/restart";
import { buildPart } from "../kind.testing";
import { py } from "../build123d/programs.testing";

await installed();

/**
 * A rebuild against the model it copies: the bracket of engine/fixtures/bracket.step
 * written as a program, whole and then without its bore, and each compared
 * with the file, as the language's build of it has it, as solids and as
 * surfaces.
 */

const bracket = (bore: boolean, dx = 0) =>
  py(`bracket = fillet(Box(40, 30, 5, align=(Align.CENTER, Align.CENTER, Align.MIN)).edges().filter_by(Axis.Z), 3) + Pos(0, 0, 6.5) * Cylinder(6, 13)
for x in (-12.0, 12.0):
    for y in (-7.0, 7.0):
        bracket = bracket - Pos(x, y, 2.5) * Cylinder(1.7, 7)
${bore ? "bracket = bracket - Pos(0, 0, 6.5) * Cylinder(2.5, 15)\n" : ""}show(Pos(${dx}, 0, 0) * bracket)`);

/** The part a program builds, as the box holds it: the triangles it is shown in, by their name. */
async function built(code: string): Promise<Held> {
  const { report, build } = await buildPart({ code });
  expect(report.ok, report.error).toBe(true);
  return output(build!.output);
}

/** The part against bracket.step, as compare_model compares them. */
async function compared(part: Held, opts: Parameters<ImportJobs["compare"]>[3] = {}) {
  const r = await importJob("compare", part, await solidsIn("bracket.step"), "step", opts);
  if ("error" in r) throw new Error(r.error);
  return r;
}

describe.skipIf(cannotRender())("comparing a rebuild with its model", () => {
  it("matches a faithful rebuild, and draws both surfaces gray", async () => {
    const { comparison: c, picture } = await compared(await built(bracket(true)), { pictures: { width: 240 } });
    const text = describeComparison(c, "assets/bracket.step").join("\n");
    expect(c.match, text).toBe(true);
    expect(c.solids!.overlap).toBeGreaterThan(0.995);
    expect(text).toMatch(/^The part matches assets\/bracket\.step within 0\.05 mm\./);
    expect(text).toMatch(/Missing: nothing to speak of\.\nExtra: nothing to speak of\./);
    expect(picture?.view).toBe("isometric+top+front+left+bottom");
  });

  it("finds the bore a rebuild left out, where it is, as extra material and as the model's surface inside the part", async () => {
    const { comparison: c } = await compared(await built(bracket(false)));
    const text = describeComparison(c, "assets/bracket.step").join("\n");
    expect(c.match).toBe(false);
    // π · 2.5² · 13 of material where the model has its bore.
    expect(c.solids!.extra[0].volume).toBeCloseTo(Math.PI * 2.5 ** 2 * 13, -1);
    expect(c.solids!.extra[0].at.map((x) => Math.round(x) || 0)).toEqual([0, 0, 7]);
    expect(text).toMatch(/Extra — material the part has and the model lacks, largest first: 25\d\.\d+ mm³ at \(0, 0, 6\.5\), 5 × 5 × 13 mm/);
    // The bore's wall runs through the part's material: inside it, 2.5 mm from its nearest face.
    expect(c.modelToPart.outside).toBe(false);
    expect(c.modelToPart.max).toBeGreaterThan(2);
    expect(text).toMatch(/The model's surface: [\d.]+% within/);
  });

  it("says where a part sits off the model's box", async () => {
    const { comparison: c } = await compared(await built(bracket(true, 2)));
    expect(c.match).toBe(false);
    expect(describeComparison(c, "m").join("\n")).toMatch(/Box: the part's x runs -18 to 22 where the model's runs -20 to 20\./);
  });
});

describe("measuring how far apart two surfaces lie", () => {
  it("measures each surface finely, not at its triangles' middles: a square of two triangles, half of it past the model", async () => {
    const square = (x: number): ParsedMesh => ({ tris: new Float32Array([0, 0, 0, x, 0, 0, x, 10, 0, 0, 0, 0, x, 10, 0, 0, 10, 0]), count: 2, colors: [null, null] });
    const { comparison: c } = await importJob("versions", square(10), square(5));
    // Each point of the part's right half lies as far from the model as it is past x = 5: 1.25 mm on average over the part, 5 at most.
    expect(c.partToModel.mean).toBeCloseTo(1.25, 1);
    expect(c.partToModel.max).toBeGreaterThan(4.8);
    expect(c.modelToPart.max).toBeLessThan(1e-6);
  });
});

import { describe, expect, it } from "vitest";
import { box, boxFaces, mesh } from "../mesh/mesh.testing";
import { concatMeshes } from "../mesh/triangles.testing";
import type { Vec3 } from "../shapes";
import { entryText } from "../../shared/unzip.testing";
import { block, py } from "../build123d/programs.testing";
import { readsFit } from "../build123d/program";
import { cannotRender } from "../../engine/build/runner";
import { installed } from "../../testing/restart";
import { getSession, mutateCode } from "../../document/session";
import { allCommands } from "../../commands/table";
import type { Doc } from "../../commands/commands";
import { printInput, printJob } from "./jobs.testing";
import { PRINTERS } from "./printers";
import { boughtWords, offersTest, readRegion, type Region } from "./region";
import { cannotSlice } from "./slice";
import { testPrintOf } from "./testprint";

await installed();

const A1 = PRINTERS.find((p) => p.name === "Bambu Lab A1 0.4 nozzle");

/** The plan of a print of a 20 mm tower 30 tall and a 5 mm foot beside it, pausing at 20 mm, for a test of `region`, where one is given: its pieces and the heights it pauses at, to a tenth of a mm. */
async function planned(region?: Region) {
  const input = printInput([{ name: "tower", mesh: box([0, 0, 0], [20, 20, 30]) }, { name: "foot", mesh: box([40, 0, 0], [60, 20, 5]) }], { printer: A1, settings: { pauses: [20] } });
  const plan = await printJob("printPlanOf", { ...input, ...(region ? { region } : {}) });
  if (!plan || "refused" in plan) return plan;
  return { pieces: plan.plates.flatMap((p) => p.pieces), pauses: plan.plates.flatMap((p) => p.pauses.map((x) => Math.round(x.z * 10) / 10)) };
}

describe("a test print of a box of the part", () => {
  it("is each piece cut to what of it the box holds, set down on the bed with its pauses, a piece the box misses left out", async () => {
    // Each pause is said at the top of the first layer over its height.
    expect(await planned()).toEqual({ pieces: ["tower", "foot"], pauses: [20.2] });
    // From 15 mm up the tower alone: set down on the bed, it pauses 5 mm up, where the whole pauses at 20.
    expect(await planned({ min: [-1, -1, 15], max: [61, 21, 25] })).toEqual({ pieces: ["tower"], pauses: [5.2] });
    expect(await planned({ min: [100, 100, 100], max: [110, 110, 110] })).toBeNull();
  });

  it("takes with a piece what of its supports the box holds, and whole any blank the box reaches, which it pauses for", async () => {
    const post = { name: "post", mesh: box([0, 0, 0], [20, 20, 30]), supports: [box([30, 0, 0], [40, 20, 30])], blanks: [{ name: "plug", mesh: box([60, 0, 0], [70, 10, 10]), inside: box([5, 5, 10], [15, 15, 20]) }] };
    const of = async (min: Vec3, max: Vec3) => {
      const plan = await printJob("printPlanOf", { ...printInput([post], { printer: A1 }), region: { min, max } });
      return plan && !("refused" in plan) ? plan.plates.map((p) => [p.pieces, p.pauses.map((x) => Math.round(x.z * 10) / 10)]) : plan;
    };
    expect(await of([-1, -1, 15], [41, 21, 31])).toEqual([[["plug"], []], [["post"], [5.2]]]);
    expect(await of([-1, -1, -1], [41, 21, 8])).toEqual([[["post"], []]]);
    // The support alone is no test of anything.
    expect(await of([25, -1, -1], [41, 21, 31])).toBeNull();
  });

  it("keeps the colors painted on a piece where the box cuts it, its cut faces in the piece's own filament", async () => {
    // A red 20 × 10 × 4 plate, its bottom and top painted black, cut to its half from x 10.
    const plate = box([0, 0, 0], [20, 10, 4], "#ea5242");
    const painted = { ...plate, colors: plate.colors.map((c, t) => (t < 4 ? "#1a1a1a" : c)) };
    const made = (await printJob("bambuFile", { ...printInput([{ name: "plate", mesh: painted }], { printer: A1 }), region: { min: [10, -1, -1], max: [21, 11, 5] } })) as { file: Uint8Array };
    const xml = (await entryText(made.file, "3D/3dmodel.model"))!;
    // Each triangle painted is cut from the bottom or the top, none from the sides or the cut.
    const painting = [...xml.matchAll(/<triangle v1="(\d+)" v2="(\d+)" v3="(\d+)"[^>]*paint_color=/g)].map((m) => m.slice(1).map(Number));
    const z = [...xml.matchAll(/<vertex x="[^"]+" y="[^"]+" z="([^"]+)"/g)].map((m) => Number(m[1]));
    expect(painting.length).toBeGreaterThan(1);
    expect(painting.every((corners) => corners.every((v) => z[v] === z[corners[0]]))).toBe(true);
    expect(JSON.parse((await entryText(made.file, "Metadata/project_settings.config"))!).filament_colour).toEqual(["#EA5242", "#1A1A1A"]);
  });

  it("leaves be a piece that is no closed solid where the box holds all of it or none, and refuses to cut one", async () => {
    // A tray with no top, beside a closed tower.
    const tray = mesh(boxFaces([40, 0, 0], [60, 20, 5]).filter((_, t) => t !== 2 && t !== 3));
    const pieces = (plan: Awaited<ReturnType<typeof printJob<"printPlanOf">>>) => (plan && !("refused" in plan) ? plan.plates.flatMap((p) => p.pieces) : plan);
    const test = async (min: Vec3, max: Vec3) => pieces(await printJob("printPlanOf", { ...printInput([{ name: "tower", mesh: box([0, 0, 0], [20, 20, 30]) }, { name: "tray", mesh: tray }], { printer: A1 }), region: { min, max } }));
    expect(await test([-1, -1, 15], [21, 21, 25])).toEqual(["tower"]);
    expect(await test([-1, -1, -1], [61, 21, 10])).toEqual(["tower", "tray"]);
    expect(await test([-1, -1, -1], [61, 21, 3])).toEqual({ refused: "tray is not a closed solid, so the box cannot cut it: name a box that holds all of it or none of it" });
  });

  it("says which bought parts go in once it is printed, and which the box leaves out", async () => {
    // A magnet sealed in a tower 10 mm up, and a screw beside it in no piece; cut under the magnet's top, the tower holds it open upward.
    const hardware = concatMeshes([box([8, 8, 10], [12, 12, 12]), box([100, 0, 0], [104, 4, 4])]);
    const loose = async (region?: Region) => {
      const plan = await printJob("printPlanOf", { ...printInput([{ name: "tower", mesh: box([0, 0, 0], [20, 20, 30]) }], { printer: A1, hardware }), ...(region ? { region } : {}) });
      return plan && !("refused" in plan) ? plan.loose.map((l) => [l.piece, l.open]) : plan;
    };
    expect(await loose()).toEqual([[null, []]]);
    expect(await loose({ min: [-1, -1, -1], max: [21, 21, 11.6] })).toEqual([
      ["tower", ["up"]],
      [null, []],
    ]);
    expect(boughtWords({ after: 1, outside: 1 })).toBe("1 bought part goes in once it is printed, and 1 lies outside the box");
    expect(boughtWords({ after: 0, outside: 3 })).toBe("3 bought parts lie outside the box");
    expect(boughtWords({ after: 2, outside: 0 })).toBe("2 bought parts go in once it is printed");
  });

  it("is a box with every side of some length, and offered first for a print of over an hour of a part with a fit only", () => {
    expect(readRegion({ min: [0, 0, 0], max: [10, 10, 5] })).toEqual({ min: [0, 0, 0], max: [10, 10, 5] });
    expect(readRegion({ min: [0, 0, 5], max: [10, 10, 5] })).toBeUndefined();
    expect(readRegion({ min: [0, 0], max: [10, 10, 5] })).toBeUndefined();
    expect(offersTest(59 * 60, true)).toBe(false);
    expect(offersTest(3600, true)).toBe(false);
    expect(offersTest(61 * 60, true)).toBe(true);
    expect(offersTest(3 * 3600, false)).toBe(false);
  });

  it("knows a part with a fit to test: a size it reads from the sheets, or a gap it keeps with fit()", async () => {
    expect(await readsFit(py(`show(${block(10)})`))).toBe(false);
    expect(await readsFit(py(`rim = measured("rim-depth")\nshow(${block("rim")})`))).toBe(true);
    expect(await readsFit(py(`gap = 0.2\nshow(${block("10 + 2 * fit(gap)")})`))).toBe(true);
  });
});

describe.skipIf(cannotRender() || cannotSlice())("test_print", () => {
  it("names a box of the built part, slices it, keeps it for the Print tab, refuses one that holds nothing, and clears it", async () => {
    const s = await getSession(`test-print-${Date.now()}`);
    await mutateCode(s, () => py(`show(${block(60, 40, 12)})`), "write program");
    const doc: Doc = { id: () => s.id, current: async () => s, link: (path) => `http://app.test${path}`, bring: async () => ({ error: "nothing is fetched here" }), asked: new Set() };
    const run = (box: unknown) => allCommands().test_print.run(doc, { box });

    const named = await run({ min: [-1, -1, -1], max: [15, 41, 4] });
    expect(named.lines[0]).toMatch(/^test print: x -1 to 15, y -1 to 41, z -1 to 4 mm of the part as laid out to print — part, cut to it, on one plate; \d+ min and [\d.]+ g, as sliced$/);
    expect(s.testPrint).toEqual({ min: [-1, -1, -1], max: [15, 41, 4] });
    const test = await testPrintOf(s);
    expect([test?.pieces, test!.sliced!.seconds > 0, test?.picture?.startsWith("data:image/png")]).toEqual([["part"], true, true]);

    const missed = await run({ min: [100, 100, 100], max: [110, 110, 110] });
    expect([missed.exit, missed.lines[0]]).toEqual([1, "the test print of x 100 to 110, y 100 to 110, z 100 to 110 mm cannot be made: the box holds none of the part"]);
    expect(s.testPrint).toEqual({ min: [-1, -1, -1], max: [15, 41, 4] });

    expect((await run(null)).lines).toEqual(["test print cleared"]);
    expect([s.testPrint, await testPrintOf(s)]).toEqual([undefined, null]);
  }, 240_000);
});

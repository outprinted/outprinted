import { type ParsedMesh } from "../mesh/triangles";
import { concatMeshes } from "../mesh/triangles.testing";
import { describe, expect, it } from "vitest";
import { box } from "../mesh/mesh.testing";
import type { Build } from "../../engine/build/state";
import { uncountedOf } from "./bill";
import { printInput, printJob } from "./jobs.testing";
import { PRINTERS } from "./printers";
import type { PrintSettings } from "./settings";

// A 20 mm cube and three 10 mm cubes, each its own object on the plate.
const spacers = () => concatMeshes([box([0, 0, 0], [20, 20, 20], "#ea5242"), ...[0, 1, 2].map((i) => box([30 + i * 15, 0, 0], [40 + i * 15, 10, 10], "#1a1a1a"))]);

/** The pieces on each plate of a print of `mesh`, by name, laid out on the A1's 256 mm bed. */
async function platesOf(name: string, mesh: ParsedMesh, counts: PrintSettings["counts"]) {
  const printer = PRINTERS.find((p) => p.name === "Bambu Lab A1 0.4 nozzle")!;
  const plan = await printJob("printPlanOf", printInput([{ name, mesh }], { printer, settings: { counts } }));
  return plan && !("refused" in plan) ? plan.plates.map((p) => p.pieces) : plan;
}

/** Repaint some triangles, as a union does: the face is black, the solid is not. */
function paint(mesh: ParsedMesh, from: number, to: number, color: string): ParsedMesh {
  const colors = [...mesh.colors];
  for (let t = from; t < to; t++) colors[t] = color;
  return { ...mesh, colors };
}

const PLATE = box([0, 0, 0], [20, 10, 4], "#ea5242");
/** An insert filling a pocket shares every vertex of that pocket with the plate. */
const INSERT = box([20, 0, 0], [24, 10, 4], "#1a1a1a");

/** The pieces to print of a single named mesh. */
const rowsOf = (mesh: ParsedMesh, name = "alien") => printJob("printedOf", [{ name, mesh }]);

describe("what to print", () => {
  it("is one row for pieces printed again, each with its colors and size, and the setting that counts it", async () => {
    expect(await printJob("printedOf", [{ name: "Spacers", mesh: spacers() }])).toEqual([
      { name: "Spacers 1", count: 1, colors: ["#ea5242"], size: [20, 20, 20], setting: "count_spacers_1" },
      { name: "Spacers", count: 3, colors: ["#1a1a1a"], size: [10, 10, 10], setting: "count_spacers" },
    ]);
    // Counted, each row is as many as its count says, 0 left off and still listed, so it can be counted back.
    expect((await printJob("printedOf", [{ name: "Spacers", mesh: spacers() }], { count_spacers: 0, count_spacers_1: 4 })).map((r) => [r.name, r.count])).toEqual([
      ["Spacers 1", 4],
      ["Spacers", 0],
    ]);
    // A name with no letter or digit has nothing to name its count by.
    expect((await printJob("printedOf", [{ name: "—", mesh: box([0, 0, 0], [10, 10, 10]) }]))[0].setting).toBeUndefined();
  });

  it("has a support made with a piece in the piece, and a row for a blank laid into it, one for each of the piece", async () => {
    const post = { name: "post", mesh: box([0, 0, 0], [10, 10, 30], "#ea5242"), supports: [box([20, 0, 0], [30, 10, 30], "#1a1a1a")], blanks: [{ name: "plug", mesh: box([40, 0, 0], [50, 10, 5]), inside: box([0, 0, 0], [10, 10, 5]) }] };
    const row = { colors: ["#ea5242"], size: [10, 10, 30] };
    expect(await printJob("printedOf", [post])).toMatchObject([{ name: "post", count: 1, ...row }, { name: "plug", count: 1, colors: ["#ea5242"], size: [10, 10, 5], setting: "count_plug" }]);
    const counted = async (counts: PrintSettings["counts"]) => (await printJob("printedOf", [post], counts)).map((r) => [r.name, r.count]);
    expect(await counted({ count_post: 3 })).toEqual([["post", 3], ["plug", 3]]);
    expect(await counted({ count_post: 0 })).toEqual([["post", 0], ["plug", 0]]);
    expect(await counted({ count_post: 3, count_plug: 1 })).toEqual([["post", 3], ["plug", 1]]);
  });

  it("is said not to follow a count that names no piece, with the pieces there are and the settings that count them", async () => {
    const program = (counts: string) => ({ code: `# [Print]\n${counts}\n` }) as Build;
    const rows = await printJob("printedOf", [{ name: "Spacers", mesh: spacers() }], { count_spacers: 2 });
    expect(await uncountedOf(program("count_spacers = 2"), rows)).toEqual([]);
    expect(await uncountedOf(program("count_spacers = 2\ncount_spacer = 5"), rows)).toEqual(["count_spacer = 5 counts no piece, so nothing follows it: the pieces are Spacers 1 (count_spacers_1), Spacers (count_spacers)"]);
    // A one-piece part is named after the document: renamed, its count is left behind.
    const stand = await printJob("printedOf", [{ name: "Stand v2", mesh: box([0, 0, 0], [10, 10, 10]) }]);
    expect(await uncountedOf(program("count_stand = 3"), stand)).toEqual(["count_stand = 3 counts no piece, so nothing follows it: the piece is Stand v2, counted by count_stand_v2"]);
    // Stale per-piece overrides warn too, while valid ones stay silent.
    expect(await uncountedOf(program("walls_stand_v2 = 4\ninfill_old = 50\nplate_old = 2"), stand)).toEqual([
      "infill_old = 50 names no piece, so nothing follows it: the piece is Stand v2 (infill_stand_v2)",
      "plate_old = 2 names no piece, so nothing follows it: the piece is Stand v2 (plate_stand_v2)",
    ]);
  });

  it("is as many of a piece as its count says: six of a 100 mm piece fill a 256 mm bed's plate and go on to a second", async () => {
    const tile = box([0, 0, 0], [100, 100, 10]);
    expect(await platesOf("tile", tile, undefined)).toEqual([["tile"]]);
    // Four 100 mm squares to a 256 mm plate, two rows of two; the copies are numbered as the program numbers a piece of several.
    expect(await platesOf("tile", tile, { count_tile: 6 })).toEqual([
      ["tile", "tile 2", "tile 3", "tile 4"],
      ["tile 5", "tile 6"],
    ]);
  });

  it("leaves a piece off at a count of 0, prints fewer of a row at a lower count, and nothing at all where every count is 0", async () => {
    expect(await platesOf("Spacers", spacers(), { count_spacers: 0 })).toEqual([["Spacers 1"]]);
    expect(await platesOf("Spacers", spacers(), { count_spacers: 2 })).toEqual([["Spacers 1"], ["Spacers 2", "Spacers 3"]]);
    // A copy of the one 20 mm cube is numbered on from the highest of its name, past the 10 mm ones.
    expect(await platesOf("Spacers", spacers(), { count_spacers_1: 2 })).toEqual([["Spacers 1", "Spacers 5"], ["Spacers 2", "Spacers 3", "Spacers 4"]]);
    expect(await platesOf("Spacers", spacers(), { count_spacers: 0, count_spacers_1: 0 })).toBeNull();
    expect(await printJob("bambuFile", printInput([{ name: "Spacers", mesh: spacers() }], { settings: { counts: { count_spacers: 0, count_spacers_1: 0 } } }))).toBeNull();
  });

  it("says of each mesh the plates what comes of it stands on and the thickest layer that is cut into, one left off none", async () => {
    const plan = await printJob("printPlanOf", printInput([{ name: "Spacers", mesh: spacers() }, { name: "lid", mesh: box([0, 0, 0], [30, 30, 5]) }], { printer: PRINTERS.find((p) => p.name === "Bambu Lab A1 0.4 nozzle")!, settings: { counts: { count_lid: 0 }, overrides: { spacers_1: { changed: { layer_height: "0.28" } } } } }));
    expect(plan && "meshes" in plan && plan.meshes).toEqual([{ plates: [0, 1], layer: 0.28 }, { plates: [], layer: 0.2 }]);
  });

  it("gives each color of a piece its own part, biggest color first, an insert apart from the piece it touches where welding by vertex cannot part them", async () => {
    // The two solids share four vertices, so welding by vertex alone sees one body.
    expect(await rowsOf(concatMeshes([PLATE, INSERT]))).toEqual([{ name: "alien", count: 1, colors: ["#ea5242", "#1a1a1a"], size: [24, 10, 4], setting: "count_alien" }]);
  });

  it("keeps a painted face with the solid it is painted on, an open patch and no solid of its own", async () => {
    expect((await rowsOf(paint(PLATE, 2, 4, "#1a1a1a"))).map((r) => r.colors)).toEqual([["#ea5242"]]);
  });

  it("keeps a solid closed where it touches itself along an edge, so a spindle on it is not taken for the host", async () => {
    // Two boxes of one color touching along an edge use that edge four times; a spindle of another color stands on the first.
    const host = concatMeshes([box([0, 0, 0], [10, 10, 10], "#232629"), box([10, 10, 0], [20, 20, 10], "#232629")]);
    expect((await rowsOf(concatMeshes([host, box([2, 2, 10], [8, 8, 15], "#b7b8ba")]))).map((r) => r.colors)).toEqual([["#232629", "#b7b8ba"]]);
  });

  it("keeps solids that are nowhere near each other apart, each an object named for its place", async () => {
    expect((await rowsOf(concatMeshes([PLATE, box([100, 0, 0], [110, 10, 4], "#ea5242")]))).map((r) => r.name)).toEqual(["alien 1", "alien 2"]);
  });

  it("keeps a color a fit apart from the next one object: it would drop to the bed on its own", async () => {
    // A steel ring stacked on a black handle with the 0.02 mm fit between them.
    const handle = box([0, 0, 0], [20, 20, 40], "#1b1b1c");
    expect(await rowsOf(concatMeshes([handle, box([2, 2, 40.02], [18, 18, 50], "#b7b8ba")]))).toHaveLength(1);
    // A tenth of a millimeter apart is two objects.
    expect(await rowsOf(concatMeshes([handle, box([2, 2, 40.1], [18, 18, 50], "#b7b8ba")]))).toHaveLength(2);
  });
});

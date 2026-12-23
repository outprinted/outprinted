import { concatMeshes } from "../mesh/triangles.testing";
import { describe, expect, it } from "vitest";
import { box } from "../mesh/mesh.testing";
import type { PrintInput } from "./jobs";
import { printInput, printJob } from "./jobs.testing";

/**
 * What the slicer says of a piece with supports off, on shapes whose answer
 * is plain. That the rules are OrcaSlicer's was checked against its own
 * command line (see the commit); these keep them from drifting. What it warns
 * of, as the print plan says it on the piece's plate, which check_print
 * reads: none for a piece it says nothing of.
 */
type Boxes = Array<[number[], number[]]>;
const made = (boxes: Boxes) => concatMeshes(boxes.map(([a, b]) => box(a as never, b as never)));
const saidBeside = async (boxes: Boxes, beside: Pick<PrintInput["meshes"][number], "supports" | "blanks">) => {
  const plan = await printJob("printPlanOf", printInput([{ name: "piece", mesh: made(boxes), ...beside }]));
  if (!plan || "refused" in plan) throw new Error("no plan");
  return plan.plates[0].support[0];
};
const said = (...boxes: Boxes) => saidBeside(boxes, {});

describe("what the slicer says of a piece with supports off", () => {
  it("says nothing of a block, nor of a slab 2 mm wider than its post all round", async () => {
    expect(await said([[0, 0, 0], [20, 20, 10]])).toBeUndefined();
    expect(await said([[2, 2, 0], [12, 12, 10]], [[0, 0, 10], [14, 14, 12]])).toBeUndefined();
  });

  it("warns of a floating cantilever where a slab reaches 8 mm past its post, and says where", async () => {
    const r = await said([[8, 8, 0], [12, 12, 10]], [[0, 0, 10], [20, 20, 12]]);
    expect(r.warning).toBe("floating cantilever");
    expect(r.spots[0]).toMatchObject({ kind: "cantilever", z: 10.2 });
    expect(r.spots[0].reach).toBeGreaterThan(6);
  });

  it("warns of floating regions where a block hangs in the air from the roof over it", async () => {
    // Two walls, a roof on them, and under its middle a block starting 6 mm up: one piece, which nothing holds up from below.
    const r = await said([[0, 0, 0], [2, 20, 12]], [[18, 0, 0], [20, 20, 12]], [[0, 0, 12], [20, 20, 14]], [[8, 8, 6], [12, 12, 12]]);
    expect(r.warning).toBe("floating regions");
    expect(r.spots[0]).toMatchObject({ kind: "floating", z: 6.2 });
  });

  it("says nothing of what a support made with the piece, or a blank laid into it, is a layer or two under, and warns of what lies further over one", async () => {
    const hanging: Boxes = [[[0, 0, 0], [4, 20, 10]], [[0, 0, 10], [20, 20, 12]]];
    const under = (top: number) => made([[[5, 0, 0], [20, 20, top]]]);
    const plug = (top: number) => ({ name: "plug", mesh: under(top), inside: under(top) });
    expect((await said(...hanging)).warning).toBe("floating cantilever");
    for (const top of [10, 9.8, 9.6]) expect(await saidBeside(hanging, { supports: [under(top)] })).toBeUndefined();
    expect((await saidBeside(hanging, { supports: [under(9)] })).warning).toBe("floating cantilever");
    expect(await saidBeside(hanging, { blanks: [plug(10)] })).toBeUndefined();
    expect((await saidBeside(hanging, { blanks: [plug(9)] })).warning).toBe("floating cantilever");
    // A support that starts in the air itself holds nothing up.
    expect((await saidBeside(hanging, { supports: [made([[[8, 4, 5], [16, 16, 9.8]]])] })).warning).not.toBeNull();
  });
});

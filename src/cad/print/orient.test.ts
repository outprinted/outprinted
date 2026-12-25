import { describe, expect, it } from "vitest";
import { concatMeshes } from "../mesh/triangles.testing";
import { box, mesh } from "../mesh/mesh.testing";
import type { Vec3 } from "../shapes";
import { printInput, printJob } from "./jobs.testing";
import type { Material } from "./settings";

type Profile = Array<[number, number]>;

/**
 * A closed beam `long` mm along Y of a profile in X and Z, its outline
 * counter-clockwise and its ends made of the four-cornered pieces the profile
 * is cut into: a piece with no face inside it, as a build's mesh has none.
 */
function beam(outline: Profile, ends: Profile[], long = 20): ReturnType<typeof mesh> {
  const faces: Vec3[][] = [];
  outline.forEach(([px, pz], i) => {
    const [qx, qz] = outline[(i + 1) % outline.length];
    const [a, b, c, d]: Vec3[] = [[px, 0, pz], [qx, 0, qz], [qx, long, qz], [px, long, pz]];
    faces.push([a, c, b], [a, d, c]);
  });
  for (const end of ends) {
    const [a, b, c, d] = end.map(([x, z]): Vec3 => [x, 0, z]);
    faces.push([a, b, c], [a, c, d]);
    const [e, f, g, h] = end.map(([x, z]): Vec3 => [x, long, z]);
    faces.push([e, g, f], [e, h, g]);
  }
  return mesh(faces);
}

/** A rectangle's four corners, counter-clockwise. */
const rect = (x0: number, z0: number, x1: number, z1: number): Profile => [[x0, z0], [x1, z0], [x1, z1], [x0, z1]];

/** The piece's better way down, as the print plan says it on its plate, which check_print reads; none where it has none. */
const turned = async (m: ReturnType<typeof mesh>, material?: Material) => {
  const plan = await printJob("printPlanOf", printInput([{ name: "piece", mesh: m }], material && { settings: { material } }));
  if (!plan || "refused" in plan) throw new Error("no plan");
  return plan.plates[0].turns[0];
};

describe("a piece's better way down", () => {
  it("turns a T standing on its stem over, the 320 mm² its top holds out then on the bed", async () => {
    const t = await turned(beam([[8, 0], [12, 0], [12, 10], [20, 10], [20, 12], [0, 12], [0, 10], [8, 10]], [rect(8, 0, 12, 10), rect(0, 10, 20, 12)]));
    expect([t?.turned.by, t?.turned.down, Math.round(t!.laid.support), Math.round(t!.turned.support), Math.round(t!.turned.height)]).toEqual(["180° about X", "its top", 320, 0, 12]);
  });

  it("goes by what the print's material holds up: sides that flare at 40° stand in PLA, and are turned over in TPU", async () => {
    const flared: Profile = [[20, 0], [24, 0], [44, 20 * Math.tan((40 * Math.PI) / 180)], [0, 20 * Math.tan((40 * Math.PI) / 180)]];
    expect(await turned(beam(flared, [flared]), "PLA")).toBeUndefined();
    expect((await turned(beam(flared, [flared]), "TPU"))?.turned).toMatchObject({ down: "its top", support: 0 });
  });

  it("leaves a piece that needs no support as it lies", async () => {
    expect(await turned(box([0, 0, 0], [20, 20, 10]))).toBeUndefined();
    // A tag whose inlay rests a fit's gap over the plate under it, which the slicer's layers join: nothing of it hangs.
    expect(await turned(concatMeshes([box([0, 0, 0], [60, 20, 3]), box([5, 5, 3.02], [55, 15, 4], "#e63946")]))).toBeUndefined();
  });

  it("is never one it may tip over in, as a thin plate on its edge", async () => {
    // A 150 mm wide plate, 11 mm thick, hollowed from below and above: lying either way its hollow hangs, and on an edge nothing does.
    const plate = (long: number) => beam([[0, 0], [10, 0], [10, 4], [140, 4], [140, 0], [150, 0], [150, 11], [140, 11], [140, 7], [10, 7], [10, 11], [0, 11]], [rect(0, 0, 10, 4), rect(0, 4, 10, 7), rect(0, 7, 10, 11), rect(10, 4, 140, 7), rect(140, 0, 150, 4), rect(140, 4, 150, 7), rect(140, 7, 150, 11)], long);
    expect(await turned(plate(150))).toBeUndefined();
    // Short enough to stand on its 11 mm, it is turned onto that end.
    expect((await turned(plate(100)))?.turned).toMatchObject({ down: "its +Y side", height: 100 });
    // A strip leaning 27° off upright stands on its edge with nothing hanging, and falls over: it is turned onto its end, 2 mm taller.
    const strip: Profile = [[40, 0], [40, 5], [0, 25], [0, 20]];
    expect((await turned(beam(strip, [strip], 42)))?.turned).toMatchObject({ down: "its +Y side", height: 42 });
  });
});

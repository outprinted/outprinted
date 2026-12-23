import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { keepOutput, readSaid } from "../../engine/build/outputs";
import { cadJob } from "../jobs.testing";
import type { Vec3 } from "../shapes";
import { mesh } from "./mesh.testing";
import { joined, moved, objects, output } from "./names";
import { type Exact, writeObjects } from "./objects.testing";
import type { ParsedMesh } from "./triangles";

/**
 * A solid's exact measures, which a build123d run writes in each object's
 * head (build123d/mesh.py write_vxob): what a build's report says of the
 * object as it was built, where its triangles fall short of its curved
 * faces; and what nothing moved or cut from it says, as they hold no more
 * for that.
 */

/** A Ø20 × 6 mm cylinder on its middle, `x` mm along, as a coarse mesher cuts it, ten flats round: its corners on its circle, its flats inside it, so 1763 mm³ and 19.02 mm across in y. */
function decagon(x = 0): ParsedMesh {
  const at = (k: number, z: number): Vec3 => [x + 10 * Math.cos(((k % 10) * Math.PI) / 5), 10 * Math.sin(((k % 10) * Math.PI) / 5), z];
  return mesh(
    Array.from({ length: 10 }, (_, k): Vec3[][] => [
      [[x, 0, -3], at(k + 1, -3), at(k, -3)],
      [[x, 0, 3], at(k, 3), at(k + 1, 3)],
      [at(k, -3), at(k + 1, -3), at(k + 1, 3)],
      [at(k, -3), at(k + 1, 3), at(k, 3)],
    ]).flat(),
  );
}

/** The decagon's triangles' volume. */
const FLATS = 3000 * Math.sin(Math.PI / 5);

/** The cylinder's own measures, `x` mm along. */
const round = (x = 0): Exact => ({ volume: Math.PI * 10 ** 2 * 6, center: [x, 0, 0], min: [x - 10, -10, -3], max: [x + 10, 10, 3] });

/** Objects kept as a build's, under a key of their own. */
async function kept(...of: Array<{ name: string; mesh: ParsedMesh; exact?: Exact }>): Promise<string> {
  const key = createHash("sha256").update(randomUUID()).digest("hex");
  keepOutput(key, "objects", { output: writeObjects(of), stderr: "", ms: 0 }, null);
  await readSaid(key);
  return key;
}

describe("a solid's exact measures", () => {
  it("are what a build's report and a sweep's setting say of it, its one body's volume too, and its area stays its triangles'", async () => {
    const key = await kept({ name: "drum", mesh: decagon(), exact: round() });
    const m = await cadJob("measureBuild", objects(key), "k");
    expect(m.volume).toBeCloseTo(Math.PI * 600, 6);
    expect(m.bbox).toEqual({ min: [-10, -10, -3], max: [10, 10, 3], size: [20, 20, 6] });
    expect(m.centerOfMass).toEqual([0, 0, 0]);
    expect(m.bodyVolumes).toEqual([m.volume]);
    // Ten flats round 6 mm, and the two decagons that close them.
    expect(m.area).toBeCloseTo(10 * 20 * Math.sin(Math.PI / 10) * 6 + FLATS / 3, 3);
    expect(await cadJob("measureSetting", objects(key), "x")).toMatchObject({ volume: m.volume, size: [20, 20, 6], centroid: [0, 0, 0] });
  });

  it("are dropped where its triangles are moved, which are said where they are moved to", async () => {
    const key = await kept({ name: "drum", mesh: decagon(), exact: round() });
    const m = await cadJob("measureBuild", [moved(output(key), [5, 0, 0])], "k");
    expect(m.volume).toBeCloseTo(FLATS, 2);
    expect(m.bbox!.min[0]).toBeCloseTo(-5, 5);
    expect(m.bbox!.max[0]).toBeCloseTo(15, 5);
    expect(m.bbox!.size[1]).toBeCloseTo(20 * Math.sin((2 * Math.PI) / 5), 5);
  });

  it("of solids joined are their sum, their centers weighed by their volumes and their boxes joined, and none where one has none", async () => {
    const key = await kept({ name: "drum", mesh: decagon(), exact: round() }, { name: "drum 2", mesh: decagon(30), exact: round(30) }, { name: "plain", mesh: decagon(60) });
    const both = await cadJob("measureBuild", [joined([output(key, 0), output(key, 1)])], "k");
    expect(both.volume).toBeCloseTo(2 * Math.PI * 600, 6);
    expect(both.centerOfMass!.map((c) => Math.round(c * 1e9) / 1e9 + 0)).toEqual([15, 0, 0]);
    expect(both.bbox).toEqual({ min: [-10, -10, -3], max: [40, 10, 3], size: [50, 20, 6] });
    const one = await cadJob("measureBuild", [joined([output(key, 0), output(key, 2)])], "k");
    expect(one.volume).toBeCloseTo(2 * FLATS, 2);
    expect(one.bbox!.size[1]).toBeCloseTo(20 * Math.sin((2 * Math.PI) / 5), 5);
  });

  it("are none where a head's are not numbers or its box is inside out", async () => {
    const key = await kept({ name: "not a number", mesh: decagon(), exact: { ...round(), volume: Number.NaN } }, { name: "inside out", mesh: decagon(30), exact: { ...round(30), min: round(30).max, max: round(30).min } });
    for (const i of [0, 1]) expect((await cadJob("measureBuild", [output(key, i)], "k")).volume).toBeCloseTo(FLATS, 2);
  });
});

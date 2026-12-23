import { describe, expect, it } from "vitest";
import type { Vec3 } from "../shapes";
import { box } from "./mesh.testing";
import { cadJob } from "../jobs.testing";

describe("a mechanism's positions weighed in one job", () => {
  it("finds at each position what that position finds alone, a piece that does not move kept between them", async () => {
    const pieces = [
      { name: "housing", statements: [0] },
      { name: "slider", statements: [1] },
      { name: "pin", statements: [2] },
    ];
    // The housing is where it is at every position, as a piece that does not move is; the pin is gone at the second.
    const housing = box([0, 0, 0], [20, 20, 10]);
    const pin = box([18, 18, 0], [24, 24, 4]);
    const positions = [
      [housing, box([30, 0, 0], [40, 10, 10]), pin],
      [housing, box([15, 0, 0], [25, 10, 10]), null],
      [housing, box([5, 5, 5], [15, 15, 15]), pin],
    ];
    const alone = await Promise.all(positions.map(async (meshes) => (await cadJob("overlapsAt", pieces, positions[0], [meshes])).at[0]));
    expect(alone.map((o) => o.length)).toEqual([1, 1, 2]);
    expect((await cadJob("overlapsAt", pieces, positions[0], positions)).at).toEqual(alone);
  });

  /** What two pieces, each a box as built, share of a fault where the second has moved by `by`: their names and how much, mm³. */
  const struck = async (a: { bought?: true; box: [Vec3, Vec3] }, b: { bought?: true; box: [Vec3, Vec3] }, by: Vec3) => {
    const pieces = [a, b].map(({ bought }, i) => ({ name: "ab"[i]!, statements: [i], ...(bought ? { bought } : {}) }));
    const moved = b.box.map((corner) => corner.map((v, k) => v + by[k]!)) as [Vec3, Vec3];
    const { at } = await cadJob("overlapsAt", pieces, [box(...a.box), box(...b.box)], [[box(...a.box), box(...moved)]]);
    return at[0]!.map((o) => [o.a, o.b, Math.round(o.volume * 10) / 10]);
  };
  const bought = true as const;

  it("finds a bought part a piece moves into, and counts only what the move adds to what they share as built", async () => {
    // A bar 10 mm long carried 5 mm into a post it stands 5 mm off.
    expect(await struck({ bought, box: [[20, 0, 0], [24, 4, 20]] }, { box: [[5, 0, 0], [15, 4, 4]] }, [6, 0, 0])).toEqual([["a", "b", 16]]);
    // An insert pressed 1 mm into its boss on every side, which the check of the part at rest says, moved along with it and pulled 4 mm on.
    const insert = { bought, box: [[4, 4, 0], [10, 10, 10]] as [Vec3, Vec3] };
    const boss = { box: [[0, 0, 0], [20, 5, 10]] as [Vec3, Vec3] };
    expect(await struck(boss, insert, [2, 0, 0])).toEqual([]);
    expect(await struck(boss, insert, [0, -3, 0])).toEqual([["a", "b", 180]]);
  });

  it("takes a layer at a seat for the fit, no thicker than 1 mm nor than half the bought part, and two bought parts that sit together for a joint", async () => {
    const plate = { box: [[0, 0, 0], [20, 20, 4]] as [Vec3, Vec3] };
    const button = { bought, box: [[5, 5, 4], [15, 15, 9]] as [Vec3, Vec3] };
    expect(await struck(plate, button, [0, 0, -0.4])).toEqual([]);
    expect(await struck(plate, button, [0, 0, -2])).toEqual([["a", "b", 200]]);
    // A pin 1 mm across beside a cover that slides over all of it: thin, but no layer of it.
    expect(await struck({ bought, box: [[10, 5, 0], [11, 6, 8]] }, { box: [[0, 0, 0], [9.8, 12, 8]] }, [4, 0, 0])).toEqual([["a", "b", 8]]);
    // A laptop's lid turned down into its base, and the same two where they start apart.
    const base = { bought, box: [[0, 0, 0], [30, 20, 2]] as [Vec3, Vec3] };
    expect(await struck(base, { bought, box: [[0, 20, 0], [30, 22, 20]] }, [0, -4, 0])).toEqual([]);
    expect(await struck(base, { bought, box: [[0, 24, 0], [30, 26, 20]] }, [0, -8, 0])).toEqual([["a", "b", 120]]);
  });
});

describe("printed pieces weighed against bought parts", () => {
  it("weighs each printed piece against each bought part, whatever their names, and no two of one kind", async () => {
    const pieces = [
      { name: "frame", statements: [0] },
      { name: "lid", statements: [1] },
      { name: "frame", statements: [2], bought: true as const },
      { name: "nut", statements: [3], bought: true as const },
    ];
    // The lid sits 500 mm³ into the printed frame, the bought frame 400 mm³ into it, and the nut 250 mm³ into the bought frame.
    const meshes = [box([0, 0, 0], [20, 20, 10]), box([5, 5, 5], [15, 15, 15]), box([18, 0, 0], [30, 20, 10]), box([25, 5, 0], [35, 15, 5])];
    expect((await cadJob("boughtOverlaps", pieces, meshes)).map((o) => [o.a, o.b, Math.round(o.volume)])).toEqual([["frame", "frame", 400]]);
  });
});

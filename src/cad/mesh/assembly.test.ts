import { describe, expect, it } from "vitest";
import { box } from "./mesh.testing";
import { cadJob } from "../jobs.testing";

describe("an exact build's assembly, in one job", () => {
  it("names two pieces of one label by their order, and joins to a piece the solid its program sets in it", async () => {
    const named = (name: string, m: ReturnType<typeof box>) => ({ ...m, name });
    // A cabinet and its two doors, both labelled door, and a knob its program makes one piece with the first door.
    const solids = [named("cabinet", box([0, 0, 0], [40, 20, 60])), named("door", box([0, -2, 0], [20, 0, 60])), named("door", box([20, -2, 0], [40, 0, 60])), named("knob", box([16, -4, 30], [18, -2, 32]))];
    const apart = await cadJob("assembly", solids, [-1, -1, -1, 1], null, null);
    expect(apart!.pieces.map((p) => [p.name, Math.round(p.volume), p.statements])).toEqual([
      ["cabinet", 48000, [0]],
      ["door 1", 2408, [1, 3]],
      ["door 2", 2400, [2]],
    ]);
  });
});

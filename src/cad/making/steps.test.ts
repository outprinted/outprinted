import { describe, expect, it } from "vitest";
import type { Vec3 } from "../shapes";
import { unit, type Solid } from "./shape";
import { headed, listed, ownNames } from "./names";
import { assemblyOf, type Unit } from "./steps";

/** Some boxes as one solid, with the faces a box has; `axis` for what is round about it. */
function solid(boxes: Array<[Vec3, Vec3]>, axis?: Solid["axis"]): Solid {
  const tris = boxes.flatMap(([lo, hi]) => {
    const at = (i: number): Vec3 => [i & 1 ? hi[0] : lo[0], i & 2 ? hi[1] : lo[1], i & 4 ? hi[2] : lo[2]];
    return [[0, 2, 3, 1], [4, 5, 7, 6], [0, 1, 5, 4], [2, 6, 7, 3], [0, 4, 6, 2], [1, 3, 7, 5]].flatMap(([a, b, c, d]) => [a, b, c, a, c, d].flatMap((i) => at(i!)));
  });
  const over = (pick: (...n: number[]) => number, end: 0 | 1) => [0, 1, 2].map((k) => pick(...boxes.map((b) => b[end][k]!))) as Vec3;
  return { tris: new Float32Array(tris), min: over(Math.min, 0), max: over(Math.max, 1), faces: [[0, 0, 1], [1, 0, 0], [0, 1, 0]], ...(axis ? { axis } : {}) };
}

const printed = (name: string, ...solids: number[]): Unit => ({ name, kind: "printed", ids: [`printed:${name}`], solids });
const bought = (name: string, ...solids: number[]): Unit => ({ name, kind: "bought", ids: [`bought:${name}`], solids });

/** An upright screw, its head's wider end at `top` or, turned over, at the bottom. */
const screw = (x: number, y: number, z: number, long: number, head: "up" | "down"): Solid => {
  const cap = head === "up" ? z + long : z;
  return solid([[[x - 1.5, y - 1.5, z], [x + 1.5, y + 1.5, z + long]], [[x - 3, y - 3, head === "up" ? cap : cap - 3], [x + 3, y + 3, head === "up" ? cap + 3 : cap]]], { along: [0, 0, 1], at: [x, y, z] });
};

const floor: [Vec3, Vec3] = [[0, 0, 0], [60, 40, 2]];
const walls: Array<[Vec3, Vec3]> = [[[0, 0, 2], [2, 40, 30]], [[58, 0, 2], [60, 40, 30]], [[2, 38, 2], [58, 40, 30]]];

describe("the steps a part is put together by", () => {
  it("brings a drawer in by the one side of its case that is open", async () => {
    const roof: [Vec3, Vec3] = [[0, 0, 30], [60, 40, 32]];
    const { bases, steps } = await assemblyOf({ units: [printed("drawer", 1), printed("case", 0)], solids: [solid([floor, ...walls, roof]), solid([[[3, 1, 3], [57, 37, 29]]])] });
    expect(bases.map((u) => u.name)).toEqual(["case"]);
    expect(steps.map((s) => s.title)).toEqual(["Fit the drawer onto the case"]);
    const [x, y, z] = steps[0]!.moves[0]!.from;
    expect(y).toBeLessThan(-30);
    expect([x, z].every((v) => Math.abs(v) < 1)).toBe(true);
  });

  it("puts the lid on before the screws that hold it, each screw driven at its head", async () => {
    const solids = [solid([floor, ...walls, [[2, 0, 2], [58, 2, 30]]]), solid([[[0, 0, 30], [60, 40, 32]]]), screw(6, 6, 22, 10, "up"), screw(54, 34, 22, 10, "up")];
    const { steps } = await assemblyOf({ units: [bought("M3x8 SHCS", 2), bought("M3x8 SHCS", 3), printed("lid", 1), printed("box", 0)], solids });
    expect(steps.map((s) => s.title)).toEqual(["Fit the lid onto the box", "Fasten with 2 × M3x8 SHCS"]);
    for (const { from, tool, turns } of steps[1]!.moves) {
      expect(from[2]).toBeGreaterThan(0);
      expect(turns).toBeGreaterThan(0);
      expect(tool).toMatchObject({ kind: "hex-key", sizeMm: 2.5, along: [0, 0, 1] });
      expect(tool!.at[2]).toBeCloseTo(35, 5);
    }
    expect(steps[1]!.body).toContain("2.5 mm hex key");
  });

  it("turns the part over for what goes in from below", async () => {
    const solids = [solid([[[0, 0, 0], [80, 40, 8]]]), solid([[[20, 10, 8], [30, 30, 40]]]), screw(25, 20, 0, 18, "down")];
    const { steps } = await assemblyOf({ units: [printed("plate", 0), printed("post", 1), bought("M4x16 SHCS", 2)], solids });
    const last = steps.at(-1)!;
    expect(last.moves[0]!.from[2]).toBeLessThan(0);
    expect(last.up).toEqual([0, 0, -1]);
    expect(last.body).toMatch(/^Turn it over/);
  });

  it("keeps the program's own steps in its words, puts the rest after them, and glues where the part will stand", async () => {
    const solids = [solid([[[0, 0, 0], [80, 40, 8]]]), solid([[[20, 10, 8], [60, 30, 18]]]), solid([[[0, 10, 8], [10, 30, 30]]])];
    const { steps } = await assemblyOf({ units: [printed("plate", 0), printed("stop", 2), printed("grip", 1)], solids, declared: [{ title: "Glue on the grip", solids: [1], note: "Leave it an hour.", tool: "glue" }] });
    expect(steps.map((s) => s.title)).toEqual(["Glue on the grip", "Attach the stop"]);
    expect(steps[0]!.body).toBe("Leave it an hour. Use glue.");
    expect(steps[0]!.moves[0]!.tool).toMatchObject({ kind: "glue", along: [0, 0, 1] });
    expect(steps[0]!.moves[0]!.tool!.at[2]).toBeCloseTo(8, 5);
  });

  it("says the tool the program names, by its size where the screws ask for that kind, and every tool they ask for", async () => {
    const solids = [solid([[[0, 0, 0], [80, 40, 8]]]), solid([[[20, 10, 8], [60, 30, 18]]]), screw(25, 20, 8, 12, "up")];
    const says = async (tool?: "hex-key" | "screwdriver" | "glue", name = "M3x12 SHCS") => {
      const { steps } = await assemblyOf({ units: [printed("plate", 0), printed("stop", 1), bought(name, 2)], solids, declared: [{ title: "Fasten it", solids: [2], ...(tool ? { tool } : {}) }] });
      const { body, moves, driven } = steps.find((s) => s.title === "Fasten it")!;
      return [body, moves[0]!.tool!.kind, driven.length];
    };
    expect(await says("hex-key")).toEqual(["Use a 2.5 mm hex key.", "hex-key", 1]);
    expect(await says("screwdriver")).toEqual(["Use a screwdriver.", "screwdriver", 0]);
    expect(await says("glue")).toEqual(["Use glue and a 2.5 mm hex key.", "glue", 1]);
    // By its name alone nobody knows what turns it, and the program does.
    const cross = "M3×12 countersunk Phillips screw, ISO 7046";
    expect(await says("screwdriver", cross)).toEqual(["Use a Phillips screwdriver.", "screwdriver", 1]);
    expect(await says("screwdriver", "M3x12 screw")).toEqual(["Use a screwdriver.", "screwdriver", 0]);
    expect(await says(undefined, "M3x12 screw")).toEqual(["Use a screwdriver or hex key.", "screwdriver", 1]);
  });

  it("takes no wrench to a nut its pocket keeps from turning, nor any tool to a screw that is printed", async () => {
    // A nut 5.5 mm across its flats round x, y, and a plate with a recess round that, its walls `gap` off the flats: six-sided, or round.
    const r = 5.5 / Math.sqrt(3);
    const ring = (x: number, y: number, n: number, of: number, z: number) => Array.from({ length: n }, (_, k): Vec3 => [x + of * Math.cos((2 * Math.PI * k) / n), y + of * Math.sin((2 * Math.PI * k) / n), z]);
    const between = (a: Vec3[], b: Vec3[]) => a.flatMap((p, k) => [p, a[(k + 1) % a.length]!, b[k]!, a[(k + 1) % a.length]!, b[(k + 1) % a.length]!, b[k]!].flat());
    const shape = (tris: number[], axis?: Solid["axis"]): Solid => ({ tris: new Float32Array(tris), min: [0, 1, 2].map((k) => Math.min(...tris.filter((_, i) => i % 3 === k))) as Vec3, max: [0, 1, 2].map((k) => Math.max(...tris.filter((_, i) => i % 3 === k))) as Vec3, faces: [], ...(axis ? { axis } : {}) });
    const nut = shape([...between(ring(0, 0, 6, r, 0), ring(0, 0, 6, r, 2.4)), ...between(ring(0, 0, 6, 1.5, 0), ring(0, 0, 6, 1.5, 2.4))], { along: [0, 0, 1], at: [0, 0, 0] });
    const plate = (sides: number, hole: number) => {
      const [inner, outer] = [ring(0, 0, sides, hole, -3), ring(0, 0, sides, 12, -3)], up = (at: Vec3[]) => at.map(([x, y]): Vec3 => [x, y, 5]);
      return shape([...between(inner, up(inner)), ...between(outer, up(outer)), ...between(inner, outer), ...between(up(inner), up(outer))]);
    };
    const uses = async (host: Solid, name = "M3 hex nut", kind: Unit["kind"] = "bought") => {
      const { steps } = await assemblyOf({ units: [printed("base", 0), { ...bought(name, 1), kind }], solids: [host, nut], declared: [{ title: "Put it in", solids: [1] }] });
      return [steps[0]!.body, steps[0]!.moves[0]!.tool?.kind, steps[0]!.driven.length];
    };
    expect(await uses(plate(6, (5.5 / 2 + 0.2) / Math.cos(Math.PI / 6)))).toEqual(["", undefined, 0]);
    expect(await uses(plate(48, r + 0.6))).toEqual(["Use a 5.5 mm wrench.", "wrench", 1]);
    expect(await uses(plate(48, r + 0.6), "clamp screw", "printed")).toEqual(["", undefined, 0]);
  });

  it("puts a piece in ahead of the screws the program drives through it, though it says no step for the piece", async () => {
    const solids = [solid([[[0, 0, 0], [80, 40, 8]]]), solid([[[0, 0, 8], [30, 40, 12]]]), solid([[[50, 0, 8], [80, 40, 12]]]), screw(10, 20, 2, 10, "up")];
    const { steps } = await assemblyOf({ units: [printed("plate", 0), printed("lid", 1), printed("stop", 2), bought("M3x10 SHCS", 3)], solids, declared: [{ title: "Fasten the lid", solids: [3] }] });
    expect(steps.map((s) => s.title)).toEqual(["Fit the lid onto the plate", "Fasten the lid", "Attach the stop"]);
    expect(steps[0]!.body).toMatch(/The screws that hold it come next\.$/);
  });

  it("puts parts in by the order the program gives them, and copies of one thing a side at a time", async () => {
    const peg = (x: number) => solid([[[x, 10, 8], [x + 6, 16, 20]]]);
    const foot = (x: number, z: number) => solid([[[x, 30, z], [x + 4, 34, z + 3]]]);
    const solids = [solid([[[0, 0, 0], [80, 40, 8]]]), peg(0), peg(20), peg(40), foot(10, 8), foot(10, -3), foot(60, 8), foot(60, -3)];
    const units = [printed("plate", 0), printed("peg a", 1), printed("peg b", 2), printed("peg c", 3), ...[4, 5, 6, 7].map((i) => bought("Rubber foot", i))];
    const { steps } = await assemblyOf({ units, solids, apart: { 4: [0, 0, 30], 5: [0, 0, -30], 6: [0, 0, 30], 7: [0, 0, -30] }, declared: [{ title: "Fit the pegs", solids: [3, 1, 2] }, { title: "Stick on the feet", solids: [4, 5, 6, 7] }] });
    expect(steps.map((s) => s.units.flatMap((u) => u.solids))).toEqual([[3, 1, 2], [4, 6, 5, 7]]);
    expect(steps[0]!.moves.map((m) => m.solids)).toEqual([[3], [1], [2]]);
  });

  it("never leaves a part in the air: what it sits on is there first, or it goes onto that as it lies on the mat", async () => {
    // A cap on a peg on a plate, and a knob on the cap.
    const solids = [solid([[[0, 0, 0], [80, 40, 8]]]), solid([[[37, 17, 8], [43, 23, 28]]]), solid([[[32, 12, 28], [48, 28, 33]]]), solid([[[38, 18, 33], [42, 22, 40]]])];
    const units = [printed("plate", 0), printed("knob", 3), printed("cap", 2), printed("peg", 1)];
    const own = await assemblyOf({ units, solids });
    expect(own.steps.map((s) => s.title)).toEqual(["Fit the peg onto the plate", "Attach the cap", "Attach the knob"]);
    expect(own.steps.flatMap((s) => s.moves.map((m) => m.into))).toEqual([undefined, undefined, undefined]);

    const said = await assemblyOf({ units, solids, declared: [{ title: "Put on the cap", solids: [2] }, { title: "Turn in the knob", solids: [3] }, { title: "Fit the peg", solids: [1] }] });
    expect(said.steps.map((s) => s.moves.map(({ solids: of, into }) => ({ of, into })))).toEqual([[{ of: [2], into: 1 }], [{ of: [3], into: 1 }], [{ of: [1, 2, 3], into: undefined }]]);
    expect(said.steps.map((s) => s.onto?.map((u) => u.name))).toEqual([undefined, undefined, ["plate"]]);
    // In one step, by the order given.
    const at_once = await assemblyOf({ units, solids, declared: [{ title: "Fit them", solids: [2, 1, 3] }] });
    expect(at_once.steps[0]!.moves.map(({ solids: of, into }) => ({ of, into }))).toEqual([{ of: [2], into: 1 }, { of: [1, 2], into: undefined }, { of: [3], into: undefined }]);
  });

  it("stands on the mat what stands on the ground, whatever joins it to the rest later", async () => {
    const leg = (x: number) => solid([[[x, 0, 0], [x + 5, 5, 60]]]);
    const { steps } = await assemblyOf({ units: [printed("top", 2), printed("leg", 0), printed("leg", 1)], solids: [leg(0), leg(75), solid([[[0, 0, 60], [80, 5, 66]]])], declared: [{ title: "Stand up the legs", solids: [0, 1] }, { title: "Lay the top on", solids: [2] }] });
    expect(steps.flatMap((s) => s.moves.map((m) => m.into))).toEqual([undefined, undefined, undefined]);
  });

  it("lifts a part off what it sits on and out from beside it, where an arm over it leaves no line straight in", async () => {
    // A clamp: an arm 25 mm over a cup that sits over the head of a pin.
    const clamp = solid([[[0, 0, 0], [60, 20, 6]], [[50, 0, 6], [60, 20, 60]], [[0, 0, 60], [60, 20, 66]], [[14, 6, 6], [22, 14, 26]]]);
    const cup = solid([[[8, 0, 26], [28, 20, 35]], [[8, 0, 20], [11, 20, 26]], [[25, 0, 20], [28, 20, 26]], [[11, 0, 20], [25, 3, 26]], [[11, 17, 20], [25, 20, 26]]]);
    const { steps } = await assemblyOf({ units: [printed("clamp", 0), printed("cup", 1)], solids: [clamp, cup] });
    const { from, aside } = steps[0]!.moves[0]!;
    expect([from[0], from[1]]).toEqual([0, 0]);
    // Off the pin, 6 mm into it, and not up to the arm.
    expect(from[2]).toBeGreaterThan(6);
    expect(from[2]).toBeLessThan(25);
    expect(aside![0]).toBeLessThan(-28);
    // With no arm there it comes straight down.
    const open = await assemblyOf({ units: [printed("clamp", 0), printed("cup", 1)], solids: [solid([[[0, 0, 0], [60, 20, 6]], [[14, 6, 6], [22, 14, 26]]]), cup] });
    expect(open.steps[0]!.moves[0]).toMatchObject({ from: [0, 0, expect.any(Number)] });
    expect(open.steps[0]!.moves[0]!.aside).toBeUndefined();
  });

  it("hangs over a hook's lip what the program pulls away through it", async () => {
    const hook = solid([[[0, 0, 0], [60, 20, 6]], [[56, 0, 6], [60, 20, 12]], [[0, 0, 6], [4, 20, 60]]]);
    const band = solid([[[10, -4, 6], [50, 24, 10]], [[10, -8, -180], [50, -4, 10]], [[10, 24, -180], [50, 28, 10]]]);
    const { steps } = await assemblyOf({ units: [printed("hook", 0), bought("Headphones", 1)], solids: [hook, band], apart: { 1: [110, 0, 0] } });
    expect(steps[0]!.moves[0]!.from.map(Math.sign)).toEqual([0, 0, 1]);
  });

  it("fastens each part before the next one covers it, and puts nothing in under a cover", async () => {
    // A tray with a board screwed to its floor, and a lid over both that has screws of its own. By name the lid comes first, and so do its screws.
    const solids = [solid([floor, ...walls, [[2, 0, 2], [58, 2, 30]]]), solid([[[0, 0, 30], [60, 40, 32]]]), solid([[[10, 10, 2], [50, 30, 4]]]), screw(5, 5, 22, 10, "up"), screw(55, 35, 22, 10, "up"), screw(15, 15, 0, 4, "up"), screw(45, 25, 0, 4, "up")];
    const units = [printed("tray", 0), printed("cover", 1), bought("Driver board", 2), bought("M3x10 SHCS", 3), bought("M3x10 SHCS", 4), bought("M3x4 screw, with the board", 5), bought("M3x4 screw, with the board", 6)];
    const { steps } = await assemblyOf({ units, solids });
    expect(steps.map((s) => s.title)).toEqual(["Fit Driver board into the tray", "Fasten with 2 × M3x4 screw", "Attach the cover", "Fasten with 2 × M3x10 SHCS"]);
    for (const m of steps.flatMap((s) => s.moves)) expect(m.from.map(Math.sign)).toEqual([0, 0, 1]);
  });

  it("drives each part's own screws before it goes on to the next part", async () => {
    const solids = [solid([[[0, 0, 0], [80, 40, 8]]]), solid([[[0, 0, 8], [30, 40, 12]]]), solid([[[50, 0, 8], [80, 40, 12]]]), screw(10, 20, 2, 10, "up"), screw(70, 20, 2, 10, "up")];
    const { steps } = await assemblyOf({ units: [printed("plate", 0), printed("clip", 1), printed("stop", 2), bought("M4x10 SHCS", 3), bought("M3x10 SHCS", 4)], solids });
    expect(steps.map((s) => s.title)).toEqual(["Fit the clip onto the plate", "Fasten with M4x10 SHCS", "Attach the stop", "Fasten with M3x10 SHCS"]);
  });

  it("closes a tie round what it holds, once that is there, and slides nothing closed over it", async () => {
    // A post with an arm out over its foot, a tie round the arm and the wire along it, and a rail that stands a little over one side of that.
    const ring = solid([[[20, 8, 28], [23, 10, 42]], [[20, 20, 28], [23, 22, 42]], [[20, 10, 28], [23, 20, 30]], [[20, 10, 40], [23, 20, 42]]]);
    const solids = [solid([[[0, 0, 0], [60, 30, 6]], [[0, 10, 6], [6, 20, 36]], [[50, 10, 6], [56, 20, 36]], [[6, 10, 30], [50, 20, 36]], [[0, 8, 36], [6, 10, 64]], [[0, 8, 60], [50, 10, 64]]]), solid([[[6, 13, 36], [50, 17, 40]]]), ring];
    const { steps } = await assemblyOf({ units: [printed("post", 0), bought("Cable tie, 100 mm", 2), bought("Silicone wire, 1 m", 1)], solids });
    expect(steps.map((s) => s.title)).toEqual(["Fit Silicone wire into the post", "Fasten with Cable tie"]);
    const { round, from, turns } = steps[1]!.moves[0]!;
    expect(round!.along.map(Math.abs)).toEqual([1, 0, 0]);
    expect(round!.at.map(Math.round)).toEqual([22, 15, 35]);
    expect(Math.abs(from[0])).toBeLessThan(1e-6);
    // Over the top, where a hand has room to close it, though the rail leaves it less open than the sides.
    expect(from[2]).toBeGreaterThan(0);
    expect(turns).toBeUndefined();
  });

  it("turns every screw of a step, whatever else goes in with them", async () => {
    const solids = [solid([[[0, 0, 0], [80, 40, 8]]]), solid([[[20, 10, 8], [60, 30, 18]]]), screw(25, 20, 6, 12, "up")];
    const { steps } = await assemblyOf({ units: [printed("plate", 0), printed("stop", 1), bought("M3x12 SHCS", 2)], solids, declared: [{ title: "Fit the stop", solids: [1, 2] }] });
    expect(steps[0]!.moves.map((m) => !!m.turns)).toEqual([false, true]);
  });

  it("knows a screw, a motor and a terminal by what each is called, not by a word in passing", async () => {
    const solids = [solid([[[0, 0, 0], [80, 40, 8]]]), solid([[[20, 10, 8], [60, 30, 18]]])];
    const said = async (name: string) => (await assemblyOf({ units: [printed("plate", 0), bought(name, 1)], solids })).steps[0]!.title;
    expect(await said("M3×8 motor screw, with the motor")).toBe("Fasten with M3×8 motor screw into the plate");
    expect(await said("Screw terminal block, 2 pin")).toBe("Fit Screw terminal block into the plate");
    expect(await said("2207 motor (with 4 screws)")).toBe("Fit 2207 motor into the plate");
  });

  it("sticks its feet onto what they stand under, not into it", async () => {
    const foot = (x: number) => solid([[[x, 18, -3], [x + 4, 22, 0]]]);
    const { steps } = await assemblyOf({ units: [printed("body", 0), bought("Rubber foot", 1), bought("Rubber foot", 2)], solids: [solid([[[0, 0, 0], [80, 40, 8]]]), foot(4), foot(72)] });
    expect(steps.map((s) => s.title)).toEqual(["Stick 2 × Rubber foot onto the body"]);
  });

  it("names every piece its inserts go into", async () => {
    const solids = [solid([[[0, 0, 0], [80, 40, 8]]]), solid([[[0, 0, 8], [80, 40, 14]]]), solid([[[10, 10, 3], [14, 14, 8]]], { along: [0, 0, 1], at: [12, 12, 3] }), solid([[[40, 10, 9], [44, 14, 14]]], { along: [0, 0, 1], at: [42, 12, 9] })];
    const { steps } = await assemblyOf({ units: [printed("body", 0), printed("lid", 1), bought("M3 Heat-Set Insert", 2), bought("M3 Heat-Set Insert", 3)], solids });
    expect(steps[0]!.title).toBe("Press in 2 × M3 Heat-Set Insert into the body and the lid");
  });

  it("presses an insert into the piece it sits in, though another reaches round them both", async () => {
    const insert = solid([[[28, 18, 20], [32, 22, 26]]], { along: [0, 0, 1], at: [30, 20, 20] });
    const { steps } = await assemblyOf({ units: [printed("case", 0), printed("panel", 1), bought("M3 Heat-Set Insert", 2)], solids: [solid([floor, ...walls, [[2, 0, 2], [58, 2, 30]]]), solid([[[3, 3, 20], [57, 37, 28]]]), insert] });
    expect(steps[0]).toMatchObject({ title: "Press in M3 Heat-Set Insert into the panel", moves: [{ into: 1 }] });
  });

  it("puts a motor in before the cover its lead runs under", async () => {
    const solids = [solid([[[0, 0, 0], [100, 40, 4]]]), solid([[[40, 0, 4], [70, 4, 8]], [[40, 36, 4], [70, 40, 8]], [[40, 0, 8], [70, 40, 12]]]), solid([[[10, 10, 4], [30, 30, 20]], [[30, 18, 4], [54, 22, 6]]])];
    const { steps } = await assemblyOf({ units: [printed("plate", 0), printed("cover", 1), bought("2207 motor", 2)], solids });
    expect(steps.map((s) => s.title)).toEqual(["Fit 2207 motor into the plate", "Attach the cover"]);
  });

  it("drives what goes in from above, then turns the part over for the rest", async () => {
    const solids = [solid([[[0, 0, 0], [80, 40, 20]]]), screw(20, 20, 8, 12, "up"), screw(60, 20, 0, 12, "down")];
    const units = [printed("block", 0), bought("M4x12 SHCS", 1), bought("M4x12 SHCS", 2)];
    const { steps } = await assemblyOf({ units, solids });
    expect(steps.map((s) => [s.title, s.moves.map((m) => Math.sign(m.from[2])), s.up])).toEqual([["Fasten with M4x12 SHCS into the block", [1], undefined], ["Fasten with M4x12 SHCS", [-1], [0, 0, -1]]]);
    // The program's own word on which side is up does not hide what goes in from under it.
    const said = await assemblyOf({ units: units.filter((_, k) => k !== 1), solids, declared: [{ title: "Drive the screw", solids: [2], up: [0, 0, 1] }] });
    expect(said.steps[0]!.up).toEqual([0, 0, -1]);
  });

  it("puts a lid straight down, though the program pulls it a little aside to show it", async () => {
    const solids = [solid([floor, ...walls, [[2, 0, 2], [58, 2, 30]]]), solid([[[0, 0, 30], [60, 40, 32]]])];
    const { steps } = await assemblyOf({ units: [printed("box", 0), printed("lid", 1)], solids, apart: { 1: [20, 0, 60] } });
    expect(unit(steps[0]!.moves[0]!.from)).toEqual([0, 0, 1]);
  });

  it("brings a screw in from no further than what stands before it, and leans its driver clear of an arm", async () => {
    const sideways = solid([[[0, 8.5, 8.5], [10, 11.5, 11.5]], [[10, 7, 7], [13, 13, 13]]], { along: [1, 0, 0], at: [0, 10, 10] });
    const of = async (...more: Array<[Vec3, Vec3]>) => (await assemblyOf({ units: [printed("wall", 0), bought("M3x10 SHCS", 1)], solids: [solid([[[-10, 0, 0], [10, 20, 60]], ...more]), sideways] })).steps[0]!.moves[0]!;
    const free = await of();
    expect(free.tool!.along).toEqual([1, 0, 0]);
    // An arm out over it leaves room for the shaft and none for the handle.
    const [x, y, z] = (await of([[10, 0, 15], [140, 20, 25]])).tool!.along;
    expect([x, Math.hypot(x, y, z)].map((v) => v > 0.86 && v < 1.001)).toEqual([true, true]);
    for (const far of [48, 130]) expect(10 + far * z + 9 * Math.hypot(x, y), `the handle ${far} mm out`).toBeLessThan(15.35);
    expect(free.from[0]).toBeGreaterThan(15);
    expect((await of([[24, 0, 0], [28, 20, 20]])).from[0]).toBeLessThan(11);
  });

  it("puts bearings into a wheel that lies apart, one side of it and then the other, before the wheel goes on", async () => {
    // A wheel on an axle's end, a bearing in each face of it.
    const wheel = solid([[[0, 20, -12], [40, 40, -8]], [[0, 20, 8], [40, 40, 12]], [[0, 20, -8], [12, 40, 8]], [[28, 20, -8], [40, 40, 8]], [[12, 27, -8], [14, 33, 8]], [[26, 27, -8], [28, 33, 8]]], { along: [0, 1, 0], at: [20, 20, 0] });
    const bearing = (y: number) => solid([[[12, y, -8], [28, y + 7, -3]], [[12, y, 3], [28, y + 7, 8]], [[12, y, -3], [17, y + 7, 3]], [[23, y, -3], [28, y + 7, 3]]], { along: [0, 1, 0], at: [20, y, 0] });
    const solids = [solid([[[0, -10, -10], [40, 18, 10]], [[17.5, 18, -2.5], [22.5, 42, 2.5]]]), wheel, bearing(20), bearing(33)];
    const { steps } = await assemblyOf({ units: [printed("truck", 0), bought("Skate wheel", 1), bought("608 bearing", 2), bought("608 bearing", 3)], solids });
    expect(steps.map((s) => s.moves.map(({ solids: of, into, from }) => ({ of, into, y: Math.sign(from[1]) })))).toEqual([[{ of: [2], into: 1, y: -1 }], [{ of: [3], into: 1, y: 1 }], [{ of: [1, 2, 3], into: undefined, y: 1 }]]);
    expect(steps[0]!.up).toEqual([0, -1, 0]);
    expect(steps[1]!.up).toEqual([0, 1, 0]);
    expect(steps[1]!.body).toMatch(/^Turn it over: this goes in from the other side/);
  });

  it("never slides a large part through a small one that stands in its way", async () => {
    // A sleeve goes over a tube to its collar, past where a pin stands out of the tube.
    const tube = solid([[[0, -10, -10], [10, 10, 10]], [[10, -5, -5], [100, 5, 5]]]);
    const sleeve = solid([[[10, -9, 5], [70, 9, 9]], [[10, -9, -9], [70, 9, -5]], [[10, 5, -5], [70, 9, 5]], [[10, -9, -5], [70, -5, 5]]]);
    const pin = solid([[[89, -1, 3], [91, 1, 8]]]);
    const { steps } = await assemblyOf({ units: [printed("tube", 0), printed("pin", 2), printed("sleeve", 1)], solids: [tube, sleeve, pin] });
    expect(steps.map((s) => s.title)).toEqual(["Fit the sleeve onto the tube", "Attach the pin"]);
    expect(unit(steps[0]!.moves[0]!.from)).toEqual([1, 0, 0]);
  });

  it("stands a cabinet by the first one and fills them both, before a board closes over them", async () => {
    const cabinet = (x: number): Array<[Vec3, Vec3]> => [[[x, 0, 0], [x + 60, 40, 2]], [[x, 0, 2], [x + 2, 40, 30]], [[x + 58, 0, 2], [x + 60, 40, 30]], [[x + 2, 38, 2], [x + 58, 40, 30]], [[x, 0, 30], [x + 60, 40, 32]]];
    const drawer = (x: number) => solid([[[x + 3, 1, 3], [x + 57, 37, 29]]]), pad = (x: number) => solid([[[x + 10, 10, 32], [x + 16, 16, 34]]]);
    const solids = [solid(cabinet(0)), solid(cabinet(140)), drawer(0), drawer(140), solid([[[0, 0, 34], [200, 40, 44]]]), pad(0), pad(140)];
    const { steps } = await assemblyOf({ units: [printed("left cabinet", 0), printed("right cabinet", 1), printed("left drawer", 2), printed("right drawer", 3), bought("Wood board", 4), bought("Bumper pad", 5), bought("Bumper pad", 6)], solids });
    const order = steps.map((s) => s.title);
    expect(order.at(-1)).toBe("Fit Wood board");
    expect(order.indexOf("Attach the right cabinet")).toBeLessThan(order.indexOf("Attach the right drawer"));
    // The pads lie between them and the board: they are stuck on from above while they can be.
    expect(steps.find((s) => /pad/.test(s.title))!.moves.map((m) => unit(m.from))).toEqual([[0, 0, 1], [0, 0, 1]]);
  });

  it("brings a nut onto a rod's end inside its pocket from the pocket's open side, the part turned over for it", async () => {
    // A block with a rod through it that ends in a pocket open below; the nut is round the rod's end.
    const block = solid([[[0, 0, 0], [60, 8, 20]], [[0, 22, 0], [60, 30, 20]], [[0, 8, 16], [60, 22, 20]], [[0, 8, 0], [10, 22, 16]], [[30, 8, 0], [60, 13, 16]], [[30, 17, 0], [60, 22, 16]], [[30, 13, 0], [60, 17, 8]], [[30, 13, 12], [60, 17, 16]]]);
    const rod = solid([[[18, 13, 8], [60, 17, 12]]], { along: [1, 0, 0], at: [18, 15, 10] });
    const nut = solid([[[22, 11, 6], [28, 13, 14]], [[22, 17, 6], [28, 19, 14]], [[22, 13, 6], [28, 17, 8]], [[22, 13, 12], [28, 17, 14]]], { along: [1, 0, 0], at: [22, 15, 10] });
    const { steps } = await assemblyOf({ units: [printed("deck", 0), bought("M4 threaded rod", 1), bought("M4 lock nut", 2)], solids: [block, rod, nut], declared: [{ title: "Slide in the rod", solids: [1] }, { title: "Put the nut on", solids: [2] }] });
    const last = steps.at(-1)!, { from, aside, solids: of } = last.moves[0]!;
    expect(of).toEqual([2]);
    // Onto the rod's end from beyond it, inside the pocket, and to there from below.
    expect(from[0]).toBeLessThan(-6);
    expect(from[0]).toBeGreaterThan(-12);
    expect(Math.sign(aside![2])).toBe(-1);
    expect(last.up).toEqual([0, 0, -1]);
  });

  it("puts straight in what trails a lead under something, and never aside for the lead", async () => {
    // A motor by a bridge, its lead laid through under that and up behind it.
    const [plate, motor] = [solid([[[0, 0, 0], [120, 40, 4]], [[36, 0, 4], [84, 4, 12]], [[36, 36, 4], [84, 40, 12]], [[36, 0, 12], [84, 40, 14]]]), solid([[[8, 12, 4], [24, 28, 24]]])];
    const lead = solid([[[24, 18, 4], [96, 22, 8]], [[92, 18, 8], [96, 22, 60]]]);
    const { steps } = await assemblyOf({ units: [printed("plate", 0), bought("2207 motor", 1, 2)], solids: [plate, motor, lead] });
    expect(unit(steps[0]!.moves[0]!.from)).toEqual([0, 0, 1]);
  });

  it("turns a nut on by a nut driver where there is room for one over it, and by a wrench where there is not", async () => {
    const [nut, stud] = [solid([[[-4, -4, 10], [-2.5, 4, 15]], [[2.5, -4, 10], [4, 4, 15]], [[-2.5, -4, 10], [2.5, -2.5, 15]], [[-2.5, 2.5, 10], [2.5, 4, 15]]], { along: [0, 0, 1], at: [0, 0, 10] }), [[-2.5, -2.5, 0], [2.5, 2.5, 17]] as [Vec3, Vec3]];
    const with_ = async (...more: Array<[Vec3, Vec3]>) => {
      const { steps } = await assemblyOf({ units: [printed("motor", 0), bought("M5 flange nut", 1)], solids: [solid([[[-15, -15, 0], [15, 15, 10]], stud, ...more]), nut] });
      return steps[0]!;
    };
    const open = await with_(), { turns, tool } = open.moves[0]!;
    expect(turns).toBeGreaterThan(1);
    expect(tool).toMatchObject({ kind: "nut-driver", sizeMm: 8, along: [0, 0, 1] });
    expect(open.body).toMatch(/Use an 8 mm nut driver\.$/);
    // A roof 30 mm over it leaves room for a wrench at its side and for nothing above it.
    const roofed = await with_([[-15, -15, 45], [15, 15, 50]], [[-15, 13, 10], [15, 15, 45]]);
    expect(roofed.moves[0]!.tool).toMatchObject({ kind: "wrench", sizeMm: 8 });
    expect(roofed.body).toMatch(/Use an 8 mm wrench\.$/);
  });

  it("fits nothing to a piece that stands by itself, unless the program pulls them apart", async () => {
    const solids = [solid([floor]), solid([[[70, 0, 0], [130, 40, 2]]]), solid([[[0, 0, 2], [60, 40, 12]]])];
    const set = [printed("tray 1", 0), printed("tray 2", 1)];
    expect((await assemblyOf({ units: set, solids })).steps).toMatchObject([{ title: "Check the 2 trays over", moves: [] }]);
    expect((await assemblyOf({ units: set, solids, apart: { 1: [40, 0, 0] } })).steps.map((s) => s.title)).toEqual(["Fit tray 2 onto tray 1"]);
    const { bases, steps, units } = await assemblyOf({ units: [...set, printed("bin", 2)], solids });
    expect(bases.map((u) => u.name)).toEqual(["bin"]);
    expect(steps.map((s) => s.title)).toEqual(["Fit tray 1 onto the bin", "Check tray 2 over"]);
    expect(units).toHaveLength(3);
  });

  it("puts each of a set together by itself", async () => {
    const box = (x: number) => solid([[[x, 0, 0], [x + 30, 30, 20]]]), lid = (x: number) => solid([[[x, 0, 20], [x + 30, 30, 24]]]);
    const solids = [box(0), lid(0), box(50), lid(50)];
    const alike = await assemblyOf({ units: [printed("box", 0), printed("lid", 1), printed("box", 2), printed("lid", 3)], solids });
    expect(alike.steps.map((s) => s.title)).toEqual(["Fit the 2 lids onto the 2 boxes"]);
    const named = await assemblyOf({ units: [printed("salt box", 0), printed("salt lid", 1), printed("pepper box", 2), printed("pepper lid", 3)], solids });
    expect(named.steps.map((s) => s.title).sort()).toEqual(["Fit the pepper lid onto the pepper box", "Fit the salt lid onto the salt box"]);
  });

  it("gives a part of one piece a step of its own", async () => {
    const { steps } = await assemblyOf({ units: [printed("hook", 0)], solids: [solid([floor])] });
    expect(steps).toMatchObject([{ title: "Check the hook over", moves: [] }]);
    expect(steps[0]!.body).toMatch(/^Take off any supports/);
    // A sheet that was cut has none.
    const cut = await assemblyOf({ units: [{ ...printed("sign", 0), unprinted: true }], solids: [solid([floor])] });
    expect(cut.steps[0]!.body).toBe("Smooth any sharp edges, then try it where it goes.");
  });

  it("names a part without the groups it is kept in, but for as much as tells it from another", () => {
    const own = (...paths: string[]) => [...ownNames(paths, ["Pi/4 board"]).values()];
    expect(own("bottom/base", "top/lid", "Pi/4 board", "1/4-20 knob")).toEqual(["base", "lid", "Pi/4 board", "1/4-20 knob"]);
    expect(own("frame/left/clip", "frame/right/clip", "frame/bar")).toEqual(["left/clip", "right/clip", "bar"]);
    expect(own("left/wheel 1", "left/wheel 2", "right/wheel 1")).toEqual(["left/wheel 1", "left/wheel 2", "right/wheel 1"]);
    expect(own("wheel 1", "wheel 2")).toEqual(["wheel 1", "wheel 2"]);
    expect(own("base", "lower/base")).toEqual(["base", "lower/base"]);
  });

  it("names things as a sentence does", () => {
    expect(listed(["body", "wheel 1", "wheel 2", "foot", "foot"])).toBe("the body, the 2 wheels and the 2 feet");
    expect(listed(["Base plate", "M3x8 SHCS", "M3x8 SHCS"])).toBe("Base plate and 2 × M3x8 SHCS");
    expect(listed(["TPU mount", "M3x8 button head screw, ISO 7380, A2 stainless", "Tact switch (1825910)"])).toBe("the TPU mount, M3x8 button head screw and Tact switch");
    // No shorter than tells them apart.
    expect(listed(["Rubber foot, 8 mm", "Rubber foot, 12 mm"])).toBe("Rubber foot, 8 mm and Rubber foot, 12 mm");
    expect(headed(["hanger", "clip", "cap", "cap"])).toBe("the hanger and 3 more");
    expect(listed(["left/clip", "right/clip", "1/4-20 thumb nut"])).toBe("the left clip, the right clip and 1/4-20 thumb nut");
  });
});

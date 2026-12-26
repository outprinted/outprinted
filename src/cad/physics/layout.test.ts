import { describe, expect, it } from "vitest";
import { block } from "./blocks.testing";
import { placeOf } from "./layout";
import { boardUnder } from "./surface";
import type { DeclaredTrial, SettingKind, Vec3 } from "./types";

const push = (dir: Vec3) => ({ action: "push", dir }) as DeclaredTrial;
/** A block that fills `bounds`, in the place `setting`. */
const stands = (setting: SettingKind, trials: DeclaredTrial[] = [], floorZ = 0) => placeOf({ bodies: [block("part", [100, 80, 60], [0, 0, 30], 100)], props: [], spawnPoses: [], floorZ, trials, setting });
const bounds = { min: [-50, -40, 0] as Vec3, max: [50, 40, 60] as Vec3 };
type Scene = Parameters<typeof placeOf>[0];
/** Where a place is laid round a block that fills `bounds`. */
const layOut = ({ bounds: { min, max }, wall, base, floorZ, ...scene }: { bounds: typeof bounds; wall?: Parameters<typeof placeOf>[1]; base?: true } & Pick<Scene, "floorZ" | "trials"> & Partial<Scene>) =>
  placeOf({ bodies: [block(base ? "base" : "part", max.map((v, k) => v - min[k]!) as Vec3, max.map((v, k) => (v + min[k]!) / 2) as Vec3, 100, base ? { fixed: true } : {})], props: [], spawnPoses: [], floorZ, ...scene }, wall).laid;

describe("where a place is laid round a part", () => {
  it("puts its surface where the physics has the floor, under the part's middle", () => {
    const { at, turn } = layOut({ bounds: { min: [100, 40, 12], max: [140, 60, 30] }, floorZ: 12, trials: [] });
    expect([at, turn]).toEqual([[120, 50, 12], 0]);
  });

  it("clears the way a part is pushed, and no other side", () => {
    const [still, pushed] = [layOut({ bounds, floorZ: 0, trials: [] }), layOut({ bounds, floorZ: 0, trials: [push([1, 0, 0])] })];
    const edges = ({ at, room }: typeof still) => [at[0] - room.hx, at[0] + room.hx];
    expect(edges(pushed)[0]).toBeCloseTo(edges(still)[0]!, 0);
    expect(edges(pushed)[1]).toBeGreaterThan(edges(still)[1]! + 80);
    expect(pushed.room.hy).toBe(still.room.hy);
  });

  // Everything the board covers and what goes past its foot, in the place's own frame.
  const clears = (over: Partial<DeclaredTrial>) => {
    const trial = { action: "tilt", target: null, dir: [1, 0, 0], ...over } as DeclaredTrial;
    const { at, room } = layOut({ bounds, floorZ: 0, trials: [trial] });
    const board = boardUnder([...bounds.min, ...bounds.max], 0, trial.dir!, trial.action === "tilt");
    const ends = [-1, 1].map((k) => [0, 1].map((i) => board.at[i]! + board.dir[i]! * board.half[0] * k));
    const slack = 1e-6;
    return { low: [at[0] - room.hx - slack, at[1] - room.hy - slack], high: [at[0] + room.hx + slack, at[1] + room.hy + slack], ends, room };
  };

  it("clears the board a part is tilted on to both its ends, and past the low one for what comes off it", () => {
    const { low, high, ends } = clears({});
    expect(low[0]).toBeLessThanOrEqual(ends[0]![0]!);
    expect(high[0]).toBeGreaterThan(ends[1]![0]! + 100);
    const back = clears({ dir: [0, -1, 0] });
    expect(back.low[1]).toBeLessThan(back.ends[1]![1]! - 100);
    expect(back.high[1]).toBeGreaterThanOrEqual(back.ends[0]![1]!);
  });

  it("leaves free what lies in the way of what comes off a board that can be set steep, on that side alone", () => {
    // A self-watering planter and its glass, on a board tilted to 34 degrees, came to rest 610 mm from where it stood.
    const planter = { min: [-55, -55, 0] as Vec3, max: [140, 55, 118] as Vec3 };
    const laid = (over: Partial<DeclaredTrial>) => layOut({ bounds: planter, floorZ: 0, trials: [{ action: "tilt", target: null, dir: [1, 0, 0], targetDeg: 12, slider: { label: "", min: 0, max: 50 }, ...over } as DeclaredTrial] });
    const { at, room } = laid({});
    expect(at[0] + room.hx + room.run[1]).toBeGreaterThan(610 + 55);
    expect(room.run[0]).toBe(0);
    expect(laid({ dir: [-1, 0, 0] }).room.run[1]).toBe(0);
    expect(laid({ dir: [-1, 0, 0] }).room.run[0]).toBeCloseTo(room.run[1]);
    expect(laid({ slider: null }).room.run[1]).toBeLessThan(room.run[1]);
    expect(laid({ action: "shake" }).room.run).toEqual([0, 0]);
  });

  it("clears the board of a shake, which nothing comes off, and none where a fixed base tilts directly", () => {
    const [shake, tilt] = [clears({ action: "shake" }), clears({})];
    expect(shake.low[0]).toBeLessThanOrEqual(shake.ends[0]![0]!);
    expect(shake.room.hx).toBeLessThan(tilt.room.hx - 50);
    const trials = [{ action: "tilt", target: "base", dir: [1, 0, 0] } as DeclaredTrial];
    const held = layOut({ bounds, floorZ: 0, trials, base: true });
    expect(held.room).toEqual(layOut({ bounds, floorZ: 0, trials: [] }).room);
  });

  it("keeps things nearer to a small part than to a large one, and never against it", () => {
    const near = (side: number) => layOut({ bounds: { min: [0, 0, 0], max: [side, side, side] }, floorZ: 0, trials: [] }).room.near;
    expect(near(20)).toBeGreaterThanOrEqual(20);
    expect(near(400)).toBeGreaterThan(near(100));
  });

  it("stands on the wall what hangs there, whichever way the wall faces", () => {
    // Its back is at x = -50, and the wall looks along +X.
    const { at, turn, room } = layOut({ bounds, floorZ: -200, trials: [], setting: "wall", wall: { at: [-50, 0, 30], toward: [1, 0, 0] } });
    expect(at.map((v) => Math.round(v) + 0)).toEqual([-50, 0, -200]);
    // Who looks stands at its -Y: turned so, that is +X.
    const back = (turn * Math.PI) / 180;
    expect([Math.sin(back), -Math.cos(back)].map((v) => Math.round(v) + 0)).toEqual([1, 0]);
    // Along that wall lies what was its depth.
    expect([room.hx, room.hy]).toEqual([44, 50]);
  });

  it("draws the room's wall where the solver has it, behind what is pushed that way and the board it is tilted on", () => {
    const trials = [push([0, 1, 0]), { action: "tilt", target: null, dir: [0, 1, 0] } as DeclaredTrial];
    for (const setting of ["desk", "kitchen", "workbench", "shelf"] as SettingKind[]) {
      const { wall, laid: { at, room } } = stands(setting, trials, 5);
      expect(wall!.toward).toEqual([0, -1, 0]);
      expect(at[1] + room.hy + room.back).toBeCloseTo(wall!.at[1], 9);
      expect(room.back).toBeGreaterThan(20);
      expect(wall!.at[1]).toBeGreaterThan(40 + 90);
    }
    // A shelf is no deeper than it has to be.
    const [shelf, desk] = (["shelf", "desk"] as const).map((setting) => stands(setting).wall!.at[1]);
    expect(shelf).toBeLessThan(80);
    expect(desk).toBeGreaterThan(300);
  });

  it("clears the way of what is slid along, but for the wall it is slid back to", () => {
    const slid = (dir: Vec3, targetMm: number, setting: SettingKind) => stands(setting, [{ action: "slide", dir, targetMm } as DeclaredTrial]);
    const aside = slid([1, 0, 0], 300, "desk").laid;
    expect(aside.at[0] + aside.room.hx).toBeCloseTo(50 + 300);
    const behind = (mm: number, setting: SettingKind) => slid([0, 1, 0], mm, setting).wall!.at[1] - 40;
    // It gets there where that is asked for, and as far as it is asked to before it.
    for (const [mm, setting] of [[500, "kitchen"], [500, "shelf"]] as const) expect(behind(mm, setting)).toBeLessThan(mm);
    for (const [mm, setting] of [[60, "kitchen"], [60, "shelf"]] as const) expect(behind(mm, setting)).toBeGreaterThanOrEqual(mm);
    expect(behind(500, "kitchen")).toBe(stands("kitchen").wall!.at[1] - 40);
  });

  it("has no wall near where the place has none", () => {
    for (const setting of ["studio", "table", "garden", "playroom", "wall"] as SettingKind[]) expect(stands(setting).wall).toBeUndefined();
  });
});

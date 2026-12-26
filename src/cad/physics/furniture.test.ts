import loadMujoco, { type MainModule } from "@mujoco/mujoco";
import { beforeAll, describe, expect, it } from "vitest";
import { block, scene, trial } from "./blocks.testing";
import { FURNITURE, furnish, type Thing } from "./furniture";
import { createPhysicsSim, type PhysicsSim } from "./sim";
import { rotateVecByQuat } from "./inertia";
import type { CollisionPrimitive, CompiledBody, CompiledPhysicsScene, DeclaredProp, DeclaredTrial, SettingKind, Vec3 } from "./types";

/** What a part is tried among: a top that ends where it is seen to end, and things that stand where they are seen to. */

let mj: MainModule;
beforeAll(async () => {
  mj = await loadMujoco();
});

const PLACES = Object.keys(FURNITURE) as Array<keyof typeof FURNITURE>;
/** In each of them, `bodies` with their backs at `y`: against the wall of the place where that is what things hang on. */
const within = (setting: SettingKind, bodies: CompiledBody[], y: number, trials: DeclaredTrial[] = []) => scene(bodies, { setting, trials, ...(setting === "wall" ? { wall: { at: [0, y, 0], toward: [0, -1, 0] } } : {}) });
const R = 20;
const ball = (at: Vec3 = [0, 0, R]): CompiledBody => block("ball", [2 * R, 2 * R, 2 * R], at, 30, { primitives: [{ kind: "sphere", pos: at, radius: R }] });

function played<T>(sc: CompiledPhysicsScene, see: (sim: PhysicsSim) => T): T {
  const sim = createPhysicsSim(mj, sc);
  try {
    return see(sim);
  } finally {
    sim.close();
  }
}

/** Puts the ball at `at` in the place's own frame, going at `v`, m/s; and where it is there. */
const put = ({ data }: PhysicsSim, sc: CompiledPhysicsScene, [x, y, z]: Vec3, v: Vec3 = [0, 0, 0]) => {
  data.qpos.set([x, y, z].map((p, k) => (p + sc.laid.at[k]!) / 1000));
  data.qvel.set([...v, 0, 0, 0]);
};
const at = ({ data }: PhysicsSim, sc: CompiledPhysicsScene) => [0, 1, 2].map((k) => data.qpos[k]! * 1000 - sc.laid.at[k]!) as Vec3;

/** What the ball touches now, by name. */
const touched = ({ data, model }: PhysicsSim) => Array.from({ length: data.ncon }, (_, i) => data.contact.get(i)!).flatMap((c) => [c.geom1, c.geom2]).map((g) => mj.mj_id2name(model, mj.mjtObj.mjOBJ_GEOM.value, g) ?? "");

describe("the edges of what a part stands on", () => {
  for (const setting of PLACES)
    it(`are where they are drawn, and past them it falls to what is below: ${setting}`, () => {
      const sc = within(setting, [ball()], R);
      const { top, boards, floor } = furnish(setting, sc.laid.room)!;
      played(sc, (sim) => {
        /** Let down at `x`, `y`, how high it comes to lie. */
        const lies = (x: number, y: number) => {
          sim.reset();
          put(sim, sc, [x, y, R + 0.5]);
          for (let i = 0; i < 12; i++) sim.step(100);
          return at(sim, sc)[2] - R;
        };
        if (!top) return expect(lies(0, -3000)).toBeCloseTo(0, 0);
        const middle = (top.x0 + top.x1) / 2;
        expect(lies(middle, top.y0 + 6), "just inside").toBeCloseTo(0, 0);
        // Under some of it there is another board.
        const below = [floor, ...boards.map((b) => b.z)];
        const landed = lies(middle, top.y0 - 6);
        expect(landed, "just outside").toBeLessThan(-300);
        expect(Math.min(...below.map((z) => Math.abs(z - landed)))).toBeLessThan(1);
      });
    });

  it("say so of what goes over them, and are where it is no longer measured", () => {
    const puck = block("puck", [50, 50, 20], [0, 0, 10], 40, { friction: [0.02, 0.001, 0.0001] });
    const off = trial("push", "puck", { dir: [0, -1, 0], forceN: 1.6, durationMs: 80, runMs: 3000, expect: { max_displacement_mm: 900 } });
    const at = (setting: SettingKind) => scene([puck], { setting, trials: [off] });
    const [shelf, table, studio] = (["shelf", "table", "studio"] as const).map((setting) => played(at(setting), (sim) => sim.runTrial(off)));
    expect(shelf!.said).toMatch(/^It moves \d+ mm and falls off the shelf\. /);
    expect(shelf!.fell).toEqual(["puck"]);
    const { laid } = at("shelf");
    // It is no further off than the edge, and not as far as it fell.
    expect(Math.abs(shelf!.maxDisplacementMm + laid.at[1] + furnish("shelf", laid.room)!.top!.y0)).toBeLessThan(25);
    expect(shelf!.finalDropMm).toBeGreaterThan(400);
    expect(shelf!.passed).toBe(false);
    expect(shelf!.notes).toContain("It fell off the shelf, and should stay within 900 mm");
    // The same push on a table that is as deep as the ball goes far, and on a floor, which has no edge.
    expect(studio!.fell).toEqual([]);
    expect(studio!.maxDisplacementMm).toBeGreaterThan(900);
    expect(table!.said).toContain("falls off the table");
  });

  it("are read out live as well, in words", () => {
    const off = trial("push", "ball", { dir: [0, -1, 0], forceN: 0.6, durationMs: 80, runMs: 2500 });
    const sc = scene([ball()], { setting: "shelf", trials: [off] });
    const { top } = furnish("shelf", sc.laid.room)!;
    played(sc, (sim) => {
      sim.act(off);
      const moved = () => sim.snapshot().readings.find((r) => r.measure === "distance")!;
      expect(moved().off).toBeUndefined();
      const seen: number[] = [];
      for (let i = 0; i < 200; i++) seen.push(sim.step(16).follow!.at[1] - sc.laid.at[1]);
      expect(moved().off).toBe("shelf");
      // The view goes along with it to the edge, and no farther.
      expect(Math.min(...seen)).toBeCloseTo(top!.y0, 3);
    });
  });

  it("are gone over by what stands on a part as well", () => {
    const cup: DeclaredProp = { id: "cup", label: "Cup", kind: "sphere", pos: [0, 0, 45], eulerDeg: [0, 0, 0], size: [25], massG: 60, color: "#fff", fixed: false, friction: null };
    const t = trial("tilt", "tray", { dir: [0, -1, 0], targetDeg: 50, speed: 60, runMs: 4000 });
    const sc = scene([block("tray", [120, 80, 20], [0, 0, 10], 900)], { setting: "shelf", props: [cup], trials: [t] });
    const r = played(sc, (sim) => sim.runTrial(t));
    expect(r.fell).toEqual(["cup"]);
    expect(r.said).toMatch(/Holds 0 of 1\. The cup falls off the shelf\.$/);
  });

  it("hold up what stands half over them, as still as anywhere", () => {
    const tray = block("tray", [160, 100, 8], [0, 0, 4], 200);
    const sc = scene([tray], { setting: "shelf" });
    const { y0 } = furnish("shelf", sc.laid.room)!.top!;
    played(sc, (sim) => {
      put(sim, sc, [0, y0 + 12, 4.2]);
      sim.step(200);
      const [from, tilt] = [at(sim, sc), () => sim.snapshot().bodies[0]!.tiltDeg];
      let most = 0;
      for (let i = 0; i < 100; i++) most = Math.max(most, Math.hypot(...sim.step(20) && [0, 1, 2].map((k) => at(sim, sc)[k]! - from[k]!)), tilt());
      expect(most).toBeLessThan(0.3);
      // And with its middle past it, it goes.
      sim.reset();
      put(sim, sc, [0, y0 - 6, 4.2]);
      for (let i = 0; i < 10; i++) sim.step(100);
      expect(at(sim, sc)[2]).toBeLessThan(-300);
    });
  });

  it("change nothing of what stays away from them, however thin the feet it lands on", () => {
    const foot = (x: number, y: number): NonNullable<CompiledBody["primitives"]>[number] => ({ kind: "box", pos: [x, y, 0.2], size: [6, 6, 0.2] });
    const shell = block("shell", [300, 200, 80], [0, 0, 40], 180, { primitives: [{ kind: "box", pos: [0, 0, 40.2], size: [150, 100, 39.8] }, ...[-1, 1].flatMap((i) => [-1, 1].map((j) => foot(i * 130, j * 80)))] });
    const drop = trial("drop", "shell", { targetMm: 100, runMs: 1800 });
    const [desk, studio] = (["desk", "studio"] as const).map((setting) => played(scene([shell], { setting, trials: [drop] }), (sim) => sim.runTrial(drop)));
    expect(desk!.maxDisplacementMm).toBeCloseTo(studio!.maxDisplacementMm, 0);
    expect(desk!.peakTiltDeg).toBeLessThan(2);
  });
});

describe("the things of a place", () => {
  /** What is not come at from above: it has a board over it, or stands half in the wall. */
  const UNDER = ["desk plant", "wall drawers", "shelf basket", "shelf booksUnder", "shelf books", "shelf vase", "shelf vine", "shelf frame"];
  /** How far a shape reaches along `way`, in the frame of its thing. */
  const reach = (m: CollisionPrimitive, way: Vec3) => {
    if (m.kind === "sphere") return m.radius;
    const [a, b, c] = ([[1, 0, 0], [0, 1, 0], [0, 0, 1]] as Vec3[]).map((v) => Math.abs(rotateVecByQuat(m.quat ?? [1, 0, 0, 0], v).reduce((sum, u, k) => sum + u * way[k]!, 0))) as Vec3;
    return m.kind === "box" ? a * m.size[0]! + b * m.size[1]! + c * m.size[2]! : c * m.halfHeight + (m.kind === "capsule" ? 1 : Math.hypot(a, b)) * m.radius;
  };
  const highest = ({ meets }: Thing) => meets.map((m) => ({ m, top: m.pos[2] + reach(m, [0, 0, 1]) })).reduce((a, b) => (b.top > a.top ? b : a));
  /** Over the middle of its highest shape, so much that a ball there has 25 mm to go. */
  const over = (thing: Thing): Vec3 => {
    const { at: { x, y, z = 0, turn = 0 } } = thing;
    const { m, top } = highest(thing);
    const [c, s] = [Math.cos((turn * Math.PI) / 180), Math.sin((turn * Math.PI) / 180)];
    return [x + m.pos[0] * c - m.pos[1] * s, y + m.pos[0] * s + m.pos[1] * c, z + top + R + 25];
  };
  const frontOf = (thing: Thing) => thing.at.y + highest(thing).m.pos[1] - reach(highest(thing).m, [0, 1, 0]);

  for (const setting of PLACES)
    it(`stop what comes against them: ${setting}`, () => {
      const sc = within(setting, [ball()], R);
      played(sc, (sim) => {
        for (const [name, thing] of Object.entries(furnish(setting, sc.laid.room)!.things)) {
          const under = UNDER.includes(`${setting} ${name}`);
          sim.reset();
          const [x, y, z] = over(thing);
          // From 25 mm over it, or from as near to the front of it.
          const from: Vec3 = under ? [x, frontOf(thing) - R - 25, z - R - 25 - 12] : [x, y, z];
          // Out past the front first, as what is under the top has got there.
          put(sim, sc, [x, -2000, 50]);
          sim.step(2);
          put(sim, sc, from, under ? [0, 1, 0] : [0, 0, 0]);
          const near = under ? 45 : 90;
          let gone = 0;
          while (gone < near && !touched(sim).some((of) => of.startsWith(`room/${name}/`))) {
            sim.step(2);
            const now = at(sim, sc);
            gone = Math.max(gone + 0.01, under ? now[1] - from[1] : from[2] - now[2]);
          }
          expect(gone, `${setting} ${name}`).toBeGreaterThan(10);
          expect(gone, `${setting} ${name}`).toBeLessThan(near);
        }
      });
    });

  it("stand clear of one another", () => {
    const [far, ends] = [0.01, new mj.DoubleBuffer(6)];
    for (const setting of PLACES)
      for (const [x, y, z] of [[20, 20, 20], [110, 80, 90], [340, 170, 140], [120, 120, 300]] as Vec3[])
        played(within(setting, [block("part", [x, y, z], [0, 0, z / 2], 100)], y / 2), ({ model, data }) => {
          const named = Array.from({ length: model.ngeom }, (_, g) => ({ g, of: (mj.mj_id2name(model, mj.mjtObj.mjOBJ_GEOM.value, g) ?? "").split("/") })).filter(({ g, of }) => of[0] === "room" && model.geom_type[g] !== mj.mjtGeom.mjGEOM_PLANE.value);
          const met = named.flatMap((a, i) => named.slice(i + 1).filter((b) => a.of[1] !== b.of[1] && mj.mj_geomDistance(model, data, a.g, b.g, far, ends) < -1e-4).map((b) => `${a.of[1]} in ${b.of[1]}`));
          expect(met, `${setting}, round ${x} by ${y} by ${z}`).toEqual([]);
        });
    ends.delete();
  });

  it("stand out of the way of a part of any size, and of what is done to it", { timeout: 60_000 }, () => {
    for (const setting of PLACES)
      for (const [x, y, z] of [[16, 16, 16], [90, 60, 260], [500, 300, 180], [340, 240, 420]] as Vec3[]) {
        const trials = [trial("tilt", "part", { dir: [1, 0, 0], targetDeg: 25 }), trial("push", "part", { dir: [-1, 0, 0] }), trial("lift", "part", { targetMm: 140 })];
        const sc = within(setting, [block("part", [x, y, z], [0, 0, z / 2], 300)], y / 2, trials);
        const lift = trials[2]!;
        played(sc, (sim) => {
          expect(sim.initialPenetrations, `${setting} ${z} high`).toEqual([]);
          expect(sim.runTrial(lift).maxDisplacementMm, `${setting} ${z} high`).toBeCloseTo(140, -1);
        });
      }
  });

  it("leave the way free of what is slid back to the wall", { timeout: 60_000 }, () => {
    const back = trial("slide", "part", { dir: [0, 1, 0], targetMm: 2000, speed: 300, runMs: 1000 });
    for (const setting of ["desk", "kitchen", "workbench", "shelf"] as SettingKind[])
      for (const [x, y, z] of [[40, 40, 40], [340, 170, 140], [220, 220, 300]] as Vec3[]) {
        const sc = scene([block("part", [x, y, z], [0, 0, z / 2], 400)], { setting, trials: [back] });
        const gone = played(sc, (sim) => sim.runTrial(back).maxDisplacementMm);
        expect(sc.wall!.at[1] - y / 2 - gone, `${setting} ${z} high`).toBeLessThan(2);
      }
  });
});

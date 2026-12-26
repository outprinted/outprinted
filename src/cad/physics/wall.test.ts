import loadMujoco, { type MainModule } from "@mujoco/mujoco";
import { beforeAll, describe, expect, it } from "vitest";
import { block, scene, trial } from "./blocks.testing";
import { compileMjcf } from "./mjcf";
import { createPhysicsSim, type PhysicsSnapshot } from "./sim";
import type { CompiledPhysicsScene, DeclaredTrial, SettingKind, Vec3 } from "./types";

/** The wall of the place a part is tried in, which it cannot go through. */

let mj: MainModule;
beforeAll(async () => {
  mj = await loadMujoco();
});

/** How far a block with these sides, built round `middle`, is from the wall now, in the room; less than 0 where it is in it. */
function clearOf(sc: CompiledPhysicsScene, move: readonly number[], [sx, sy, sz]: Vec3, [x, y, z]: Vec3): number {
  let near = Infinity;
  for (const a of [-1, 1]) for (const b of [-1, 1]) for (const c of [-1, 1]) near = Math.min(near, sc.wall!.at[1] - (move[4]! * (x + (a * sx) / 2) + move[5]! * (y + (b * sy) / 2) + move[6]! * (z + (c * sz) / 2) + move[7]!));
  return near;
}

/** All there is of `t` as it is watched, and what `see` finds of it. */
function watched<T>(sc: CompiledPhysicsScene, t: DeclaredTrial, see: (snap: PhysicsSnapshot) => T): T[] {
  const sim = createPhysicsSim(mj, sc);
  try {
    expect(sim.act(t)).toBeNull();
    const seen: T[] = [];
    for (let i = 0; i < 1500; i++) {
      const snap = sim.step(16);
      seen.push(see(snap));
      if (!snap.doing) break;
    }
    return seen;
  } finally {
    sim.close();
  }
}

/** What the solver has of a scene with nothing behind it: a place that is one has a wall drawn there whether or not anything hangs on it. */
const open = ({ wall: _, ...sc }: CompiledPhysicsScene) => compileMjcf({ ...sc, setting: "studio" });

const tall: Vec3 = [50, 50, 110];
const at: Vec3 = [0, 0, 55];
const pot = (t: DeclaredTrial, setting: SettingKind): CompiledPhysicsScene => ({ ...scene([block("pot", tall, at, 300, { solids: [0] })], { setting, trials: [t] }), solidCount: 1 });
/** How far it is from the wall at each frame of `t`. */
const clears = (sc: CompiledPhysicsScene, t: DeclaredTrial) => watched(sc, t, (snap) => clearOf(sc, snap.solidMoves[0]!, tall, at));

describe("the wall behind a part", () => {
  it("stops what comes off a board that leans towards it, and what is thrown at it", { timeout: 60_000 }, () => {
    const ball = block("pot", [50, 50, 50], [0, 0, 25], 80, { solids: [0], primitives: [{ kind: "sphere", pos: [0, 0, 25], radius: 25 }] });
    const tilt = trial("tilt", "pot", { dir: [0.6, 0.8, 0], targetDeg: 40, speed: 60, runMs: 4000 });
    const thrown = trial("push", "pot", { dir: [0, 1, 0], forceN: 6, durationMs: 250, runMs: 2500 });
    const rolls = { ...scene([ball], { setting: "shelf", trials: [tilt] }), solidCount: 1 };
    const rolled = (sc: CompiledPhysicsScene) => watched(sc, tilt, (snap) => clearOf(sc, snap.solidMoves[0]!, [0, 0, 0], [0, 0, 25]) - 25);
    for (const [t, sc, all] of [[tilt, rolls, rolled], [thrown, pot(thrown, "shelf"), clears], [thrown, pot(thrown, "desk"), clears]] as const) {
      const [near, past] = [sc, { ...sc, ...open(sc), wall: sc.wall! }].map((of) => Math.min(...all(of, t)));
      // It gets there, and no further.
      expect(near, `${t.action} ${sc.setting}`).toBeLessThan(2);
      expect(near, `${t.action} ${sc.setting}`).toBeGreaterThan(-1);
      // With none there it goes on.
      expect(past, `${t.action} ${sc.setting}, no wall`).toBeLessThan(-20);
    }
  });

  it("stays where it is in the room while the board leans, however near the part stands to it", { timeout: 60_000 }, () => {
    const t = trial("tilt", "pot", { dir: [0, -1, 0], targetDeg: 15, runMs: 2500 });
    const sc = pot(t, "shelf");
    const [walled, free] = [sc, { ...sc, ...open(sc) }].map((of) => watched(of, t, (snap) => snap.solidMoves[0]));
    expect(walled).toEqual(free);
  });
});

describe("what is slid back to the wall", () => {
  it("ends against it, gently, and stays as it stood", { timeout: 60_000 }, () => {
    const t = trial("slide", "pot", { dir: [0, 1, 0], targetMm: 600, at: [0, -25, 20], runMs: 3000 });
    const sc = pot(t, "kitchen");
    const seen: number[] = [];
    const leans = watched(sc, t, (snap) => {
      seen.push(clearOf(sc, snap.solidMoves[0]!, tall, at));
      return snap.bodies[0]!.tiltDeg;
    });
    expect(seen[0]).toBeGreaterThan(300);
    expect(seen.at(-1)).toBeLessThan(0.5);
    expect(Math.min(...seen)).toBeGreaterThan(-0.3);
    expect(Math.max(...leans)).toBeLessThan(0.5);
    // Slower as it comes near: the last 2 mm at less than half of the slide speed, 60 mm/s.
    const last = seen.findIndex((v) => v < 2.5);
    const there = seen.findIndex((v) => v < 0.5);
    expect((seen[last]! - seen[there]!) / ((there - last) * 0.016)).toBeLessThan(30);
  });

  it("ends where what is drawn of it touches, where its program gives the solver less than that", () => {
    const t = trial("slide", "pot", { dir: [0, 1, 0], targetMm: 600, runMs: 3000 });
    const body = block("pot", tall, at, 300, { solids: [0], primitives: [{ kind: "box", pos: [0, -2, 55], size: [25, 23, 55] }] });
    const sc = { ...scene([body], { setting: "kitchen", trials: [t] }), solidCount: 1 };
    const near = clears(sc, t);
    expect(near.at(-1)).toBeLessThan(0.5);
    expect(Math.min(...near)).toBeGreaterThan(-0.3);
  });

  it("goes as far as it is asked to where that is short of the wall", () => {
    const t = trial("slide", "pot", { dir: [0, 1, 0], targetMm: 80, at: [0, -25, 20] });
    const near = clears(pot(t, "kitchen"), t);
    expect(near[0]! - near.at(-1)!).toBeCloseTo(80, -0.3);
  });
});

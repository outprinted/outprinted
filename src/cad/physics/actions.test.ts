import loadMujoco, { type MainModule } from "@mujoco/mujoco";
import { beforeAll, describe, expect, it } from "vitest";
import { amountOf, friendlyLabel, isFallbackOnly, type Reading, readoutsFor, sayNumber, sayReading, sliderOf, summarizeExcludedLabels, whatItShows, withAmount, workedOutTrials } from "./actions";
import { block, car, G, joint, MU, pieces, roller, scene, trial } from "./blocks.testing";
import { handleOf } from "./handle";
import { createPhysicsSim } from "./sim";
import { type Board, pullOn, roomFrom, shakeAt, shakePull } from "./surface";
import type { CompiledPhysicsScene, DeclaredProp, DeclaredTrial, Vec3 } from "./types";

/** Every action against what is worked out for it by hand, played by the solver without a screen or a build. */

let mj: MainModule;
beforeAll(async () => {
  mj = await loadMujoco();
});

function played(sc: CompiledPhysicsScene, t: DeclaredTrial) {
  const sim = createPhysicsSim(mj, sc);
  try {
    const report = sim.runTrial(t);
    return { report, read: Object.fromEntries(sim.snapshot().readings.map((r) => [r.id, r.value])) };
  } finally {
    sim.close();
  }
}

const deg = (radians: number) => (radians * 180) / Math.PI;

describe("the actions of Try it", () => {
  it("tilts a low block until it slides, at the angle its friction gives", () => {
    const low = scene([block("low", [40, 40, 20], [0, 0, 10], 50)]);
    const slips = deg(Math.atan(MU));
    expect(played(low, trial("tilt", "low", { targetDeg: slips - 1.5 })).report).toMatchObject({ tippedOver: false, said: "Stays put up to 25°." });
    const { report } = played(low, trial("tilt", "low", { targetDeg: 35 }));
    expect(report.tippedAtDeg).toBeUndefined();
    expect(Math.abs(report.slidAtDeg! - slips)).toBeLessThan(1);
    expect(report.maxDisplacementMm).toBeGreaterThan(10);
    // It comes to rest against the lip at the board's foot, not off the end of the world.
    expect(report.maxDisplacementMm).toBeLessThan(80);
  });

  it("says nothing of how an action went that could not be done", () => {
    const low = scene([block("low", [40, 40, 20], [0, 0, 10], 50)]);
    for (const t of [trial("push", "nobody"), trial("turn", "low"), trial("push", "low", { spawnPose: "upside down" })])
      expect(played(low, t).report).toMatchObject({ passed: false, said: "It could not be done." });
  });

  it("tilts a tall block until it tips, at the angle its foot and its height give", () => {
    const tall = scene([block("tall", [20, 30, 80], [0, 0, 40], 40)]);
    const tips = deg(Math.atan(10 / 40));
    expect(played(tall, trial("tilt", "tall", { targetDeg: tips - 1 })).report.tippedOver).toBe(false);
    const { report } = played(tall, trial("tilt", "tall", { targetDeg: 25 }));
    expect(report.tippedOver).toBe(true);
    expect(Math.abs(report.tippedAtDeg! - tips)).toBeLessThan(1);
    // What rolls has no angle it holds to.
    expect(played(car(), trial("tilt", "hull", { targetDeg: 8 })).report.said).toMatch(/^Rolls away as soon as it leans\./);
    // Its foot is wider the other way, and it stands steeper there.
    expect(Math.abs(played(tall, trial("tilt", "tall", { targetDeg: 28, dir: [0, -1, 0] })).report.tippedAtDeg! - deg(Math.atan(15 / 40)))).toBeLessThan(1);
  });

  it("says of what slides down to the lip and goes over it there that it slid: what it did first", () => {
    const { report } = played(scene([block("post", [40, 40, 70], [0, 0, 35], 60)]), trial("tilt", "post", { targetDeg: 34 }));
    expect(report.tippedOver).toBe(true);
    expect(report.tippedAtDeg).toBeUndefined();
    expect(Math.abs(report.slidAtDeg! - deg(Math.atan(MU)))).toBeLessThan(1);
    expect(report.said).toMatch(/^Slides away at 2[67]° and tips over/);
  });

  it("does not take a round thing that rolls back through upright for one that slides", () => {
    // A rod on its side, lying a little turned about itself: the way it rolls takes it upright first.
    const rod = scene([roller("rod", 30, 120, [0, 0, 15], 80)], { spawnPoses: [{ id: "turned", name: "Turned", default: false, poses: { rod: { offsetMm: [0, 0, 0], rotDeg: [0, -8, 0] } } }] });
    const { report } = played(rod, trial("tilt", "rod", { targetDeg: 12, spawnPose: "turned" }));
    expect(report.said).toBe("Goes over as soon as it leans.");
  });

  it("rolls a car on wheels that turn once for every circumference it goes, and counts past one turn", () => {
    const { report, read } = played(car([{ id: "turns", label: "", measure: "turns", of: "rear" }, { id: "far", label: "", measure: "distance", of: "hull" }]), trial("push", "hull", { forceN: 0.3, durationMs: 200, runMs: 2500 }));
    expect(read.turns).toBeGreaterThan(2);
    expect(read.turns! * Math.PI * 30).toBeCloseTo(read.far!, -0.5);
    // What the push gave it: F·t over its weight and the turning of its wheels, each as good as half their weight again.
    expect(Math.abs(report.peakSpeedMps - (0.3 * 0.2) / (0.076 + 0.008))).toBeLessThan(0.03);
  });

  it("slides a block along with the push its friction takes, and reports it", () => {
    const { report } = played(scene([block("low", [40, 40, 20], [0, 0, 10], 200)]), trial("slide", "low", { targetMm: 60 }));
    expect(report.maxDisplacementMm).toBeCloseTo(60, -0.5);
    expect(Math.abs(report.peakEffort! / (MU * 0.2 * G) - 1)).toBeLessThan(0.15);
    // One that may push with less than that does not get it to move.
    expect(played(scene([block("low", [40, 40, 20], [0, 0, 10], 200)]), trial("slide", "low", { targetMm: 60, maxForceN: 0.7 })).report.maxDisplacementMm).toBeLessThan(1);
  });

  it("says how fast a drop lands, and counts no force of a lid whose pieces start in its box's", () => {
    const box = pieces("box", [[[40, 40, 20], [0, 0, 10]], [[20, 20, 10], [0, 0, 25]]], 20);
    // The lid's two sides hold the box's neck, each `into` it.
    const lid = (into: number) => pieces("lid", [[[8, 30, 9], [-14 + into, 0, 25]], [[8, 30, 9], [14 - into, 0, 25]], [[36, 30, 3], [0, 0, 31]]], 6);
    const drop = (into: number, expect?: DeclaredTrial["expect"]) => played(scene([box, lid(into)]), trial("drop", "box", { targetMm: 100, settleMs: 0, expect: expect ?? null })).report;
    const [free, tight] = [drop(-0.1), drop(0.15, { max_contact_force_n: 200 })];
    expect(free.said).toBe("Lands and stays upright. 1.4 m/s at its fastest.");
    expect(tight.said).toBe(free.said);
    // All 26 g stopped in one step of 1 ms is 36 N.
    for (const r of [free, tight]) expect(r.peakContactForceN).toBeLessThan(37);
    expect(tight.notes).toEqual(["What box and lid press each other with is not counted: the simpler shapes they are tried as start in each other"]);
  });

  it("drops a part from its height, bumps it by the knock, and spins it for as long as it says", () => {
    const low = scene([block("low", [40, 40, 20], [0, 0, 10], 100)]);
    expect(played(low, trial("drop", "low", { targetMm: 120, settleMs: 0 })).report.peakSpeedMps).toBeCloseTo(Math.sqrt(2 * G * 0.12), 1);
    // 1.8 N for 40 ms on 100 g, less what friction takes back meanwhile: a little under what would tip it.
    expect(played(low, trial("bump", "low", { forceN: 1.8, durationMs: 40 })).report.peakSpeedMps).toBeCloseTo((1.8 / 0.1 - MU * G) * 0.04, 1);
    const top = scene([block("base", [40, 40, 10], [0, 0, 5], 100, { fixed: true }), block("arm", [60, 10, 5], [0, 0, 20], 20, { parentId: "base" })], { joints: [joint("pin", "arm", "base", [0, 0, 20], { axis: [0, 0, 1] })], readouts: [{ id: "turns", label: "", measure: "turns", of: "pin" }] });
    // 2 turns a second, reached in 0.2 s and let go of with nothing to slow it: 2 s, less half the time it took to get there.
    expect(played(top, trial("spin", "pin", { speed: 720, durationMs: 500, runMs: 2000 })).read.turns).toBeCloseTo(2 * (2 - 0.1), 0);
  });

  it("says how often a part spun by hand goes round", () => {
    const { report } = played(scene([block("top", [30, 30, 10], [0, 0, 5], 30)]), trial("spin", "top", { dir: [0, 0, 1], speed: 1440, durationMs: 400, runMs: 1500 }));
    expect(report.turns).toBeGreaterThan(0.5);
    expect(report.said).toBe(`Goes round ${report.turns!.toFixed(1)} times.`);
  });

  it("shakes a block loose only where the surface speeds up by more than its friction holds", () => {
    const low = () => scene([block("low", [40, 40, 20], [0, 0, 10], 50)]);
    // A shake of A mm, f times a second, speeds up by A(2πf)² at its ends.
    const holds = ((MU * G) / (2 * Math.PI * 3) ** 2) * 1000;
    expect(played(low(), trial("shake", "low", { targetMm: holds * 0.8, durationMs: 1200 })).report.maxDisplacementMm).toBeLessThan(0.5);
    expect(played(low(), trial("shake", "low", { targetMm: holds * 1.6, durationMs: 1200 })).report.maxDisplacementMm).toBeGreaterThan(2);
  });

  it("says when all is still, and not while something is done to it or still goes on", () => {
    const still = (sc: CompiledPhysicsScene, ms: number, doing?: (sim: ReturnType<typeof createPhysicsSim>) => void) => {
      const sim = createPhysicsSim(mj, sc);
      try {
        sim.step(ms);
        doing?.(sim);
        return sim.step(16).still;
      } finally {
        sim.close();
      }
    };
    const tall = () => scene([block("tall", [20, 30, 80], [0, 0, 40], 40)]);
    expect(still(tall(), 300)).toBe(false);
    expect(still(tall(), 1200)).toBe(true);
    expect(still(car(), 1500)).toBe(true);
    // Falling, held, just pushed, leaned over.
    expect(still(scene([block("high", [20, 30, 80], [0, 0, 3000], 40)]), 700)).toBe(false);
    expect(still(tall(), 1200, (sim) => sim.grab("tall", [0, 0, 40]))).toBe(false);
    expect(still(tall(), 1200, (sim) => sim.act(trial("push", "tall")))).toBe(false);
    expect(still(tall(), 1200, (sim) => { sim.act(trial("tilt", "tall", { targetDeg: 5, runMs: 400, durationMs: 400 })); sim.step(2500); sim.leanTo(8); })).toBe(false);
  });

  it("is not still as an action begins, however long all came to rest first, nor as a surface at rest is leaned", () => {
    const sim = createPhysicsSim(mj, scene([block("low", [40, 40, 20], [0, 0, 10], 100)]));
    try {
      sim.act(trial("push", "low", { settleMs: 1100, forceN: 1 }));
      expect(sim.snapshot().still).toBe(false);
      sim.act(trial("tilt", "low", { targetDeg: 5, runMs: 400, durationMs: 400 }));
      // Leaned, watched, and at rest.
      expect(sim.step(7000).still).toBe(true);
      sim.leanTo(8);
      expect(sim.snapshot().still).toBe(false);
    } finally {
      sim.close();
    }
  });

  it("slides what a joint guides the way it is told, along its axis or back", () => {
    const drawer = () => scene([block("case", [60, 60, 40], [0, 0, 20], 200, { fixed: true }), block("drawer", [40, 40, 10], [80, 0, 30], 30, { parentId: "case" })], { joints: [joint("run", "drawer", "case", [80, 0, 30], { kind: "slide", axis: [1, 0, 0] })] });
    const goes = (dir: Vec3 | null, mm = 20) => played(drawer(), trial("slide", "run", { targetMm: mm, dir })).report.jointFinal!;
    expect(goes(null)).toBeCloseTo(20, -0.5);
    expect(goes([1, 0, 0])).toBeCloseTo(20, -0.5);
    expect(goes([-1, 0, 0])).toBeCloseTo(-20, -0.5);
    // Shown as the scene opens, before anything is asked of it: on its front, to draw it out and to push it in.
    const opened = (dir: Vec3) => {
      const sim = createPhysicsSim(mj, { ...drawer(), trials: [trial("slide", "run", { targetMm: 20, dir })] });
      try {
        return sim.snapshot().marks.t![0];
      } finally {
        sim.close();
      }
    };
    expect(opened([1, 0, 0])).toBeCloseTo(100);
    expect(opened([-1, 0, 0])).toBeCloseTo(100);
  });

  it("turns a gear by the one that drives it, at their ratio", () => {
    const pair = scene([block("plate", [80, 40, 6], [0, 0, 3], 100, { fixed: true }), block("small", [10, 10, 5], [-15, 0, 12], 5, { parentId: "plate" }), block("large", [20, 20, 5], [15, 0, 12], 20, { parentId: "plate" })], {
      joints: [joint("small gear", "small", "plate", [-15, 0, 12], { axis: [0, 0, 1] }), joint("large gear", "large", "plate", [15, 0, 12], { axis: [0, 0, 1] })],
      couplings: [{ id: "mesh", label: "mesh", driver: "small gear", follower: "large gear", ratio: -0.5, offset: 0 }],
    });
    const { report } = played(pair, trial("spin", "small gear", { observe: "large gear", speed: 360, durationMs: 1000 }));
    expect(report.jointFinal!).toBeGreaterThan(360);
    expect(report.observedJointFinal! / report.jointFinal!).toBeCloseTo(-0.5, 2);
    // A joint is worked through once, by what drives it.
    expect(workedOutTrials(pair).map((t) => t.name)).toEqual(["Spin small gear"]);
  });

  it("leans what is drawn with the surface, takes the pointer from the room, and levels it all on a reset", () => {
    const sim = createPhysicsSim(mj, scene([block("low", [40, 40, 20], [0, 0, 10], 50)], { readouts: [{ id: "low", label: "", measure: "tilt", of: "low" }, { id: "board", label: "", measure: "tilt", of: "surface" }] }));
    try {
      sim.act(trial("tilt", "low", { targetDeg: 15 }));
      const leaning = sim.step(3200);
      expect(leaning.surface!.leanDeg).toBeCloseTo(15, 1);
      expect(leaning.readings.map((r) => Math.round(r.value!))).toEqual([15, 15]);
      sim.leanTo(5);
      expect(sim.step(2000).surface!.leanDeg).toBeCloseTo(5, 1);
      const at: Vec3 = [5, 0, 60];
      expect(sim.grab("low", at)).toBe(true);
      sim.moveGrab([12, 3, 70]);
      for (const [k, v] of [12, 3, 70].entries()) expect(sim.snapshot().grabLine!.targetMm[k]).toBeCloseTo(v, 5);
      expect(sim.reset(200).surface).toBeNull();
      expect([...sim.model.opt.gravity]).toEqual([0, 0, -G]);
    } finally {
      sim.close();
    }
  });
});

describe("the surface that leans", () => {
  const board: Board = { drawn: true, at: [10, 0, 0], dir: [0.6, 0.8, 0], half: [50, 30], thick: 8, battens: { at: [-15, 40], wide: 12, short: 3 }, stands: 28, lip: null };

  it("keeps gravity straight down in the room, and the batten at the board's foot on the table", () => {
    const now = { board, leanDeg: 20, shakeMm: 0, shakeDir: [0, 0, 0] as Vec3 };
    const m = roomFrom(now);
    const g = pullOn([0, 0, -G], board.dir, 20, [0, 0, 0], 0);
    for (const [k, v] of [0, 0, -G].entries()) expect(m[k * 4]! * g[0] + m[k * 4 + 1]! * g[1] + m[k * 4 + 2]! * g[2]).toBeCloseTo(v, 9);
    expect(g[0] * 0.6 + g[1] * 0.8).toBeCloseTo(G * Math.sin((20 * Math.PI) / 180), 9);
    const foot = [10 + 0.6 * 46, 0.8 * 46, -28];
    const z = (p: number[]) => m[8]! * p[0]! + m[9]! * p[1]! + m[10]! * p[2]! + m[11]!;
    expect(z(foot)).toBeCloseTo(0, 9);
    // The other end is up by how far it is from there times the sine of its lean.
    expect(z([10 - 0.6 * 50, -0.8 * 50, -28])).toBeCloseTo(96 * Math.sin((20 * Math.PI) / 180), 9);
  });

  it("shakes from rest to rest, and pulls as it speeds up", () => {
    expect([shakeAt(0, 8, 3, 1.5), shakeAt(1.5, 8, 3, 1.5)]).toEqual([0, 0]);
    // At the end of a swing, in the middle of the shake: A(2πf)², back the way it came.
    expect(shakePull(0.75, 8, 3, 1.5)).toBeCloseTo(-0.008 * (6 * Math.PI) ** 2 * Math.sin(2 * Math.PI * 3 * 0.75), 2);
  });
});

describe("the table under a surface that leans", () => {
  it("catches what goes over the foot of the board, which then lies still on it", () => {
    // Tips at atan(10/50) = 11 degrees, over the lip at the foot of the board and off it.
    const sim = createPhysicsSim(mj, scene([block("post", [20, 20, 100], [0, 0, 50], 50)], { readouts: [{ id: "v", label: "Speed", measure: "speed", of: "post" }] }));
    try {
      sim.act(trial("tilt", "post", { targetDeg: 30, runMs: 4000 }));
      let snap = sim.snapshot();
      for (let i = 0; i < 60; i++) snap = sim.step(100);
      expect(snap.surface!.leanDeg).toBeCloseTo(30, 1);
      // In the room: past the board's foot, its middle no lower than half its thickness, nor sliding on.
      expect(snap.follow!.at[0]).toBeGreaterThan(40);
      expect(snap.follow!.at[2]).toBeGreaterThan(9.5);
      expect(snap.follow!.at[2]).toBeLessThan(40);
      expect(snap.readings[0]!.value!).toBeLessThan(0.02);
    } finally {
      sim.close();
    }
  });
});

describe("a base that is held", () => {
  it("leans itself, and what swings in it stays level", () => {
    // A cup hung by pins above its middle, in a base that is leaned: it hangs straight down whatever the base does.
    const base = block("base", [80, 60, 6], [0, 0, 3], 100, { fixed: true });
    const cup = block("cup", [20, 20, 30], [0, 0, 40], 40, { parentId: "base", restPos: [0, 0, 55] });
    const sc = scene([base, cup], {
      joints: [joint("pin", "cup", "base", [0, 0, 55], { damping: 0.0002 })],
      readouts: [
        { id: "base", label: "Base tilt", measure: "tilt", of: "surface" },
        { id: "cup", label: "Cup tilt", measure: "tilt", of: "cup" },
      ],
    });
    const { report, read } = played(sc, trial("tilt", "base", { targetDeg: 25, runMs: 3000 }));
    expect(report.leanDeg).toBeCloseTo(25, 1);
    expect(read.base).toBeCloseTo(25, 1);
    expect(read.cup!).toBeLessThan(1);
  });
});

it("says what was declared wrong, and not what MuJoCo then misses", () => {
  const sc = scene([block("box", [40, 40, 20], [0, 0, 10], 100)]);
  const broken = { ...sc, mjcf: sc.mjcf.replace("</mujoco>", '<sensor><jointpos joint="gone"/></sensor></mujoco>') };
  expect(() => createPhysicsSim(mj, broken)).toThrow(/gone/);
  expect(() => createPhysicsSim(mj, { ...broken, validationErrors: ['joint("screw") child "M4 screw" was not registered with rigid_body()'] })).toThrow(/^joint\("screw"\) child "M4 screw" was not registered/);
});

describe("a tool lying down, and what is hinged in it", () => {
  // A handle on its side with a spindle along its middle, and a screw that stands in its own block out of reach.
  const lying = () =>
    scene([block("handle", [100, 30, 30], [0, 0, 15], 120), block("spindle", [60, 8, 8], [80, 0, 15], 30, { parentId: "handle" })], {
      joints: [joint("spin", "spindle", "handle", [50, 0, 15], { label: "the spindle", axis: [1, 0, 0], damping: 0.002 })],
      props: [
        { id: "block", label: "Block", kind: "box", pos: [0, 300, 10], eulerDeg: [0, 0, 0], size: [25, 25, 10], massG: 400, color: "#222222", fixed: true, friction: null },
        { id: "screw", label: "M4 Screw", kind: "box", pos: [0, 300, 25], eulerDeg: [0, 0, 0], size: [4, 4, 5], massG: 3, color: "#222222", fixed: false, friction: null },
      ],
    });
  const turned = trial("drive", "spin", { targetDeg: 90, speed: 180, maxTorqueNm: 0.2, steady: "handle", expect: { joint_final_max: 8.18181818 } });

  it("has not gone over when that is turned, and is not said to have lost what it never had", () => {
    const { report } = played(lying(), turned);
    expect(report.jointFinal).toBeCloseTo(90, 0);
    expect(report).toMatchObject({ tippedOver: false, toppled: [], totalProps: 0 });
    expect(report.said).toBe("The spindle goes to 90°.");
  });

  it("keeps the name of a thing in a sentence as it is written, where that is more than a capital first letter", () => {
    expect(whatItShows(lying())).toContain("in use, with the M4 screw.");
  });

  it("says where a joint ended with its unit, and no more places than tell it from its limit", () => {
    const { report } = played(lying(), turned);
    expect(report.passed).toBe(false);
    expect(report.notes).toContainEqual(expect.stringMatching(/^The joint ended at (90|89\.\d+|90\.\d+)°, and should end at 8\.18° or less$/));
  });
});

describe("a thing given at a lean", () => {
  /** A phone in a loose stand, its screen's own up 65° off the room's: it leans on a slab, its foot behind a lip. */
  const seated = () =>
    scene(
      [
        block("Stand", [80, 100, 6], [0, 20, 3], 60, {
          primitives: [
            { kind: "box", pos: [0, 20, 3], size: [40, 50, 3] },
            { kind: "box", pos: [0, -28.5, 11], size: [40, 3, 5] },
            { kind: "box", pos: [0, 16, 72.9], size: [30, 50, 2.5], eulerDeg: [65, 0, 0] },
          ],
          boxMm: [-40, -31.5, 0, 40, 70, 120],
        }),
      ],
      { props: [{ id: "phone", label: "Phone", kind: "box", pos: [0, 10, 75.75], eulerDeg: [65, 0, 0], size: [37.5, 75, 4], massG: 190, color: "#222222", fixed: false, friction: null }], readouts: [{ id: "lean", label: "", measure: "tilt", of: "phone" }] },
    );
  const top: Vec3 = [0, 40, 140];

  it("has not fallen over where it stays as it was given", () => {
    const { report, read } = played(seated(), trial("drop", "phone", { targetMm: 15, settleMs: 0, expect: { min_tilt_deg: 55, max_tilt_deg: 75, retained_count: 1 } }));
    expect(report).toMatchObject({ tippedOver: false, cameOff: false, toppled: [], retainedProps: 1, passed: true });
    expect(report.said).toMatch(/^Lands and stays in place\. .* Holds 1 of 1\.$/);
    // What is measured of it is still its angle in the room, which programs hold it to.
    expect(Math.abs(read.lean! - 65)).toBeLessThan(3);
    expect(played(seated(), trial("press", "phone", { dir: [0, 1, 0], forceN: 0.5 })).report.said).toBe("It stays where it is. Holds 1 of 1.");
  });

  it("is never said to stay upright, nor to be held, once its stand has gone over with it", () => {
    const { report } = played(seated(), trial("press", "phone", { dir: [0, 1, 0], forceN: 8, durationMs: 150, at: top }));
    expect(report).toMatchObject({ cameOff: true, toppled: ["Stand"], retainedProps: 0 });
    expect(report.said).toMatch(/ and comes off\. The stand tips over\. Holds 0 of 1\.$/);
  });

  // Whichever of the two is leaned, the phone has gone over with its stand: a stand that is the target itself is no less overturned.
  it.each([
    ["phone", ["Stand"], /tips over\. The stand tips over\. Holds 0 of 1\.$/],
    ["Stand", [], /^Slides away at 27° and tips over\. Holds 0 of 1\.$/],
  ] as const)("does not pass a trial of the %s for what its overturned stand still has on it", (target, toppled, said) => {
    const { report } = played(seated(), trial("tilt", target, { dir: [0, 1, 0], targetDeg: 40, runMs: 4000, expect: { retained_count: 1 } }));
    expect(report).toMatchObject({ tippedOver: true, toppled, retainedProps: 0, totalProps: 1, passed: false });
    expect(report.notes).toContain("It held 0 of 1 things, and should hold at least 1");
    expect(report.said).toMatch(said);
    // The same lean, less far: neither goes over, and the phone is held.
    expect(played(seated(), trial("tilt", target, { dir: [0, 1, 0], targetDeg: 10, runMs: 2000, expect: { retained_count: 1 } })).report).toMatchObject({ tippedOver: false, retainedProps: 1, passed: true });
    // Even at 60° where the phone's own tilt delta stays near threshold — and even with settleMs: 0 before initial contacts form — an overturned stand still fails retention.
    const steep = played(seated(), trial("tilt", target, { dir: [0, 1, 0], targetDeg: 60, runMs: 4000, expect: { retained_count: 1 } })).report;
    expect(steep).toMatchObject({ retainedProps: 0, totalProps: 1, passed: false });
    const unsettledSteep = played(seated(), trial("tilt", target, { dir: [0, 1, 0], targetDeg: 60, settleMs: 0, runMs: 4000, expect: { retained_count: 1 } })).report;
    expect(unsettledSteep).toMatchObject({ retainedProps: 0, totalProps: 1, passed: false });
  });

  it("does not let an unrelated upright fixed holder vouch for an overturned holder on drop", () => {
    // A light, narrow-base stand that tips back under the dropped phone while keeping the phone off the floor,
    // alongside an unrelated fixed block 500 mm away that must not restore retention.
    const tippyStand = block("Stand", [80, 24, 6], [0, 0, 3], 40, {
      primitives: [
        { kind: "box", pos: [0, 0, 3], size: [40, 12, 3] },
        { kind: "box", pos: [0, -10, 11], size: [40, 3, 5] },
        { kind: "box", pos: [0, 16, 72.9], size: [30, 50, 2.5], eulerDeg: [65, 0, 0] },
      ],
      boxMm: [-40, -15, 0, 40, 60, 120],
    });
    const base = seated();
    const standOnly = scene([tippyStand], { props: base.props });
    const withFarBlock = scene([tippyStand, block("FarBlock", [40, 40, 20], [500, 0, 10], 500, { fixed: true })], { props: base.props });
    const dropTr = trial("drop", "phone", { targetMm: 10, settleMs: 0, runMs: 2500, expect: { retained_count: 1 } });
    const solo = played(standOnly, dropTr).report;
    const paired = played(withFarBlock, dropTr).report;
    expect(solo).toMatchObject({ toppled: ["Stand"], retainedProps: 0, passed: false });
    expect(paired).toMatchObject({ toppled: ["Stand"], retainedProps: 0, passed: false });
  });

  it("keeps a held body's ghost aligned with its body on a tilted surface", () => {
    const sc = scene([block("box", [40, 40, 20], [0, 0, 10], 100, { friction: [1.5, 0.005, 0.0001] })]);
    const sim = createPhysicsSim(mj, sc);
    try {
      sim.reset(20);
      expect(sim.act(trial("tilt", "box", { dir: [1, 0, 0], targetDeg: 20, runMs: 1200 }))).toBeNull();
      for (let i = 0; i < 60; i++) sim.step(16);
      sim.holdBody("box", 0);
      const snap = sim.snapshot();
      const line = snap.grabLine;
      expect(snap.surface?.leanDeg ?? 0).toBeGreaterThan(10);
      expect(line).not.toBeNull();
      const [c0, c1, c2] = sc.bodies[0]!.com;
      const m = line!.startMove;
      const startCom: Vec3 = [
        m[0]! * c0 + m[1]! * c1 + m[2]! * c2 + m[3]!,
        m[4]! * c0 + m[5]! * c1 + m[6]! * c2 + m[7]!,
        m[8]! * c0 + m[9]! * c1 + m[10]! * c2 + m[11]!,
      ];
      const distMm = Math.hypot(startCom[0] - line!.bodyComMm[0], startCom[1] - line!.bodyComMm[1], startCom[2] - line!.bodyComMm[2]);
      expect(distMm).toBeLessThan(2);
    } finally {
      sim.close();
    }
  });

  it("is judged from the pose it starts in, and what rights itself has not gone over", () => {
    const low = (rot: number) => scene([block("low", [40, 40, 20], [0, 0, 10], 50)], { spawnPoses: [{ id: "turned", name: "Turned", default: false, poses: { low: { offsetMm: [0, 0, rot === 90 ? 10.1 : 8], rotDeg: [rot, 0, 0] } } }] });
    const end = (rot: number) => played(low(rot), trial("press", "low", { dir: [0, 0, -1], forceN: 0.1, settleMs: 800, spawnPose: "turned" })).report;
    const onItsSide = end(90);
    expect(onItsSide.finalTiltDeg).toBeCloseTo(90, 0);
    expect(onItsSide.tippedOver).toBe(false);
    expect(onItsSide.said).not.toContain("upright");
    expect(end(50).tippedOver).toBe(false);
  });
});

describe("what a part is turned by", () => {
  /** Boxes as triangles between their corners, one solid each. */
  const mesh = (...boxes: Array<[Vec3, Vec3]>) => {
    const positions = boxes.flatMap(([a, b]) => Array.from({ length: 8 }, (_, i) => [i & 1 ? b[0] : a[0], i & 2 ? b[1] : a[1], i & 4 ? b[2] : a[2]]).flat());
    const faces = [0, 1, 2, 1, 2, 3, 4, 5, 6, 5, 6, 7];
    return { positions, index: boxes.flatMap((_, k) => faces.map((i) => i + k * 8)), groups: boxes.map((_, k) => ({ start: k * faces.length, count: faces.length, body: k })) };
  };
  const disc: [Vec3, Vec3] = [[-30, -30, 0], [30, 30, 5]];

  it("is the pin of a crank, the end of a knob, the far end of a lever, and a spot near the rim of a wide disc", () => {
    const crank = mesh(disc, [[18, -4, 5], [26, 4, 25]]);
    expect(handleOf(crank, [0, 1], [0, 0, 0], [0, 0, 1])).toEqual([22, 0, 25]);
    // Looked at from its other side, it is the disc.
    expect(handleOf(crank, [0, 1], [0, 0, 0], [0, 0, -1])).toEqual([0, 0, 0]);
    expect(handleOf(crank, [0], [0, 0, 0], [0, 0, 1])).toEqual([0, 0, 5]);
    // A lid's far edge, in the middle of it, though that is no end along its hinge.
    expect(handleOf(mesh([[0, -30, 0], [80, 30, 5]]), [0], [0, 0, 0], [0, 1, 0])).toEqual([80, 0, 2.5]);
    // A turntable: 120 across, on the side towards the eye; and one that stands facing it, up.
    const wide = handleOf(mesh([[-60, -60, 0], [60, 60, 8]]), [0], [0, 0, 0], [0, 0, 1])!;
    expect(wide.map((v) => Math.round(v * 10) / 10)).toEqual([0, -43.2, 8]);
    expect(handleOf(mesh([[-60, -8, -60], [60, 0, 60]]), [0], [0, 0, 0], [0, -1, 0])!.map(Math.round)).toEqual([0, -8, 43]);
    expect(handleOf(mesh(disc), [3], [0, 0, 0], [0, 0, 1])).toBeUndefined();
  });
});

describe("the actions a part is given", () => {
  it("pushes along what rolls, and tips the rest the way it falls soonest", () => {
    const rolls = workedOutTrials(car());
    expect(rolls.map((t) => t.action)).toEqual(["push", "tilt", "bump", "drop"]);
    expect(Math.abs(rolls[0]!.dir![0])).toBe(1);
    // 76 g to 0.5 m/s in 0.2 s.
    expect(rolls[0]!.forceN).toBeCloseTo(0.19, 2);
    const slab = scene([block("slab", [80, 12, 60], [0, 0, 30], 40)]);
    // Tipped toward who looks, it is not struck from behind for that: a person stands before it.
    const near = workedOutTrials(scene([block("near", [80, 40, 100], [0, 0, 50], 300, { com: [0, -12, 50], restPos: [0, -12, 50] })]));
    expect(near.map((t) => [t.action, t.dir])).toEqual([["tilt", [0, -1, 0]], ["bump", [0, 1, 0]], ["drop", null]]);
    // Skip auto-generated drop trials for parts that are too heavy or too long.
    for (const big of [block("shelf", [600, 200, 18], [0, 0, 9], 900), block("stand", [120, 120, 200], [0, 0, 100], 2600)]) expect(workedOutTrials(scene([big])).map((t) => t.action)).toEqual(["tilt", "bump"]);
    const [tilt] = workedOutTrials(slab);
    expect([tilt!.action, tilt!.dir![0], Math.abs(tilt!.dir![1])]).toEqual(["tilt", 0, 1]);
    // Every one of them plays, and says how it went.
    for (const t of workedOutTrials(slab)) expect(played(slab, t).report).toMatchObject({ passed: null, notes: [] });
  });

  it("takes a lid through its range, and gives a part that is fixed no knock", () => {
    const box = scene([block("box", [60, 40, 30], [0, 0, 15], 60, { fixed: true }), block("lid", [60, 40, 3], [0, 0, 31.5], 12, { parentId: "box", restPos: [0, 20, 31.5] })], { joints: [joint("Lid", "lid", "box", [0, 20, 31.5], { axis: [-1, 0, 0], range: [0, 100] })] });
    const made = workedOutTrials(box);
    expect(made.map((t) => [t.name, t.targetDeg])).toEqual([["Turn Lid", 100]]);
    expect(played(box, made[0]!).report).toMatchObject({ stalled: false, notes: [] });
    // Loose, steady holds the box in place; what is fixed needs none.
    const loose = { ...box, bodies: box.bodies.map((b) => ({ ...b, fixed: false })) };
    expect([made[0]!.steady, workedOutTrials(loose).find((t) => t.action === "drive")!.steady]).toEqual([undefined, "box"]);
  });

  it("reads what says most about each action, and what the program declares over that", () => {
    const labels = (sc: CompiledPhysicsScene, t: DeclaredTrial | null) => readoutsFor(sc, t).map((r) => r.label);
    expect(labels(car(), trial("push", "hull"))).toEqual(["Speed", "Wheel turns"]);
    expect(labels(car(), null)).toEqual([]);
    expect(labels(car([{ id: "r", label: "Wheel speed", measure: "speed", of: "rear" }]), trial("push", "hull"))).toEqual(["Wheel speed"]);
  });

  it("sets an action by its slider, and says its amount as short as it goes", () => {
    const t = trial("tilt", "low", { targetDeg: 20, slider: { label: "Tilt angle", min: 0, max: 30 } });
    expect(sliderOf(t)).toEqual({ label: "Tilt angle", min: 0, max: 30, step: 1, value: 20, unit: "deg" });
    expect(amountOf(withAmount(t, 12))).toEqual({ value: 12, unit: "deg" });
    expect(amountOf(withAmount(trial("drive", "lid", { targetMm: 10 }), 4))).toEqual({ value: 4, unit: "mm" });
    // A lid that opens the negative way is still set from shut to open.
    const lid = trial("drive", "lid", { targetDeg: -90, slider: { label: "How far", min: 0, max: 110 } });
    expect([sliderOf(lid)!.value, amountOf(withAmount(lid, 40)).value]).toEqual([90, -40]);
    expect([sayNumber(11.2, "deg"), sayNumber(-0.2, "deg"), sayNumber(0.71, "mps"), sayNumber(2.71, "turns"), sayNumber(900, "degps"), sayNumber(0.45, "N"), sayNumber(1240, "mm"), sayNumber(0.05, "Nm")]).toEqual(["11°", "0°", "0.7 m/s", "2.7", "2.5 turns/s", "0.45 N", "1.24 m", "50 N·mm"]);
    // Read as it changes, it keeps its unit and its decimals, while exact integers with no unit avoid trailing .00 clutter.
    const read = (value: number, unit: Reading["unit"]) => sayReading({ id: "", label: "", measure: "speed", value, unit });
    expect([read(0, "N"), read(14.26, "N"), read(0, "mps"), read(0.147, "mps"), read(1240.4, "mm"), read(0.0532, "Nm"), read(11.2, "deg"), read(-0.01, "turns")]).toEqual(["0.0 N", "14.3 N", "0.00 m/s", "0.15 m/s", "1240.4 mm", "0.053 N·m", "11°", "0.0"]);
    expect([read(1, ""), read(0, ""), read(-0, ""), read(12, ""), read(0.95, ""), read(0, "m"), read(5.5, "°")]).toEqual(["1", "0", "0", "12", "0.95", "0.00 m", "5.50°"]);
  });

  it("skips auto-generated trials when sim.js is active, cleans up raw joint identifiers, and deduplicates excluded hardware", () => {
    const drone = scene(
      [block("quad", [120, 120, 30], [0, 0, 20], 500), block("prop_rr", [40, 10, 4], [50, -50, 36], 4, { parentId: "quad", restPos: [50, -50, 36] })],
      { joints: [joint("spin_rr", "prop_rr", "quad", [50, -50, 36], { axis: [0, 0, 1] })] },
    );
    expect(workedOutTrials({ ...drone, script: { name: "sim.js", source: "" } })).toEqual([]);
    expect(workedOutTrials(drone).map((t) => t.name)).toContain("Spin prop rr");
    expect(whatItShows({ ...drone, script: { name: "sim.js", source: "" } })).toBe("How it moves in a live simulation. Use the controls below, drag a movable part, or click one to hold and position it.");
    expect(whatItShows(scene([block("bracket", [26, 80, 70], [0, 40, 35], 30, { fixed: true })]))).toBe("How it stands when it is handled.");
    expect(isFallbackOnly({ trials: workedOutTrials(drone) })).toBe(true);
    expect(isFallbackOnly({ trials: [] })).toBe(true);
    expect(isFallbackOnly({ trials: [trial("bump", "quad")] })).toBe(false);
    expect(isFallbackOnly({ trials: [], script: { name: "sim.js", source: "" } })).toBe(false);

    const mechanisms = scene(
      [
        block("case", [80, 60, 40], [0, 0, 20], 200, { fixed: true }),
        block("lid", [80, 60, 4], [0, 0, 42], 20, { parentId: "case", restPos: [0, 30, 42] }),
        block("drawer", [40, 40, 10], [80, 0, 20], 30, { parentId: "case", restPos: [80, 0, 20] }),
      ],
      {
        joints: [
          joint("lid_hinge", "lid", "case", [0, 30, 42], { axis: [-1, 0, 0], range: [0, 90] }),
          joint("slide_drawer", "drawer", "case", [80, 0, 20], { kind: "slide", axis: [1, 0, 0], range: [0, 30] }),
        ],
      },
    );
    expect(workedOutTrials(mechanisms).map((t) => t.name)).toEqual(["Turn lid hinge", "Slide drawer"]);
    expect([friendlyLabel("spin_rr"), friendlyLabel("frontDoor"), friendlyLabel("small gear")]).toEqual(["spin rr", "front door", "small gear"]);
    expect(summarizeExcludedLabels(["M3×8 motor screw", "M3×8 motor screw", "M3×8 motor screw", "Elastic hammock", "M3×8 motor screw"])).toBe("M3×8 motor screw ×4, Elastic hammock");
  });

  it("defaults trials without an explicit spawnPose to the scene's default spawn pose so overlap depths match", () => {
    const base = block("base", [40, 40, 20], [0, 0, 10], 100, { fixed: true });
    // At CAD rest: overlaps base top (z=20) by 4 mm (z=16..36). At default pose (+2 mm Z): overlaps by 2 mm.
    const top = block("top", [20, 20, 20], [0, 0, 26], 40);
    const sc = scene([base, top], {
      spawnPoses: [{ id: "seated", name: "Seated", default: true, poses: { top: { offsetMm: [0, 0, 2], rotDeg: [0, 0, 0] } } }],
    });
    const sim = createPhysicsSim(mj, sc);
    try {
      expect(sim.posePenetrations.cad![0]!.penetrationMm).toBeCloseTo(4, 1);
      expect(sim.initialPenetrations[0]!.penetrationMm).toBeCloseTo(2, 1);

      const defaultRep = sim.runTrial(trial("bump", "top", { forceN: 0.5 }));
      expect(defaultRep.initialPenetrations).toEqual(sim.initialPenetrations);
      expect(defaultRep.notes.join(" ")).toContain(`${sim.initialPenetrations[0]!.penetrationMm} mm`);

      const cadRep = sim.runTrial(trial("bump", "top", { forceN: 0.5, spawnPose: "cad" }));
      expect(cadRep.initialPenetrations).toEqual(sim.posePenetrations.cad);
      expect(cadRep.notes.join(" ")).toContain(`${sim.posePenetrations.cad![0]!.penetrationMm} mm`);
    } finally {
      sim.close();
    }
  });
});

it("says of the things in a scene only what they are there for: held, beside the part, or a fixed one, of which nothing", () => {
  const thing = (label: string, over: Partial<DeclaredProp> = {}): DeclaredProp => ({ id: label, label, kind: "box", pos: [0, 0, 0], eulerDeg: [0, 0, 0], size: [10, 10, 10], massG: 5, color: "#fff", fixed: false, friction: null, ...over });
  const shows = (...props: DeclaredProp[]) => whatItShows({ ...car(), props }).split(". ")[0];
  const [a, b] = [thing("Block A", { standing: true }), thing("Block B", { standing: true })];
  expect(shows()).toBe("How it moves when it is handled");
  expect(shows(a, b)).toBe("How it moves in use, with 2 things beside it");
  expect(shows(thing("Phone"))).toBe("How it moves in use, with the phone");
  expect(shows(thing("Phone"), a, thing("Post", { fixed: true }))).toBe("How it moves in use, with the phone and the block a beside it");
});

describe("live actions, carry, marks, effort, rest and impact sound", () => {
  const using = <T>(sc: CompiledPhysicsScene, use: (sim: ReturnType<typeof createPhysicsSim>) => T): T => {
    const sim = createPhysicsSim(mj, sc);
    try {
      return use(sim);
    } finally {
      sim.close();
    }
  };
  const middle = (sim: ReturnType<typeof createPhysicsSim>, sc: CompiledPhysicsScene, id: string): Vec3 => {
    const b = sc.mjBodyIds.indexOf(id) + 1;
    return [0, 1, 2].map((k) => sim.data.xipos[b * 3 + k]! * 1000) as Vec3;
  };
  const apart = (a: readonly number[], b: readonly number[]) => Math.hypot(...a.map((v, k) => v - b[k]!));
  const station = () => {
    const deck = pieces("station", [[[300, 160, 30], [0, 0, 15]], [[20, 60, 30], [-45, 20, 45]], [[20, 60, 30], [45, 20, 45]]], 2200, { boxMm: [-150, -80, 0, 150, 80, 60] });
    const filter = pieces("portafilter", [[[69.6, 56, 30], [0, 20, 45]], [[24, 130, 24], [0, -73, 45]]], 600, { com: [0, -5, 45], restPos: [0, -5, 45], boxMm: [-34.8, -138, 30, 34.8, 48, 60], diagInertiaGmm2: [1.6e6, 2.4e5, 1.8e6] });
    return scene([deck, filter]);
  };
  const truck = () =>
    scene([block("truck", [160, 60, 20], [60, 0, 30], 82), roller("rear", 40, 72, [20, 0, 20], 18, { parentId: "truck" }), roller("front", 40, 72, [120, 0, 20], 18, { parentId: "truck" }), pieces("lever", [[[8, 6, 60], [40, -45, 70]], [[16, 16, 16], [40, -47, 104]]], 30, { com: [40, -45, 80], restPos: [40, 0, 43], parentId: "truck", handle: [40, -47, 112], diagInertiaGmm2: [1.4e4, 1.4e4, 2e3] })], {
      joints: [joint("rear axle", "rear", "truck", [20, 0, 20]), joint("front axle", "front", "truck", [120, 0, 20]), joint("pivot", "lever", "truck", [40, 0, 43], { axis: [0, 1, 0], range: [0, 60], damping: 0.005 })],
    });
  const speaker = () => scene([block("speaker", [98, 85, 97], [0, 2.5, 48.5], 346)]);

  it("places marks at declared at= points, mug handles, and raycasted worked-out bump faces", () => {
    const sc = { ...station(), trials: [trial("lift", "portafilter", { dir: null, at: [0, -80, 45] })] };
    using(sc, (sim) => expect(sim.snapshot().marks.t!.map(Math.round)).toEqual([0, -80, 45]));

    const mug: DeclaredProp = { id: "prop_1", label: "Mug", look: "mug", kind: "cylinder", pos: [0, 0, 47.5], eulerDeg: [0, 0, 0], size: [41, 47.5], massG: 340, color: "#fff", fixed: false, friction: null, more: [[38, 0, 30], [54, 0, 0], [38, 0, -30]].map((pos, k) => ({ kind: "capsule" as const, pos: pos as Vec3, radius: 5, halfHeight: k === 1 ? 26 : 14, eulerDeg: (k === 1 ? [0, 0, 0] : [0, 90, 0]) as Vec3 })) };
    const mugSc = scene([block("mat", [200, 200, 4], [0, 0, -2], 100, { fixed: true })], { props: [mug], trials: [trial("lift", "prop_1", { dir: null })] });
    using(mugSc, (sim) => expect(apart(sim.snapshot().marks.t!, [54, 0, 47.5])).toBeLessThan(0.5));

    // Worked-out bump on an open frame hits the near side bar off-center and turns it.
    const frame = scene([pieces("frame", [[[200, 120, 8], [0, 0, 4]], [[8, 120, 60], [-96, 0, 38]], [[8, 40, 60], [96, 32, 38]], [[200, 120, 8], [0, 0, 104]], [[8, 40, 40], [96, 32, 88]]], 300, { com: [30, 0, 50], restPos: [30, 0, 50], boxMm: [-100, -60, 0, 100, 60, 108] })]);
    const bump = { ...workedOutTrials(frame).find((t) => t.action === "bump")!, target: "frame", dir: [-1, 0, 0] as Vec3, at: [100, 0, 75] as Vec3, forceN: 4 };
    using({ ...frame, trials: [bump] }, (sim) => {
      const m = sim.snapshot().marks[bump.id]!;
      expect(m[0]).toBeCloseTo(100, 0);
      expect(m[1]).toBeGreaterThan(12);
      sim.act(bump);
      sim.step(600);
      const q = sim.data.xquat;
      const turnedDeg = (Math.acos(Math.min(1, Math.abs(q[4]!))) * 360) / Math.PI;
      expect(turnedDeg).toBeGreaterThan(0.2);
    });
  });

  it("tracks follow.from anew for each action, steps identically across chunk sizes, and lets grab interrupt", () => {
    using(speaker(), (sim) => {
      const push = trial("push", "speaker", { dir: [0, 1, 0], forceN: 5 });
      const begun = () => (sim.act(push), sim.snapshot().follow!);
      const first = begun();
      expect(first.from).toEqual(first.at);
      const off = sim.step(400).follow!;
      expect(off.from).toEqual(first.from);
      expect(off.at[1]).toBeGreaterThan(off.from[1] + 20);
      const again = begun();
      expect(again.from).toEqual(again.at);
      expect(again.at[1]).toBeCloseTo(first.at[1], 1);
    });

    const low = scene([block("low", [40, 40, 20], [0, 0, 10], 50)]);
    const push = trial("push", "low", { forceN: 2, durationMs: 100 });
    const end = (by: number) =>
      using(low, (sim) => {
        sim.act(push);
        for (let ms = 0; ms < 2000; ms += by) sim.step(by);
        return middle(sim, low, "low");
      });
    for (const by of [4, 16, 40]) expect(apart(end(by), end(1))).toBeLessThan(1e-9);

    using(low, (sim) => {
      sim.act(trial("lift", "low", { dir: null, targetMm: 60 }));
      sim.step(300);
      expect(middle(sim, low, "low")[2]).toBeGreaterThan(12);
      expect(sim.grab("low", [0, 0, 20])).toBe(true);
      expect(sim.snapshot().doing).toBeNull();
      expect(sim.reset().doing).toBeNull();
    });
  });

  it("lifts smoothly by targetMm, reports weight as peakEffort, respects maxForceN, and pulls within forceN", () => {
    const sc = station();
    const lift = trial("lift", "portafilter", { dir: null, targetMm: 110, speed: 120, at: [0, -80, 45] });
    using(sc, (sim) => {
      expect(sim.act(lift)).toBeNull();
      const from = middle(sim, sc, "portafilter");
      const stood = middle(sim, sc, "station");
      let top = from[2];
      let peakStepMm = 0;
      let prev = from;
      for (let ms = 0; ms < 8000 && sim.snapshot().doing; ms++) {
        sim.step(1);
        const cur = middle(sim, sc, "portafilter");
        top = Math.max(top, cur[2]);
        peakStepMm = Math.max(peakStepMm, apart(cur, prev));
        prev = cur;
      }
      expect(top - from[2]).toBeCloseTo(110, 0);
      expect(peakStepMm).toBeLessThan(0.13);
      expect(apart(middle(sim, sc, "portafilter"), from)).toBeLessThan(0.3);
      expect(apart(middle(sim, sc, "station"), stood)).toBeLessThan(0.05);
    });

    const { report, stays } = using(sc, (sim) => ({
      report: sim.runTrial(trial("lift", "portafilter", { dir: null, targetMm: 60 })),
      stays: sim.runTrial(trial("lift", "portafilter", { dir: null, targetMm: 60, maxForceN: 5 })),
    }));
    expect(report.maxDisplacementMm).toBeCloseTo(60, 0);
    expect(report.peakEffort! / (0.6 * G)).toBeGreaterThan(1);
    expect(report.peakEffort! / (0.6 * G)).toBeLessThan(1.2);
    expect(report.finalDropMm).toBeLessThan(0.3);
    expect(report.said).toBe(`Comes up 60 mm and is put back. It takes ${report.peakEffort!.toFixed(1)} N to hold.`);
    expect(stays.maxDisplacementMm).toBeLessThan(1);
    expect(stays.said).toContain("does not come up");

    // Pull with 0.7 N (below 0.98 N friction) stays put; 2 N pulls it > 25 mm.
    const low = scene([block("low", [40, 40, 20], [0, 0, 10], 200)]);
    expect(played(low, trial("pull", "low", { forceN: 0.7 })).report.maxDisplacementMm).toBeLessThan(0.5);
    expect(played(low, trial("pull", "low", { forceN: 2 })).report.maxDisplacementMm).toBeGreaterThan(25);
  });

  it("drives a lever smoothly, keeps slight off-center slides straight while turning far off-center ones, and reads lever effort in N", () => {
    const drive = trial("drive", "pivot", { dir: null, targetDeg: 60, speed: 70, maxTorqueNm: 1.5, at: [40, -47, 104], runMs: 2200 });
    const push = { ...trial("push", "truck", { forceN: 1.5, durationMs: 500, at: [-20, 0, 30] }), id: "push" };
    const sc = { ...truck(), trials: [drive, push], readouts: [{ id: "r", label: "Pull on the lever", measure: "effort" as const, of: "pivot" }] };
    using(sc, (sim) => {
      sim.act(drive);
      const qs: number[] = [];
      const efforts: number[] = [];
      for (let ms = 0; ms < 2200; ms++) {
        const snap = sim.step(1);
        qs.push(snap.joints.find((j) => j.id === "pivot")!.value);
        efforts.push(snap.readings[0]!.value!);
        expect(snap.readings[0]!.unit).toBe("N");
      }
      const speeds = qs.slice(0, -21).map((q, i) => ((qs[i + 20]! - q) / 20) * 1000);
      expect(Math.max(...speeds)).toBeGreaterThan(55);
      expect(Math.max(...speeds)).toBeLessThan(85);
      expect(speeds[30]!).toBeLessThan(35);
      expect(qs.filter((q) => q > 59).length).toBeGreaterThan(400);
      expect(Math.max(...efforts)).toBeGreaterThan(0.05);
      expect(Math.max(...efforts)).toBeLessThan(1);

      // Pushing the truck reads 0 effort on the lever.
      sim.act(push);
      for (let i = 0; i < 30; i++) expect(sim.step(20).readings[0]!.value).toBe(0);
    });

    const turned = (x: number) => {
      const st = scene([block("station", [336, 168, 60], [0, 0, 30], 2200)]);
      return using(st, (sim) => {
        sim.act(trial("slide", "station", { dir: [0, 1, 0], targetMm: 80, speed: 80, maxForceN: 60, at: [x, -84, 6] }));
        while (sim.snapshot().doing) sim.step(10);
        const m = sim.data.xmat;
        return Math.abs(Math.atan2(m[9 + 3]!, m[9]!)) * (180 / Math.PI);
      });
    };
    expect(turned(20)).toBeLessThan(1);
    expect(turned(140)).toBeGreaterThan(5);

    // Upward slide is refused in favor of lift.
    const upward = played(speaker(), trial("slide", "speaker", { dir: [0, 0, 1], targetMm: 60 })).report;
    expect(upward.passed).toBe(false);
    expect(upward.notes.join()).toContain('"lift"');
  });

  it("settles a rocking scene with rest(), flags placed only when moved, keeps chosen start pose, and detects impact taps", () => {
    const rocking = scene([roller("hilt", 30, 200, [0, 0, 15.4], 300, { com: [0.5, 0, 12], restPos: [0.5, 0, 12] })]);
    using(rocking, (sim) => {
      const first = sim.rest();
      expect(first.still).toBe(true);
      const at = middle(sim, rocking, "hilt");
      sim.step(1000);
      expect(apart(middle(sim, rocking, "hilt"), at)).toBeLessThan(0.05);
      expect(sim.rest("cad").placed).toBe(false);
      sim.act(trial("lift", "hilt", { dir: null, targetMm: 40 }));
      sim.step(400);
      expect([sim.rest().placed, sim.step(1).placed]).toEqual([true, false]);
      expect(sim.rest().placed).toBe(false);
    });

    // Falling ball does not settle within SETTLES.mm and opens at its start pose.
    const falling = scene([block("slope", [200, 100, 10], [0, 0, 5], 1000, { fixed: true }), roller("ball", 20, 40, [0, 0, 80], 30)]);
    using(falling, (sim) => {
      expect(sim.rest().still).toBe(false);
      expect(middle(sim, falling, "ball")[2]).toBeCloseTo(80, 3);
    });

    // Spawn pose chosen by rest(poseId) persists across subsequent actions and restarts.
    const poses = scene([block("low", [40, 40, 20], [0, 0, 10], 100)], {
      spawnPoses: [{ id: "shifted", name: "Shifted", default: false, poses: { low: { offsetMm: [60, 0, 0], rotDeg: [0, 0, 0] } } }],
    });
    using(poses, (sim) => {
      expect(sim.rest("shifted").activePoseId).toBe("shifted");
      // What is held began where its pose put it, not where it is drawn.
      expect(sim.holdBody("low", 0)).toBe(true);
      sim.moveGrab([90, 0, 40]);
      expect(sim.step(300).grabLine!.startMove.map(Math.round)).toEqual([1, 0, 0, 60, 0, 1, 0, 0, 0, 0, 1, 0]);
      sim.act(trial("bump", "low", { forceN: 2, spawnPose: "cad" }));
      expect(sim.rest().activePoseId).toBe("shifted");
    });

    // Drop and bump trigger impact taps; sliding across the floor does not rattle as impacts.
    const taps = (sc: CompiledPhysicsScene, t: DeclaredTrial) =>
      using(sc, (sim) => {
        const weight = (sc.bodies.reduce((sum, b) => sum + b.massG, 0) / 1000) * G;
        sim.act(t);
        const at: number[] = [];
        for (let ms = 0; ms < 5000 && sim.snapshot().doing; ms++) {
          const snap = sim.step(1);
          if (snap.hitN > weight * 0.4 && ms - (at.at(-1) ?? -Infinity) > 90) at.push(ms);
        }
        return at.length;
      });
    expect(taps(speaker(), trial("drop", "speaker", { targetMm: 40 }))).toBeGreaterThan(0);
    expect(taps(speaker(), trial("bump", "speaker", { dir: [1, 0, 0], forceN: 14, durationMs: 40, at: [-49, 0, 90] }))).toBeGreaterThan(0);
    expect(taps(station(), trial("slide", "station", { dir: [0, 1, 0], targetMm: 200, speed: 120, maxForceN: 60, at: [0, -80, 6] }))).toBeLessThan(2);
  });
});

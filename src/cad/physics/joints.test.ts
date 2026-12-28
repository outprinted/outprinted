import loadMujoco, { type MainModule } from "@mujoco/mujoco";
import { beforeAll, expect, it } from "vitest";
import { getSession, mutateCode } from "../../document/session";
import { block, G, joint, roller, scene, trial } from "./blocks.testing";
import { compilePhysicsScene } from "./compile";
import { createPhysicsSim } from "./sim";
import type { CompiledPhysicsScene, DeclaredJoint, DeclaredTrial } from "./types";

/** What a joint rubs with, and how external joint forces pull on an unsteadied base. */

let mj: MainModule;
beforeAll(async () => {
  mj = await loadMujoco();
});

/** Plays `t` as it is watched: how far what it all hangs from went along x at its furthest, and in the end, mm. */
function watched(sc: CompiledPhysicsScene, t: DeclaredTrial) {
  const sim = createPhysicsSim(mj, sc);
  try {
    expect(sim.act(t)).toBeNull();
    const at = () => sim.snapshot().bodies[0]!.posMm[0];
    const from = at();
    let [held, turned] = [0, 0];
    for (let snap = sim.snapshot(), k = 0; snap.doing && k < 900; k++) {
      snap = sim.step(10);
      if (Math.abs(at() - from) > Math.abs(held)) held = at() - from;
      for (const j of snap.joints) if (j.id === t.target) turned = Math.max(turned, Math.abs(j.value));
    }
    return { held, ends: at() - from, turned };
  } finally {
    sim.close();
  }
}

/** A 60 g hull on two pairs of 30 mm wheels, 8 g each, that turn on a pin as `pin` says; with a 60 mm lever up from it, which stays where it is put or is as `lever` says. */
const cart = (pin: DeclaredJoint["pin"], massG = 60, lever: Partial<DeclaredJoint> = { range: [0, 60], damping: 0.002, frictionloss: 0.01 }) =>
  scene([block("hull", [100, 40, 20], [0, 0, 25], massG), roller("front", 30, 60, [35, 0, 15], 8, { parentId: "hull" }), roller("rear", 30, 60, [-35, 0, 15], 8, { parentId: "hull" }), block("lever", [6, 6, 60], [0, 0, 70], 10, { parentId: "hull", restPos: [0, 0, 40] })], {
    joints: [joint("front_axle", "front", "hull", [35, 0, 15], { pin }), joint("rear_axle", "rear", "hull", [-35, 0, 15], { pin }), joint("pivot", "lever", "hull", [0, 0, 40], lever)],
  });

it("lets what rolls stop by itself, as far on as the friction in its axles says, whatever it weighs", { timeout: 30_000 }, () => {
  const [mu, radiusMm, forceN, ms] = [0.25, 3, 0.4, 200];
  for (const massG of [60, 240]) {
    const kg = (massG + 26) / 1000;
    // The wheels turn as they go: 8 g each, solid, are 12 to get going. The axles carry all but them.
    const goes = kg + (2 * 0.008) / 2;
    const drag = (mu * radiusMm * (kg - 0.016) * G) / 15;
    const push = forceN * (massG / 60);
    const v = ((push - drag) * ms) / 1000 / goes;
    const far = ((v * ms) / 2000 + (goes * v * v) / (2 * drag)) * 1000;
    const { ends } = watched(cart({ radiusMm, friction: mu }, massG), trial("push", "hull", { forceN: push, durationMs: ms, runMs: 4000 }));
    expect(ends / far).toBeGreaterThan(0.9);
    expect(ends / far).toBeLessThan(1.1);
  }
  // On nothing it goes on until it is no longer watched.
  expect((watched(cart(undefined), trial("push", "hull", { forceN: 0.4, durationMs: ms, runMs: 4000 }))).ends).toBeGreaterThan(2000);
});

it("stands on a slope as steep as its axles rub, and rolls off on a steeper one", { timeout: 30_000 }, () => {
  const pin = { radiusMm: 3, friction: 0.25 };
  const sim = createPhysicsSim(mj, cart(pin));
  try {
    // atan(0.25 * 3 / 15) is 2.9 degrees, and a little more as the wheels weigh nothing on their own axles.
    const rolls = (targetDeg: number) => sim.runTrial(trial("tilt", "hull", { targetDeg, runMs: 2500 })).maxDisplacementMm;
    expect(rolls(2)).toBeLessThan(1);
    expect(rolls(5)).toBeGreaterThan(50);
  } finally {
    sim.close();
  }
});

it("draws along what a lever is on unless steady= holds the base in place", { timeout: 30_000 }, () => {
  const pull = trial("drive", "pivot", { targetDeg: 45, maxTorqueNm: 0.5, at: [0, 0, 98], runMs: 1500 });
  const sc = cart({ radiusMm: 3, friction: 0.25 });
  const drawn = watched(sc, pull);
  // The lever goes over towards +x, with 0.02 N·m at 58 mm: 0.3 N, and the axles hold 0.06.
  expect(drawn.held).toBeGreaterThan(20);
  const steadied = watched(sc, { ...pull, steady: "hull" });
  expect(steadied.turned).toBeCloseTo(45, 0);
  expect(Math.abs(steadied.held)).toBeLessThan(0.5);
  // And that is said to whoever writes the action, and only where it does.
  const sim = createPhysicsSim(mj, sc);
  const notes = (over: Partial<DeclaredTrial>) => sim.runTrial({ ...pull, ...over }).notes.join();
  expect(notes({})).toMatch(/^"hull" comes along, \d+ mm: pass steady= to hold it in place$/);
  expect(notes({ steady: "hull" })).toBe("");
  sim.close();
  // Nor told to do what it does already, where that is not enough: a lever that is stuck, and pulled at by 100 N.
  const stuck = createPhysicsSim(mj, cart({ radiusMm: 3, friction: 0.25 }, 20, { frictionloss: 20 }));
  expect(stuck.runTrial({ ...pull, steady: "hull", maxTorqueNm: 6 }).notes.join()).toMatch(/"hull" comes along, \d+ mm: this takes more than the 40 N and 1.6 N·m that steady= holds it by$/);
  stuck.close();
  // Let go of, it rolls as freely as before.
  expect((watched(sc, trial("push", "hull", { forceN: 0.4 }))).ends).toBeGreaterThan(30);
});

it("steadies what the lever is on until all is at rest, not only while the drive is active", { timeout: 30_000 }, () => {
  // A lever on a loose pivot, let go of at 30 degrees, falls on to its stop and shoves the cart along.
  const sc = cart({ radiusMm: 1, friction: 0.05 }, 20, { range: [0, 80], damping: 0, frictionloss: 0 });
  const pull = trial("drive", "pivot", { targetDeg: 30, maxTorqueNm: 0.5, at: [0, 0, 98], runMs: 1500 });
  const { turned, ends } = watched(sc, { ...pull, steady: "hull" });
  expect(turned).toBeGreaterThan(75);
  expect(Math.abs(ends)).toBeLessThan(0.5);
});

it("turns a knob between the fingers without pushing what it is on aside", { timeout: 30_000 }, () => {
  const sc = scene([block("case", [60, 60, 30], [0, 0, 15], 40), block("knob", [16, 16, 10], [15, 0, 36], 4, { parentId: "case", restPos: [15, 0, 31] })], { joints: [joint("dial", "knob", "case", [15, 0, 31], { axis: [0, 0, 1], damping: 0.0005 })] });
  const { held, turned } = watched(sc, trial("drive", "dial", { targetDeg: 90, maxTorqueNm: 0.05, runMs: 1500 }));
  expect(turned).toBeCloseTo(90, 0);
  expect(Math.abs(held)).toBeLessThan(0.3);
});

it("says what is wrong with what is steadied",  () => {
  const sim = createPhysicsSim(mj, cart(undefined));
  try {
    const pull = trial("drive", "pivot", { targetDeg: 45 });
    expect(sim.act({ ...pull, steady: "table" })).toMatch(/"table" is no body/);
    expect(sim.act({ ...pull, steady: "lever" })).toMatch(/moves "lever" and cannot steady it/);
    expect(sim.runTrial({ ...pull, steadyError: "What is steadied, 'cab', is in no rigid_body() that is shown" }).passed).toBe(false);
  } finally {
    sim.close();
  }
});

const PINS = `from build123d import *
from ocp_vscode import show

def across(x, r, long, z=20, y=0):
    return Pos(x, y, z) * Rot(90, 0, 0) * Cylinder(r, long)

# A chassis with a round arch over each wheel, holes for the axles, a block the lid turns in and a post for the arm.
chassis = Pos(0, 0, 30) * Box(200, 30, 30) - across(-70, 21, 100) - across(70, 21, 100) + Pos(-70, 0, 22) * Box(16, 10, 30) + Pos(70, 0, 22) * Box(16, 10, 30)
chassis -= across(-70, 3.2, 100) + across(70, 4.2, 100)
chassis.label = "chassis"
cab = Pos(60, 0, 60) * Box(30, 30, 30)
cab.label = "cab"
printed = [across(-70, 3, 50), *(across(-70, 20, 8, y=y) - across(-70, 3.1, 60) for y in (-20, 20))]
for p, name in zip(printed, ("axle", "wheel a", "wheel b")):
    p.label = name
balls = across(70, 11, 7, y=20) - across(70, 4, 60)
balls.label = "608 ball bearing"
tyre = across(70, 20, 7, y=20) - across(70, 11, 60)
tyre.label = "wheel c"
stub = across(70, 4, 50)
stub.label = "stub"
flap = Pos(-40, 0, 47) * Box(30, 28, 3)
flap.label = "flap"
crank = Pos(0, -20, 40) * Rot(90, 0, 0) * Cylinder(8, 6) - across(0, 2.6, 60, z=40)
crank.label = "crank"
nub = across(0, 2.5, 20, z=40, y=-20)
nub.label = "nub"

truck = rigid_body([chassis, cab, stub, nub], label="truck")
rear = rigid_body(printed, label="rear")
front = rigid_body([balls, tyre], label="front")
lid = rigid_body(flap, label="lid")
arm = rigid_body(crank, label="arm")
joint(rear, parent=truck, axis=(0, 1, 0), anchor=(-70, 0, 20), label="rear")
joint(front, parent=truck, axis=(0, 1, 0), anchor=(70, 20, 20), label="front")
joint(lid, parent=truck, axis=(0, 1, 0), anchor=(-55, 0, 47), label="lid")
joint(arm, parent=truck, axis=(0, 1, 0), anchor=(0, 0, 40), frictionloss=0, label="arm")
trial("Turn the crank", action="drive", target=arm, target_deg=30, steady=cab)
trial("Turn it", action="drive", target=arm, target_deg=30, steady=truck)
trial("Turn it so", action="drive", target=arm, target_deg=30, steady=Box(1, 1, 1))
show(Compound(children=[chassis, cab, *printed, balls, tyre, stub, flap, crank, nub]))
`;

it("finds the pin each hinge turns on in the parts as they are built, and the steadied body", { timeout: 60_000 }, async () => {
  const doc = await getSession(`phys-pins-${Date.now()}`);
  const built = await mutateCode(doc, () => PINS, "a truck on pins");
  expect(built.ok, built.ok ? "" : built.error).toBe(true);
  const sc = await compilePhysicsScene(doc);
  expect(Object.fromEntries(sc.joints.map((j) => [j.label, j.pin ?? null]))).toEqual({
    // Its axle in its hole, and not the wheel in the arch over it.
    rear: { radiusMm: 3, friction: 0.25 },
    front: { radiusMm: 4, friction: 0.002 },
    // Nothing round there, and none asked for.
    lid: null,
    arm: null,
  });
  const truck = sc.bodies.find((b) => b.label === "truck")!.id;
  expect(sc.trials.map((t) => t.steady)).toEqual([truck, truck, null]);
  expect(sc.trials[2]!.steadyError).toMatch(/is in no rigid_body/);
});

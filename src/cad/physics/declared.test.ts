import { expect, it } from "vitest";
import { getSession, mutateCode } from "../../document/session";
import { compilePhysicsScene } from "./compile";
import { runHeadlessTrials } from "./nodeRunner";

/** What a program declares of its actions and numbers, through its build and to the solver. */

const LID_BOX = `from build123d import *
from ocp_vscode import show

box = Pos(0, 0, 15) * Box(60, 40, 30)
box.label = "box"
lid = Pos(0, 0, 32) * Box(60, 40, 3)
lid.label = "lid"
b = rigid_body(box, friction=0.5)
l = rigid_body(lid)
hinge = joint(l, parent=b, axis=(1, 0, 0), anchor=(0, 20, 32), range=(-100, 0), damping=0.0005, label="Lid")
trial("Open the lid", action="drive", target=hinge, target_deg=-90, speed=180, slider=("How far", 0, 100), at=(0, -20, 33), run_ms=1200)
trial("Tilt the table", action="tilt", target=b, target_deg=20, dir=(1, 0, 0), slider="Tilt angle", at=lid)
readout("Lid open", of=hinge, measure="joint")
readout("Slope", of="surface", measure="tilt")
readout("Lid turns", of=lid, measure="turns")
show(Compound(children=[box, lid]))
`;

it("takes a slider, a place, and the numbers from the program to the solver", { timeout: 60_000 }, async () => {
  const doc = await getSession(`phys-declared-${Date.now()}`);
  const built = await mutateCode(doc, () => LID_BOX, "a box with a lid");
  expect(built.ok, built.ok ? "" : built.error).toBe(true);
  const scene = await compilePhysicsScene(doc);
  const [box, lid] = scene.bodies.map((b) => b.id);
  expect(scene.trials.map(({ name, slider, at, workedOut }) => ({ name, slider, at, workedOut: !!workedOut }))).toEqual([
    { name: "Open the lid", slider: { label: "How far", min: 0, max: 100 }, at: [0, -20, 33], workedOut: false },
    // A slider that is only named goes to twice what the program sets.
    { name: "Tilt the table", slider: { label: "Tilt angle", min: 0, max: 40 }, at: lid, workedOut: false },
  ]);
  expect(scene.readouts.map((r) => [r.label, r.measure, r.of])).toEqual([
    ["Lid open", "joint", scene.joints[0]!.id],
    ["Slope", "tilt", "surface"],
    ["Lid turns", "turns", lid],
  ]);
  expect(scene.trials[1]!.target).toBe(box);
  const [opened, tilted] = await runHeadlessTrials(scene);
  // The hinge turns to -90 of its own axis, which is said as the 90 degrees the lid opens.
  expect(opened!.jointMin).toBeCloseTo(-90, -0.5);
  expect(opened!.said).toMatch(/^Lid goes to (89|90|91)°/);
  // 20 degrees is under atan(0.5), so it neither slides nor tips.
  expect(tilted!.said).toBe("Stays put up to 20°.");
});

const JUG = (more: string) => `from build123d import *
from ocp_vscode import show

cup = Pos(0, 0, 40) * (Cylinder(35, 80) - Pos(0, 0, 3) * Cylinder(32, 80))
cup.label = "cup"
grip = Pos(0, -60, 40) * Rot(90, 0, 0) * Cylinder(8, 60)
grip.label = "grip"
tray = Pos(0, 0, -3) * Box(200, 260, 6)
tray.label = "tray"
knob = Pos(80, -100, 6) * Cylinder(8, 12)
knob.label = "knob"
jug = rigid_body([cup, grip], label="jug")
stand = rigid_body([tray, knob], label="stand")
trial("Lift it", action="lift", target=jug, target_mm=90, at=grip, slider=("How high", 20, 150), expect={"min_displacement_mm": 80})
trial("Press the knob", action="press", target=stand, force_n=20, at=knob, dir=(0, 0, -1))
trial("Knock the tray", action="bump", target=stand, force_n=2, dir=(0, 1, 0), at=jug)
${more}
show(Compound(children=[cup, grip, tray, knob]))
`;

it("applies the action at the piece the program names, whatever body that is part of", { timeout: 60_000 }, async () => {
  const doc = await getSession(`phys-named-${Date.now()}`);
  const built = await mutateCode(doc, () => JUG(""), "a jug on a tray");
  expect(built.ok, built.ok ? "" : built.error).toBe(true);
  const scene = await compilePhysicsScene(doc);
  const [jug, stand] = scene.bodies.map((b) => b.id);
  expect(scene.trials.map(({ at, atOf, target }) => ({ at: Array.isArray(at) ? at.map((v) => Math.round(v) + 0) : at, atOf, target }))).toEqual([
    // The middle of the grip, not of the jug.
    { at: [0, -60, 40], atOf: jug, target: jug },
    { at: [80, -100, 6], atOf: stand, target: stand },
    // All of another body is that body: the action uses its surface.
    { at: jug, atOf: undefined, target: stand },
  ]);
  const [lifted, pressed] = await runHeadlessTrials(scene);
  expect(lifted!.passed).toBe(true);
  expect(lifted!.said).toMatch(/^Comes up (89|90) mm and is put back/);
  expect(pressed!.maxDisplacementMm).toBeLessThan(1);
});

it("warns when at= is in no body of the scene", { timeout: 60_000 }, async () => {
  const doc = await getSession(`phys-nowhere-${Date.now()}`);
  const built = await mutateCode(doc, () => JUG('trial("Tap it", action="bump", target=jug, force_n=1, dir=(0, 1, 0), at=Box(1, 1, 1))'), "a jug on a tray");
  expect(built.ok, built.ok ? "" : built.error).toBe(true);
  const scene = await compilePhysicsScene(doc);
  expect(scene.trials[3]).toMatchObject({ at: null });
  expect(scene.warnings.join()).toContain("trial('Tap it'): at=");
});

it("stands a sculpted part on the floor by its real box, and says nothing of holding what only stands beside it", { timeout: 60_000 }, async () => {
  const doc = await getSession(`phys-sculpted-${Date.now()}`);
  const ribs = [[-50, 20, 11], [-14, 34, 27], [35, 30, 16], [54, 18, 10]].map(([x, w, h]) => `Plane.YZ.offset(${x}) * Pos(0, ${h! / 2}) * RectangleRounded(${w}, ${h}, 4)`);
  const program = (box: string) => `from build123d import *
from ocp_vscode import show

hull = loft([${ribs.join(", ")}])
hull.label = "hull"
b = rigid_body(hull, collision="convex")
prop("box", pos=${box}, size=(5, 5, 5), mass_g=5)
trial("Knock it", action="bump", target=b, force_n=0.4, dir=(0, 1, 0), run_ms=600)
show(hull)
`;
  const built = await mutateCode(doc, () => program("(0, -80, 5)"), "a hull and a block beside it");
  expect(built.ok, built.ok ? "" : built.error).toBe(true);
  const scene = await compilePhysicsScene(doc);
  // A spline's loose box reaches centimeters past it, and the floor under that is one the hull falls to.
  expect(scene.floorZ).toBeCloseTo(0, 0);
  const [beside] = await runHeadlessTrials(scene);
  expect(beside!.finalDropMm).toBeLessThan(1);
  expect([beside!.totalProps, beside!.said]).toEqual([0, expect.not.stringContaining("Holds")]);

  await mutateCode(doc, () => program("(-14, 0, 32.2)"), "the block on it");
  const [on] = await runHeadlessTrials(await compilePhysicsScene(doc));
  expect(on!.said).toMatch(/Holds [01] of 1\.$/);
});

it("tries as one what is screwed together, where nothing is said of it, and leaves a lid that is laid on free", { timeout: 60_000 }, async () => {
  const doc = await getSession(`phys-thread-${Date.now()}`);
  const jar = `from build123d import *
from ocp_vscode import show

jar = Cylinder(17, 26) - Pos(0, 0, 2) * Cylinder(14, 26)
lid = Pos(0, 0, 10) * (Cylinder(24, 20) - Pos(0, 0, -2) * Cylinder(18.6, 20))
`;
  const bodies = async (program: string) => {
    const built = await mutateCode(doc, () => program, "a jar and its lid");
    expect(built.ok, built.ok ? "" : built.error).toBe(true);
    return (await compilePhysicsScene(doc)).bodies.map((b) => b.label);
  };
  // Ridges on the one between ridges on the other, with 0.3 mm to spare: rings, which overlap as threads do.
  const ridges = `jar += [Pos(0, 0, z) * (Cylinder(18.3, 1.2) - Cylinder(16, 1.2)) for z in (3, 7, 11)]
lid += [Pos(0, 0, z) * (Cylinder(19, 1.2) - Cylinder(17.3, 1.2)) for z in (5, 9)]
`;
  const shown = `jar.label = "jar"
lid.label = "lid"
show(Compound(children=[jar, lid]))
`;
  expect(await bodies(jar + ridges + shown)).toEqual(["jar and lid"]);
  expect(await bodies(jar + shown)).toEqual(["jar", "lid"]);
});

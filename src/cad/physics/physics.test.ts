import loadMujoco, { type MainModule } from "@mujoco/mujoco";
import { describe, expect, it } from "vitest";
import { OK } from "../../commands/commands";
import { deleteDocument, getSession, mutateCode } from "../../document/session";
import { cannotRender } from "../../engine/build/runner";
import { CHECK_PHYSICS } from "../checks/physics";
import { compilePhysicsScene } from "./compile";
import { checkInitialPenetrations, runHeadlessTrials } from "./nodeRunner";
import { PHYSICS_ROUTE } from "./routes";
import { createPhysicsSim } from "./sim";

let mjPromise: Promise<MainModule> | null = null;
function getNodeMujoco(): Promise<MainModule> {
  if (!mjPromise) mjPromise = loadMujoco();
  return mjPromise;
}

/**
 * End-to-end MuJoCo 4.2 physics verification:
 * 1. Fluted pencil cup (hollow CoACD bore + 3 free pencils + 0.6 N recover vs 0.9 N tip-over + cache hit).
 * 2. Articulated mechanism (15 g hinged handle lifting a 600 g case via mj_jac + subtree mass,
 *    sprung button return, rotary knob stops, and parent-child initial penetration detection).
 * 3. Fidelio X2HR bevel desk mount (fixed desk + J-hook cradle + 380 g free X2HR headphones settling & retention).
 */

const PENCIL_CUP_CODE = `from math import cos, sin, tau
from build123d import *
from ocp_vscode import show

height = 84
bore = 51
wall = 3.0
floor_mm = 5.0
flutes = 32
R = bore / 2 + wall
RELIEF = 1.75

def pt(a, r):
    return (r * cos(tau * a / flutes), r * sin(tau * a / flutes))

with BuildPart() as holder:
    with BuildSketch():
        with BuildLine():
            for k in range(flutes):
                ThreePointArc(pt(k, R), pt(k + 0.5, R + RELIEF), pt(k + 1, R))
        make_face()
    extrude(amount=height)
    with Locations((0, 0, floor_mm)):
        Cylinder(bore / 2, height, align=(Align.CENTER, Align.CENTER, Align.MIN), mode=Mode.SUBTRACT)

cup = holder.part
cup.label = "Fluted pencil cup"
cup.color = Color("#126A63")

cup_body = rigid_body(cup, mass_g=80, friction=0.5, collision="coacd", label="Pencil cup")
# Three 6 g pencils fanned cleanly apart above the hollow bore (zero initial overlap).
prop("capsule", pos=(12, 0, height + 86), rot=(0, 5, 0), size=(3.8, 76), mass_g=6, color="#e95b29", friction=0.42, label="Orange pencil")
prop("capsule", pos=(-10, 11, height + 94), rot=(-5, -4, 0), size=(3.8, 82), mass_g=6, color="#1952ab", friction=0.42, label="Blue pencil")
prop("capsule", pos=(-9, -11, height + 88), rot=(5, -4, 0), size=(3.8, 72), mass_g=6, color="#fab728", friction=0.42, label="Yellow pencil")

trial("Nudge 0.60 N", action="push", target=cup_body, force_n=0.60, dir=(1, 0, 0), at=(0, 0, 79), duration_ms=70, settle_ms=1100, run_ms=1600, expect={"max_tilt_deg": 35, "retained_count": 3})
trial("Tip 0.90 N", action="push", target=cup_body, force_n=0.90, dir=(1, 0, 0), at=(0, 0, 79), duration_ms=70, settle_ms=1100, run_ms=1800, expect={"min_tilt_deg": 45})

show(cup)
`;

const MECHANISM_CODE = `from build123d import *
from ocp_vscode import show

case_part = Pos(0, 0, 30) * Box(140, 50, 60)
case_part.label = "Speaker case"

# Hinged handle pivoted cleanly outside the case along X at z = 62 mm (zero overlap at rest).
handle_arm_l = Pos(-76, 0, 82) * Box(6, 10, 44)
handle_arm_r = Pos(76, 0, 82) * Box(6, 10, 44)
handle_bar = Pos(0, 0, 102) * Box(158, 10, 6)
handle_part = handle_arm_l + handle_arm_r + handle_bar
handle_part.label = "Carry handle"

# Sprung push button sitting cleanly above top face (z = 61..69 mm).
button_part = Pos(-30, 0, 65) * Cylinder(7, 8)
button_part.label = "Power button"

# Rotary volume knob sitting cleanly above top face (z = 61..73 mm).
knob_part = Pos(35, 0, 67) * Cylinder(14, 12)
knob_part.label = "Volume knob"

b_case = rigid_body(case_part, mass_g=600, label="Speaker case")
b_handle = rigid_body(handle_part, mass_g=15, label="Carry handle")
b_btn = rigid_body(button_part, mass_g=5, label="Power button")
b_knob = rigid_body(knob_part, mass_g=12, label="Volume knob")

joint(b_handle, kind="hinge", axis=(1, 0, 0), anchor=(0, 0, 62), parent=b_case, range=(-85, 85), damping=0.02, label="Handle pivot")
joint(b_btn, kind="slide", axis=(0, 0, -1), anchor=(-30, 0, 65), parent=b_case, range=(0, 4), damping=0.35, stiffness=180, springref=0, label="Button travel")
joint(b_knob, kind="hinge", axis=(0, 0, 1), anchor=(35, 0, 67), parent=b_case, range=(0, 270), damping=0.004, label="Volume dial")

trial("Press button", action="press", target=b_btn, force_n=1.8, duration_ms=180, settle_ms=300, run_ms=800, expect={"min_travel": 1.5, "returns_within": 0.4})
trial("Turn volume", action="turn", target=b_knob, torque_nm=0.05, duration_ms=250, settle_ms=300, run_ms=600, expect={"min_travel": 120})

show(Compound(children=[case_part, handle_part, button_part, knob_part], label="Portable speaker"))
`;

const OVERLAP_CASE_CODE = `from build123d import *
from ocp_vscode import show

base = Pos(0, 0, 15) * Box(60, 40, 30)
base.label = "Base"
# Deliberate 2 mm overlap into base (z = 28..38 vs base top z = 30).
lid = Pos(0, 0, 33) * Box(60, 40, 10)
lid.label = "Lid"

b_base = rigid_body(base, mass_g=100, label="Base")
b_lid = rigid_body(lid, mass_g=30, label="Lid")
joint(b_lid, kind="hinge", axis=(1, 0, 0), anchor=(0, 20, 30), parent=b_base, range=(0, 110), collide_parent=True, label="Lid hinge")
show(Compound(children=[base, lid], label="Overlapping box"))
`;

const HEADPHONE_HOOK_CODE = (cradleWidthMm: number) => `from build123d import *
from ocp_vscode import show

# Fixed desk slab at z = 0..28, X = 0..130, Y = -75..75.
desk = Pos(65, 0, 14) * Box(130, 150, 28)
desk.label = "Bamboo desk"
desk.bought = "after"
desk.have = True

# Under-desk J-hook headphone cradle bolted flush to desk underside.
# Exact rigid opening between desk edge (X = 0) and outer lip inner wall (X = -${cradleWidthMm}) is ${cradleWidthMm} mm.
cw = ${cradleWidthMm}
pad = Pos(22, 0, -3) * Box(44, 42, 6)
arm = Pos(-(cw + 6) / 2, 0, -9) * Box(cw + 6, 42, 6)
lip = Pos(-(cw + 3), 0, 3) * Box(6, 42, 18)
mount = pad + arm + lip
mount.label = "Headphone mount"

# Free 380 g headphones with rigid 32 mm outer leather band + elastic inner hammock (excluded from rigid collision, mass kept).
cx = -cw / 2
band = Pos(cx, 0, -0.5) * Box(32, 120, 10)
band.label = "Outer leather band"
inner_mesh = Pos(cx, 0, -17) * Box(46, 100, 4)
inner_mesh.label = "Elastic mesh hammock"
cup_l = Pos(cx, -66, -95) * Rot(90, 0, 0) * Cylinder(45, 36)
cup_r = Pos(cx, 66, -95) * Rot(90, 0, 0) * Cylinder(45, 36)
stem_l = Pos(cx, -56, -48) * Box(12, 8, 95)
stem_r = Pos(cx, 56, -48) * Box(12, 8, 95)
headphones = Compound(children=[band, inner_mesh, stem_l, stem_r, cup_l, cup_r], label="Fidelio X2HR")
headphones.bought = "after"
headphones.have = True

rigid_body([desk, mount], fixed=True, label="Desk & mount")
b_hp = rigid_body(headphones, mass_g=380, friction=0.55, exclude_collision=inner_mesh, label="Fidelio X2HR")

# Spawn pose outside the mount: resting flat on top of the bamboo desk (z = 28) under real gravity.
spawn_pose("On desk (Place test)", {b_hp: ((42 - cx, 0, 165), (0, 74, 0))}, default=True)

trial("Settle in cradle", action="drop", target=b_hp, spawn_pose="cad", settle_ms=800, run_ms=600, expect={"max_drop_mm": 15})
trial("Outward bump 1.2 N", action="push", target=b_hp, spawn_pose="cad", force_n=1.2, dir=(-1, 0, 0), at=(cx, 0, -2), duration_ms=70, settle_ms=600, run_ms=1200, expect={"max_drop_mm": 25})

show(Compound(children=[mount, desk, headphones], label="Fidelio X2HR desk mount"))
`;

const ZERO_CONFIG_COMPOUND_CODE = `from build123d import *
from ocp_vscode import show

# Two separated boxes joined as one_piece with ZERO physics declarations (regression test for compound inertia aggregation).
b1 = Pos(0, 0, 5) * Box(40, 20, 10)
b2 = Pos(15, 0, 35) * Box(10, 20, 50)
part = Compound(children=[b1, b2], label="Asymmetric L-compound")
part.one_piece = True
show(part)
`;

const BAD_SPAWN_POSE_CODE = `from build123d import *
from ocp_vscode import show

base = Pos(0, 0, 10) * Box(60, 60, 20)
base.label = "Base"
block = Pos(0, 0, 35) * Box(20, 20, 20)
block.label = "Block"

rigid_body(base, fixed=True, label="Base")
b_blk = rigid_body(block, mass_g=40, label="Block")
spawn_pose("Clean side", {b_blk: ((45, 0, 0), (0, 0, 0))}, default=True)
spawn_pose("Overlapping base", {b_blk: ((0, 0, -20), (0, 0, 0))})
show(Compound(children=[base, block], label="Spawn validation test"))
`;

describe.skipIf(!!cannotRender())("MuJoCo Try it physics", () => {
  it("decomposes the hollow fluted pencil cup with CoACD, caches hulls, passes 0.60 N recovery and 0.90 N tip-over, and runs check_physics", { timeout: 120_000 }, async () => {
    const doc = await getSession(`phys-cup-${Date.now()}`);
    const built = await mutateCode(doc, () => PENCIL_CUP_CODE, "build fluted pencil cup");
    expect(built.ok, built.ok ? "" : built.error).toBe(true);

    const scene = await compilePhysicsScene(doc);
    expect(scene.bodies).toHaveLength(1);
    expect(scene.bodies[0]!.collisionKind).toBe("coacd");
    expect(scene.bodies[0]!.hulls.length).toBeGreaterThanOrEqual(8);
    expect(scene.props).toHaveLength(3);
    expect(scene.contactSolrefTime).toBeGreaterThan(0.0008);

    // Second compile must hit the CoACD cache cleanly (0 ms).
    const cachedScene = await compilePhysicsScene(doc);
    expect(cachedScene.bodies[0]!.decomposeCached).toBe(true);

    const reports = await runHeadlessTrials(scene);
    expect(reports).toHaveLength(2);
    const nudge = reports[0]!;
    const tip = reports[1]!;

    // All 3 pencils must land inside the hollow bore and stay retained on the 0.60 N nudge!
    expect(nudge.initialPenetrations).toHaveLength(0);
    expect(nudge.retainedProps).toBe(3);
    expect(nudge.tippedOver).toBe(false);
    expect(nudge.peakTiltDeg).toBeGreaterThan(3);
    expect(nudge.peakTiltDeg).toBeLessThan(35);
    expect(nudge.passed).toBe(true);

    // 0.90 N push must tip the cup over.
    expect(tip.tippedOver).toBe(true);
    expect(tip.passed).toBe(true);

    // Regression (P1-1): Grabbing a slender 6 g pencil at its tip + 10 deg rotation stays completely stable
    // (no angular-velocity explosion, no excessive contact force, no floor tunneling, no upward over-compensation).
    const mj = await getNodeMujoco();
    const cupSim = createPhysicsSim(mj, scene);
    try {
      cupSim.reset(1250);
      const pencil = scene.props[0]!;
      const pIdx = scene.mjBodyIds.indexOf(pencil.id) + 1;
      const tipWorld: [number, number, number] = [
        cupSim.data.xpos[pIdx * 3]! * 1000 + cupSim.data.xmat[pIdx * 9 + 2]! * 76,
        cupSim.data.xpos[pIdx * 3 + 1]! * 1000 + cupSim.data.xmat[pIdx * 9 + 5]! * 76,
        cupSim.data.xpos[pIdx * 3 + 2]! * 1000 + cupSim.data.xmat[pIdx * 9 + 8]! * 76,
      ];
      const zBefore = cupSim.data.xpos[pIdx * 3 + 2]! * 1000;
      expect(cupSim.grab(pencil.id, tipWorld)).toBe(true);
      cupSim.step(100);
      // Holding still without moving must NOT float upward from an artificial mass floor!
      expect(Math.abs(cupSim.data.xpos[pIdx * 3 + 2]! * 1000 - zBefore)).toBeLessThan(10);
      cupSim.rotateGrab([0, 1, 0], (10 * Math.PI) / 180);
      let maxOmega = 0;
      let minZ = Infinity;
      for (let t = 0; t < 300; t++) {
        cupSim.step(1);
        const jAdr = cupSim.model.body_jntadr[pIdx]!;
        const da = cupSim.model.jnt_dofadr[jAdr]!;
        const om = Math.hypot(cupSim.data.qvel[da + 3]!, cupSim.data.qvel[da + 4]!, cupSim.data.qvel[da + 5]!);
        if (om > maxOmega) maxOmega = om;
        const zNow = cupSim.data.xpos[pIdx * 3 + 2]! * 1000;
        if (zNow < minZ) minZ = zNow;
      }
      const afterSnap = cupSim.snapshot();
      expect(maxOmega).toBeLessThan(80);
      expect(afterSnap.peakContactForceN).toBeLessThan(40);
      expect(minZ).toBeGreaterThan(scene.floorZ + 2);
      cupSim.releaseGrab();
    } finally {
      cupSim.close();
    }

    // HTTP route GET and MCP check_physics both succeed.
    const getRes = await PHYSICS_ROUTE.GET({
      request: new Request(`http://localhost/api/session/${doc.id}/physics`),
      params: { id: doc.id },
      open: async () => doc,
    });
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as { ok: boolean; initialPenetrations: unknown[] };
    expect(getJson.ok).toBe(true);
    expect(getJson.initialPenetrations).toHaveLength(0);

    const cmd = await CHECK_PHYSICS.run(
      {
        current: async () => doc,
        id: () => doc.id,
        link: (p) => p,
        asked: new Set(),
        reader: () => ({}),
        bring: async () => ({ error: "unused" }),
      },
      {},
    );
    expect(cmd.exit).toBe(OK);
    expect(cmd.lines.join("\n")).toContain("Nudge 0.60 N");
    expect(cmd.lines.join("\n")).toContain("Retained props: 3/3");
  });

  it("lifts a 600 g case by its 15 g hinged handle using mj_jac + subtree mass, returns a sprung button, stops a rotary knob, and flags parent-child overlap", { timeout: 120_000 }, async () => {
    const doc = await getSession(`phys-mech-${Date.now()}`);
    const built = await mutateCode(doc, () => MECHANISM_CODE, "build speaker mechanism");
    expect(built.ok, built.ok ? "" : built.error).toBe(true);

    const scene = await compilePhysicsScene(doc);
    expect(scene.joints).toHaveLength(3);
    const reports = await runHeadlessTrials(scene);
    expect(reports).toHaveLength(2);
    expect(reports[0]!.passed, reports[0]!.notes.join("; ")).toBe(true);
    expect(reports[1]!.passed, reports[1]!.notes.join("; ")).toBe(true);

    // Verify articulated grabbing: lifting the 15 g handle lifts the entire 632 g assembly >= 30 mm off the floor!
    const mj = await getNodeMujoco();
    const sim = createPhysicsSim(mj, scene);
    try {
      sim.reset(250);
      const before = sim.snapshot();
      const caseStartZ = before.bodies.find((b) => b.label === "Speaker case")!.posMm[2];
      const handleBody = scene.bodies.find((b) => b.label === "Carry handle")!;
      expect(sim.grab(handleBody.id, [0, 0, 102])).toBe(true);
      // Pull upward 70 mm over 600 ms.
      for (let stepIdx = 0; stepIdx < 60; stepIdx++) {
        sim.moveGrab([0, 0, 102 + (stepIdx + 1) * 1.2]);
        sim.step(10);
      }
      const lifted = sim.snapshot();
      const caseLiftedZ = lifted.bodies.find((b) => b.label === "Speaker case")!.posMm[2];
      expect(caseLiftedZ - caseStartZ).toBeGreaterThan(30);
      sim.releaseGrab();

      // Verify joint-space dragging: slide button depresses cleanly along -Z without sliding the 600 g case!
      sim.reset(250);
      const caseAtRest = sim.snapshot().bodies.find((b) => b.label === "Speaker case")!.posMm;
      const btnBody = scene.bodies.find((b) => b.label === "Power button")!;
      expect(sim.grab(btnBody.id, [-30, 0, 69])).toBe(true);
      expect(sim.grabMode()).toBe("jointSlide");
      sim.moveGrab([-30, 0, 64]);
      sim.step(200);
      const btnPressed = sim.snapshot();
      const btnTravel = btnPressed.joints.find((j) => j.label === "Button travel")!.value;
      const caseDriftSlide = Math.hypot(
        btnPressed.bodies.find((b) => b.label === "Speaker case")!.posMm[0] - caseAtRest[0],
        btnPressed.bodies.find((b) => b.label === "Speaker case")!.posMm[1] - caseAtRest[1],
      );
      expect(btnTravel).toBeGreaterThan(2.5);
      expect(caseDriftSlide).toBeLessThan(1.0);
      sim.releaseGrab();
      sim.step(300);
      expect(sim.snapshot().joints.find((j) => j.label === "Button travel")!.value).toBeLessThan(0.4);

      // Verify joint-space dragging: rotary knob twists via circular drag + rotateGrab without dragging the case!
      const knobBody = scene.bodies.find((b) => b.label === "Volume knob")!;
      expect(sim.grab(knobBody.id, [47, 0, 67])).toBe(true);
      expect(sim.grabMode()).toBe("jointHinge");
      // Sweep 120 deg counter-clockwise around the knob's +Z axis at (35, 0, 67)
      for (let deg = 10; deg <= 120; deg += 10) {
        const rad = (deg * Math.PI) / 180;
        sim.moveGrab([35 + 12 * Math.cos(rad), 12 * Math.sin(rad), 67]);
        sim.step(25);
      }
      sim.step(150);
      const knobTurned = sim.snapshot();
      const knobDeg = knobTurned.joints.find((j) => j.label === "Volume dial")!.value;
      const caseDriftTurn = Math.hypot(
        knobTurned.bodies.find((b) => b.label === "Speaker case")!.posMm[0] - caseAtRest[0],
        knobTurned.bodies.find((b) => b.label === "Speaker case")!.posMm[1] - caseAtRest[1],
      );
      expect(knobDeg).toBeGreaterThan(100);
      expect(knobDeg).toBeLessThan(135);
      expect(caseDriftTurn).toBeLessThan(1.0);
      sim.releaseGrab();
    } finally {
      sim.close();
    }

    // Verify parent-child initial overlap detection catches Astra's 2 mm lid-base penetration.
    const badDoc = await getSession(`phys-overlap-${Date.now()}`);
    const badBuilt = await mutateCode(badDoc, () => OVERLAP_CASE_CODE, "build overlapping box");
    expect(badBuilt.ok).toBe(true);
    const badScene = await compilePhysicsScene(badDoc);
    const pens = await checkInitialPenetrations(badScene);
    expect(pens.initialPenetrations.length).toBeGreaterThan(0);
    expect(pens.initialPenetrations[0]!.penetrationMm).toBeGreaterThan(1.0);
  });

  it("aggregates full parallel-axis inertia on zero-config compounds and validates every spawn pose independently", { timeout: 60_000 }, async () => {
    const compDoc = await getSession(`phys-compound-${Date.now()}`);
    const compBuilt = await mutateCode(compDoc, () => ZERO_CONFIG_COMPOUND_CODE, "build zero-config L-compound");
    expect(compBuilt.ok, compBuilt.ok ? "" : compBuilt.error).toBe(true);

    const compScene = await compilePhysicsScene(compDoc);
    expect(compScene.declared).toBe(false);
    expect(compScene.bodies).toHaveLength(1);
    const rb = compScene.bodies[0]!;
    expect(rb.solids).toHaveLength(2);
    // Combined COM of 40x20x10@z=5 (vol 8000) and 10x20x50@(15,0,35) (vol 10000): x = 15*10/18 = 8.333, z = (5*8+35*10)/18 = 21.667.
    expect(rb.com[0]).toBeCloseTo(8.33, 1);
    expect(rb.com[2]).toBeCloseTo(21.67, 1);
    // Principal inertia quaternion must be rotated off-axis because the two boxes create a non-zero Ixz product.
    expect(Math.abs(rb.inertiaQuat[0])).toBeLessThan(0.99);
    // Principal moment trace must include BOTH solids + parallel-axis mr^2 terms (far larger than first box alone!).
    const trace = rb.diagInertiaGmm2[0] + rb.diagInertiaGmm2[1] + rb.diagInertiaGmm2[2];
    const singleBoxApproxTrace = (rb.massG * (8 / 18) * (40 * 40 + 20 * 20 + 10 * 10)) / 6;
    expect(trace).toBeGreaterThan(singleBoxApproxTrace * 3);

    // Independent spawn-pose validation: clean CAD & Clean side must pass while Overlapping base must be flagged!
    const poseDoc = await getSession(`phys-spawn-${Date.now()}`);
    const poseBuilt = await mutateCode(poseDoc, () => BAD_SPAWN_POSE_CODE, "build spawn validation scene");
    expect(poseBuilt.ok, poseBuilt.ok ? "" : poseBuilt.error).toBe(true);
    const poseScene = await compilePhysicsScene(poseDoc);
    expect(poseScene.spawnPoses).toHaveLength(2);
    const audit = await checkInitialPenetrations(poseScene);
    const cleanPose = poseScene.spawnPoses.find((p) => p.name === "Clean side")!;
    const badPose = poseScene.spawnPoses.find((p) => p.name === "Overlapping base")!;
    expect(audit.posePenetrations.cad).toHaveLength(0);
    expect(audit.posePenetrations[cleanPose.id]).toHaveLength(0);
    expect(audit.posePenetrations[badPose.id]!.length).toBeGreaterThan(0);
    expect(audit.posePenetrations[badPose.id]![0]!.penetrationMm).toBeGreaterThan(5);
  });

  it("passes the A2 headphone gate: exclude_collision preserves mass, 10x insert/5s-hold/remove without reset, and undersized cradle blocks insertion", { timeout: 180_000 }, async () => {
    const doc = await getSession(`phys-hp-38-${Date.now()}`);
    const built = await mutateCode(doc, () => HEADPHONE_HOOK_CODE(38), "build 38 mm headphone desk mount");
    expect(built.ok, built.ok ? "" : built.error).toBe(true);

    const scene = await compilePhysicsScene(doc);
    expect(scene.floorZ).toBeLessThan(-200);
    const hpBody = scene.bodies.find((b) => b.label === "Fidelio X2HR")!;
    expect(hpBody.massG).toBeCloseTo(380, 1);
    expect(hpBody.collisionExcludedLabels).toEqual(["Elastic mesh hammock"]);
    // Visual attachment retained: all 6 solids stay on the rigid body even though 1 is excluded from collision.
    expect(hpBody.solids).toHaveLength(6);

    const reports = await runHeadlessTrials(scene);
    expect(reports).toHaveLength(2);
    expect(reports[0]!.passed, reports[0]!.notes.join("; ")).toBe(true);
    expect(reports[1]!.passed, reports[1]!.notes.join("; ")).toBe(true);

    const mj = await getNodeMujoco();
    const sim = createPhysicsSim(mj, scene);
    try {
      const deskPose = scene.spawnPoses[0]!;
      expect(sim.posePenetrations.cad).toHaveLength(0);
      expect(sim.posePenetrations[deskPose.id]).toHaveLength(0);

      // Start ONCE on top of the bamboo desk under gravity; zero resets across all 10 insert/hold/remove cycles!
      sim.reset(600, deskPose.id);
      const hpIdx = scene.mjBodyIds.indexOf(hpBody.id) + 1;
      const moveSmooth = (from: [number, number, number], to: [number, number, number], steps: number, ticksPerStep = 10) => {
        for (let i = 1; i <= steps; i++) {
          const t = i / steps;
          sim.moveGrab([
            from[0] + (to[0] - from[0]) * t,
            from[1] + (to[1] - from[1]) * t,
            from[2] + (to[2] - from[2]) * t,
          ]);
          sim.step(ticksPerStep);
        }
      };

      const bandLocalInBody = (x: number, y: number, z: number): [number, number, number] => [
        x - hpBody.restPos[0],
        y - hpBody.restPos[1],
        z - hpBody.restPos[2],
      ];
      // World point of headband crown (rest CAD point (-19, 0, -0.5)) from live MuJoCo xmat/xpos.
      const bandWorldMm = (): [number, number, number] => {
        const local = bandLocalInBody(-19, 0, -0.5);
        const r = sim.data.xmat;
        const p = sim.data.xpos;
        const ri = hpIdx * 9;
        const pi = hpIdx * 3;
        return [
          p[pi]! * 1000 + r[ri]! * local[0] + r[ri + 1]! * local[1] + r[ri + 2]! * local[2],
          p[pi + 1]! * 1000 + r[ri + 3]! * local[0] + r[ri + 4]! * local[1] + r[ri + 5]! * local[2],
          p[pi + 2]! * 1000 + r[ri + 6]! * local[0] + r[ri + 7]! * local[1] + r[ri + 8]! * local[2],
        ];
      };

      for (let cycle = 1; cycle <= 10; cycle++) {
        // 1. Grab headband on desk, lift & carry off the desk edge into open air, then level upright.
        const startPt = bandWorldMm();
        expect(sim.grab(hpBody.id, startPt)).toBe(true);
        expect(sim.grabMode()).toBe("free6dof");
        const liftOffDesk: [number, number, number] = [startPt[0], 0, 115];
        moveSmooth(startPt, liftOffDesk, 20);
        const clearEdge: [number, number, number] = [-55, 0, 115];
        moveSmooth(liftOffDesk, clearEdge, 35);
        sim.levelGrab();
        sim.step(350);

        // 2. Move laterally over the J-hook cradle opening (x = -19, z = 35), then lower smoothly into cradle (z = 0).
        const overCradle: [number, number, number] = [-19, 0, 35];
        moveSmooth(clearEdge, overCradle, 30);
        const inCradle: [number, number, number] = [-19, 0, 0];
        moveSmooth(overCradle, inCradle, 30);
        sim.step(120);
        sim.releaseGrab();

        // 3. Release for a FULL 5.0 seconds (5000 ticks) under gravity — must stay securely seated!
        sim.step(5000);
        const heldBand = bandWorldMm();
        const heldSnap = sim.snapshot().bodies.find((b) => b.id === hpBody.id)!;
        expect(heldBand[0], `cycle ${cycle} X seated inside cradle [-38, 0]`).toBeGreaterThan(-36);
        expect(heldBand[0], `cycle ${cycle} X seated inside cradle [-38, 0]`).toBeLessThan(-2);
        expect(heldBand[2], `cycle ${cycle} Z seated on trough (~-0.5 mm)`).toBeGreaterThan(-6);
        expect(heldBand[2], `cycle ${cycle} Z seated on trough (~-0.5 mm)`).toBeLessThan(8);
        expect(heldSnap.tiltDeg, `cycle ${cycle} upright tilt`).toBeLessThan(15);

        // 4. Remove from cradle: lift straight above retaining lip, swing out clear of desk, lay flat back on desk & release!
        expect(sim.grab(hpBody.id, heldBand)).toBe(true);
        const clearLip: [number, number, number] = [-19, 0, 38];
        moveSmooth(heldBand, clearLip, 25);
        moveSmooth(clearLip, clearEdge, 30);
        sim.rotateGrab([0, 1, 0], (74 * Math.PI) / 180);
        sim.step(350);
        const aboveDesk: [number, number, number] = [105, 0, 108];
        moveSmooth(clearEdge, aboveDesk, 35);
        const onDesk: [number, number, number] = [105, 0, 62];
        moveSmooth(aboveDesk, onDesk, 25);
        sim.releaseGrab();
        sim.step(800);

        const deskBand = bandWorldMm();
        expect(deskBand[0], `cycle ${cycle} back on bamboo desk`).toBeGreaterThan(30);
        expect(deskBand[2], `cycle ${cycle} resting above desk surface`).toBeGreaterThan(25);
      }
    } finally {
      sim.close();
    }

    // Deliberately undersized opening (24 mm cradle vs 32 mm rigid leather band): must physically block insertion!
    const tightDoc = await getSession(`phys-hp-24-${Date.now()}`);
    const tightBuilt = await mutateCode(tightDoc, () => HEADPHONE_HOOK_CODE(24), "build undersized 24 mm mount");
    expect(tightBuilt.ok, tightBuilt.ok ? "" : tightBuilt.error).toBe(true);
    const tightScene = await compilePhysicsScene(tightDoc);
    const tightHp = tightScene.bodies.find((b) => b.label === "Fidelio X2HR")!;
    const tightSim = createPhysicsSim(mj, tightScene);
    try {
      const deskPose = tightScene.spawnPoses[0]!;
      // CAD rest pose overlaps because 32 mm > 24 mm, while the On-desk spawn pose starts completely clean!
      expect(tightSim.posePenetrations.cad!.length).toBeGreaterThan(0);
      expect(tightSim.posePenetrations[deskPose.id]).toHaveLength(0);

      tightSim.reset(600, deskPose.id);
      const hpIdx = tightScene.mjBodyIds.indexOf(tightHp.id) + 1;
      const localBand: [number, number, number] = [
        -12 - tightHp.restPos[0],
        0 - tightHp.restPos[1],
        -0.5 - tightHp.restPos[2],
      ];
      const bandWorld = (): [number, number, number] => {
        const r = tightSim.data.xmat;
        const p = tightSim.data.xpos;
        const ri = hpIdx * 9;
        const pi = hpIdx * 3;
        return [
          p[pi]! * 1000 + r[ri]! * localBand[0] + r[ri + 1]! * localBand[1] + r[ri + 2]! * localBand[2],
          p[pi + 1]! * 1000 + r[ri + 3]! * localBand[0] + r[ri + 4]! * localBand[1] + r[ri + 5]! * localBand[2],
          p[pi + 2]! * 1000 + r[ri + 6]! * localBand[0] + r[ri + 7]! * localBand[1] + r[ri + 8]! * localBand[2],
        ];
      };
      const startPt = bandWorld();
      expect(tightSim.grab(tightHp.id, startPt)).toBe(true);
      const moveTight = (from: [number, number, number], to: [number, number, number], steps: number, ticksPerStep = 10) => {
        for (let i = 1; i <= steps; i++) {
          const t = i / steps;
          tightSim.moveGrab([
            from[0] + (to[0] - from[0]) * t,
            from[1] + (to[1] - from[1]) * t,
            from[2] + (to[2] - from[2]) * t,
          ]);
          tightSim.step(ticksPerStep);
        }
      };
      // Lift, clear desk edge, level upright, position centered above the 24 mm opening (x = -12, z = 35), then push down!
      const liftOff: [number, number, number] = [startPt[0], 0, 115];
      const clearEdge: [number, number, number] = [-55, 0, 115];
      const overSlot: [number, number, number] = [-12, 0, 35];
      moveTight(startPt, liftOff, 20);
      moveTight(liftOff, clearEdge, 35);
      tightSim.levelGrab();
      tightSim.step(350);
      moveTight(clearEdge, overSlot, 30);
      // Attempt to insert into the 24 mm slot (lip top is at z = +12 mm, trough is z = -6 mm).
      moveTight(overSlot, [-12, 0, -2], 40, 15);
      // Hold downward grab for 600 ms — bounded force must NOT tunnel the 32 mm band past the 24 mm opening!
      tightSim.step(600);
      const blockedBand = bandWorld();
      expect(blockedBand[2]).toBeGreaterThan(10);
      tightSim.releaseGrab();

      // P1-3 regression: overlapping CAD-pose trials on the undersized 24 mm mount MUST fail (never green Passed!).
      const tightReports = await runHeadlessTrials(tightScene);
      expect(tightReports.length).toBeGreaterThan(0);
      for (const rep of tightReports) {
        expect(rep.initialPenetrations.length).toBeGreaterThan(0);
        expect(rep.passed).toBe(false);
      }
    } finally {
      tightSim.close();
    }
  });

  it("blocks thin-wall tunneling, rejects invalid trials and outside props, binds joints by name, obeys strict stops on undamped 1 g knobs, preserves density mass on collision exclusion, and avoids pose ID shadowing", { timeout: 120_000 }, async () => {
    const mj = await getNodeMujoco();

    // 1. P1-2: Fixed 1 mm wall + 1 x 40 x 40 mm 0.875 g plate swept 100 mm in 50 ms must NOT tunnel!
    const thinCode = `from build123d import *
from ocp_vscode import show
wall = Pos(0, 0, 50) * Box(1, 120, 100)
wall.label = "Thin 1 mm wall"
plate = Pos(-50, 0, 50) * Box(1, 40, 40)
plate.label = "Thin 1 mm plate"
rigid_body(wall, fixed=True, label="Thin 1 mm wall")
rigid_body(plate, mass_g=0.875, label="Thin 1 mm plate")
show(Compound(children=[wall, plate], label="Thin wall test"))
`;
    const thinDoc = await getSession(`phys-thin-${Date.now()}`);
    expect((await mutateCode(thinDoc, () => thinCode, "build thin wall")).ok).toBe(true);
    const thinScene = await compilePhysicsScene(thinDoc);
    const plateBody = thinScene.bodies.find((b) => b.label === "Thin 1 mm plate")!;
    const thinSim = createPhysicsSim(mj, thinScene);
    try {
      thinSim.reset(0);
      expect(thinSim.grab(plateBody.id, [-50, 0, 50])).toBe(true);
      for (let t = 1; t <= 50; t++) {
        thinSim.moveGrab([-50 + 2 * t, 0, 50]);
        thinSim.step(1);
      }
      thinSim.step(150);
      const plateX = thinSim.snapshot().bodies.find((b) => b.id === plateBody.id)!.posMm[0];
      expect(plateX).toBeLessThan(-0.2);
      thinSim.releaseGrab();
    } finally {
      thinSim.close();
    }

    // 1b. P1-2A: Releasing 0.875 g 1 mm AND 0.2 mm plates 50 mm above matching horizontal shelves (including explicit contact_pair) must NOT tunnel!
    const shelfCode = `from build123d import *
from ocp_vscode import show
shelf1 = Pos(0, 0, 0) * Box(120, 120, 1)
plate1 = Pos(0, 0, 51) * Box(40, 40, 1)
shelf02 = Pos(200, 0, 0) * Box(120, 120, 0.2)
plate02 = Pos(200, 0, 50.2) * Box(40, 40, 0.2)
b_s1 = rigid_body(shelf1, fixed=True, label="Thin 1 mm shelf")
b_p1 = rigid_body(plate1, mass_g=0.875, label="Dropped 1 mm plate")
b_s02 = rigid_body(shelf02, fixed=True, label="Ultra-thin 0.2 mm shelf")
b_p02 = rigid_body(plate02, mass_g=0.875, label="Dropped 0.2 mm plate")
contact_pair(b_s1, b_p1)
show(Compound(children=[shelf1, plate1, shelf02, plate02], label="Thin shelf drops"))
`;
    const shelfDoc = await getSession(`phys-shelf-${Date.now()}`);
    expect((await mutateCode(shelfDoc, () => shelfCode, "build thin shelves")).ok).toBe(true);
    const shelfScene = await compilePhysicsScene(shelfDoc);
    expect(shelfScene.contactSolrefTime).toBe(0.0002);
    const shelfSim = createPhysicsSim(mj, shelfScene);
    try {
      shelfSim.reset(0);
      shelfSim.step(400);
      const drop1Z = shelfSim.snapshot().bodies.find((b) => b.label === "Dropped 1 mm plate")!.posMm[2];
      const drop02Z = shelfSim.snapshot().bodies.find((b) => b.label === "Dropped 0.2 mm plate")!.posMm[2];
      expect(drop1Z).toBeGreaterThan(0.5);
      expect(drop1Z).toBeLessThan(3.0);
      expect(drop02Z).toBeGreaterThan(0.05);
      expect(drop02Z).toBeLessThan(2.0);
    } finally {
      shelfSim.close();
    }

    // 1c. P1-2B: Sweeping a 0.2 mm plate against a 0.2 mm wall WITH explicit contact_pair for 1400 ms must NEVER cross X = 0!
    const ultraThinCode = `from build123d import *
from ocp_vscode import show
wall = Pos(0, 0, 50) * Box(0.2, 120, 100)
wall.label = "Ultra-thin 0.2 mm wall"
plate = Pos(-50, 0, 50) * Box(0.2, 40, 40)
plate.label = "Ultra-thin 0.2 mm plate"
b_w = rigid_body(wall, fixed=True, label="Ultra-thin 0.2 mm wall")
b_p = rigid_body(plate, mass_g=0.875, label="Ultra-thin 0.2 mm plate")
contact_pair(b_w, b_p)
show(Compound(children=[wall, plate], label="Ultra-thin wall test"))
`;
    const utDoc = await getSession(`phys-ut-${Date.now()}`);
    expect((await mutateCode(utDoc, () => ultraThinCode, "build 0.2 mm wall")).ok).toBe(true);
    const utScene = await compilePhysicsScene(utDoc);
    expect(utScene.contactSolrefTime).toBe(0.0002);
    expect(utScene.mjcf).toContain('solref="0.0002 1"');
    const utPlate = utScene.bodies.find((b) => b.label === "Ultra-thin 0.2 mm plate")!;
    const utSim = createPhysicsSim(mj, utScene);
    try {
      utSim.reset(0);
      expect(utSim.grab(utPlate.id, [-50, 0, 50])).toBe(true);
      let maxPlateX = -Infinity;
      let sawContact = false;
      for (let t = 1; t <= 1400; t++) {
        if (t <= 50) utSim.moveGrab([-50 + 2 * t, 0, 50]);
        utSim.step(1);
        const s = utSim.snapshot();
        const px = s.bodies.find((b) => b.id === utPlate.id)!.posMm[0];
        if (px > maxPlateX) maxPlateX = px;
        if (s.contactCount > 0) sawContact = true;
      }
      expect(sawContact).toBe(true);
      expect(maxPlateX).toBeLessThan(-0.1);
      utSim.releaseGrab();
    } finally {
      utSim.close();
    }

    // 2. P1-4 + P1-5: Reversed joint declaration order + strict stop clamp (peak EVERY tick!) + undamped 1 g knob stability!
    const permCode = `from build123d import *
from ocp_vscode import show
case_part = Pos(0, 0, 30) * Box(140, 50, 60)
handle = Pos(-76, 0, 82) * Box(6, 10, 44) + Pos(76, 0, 82) * Box(6, 10, 44) + Pos(0, 0, 102) * Box(158, 10, 6)
button = Pos(-30, 0, 65) * Cylinder(7, 8)
knob = Pos(35, 0, 67) * Cylinder(8, 6)
b_case = rigid_body(case_part, mass_g=600, label="Case")
b_handle = rigid_body(handle, mass_g=15, label="Handle")
b_btn = rigid_body(button, mass_g=5, label="Button")
b_knob = rigid_body(knob, mass_g=1.0, label="Tiny undamped knob")
# Deliberately declare joints in REVERSE order relative to body tree order!
j_knob = joint(b_knob, kind="hinge", axis=(0, 0, 1), anchor=(35, 0, 67), parent=b_case, range=(0, 120), damping=0, label="Knob dial")
j_btn = joint(b_btn, kind="slide", axis=(0, 0, -1), anchor=(-30, 0, 65), parent=b_case, range=(0, 4.0), damping=0.35, stiffness=180, springref=0, label="Button stop")
j_handle = joint(b_handle, kind="hinge", axis=(1, 0, 0), anchor=(0, 0, 62), parent=b_case, range=(-85, 85), damping=0.02, label="Handle pivot")
trial("Turn tiny knob", action="turn", target=j_knob, torque_nm=0.004, duration_ms=180, settle_ms=100, run_ms=400, expect={"min_travel": 60})
trial("Impossible 150 deg on 120 deg knob", action="turn", target=j_knob, torque_nm=0.004, duration_ms=180, settle_ms=100, run_ms=400, expect={"min_travel": 150})
# Substep stop-breach detection MUST fail even when min_travel is NOT requested!
trial("Overdriven 0.08 Nm stop breach", action="turn", target=j_knob, torque_nm=0.08, duration_ms=180, settle_ms=100, run_ms=400, expect={"max_tilt_deg": 45})
# Off-axis push breaching the 120 deg stop MUST produce identical verdicts across body ID, body label, joint ID, and joint label!
trial("Push stop breach by body ID", action="push", target=b_knob, force_n=10.0, dir=(0, 1, 0), point=(43, 0, 67), duration_ms=20, settle_ms=100, run_ms=400, expect={"max_tilt_deg": 45})
trial("Push stop breach by body label", action="push", target="Tiny undamped knob", force_n=10.0, dir=(0, 1, 0), point=(43, 0, 67), duration_ms=20, settle_ms=100, run_ms=400, expect={"max_tilt_deg": 45})
trial("Push stop breach by joint ID", action="push", target=j_knob, force_n=10.0, dir=(0, 1, 0), point=(43, 0, 67), duration_ms=20, settle_ms=100, run_ms=400, expect={"max_tilt_deg": 45})
trial("Push stop breach by joint label", action="push", target="Knob dial", force_n=10.0, dir=(0, 1, 0), point=(43, 0, 67), duration_ms=20, settle_ms=100, run_ms=400, expect={"max_tilt_deg": 45})
# Empty spawn_pose="" MUST fail headless verification just like Live!
trial("Empty spawn pose rejected", action="turn", target=j_knob, torque_nm=0.004, duration_ms=180, settle_ms=100, run_ms=400, spawn_pose="", expect={"min_travel": 60})
show(Compound(children=[case_part, handle, button, knob], label="Reversed joints"))
`;
    const permDoc = await getSession(`phys-perm-${Date.now()}`);
    expect((await mutateCode(permDoc, () => permCode, "build reversed joints")).ok).toBe(true);
    const permScene = await compilePhysicsScene(permDoc);
    const permReports = await runHeadlessTrials(permScene);
    expect(permReports[0]!.passed, permReports[0]!.notes.join("; ")).toBe(true);
    expect(permReports[0]!.jointMax!).toBeLessThanOrEqual(123.5);
    // Physically impossible 150 deg travel requirement on a 120 deg stop MUST fail!
    expect(permReports[1]!.passed).toBe(false);
    // Excessive 0.08 Nm torque breaching the 120 deg stop inside a substep MUST fail even without min_travel!
    expect(permReports[2]!.jointMax!).toBeGreaterThan(123.5);
    expect(permReports[2]!.passed).toBe(false);
    // All four target references (body ID, body label, joint ID, joint label) MUST report identical stop breaches and fail!
    const fourRefs = permReports.slice(3, 7);
    for (const r of fourRefs) {
      expect(r.passed, `${r.name}: ${r.notes.join("; ")}`).toBe(false);
      expect(r.jointMax, r.name).not.toBeNull();
      expect(r.jointMax!, r.name).toBeGreaterThan(123.5);
      expect(r.jointMax!, r.name).toBeCloseTo(fourRefs[0]!.jointMax!, 2);
      expect(r.jointFinal!, r.name).toBeCloseTo(fourRefs[0]!.jointFinal!, 2);
      expect(r.notes.some((n) => n.includes("breached declared stop")), `${r.name}: ${r.notes.join("; ")}`).toBe(true);
    }
    // spawn_pose="" MUST fail cleanly in headless verification AND live act().
    expect(permReports[7]!.passed).toBe(false);
    expect(permReports[7]!.notes.some((n) => n.includes('Unknown spawn pose ""'))).toBe(true);

    const permSim = createPhysicsSim(mj, permScene);
    try {
      expect(permSim.act(permScene.trials[7]!)).toContain('Unknown spawn pose ""');
      permSim.reset(150);
      // Verify turning the undamped 1 g knob turns the KNOB (not the handle!) and stays completely stable.
      const knobB = permScene.bodies.find((b) => b.label === "Tiny undamped knob")!;
      expect(permSim.grab(knobB.id, [42, 0, 67])).toBe(true);
      expect(permSim.grabMode()).toBe("jointHinge");
      permSim.rotateGrab([0, 0, 1], (90 * Math.PI) / 180);
      let maxKnobVel = 0;
      for (let t = 0; t < 250; t++) {
        permSim.step(1);
        for (let k = 0; k < permSim.data.qvel.length; k++) {
          const av = Math.abs(permSim.data.qvel[k]!);
          if (av > maxKnobVel) maxKnobVel = av;
        }
      }
      const snapKnob = permSim.snapshot();
      const knobVal = snapKnob.joints.find((j) => j.label === "Knob dial")!.value;
      const handleVal = snapKnob.joints.find((j) => j.label === "Handle pivot")!.value;
      expect(knobVal).toBeGreaterThan(70);
      expect(knobVal).toBeLessThanOrEqual(121);
      expect(Math.abs(handleVal)).toBeLessThan(5);
      expect(maxKnobVel).toBeLessThan(80);
      permSim.releaseGrab();

      // Verify instantaneous button drag 20 mm past its 4.0 mm stop respects 4.0 mm across EVERY SINGLE TICK (no 4.96 mm spike)!
      const btnB = permScene.bodies.find((b) => b.label === "Button")!;
      expect(permSim.grab(btnB.id, [-30, 0, 69])).toBe(true);
      permSim.moveGrab([-30, 0, 45]);
      let peakBtnMm = 0;
      for (let t = 0; t < 250; t++) {
        permSim.step(1);
        const v = permSim.snapshot().joints.find((j) => j.label === "Button stop")!.value;
        if (v > peakBtnMm) peakBtnMm = v;
      }
      expect(peakBtnMm).toBeGreaterThan(3.5);
      expect(peakBtnMm).toBeLessThanOrEqual(4.2);
      permSim.releaseGrab();
    } finally {
      permSim.close();
    }

    // 3. P1-3 + P2-1 + P2-3 + convex-mesh retention:
    //    Unregistered target, empty string target, non-numeric expectation, typo expectation, world-hinged spawn offset,
    //    outside pedestal cylinder rejected, AND inside cylinder on convex 40x200x20 mm holder retained!
    const invalidCode = `from build123d import *
from ocp_vscode import show
physics_scene(floor_z=0)
holder = Pos(0, 0, 10) * Box(40, 200, 20)
holder.label = "Narrow long holder"
pedestal = Pos(90, 0, 5) * Box(24, 24, 10)
pedestal.label = "Side pedestal"
flap = Pos(-60, 0, 20) * Box(12, 24, 6)
flap.label = "World hinge flap"
unregistered = Pos(-100, 0, 20) * Box(10, 10, 10)
unregistered.label = "Unregistered part"
b_holder = rigid_body(holder, mass_g=200, collision="convex", label="Narrow long holder")
rigid_body(pedestal, fixed=True, label="Side pedestal")
b_flap = rigid_body(flap, mass_g=10, label="World hinge flap")
joint(b_flap, kind="hinge", axis=(0, 1, 0), anchor=(-60, 0, 20), range=(-45, 45), label="World hinge")
# One cylinder inside the convex 40x200x20 mm holder at Y = +85 mm (MUST be retained!) and one 90 mm outside on pedestal (MUST NOT!).
prop("cylinder", pos=(0, 85, 35.2), size=(6, 15), mass_g=10, label="Inside convex holder cylinder")
prop("cylinder", pos=(90, 0, 45.2), size=(6, 35), mass_g=20, label="Outside pedestal cylinder")
spawn_pose("Bad unknown body", {"unknown_body_id": ((10, 0, 0), (0, 0, 0))})
spawn_pose("Bad world hinge", {b_flap: ((50, 0, 0), (0, 0, 0))})
trial("Bogus string target", action="press", target="nonexistent_joint", force_n=2.0, expect={"min_travel": 100, "retained_count": 99})
trial("Unregistered CAD target", action="drop", target=unregistered, run_ms=300, expect={"max_drop_mm": 50})
trial("Empty target string", action="drop", target="", run_ms=300, expect={"max_drop_mm": 50})
trial("Misspelled expectation", action="drop", target=b_holder, run_ms=300, expect={"min_displacment_mm": 500})
trial("Non-numeric expectation", action="drop", target=b_holder, run_ms=300, expect={"min_displacement_mm": "500 mm"})
trial("Unknown spawn target", action="drop", target=b_holder, spawn_pose="Bad unknown body", run_ms=300, expect={"max_drop_mm": 50})
trial("World-hinged spawn target", action="drop", target=b_flap, spawn_pose="Bad world hinge", run_ms=300, expect={"max_drop_mm": 50})
trial("Convex holder retention", action="drop", target=b_holder, run_ms=400, expect={"retained_count": 2})
show(Compound(children=[holder, pedestal, flap, unregistered], label="Invalid trials"))
`;
    const invDoc = await getSession(`phys-inv-${Date.now()}`);
    expect((await mutateCode(invDoc, () => invalidCode, "build invalid trials")).ok).toBe(true);
    const invScene = await compilePhysicsScene(invDoc);
    const invReports = await runHeadlessTrials(invScene);
    expect(invReports[0]!.passed).toBe(false);
    expect(invReports[1]!.passed).toBe(false);
    expect(invReports[2]!.passed).toBe(false);
    expect(invReports[3]!.passed).toBe(false);
    expect(invReports[4]!.passed).toBe(false);
    expect(invReports[5]!.passed).toBe(false);
    expect(invReports[6]!.passed).toBe(false);
    // Exactly 1 retained (the inside cylinder at Y = 85 mm on the convex mesh!), NOT the outside pedestal cylinder!
    expect(invReports[7]!.retainedProps).toBe(1);
    expect(invReports[7]!.passed).toBe(false);

    // 3b. P2-3 + P2-4: Tall upright cylinder prop floorZ = 0 (zero overlap!) & tiny 2x2x20 mm pin preserves true ~0.33 g*mm^2 inertia!
    const pinAndPropCode = `from build123d import *
from ocp_vscode import show
pin = Pos(0, 0, 10) * Box(2, 2, 20)
pin.label = "Slender pin"
prop("cylinder", pos=(30, 0, 35), size=(6, 35), mass_g=20, label="Tall cylinder")
show(pin)
`;
    const pinDoc = await getSession(`phys-pin-${Date.now()}`);
    expect((await mutateCode(pinDoc, () => pinAndPropCode, "build slender pin + tall prop")).ok).toBe(true);
    const pinScene = await compilePhysicsScene(pinDoc);
    expect(pinScene.floorZ).toBeCloseTo(0, 1);
    const pinAudit = await checkInitialPenetrations(pinScene);
    expect(pinAudit.initialPenetrations).toHaveLength(0);
    // MJCF diaginertia for the 2x2x20 mm pin must NOT be inflated to 1e-9 kg*m^2 (1.0 g*mm^2)!
    const diagMatch = pinScene.mjcf.match(/diaginertia="([^"]+)"/);
    expect(diagMatch).not.toBeNull();
    const minMjI = Math.min(...diagMatch![1]!.split(" ").map(Number));
    expect(minMjI).toBeLessThan(6e-10);

    // 4. Collision exclusion preserves density-computed mass, COM, and inertia identically (NO mass_g override!).
    const makeExclCode = (exclude: boolean) => `from build123d import *
from ocp_vscode import show
a = Pos(0, 0, 20) * Box(30, 30, 20)
a.label = "Rigid shell"
b = Pos(25, 0, 10) * Box(12, 24, 6)
b.label = "Soft strap"
asm = Compound(children=[a, b], label="Assembly")
rigid_body(asm${exclude ? ", exclude_collision=b" : ""}, label="Assembly")
show(asm)
`;
    const dWith = await getSession(`phys-ex-a-${Date.now()}`);
    const dExcl = await getSession(`phys-ex-b-${Date.now()}`);
    expect((await mutateCode(dWith, () => makeExclCode(false), "without exclusion")).ok).toBe(true);
    expect((await mutateCode(dExcl, () => makeExclCode(true), "with exclusion")).ok).toBe(true);
    const sWith = await compilePhysicsScene(dWith);
    const sExcl = await compilePhysicsScene(dExcl);
    const rbWith = sWith.bodies[0]!;
    const rbExcl = sExcl.bodies[0]!;
    expect(rbExcl.massG).toBeCloseTo(rbWith.massG, 3);
    expect(rbExcl.com[0]).toBeCloseTo(rbWith.com[0], 3);
    expect(rbExcl.com[2]).toBeCloseTo(rbWith.com[2], 3);
    expect(rbExcl.diagInertiaGmm2[0]).toBeCloseTo(rbWith.diagInertiaGmm2[0], 2);
    expect(rbExcl.diagInertiaGmm2[1]).toBeCloseTo(rbWith.diagInertiaGmm2[1], 2);
    expect(rbExcl.diagInertiaGmm2[2]).toBeCloseTo(rbWith.diagInertiaGmm2[2], 2);
    expect(rbWith.primitives.length + rbWith.hulls.length).toBeGreaterThan(rbExcl.primitives.length + rbExcl.hulls.length);

    // 4b. hardware(Compound(...)) clones children, yet exclude_collision=b must still resolve the excluded leaf and keep its sub-part label.
    const hwExclCode = `from build123d import *
from ocp_vscode import show
a = Pos(0, 0, 20) * Box(30, 30, 20)
a.label = "Rigid shell"
b = Pos(25, 0, 10) * Box(12, 24, 6)
b.label = "Soft strap"
asm = hardware(Compound(children=[a, b]), "Headset", have=True, one_piece=True)
rigid_body(asm, exclude_collision=b, label="Headset")
show(asm)
`;
    const dHwExcl = await getSession(`phys-ex-hw-${Date.now()}`);
    expect((await mutateCode(dHwExcl, () => hwExclCode, "hardware exclusion")).ok).toBe(true);
    const sHwExcl = await compilePhysicsScene(dHwExcl);
    const rbHw = sHwExcl.bodies[0]!;
    expect(rbHw.collisionExcludedSolids).toHaveLength(1);
    expect(rbHw.collisionExcludedLabels).toEqual(["Soft strap"]);

    // 5. P2-7: Spawn pose named "pose_2" must NOT shadow the generated ID "pose_2" of the second overlapping pose!
    const shadowCode = `from build123d import *
from ocp_vscode import show
base = Pos(0, 0, 10) * Box(60, 60, 20)
blk = Pos(0, 0, 35) * Box(20, 20, 20)
rigid_body(base, fixed=True, label="Base")
b_blk = rigid_body(blk, mass_g=40, label="Block")
spawn_pose("pose_2", {b_blk: ((45, 0, 0), (0, 0, 0))}, default=True)
spawn_pose("Bad overlap", {b_blk: ((0, 0, -20), (0, 0, 0))})
show(Compound(children=[base, blk], label="Shadow test"))
`;
    const shDoc = await getSession(`phys-shadow-${Date.now()}`);
    expect((await mutateCode(shDoc, () => shadowCode, "build shadow test")).ok).toBe(true);
    const shScene = await compilePhysicsScene(shDoc);
    const shAudit = await checkInitialPenetrations(shScene);
    expect(shAudit.posePenetrations.pose_1).toHaveLength(0);
    expect(shAudit.posePenetrations.pose_2!.length).toBeGreaterThan(0);

    // 6. Click-to-Hold 3D gizmo API: holdBody suspends at COM, levelGrab lifts clear of floor when standing up, syncGrabTarget reconciles blocked target!
    const holdCode = `from build123d import *
from ocp_vscode import show
physics_scene(floor_z=0.0)
wall = Pos(0, 0, 30) * Box(4, 60, 60)
bar = Pos(-30, 0, 25) * Box(10, 10, 50)
rigid_body(wall, fixed=True, label="Wall")
b_bar = rigid_body(bar, mass_g=40, label="Tall bar")
spawn_pose("Flat on floor", {b_bar: ((0, 0, -20), (0, 90, 0))}, default=True)
show(Compound(children=[wall, bar], label="Hold gizmo test"))
`;
    const hDoc = await getSession(`phys-hold-${Date.now()}`);
    expect((await mutateCode(hDoc, () => holdCode, "build hold gizmo test")).ok).toBe(true);
    const hScene = await compilePhysicsScene(hDoc);
    const hSim = createPhysicsSim(mj, hScene);
    try {
      hSim.step(300);
      const barId = hScene.bodies.find((b) => !b.fixed)!.id;
      expect(hSim.holdBody(barId, 3)).toBe(true);
      const snapHold = hSim.step(120);
      expect(snapHold.grabLine?.held).toBe(true);
      expect(snapHold.bodies.find((b) => b.id === barId)!.tiltDeg).toBeGreaterThan(80);
      // Level upright while lying flat on floor -> naturally lifts COM clear of floor and stands upright cleanly!
      hSim.levelGrab();
      const snapUp = hSim.step(500);
      expect(snapUp.bodies.find((b) => b.id === barId)!.tiltDeg).toBeLessThan(3);
      expect(snapUp.grabLine!.bodyComMm[2]).toBeGreaterThan(24);
      // Push straight into the fixed wall -> physically blocked, then syncGrabTarget releases wound-up tension!
      hSim.moveGrab([35, 0, snapUp.grabLine!.bodyComMm[2]]);
      const snapBlocked = hSim.step(400);
      expect(snapBlocked.grabLine!.bodyComMm[0]).toBeLessThan(-5);
      expect(snapBlocked.grabLine!.targetMm[0]).toBeCloseTo(35, 1);
      hSim.syncGrabTarget();
      const snapSynced = hSim.snapshot();
      expect(Math.abs(snapSynced.grabLine!.targetMm[0] - snapSynced.grabLine!.bodyComMm[0])).toBeLessThan(1);

      // 7. Default left-drag preserves orientation steady even on an off-center end grab (no pendulum flopping).
      hSim.reset(300);
      const flatSnap = hSim.snapshot().bodies.find((b) => b.id === barId)!;
      expect(flatSnap.tiltDeg).toBeGreaterThan(80);
      expect(hSim.grab(barId, [flatSnap.posMm[0] + 22, 0, flatSnap.posMm[2]])).toBe(true);
      for (let i = 1; i <= 20; i++) {
        hSim.moveGrab([flatSnap.posMm[0] + 22, 0, flatSnap.posMm[2] + i * 4]);
        hSim.step(12);
      }
      const steadySnap = hSim.step(300);
      const steadyBar = steadySnap.bodies.find((b) => b.id === barId)!;
      expect(Math.abs(steadyBar.tiltDeg - flatSnap.tiltDeg)).toBeLessThan(3);

      // 8. Explicit dangle mode (`{ dangle: true }`) preserves real-gravity pinch-and-dangle swing.
      hSim.reset(300);
      const flatSnap2 = hSim.snapshot().bodies.find((b) => b.id === barId)!;
      expect(hSim.grab(barId, [flatSnap2.posMm[0] + 22, 0, flatSnap2.posMm[2]], { dangle: true })).toBe(true);
      for (let i = 1; i <= 20; i++) {
        hSim.moveGrab([flatSnap2.posMm[0] + 22, 0, flatSnap2.posMm[2] + i * 4]);
        hSim.step(12);
      }
      const dangleSnap = hSim.step(600);
      const dangleBar = dangleSnap.bodies.find((b) => b.id === barId)!;
      // Real gravity MUST swing the heavy rest of the bar straight down beneath the pinched tip (< 10 deg from vertical, COM ~22 mm below anchor)!
      expect(dangleBar.tiltDeg).toBeLessThan(10);
      expect(dangleSnap.grabLine!.bodyComMm[2]).toBeLessThan(dangleSnap.grabLine!.anchorMm[2] - 18);
    } finally {
      hSim.close();
    }
  });

  it("passes Phase A3 gear-train coupling, obstructed stall, rack-and-pinion, invalid coupling/drive rejection, and adaptive contact solref", { timeout: 180_000 }, async () => {
    const makeGearTrainCode = (withStopPin: boolean) => `from math import cos, radians, sin
from build123d import *
from ocp_vscode import show

# Fixed baseplate + two shafts (Z = 0..6 mm slab, gears float cleanly at Z = 8..16 mm).
base_slab = Pos(30, 0, 3) * Box(130, 100, 6)
shaft_drv = Pos(0, 0, 12) * Cylinder(3.5, 14)
shaft_flw = Pos(48, 0, 12) * Cylinder(3.5, 14)
pin_angle = radians(38.0)
pin_x = 48.0 + 42.0 * cos(pin_angle)
pin_y = 42.0 * sin(pin_angle)
${
  withStopPin
    ? `stop_pin = Pos(pin_x, pin_y, 12) * Cylinder(4.0, 14)
base = base_slab + shaft_drv + shaft_flw + stop_pin`
    : `base = base_slab + shaft_drv + shaft_flw`
}
base.label = "Gearbox base"

# 12-tooth driver gear centered at (0, 0, 12), module 2 mm (pitch radius 12 mm).
with BuildPart() as drv_bp:
    with BuildSketch(Plane.XY.offset(8)):
        Circle(10.5)
        with PolarLocations(11.8, 12):
            Rectangle(3.0, 2.6)
        Circle(3.8, mode=Mode.SUBTRACT)
    extrude(amount=8)
drv_gear = drv_bp.part
drv_gear.label = "12T driver gear"

# 36-tooth follower gear centered at (48, 0, 12), module 2 mm (pitch radius 36 mm) + outer stop lug along +Y.
with BuildPart() as flw_bp:
    with BuildSketch(Plane.XY.offset(8)):
        Circle(34.5)
        with PolarLocations(35.8, 36):
            Rectangle(3.0, 2.6)
        Circle(3.8, mode=Mode.SUBTRACT)
    extrude(amount=8)
flw_gear = Pos(48, 0, 0) * flw_bp.part + Pos(48, 41.0, 12) * Box(8, 12, 8)
flw_gear.label = "36T follower gear"

base_cols = [col_box((30, 0, 3), (65, 50, 3))${withStopPin ? ", col_cylinder((pin_x, pin_y, 12), 4.0, 6.0)" : ""}]
b_base = rigid_body(base, fixed=True, collision=base_cols, label="Gearbox base")
b_drv = rigid_body(drv_gear, mass_g=12, friction=0.35, collision=[col_cylinder((0, 0, 12), 11.4, 4.0)], label="12T driver gear")
b_flw = rigid_body(
    flw_gear,
    mass_g=48,
    friction=0.35,
    collision=[col_cylinder((48, 0, 12), 35.0, 4.0), col_box((48, 41.0, 12), (4.0, 6.0, 4.0))],
    label="36T follower gear",
)

j_drv = joint(b_drv, kind="hinge", axis=(0, 0, 1), anchor=(0, 0, 12), parent=b_base, damping=0.0005, label="Driver shaft")
j_flw = joint(b_flw, kind="hinge", axis=(0, 0, 1), anchor=(48, 0, 12), parent=b_base, damping=0.0005, collide_parent=True, label="Follower shaft")
couple(j_drv, j_flw, ratio=-12 / 36, label="12T:36T spur mesh")

${
  withStopPin
    ? `trial(
    "Obstructed follower stall",
    action="drive",
    target=j_drv,
    observe=j_flw,
    target_deg=360,
    max_torque_nm=0.06,
    speed=240,
    settle_ms=100,
    run_ms=2600,
    expect={"stalled": True, "max_contact_force_n": 30},
)`
    : `trial(
    "Unobstructed 12T->36T drive",
    action="drive",
    target=j_drv,
    observe=j_flw,
    target_deg=360,
    max_torque_nm=0.06,
    speed=240,
    settle_ms=100,
    run_ms=2600,
    expect={
        "joint_final_min": 359,
        "joint_final_max": 361,
        "observed_final_min": -121,
        "observed_final_max": -119,
        "stalled": False,
    },
)`
}

show(Compound(children=[base, drv_gear, flw_gear], label="12T:36T spur gear train"))
`;

    // a1. Unobstructed 12T -> 36T spur gear train: +360 deg driver yields -120 deg +/- 1 deg follower.
    const freeDoc = await getSession(`phys-gear-free-${Date.now()}`);
    const freeBuilt = await mutateCode(freeDoc, () => makeGearTrainCode(false), "build unobstructed 12T->36T gear train");
    expect(freeBuilt.ok, freeBuilt.ok ? "" : freeBuilt.error).toBe(true);
    const freeScene = await compilePhysicsScene(freeDoc);
    expect(freeScene.couplings).toHaveLength(1);
    expect(freeScene.couplings[0]!.error).toBeUndefined();
    expect(freeScene.warnings).toHaveLength(0);
    // d. Thick >= 3 mm gear-train scene gets compliant adaptive solref (> 0.0008 s).
    expect(freeScene.contactSolrefTime).toBeGreaterThan(0.0008);
    expect(freeScene.mjcf).toContain("<equality>");

    const freeReports = await runHeadlessTrials(freeScene);
    expect(freeReports).toHaveLength(1);
    const freeRep = freeReports[0]!;
    expect(freeRep.initialPenetrations).toHaveLength(0);
    expect(freeRep.passed, freeRep.notes.join("; ")).toBe(true);
    expect(freeRep.stalled).toBe(false);
    expect(freeRep.jointFinal!).toBeGreaterThanOrEqual(359);
    expect(freeRep.jointFinal!).toBeLessThanOrEqual(361);
    expect(freeRep.observedJointFinal!).toBeGreaterThanOrEqual(-121);
    expect(freeRep.observedJointFinal!).toBeLessThanOrEqual(-119);

    // a2. Obstructed stall variant: fixed stop pin blocks follower lug around -40 deg with bounded contact force (< 30 N).
    const stallDoc = await getSession(`phys-gear-stall-${Date.now()}`);
    const stallBuilt = await mutateCode(stallDoc, () => makeGearTrainCode(true), "build obstructed 12T->36T gear train");
    expect(stallBuilt.ok, stallBuilt.ok ? "" : stallBuilt.error).toBe(true);
    const stallScene = await compilePhysicsScene(stallDoc);
    expect(stallScene.contactSolrefTime).toBeGreaterThan(0.0008);

    const stallReports = await runHeadlessTrials(stallScene);
    expect(stallReports).toHaveLength(1);
    const stallRep = stallReports[0]!;
    expect(stallRep.initialPenetrations).toHaveLength(0);
    expect(stallRep.passed, stallRep.notes.join("; ")).toBe(true);
    expect(stallRep.stalled).toBe(true);
    expect(Number.isFinite(stallRep.jointFinal!)).toBe(true);
    expect(Number.isFinite(stallRep.observedJointFinal!)).toBe(true);
    // Follower stopped near -40 deg (well short of -120 deg, zero tunneling past the pin).
    expect(stallRep.observedJointFinal!).toBeGreaterThan(-60);
    expect(stallRep.observedJointFinal!).toBeLessThan(-25);
    expect(Math.abs(stallRep.observedJointFinal! - (-12 / 36) * stallRep.jointFinal!)).toBeLessThan(3);
    expect(Number.isFinite(stallRep.peakContactForceN)).toBe(true);
    expect(stallRep.peakContactForceN).toBeGreaterThan(0.5);
    expect(stallRep.peakContactForceN).toBeLessThan(30);

    // b. Hinge-to-Slide Rack-and-Pinion coupling: ratio = 0.1 mm/deg, 360 deg pinion -> 36.0 mm +/- 0.8 mm slide.
    const rackCode = `from build123d import *
from ocp_vscode import show

rail = Pos(20, 0, 3) * Box(120, 50, 6)
rail.label = "Rack rail"
pinion = Pos(0, 0, 12) * Cylinder(10, 8)
pinion.label = "Pinion"
rack = Pos(0, 18, 12) * Box(30, 8, 8)
rack.label = "Rack bar"

b_rail = rigid_body(rail, fixed=True, label="Rack rail")
b_pin = rigid_body(pinion, mass_g=10, collision=[col_cylinder((0, 0, 12), 10.0, 4.0)], label="Pinion")
b_rack = rigid_body(rack, mass_g=20, collision=[col_box((0, 18, 12), (15.0, 4.0, 4.0))], label="Rack bar")

j_pin = joint(b_pin, kind="hinge", axis=(0, 0, 1), anchor=(0, 0, 12), parent=b_rail, damping=0.0005, label="Pinion shaft")
j_rack = joint(b_rack, kind="slide", axis=(1, 0, 0), anchor=(0, 18, 12), parent=b_rail, range=(-10, 60), damping=0.05, label="Rack slide")
couple(j_pin, j_rack, ratio=0.1, label="Rack & pinion")

trial(
    "Drive rack and pinion",
    action="drive",
    target=j_pin,
    observe=j_rack,
    target_deg=360,
    max_torque_nm=0.08,
    speed=240,
    settle_ms=100,
    run_ms=2600,
    expect={
        "joint_final_min": 358,
        "joint_final_max": 362,
        "observed_final_min": 35.2,
        "observed_final_max": 36.8,
        "stalled": False,
    },
)
show(Compound(children=[rail, pinion, rack], label="Rack and pinion"))
`;
    const rackDoc = await getSession(`phys-rack-${Date.now()}`);
    const rackBuilt = await mutateCode(rackDoc, () => rackCode, "build rack and pinion");
    expect(rackBuilt.ok, rackBuilt.ok ? "" : rackBuilt.error).toBe(true);
    const rackScene = await compilePhysicsScene(rackDoc);
    const rackReports = await runHeadlessTrials(rackScene);
    expect(rackReports).toHaveLength(1);
    const rackRep = rackReports[0]!;
    expect(rackRep.initialPenetrations).toHaveLength(0);
    expect(rackRep.passed, rackRep.notes.join("; ")).toBe(true);
    expect(rackRep.stalled).toBe(false);
    expect(rackRep.observedJointFinal!).toBeGreaterThanOrEqual(35.2);
    expect(rackRep.observedJointFinal!).toBeLessThanOrEqual(36.8);

    // c. Invalid coupling & invalid drive trial rejections + tooth-clash compiler warning.
    const makeCouplingEdgeCode = (extra: string) => `from build123d import *
from ocp_vscode import show

base = Pos(20, 0, 3) * Box(120, 60, 6)
a = Pos(0, 0, 12) * Cylinder(10, 8)
b = Pos(30, 0, 12) * Cylinder(10, 8)
ball_part = Pos(60, 0, 16) * Sphere(6)
b_base = rigid_body(base, fixed=True, label="Base")
b_a = rigid_body(a, mass_g=10, label="Gear A")
b_b = rigid_body(b, mass_g=10, label="Gear B")
b_ball = rigid_body(ball_part, mass_g=8, label="Ball knob")
j_a = joint(b_a, kind="hinge", axis=(0, 0, 1), anchor=(0, 0, 12), parent=b_base, label="Joint A")
j_b = joint(b_b, kind="hinge", axis=(0, 0, 1), anchor=(30, 0, 12), parent=b_base, label="Joint B")
j_ball = joint(b_ball, kind="ball", anchor=(60, 0, 16), parent=b_base, label="Ball joint")
${extra}
show(Compound(children=[base, a, b, ball_part], label="Coupling edge cases"))
`;

    // c1. Invalid drive trials: missing target_deg on hinge & drive targeting ball joint.
    const badDriveDoc = await getSession(`phys-baddrive-${Date.now()}`);
    expect(
      (
        await mutateCode(
          badDriveDoc,
          () =>
            makeCouplingEdgeCode(`
trial("Drive missing target_deg", action="drive", target=j_a, settle_ms=50, run_ms=300, expect={"stalled": False})
trial("Drive ball joint", action="drive", target=j_ball, target_deg=30, settle_ms=50, run_ms=300, expect={"stalled": False})
`),
          "build invalid drive trials",
        )
      ).ok,
    ).toBe(true);
    const badDriveScene = await compilePhysicsScene(badDriveDoc);
    const badDriveReports = await runHeadlessTrials(badDriveScene);
    expect(badDriveReports[0]!.passed).toBe(false);
    expect(badDriveReports[0]!.notes.join(" ")).toMatch(/target_deg/i);
    expect(badDriveReports[1]!.passed).toBe(false);
    expect(badDriveReports[1]!.notes.join(" ")).toMatch(/ball/i);

    // c2. Self-coupling must reject honestly.
    const selfCplDoc = await getSession(`phys-selfcpl-${Date.now()}`);
    expect(
      (
        await mutateCode(
          selfCplDoc,
          () =>
            makeCouplingEdgeCode(`
couple(j_a, j_a, ratio=-1, label="Self couple")
trial("Self couple drive", action="drive", target=j_a, target_deg=90, settle_ms=50, run_ms=300, expect={"stalled": False})
`),
          "build self coupling",
        )
      ).ok,
    ).toBe(true);
    const selfCplScene = await compilePhysicsScene(selfCplDoc);
    expect(selfCplScene.couplings[0]!.error).toMatch(/same joint/i);
    const selfCplReports = await runHeadlessTrials(selfCplScene);
    expect(selfCplReports[0]!.passed).toBe(false);
    expect(selfCplReports[0]!.notes.join(" ")).toMatch(/same joint/i);

    // c3. Unknown follower joint coupling must reject honestly.
    const unkCplDoc = await getSession(`phys-unkcpl-${Date.now()}`);
    expect(
      (
        await mutateCode(
          unkCplDoc,
          () =>
            makeCouplingEdgeCode(`
couple(j_a, "nonexistent_follower", ratio=-1, label="Unknown follower")
trial("Unknown follower drive", action="drive", target=j_a, target_deg=90, settle_ms=50, run_ms=300, expect={"stalled": False})
`),
          "build unknown follower coupling",
        )
      ).ok,
    ).toBe(true);
    const unkCplScene = await compilePhysicsScene(unkCplDoc);
    expect(unkCplScene.couplings[0]!.error).toMatch(/no declared joint|not found/i);
    const unkCplReports = await runHeadlessTrials(unkCplScene);
    expect(unkCplReports[0]!.passed).toBe(false);
    expect(unkCplReports[0]!.notes.join(" ")).toMatch(/no declared joint|not found/i);

    // c4. Ball joint coupling must reject honestly.
    const ballCplDoc = await getSession(`phys-ballcpl-${Date.now()}`);
    expect(
      (
        await mutateCode(
          ballCplDoc,
          () =>
            makeCouplingEdgeCode(`
couple(j_a, j_ball, ratio=-1, label="Ball couple")
trial("Ball couple drive", action="drive", target=j_a, target_deg=90, settle_ms=50, run_ms=300, expect={"stalled": False})
`),
          "build ball coupling",
        )
      ).ok,
    ).toBe(true);
    const ballCplScene = await compilePhysicsScene(ballCplDoc);
    expect(ballCplScene.couplings[0]!.error).toMatch(/ball joint/i);
    const ballCplReports = await runHeadlessTrials(ballCplScene);
    expect(ballCplReports[0]!.passed).toBe(false);
    expect(ballCplReports[0]!.notes.join(" ")).toMatch(/ball joint/i);

    // c5. Coupled bodies with explicit contact_pair emit the tooth-clash compiler warning.
    const clashDoc = await getSession(`phys-clash-${Date.now()}`);
    expect(
      (
        await mutateCode(
          clashDoc,
          () =>
            makeCouplingEdgeCode(`
couple(j_a, j_b, ratio=-1, label="Tooth clash pair")
contact_pair(b_a, b_b)
`),
          "build coupled bodies with contact_pair",
        )
      ).ok,
    ).toBe(true);
    const clashScene = await compilePhysicsScene(clashDoc);
    expect(clashScene.warnings.some((w) => /avoid colliding gear teeth alongside kinematic joint equality/i.test(w))).toBe(true);
  });

  it("fixes PR #14 review findings: zero WASM contact leak, fixed-parent <exclude>, vertical rack-and-pinion, motor drive force/stall, thin-tray retention, carried payload, spawn-pose point, and strict validation", { timeout: 180_000 }, async () => {
    const mj = await loadMujoco();

    // 1. P1-1: Zero Embind memory leak while holding a body with many active contacts AND across create/close cycles.
    const leakCode = `from build123d import *
from ocp_vscode import show

parts = []
for i in range(7):
    b = Pos((i - 3) * 28, 0, 10) * Box(20, 20, 20)
    b.label = f"Block {i}"
    rigid_body(b, mass_g=25, collision=[col_box(((i - 3) * 28, 0, 10), (10, 10, 10))], label=f"Block {i}")
    parts.append(b)
show(Compound(children=parts, label="Seven blocks"))
`;
    const leakDoc = await getSession(`phys-p1-leak-${Date.now()}`);
    expect((await mutateCode(leakDoc, () => leakCode, "build seven blocks")).ok).toBe(true);
    const leakScene = await compilePhysicsScene(leakDoc);
    const leakSim = createPhysicsSim(mj, leakScene);
    try {
      leakSim.step(200);
      const firstId = leakScene.bodies[0]!.id;
      const b0 = leakScene.bodies[0]!;
      expect(leakSim.grab(firstId, [b0.com[0], b0.com[1], b0.com[2]])).toBe(true);
      leakSim.moveGrab([b0.com[0], b0.com[1], b0.com[2] + 45]);
      leakSim.step(50);
      const bytesBefore = leakSim.data.qpos.buffer.byteLength;
      // 3,000 grabbed ticks with 6 floor blocks (~24 active contacts/step) previously grew WASM heap > 600 MB.
      leakSim.step(3000);
      const bytesAfter = leakSim.data.qpos.buffer.byteLength;
      expect(bytesAfter).toBeLessThanOrEqual(bytesBefore + 2 * 1024 * 1024);
    } finally {
      leakSim.close();
    }
    const baseHeapBytes = (() => {
      const s = createPhysicsSim(mj, leakScene);
      const n = s.data.qpos.buffer.byteLength;
      s.close();
      return n;
    })();
    for (let cycle = 0; cycle < 40; cycle++) {
      const s = createPhysicsSim(mj, leakScene);
      s.step(5);
      s.close();
    }
    const postCycleBytes = (() => {
      const s = createPhysicsSim(mj, leakScene);
      const n = s.data.qpos.buffer.byteLength;
      s.close();
      return n;
    })();
    expect(postCycleBytes).toBeLessThanOrEqual(baseHeapBytes + 4 * 1024 * 1024);

    // 2. P1-2: Fixed parent + hinged child shaft-in-hole emits <exclude> so it turns cleanly without exploding.
    const fixedParentCode = `from build123d import *
from ocp_vscode import show

base = Box(60, 60, 20) - Cylinder(3.2, 20)
base.label = "Bracket"
knob = Pos(0, 0, 16) * Cylinder(12, 8) + Pos(0, 0, 2) * Cylinder(3.0, 20)
knob.label = "Knob"
b0 = rigid_body(base, fixed=True, label="Bracket")
b1 = rigid_body(knob, label="Knob")
j = joint(b1, kind="hinge", axis=(0, 0, 1), anchor=(0, 0, 0), parent=b0, damping=0.001)
trial("Turn", action="turn", target=j, torque_nm=0.02, duration_ms=300, run_ms=600, expect={"min_travel": 90})
trial("Unforced rest", action="drop", target=j, run_ms=400, expect={"joint_final_min": -1, "joint_final_max": 1})
show(Compound(children=[base, knob], label="Fixed bracket with shaft knob"))
`;
    const fpDoc = await getSession(`phys-p1-fixedparent-${Date.now()}`);
    expect((await mutateCode(fpDoc, () => fixedParentCode, "build fixed parent shaft knob")).ok).toBe(true);
    const fpScene = await compilePhysicsScene(fpDoc);
    expect(fpScene.mjcf).toContain("<exclude");
    const fpReports = await runHeadlessTrials(fpScene);
    expect(fpReports[0]!.passed, fpReports[0]!.notes.join("; ")).toBe(true);
    expect(fpReports[0]!.peakContactForceN).toBeLessThan(1);
    expect(fpReports[0]!.jointFinal!).toBeGreaterThan(150);
    expect(fpReports[1]!.passed, fpReports[1]!.notes.join("; ")).toBe(true);
    expect(Math.abs(fpReports[1]!.jointFinal!)).toBeLessThan(0.5);

    // 3. P1-3: Vertical rack-and-pinion lifts against gravity AND stalls cleanly on its rack stop.
    const vertRackCode = `from build123d import *
from ocp_vscode import show

rail = Pos(0, 40, 5) * Box(120, 20, 10)
rail.label = "Rail"
pinion = Pos(0, 0, 60) * Rot(90, 0, 0) * Cylinder(8, 8)
pinion.label = "Pinion"
rack = Pos(30, 0, 60) * Box(8, 8, 60)
rack.label = "Rack"
b0 = rigid_body(rail, fixed=True, label="Rail")
b1 = rigid_body(pinion, label="Pinion")
b2 = rigid_body(rack, label="Rack")
j1 = joint(b1, kind="hinge", axis=(0, 1, 0), anchor=(0, 0, 60), parent=b0, damping=0.0005)
j2 = joint(b2, kind="slide", axis=(0, 0, 1), anchor=(30, 0, 60), parent=b0, range=(-20, 20), damping=0.01)
couple(j1, j2, ratio=0.1, label="Vertical rack")
trial("Lift", action="drive", target=j1, observe=j2, target_deg=200, max_torque_nm=0.06, speed=180, run_ms=2200,
      expect={"observed_final_min": 19, "observed_final_max": 20.5, "stalled": False})
trial("Stop stall", action="drive", target=j1, observe=j2, target_deg=360, max_torque_nm=0.06, speed=180, run_ms=2600,
      expect={"observed_final_min": 19, "observed_final_max": 20.5, "joint_final_max": 225, "stalled": True})
show(Compound(children=[rail, pinion, rack], label="Vertical rack and pinion"))
`;
    const vrDoc = await getSession(`phys-p1-vertrack-${Date.now()}`);
    expect((await mutateCode(vrDoc, () => vertRackCode, "build vertical rack")).ok).toBe(true);
    const vrScene = await compilePhysicsScene(vrDoc);
    const vrReports = await runHeadlessTrials(vrScene);
    expect(vrReports[0]!.passed, vrReports[0]!.notes.join("; ")).toBe(true);
    expect(vrReports[0]!.observedJointFinal!).toBeGreaterThanOrEqual(19);
    expect(vrReports[1]!.passed, vrReports[1]!.notes.join("; ")).toBe(true);
    expect(vrReports[1]!.stalled).toBe(true);
    expect(vrReports[1]!.jointFinal!).toBeLessThan(225);

    // 4. P1-4: action="drive" reaches full declared force on vertical slides & reports stalls honestly across 0.05..0.5 Nm and slow frictional drives.
    const driveCode = `from build123d import *
from ocp_vscode import show

frame = Pos(0, 0, 5) * Box(140, 60, 10)
wall = Pos(50, 14, 24) * Box(8, 12, 24)
base = frame + wall
base.label = "Base"
s100 = Pos(-40, 0, 25) * Box(16, 16, 16)
s100.label = "Slide 100g"
s20 = Pos(-15, 0, 25) * Box(12, 12, 12)
s20.label = "Slide 20g"
arm = Pos(35, 0, 24) * Box(30, 8, 8)
arm.label = "Blocked arm"
fric_knob = Pos(0, -20, 24) * Cylinder(12, 10)
fric_knob.label = "Friction knob"

b_base = rigid_body(base, fixed=True, collision=[col_box((0, 0, 5), (70, 30, 5)), col_box((50, 14, 24), (4, 6, 12))], label="Base")
b_s100 = rigid_body(s100, mass_g=100, collision=[col_box((-40, 0, 25), (8, 8, 8))], label="Slide 100g")
b_s20 = rigid_body(s20, mass_g=20, collision=[col_box((-15, 0, 25), (6, 6, 6))], label="Slide 20g")
b_arm = rigid_body(arm, mass_g=15, collision=[col_box((35, 0, 24), (15, 4, 4))], label="Blocked arm")
b_fk = rigid_body(fric_knob, mass_g=25, collision=[col_cylinder((0, -20, 24), 12, 5)], label="Friction knob")

j_s100 = joint(b_s100, kind="slide", axis=(0, 0, 1), anchor=(-40, 0, 25), parent=b_base, range=(0, 40), damping=0.02)
j_s20 = joint(b_s20, kind="slide", axis=(0, 0, 1), anchor=(-15, 0, 25), parent=b_base, range=(0, 40), damping=0.01)
j_arm = joint(b_arm, kind="hinge", axis=(0, 0, 1), anchor=(20, 0, 24), parent=b_base, damping=0.0005, collide_parent=True)
j_fk = joint(b_fk, kind="hinge", axis=(0, 0, 1), anchor=(0, -20, 24), parent=b_base, frictionloss=0.05, damping=0.0005)

trial("Lift 100g", action="drive", target=j_s100, target_mm=30, max_force_n=6, speed=60, run_ms=1400,
      expect={"joint_final_min": 29, "joint_final_max": 31, "stalled": False})
trial("Lift 20g", action="drive", target=j_s20, target_mm=30, max_force_n=6, speed=60, run_ms=1400,
      expect={"joint_final_min": 29.5, "joint_final_max": 30.5, "stalled": False})
trial("Wall stall 0.05Nm", action="drive", target=j_arm, target_deg=90, max_torque_nm=0.05, speed=120, run_ms=1200,
      expect={"stalled": True})
trial("Wall stall 0.50Nm", action="drive", target=j_arm, target_deg=90, max_torque_nm=0.5, speed=120, run_ms=1200,
      expect={"stalled": True})
trial("Friction 0.50Nm", action="drive", target=j_fk, target_deg=30, max_torque_nm=0.5, speed=90, run_ms=1400,
      expect={"joint_final_min": 29, "joint_final_max": 31, "stalled": False})
trial("Slow friction 8deg/s", action="drive", target=j_fk, target_deg=30, max_torque_nm=0.055, speed=8, run_ms=5200,
      expect={"joint_final_min": 28.5, "joint_final_max": 31.5, "stalled": False})
show(Compound(children=[base, s100, s20, arm, fric_knob], label="Motor drive suite"))
`;
    const drvDoc = await getSession(`phys-p1-drive-${Date.now()}`);
    expect((await mutateCode(drvDoc, () => driveCode, "build motor drive suite")).ok).toBe(true);
    const drvScene = await compilePhysicsScene(drvDoc);
    const drvReports = await runHeadlessTrials(drvScene);
    for (const r of drvReports) {
      expect(r.passed, `${r.name}: ${r.notes.join("; ")} (final=${r.jointFinal}, stalled=${r.stalled})`).toBe(true);
    }

    // 5. P2-2 + P2-9: Thin 1.6 mm tray floor retains resting AND 100 mm dropped props, and lifting a 20 g tray lifts its 100 g payload.
    const trayCode = `from build123d import *
from ocp_vscode import show

tray = (Pos(0, 0, 6) * Box(80, 80, 12)) - (Pos(0, 0, 7.6) * Box(74, 74, 12))
tray.label = "Thin tray"
b_tray = rigid_body(
    tray,
    mass_g=20,
    collision=[
        col_box((0, 0, 0.8), (40, 40, 0.8)),
        col_box((-38.5, 0, 6), (1.5, 40, 6)),
        col_box((38.5, 0, 6), (1.5, 40, 6)),
        col_box((0, -38.5, 6), (40, 1.5, 6)),
        col_box((0, 38.5, 6), (40, 1.5, 6)),
    ],
    label="Thin tray",
)
p_rest = prop("box", size=(12, 12, 8), pos=(0, 0, 9.8), mass_g=100, label="Heavy block")
trial("Thin floor retention", action="drop", target=b_tray, run_ms=700, expect={"retained_count": 1})
spawn_pose("High drop", {p_rest: {"offset": (0, 0, 100)}})
trial("100mm drop retention", action="drop", target=b_tray, spawn_pose="High drop", run_ms=1100, expect={"retained_count": 1})
show(tray)
`;
    const trayDoc = await getSession(`phys-p2-tray-${Date.now()}`);
    expect((await mutateCode(trayDoc, () => trayCode, "build thin tray")).ok).toBe(true);
    const trayScene = await compilePhysicsScene(trayDoc);
    const trayReports = await runHeadlessTrials(trayScene);
    expect(trayReports[0]!.passed, trayReports[0]!.notes.join("; ")).toBe(true);
    expect(trayReports[0]!.retainedProps).toBe(1);
    expect(trayReports[1]!.passed, trayReports[1]!.notes.join("; ")).toBe(true);
    expect(trayReports[1]!.retainedProps).toBe(1);

    // P2-9: Grabbing the 20 g tray with the 100 g block sitting inside lifts both ~50 mm cleanly!
    const traySim = createPhysicsSim(mj, trayScene);
    try {
      traySim.step(250);
      const trayId = trayScene.bodies[0]!.id;
      const zBefore = traySim.snapshot().bodies[0]!.posMm[2];
      expect(traySim.grab(trayId, [0, 0, zBefore])).toBe(true);
      for (let i = 1; i <= 20; i++) {
        traySim.moveGrab([0, 0, zBefore + i * 2.5]);
        traySim.step(20);
      }
      const liftedSnap = traySim.step(500);
      const zAfter = liftedSnap.bodies[0]!.posMm[2];
      expect(zAfter - zBefore).toBeGreaterThan(42);
    } finally {
      traySim.close();
    }

    // 6. P2-8: Trial `point` tracks `spawn_pose` instead of turning into a 300 mm lever arm.
    const pointPoseCode = `from build123d import *
from ocp_vscode import show

blk = Pos(0, 0, 10) * Box(20, 20, 20)
blk.label = "Block"
b = rigid_body(blk, mass_g=50, label="Block")
spawn_pose("Shifted", {b: {"offset": (300, 0, 0)}})
trial("Push rest", action="push", target=b, force_n=0.3, dir=(0, 1, 0), at=(0, 0, 10), run_ms=500, expect={"max_tilt_deg": 5})
trial("Push shifted", action="push", target=b, force_n=0.3, dir=(0, 1, 0), at=(0, 0, 10), spawn_pose="Shifted", run_ms=500, expect={"max_tilt_deg": 5})
show(blk)
`;
    const ptDoc = await getSession(`phys-p2-point-${Date.now()}`);
    expect((await mutateCode(ptDoc, () => pointPoseCode, "build point spawn pose")).ok).toBe(true);
    const ptScene = await compilePhysicsScene(ptDoc);
    const ptReports = await runHeadlessTrials(ptScene);
    expect(ptReports[0]!.passed, ptReports[0]!.notes.join("; ")).toBe(true);
    expect(ptReports[1]!.passed, ptReports[1]!.notes.join("; ")).toBe(true);
    expect(ptReports[1]!.peakTiltDeg).toBeLessThan(2);

    // 7. P2-4 + P2-5 + P2-6 + P2-7: Non-finite values fail Python cleanly; duplicate joints, bad refs, unknown materials & unclaimed solids report honestly.
    const infDoc = await getSession(`phys-p2-inf-${Date.now()}`);
    const infBuilt = await mutateCode(
      infDoc,
      () => `from build123d import *
from ocp_vscode import show
a = Pos(0, 0, 10) * Box(20, 20, 20)
b = rigid_body(a, label="Box")
joint(b, kind="hinge", range=(0, float("inf")))
show(a)
`,
      "build non-finite joint range",
    );
    expect(infBuilt.ok).toBe(false);
    expect(infBuilt.ok ? "" : infBuilt.error).toMatch(/finite/i);

    const dupJointDoc = await getSession(`phys-p2-dupj-${Date.now()}`);
    expect(
      (
        await mutateCode(
          dupJointDoc,
          () => `from build123d import *
from ocp_vscode import show
base = Pos(0, 0, 5) * Box(60, 60, 10)
part = Pos(0, 0, 20) * Box(12, 12, 12)
unclaimed = Pos(0, 0, 35) * Box(8, 8, 8)
b0 = rigid_body(base, fixed=True, label="Base")
b1 = rigid_body(part, material="Titanium", label="Part")
joint(b1, kind="hinge", axis=(0, 0, 1), anchor=(0, 0, 20), parent=b0, label="J1")
joint(b1, kind="slide", axis=(0, 0, 1), anchor=(0, 0, 20), parent=b0, label="J2")
trial("Check", action="drop", target=b1, run_ms=200)
show(Compound(children=[base, part, unclaimed], label="Validation test"))
`,
          "build duplicate joint and warnings",
        )
      ).ok,
    ).toBe(true);
    const dupScene = await compilePhysicsScene(dupJointDoc);
    expect(dupScene.validationErrors?.some((e) => /duplicate joint/i.test(e))).toBe(true);
    expect(dupScene.warnings.some((w) => /Titanium/i.test(w))).toBe(true);
    expect(dupScene.warnings.some((w) => /no rigid_body\(\)/i.test(w))).toBe(true);
    const dupReports = await runHeadlessTrials(dupScene);
    expect(dupReports[0]!.passed).toBe(false);
  });

  it("fixes PR #14 round-2 findings N1-N10: default-damping couplings, auto-reset divergence, rotated prop points, shared supports, heavy platter stall, body-prop pairs, loaded handle lifts, prop-target retention, light sprung buttons, and strict schema", { timeout: 180_000 }, async () => {
    const mj = await loadMujoco();

    // N1: Default damping=0.02 on light pinion + rack (natural & 60 g), non-zero offset, and r5->r50 1:10 gear train.
    const makeN1Rack = (extraRackArg: string, offset = 0, drvDamp = 0.02, ratioExpr = "3.14159265 * 8 / 180") => `from build123d import *
from ocp_vscode import show
base = Pos(0, 60, 5) * Box(200, 20, 10)
pinion = Pos(0, 0, 60) * Rot(90, 0, 0) * Cylinder(8, 10)
rack = Pos(80, 0, 60) * Box(80, 8, 8)
b0 = rigid_body(base, fixed=True, label="Base")
b1 = rigid_body(pinion, label="Pinion")
b2 = rigid_body(rack, ${extraRackArg}label="Rack")
j1 = joint(b1, kind="hinge", axis=(0, 1, 0), anchor=(0, 0, 60), parent=b0, damping=${drvDamp})
j2 = joint(b2, kind="slide", axis=(1, 0, 0), anchor=(80, 0, 60), parent=b0, damping=0.02)
couple(j1, j2, ratio=${ratioExpr}, offset=${offset})
trial("Drive", action="drive", target=j1, observe=j2, target_deg=100, max_torque_nm=0.3, speed=180, run_ms=1500,
      expect={"joint_final_min": 95, "joint_final_max": 105, "stalled": False})
show(Compound(children=[base, pinion, rack], label="N1 rack"))
`;
    const rNatDoc = await getSession(`phys-n1-nat-${Date.now()}`);
    expect((await mutateCode(rNatDoc, () => makeN1Rack(""), "N1 natural rack")).ok).toBe(true);
    const rNatRep = (await runHeadlessTrials(await compilePhysicsScene(rNatDoc)))[0]!;
    expect(rNatRep.passed, rNatRep.notes.join("; ")).toBe(true);
    expect(rNatRep.observedJointFinal!).toBeGreaterThan(13.2);
    expect(rNatRep.observedJointFinal!).toBeLessThan(14.7);

    const r60Doc = await getSession(`phys-n1-60g-${Date.now()}`);
    expect((await mutateCode(r60Doc, () => makeN1Rack("mass_g=60, "), "N1 60g rack")).ok).toBe(true);
    const r60Rep = (await runHeadlessTrials(await compilePhysicsScene(r60Doc)))[0]!;
    expect(r60Rep.passed, r60Rep.notes.join("; ")).toBe(true);
    expect(r60Rep.observedJointFinal!).toBeGreaterThan(13.2);
    expect(r60Rep.observedJointFinal!).toBeLessThan(14.7);

    const rOffDoc = await getSession(`phys-n1-off-${Date.now()}`);
    expect((await mutateCode(rOffDoc, () => makeN1Rack("mass_g=50, ", 0.5, 0.0005, "0.1"), "N1 offset rack")).ok).toBe(true);
    const rOffRep = (await runHeadlessTrials(await compilePhysicsScene(rOffDoc)))[0]!;
    expect(rOffRep.passed, rOffRep.notes.join("; ")).toBe(true);
    expect(rOffRep.observedJointFinal!).toBeGreaterThan(10.0);
    expect(rOffRep.observedJointFinal!).toBeLessThan(11.0);

    // N1 gear reduction r5 -> r50 (`ratio=-10/100`) at default damping=0.02.
    const g10Doc = await getSession(`phys-n1-g10-${Date.now()}`);
    expect(
      (
        await mutateCode(
          g10Doc,
          () => `from build123d import *
from ocp_vscode import show
base = Pos(25, 0, 5) * Box(140, 120, 10)
g1 = Pos(0, 0, 20) * Cylinder(5, 6)
g2 = Pos(55, 0, 20) * Cylinder(50, 6)
b0 = rigid_body(base, fixed=True, label="Base")
b1 = rigid_body(g1, label="Small gear")
b2 = rigid_body(g2, label="Big gear")
j1 = joint(b1, kind="hinge", axis=(0, 0, 1), anchor=(0, 0, 20), parent=b0)
j2 = joint(b2, kind="hinge", axis=(0, 0, 1), anchor=(55, 0, 20), parent=b0)
couple(j1, j2, ratio=-10 / 100)
trial("Drive 1:10", action="drive", target=j1, observe=j2, target_deg=360, max_torque_nm=0.2, speed=180, run_ms=2600,
      expect={"joint_final_min": 357, "joint_final_max": 363, "observed_final_min": -37, "observed_final_max": -35, "stalled": False})
show(Compound(children=[base, g1, g2], label="1:10 gears"))
`,
          "N1 1:10 gears",
        )
      ).ok,
    ).toBe(true);
    const g10Rep = (await runHeadlessTrials(await compilePhysicsScene(g10Doc)))[0]!;
    expect(g10Rep.passed, g10Rep.notes.join("; ")).toBe(true);

    // N2: MuJoCo auto-reset divergence MUST fail the trial instead of reporting Passed.
    const n2Doc = await getSession(`phys-n2-reset-${Date.now()}`);
    expect(
      (
        await mutateCode(
          n2Doc,
          () => `from build123d import *
from ocp_vscode import show
base = Pos(0, 0, 5) * Box(40, 40, 10)
lever = Pos(15, 0, 15) * Box(30, 6, 3)
b0 = rigid_body(base, fixed=True, label="Base")
b1 = rigid_body(lever, label="Tiny lever")
j = joint(b1, kind="hinge", axis=(0, 0, 1), anchor=(0, 0, 15), parent=b0, stiffness=50000, damping=0.0)
trial("Explode", action="turn", target=j, torque_nm=50, duration_ms=100, run_ms=400, expect={"min_travel": 1})
show(Compound(children=[base, lever], label="Diverging lever"))
`,
          "N2 diverging lever",
        )
      ).ok,
    ).toBe(true);
    const n2Rep = (await runHeadlessTrials(await compilePhysicsScene(n2Doc)))[0]!;
    expect(n2Rep.passed).toBe(false);
    expect(n2Rep.notes.join(" ")).toMatch(/diverged|auto-reset/i);

    // N3: Trial `point` on a rotated prop applies real lever torque instead of collapsing to center push.
    const n3Doc = await getSession(`phys-n3-rotprop-${Date.now()}`);
    expect(
      (
        await mutateCode(
          n3Doc,
          () => `from build123d import *
from ocp_vscode import show
pad = Pos(0, 0, -5) * Box(200, 100, 10)
rigid_body(pad, fixed=True, label="Pad")
rod = prop("cylinder", pos=(0, 0, 10.5), rot=(0, 90, 0), size=(10, 50), mass_g=40, label="Rod")
trial("Tip lift", action="push", target=rod, force_n=2.0, dir=(0, 0, 1), at=(50, 0, 10.5), duration_ms=80, settle_ms=100, run_ms=250)
show(pad)
`,
          "N3 rotated prop tip push",
        )
      ).ok,
    ).toBe(true);
    const n3Scene = await compilePhysicsScene(n3Doc);
    const n3Sim = createPhysicsSim(mj, n3Scene);
    try {
      n3Sim.reset(100);
      const qBefore = n3Sim.snapshot().propMatrices[0]!;
      n3Sim.applyPulse("prop_1", 2.0, [0, 0, 1], 80, [50, 0, 10.5]);
      n3Sim.step(80);
      const qAfter = n3Sim.snapshot().propMatrices[0]!;
      // Lifting the +X tip of the horizontal cylinder tilts its local Z axis (column 2 of world matrix) upward in Z (`r[8]`).
      expect(Math.abs(qAfter[8]! - qBefore[8]!)).toBeGreaterThan(0.15);
    } finally {
      n3Sim.close();
    }

    // N4: Holding one of two risers supporting a heavy 1500 g laptop does NOT launch the laptop.
    const n4Doc = await getSession(`phys-n4-shared-${Date.now()}`);
    expect(
      (
        await mutateCode(
          n4Doc,
          () => `from build123d import *
from ocp_vscode import show
r_left = Pos(-100, 0, 20) * Box(40, 120, 40)
r_right = Pos(100, 0, 20) * Box(40, 120, 40)
b_l = rigid_body(r_left, mass_g=60, label="Left riser")
b_r = rigid_body(r_right, mass_g=60, label="Right riser")
prop("box", pos=(0, 0, 48.2), size=(150, 90, 8), mass_g=1500, label="Laptop")
show(Compound(children=[r_left, r_right], label="Two risers"))
`,
          "N4 shared laptop risers",
        )
      ).ok,
    ).toBe(true);
    const n4Scene = await compilePhysicsScene(n4Doc);
    const n4Sim = createPhysicsSim(mj, n4Scene);
    try {
      n4Sim.step(300);
      const leftId = n4Scene.bodies[0]!.id;
      expect(n4Sim.holdBody(leftId, 3)).toBe(true);
      let maxRiserZ = 0;
      let maxLaptopZ = 0;
      for (let i = 0; i < 40; i++) {
        const snap = n4Sim.step(25);
        maxRiserZ = Math.max(maxRiserZ, snap.bodies[0]!.posMm[2]);
        maxLaptopZ = Math.max(maxLaptopZ, snap.propMatrices[0]![11]!);
      }
      // Left riser stays smoothly near 23 mm (never pogo-bouncing to 86 mm) and laptop stays seated near 50 mm!
      expect(maxRiserZ).toBeLessThan(30);
      expect(maxLaptopZ).toBeLessThan(60);
    } finally {
      n4Sim.close();
    }

    // N5: Heavy 2 kg Ø250 platter reaches 90° smoothly without false stall during overshoot turnaround.
    const n5Doc = await getSession(`phys-n5-platter-${Date.now()}`);
    expect(
      (
        await mutateCode(
          n5Doc,
          () => `from build123d import *
from ocp_vscode import show
base = Pos(0, 0, 5) * Box(100, 100, 10)
platter = Pos(0, 0, 20) * Cylinder(125, 10)
b0 = rigid_body(base, fixed=True, label="Base")
b1 = rigid_body(platter, mass_g=2000, label="Platter")
j = joint(b1, kind="hinge", axis=(0, 0, 1), anchor=(0, 0, 20), parent=b0, damping=0.0005)
trial("Turn platter", action="drive", target=j, target_deg=90, max_torque_nm=0.05, speed=60, run_ms=4000,
      expect={"joint_final_min": 89, "joint_final_max": 91, "stalled": False})
show(Compound(children=[base, platter], label="Heavy platter"))
`,
          "N5 heavy platter",
        )
      ).ok,
    ).toBe(true);
    const n5Rep = (await runHeadlessTrials(await compilePhysicsScene(n5Doc)))[0]!;
    expect(n5Rep.passed, `${n5Rep.notes.join("; ")} (final=${n5Rep.jointFinal}, stalled=${n5Rep.stalled})`).toBe(true);
    expect(n5Rep.stalled).toBe(false);

    // N6 + N8: `contact_pair(body, prop)` works cleanly, and `retained_count` counts both props when a trial targets one prop.
    const n68Doc = await getSession(`phys-n68-pair-prop-${Date.now()}`);
    expect(
      (
        await mutateCode(
          n68Doc,
          () => `from build123d import *
from ocp_vscode import show
tray = (Pos(0, 0, 6) * Box(100, 50, 12)) - (Pos(-24, 0, 8) * Box(40, 40, 12)) - (Pos(24, 0, 8) * Box(40, 40, 12))
b_tray = rigid_body(
    tray,
    fixed=True,
    collision=[
        col_box((0, 0, 1), (50, 25, 1)),
        col_box((0, 0, 6), (4, 25, 6)),
        col_box((-47, 0, 6), (3, 25, 6)),
        col_box((47, 0, 6), (3, 25, 6)),
        col_box((0, -22.5, 6), (50, 2.5, 6)),
        col_box((0, 22.5, 6), (50, 2.5, 6)),
    ],
    label="Dual pocket tray",
)
p1 = prop("box", pos=(-24, 0, 10.5), size=(8, 8, 8), mass_g=20, label="Cube A")
p2 = prop("box", pos=(24, 0, 10.5), size=(8, 8, 8), mass_g=20, label="Cube B")
contact_pair(b_tray, p1, friction=0.9)
trial("Nudge Cube A", action="push", target=p1, force_n=0.1, dir=(1, 0, 0), run_ms=500, expect={"retained_count": 2})
show(tray)
`,
          "N6+N8 body-prop pair and prop-target retention",
        )
      ).ok,
    ).toBe(true);
    const n68Scene = await compilePhysicsScene(n68Doc);
    expect(n68Scene.validationErrors ?? []).toHaveLength(0);
    expect(n68Scene.pairs).toHaveLength(1);
    const n68Rep = (await runHeadlessTrials(n68Scene))[0]!;
    expect(n68Rep.passed, n68Rep.notes.join("; ")).toBe(true);
    expect(n68Rep.retainedProps).toBe(2);

    // N7: Loaded 100 g caddy carrying 2x300 g blocks lifts cleanly by its 20 g hinged handle.
    const n7Doc = await getSession(`phys-n7-handle-${Date.now()}`);
    expect(
      (
        await mutateCode(
          n7Doc,
          () => `from build123d import *
from ocp_vscode import show
caddy = (Pos(0, 0, 12) * Box(100, 60, 24)) - (Pos(0, 0, 16) * Box(92, 52, 24))
handle = Pos(0, 0, 44) * Box(80, 10, 10)
b_cad = rigid_body(
    caddy,
    mass_g=100,
    collision=[
        col_box((0, 0, 2), (50, 30, 2)),
        col_box((-48, 0, 12), (2, 30, 12)),
        col_box((48, 0, 12), (2, 30, 12)),
        col_box((0, -28, 12), (50, 2, 12)),
        col_box((0, 28, 12), (50, 2, 12)),
    ],
    label="Caddy",
)
b_hdl = rigid_body(handle, mass_g=20, collision=[col_box((0, 0, 44), (40, 5, 5))], label="Handle")
joint(b_hdl, kind="hinge", axis=(1, 0, 0), anchor=(0, 0, 24), parent=b_cad, range=(-45, 45), damping=0.005, label="Handle hinge")
prop("box", pos=(-20, 0, 14.5), size=(14, 14, 10), mass_g=300, label="Weight 1")
prop("box", pos=(20, 0, 14.5), size=(14, 14, 10), mass_g=300, label="Weight 2")
show(Compound(children=[caddy, handle], label="Loaded caddy"))
`,
          "N7 loaded caddy hinged handle",
        )
      ).ok,
    ).toBe(true);
    const n7Scene = await compilePhysicsScene(n7Doc);
    const n7Sim = createPhysicsSim(mj, n7Scene);
    try {
      n7Sim.step(300);
      const caddyZ0 = n7Sim.snapshot().bodies[0]!.posMm[2];
      const hdlId = n7Scene.bodies[1]!.id;
      expect(n7Sim.grab(hdlId, [0, 0, 44])).toBe(true);
      for (let i = 1; i <= 25; i++) {
        n7Sim.moveGrab([0, 0, 44 + i * 2.5]);
        n7Sim.step(20);
      }
      const lifted = n7Sim.step(400);
      expect(lifted.bodies[0]!.posMm[2] - caddyZ0).toBeGreaterThan(45);
    } finally {
      n7Sim.close();
    }

    // N9: Light 0.13 g sprung button (stiffness=1000, damping=0.35, range=(0,3)) presses and returns cleanly with zero stop breach.
    const n9Doc = await getSession(`phys-n9-button-${Date.now()}`);
    expect(
      (
        await mutateCode(
          n9Doc,
          () => `from build123d import *
from ocp_vscode import show
housing = Pos(0, 0, 5) * Box(40, 40, 10)
btn = Pos(0, 0, 14) * Cylinder(5, 3)
b0 = rigid_body(housing, fixed=True, label="Housing")
b1 = rigid_body(btn, mass_g=0.13, label="Micro button")
j = joint(b1, kind="slide", axis=(0, 0, -1), anchor=(0, 0, 14), parent=b0, range=(0, 3), stiffness=1000, damping=0.35, label="Button")
trial("Press micro button", action="press", target=j, force_n=3.0, duration_ms=180, run_ms=500, expect={"min_travel": 2.5, "returns_within": 0.2})
show(Compound(children=[housing, btn], label="Micro button"))
`,
          "N9 micro sprung button",
        )
      ).ok,
    ).toBe(true);
    const n9Rep = (await runHeadlessTrials(await compilePhysicsScene(n9Doc)))[0]!;
    expect(n9Rep.passed, n9Rep.notes.join("; ")).toBe(true);

    // N10: Strict schema rejections (expect inf, empty collision=[], negative col_box size, zero-span range=(0,0)) & single col_box wrap.
    const n10BadCases: Array<[string, string, RegExp]> = [
      [
        "expect inf",
        `from build123d import *\nfrom ocp_vscode import show\na = Pos(0,0,10)*Box(20,20,20)\nb = rigid_body(a)\ntrial("T", target=b, expect={"max_drop_mm": float("inf")})\nshow(a)`,
        /finite/i,
      ],
      [
        "empty collision",
        `from build123d import *\nfrom ocp_vscode import show\na = Pos(0,0,10)*Box(20,20,20)\nrigid_body(a, collision=[])\nshow(a)`,
        /at least one/i,
      ],
      [
        "non-positive col_box",
        `from build123d import *\nfrom ocp_vscode import show\na = Pos(0,0,10)*Box(20,20,20)\nrigid_body(a, collision=[col_box((0,0,10),(10,0,10))])\nshow(a)`,
        /positive/i,
      ],
      [
        "zero range",
        `from build123d import *\nfrom ocp_vscode import show\na = Pos(0,0,10)*Box(20,20,20)\nb = rigid_body(a)\njoint(b, kind="hinge", range=(0, 0))\nshow(a)`,
        /strictly less/i,
      ],
    ];
    for (const [lbl, code, pat] of n10BadCases) {
      const d = await getSession(`phys-n10-${lbl.replace(/\s+/g, "-")}-${Date.now()}`);
      const res = await mutateCode(d, () => code, lbl);
      expect(res.ok, `${lbl} should fail cleanly`).toBe(false);
      expect(res.ok ? "" : res.error).toMatch(pat);
    }
    // Single col_box(...) without list brackets wraps cleanly into primitives instead of falling back to CoACD.
    const n10SingleDoc = await getSession(`phys-n10-single-${Date.now()}`);
    expect(
      (
        await mutateCode(
          n10SingleDoc,
          () => `from build123d import *\nfrom ocp_vscode import show\na = Pos(0,0,10)*Box(20,20,20)\nrigid_body(a, collision=col_box((0,0,10),(10,10,10)))\nshow(a)`,
          "N10 single col_box",
        )
      ).ok,
    ).toBe(true);
    const n10SingleScene = await compilePhysicsScene(n10SingleDoc);
    expect(n10SingleScene.bodies[0]!.collisionKind).toBe("primitives");
    expect(n10SingleScene.bodies[0]!.primitives).toHaveLength(1);
  });

  it("fixes PR #14 round-3 findings F1-F6: instant payload-loss drop, undamped gear coupling, hand-dragging coupled rack, resting preloaded buttons, low-torque platter stall, and shelf-to-desk retention", { timeout: 180_000 }, async () => {
    const mj = await loadMujoco();

    // F1: Dragging a 20 g part carrying a 1000 g load into an 80 mm wall must NOT launch the 20 g part over the wall when the load unloads.
    const f1Doc = await getSession(`phys-f1-drop-${Date.now()}`);
    expect(
      (
        await mutateCode(
          f1Doc,
          () => `from build123d import *
from ocp_vscode import show
physics_scene(floor_z=0)
wall = Pos(60, 0, 40) * Box(5, 200, 80)
carrier = Pos(0, 0, 10) * Box(30, 30, 20)
rigid_body(wall, fixed=True, label="Wall")
rigid_body(carrier, mass_g=20, label="Carrier")
prop("box", pos=(0, 0, 30.1), size=(12, 12, 10), mass_g=1000, friction=2.0, label="Heavy load")
show(Compound(children=[wall, carrier], label="F1 payload loss"))
`,
          "F1 payload loss",
        )
      ).ok,
    ).toBe(true);
    const f1Scene = await compilePhysicsScene(f1Doc);
    const f1Sim = createPhysicsSim(mj, f1Scene);
    try {
      f1Sim.step(200);
      const carrierId = f1Scene.bodies[1]!.id;
      expect(f1Sim.grab(carrierId, [0, 0, 10])).toBe(true);
      let peakZ = 0;
      for (let i = 1; i <= 40; i++) {
        f1Sim.moveGrab([5 * i, 0, 20]);
        const s = f1Sim.step(16);
        peakZ = Math.max(peakZ, s.bodies[1]!.posMm[2]);
      }
      const endSnap = f1Sim.step(500);
      peakZ = Math.max(peakZ, endSnap.bodies[1]!.posMm[2]);
      // Must stay cleanly below the 80 mm wall and stop on the left side (`x < 50 mm`).
      expect(peakZ).toBeLessThan(45);
      expect(endSnap.bodies[1]!.posMm[0]).toBeLessThan(50);
    } finally {
      f1Sim.close();
    }

    // F2: Undamped (`damping=0`) 1:1 coupled gears driving a 60 g, 100 mm arm at 1 Nm stay tightly locked (< 1° slip).
    const f2Doc = await getSession(`phys-f2-undamped-${Date.now()}`);
    expect(
      (
        await mutateCode(
          f2Doc,
          () => `from build123d import *
from ocp_vscode import show
base = Pos(15, 0, 5) * Box(120, 60, 10)
g1 = Pos(0, 0, 20) * Cylinder(12, 8)
g2 = Pos(30, 0, 20) * Cylinder(12, 8) + Pos(80, 0, 20) * Box(100, 10, 8)
b0 = rigid_body(base, fixed=True, label="Base")
b1 = rigid_body(g1, label="Gear 1")
b2 = rigid_body(g2, mass_g=60, label="Gear 2 + arm")
j1 = joint(b1, kind="hinge", axis=(0, 0, 1), anchor=(0, 0, 20), parent=b0, damping=0.0)
j2 = joint(b2, kind="hinge", axis=(0, 0, 1), anchor=(30, 0, 20), parent=b0, damping=0.0)
couple(j1, j2, ratio=1.0)
trial("Undamped 1:1", action="drive", target=j1, observe=j2, target_deg=30, max_torque_nm=1.0, speed=90, run_ms=1200,
      expect={"joint_final_min": 29, "joint_final_max": 31, "observed_final_min": 29, "observed_final_max": 31, "stalled": False})
show(Compound(children=[base, g1, g2], label="F2 undamped gears"))
`,
          "F2 undamped coupled gears",
        )
      ).ok,
    ).toBe(true);
    const f2Rep = (await runHeadlessTrials(await compilePhysicsScene(f2Doc)))[0]!;
    expect(f2Rep.passed, f2Rep.notes.join("; ")).toBe(true);
    expect(Math.abs(f2Rep.jointFinal! - f2Rep.observedJointFinal!)).toBeLessThan(1.0);

    // F3: Hand-dragging a 60 g coupled rack (coupled to an r8 pinion at default damping=0.02) moves smoothly to 20 mm within 1 s.
    const f3Doc = await getSession(`phys-f3-drag-rack-${Date.now()}`);
    expect(
      (
        await mutateCode(
          f3Doc,
          () => `from build123d import *
from ocp_vscode import show
base = Pos(0, 60, 5) * Box(200, 20, 10)
pinion = Pos(0, 0, 60) * Rot(90, 0, 0) * Cylinder(8, 10)
rack = Pos(80, 0, 60) * Box(80, 8, 8)
b0 = rigid_body(base, fixed=True, label="Base")
b1 = rigid_body(pinion, label="Pinion")
b2 = rigid_body(rack, mass_g=60, label="Rack")
j1 = joint(b1, kind="hinge", axis=(0, 1, 0), anchor=(0, 0, 60), parent=b0)
j2 = joint(b2, kind="slide", axis=(1, 0, 0), anchor=(80, 0, 60), parent=b0)
couple(j1, j2, ratio=3.14159265 * 8 / 180)
show(Compound(children=[base, pinion, rack], label="F3 rack drag"))
`,
          "F3 rack hand drag",
        )
      ).ok,
    ).toBe(true);
    const f3Scene = await compilePhysicsScene(f3Doc);
    const f3Sim = createPhysicsSim(mj, f3Scene);
    try {
      const rackId = f3Scene.bodies[2]!.id;
      expect(f3Sim.grab(rackId, [80, 0, 60])).toBe(true);
      f3Sim.moveGrab([100, 0, 60]);
      const dragged = f3Sim.step(1000);
      expect(dragged.joints[1]!.value).toBeGreaterThan(17.5);
    } finally {
      f3Sim.close();
    }

    // G1: Exact stiff light-button travel (0.13 g, k=2000, 3 N -> ~1.99 mm, MUST fail min_travel>=2.5) AND unlimited stiff spring stays calm at rest.
    const g1Doc = await getSession(`phys-g1-btn-${Date.now()}`);
    expect(
      (
        await mutateCode(
          g1Doc,
          () => `from build123d import *
from ocp_vscode import show
base = Pos(0, 0, 5) * Box(80, 40, 10)
btn = Pos(-15, 0, 14) * Cylinder(5, 3)
free_btn = Pos(15, 0, 14) * Cylinder(5, 3)
b0 = rigid_body(base, fixed=True, label="Base")
b1 = rigid_body(btn, mass_g=0.13, label="Stiff btn")
b2 = rigid_body(free_btn, mass_g=0.13, label="Unlimited btn")
j1 = joint(b1, kind="slide", axis=(0, 0, -1), anchor=(-15, 0, 14), parent=b0, range=(0, 3), stiffness=2000, damping=0.35, label="J1")
j2 = joint(b2, kind="slide", axis=(0, 0, -1), anchor=(15, 0, 14), parent=b0, stiffness=2000, damping=0.02, label="J2")
trial("Must fail 2.5mm", action="press", target=j1, force_n=3.0, duration_ms=80, run_ms=300, expect={"min_travel": 2.5})
trial("Unlimited rest", action="drop", target=j2, run_ms=400, expect={"joint_final_min": -0.1, "joint_final_max": 0.1})
show(Compound(children=[base, btn, free_btn], label="G1 exact stiff springs"))
`,
          "G1 exact stiff buttons",
        )
      ).ok,
    ).toBe(true);
    const g1Reports = await runHeadlessTrials(await compilePhysicsScene(g1Doc));
    expect(g1Reports[0]!.passed).toBe(false);
    expect(g1Reports[0]!.jointMax!).toBeGreaterThan(1.85);
    expect(g1Reports[0]!.jointMax!).toBeLessThan(2.15);
    expect(g1Reports[1]!.passed, g1Reports[1]!.notes.join("; ")).toBe(true);
    expect(Math.abs(g1Reports[1]!.jointMax!)).toBeLessThan(0.1);
    expect(Math.abs(g1Reports[1]!.jointMin!)).toBeLessThan(0.1);

    // G3: Loaded 60 g riser supporting a 1500 g laptop drags smoothly all 200 mm (no single-tick zero starvation).
    const g3Doc = await getSession(`phys-g3-riser-drag-${Date.now()}`);
    expect(
      (
        await mutateCode(
          g3Doc,
          () => `from build123d import *
from ocp_vscode import show
r_left = Pos(-100, 0, 20) * Box(40, 120, 40)
r_right = Pos(100, 0, 20) * Box(40, 120, 40)
rigid_body(r_left, mass_g=60, label="Left riser")
rigid_body(r_right, mass_g=60, label="Right riser")
prop("box", pos=(0, 0, 48.2), size=(150, 90, 8), mass_g=1500, label="Laptop")
show(Compound(children=[r_left, r_right], label="G3 loaded riser drag"))
`,
          "G3 loaded riser drag",
        )
      ).ok,
    ).toBe(true);
    const g3Scene = await compilePhysicsScene(g3Doc);
    const g3Sim = createPhysicsSim(mj, g3Scene);
    try {
      g3Sim.step(300);
      const leftId = g3Scene.bodies[0]!.id;
      const x0 = g3Sim.snapshot().bodies[0]!.posMm[0];
      expect(g3Sim.grab(leftId, [x0 - 20, 0, 20])).toBe(true);
      for (let i = 1; i <= 25; i++) {
        g3Sim.moveGrab([x0 - 20 - i * 8, 0, 20]);
        g3Sim.step(20);
      }
      const afterDrag = g3Sim.step(1500);
      expect(x0 - afterDrag.bodies[0]!.posMm[0]).toBeGreaterThan(180);
    } finally {
      g3Sim.close();
    }

    // G4: Shelf-to-desk push lands squarely ON the desk and MUST score 0/1; marble drop off chute into catch tray scores 1/1.
    const f6bDoc = await getSession(`phys-g4-shelf-${Date.now()}`);
    expect(
      (
        await mutateCode(
          f6bDoc,
          () => `from build123d import *
from ocp_vscode import show
physics_scene(floor_z=0)
desk = Pos(0, 0, 10) * Box(300, 140, 20)
shelf = Pos(-40, 0, 72) * Box(40, 40, 6)
rigid_body(desk, fixed=True, label="Desk")
rigid_body(shelf, fixed=True, label="Shelf")
cup = prop("cylinder", pos=(-40, 0, 90.2), size=(10, 15), mass_g=30, label="Cup")
trial("Fall onto desk", action="push", target=cup, force_n=0.30, dir=(1, 0, 0), duration_ms=70, run_ms=1200, expect={"retained_count": 1})
show(Compound(children=[desk, shelf], label="G4 shelf and desk"))
`,
          "G4 shelf to desk retention",
        )
      ).ok,
    ).toBe(true);
    const f6bScene = await compilePhysicsScene(f6bDoc);
    const f6bSim = createPhysicsSim(mj, f6bScene);
    try {
      const f6bRep = f6bSim.runTrial(f6bScene.trials[0]!);
      // Confirm the cup actually landed ON the desk (within desk X [-150,150], Z >= 22 mm) and STILL scored 0/1!
      const cupPos = f6bSim.snapshot().propMatrices[0]!;
      expect(Math.abs(cupPos[3]!)).toBeLessThan(140);
      expect(cupPos[11]!).toBeGreaterThan(22);
      expect(f6bRep.retainedProps).toBe(0);
      expect(f6bRep.passed).toBe(false);
    } finally {
      f6bSim.close();
    }

    const chuteDoc = await getSession(`phys-g4-chute-${Date.now()}`);
    expect(
      (
        await mutateCode(
          chuteDoc,
          () => `from build123d import *
from ocp_vscode import show
physics_scene(floor_z=0)
chute = Pos(-30, 0, 45) * Rot(0, 25, 0) * Box(60, 24, 4)
tray = (Pos(40, 0, 10) * Box(70, 50, 20)) - (Pos(40, 0, 13) * Box(62, 42, 20))
rigid_body(chute, fixed=True, label="Chute")
rigid_body(
    tray,
    fixed=True,
    collision=[
        col_box((40, 0, 1.5), (35, 25, 1.5)),
        col_box((7, 0, 10), (2, 25, 10)),
        col_box((73, 0, 10), (2, 25, 10)),
        col_box((40, -23, 10), (35, 2, 10)),
        col_box((40, 23, 10), (35, 2, 10)),
    ],
    label="Catch tray",
)
marble = prop("sphere", pos=(-42, 0, 58), size=5, mass_g=10, label="Marble")
trial("Chute to tray", action="drop", target=marble, run_ms=1400, expect={"retained_count": 1})
show(Compound(children=[chute, tray], label="G4 chute to catch tray"))
`,
          "G4 chute to catch tray",
        )
      ).ok,
    ).toBe(true);
    const chuteRep = (await runHeadlessTrials(await compilePhysicsScene(chuteDoc)))[0]!;
    expect(chuteRep.passed, chuteRep.notes.join("; ")).toBe(true);
    expect(chuteRep.retainedProps).toBe(1);

    // G5: (a) 5 g arm jammed into fixed block at 0.15 Nm detects stall despite contact chatter; (b) 100 g turntable carrying 4x500 g props at 0.02 Nm does NOT false-stall.
    const g5aDoc = await getSession(`phys-g5a-jam-${Date.now()}`);
    expect(
      (
        await mutateCode(
          g5aDoc,
          () => `from build123d import *
from ocp_vscode import show
base = Pos(0, 0, 5) * Box(120, 80, 10) + Pos(32, 22, 20) * Box(12, 12, 20)
arm = Pos(20, 0, 20) * Box(40, 6, 6)
b0 = rigid_body(base, fixed=True, collision=[col_box((0, 0, 5), (60, 40, 5)), col_box((32, 22, 20), (6, 6, 10))], label="Base")
b1 = rigid_body(arm, mass_g=5, collision=[col_box((20, 0, 20), (20, 3, 3))], label="Light arm")
j = joint(b1, kind="hinge", axis=(0, 0, 1), anchor=(0, 0, 20), parent=b0, collide_parent=True, label="Arm hinge")
trial("Jam 5g arm", action="drive", target=j, target_deg=90, max_torque_nm=0.15, speed=120, run_ms=1200, expect={"stalled": True})
show(Compound(children=[base, arm], label="G5a light jammed arm"))
`,
          "G5a light jammed arm",
        )
      ).ok,
    ).toBe(true);
    const g5aRep = (await runHeadlessTrials(await compilePhysicsScene(g5aDoc)))[0]!;
    expect(g5aRep.passed, `${g5aRep.notes.join("; ")} (final=${g5aRep.jointFinal}, stalled=${g5aRep.stalled})`).toBe(true);
    expect(g5aRep.stalled).toBe(true);

    const g5bDoc = await getSession(`phys-g5b-turntable-${Date.now()}`);
    expect(
      (
        await mutateCode(
          g5bDoc,
          () => `from build123d import *
from ocp_vscode import show
base = Pos(0, 0, 5) * Box(100, 100, 10)
table = Pos(0, 0, 18) * Cylinder(110, 8)
b0 = rigid_body(base, fixed=True, label="Base")
b1 = rigid_body(table, mass_g=100, collision=[col_cylinder((0, 0, 18), 110, 4)], label="Turntable")
j = joint(b1, kind="hinge", axis=(0, 0, 1), anchor=(0, 0, 18), parent=b0, damping=0.0005, label="Turntable hinge")
for x, y in [(70, 0), (-70, 0), (0, 70), (0, -70)]:
    prop("box", pos=(x, y, 30.2), size=(12, 12, 8), mass_g=500, friction=1.5, label="Load")
trial("Loaded turntable 2.5s", action="drive", target=j, target_deg=90, max_torque_nm=0.02, speed=60, run_ms=2500, expect={"stalled": False})
trial("Loaded turntable speed90 2.55s", action="drive", target=j, target_deg=90, max_torque_nm=0.02, speed=90, run_ms=2550, expect={"stalled": False})
show(Compound(children=[base, table], label="G5b loaded turntable"))
`,
          "G5b loaded turntable",
        )
      ).ok,
    ).toBe(true);
    const g5bReps = await runHeadlessTrials(await compilePhysicsScene(g5bDoc));
    for (const r of g5bReps) {
      expect(r.passed, `${r.name}: ${r.notes.join("; ")} (final=${r.jointFinal}, stalled=${r.stalled})`).toBe(true);
      expect(r.stalled, r.name).toBe(false);
    }

    // H1: Weak motor too weak to lift a horizontal arm MUST report stalled=true (never pass `stalled: False` while sagging),
    // AND heavy turntable / 2 kg platter overshoot turnarounds at 2210 ms & 2550 ms MUST NOT false-stall.
    const h1WeakDoc = await getSession(`phys-h1-weak-${Date.now()}`);
    expect(
      (
        await mutateCode(
          h1WeakDoc,
          () => `from build123d import *
from ocp_vscode import show
base = Pos(0, 0, 5) * Box(40, 40, 10)
arm = Pos(50, 0, 80) * Box(100, 10, 10)
b0 = rigid_body(base, fixed=True, label="Base")
b1 = rigid_body(arm, mass_g=60, label="Arm 60g")
j = joint(b1, kind="hinge", axis=(0, -1, 0), anchor=(0, 0, 80), parent=b0, label="Arm hinge")
trial("Weak lift must stall", action="drive", target=j, target_deg=60, max_torque_nm=0.0275, speed=90, settle_ms=0, run_ms=2000, expect={"stalled": False})
trial("Weak hold at 0 deg must stall", action="drive", target=j, target_deg=0, max_torque_nm=0.0275, speed=90, settle_ms=0, run_ms=2000, expect={"stalled": False})
show(Compound(children=[base, arm], label="H1+I2 weak motor arm"))
`,
          "H1+I2 weak motor arm",
        )
      ).ok,
    ).toBe(true);
    const h1WeakReps = await runHeadlessTrials(await compilePhysicsScene(h1WeakDoc));
    for (const r of h1WeakReps) {
      expect(r.stalled, r.name).toBe(true);
      expect(r.passed, r.name).toBe(false);
    }

    const h1TurnDoc = await getSession(`phys-h1-turnaround-${Date.now()}`);
    expect(
      (
        await mutateCode(
          h1TurnDoc,
          () => `from build123d import *
from ocp_vscode import show
base = Pos(0, 0, 5) * Box(100, 100, 10)
platter = Pos(0, 0, 20) * Cylinder(110, 10)
b0 = rigid_body(base, fixed=True, label="Base")
b1 = rigid_body(platter, mass_g=2000, label="Platter")
j = joint(b1, kind="hinge", axis=(0, 0, 1), anchor=(0, 0, 20), parent=b0, damping=0.0005, label="Platter hinge")
trial("Bare 2kg 0.02Nm 2210ms", action="drive", target=j, target_deg=90, max_torque_nm=0.02, speed=60, run_ms=2210, expect={"stalled": False})
show(Compound(children=[base, platter], label="H1 turnaround"))
`,
          "H1 turnaround platter",
        )
      ).ok,
    ).toBe(true);
    const h1TurnRep = (await runHeadlessTrials(await compilePhysicsScene(h1TurnDoc)))[0]!;
    expect(h1TurnRep.passed, `${h1TurnRep.notes.join("; ")} (final=${h1TurnRep.jointFinal}, stalled=${h1TurnRep.stalled})`).toBe(true);
    expect(h1TurnRep.stalled).toBe(false);

    // H3 + I1: Shelf with a 106 mm tall back panel at settle_ms=0 AND cup on 40 mm stand inside 120 mm tall surrounding fence at settle_ms=0.
    const h3Doc = await getSession(`phys-h3-backpanel-${Date.now()}`);
    expect(
      (
        await mutateCode(
          h3Doc,
          () => `from build123d import *
from ocp_vscode import show
physics_scene(floor_z=0)
desk = Pos(0, 0, 10) * Box(300, 140, 20)
shelf = Pos(-40, 0, 72) * Box(40, 40, 6) + Pos(-58, 0, 122) * Box(4, 40, 106)
rigid_body(desk, fixed=True, label="Desk")
rigid_body(shelf, fixed=True, collision=[col_box((-40, 0, 72), (20, 20, 3)), col_box((-58, 0, 122), (2, 20, 53))], label="Shelf with back")
cup = prop("cylinder", pos=(-40, 0, 90.2), size=(10, 15), mass_g=30, label="Cup")
trial("Fall off back-panel shelf", action="push", target=cup, force_n=0.30, dir=(1, 0, 0), duration_ms=70, settle_ms=0, run_ms=1200, expect={"retained_count": 1})
show(Compound(children=[desk, shelf], label="H3 shelf with tall back"))
`,
          "H3 tall back panel shelf",
        )
      ).ok,
    ).toBe(true);
    const h3Rep = (await runHeadlessTrials(await compilePhysicsScene(h3Doc)))[0]!;
    expect(h3Rep.retainedProps).toBe(0);
    expect(h3Rep.passed).toBe(false);

    const i1Doc = await getSession(`phys-i1-fence-${Date.now()}`);
    expect(
      (
        await mutateCode(
          i1Doc,
          () => `from build123d import *
from ocp_vscode import show
physics_scene(floor_z=0)
stand = Pos(0, 0, 20) * Box(30, 30, 40)
step = Pos(45, 0, 4) * Box(50, 50, 8)
fence = (
    Pos(-80, 0, 60) * Box(4, 160, 120)
    + Pos(120, 0, 60) * Box(4, 160, 120)
    + Pos(20, -80, 60) * Box(200, 4, 120)
    + Pos(20, 80, 60) * Box(200, 4, 120)
)
rigid_body(stand, fixed=True, label="Stand")
rigid_body(step, fixed=True, label="Low step")
rigid_body(
    fence,
    fixed=True,
    collision=[
        col_box((-80, 0, 60), (2, 80, 60)),
        col_box((120, 0, 60), (2, 80, 60)),
        col_box((20, -80, 60), (100, 2, 60)),
        col_box((20, 80, 60), (100, 2, 60)),
    ],
    label="Tall fence",
)
cup = prop("cylinder", pos=(0, 0, 55.2), size=(10, 15), mass_g=30, label="Cup")
trial("Fall off stand inside fence", action="push", target=cup, force_n=0.35, dir=(1, 0, 0), duration_ms=80, settle_ms=0, run_ms=1200, expect={"retained_count": 1})
show(Compound(children=[stand, step, fence], label="I1 stand inside fence"))
`,
          "I1 stand inside fence",
        )
      ).ok,
    ).toBe(true);
    const i1Rep = (await runHeadlessTrials(await compilePhysicsScene(i1Doc)))[0]!;
    expect(i1Rep.retainedProps).toBe(0);
    expect(i1Rep.passed).toBe(false);
  });

  it("compiles a fixed beveled desk host into a desk room and resolves flexing child rigid_body across hardware() clones", async () => {
    const doc = await getSession(`phys-host-flex-${Date.now()}`);
    try {
      const built = await mutateCode(
        doc,
        () => `from build123d import *
from ocp_vscode import show
desk_face = Polygon((-60, 0), (0, 0), (20, 28), (-60, 28), align=None)
desk = hardware(extrude(Plane.XZ * desk_face, amount=35, both=True), "Bamboo desk edge", have=True, fixed=True)
mount = Pos(10, 0, -4) * Box(40, 30, 8)
mount.label = "mount"
outer = Pos(25, 0, 14) * Box(18, 90, 6)
outer.label = "outer band"
strap = Pos(25, 0, 2) * Box(20, 90, 3)
strap.label = "elastic hammock"
strap.gives_way = True
headset = hardware(Compound(children=[outer, strap]), "Headset", have=True, one_piece=True)
rigid_body([mount, desk], fixed=True, label="desk_mount")
hp_b = rigid_body([outer], mass_g=350, label="Headset")
strap_b = rigid_body(strap, mass_g=8, label="Hammock")
joint(strap_b, parent=hp_b, kind="slide", axis=(0.8, 0, -0.6), anchor=(25, 0, 2), range=(0, 35), stiffness=25, damping=0.6, collide_parent=False, label="hammock_flex")
show(Compound(children=[mount, desk, headset]))
`,
        "host + flex band",
      );
      expect(built.ok).toBe(true);
      const scene = await compilePhysicsScene(doc);
      // Compact beveled desk cutaway activates full desk host & real room setting instead of studio.
      expect(scene.host).toBeDefined();
      expect(scene.host!.kind).toBe("desk");
      expect(scene.setting).toBe("desk");
      expect(scene.floorZ).toBeCloseTo(28 - scene.host!.floorDropMm, 1);
      // Both rigid_body([outer]) and rigid_body(strap) resolved cleanly across hardware()'s fresh copy,
      // and the gives_way + slide-joint strap produced a FlexBandSpec for live pinned-end bending.
      expect(scene.flexBands).toHaveLength(1);
      expect(scene.flexBands![0]!.bodyId).toBe("body_3");
      expect(scene.flexBands![0]!.parentBodyId).toBe("body_2");
      expect(scene.flexBands![0]!.halfSpan).toBeGreaterThan(35);
      // Compiles and steps cleanly in MuJoCo WASM with extended desk wing collision + floor.
      const mj = await getNodeMujoco();
      const sim = createPhysicsSim(mj, scene);
      try {
        sim.reset(50);
        sim.step(50);
        expect(sim.snapshot().joints.find((j) => j.label === "hammock_flex")).toBeDefined();
      } finally {
        sim.close();
      }

      // Explicit setting="studio" must NOT emit an invisible extended desk collision slab.
      const studioDoc = await getSession(`phys-studio-no-ghost-desk-${Date.now()}`);
      try {
        const sBuilt = await mutateCode(
          studioDoc,
          () => `from build123d import *
from ocp_vscode import show
desk = hardware(Pos(-30, 0, 0) * Box(60, 40, 25), "25 mm desk edge", have=True, fixed=True)
mount = Pos(10, 0, -4) * Box(20, 20, 8)
mount.label = "mount"
rigid_body([mount, desk], fixed=True, label="desk_mount")
prop("sphere", pos=(-20, 120, 50), size=(10,), mass_g=50, label="Ball")
physics_scene(setting="studio", floor_z=-200)
show(Compound(children=[mount, desk]))
`,
          "studio no ghost desk",
        );
        expect(sBuilt.ok).toBe(true);
        const studioScene = await compilePhysicsScene(studioDoc);
        expect(studioScene.setting).toBe("studio");
        expect(studioScene.host).toBeUndefined();
        expect(studioScene.mjcf).not.toContain("host_wing");
        const sSim = createPhysicsSim(mj, studioScene);
        try {
          sSim.reset(0);
          sSim.step(500);
          const ballZ = sSim.snapshot().propMatrices[0]![11]!;
          // Falls straight past the cutaway's Z=0..25 slab to floor_z = -200 (ball radius 10 -> ~ -190 mm).
          expect(ballZ).toBeLessThan(-150);
        } finally {
          sSim.close();
        }
      } finally {
        await deleteDocument(studioDoc.id);
      }
    } finally {
      await deleteDocument(doc.id);
    }
  });
});

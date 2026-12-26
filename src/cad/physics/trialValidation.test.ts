import { describe, expect, it } from "vitest";
import { planLiveTrialAction, resolveAndValidateTrial, resolveSpawnPose } from "./trialValidation";
import type { CompiledPhysicsScene, DeclaredTrial } from "./types";

function makeFixtureScene(): Pick<
  CompiledPhysicsScene,
  "bodies" | "joints" | "couplings" | "props" | "spawnPoses" | "validationErrors"
> {
  return {
    bodies: [
      {
        id: "body_1",
        label: "Case",
        solids: [0],
        massG: 600,
        massMeasured: true,
        com: [0, 0, 30],
        diagInertiaGmm2: [1000, 1000, 1000],
        inertiaQuat: [1, 0, 0, 0],
        fixed: true,
        friction: null,
        collisionKind: "primitives",
        primitives: [],
        hulls: [],
        restPos: [0, 0, 30],
        parentId: null,
      },
      {
        id: "body_2",
        label: "Tiny undamped knob",
        solids: [1],
        massG: 1,
        massMeasured: true,
        com: [35, 0, 67],
        diagInertiaGmm2: [10, 10, 10],
        inertiaQuat: [1, 0, 0, 0],
        fixed: false,
        friction: null,
        collisionKind: "primitives",
        primitives: [],
        hulls: [],
        restPos: [35, 0, 67],
        parentId: "body_1",
      },
      {
        id: "body_3",
        label: "Button",
        solids: [2],
        massG: 5,
        massMeasured: true,
        com: [-30, 0, 65],
        diagInertiaGmm2: [20, 20, 20],
        inertiaQuat: [1, 0, 0, 0],
        fixed: false,
        friction: null,
        collisionKind: "primitives",
        primitives: [],
        hulls: [],
        restPos: [-30, 0, 65],
        parentId: "body_1",
      },
      {
        id: "body_4",
        label: "Free block",
        solids: [3],
        massG: 40,
        massMeasured: true,
        com: [0, 60, 10],
        diagInertiaGmm2: [100, 100, 100],
        inertiaQuat: [1, 0, 0, 0],
        fixed: false,
        friction: null,
        collisionKind: "primitives",
        primitives: [],
        hulls: [],
        restPos: [0, 60, 10],
        parentId: null,
      },
    ],
    joints: [
      {
        id: "joint_1",
        label: "Knob dial",
        kind: "hinge",
        child: "body_2",
        parent: "body_1",
        axis: [0, 0, 1],
        anchor: [35, 0, 67],
        range: [0, 120],
        damping: 0,
        stiffness: 0,
        springref: 0,
        frictionloss: 0,
        collideParent: false,
      },
      {
        id: "joint_2",
        label: "Button stop",
        kind: "slide",
        child: "body_3",
        parent: "body_1",
        axis: [0, 0, -1],
        anchor: [-30, 0, 65],
        range: [0, 4],
        damping: 0.35,
        stiffness: 180,
        springref: 0,
        frictionloss: 0,
        collideParent: false,
      },
    ],
    couplings: [],
    props: [],
    spawnPoses: [
      {
        id: "pose_1",
        name: "Clean pose",
        default: false,
        poses: { body_4: { offsetMm: [10, 0, 0], rotDeg: [0, 0, 0] } },
      },
      {
        id: "pose_2",
        name: "Bad world hinge",
        default: false,
        poses: { body_2: { offsetMm: [50, 0, 0], rotDeg: [0, 0, 0] } },
        invalidTargets: ["Tiny undamped knob (jointed)"],
      },
    ],
  };
}

function makeTrial(overrides: Partial<DeclaredTrial>): DeclaredTrial {
  return {
    id: "trial_1",
    name: "Test trial",
    action: "turn",
    target: "joint_1",
    forceN: null,
    dir: null,
    point: null,
    torqueNm: 0.004,
    durationMs: 120,
    settleMs: 100,
    runMs: 500,
    spawnPose: null,
    expect: null,
    ...overrides,
  };
}

describe("shared trial and spawn-pose validation (P1-3 + P1-5)", () => {
  it("resolves spawn poses identically for headless and Live, rejecting empty strings", () => {
    const sc = makeFixtureScene();
    expect(resolveSpawnPose(sc, null)).toEqual({ id: "cad", pose: null, found: true });
    expect(resolveSpawnPose(sc, undefined)).toEqual({ id: "cad", pose: null, found: true });
    expect(resolveSpawnPose(sc, "cad")).toEqual({ id: "cad", pose: null, found: true });
    expect(resolveSpawnPose(sc, "")).toEqual({ id: "cad", pose: null, found: false });
    expect(resolveSpawnPose(sc, "   ")).toEqual({ id: "cad", pose: null, found: false });
    expect(resolveSpawnPose(sc, "pose_1").id).toBe("pose_1");
    expect(resolveSpawnPose(sc, "clean pose").id).toBe("pose_1");
  });

  it("rejects incompatible joint actions, invalid spawn targets, empty spawn_pose, and fixed targets in Live planning", () => {
    const sc = makeFixtureScene();

    // press on hinge MUST be rejected (never dispatch jointDrive).
    const pressHinge = planLiveTrialAction(sc, makeTrial({ action: "press", target: "joint_1" }), {});
    expect(pressHinge.ok).toBe(false);
    if (!pressHinge.ok) expect(pressHinge.error).toContain('Action "press" is incompatible with hinge');

    // turn on slide MUST be rejected (never dispatch jointDrive).
    const turnSlide = planLiveTrialAction(sc, makeTrial({ action: "turn", target: "joint_2" }), {});
    expect(turnSlide.ok).toBe(false);
    if (!turnSlide.ok) expect(turnSlide.error).toContain('Action "turn" is incompatible with slide');

    // Invalid world-hinge spawn target MUST be rejected before changing playback state or resetting.
    const badSpawn = planLiveTrialAction(
      sc,
      makeTrial({ action: "drop", target: "body_4", spawnPose: "Bad world hinge" }),
      {},
    );
    expect(badSpawn.ok).toBe(false);
    if (!badSpawn.ok) expect(badSpawn.error).toContain("invalid targets");

    // Empty spawn_pose="" MUST be rejected in both headless validation and Live planning.
    const emptySpawnTrial = makeTrial({ action: "drop", target: "body_4", spawnPose: "" });
    expect(resolveAndValidateTrial(sc, emptySpawnTrial).errors[0]).toContain('Unknown spawn pose ""');
    const emptySpawnPlan = planLiveTrialAction(sc, emptySpawnTrial, {});
    expect(emptySpawnPlan.ok).toBe(false);

    // drop on fixed body MUST be rejected.
    const dropFixed = planLiveTrialAction(sc, makeTrial({ action: "drop", target: "body_1" }), {});
    expect(dropFixed.ok).toBe(false);
    if (!dropFixed.ok) expect(dropFixed.error).toContain("cannot drive fixed body");

    // Valid actions produce exact dispatch plans.
    const okTurn = planLiveTrialAction(sc, makeTrial({ action: "turn", target: "Tiny undamped knob" }), {});
    expect(okTurn.ok).toBe(true);
    if (okTurn.ok) expect(okTurn.kind).toBe("jointDrive");
  });

  it("resolves body ID, body label, joint ID, and joint label to the exact same body and joint", () => {
    const sc = makeFixtureScene();
    const refs = ["body_2", "Tiny undamped knob", "joint_1", "Knob dial"];
    for (const ref of refs) {
      const res = resolveAndValidateTrial(
        sc,
        makeTrial({ action: "push", target: ref, forceN: 10, dir: [0, 1, 0], point: [43, 0, 67], durationMs: 20 }),
      );
      expect(res.errors, ref).toEqual([]);
      expect(res.targetBody?.id, ref).toBe("body_2");
      expect(res.targetJoint?.id, ref).toBe("joint_1");
    }
  });
});

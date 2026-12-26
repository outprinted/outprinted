import { afterEach, describe, expect, it, vi } from "vitest";
import type { CompiledPhysicsScene, DeclaredTrial } from "../../../cad/physics/types";
import type { ViewportHandle } from "../Viewport";
import type { PhysicsWorkerIn, PhysicsWorkerOut } from "./worker";

const stateSlots: unknown[] = [];
const refSlots: Array<{ current: unknown }> = [];
const effects: Array<() => void> = [];
let stateIdx = 0;
let refIdx = 0;

vi.mock("react", () => ({
  useState: <T,>(init: T) => {
    const i = stateIdx++;
    if (!(i in stateSlots)) stateSlots[i] = typeof init === "function" ? (init as () => T)() : init;
    const set = (v: T | ((prev: T) => T)) => {
      stateSlots[i] = typeof v === "function" ? (v as (prev: T) => T)(stateSlots[i] as T) : v;
    };
    return [stateSlots[i] as T, set];
  },
  useRef: <T,>(init: T) => {
    const i = refIdx++;
    if (!(i in refSlots)) refSlots[i] = { current: init };
    return refSlots[i] as { current: T };
  },
  useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
  useEffect: (fn: () => void) => {
    effects.push(fn);
  },
}));

import { usePhysics } from "./usePhysics";

function fixtureScene(): CompiledPhysicsScene {
  return {
    build: "b1",
    declared: true,
    material: "PLA",
    infill: 20,
    floorZ: 0,
    gravity: [0, 0, -9.81],
    defaultFriction: [0.5, 0.005, 0.0001],
    timestep: 0.001,
    solidCount: 3,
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
    pairs: [],
    props: [],
    trials: [],
    spawnPoses: [
      {
        id: "pose_bad",
        name: "Bad world hinge",
        default: false,
        poses: { body_2: { offsetMm: [50, 0, 0], rotDeg: [0, 0, 0] } },
        invalidTargets: ["Tiny undamped knob (jointed)"],
      },
    ],
    mjcf: "<mujoco/>",
    warnings: [],
    mjBodyIds: ["body_1", "body_2", "body_3"],
  };
}

function makeTrial(overrides: Partial<DeclaredTrial>): DeclaredTrial {
  return {
    id: "trial_1",
    name: "Live test",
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

afterEach(() => {
  stateSlots.length = 0;
  refSlots.length = 0;
  effects.length = 0;
  vi.unstubAllGlobals();
});

describe("usePhysics Live callbacks (P1-3)", () => {
  it("rejects incompatible joint actions, invalid spawn targets, and empty spawn_pose before mutating playback state or posting to the worker", async () => {
    const scene = fixtureScene();
    const posted: PhysicsWorkerIn[] = [];
    let workerInstance: { onmessage: ((ev: MessageEvent<PhysicsWorkerOut>) => void) | null } | null = null;

    class FakeWorker {
      onmessage: ((ev: MessageEvent<PhysicsWorkerOut>) => void) | null = null;
      onerror: ((ev: ErrorEvent) => void) | null = null;
      constructor() {
        workerInstance = this;
      }
      postMessage(msg: PhysicsWorkerIn) {
        posted.push(msg);
      }
      terminate() {}
    }

    vi.stubGlobal("Worker", FakeWorker);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        json: async () => ({ ok: true, scene, initialPenetrations: [], posePenetrations: { cad: [] } }),
      })),
    );
    vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    const vp = {
      mountPhysics: vi.fn(),
      disposePhysics: vi.fn(),
      applyPhysics: vi.fn(),
      setPhysicsPenetrations: vi.fn(),
      setPhysicsCollisions: vi.fn(),
    } as unknown as ViewportHandle;

    const render = () => {
      stateIdx = 0;
      refIdx = 0;
      effects.length = 0;
      return usePhysics({
        sessionId: "s1",
        build: "b1",
        viewport: { current: vp },
        ask: vi.fn(),
        onExit: vi.fn(),
      });
    };

    // Activate hook and run mount fetch effect.
    let hook = render();
    hook.toggle();
    hook = render();
    effects[0]!();
    await new Promise((r) => setTimeout(r, 0));

    // Deliver worker ready message, then pause playback explicitly so we verify invalid calls leave playing=false.
    const initMsg = posted.find((m) => m.type === "init")!;
    workerInstance!.onmessage!({
      data: {
        type: "ready",
        buildId: initMsg.buildId,
        initialPenetrations: [],
        posePenetrations: { cad: [] },
        snapshot: {
          simTimeS: 0,
          activePoseId: "cad",
          moves: [],
          propMatrices: [],
          bodyTelemetry: [],
          joints: [],
          contactCount: 0,
          peakContactForceN: 0,
          grabLine: null,
        },
      },
    } as unknown as MessageEvent<PhysicsWorkerOut>);
    hook = render();
    hook.setPlaying(false);
    hook = render();
    expect(hook.playing).toBe(false);

    posted.length = 0;
    (vp.setPhysicsPenetrations as ReturnType<typeof vi.fn>).mockClear();

    // 1. press on hinge -> error, zero worker messages, playing stays false, viewport untouched.
    hook.onTriggerLiveTrial(makeTrial({ action: "press", target: "joint_1" }));
    hook = render();
    expect(hook.error).toContain('Action "press" is incompatible with hinge');
    expect(hook.playing).toBe(false);
    expect(posted).toHaveLength(0);
    expect(vp.setPhysicsPenetrations).not.toHaveBeenCalled();

    // 2. turn on slide -> error, zero worker messages, playing stays false.
    hook.onTriggerLiveTrial(makeTrial({ action: "turn", target: "joint_2" }));
    hook = render();
    expect(hook.error).toContain('Action "turn" is incompatible with slide');
    expect(hook.playing).toBe(false);
    expect(posted).toHaveLength(0);

    // 3. Invalid world-hinge spawn pose -> error, zero reset dispatched, activePoseId stays "cad", playing stays false.
    hook.onTriggerLiveTrial(makeTrial({ action: "turn", target: "joint_1", spawnPose: "Bad world hinge" }));
    hook = render();
    expect(hook.error).toContain("invalid targets");
    expect(hook.activePoseId).toBe("cad");
    expect(hook.playing).toBe(false);
    expect(posted).toHaveLength(0);

    // 4. Empty spawn_pose="" -> error, zero worker messages, playing stays false.
    hook.onTriggerLiveTrial(makeTrial({ action: "turn", target: "joint_1", spawnPose: "" }));
    hook = render();
    expect(hook.error).toContain('Unknown spawn pose ""');
    expect(hook.playing).toBe(false);
    expect(posted).toHaveLength(0);

    // 5. Selecting an invalid spawn pose pill directly -> error, zero reset dispatched, playing stays false.
    hook.onSelectPose("pose_bad");
    hook = render();
    expect(hook.error).toContain("invalid targets");
    expect(hook.activePoseId).toBe("cad");
    expect(hook.playing).toBe(false);
    expect(posted).toHaveLength(0);

    // 6. Valid turn targeting body label -> clears error, starts playback, dispatches jointDrive for joint_1.
    hook.onTriggerLiveTrial(makeTrial({ action: "turn", target: "Tiny undamped knob" }));
    hook = render();
    expect(hook.error).toBeNull();
    expect(hook.playing).toBe(true);
    expect(posted).toEqual([
      expect.objectContaining({ type: "jointDrive", jointId: "joint_1", poseId: "cad" }),
    ]);
  });
});

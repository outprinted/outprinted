import loadMujoco, { type MainModule } from "@mujoco/mujoco";
import wasmUrl from "@mujoco/mujoco/mujoco.wasm?url";
import { createPhysicsSim, type PhysicsSim, type PhysicsSnapshot } from "../../../cad/physics/sim";
import type {
  CompiledPhysicsScene,
  DeclaredTrial,
  InitialPenetration,
  PhysicsTrialReport,
  Vec3,
} from "../../../cad/physics/types";

/**
 * Dedicated Web Worker running official Google DeepMind MuJoCo 4.2 WASM off
 * the main UI thread. Every outgoing frame/report carries `buildId` so stale
 * responses after a CAD rebuild or mode exit are discarded cleanly.
 * Headless verification (`runTrial`) executes on an isolated secondary sim
 * instance so checking trials never destroys the user's live scene state.
 */

export type PhysicsWorkerIn =
  | { type: "init"; buildId: string; scene: CompiledPhysicsScene; poseId?: string | null }
  | { type: "step"; buildId: string; ticks: number }
  | { type: "reset"; buildId: string; settleMs?: number; poseId?: string | null }
  | { type: "grab"; buildId: string; bodyId: string; pointMm: Vec3 }
  | { type: "hold"; buildId: string; bodyId: string; liftMm?: number }
  | { type: "moveGrab"; buildId: string; targetMm: Vec3 }
  | { type: "rotateGrab"; buildId: string; axisWorld: Vec3; angleRad: number }
  | { type: "levelGrab"; buildId: string }
  | { type: "syncGrabTarget"; buildId: string }
  | { type: "releaseGrab"; buildId: string }
  | { type: "pulse"; buildId: string; bodyId: string; forceN: number; dir: Vec3; durationMs: number; pointMm?: Vec3 | null; resetSettleMs?: number; poseId?: string | null }
  | { type: "jointDrive"; buildId: string; jointId: string; force: number; durationMs: number; resetSettleMs?: number; poseId?: string | null }
  | { type: "jointMotorDrive"; buildId: string; jointId: string; targetUser: number; maxEffort: number; speedUser: number; durationMs: number; resetSettleMs?: number; poseId?: string | null }
  | { type: "runTrial"; buildId: string; trial: DeclaredTrial }
  | { type: "dispose" };

export type PhysicsWorkerOut =
  | {
      type: "ready";
      buildId: string;
      initialPenetrations: InitialPenetration[];
      posePenetrations: Record<string, InitialPenetration[]>;
      snapshot: PhysicsSnapshot;
    }
  | { type: "frame"; buildId: string; snapshot: PhysicsSnapshot }
  | { type: "trialReport"; buildId: string; report: PhysicsTrialReport }
  | { type: "error"; buildId: string; message: string };

let mjPromise: Promise<MainModule> | null = null;
let sim: PhysicsSim | null = null;
let activeScene: CompiledPhysicsScene | null = null;
let activeBuild = "";

function ensureMj(): Promise<MainModule> {
  if (!mjPromise) {
    mjPromise = loadMujoco({
      locateFile: (file: string) => (file.endsWith(".wasm") ? wasmUrl : file),
    });
  }
  return mjPromise;
}

function disposeSim() {
  if (sim) {
    try {
      sim.close();
    } catch {
      // Ignore cleanup errors on already-disposed instances.
    }
    sim = null;
  }
  activeScene = null;
}

function post(msg: PhysicsWorkerOut) {
  self.postMessage(msg);
}

self.onmessage = async (event: MessageEvent<PhysicsWorkerIn>) => {
  const msg = event.data;
  if (msg.type === "dispose") {
    disposeSim();
    activeBuild = "";
    return;
  }

  if (msg.type === "init") {
    disposeSim();
    activeBuild = msg.buildId;
    try {
      const mj = await ensureMj();
      if (activeBuild !== msg.buildId) return;
      activeScene = msg.scene;
      sim = createPhysicsSim(mj, msg.scene);
      if (msg.poseId !== undefined && msg.poseId !== null) {
        sim.reset(0, msg.poseId);
      }
      const snap = sim.snapshot();
      const activePens = sim.posePenetrations[snap.activePoseId] ?? sim.initialPenetrations;
      post({
        type: "ready",
        buildId: msg.buildId,
        initialPenetrations: activePens,
        posePenetrations: { ...sim.posePenetrations },
        snapshot: snap,
      });
    } catch (e) {
      post({
        type: "error",
        buildId: msg.buildId,
        message: e instanceof Error ? e.message : String(e),
      });
    }
    return;
  }

  if (!sim || !activeScene || msg.buildId !== activeBuild) return;

  try {
    switch (msg.type) {
      case "step":
        post({ type: "frame", buildId: activeBuild, snapshot: sim.step(msg.ticks) });
        break;
      case "reset":
        post({ type: "frame", buildId: activeBuild, snapshot: sim.reset(msg.settleMs ?? 0, msg.poseId) });
        break;
      case "grab":
        sim.grab(msg.bodyId, msg.pointMm);
        post({ type: "frame", buildId: activeBuild, snapshot: sim.snapshot() });
        break;
      case "hold":
        sim.holdBody(msg.bodyId, msg.liftMm);
        post({ type: "frame", buildId: activeBuild, snapshot: sim.snapshot() });
        break;
      case "moveGrab":
        sim.moveGrab(msg.targetMm);
        break;
      case "rotateGrab":
        sim.rotateGrab(msg.axisWorld, msg.angleRad);
        break;
      case "levelGrab":
        sim.levelGrab();
        break;
      case "syncGrabTarget":
        sim.syncGrabTarget();
        post({ type: "frame", buildId: activeBuild, snapshot: sim.snapshot() });
        break;
      case "releaseGrab":
        sim.releaseGrab();
        post({ type: "frame", buildId: activeBuild, snapshot: sim.snapshot() });
        break;
      case "pulse":
        if (msg.resetSettleMs !== undefined || msg.poseId !== undefined) {
          sim.reset(msg.resetSettleMs ?? 0, msg.poseId);
        }
        sim.applyPulse(msg.bodyId, msg.forceN, msg.dir, msg.durationMs, msg.pointMm ?? null);
        post({ type: "frame", buildId: activeBuild, snapshot: sim.snapshot() });
        break;
      case "jointDrive":
        if (msg.resetSettleMs !== undefined || msg.poseId !== undefined) {
          sim.reset(msg.resetSettleMs ?? 0, msg.poseId);
        }
        sim.applyJointDrive(msg.jointId, msg.force, msg.durationMs);
        post({ type: "frame", buildId: activeBuild, snapshot: sim.snapshot() });
        break;
      case "jointMotorDrive":
        if (msg.resetSettleMs !== undefined || msg.poseId !== undefined) {
          sim.reset(msg.resetSettleMs ?? 0, msg.poseId);
        }
        sim.applyJointMotorDrive(msg.jointId, msg.targetUser, msg.maxEffort, msg.speedUser, msg.durationMs);
        post({ type: "frame", buildId: activeBuild, snapshot: sim.snapshot() });
        break;
      case "runTrial": {
        // Run deterministic trial on an isolated secondary MuJoCo instance so the user's live scene stays untouched!
        const mj = await ensureMj();
        if (activeBuild !== msg.buildId || !activeScene) return;
        const trialSim = createPhysicsSim(mj, activeScene);
        try {
          const report = trialSim.runTrial(msg.trial);
          post({ type: "trialReport", buildId: activeBuild, report });
        } finally {
          trialSim.close();
        }
        break;
      }
    }
  } catch (e) {
    post({
      type: "error",
      buildId: activeBuild,
      message: e instanceof Error ? e.message : String(e),
    });
  }
};

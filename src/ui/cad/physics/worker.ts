import quickjsWasmUrl from "@jitl/quickjs-ng-wasmfile-release-sync/wasm?url";
import loadMujoco, { type MainModule } from "@mujoco/mujoco";
import wasmUrl from "@mujoco/mujoco/mujoco.wasm?url";
import type { QuickJSWASMModule } from "quickjs-emscripten-core";
import { loadQuickJs } from "../../../cad/physics/script";
import { createPhysicsSim, type PhysicsSim, type PhysicsSnapshot } from "../../../cad/physics/sim";
import type { CompiledPhysicsScene, DeclaredTrial, InitialPenetration, PhysicsTrialReport, Vec3 } from "../../../cad/physics/types";

/**
 * The solver off the page's own thread: one worker plays the scene live, and a
 * second runs its checks (`usePhysics.ts`), so that a check never holds up what
 * is on screen. Every answer has the `buildId` it is of, so that one that comes
 * late, after another build or once the tab is closed, is let go.
 */

export type PhysicsWorkerIn =
  | { type: "init"; buildId: string; scene: CompiledPhysicsScene; poseId?: string | null }
  | { type: "step"; buildId: string; ticks: number }
  | { type: "reset"; buildId: string; poseId?: string | null }
  | { type: "act"; buildId: string; trial: DeclaredTrial }
  | { type: "leanTo"; buildId: string; deg: number }
  | { type: "grab"; buildId: string; bodyId: string; pointMm: Vec3 }
  | { type: "hold"; buildId: string; bodyId: string; liftMm?: number }
  | { type: "moveGrab"; buildId: string; targetMm: Vec3 }
  | { type: "rotateGrab"; buildId: string; axisWorld: Vec3; angleRad: number }
  | { type: "levelGrab"; buildId: string }
  | { type: "syncGrabTarget"; buildId: string }
  | { type: "releaseGrab"; buildId: string }
  | { type: "scriptInput"; buildId: string; id: string; value: number | boolean }
  | { type: "check"; buildId: string; trial: DeclaredTrial };

export type PhysicsWorkerOut =
  | { type: "loaded"; buildId: string }
  | {
      type: "ready";
      buildId: string;
      initialPenetrations: InitialPenetration[];
      posePenetrations: Record<string, InitialPenetration[]>;
      snapshot: PhysicsSnapshot;
    }
  | { type: "frame"; buildId: string; snapshot: PhysicsSnapshot }
  | { type: "checked"; buildId: string; report: PhysicsTrialReport }
  /** The action asked for cannot be done, and why. The scene is as it was. */
  | { type: "refused"; buildId: string; message: string }
  | { type: "error"; buildId: string; message: string };

let mjPromise: Promise<MainModule> | null = null;
let qjsPromise: Promise<QuickJSWASMModule> | null = null;
let sim: PhysicsSim | null = null;
let activeBuild = "";

function ensureMj(): Promise<MainModule> {
  mjPromise ??= loadMujoco({ locateFile: (file: string) => (file.endsWith(".wasm") ? wasmUrl : file) });
  return mjPromise;
}

function ensureQuickJs(): Promise<QuickJSWASMModule> {
  qjsPromise ??= loadQuickJs(quickjsWasmUrl);
  return qjsPromise;
}

const post = (msg: PhysicsWorkerOut) => self.postMessage(msg);

async function init(msg: Extract<PhysicsWorkerIn, { type: "init" }>) {
  sim?.close();
  sim = null;
  activeBuild = msg.buildId;
  const [mj, qjs] = await Promise.all([
    ensureMj(),
    msg.scene.script ? ensureQuickJs() : Promise.resolve(undefined),
  ]);
  if (activeBuild !== msg.buildId) return;
  // Notify the page that WASM binaries finished downloading so its script watchdog only measures script execution.
  post({ type: "loaded", buildId: msg.buildId });
  sim = createPhysicsSim(mj, msg.scene, qjs);
  // Nothing settles as it is first looked at.
  const snapshot = sim.rest(msg.poseId ?? undefined);
  post({ type: "ready", buildId: msg.buildId, initialPenetrations: sim.posePenetrations[snapshot.activePoseId] ?? sim.initialPenetrations, posePenetrations: { ...sim.posePenetrations }, snapshot });
}

/** Does what `msg` asks of the scene, and answers with it as it is then, except for pointer/slider updates that take effect on the next step. */
function run(sim: PhysicsSim, msg: Exclude<PhysicsWorkerIn, { type: "init" }>) {
  const frame = (snapshot: PhysicsSnapshot) => post({ type: "frame", buildId: activeBuild, snapshot });
  switch (msg.type) {
    case "step":
      return frame(sim.step(msg.ticks));
    case "reset":
      return frame(sim.rest(msg.poseId));
    case "act": {
      const refused = sim.act(msg.trial);
      return refused ? post({ type: "refused", buildId: activeBuild, message: refused }) : frame(sim.snapshot());
    }
    case "leanTo":
      return sim.leanTo(msg.deg);
    case "grab":
      sim.grab(msg.bodyId, msg.pointMm);
      return frame(sim.snapshot());
    case "hold":
      sim.holdBody(msg.bodyId, msg.liftMm);
      return frame(sim.snapshot());
    case "moveGrab":
      return sim.moveGrab(msg.targetMm);
    case "rotateGrab":
      return sim.rotateGrab(msg.axisWorld, msg.angleRad);
    case "levelGrab":
      return sim.levelGrab();
    case "syncGrabTarget":
      sim.syncGrabTarget();
      return frame(sim.snapshot());
    case "releaseGrab":
      sim.releaseGrab();
      return frame(sim.snapshot());
    case "scriptInput":
      sim.setScriptInput(msg.id, msg.value);
      return frame(sim.snapshot());
    case "check":
      return post({ type: "checked", buildId: activeBuild, report: sim.runTrial(msg.trial) });
  }
}

self.onmessage = async ({ data: msg }: MessageEvent<PhysicsWorkerIn>) => {
  try {
    if (msg.type === "init") await init(msg);
    else if (sim && msg.buildId === activeBuild) run(sim, msg);
  } catch (e) {
    post({ type: "error", buildId: msg.buildId, message: e instanceof Error ? e.message : String(e) });
  }
};

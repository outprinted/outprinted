import { parentPort } from "node:worker_threads";
import loadMujoco from "@mujoco/mujoco";
import type { QuickJSWASMModule } from "quickjs-emscripten-core";
import { loadQuickJs } from "./script";
import { createPhysicsSim, type PhysicsSnapshot } from "./sim";
import type { CompiledPhysicsScene, DeclaredTrial, InitialPenetration, PhysicsTrialReport, ScriptCheckReport } from "./types";

/**
 * The solver without a screen, on a thread of its own (nodeRunner.ts): the
 * same `createPhysicsSim` and MuJoCo as the stage's worker in the browser.
 */

export type Ask = { scene: CompiledPhysicsScene } & (
  | { what: "trials"; trials: readonly DeclaredTrial[] }
  | { what: "start" }
  | { what: "overlaps"; mm: number }
  | { what: "scriptChecks"; name?: string }
  | { what: "scriptCheckNames" }
  | {
      what: "stepTo";
      atMs: number;
      trial?: DeclaredTrial;
      inputs?: Record<string, number | boolean>;
      settleMs?: number;
      poseId?: string;
    }
);

/** What is in what where the scene starts, as it is built and in each of its start poses. */
export interface Start {
  initialPenetrations: InitialPenetration[];
  posePenetrations: Record<string, InitialPenetration[]>;
}

export type Answer = PhysicsTrialReport[] | Start | InitialPenetration[] | ScriptCheckReport[] | string[] | PhysicsSnapshot;

export type Reply = { progress: PhysicsTrialReport | ScriptCheckReport } | { result: Answer } | { error: string };

const mujoco = loadMujoco();
let quickjs: Promise<QuickJSWASMModule> | null = null;
const ensureQuickJs = () => (quickjs ??= loadQuickJs());

async function answer(ask: Ask): Promise<Answer> {
  // Static initial-overlap checks inspect only CAD/MuJoCo rest poses and never run sim.js init() on the server.
  const needsScript = Boolean(ask.scene.script) && ask.what !== "start" && ask.what !== "overlaps";
  const scene = needsScript ? ask.scene : ask.scene.script ? { ...ask.scene, script: undefined } : ask.scene;
  const [mj, qjs] = await Promise.all([mujoco, needsScript ? ensureQuickJs() : Promise.resolve(undefined)]);
  const sim = createPhysicsSim(mj, scene, qjs);
  try {
    if (ask.what === "trials") {
      const reports: PhysicsTrialReport[] = [];
      for (const tr of ask.trials) {
        const report = sim.runTrial(tr);
        reports.push(report);
        parentPort!.postMessage({ progress: report } satisfies Reply);
      }
      return reports;
    }
    if (ask.what === "scriptChecks") {
      return sim.runScriptChecks(ask.name, (report) => {
        parentPort!.postMessage({ progress: report } satisfies Reply);
      });
    }
    if (ask.what === "scriptCheckNames") {
      return sim.scriptCheckNames();
    }
    if (ask.what === "stepTo") {
      if (!Number.isFinite(ask.atMs) || ask.atMs < 0) {
        throw new Error(`Invalid stepTo atMs: ${ask.atMs}`);
      }
      if (ask.trial) {
        const err = sim.act(ask.trial);
        if (err) throw new Error(err);
      } else {
        const defaultPose = ask.scene.spawnPoses.find((p) => p.default)?.id ?? "cad";
        sim.reset(ask.settleMs ?? 0, ask.poseId ?? defaultPose);
      }
      if (ask.inputs) {
        for (const [k, v] of Object.entries(ask.inputs)) {
          sim.setScriptInput(k, v);
        }
      }
      const ticks = Math.round(ask.atMs / (ask.scene.timestep * 1000));
      return ticks > 0 ? sim.step(ticks) : sim.snapshot();
    }
    if (ask.what === "overlaps") return sim.overlaps(ask.mm);
    return { initialPenetrations: sim.initialPenetrations, posePenetrations: { ...sim.posePenetrations } };
  } finally {
    sim.close();
  }
}

parentPort!.on("message", (ask: Ask) => {
  void answer(ask).then(
    (result) => parentPort!.postMessage({ result } satisfies Reply),
    (e: unknown) => parentPort!.postMessage({ error: e instanceof Error ? e.message : String(e) } satisfies Reply),
  );
});

import { parentPort } from "node:worker_threads";
import loadMujoco from "@mujoco/mujoco";
import { createPhysicsSim } from "./sim";
import type { CompiledPhysicsScene, DeclaredTrial, InitialPenetration, PhysicsTrialReport } from "./types";

/**
 * The solver without a screen, on a thread of its own (nodeRunner.ts): the
 * same `createPhysicsSim` and MuJoCo as the stage's worker in the browser.
 */

export type Ask = { scene: CompiledPhysicsScene } & ({ what: "trials"; trials: readonly DeclaredTrial[] } | { what: "start" } | { what: "overlaps"; mm: number });

/** What is in what where the scene starts, as it is built and in each of its start poses. */
export interface Start {
  initialPenetrations: InitialPenetration[];
  posePenetrations: Record<string, InitialPenetration[]>;
}

export type Answer = PhysicsTrialReport[] | Start | InitialPenetration[];

export type Reply = { progress: PhysicsTrialReport } | { result: Answer } | { error: string };

const mujoco = loadMujoco();

async function answer(ask: Ask): Promise<Answer> {
  const sim = createPhysicsSim(await mujoco, ask.scene);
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

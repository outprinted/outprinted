import loadMujoco, { type MainModule } from "@mujoco/mujoco";
import { perProcess } from "@platform/shared/process.ts";
import { createPhysicsSim } from "./sim";
import type { CompiledPhysicsScene, DeclaredTrial, InitialPenetration, PhysicsTrialReport } from "./types";

/**
 * Headless Node.js MuJoCo 4.2 WASM runner for repeatable physics trials
 * (`check_physics` MCP tool and server-side initial penetration validation),
 * executing the exact same WASM binary and `createPhysicsSim` engine as the
 * interactive browser Web Worker.
 */

const mjModule = perProcess("mujoco-node", () => ({
  promise: null as Promise<MainModule> | null,
}));

export function getNodeMujoco(): Promise<MainModule> {
  if (!mjModule.promise) {
    mjModule.promise = loadMujoco();
  }
  return mjModule.promise;
}

/** Audit frame-0 contact penetrations in Node across CAD rest pose and every declared spawn pose. */
export async function checkInitialPenetrations(
  scene: CompiledPhysicsScene,
): Promise<{ initialPenetrations: InitialPenetration[]; posePenetrations: Record<string, InitialPenetration[]> }> {
  const mj = await getNodeMujoco();
  const sim = createPhysicsSim(mj, scene);
  try {
    return {
      initialPenetrations: sim.initialPenetrations,
      posePenetrations: { ...sim.posePenetrations },
    };
  } finally {
    sim.close();
  }
}

/** Run one or more physics trials headlessly in Node.js with MuJoCo 4.2 WASM. */
export async function runHeadlessTrials(
  scene: CompiledPhysicsScene,
  trials?: readonly DeclaredTrial[],
): Promise<PhysicsTrialReport[]> {
  const mj = await getNodeMujoco();
  const sim = createPhysicsSim(mj, scene);
  try {
    const list: readonly DeclaredTrial[] =
      trials && trials.length > 0
        ? trials
        : scene.trials.length > 0
          ? scene.trials
          : [
              {
                id: "trial_drop",
                name: "Settle under gravity",
                action: "drop",
                target: null,
                forceN: null,
                dir: null,
                point: null,
                torqueNm: null,
                durationMs: 70,
                settleMs: 1200,
                runMs: 500,
                expect: null,
              },
            ];
    return list.map((tr) => sim.runTrial(tr));
  } finally {
    sim.close();
  }
}

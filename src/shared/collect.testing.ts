import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

/**
 * Exposes V8's `gc()` for memory retention tests (`src/document/memory.test.ts`,
 * `src/engine/checks/verify.test.ts`).
 */
setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

/**
 * Everything nothing holds, collected: a few times, a timer between each,
 * so what a finished job kept alive goes too (a WeakRef made or read in a
 * job holds its target to the job's end).
 */
export async function collected(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    gc();
    await new Promise((settle) => setTimeout(settle, 20));
  }
}

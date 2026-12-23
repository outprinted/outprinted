import { join } from "node:path";
import { SLICER_HINT, slicerUnder } from "./orca";

/**
 * The unit tests' global setup (vitest.config.ts): without OrcaSlicer they
 * stop here and say how to install it. Without the binary the tests that
 * slice would skip, the suite green having sliced nothing. It
 * looks under the checkout this file is in, as the tests' runs do, and
 * loads only orca.ts, which imports nothing of the app.
 */
export default function requireSlicer() {
  if (!slicerUnder(join(import.meta.dirname, "..", "..", ".."))) throw new Error(SLICER_HINT);
}

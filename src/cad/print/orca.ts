import { accessSync, constants, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";

/**
 * Where OrcaSlicer is on this machine: the pinned release `pnpm setup:orca`
 * unpacks into .cache/orcaslicer under `root`, with the profiles of the makes
 * the printer picker lists (setup.sh PROFILES),
 * as the desktop's runtime pack carries it. Its profiles are read there too
 * by print's half of the engine (`engine/print/presets.cpp`). Imports only
 * Node built-ins so `tools.setup.ts` can run it directly.
 */

/** What a machine without OrcaSlicer is told to run. */
export const SLICER_HINT = "OrcaSlicer is not installed: run `pnpm setup:orca` (fetches the pinned release into .cache/orcaslicer).";

/** OrcaSlicer on a machine, as a slice's job names it (box.ts Job). */
export interface Slicer {
  /** The binary, by its real path. */
  bin: string;
  /** Its installation folder, with its profiles under it. */
  dir: string;
  /** Its version, as its folder says it: "2.4.2". */
  version: string;
  /** Where it loads its libraries from: its own first, then the stand-ins setup:orca builds for the ones its window needs and its command line never calls. */
  libs: string;
}

/** OrcaSlicer under `root`, or null when it is not installed there: on Windows its command line's program, setup:orca's (orca-slicer-cli.c), beside its libraries, its profiles beside it. */
export function slicerUnder(root: string): Slicer | null {
  try {
    const dir = realpathSync(join(root, ".cache", "orcaslicer"));
    const bin = process.platform === "win32" ? join(dir, "orca-slicer-cli.exe") : join(dir, "bin", "orca-slicer");
    accessSync(bin, constants.X_OK);
    return {
      bin,
      dir,
      version: readFileSync(join(dir, ".orcaslicer-version"), "utf8").trim(),
      libs: [join(dir, "lib", "orca-runtime"), join(dir, "bin"), join(dir, "stubs")].join(":"),
    };
  } catch {
    return null;
  }
}

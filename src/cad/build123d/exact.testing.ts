import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { ROOT } from "../../shared/env";
import { readObjects } from "../mesh/objects.testing";
import { FINISHES, type ParsedMesh } from "../mesh/triangles";
import { pythonImports } from "./imports";
import { fontsIn } from "./locate";
import { locatePython, setupHint } from "./run";

/** Each object of a build written at `out`: the `.objects` written beside the STEP, each by its name where it has one. */
export const heldBeside = (out: string): ParsedMesh[] => readObjects(new Uint8Array(readFileSync(`${out}.objects`)))!.map(({ name, mesh }) => (name ? { ...mesh, name } : mesh));

/**
 * A program run as a build runs it, as `main.py` in the folder `dir`, by
 * build123d/runner.py run directly: what it said, and the STEP it wrote,
 * its `.objects` beside it.
 */
export async function runMain(dir: string, main: string, cacheDir?: string): Promise<{ stderr: string; out: string }> {
  const python = locatePython();
  if (!python) throw new Error(setupHint());
  writeFileSync(join(dir, "main.py"), main);
  const args = ["-I", "-B", "-X", "utf8", join(ROOT, "build123d", "runner.py"), "main.py", "out.step", JSON.stringify(Object.keys(FINISHES)), fontsIn(python.dir)];
  if (cacheDir) args.push(cacheDir);
  const { stderr } = await promisify(execFile)(
    python.bin,
    args,
    { cwd: dir, env: {}, maxBuffer: 1 << 26 },
  );
  return { stderr, out: join(dir, "out.step") };
}

/**
 * A STEP's solids read back through Python build123d (`imports.ts` `read`),
 * returning the meshes written to `.objects`.
 */
export async function readBack(step: Uint8Array): Promise<ParsedMesh[]> {
  const dir = mkdtempSync(join(tmpdir(), "read-back-"));
  try {
    writeFileSync(join(dir, "model.step"), step);
    return heldBeside((await runMain(dir, pythonImports.read("model.step", "step"))).out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

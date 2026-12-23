import { accessSync, constants, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";

/**
 * Locates the installed standalone Python build123d runtime under `<root>/.cache/build123d`
 * (created by `pnpm setup:build123d`). Imports Node built-ins only.
 */
export interface PythonInstall {
  bin: string;
  dir: string;
}

/** The standalone Python install under `root`, or null where it is not set up. */
export function pythonUnder(root: string, platform: string = process.platform): PythonInstall | null {
  const installed = join(root, ".cache", "build123d");
  const windows = platform === "win32";
  const binIn = (dir: string) => join(dir, "python", ...(windows ? ["python.exe"] : ["bin", "python3"]));
  try {
    accessSync(binIn(installed), constants.X_OK);
    accessSync(join(installed, ".installed"));
  } catch {
    return null;
  }
  const real = realpathSync(installed);
  return { bin: realpathSync(binIn(real)), dir: real };
}

/** Shipped Liberation fonts folder inside the build123d install. */
export const fontsIn = (dir: string): string => join(dir, "fonts");

/** Pre-built library_docs JSON index inside the build123d install. */
export const docsIn = (dir: string): string => join(dir, "docs.json");

/** Tiny Python `-c` bootstrap kept well under Windows's 32 KB CreateProcess limit; reads UTF-8 Python source from stdin or a JSON file in cwd. */
export const pythonBootstrap = (varName: string, filename: string, fromFile?: string): string => {
  const load = fromFile ? `open(${JSON.stringify(fromFile)},encoding='utf-8').read()` : "sys.stdin.readline()";
  return `import json,sys;${varName}=json.loads(${load});exec(compile(${varName}['code'],${JSON.stringify(filename)},'exec'))`;
};

/** The installed packages' folder inside the build123d install (setup.sh SITE), which the index's sources are files of; undefined when absent. */
export function siteIn(dir: string, platform: string = process.platform): string | undefined {
  if (platform === "win32") return join(dir, "python", "Lib", "site-packages");
  const lib = join(dir, "python", "lib");
  try {
    const py = readdirSync(lib).find((name) => /^python3\.\d+$/.test(name));
    return py ? join(lib, py, "site-packages") : undefined;
  } catch {
    return undefined;
  }
}

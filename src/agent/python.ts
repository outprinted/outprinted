import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { promisify } from "node:util";
import { memo } from "@platform/shared/process.ts";
import PATCHES_PY from "../../build123d/patches.py?raw";
import SCRATCH_PY from "../../build123d/scratch.py?raw";
import { fontsIn, type PythonInstall, siteIn } from "../cad/build123d/locate";
import { locatePython } from "../cad/build123d/run";

/**
 * The app's own Python for the commands its coding agents run: a venv of it, first on their PATH and their
 * VIRTUAL_ENV, so that python, python3, uv run and uv pip reach the build123d that build_project builds with, and what
 * else a script needs is installed there, never in the app's runtime; and on their PYTHONPATH a sitecustomize that
 * holds every environment made from the app's Python to its own packages, fonts and fixes (build123d/scratch.py),
 * and keeps build123d and OCP out of any other Python, where they could only be of another version.
 */

const run = promisify(execFile);

/** Those of the lock's names no program imports as the lock's: svgelements' tests, which would hide the standard library's. */
const UNPINNED = new Set(["test", "tests"]);

/**
 * Each top-level name the app's packages install, as a program imports it, with its distribution's name and
 * version: from each distribution's RECORD, the modules and the regular packages, not the folders of its libraries
 * and scripts. The stand-ins setup.sh adds have no RECORD, and stay what any other copy of them replaces.
 */
function pinnedIn(site: string): Record<string, [string, string]> {
  const pinned: Record<string, [string, string]> = {};
  for (const entry of readdirSync(site)) {
    const named = /^([^-]+)-(.+)\.dist-info$/.exec(entry);
    if (!named) continue;
    const record = (() => {
      try {
        return readFileSync(join(site, entry, "RECORD"), "utf8");
      } catch {
        return "";
      }
    })();
    const files = record.split(/\r?\n/).map((line) => line.split(",")[0].replaceAll("\\", "/"));
    const packages = new Set(files.flatMap((f) => /^([A-Za-z_]\w*)\/__init__\.py$/.exec(f)?.[1] ?? []));
    const modules = files.flatMap((f) => /^([A-Za-z_]\w*)(?:\.[\w-]+)?\.(?:py|so|pyd)$/.exec(f)?.[1] ?? []);
    for (const name of [...packages, ...modules]) if (!UNPINNED.has(name)) pinned[name] = [named[1], named[2]];
  }
  return pinned;
}

/** Write a helper Python module as plain `.py` source, removing any stale `.pyc` left by an older release. */
function moduleFile(dir: string, name: string, code: string) {
  rmSync(join(dir, `${name}.pyc`), { force: true });
  writeFileSync(join(dir, `${name}.py`), code);
}

/** What every Python started from the agents' environment runs first; plain source, for a Python of any version. */
function sitecustomize(python: PythonInstall, site: string, venvPython: string, windows: boolean): string {
  // The prefix the app's Python, and every environment made from it, has as sys.base_prefix.
  const home = windows ? dirname(python.bin) : dirname(dirname(python.bin));
  const told = JSON.stringify(`build123d and OCP are the app's own, in its Python: run this with python3 (${venvPython}), the one build_project builds with.`);
  return `# The app's coding agents' Python (src/agent/python.ts), first on their PYTHONPATH: the app's own packages in its Python, and none in another.
import os as _os
import sys as _sys


class _NotHere(object):
    def find_spec(self, name, path=None, target=None):
        if name in ("build123d", "OCP"):
            raise ModuleNotFoundError(${told}, name=name)
        return None


def _app():
    here = _os.path.normcase(_os.path.dirname(_os.path.abspath(__file__)))
    try:
        if _os.path.normcase(_os.path.realpath(_sys.base_prefix)) == _os.path.normcase(_os.path.realpath(${JSON.stringify(home)})):
            import _app_scratch

            _app_scratch.install(${JSON.stringify(site)}, ${JSON.stringify(fontsIn(python.dir))}, ${JSON.stringify(pinnedIn(site))})
        else:
            _sys.meta_path.insert(0, _NotHere())
    except Exception as e:
        _sys.stderr.write("The app's packages are not held in this Python: %r\\n" % (e,))
    # The sitecustomize this one is first of, which this Python would have run without it.
    import importlib.machinery
    import importlib.util

    rest = [p for p in _sys.path if _os.path.normcase(_os.path.abspath(p or _os.getcwd())) != here]
    spec = importlib.machinery.PathFinder.find_spec("sitecustomize", rest)
    if spec is not None and spec.loader is not None:
        spec.loader.exec_module(importlib.util.module_from_spec(spec))


_app()
`;
}

/** The venv at `dir`, made again from `python` where it is not of it; its folder of commands. */
async function venvOf(python: PythonInstall, dir: string, windows: boolean): Promise<string> {
  const commands = join(dir, windows ? "Scripts" : "bin");
  const made = (() => {
    try {
      return /^home\s*=\s*(.*?)\s*$/m.exec(readFileSync(join(dir, "pyvenv.cfg"), "utf8"))?.[1];
    } catch {
      return undefined;
    }
  })();
  if (made === dirname(python.bin) && existsSync(join(commands, windows ? "python.exe" : "python3"))) return commands;
  rmSync(dir, { recursive: true, force: true });
  // With pip, for an agent with no uv: what it installs goes in the venv.
  await run(python.bin, ["-I", "-m", "venv", "--system-site-packages", dir], { timeout: 120_000, windowsHide: true });
  return commands;
}

/** The agents' folder made ready: the venv, and the folder their PYTHONPATH begins with. */
async function readied(python: PythonInstall, dir: string): Promise<{ venv: string; commands: string; held: string } | undefined> {
  const windows = process.platform === "win32";
  const site = siteIn(python.dir);
  if (!site) return undefined;
  const venv = join(dir, "venv");
  const commands = await venvOf(python, venv, windows);
  const held = join(dir, "site");
  mkdirSync(held, { recursive: true });
  moduleFile(held, "_app_scratch", SCRATCH_PY);
  moduleFile(held, "_app_patches", PATCHES_PY);
  writeFileSync(join(held, "sitecustomize.py"), sitecustomize(python, site, join(commands, windows ? "python.exe" : "python3"), windows));
  return { venv, commands, held };
}

const ready = memo<string, Promise<Awaited<ReturnType<typeof readied>>>>();

/** The variable of `env` named `name` as the system has it: Windows's PATH may be "Path". */
const keyOf = (env: NodeJS.ProcessEnv, name: string) => (process.platform === "win32" ? Object.keys(env).find((k) => k.toUpperCase() === name) : undefined) ?? name;

/**
 * What the agents' environment adds to `base`, the server's, for their commands to reach the app's own Python, kept
 * in `dir`; nothing where the app has no Python, or it could not be made ready, which is said once.
 */
export async function agentsPython(dir: string, base: NodeJS.ProcessEnv, python = locatePython()): Promise<Record<string, string>> {
  if (!python) return {};
  const at = await ready.get(`${dir}\0${python.bin}`, () =>
    readied(python, dir).catch((e: unknown) => {
      console.warn(`The coding agents run their commands without the app's Python: ${e instanceof Error ? e.message : String(e)}`);
      return undefined;
    }),
  );
  if (!at) return {};
  const path = keyOf(base, "PATH");
  const pythonPath = keyOf(base, "PYTHONPATH");
  return {
    [path]: [at.commands, base[path]].filter(Boolean).join(delimiter),
    VIRTUAL_ENV: at.venv,
    [pythonPath]: [at.held, base[pythonPath]].filter(Boolean).join(delimiter),
  };
}

import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import type { Plugin } from "rolldown";

import type { ShellSource } from "./electronPin.ts";
import type { RequiredSystemLayer, System } from "./manifest.ts";

/**
 * What an app's release module exports, which build.ts, try-report.ts and
 * publish.ts are given first, by its path: what its shell is built from,
 * the release's version, each layer's hash on a system as this checkout
 * would build it (the shell's `electronShellHashFor`), which a live
 * release's layer is reused by, and what stages the sources a release must
 * offer beside it under `<out>/source/`.
 */
export interface AppRelease {
  readonly SOURCE: ShellSource;
  readonly VERSION: string;
  readonly computeSystemHashes: (system: System) => Promise<Record<RequiredSystemLayer, string>>;
  readonly computeOptionalHashes?: (system: System) => Promise<Partial<Record<"fea", string>>>;
  readonly stageSources: (out: string, version: string) => Promise<readonly unknown[]>;
}

/** The app's release module at `path`, from where the script was started. */
export async function appRelease(path: string | undefined): Promise<AppRelease> {
  if (!path) throw new Error("the app's release module goes first: node <script>.ts <module> ...");
  return (await import(pathToFileURL(resolve(process.env.INIT_CWD ?? process.cwd(), path)).href)) as AppRelease;
}

const ENTRY_ID = "\0desktop:entry.ts";

/** The shell's two programs as virtual Rolldown entries: electron.ts `startElectron` and launcher.ts `runLauncher`, each started with the app's `SHELL`. */
export function programs({ root, shell }: Pick<ShellSource, "root" | "shell">) {
  const program = (file: string, start: string) => {
    const code = `import { ${start} } from ${JSON.stringify(join(import.meta.dirname, file))};\nimport { SHELL } from ${JSON.stringify(join(root, shell))};\nvoid ${start}(SHELL);\n`;
    const plugin: Plugin = {
      name: "desktop:entry",
      resolveId: (id) => (id === ENTRY_ID ? ENTRY_ID : null),
      load: (id) => (id === ENTRY_ID ? { code, moduleType: "ts" } : null),
    };
    return { input: ENTRY_ID, plugin };
  };
  return { electron: program("electron.ts", "startElectron"), launcher: program("launcher.ts", "runLauncher") };
}

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, type Dirent } from "node:fs";
import { join, relative, sep } from "node:path";

/**
 * The engine's sources as the checkout has them: the name all of it gives
 * the engine (`sourcesOf`), which engine/setup.sh builds it with and the
 * engine says. Read where the app is built or a process of it starts from
 * source (scripts/imports.ts `builtConstants`; src/shared/built.ts
 * `engineCode`) and where the desktop app's runtime is packed
 * (apps/product/runtime/pack.ts, layers.ts), under Node alone: so it
 * imports nothing but Node's.
 */

/** The files under `dir` but its tests, by their paths from `from`, with `/` between their names on every system as the setup names them, in the byte order of the paths. */
function filesUnder(from: string, dir: string): string[] {
  return (readdirSync(join(from, dir), { recursive: true, withFileTypes: true }) as Dirent[])
    .filter((e) => e.isFile() && !e.name.endsWith(".test.ts"))
    .map((e) => relative(from, join(e.parentPath, e.name)).replaceAll(sep, "/"))
    .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}

/**
 * What the checkout's engine sources name it: every file of engine/ but
 * its tests, each by its path there and its text, in the byte order of the
 * paths, then every file of agpl/ but its tests, by its path from the
 * checkout's root: the first 12 hex digits of their SHA-256, as
 * engine/setup.sh hashes them.
 */
export function sourcesOf(root: string): string {
  const hash = createHash("sha256");
  const add = (from: string, files: string[]) => {
    for (const f of files) hash.update(`${f}\0`).update(readFileSync(join(from, f))).update("\0");
  };
  add(join(root, "engine"), filesUnder(join(root, "engine"), "."));
  add(root, filesUnder(root, "agpl"));
  return hash.digest("hex").slice(0, 12);
}

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { builtCommit } from "./built";

/**
 * The checkout: where .env and .cache/ live, whichever app runs from it.
 * Found by walking up from the working directory to the folder of the
 * workspace (its pnpm-workspace.yaml), so a server or script started in an
 * app's folder (apps/product, which has a package.json of its own), or with
 * a cwd of its own, still finds them instead of silently running without them.
 * Or the folder APP_ROOT names, from the working directory where it is
 * relative: a box's image (/app), and a runtime pack, whose runtime.json
 * names its own folder, which its server is started in
 * (apps/product/runtime/pack.ts).
 */
export const ROOT: string = (() => {
  const rootEnv = process.env.APP_ROOT;
  if (rootEnv) return resolve(rootEnv);
  let dir = process.cwd();
  for (;;) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return dir;
    const up = dirname(dir);
    if (up === dir) return process.cwd();
    dir = up;
  }
})();

/** The folder of the checkout a machine of the person's own keeps its documents in, unless APP_DOCS names another (src/store/store.ts DOCS): one name whatever the app, so a rename of its brand moves nothing kept. */
export const DOCS_DIR = ".cad";

/**
 * Load .env from ROOT, and when APP_DOCS is set (as in the packaged desktop
 * app, where ROOT is an ephemeral store folder and APP_DOCS is
 * `~/.<id>/documents`), also from the parent of APP_DOCS so user settings
 * like APP_HOSTS survive app updates. Variables already set win.
 */
try {
  process.loadEnvFile(join(ROOT, ".env"));
} catch {
  // No .env is fine: everything but the agent works without a model.
}
const docsEnv = process.env.APP_DOCS;
if (docsEnv) {
  try {
    process.loadEnvFile(join(dirname(resolve(docsEnv)), ".env"));
  } catch {
    // No user-level .env beside the documents folder is fine.
  }
}

/**
 * Current app commit: embedded at build time for releases (with `-dirty` for
 * uncommitted work), or read directly from `.git/HEAD` when running from source.
 */
export function appCommit(): string | undefined {
  const built = builtCommit();
  if (built) return built;
  try {
    // A worktree's .git is a file naming its own git directory, whose `commondir` holds the branches.
    let git = join(ROOT, ".git");
    if (statSync(git).isFile()) git = resolve(ROOT, readFileSync(git, "utf8").replace(/^gitdir:/, "").trim());
    const head = readFileSync(join(git, "HEAD"), "utf8").trim();
    const ref = /^ref: (.+)$/.exec(head)?.[1];
    if (!ref) return head;
    const common = existsSync(join(git, "commondir")) ? resolve(git, readFileSync(join(git, "commondir"), "utf8").trim()) : git;
    if (existsSync(join(common, ref))) return readFileSync(join(common, ref), "utf8").trim();
    return readFileSync(join(common, "packed-refs"), "utf8").split("\n").find((l) => l.endsWith(` ${ref}`))?.slice(0, 40);
  } catch {
    return undefined;
  }
}

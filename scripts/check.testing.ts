import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * For tests only: a checkout to run `pnpm check` in, in a moment where the
 * real one takes six minutes. It is a git repository of its own in a
 * temporary folder, with this checkout's scripts/check.sh, the `check`
 * script of its package.json and its .gitignore committed, and a `pnpm`
 * that stands in for the real one: `pnpm check` runs what package.json says
 * it runs, and `pnpm run` picks from the five checks as pnpm does
 * (typecheck, knip, the unit tests, the documents' tests and the browser
 * tests), the one named or every one a /pattern/ matches, all begun
 * together, and ends at the first that fails. Each of the five is whatever
 * shell the test hands it, with its name in `$SCRIPT` — `true` when the test
 * says nothing, `false` for a failing suite, a test of `$SCRIPT` for one
 * failing suite of the five, a command that writes a file for a suite that
 * leaves something behind. Everything else asked of pnpm (a release's
 * install and setups) does nothing. Every `pnpm run` is written down as it begins, with the
 * check that made it, its folder and what it picked, which is how a test
 * knows whether the five ran, where, and what waited for what: the stand-in
 * comes back from a run only when the scripts it picked have ended, so a
 * later line began after an earlier one's scripts were over.
 */

const HERE = join(import.meta.dirname, "..");

const PNPM = `#!/usr/bin/env bash
case $1 in
  check) shift; export CHECK=$$; eval "$(node -p 'require("./package.json").scripts.check')"' "$@"' ;;
  run)
    case $2 in /*/) picks=\${2:1:-1} ;; *) picks="^$2\\$" ;; esac
    scripts=$(printf '%s\\n' typecheck knip test test:docs test:browser | grep -E "$picks" | xargs)
    printf '%s\\t%s\\t%s\\n' "$CHECK" "$PWD" "$scripts" >>"$STATE/runs"
    for SCRIPT in $scripts; do eval "$SUITE" || exit 1; done ;;
esac
`;

export interface Checkout {
  /** The main checkout's folder; a test makes its linked worktrees beside it. */
  root: string;
  /** Runs a line of shell in the main checkout, or in the folder `at`, with `suite` as each of the five checks: what it printed and how it ended. */
  sh(command: string, options?: { at?: string; suite?: string; env?: Record<string, string> }): { out: string; status: number | null };
  /** The folder of each check that ran any of the five so far, in order. */
  suites(): string[];
  /** What the last check to run any of the five ran: the scripts of each `pnpm run` it made, in order. */
  stages(): string[][];
}

export function checkout(): Checkout {
  const state = realpathSync(mkdtempSync(join(tmpdir(), "cad-check-test-")));
  const root = join(state, "main");
  mkdirSync(join(state, "bin"));
  writeFileSync(join(state, "bin", "pnpm"), PNPM);
  chmodSync(join(state, "bin", "pnpm"), 0o755);
  mkdirSync(join(root, "scripts"), { recursive: true });
  cpSync(join(HERE, "scripts", "check.sh"), join(root, "scripts", "check.sh"));
  cpSync(join(HERE, ".gitignore"), join(root, ".gitignore"));
  const { check } = (JSON.parse(readFileSync(join(HERE, "package.json"), "utf8")) as { scripts: { check: string } }).scripts;
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { check } }));

  const env = {
    ...process.env,
    PATH: `${join(state, "bin")}:${process.env.PATH}`,
    STATE: state,
    // This machine's git settings are not the test's: no hooks, no signing, and a name to commit as.
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_AUTHOR_NAME: "A test",
    GIT_AUTHOR_EMAIL: "test@cad.test",
    GIT_COMMITTER_NAME: "A test",
    GIT_COMMITTER_EMAIL: "test@cad.test",
  };
  const sh: Checkout["sh"] = (command, options = {}) => {
    const run = spawnSync("bash", ["-c", command], { cwd: options.at ?? root, encoding: "utf8", env: { ...env, SUITE: options.suite ?? "true", ...options.env } });
    return { out: run.stdout.trim(), status: run.status };
  };
  const made = sh("git init -q -b main && git add -A && git commit -q -m 'a checkout'");
  if (made.status !== 0) throw new Error(`could not make a checkout at ${root}`);
  const runs = () =>
    (existsSync(join(state, "runs")) ? readFileSync(join(state, "runs"), "utf8").split("\n").filter(Boolean) : []).map((line) => {
      const [check, at, scripts] = line.split("\t");
      return { check, at, scripts: scripts.split(" ") };
    });
  return {
    root,
    sh,
    suites: () =>
      runs()
        .filter((run, i, all) => run.check !== all[i - 1]?.check)
        .map((run) => run.at),
    stages: () =>
      runs()
        .filter((run, _, all) => run.check === all.at(-1)?.check)
        .map((run) => run.scripts),
  };
}

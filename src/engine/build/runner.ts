import { createHash } from "node:crypto";
import { closeSync, constants, cpSync, fstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { memo, perProcess } from "@platform/shared/process.ts";
import { BUILD123D } from "../../cad/build123d/names";
import { locatePython, said as readBuild123d, setupHint, version as pythonVersion, warm as pythonWarm } from "../../cad/build123d/run";
import type { EchoLine } from "../../shared/echo";
import type { Diagnostic } from "../../shared/types";
import { builtFiles, currentProject, filesDir, type Linked } from "../../store/project";
import { aheadSignal, Lift } from "./ahead";
import { boxFolders, keepAnswers, lost, type MadeBy, madeAs, madeOfKept, removeRun, run } from "./box";
import type { Ran } from "./direct";
import type { After, Made, Timed } from "./jobs";
import { layLinked, LINKED_DIR } from "./linked";
import { keepOutput, readSaid } from "./outputs";

/**
 * Runs a Python `build123d` program into an isolated scratch folder via the
 * warm CPython daemon (`warm.ts`, `src/cad/build123d/run.ts`), caches outputs
 * by key (`outputs.ts`), and dispatches follow-up native engine jobs (`box.ts`).
 */

/** A directory's entries, by name; none when it cannot be read. */
function listDir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** Why no build123d render can run, or null when Python build123d is installed. */
export function cannotRender(): string | null {
  return locatePython() ? null : setupHint();
}

const versions = memo<string, Promise<string | null>>({ keep: (said) => (said === null ? 0 : Infinity) });

/** Installed build123d version string (folded into output keys); null when missing. */
export async function programVersion(): Promise<string | null> {
  const where = locatePython();
  if (!where) return null;
  return versions.get(BUILD123D.id, () => pythonVersion(where));
}

export interface RenderResult {
  ok: boolean;
  /** Compile and evaluation errors, one per line, with the noise stripped. */
  errors: string[];
  warnings: string[];
  /** Whatever the program echo()ed — the model's own printf debugging — as its language reads each line, up to the streaming parse's cap. */
  echo: EchoLine[];
  /** How many more echo lines came past that cap. */
  moreEchoes?: number;
  /** Structured metadata parsed from stderr (`src/cad/build123d/run.ts`), e.g. poses/pieces. */
  kept?: Readonly<Record<string, unknown>>;
  /** The file it wrote; empty when nothing was built, and for a run read back from the store (keptRender), whose file stays there and the box is handed by its key. */
  output: Uint8Array;
  /**
   * How long the program ran, ms, as the box timed it (direct.ts Ran): what
   * one more render of the program costs. Not the wait for its place in the engine's line, nor
   * laying out or sending the project's files the first time a box needs them.
   */
  ms: number;
  /** The errors and warnings above, typed, with the line and file they name. */
  diagnostics: Diagnostic[];
  /** Raw stderr stored in `outputs.ts` so cached runs can be re-parsed by `src/cad/build123d/run.ts`. */
  stderr: string;
}

/**
 * What a program gets to build in, and what it gets once it has shown it needs
 * more: asked for again as it was after running out of time, or a setting of a
 * part whose own build was slow (`timeoutFrom`). Two, as a program that never
 * ends must not hold the agent ten minutes to say so.
 */
const TIMEOUT = 120_000;
const LONG_TIMEOUT = 600_000;

/** The time a setting of a build that took `ms` gets. */
export const timeoutFrom = (ms = 0): number => Math.min(LONG_TIMEOUT, Math.max(TIMEOUT, 3 * ms));

/** The renders that ran out of their time, by key (`outputKey`), the last few hundred. */
const ranOut = perProcess("renders-ran-out", () => new Set<string>());
const RAN_OUT_MOST = 500;

function noteRanOut(key: string): void {
  ranOut.add(key);
  if (ranOut.size > RAN_OUT_MOST) ranOut.delete(ranOut.values().next().value!);
}

/** What a build may add to its run's folder, bytes, its STEP and objects among it: about a hundred times what the bench's projects and the examples write (threaded-jar's 9.5 MB the most), in the machine's memory where the folder is in /dev/shm. */
const WRITES = 2 ** 30;

/** The program's HOME inside the scratch directory; a project's own entry of that name is not linked beside the main file. */
const HOME_DIR = ".cad-home";

/** A run of a language's program: how the box ended it, what it said, the file it wrote, how long it ran, ms (RenderResult `ms`), the time it had, and what the box made of the file (`after`). */
type Spawned = Pick<Ran, "end" | "code" | "signal" | "error" | "stderr" | "ms"> & { output: Buffer | null; timeoutMs: number; made?: Made[]; projectDir?: string };

/**
 * Matches run-folder prefixes in stderr so `src/cad/build123d/run.ts` can strip
 * them back to project-relative paths. Anchored after whitespace/comma/quote to
 * avoid catastrophic backtracking on long single-token stderr lines.
 */
const FOLDERS = /(?<![^\s,'])[^\s,']*[/\\]cad-(?:run-[^/\\\s,']+|projects(?:-\d+)?[/\\][0-9a-f]{40})[/\\]/g;

/** A run that never started, and why: read by its language as one the box did not carry through. */
const unstarted = (why: string, timeoutMs: number): Spawned => ({ end: "failed", code: null, error: why, stderr: "", ms: 0, output: null, timeoutMs });

/**
 * Spawns one isolated `build123d` run in a temporary scratch directory (with
 * project files symlinked at top level and an isolated `HOME_DIR`) via `box.ts`,
 * optionally running follow-up engine `after` jobs on the output before returning.
 */
export async function spawnProgram(opts: { code: string; ext: string; timeout?: number; files?: { dir: string; id: string }; linked?: Linked; signal?: AbortSignal; now?: boolean; lift?: Lift; after?: { key: string; jobs: readonly After[] | ((stderr: string) => readonly After[]) } }): Promise<Spawned> {
  const { code, ext, timeout = TIMEOUT, files } = opts;
  const where = locatePython();
  if (!where) return unstarted(setupHint(), timeout);
  const main = BUILD123D.main;
  let folders: { runs: string; languages: string };
  try {
    folders = await boxFolders();
  } catch (e) {
    return unstarted(lost(e), timeout);
  }
  const dir = realpathSync(mkdtempSync(join(folders.runs, "cad-run-")));
  const src = join(dir, main);
  const wrote = `.cad-render.${ext}`;
  const out = join(dir, wrote);
  const home = join(dir, HOME_DIR);
  try {
    writeFileSync(src, code);
    mkdirSync(home);
    if (files) for (const name of listDir(files.dir)) if (name !== ".complete" && name !== main && name !== HOME_DIR && name !== LINKED_DIR) (process.platform === "win32" ? cpSync(join(files.dir, name), join(dir, name), { recursive: true }) : symlinkSync(join(files.dir, name), join(dir, name)));
    if (opts.linked) {
      try {
        await layLinked(dir, opts.linked, opts.signal);
      } catch (e) {
        return unstarted(`a part it links cannot be read: ${e instanceof Error ? e.message : String(e)}`, timeout);
      }
    }
    const cache = join(folders.languages, BUILD123D.id);
    // A piece kept is keyed by its source and what it reads by name (build123d/kept.py): what else it may read is the project's other files and the parts it links.
    const project = createHash("sha256").update([(await builtFiles(files?.id)) ?? "", opts.linked?.key ?? ""].join("\0")).digest("hex");
    const warm = { args: pythonWarm.args, init: pythonWarm.init(where), request: { main: src, out, dir, home, cache, project } };
    const followed = opts.after ? { after: { hold: { file: wrote, key: opts.after.key }, jobs: opts.after.jobs } } : {};
    const ran = await run({ kind: "render", now: opts.now, bin: where.bin, args: [], env: {}, run: dir, warm, outputs: [wrote], timeout, maxOutput: 64 * 1024 * 1024, maxWritten: WRITES, signal: opts.signal, ...(opts.lift ? { lift: opts.lift } : {}), ...followed });
    const output = wroteAt(out);
    const after = ran.made ? { made: ran.made } : {};
    return { end: ran.end, code: ran.code, ...(ran.signal !== undefined ? { signal: ran.signal } : {}), ...(ran.error !== undefined ? { error: ran.error } : {}), stderr: ran.stderr, ms: ran.ms, output, timeoutMs: timeout, ...(files ? { projectDir: files.dir } : {}), ...after };
  } finally {
    void removeRun(dir);
  }
}

/**
 * What a run wrote at `path` in its folder, for the store, which keeps it
 * whole; null where it wrote no file there. A link a program left in its
 * place is not followed — the server would keep, and export as the build,
 * whatever file of its own the link names — nor a pipe opened, which would
 * wait for a writer, as the engine holds neither (engine.ts `holdFile`).
 */
function wroteAt(path: string): Buffer | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    return fstatSync(fd).isFile() ? readFileSync(fd) : null;
  } finally {
    closeSync(fd);
  }
}

async function runProgram(code: string, ext: string, opts: { timeout?: number; signal?: AbortSignal; now?: boolean; lift?: Lift; after?: { key: string; jobs: readonly After[] | ((stderr: string) => readonly After[]) } }): Promise<Spawned> {
  const { filesId: id, linked } = currentProject() ?? {};
  let dir: string | undefined;
  try {
    dir = await filesDir(id);
  } catch (e) {
    return unstarted(`the project's files cannot be read: ${e instanceof Error ? e.message : String(e)}`, opts.timeout ?? TIMEOUT);
  }
  return spawnProgram({ code, ext, ...opts, ...(id && dir ? { files: { dir, id } } : {}), ...(linked ? { linked } : {}) });
}

/** How renderProgram runs a program. */
export interface RenderOptions<T extends readonly After[] = readonly After[]> {
  /** Output format written by the build: `"objects"` (VXOB) for normal builds or `"step"` for on-demand STEP export. */
  format: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  now?: boolean;
  /** Where it is made ahead, how an ask that comes to wait on it lifts it (ahead.ts Lift; keptRender). */
  lift?: Lift;
  /**
   * What the box makes of the file (box.ts `after`), in the result's `made`
   * whenever the program built: in the box beside the render, before it
   * answers, so what a render is read into crosses once, with it. Handed
   * the key the box holds the file under (`outputKey`), and what the run
   * kept (`kept`, e.g. poses/pieces) once it exits.
   */
  after?: (key: string, kept?: Readonly<Record<string, unknown>>) => T;
}

/** Stable SHA-256 key for a build123d render; its last field, empty for a build that links no other part, is what it links (Linked `key`). */
export async function outputKey(code: string, filesId: string | undefined, linked?: string): Promise<string | undefined> {
  const version = await programVersion();
  if (!version) return undefined;
  return createHash("sha256").update([code, (await builtFiles(filesId)) ?? "", version, linked ?? ""].join("\0")).digest("hex");
}

/** The key of a render of `code` in the project being rendered (`currentProject`). */
const keyHere = (code: string): Promise<string | undefined> => outputKey(code, currentProject()?.filesId, currentProject()?.linked?.key);

/**
 * Renders under way in this process, by key: the Lift of each, and how to
 * end one made ahead (`end`). An ask of a program one is building waits for
 * it and reads what it kept, lifting one made ahead, not building it twice;
 * one made ahead that has not begun in the box has nothing to wait for, as
 * the engine's idle class may hold it for as long as the machine is busy:
 * it is ended, and the ask builds it at once.
 */
const underWay = perProcess("renders-under-way", () => new Map<string, { done: Promise<unknown>; lift: Lift; end?: () => void }>());

/** Once `done` settles, or `signal` ends the wait first. */
const until = (done: Promise<unknown>, signal: AbortSignal | undefined): Promise<void> =>
  new Promise<void>((settled) => {
    if (signal?.aborted) return settled();
    const end = () => {
      signal?.removeEventListener("abort", end);
      settled();
    };
    signal?.addEventListener("abort", end, { once: true });
    done.then(end, end);
  });

export async function keptRender<const T extends readonly After[] = []>(code: string, opts: RenderOptions<T>): Promise<{ run: Rendered<T>; key?: string; stored?: true }> {
  const key = await keyHere(code);
  let said = key ? await readSaid(key) : null;
  const going = key && !said ? underWay.get(key) : undefined;
  const asked = !aheadSignal();
  if (going?.end && asked && !going.lift.started) going.end();
  else if (key && going) {
    const waited = going.end && asked ? going.lift.wait() : undefined;
    try {
      await until(going.done, opts.signal);
    } finally {
      waited?.();
    }
    said = await readSaid(key);
  }
  if (said && key) {
    const run = readBuild123d(code, { end: "exited", code: 0, ...said, output: STORED, timeoutMs: opts.timeoutMs ?? TIMEOUT, folders: FOLDERS });
    const jobs = opts.after?.(key, run.kept);
    return { run: jobs?.length && run.ok ? { ...run, made: await madeOfKept(jobs) } : run, key, stored: true };
  }
  const lift = new Lift();
  const stop = asked ? undefined : new AbortController();
  const signal = stop && opts.signal ? AbortSignal.any([opts.signal, stop.signal]) : (stop?.signal ?? opts.signal);
  const rendering = (async () => {
    const run = await renderProgram(code, { ...opts, ...(signal ? { signal } : {}), lift });
    if (key && run.ok) {
      keepOutput(key, opts.format, run, await programVersion());
      if (run.made && opts.after) keepAnswers(opts.after(key, run.kept), run.made as readonly Timed<unknown>[]);
    }
    return run;
  })();
  const mine = key ? { done: rendering, lift, ...(stop ? { end: () => stop.abort() } : {}) } : undefined;
  if (key && mine) underWay.set(key, mine);
  try {
    return { run: await rendering, ...(key ? { key } : {}) };
  } finally {
    if (key && underWay.get(key) === mine) underWay.delete(key);
  }
}

/** How the box ends a run that says nothing of its program (Rendered `unfinished`): one that printed past its limit was the program's doing. */
const UNFINISHED: ReadonlySet<Ran["end"]> = new Set(["timeout", "stopped", "failed"]);

/** What a run read back from the store is read as having written: a file, which is not read. */
const STORED = new Uint8Array(0);

/** A render's result, with what its `after` made of it, in that order, whenever it built, what the box holds of its file where that is another form of it (`held`), and whether the machine failed it (`unfinished`). */
export type Rendered<T extends readonly After[]> = RenderResult & {
  made?: MadeBy<T>;
  /**
   * True when execution stopped due to infrastructure (timeout, abort, or
   * failed spawn) rather than a program error — callers avoid caching these
   * as permanent results (@platform/shared/process.ts, `src/cad/checks/sweep.ts`).
   */
  unfinished?: true;
};

/**
 * Renders `code` into `format` (`"objects"` or `"step"`), parses stderr via
 * `src/cad/build123d/run.ts`, and runs any `after` jobs on the produced output.
 * Pass `signal` for renders tied to a turn or budgeted sweep cutoff (not shared unbudgeted renders).
 */
export async function renderProgram<const T extends readonly After[] = []>(code: string, opts: RenderOptions<T>): Promise<Rendered<T>> {
  const cannot = cannotRender();
  if (cannot) return { ok: false, errors: [cannot], warnings: [], echo: [], output: new Uint8Array(), ms: 0, diagnostics: [{ code: `no-${BUILD123D.id}`, category: "compilation", severity: "error", message: cannot }], stderr: "", unfinished: true };

  const key = await keyHere(code);
  const timeout = key && ranOut.has(key) ? LONG_TIMEOUT : (opts.timeoutMs ?? TIMEOUT);
  // Parse stderr once inside `after.jobs` and reuse it for normal successful builds to avoid parsing twice.
  let parsed: RenderResult | undefined;
  const afterOpt =
    key && opts.after
      ? {
          key,
          jobs: (stderr: string) => {
            parsed = readBuild123d(code, { end: "exited", code: 0, stderr, ms: 0, output: STORED, timeoutMs: timeout, folders: FOLDERS });
            return opts.after!(key, parsed.kept);
          },
        }
      : undefined;
  const spawned = await runProgram(code, opts.format, { timeout, signal: opts.signal, now: opts.now, ...(opts.lift ? { lift: opts.lift } : {}), ...(afterOpt ? { after: afterOpt } : {}) });
  const longer = spawned.end === "timeout" && !!key && timeout < LONG_TIMEOUT;
  if (longer) noteRanOut(key);
  const said =
    parsed && parsed.ok && spawned.end === "exited" && spawned.code === 0 && spawned.output && spawned.stderr === parsed.stderr
      ? { ...parsed, output: new Uint8Array(spawned.output), ms: spawned.ms }
      : readBuild123d(code, { ...spawned, folders: FOLDERS, ...(longer ? { longerMs: LONG_TIMEOUT } : {}) });
  const r = UNFINISHED.has(spawned.end) ? { ...said, unfinished: true as const } : said;
  if (!r.ok || !spawned.made) return r;
  return { ...r, ...(spawned.made.length ? { made: madeAs<T>(spawned.made) } : {}) };
}

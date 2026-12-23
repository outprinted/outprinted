import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { once } from "@platform/shared/process.ts";
import { locatePython, warm as pythonWarm } from "../../cad/build123d/run";
import { engineCode } from "../../shared/built";
import { ROOT } from "../../shared/env";
import { aheadSignal, asAsked, type Lift, whenQuiet } from "./ahead";
import type { Ran } from "./direct";
import { type Engine, engineOn, engineRun, PLACES } from "./engine";
import { keysOf, NOT_HELD, type SentArgs } from "./held";
import { JobFailed, type Jobs, type Made, madeOf, type Name, type Result, type After, type Timed } from "./jobs";
import { keepJob, readJob, readOutputFile } from "./outputs";
import { SYSTEM } from "./system";
import { encode } from "./values";
import { warmReady, warmRun } from "./warm";

/**
 * Local execution over this machine's native engine (engine.ts), whose
 * children a warm language daemon forks for its builds (warm.ts): runs isolated child programs and geometry jobs,
 * supplies unheld outputs from the blob store, and caches job answers in
 * outputs.ts.
 */
export interface Job {
  /** Job category ("render", "slice", etc.). */
  kind: string;
  /** Runs one at a time on the machine's engine, taking every core. */
  alone?: true;
  /** A render someone is waiting on: does not wait behind a batch. */
  now?: boolean;
  bin: string;
  args: string[];
  env: Record<string, string | undefined>;
  /**
   * Prepared scratch folder where the program starts and writes its outputs;
   * exclusive while in flight (`run` enforces this so concurrent jobs never
   * collide on temporary files or write-growth accounting).
   */
  run: string;
  /** A build run in the persistent warm Python daemon (`warm.ts`). */
  warm?: { args: string[]; init: Record<string, unknown>; request: Record<string, string> };
  /** Files or folders under `run` read afterwards. */
  outputs: string[];
  /** Timeout, ms. */
  timeout: number;
  /** Stdout and stderr byte cap each. */
  maxOutput: number;
  /** Maximum bytes the run may add to its run folder (Ran `wrote`). */
  maxWritten: number;
  /** Stops the job when aborted. */
  signal?: AbortSignal;
  /** A job made ahead that an ask may come to wait on: from then on what is left of it runs as asked (ahead.ts Lift). */
  lift?: Lift;
  /**
   * Follow-up engine jobs run on what the program wrote before answering:
   * optionally holds a file under `hold.key` first, then runs `jobs` (which
   * may be computed from `stderr` once the run exits).
   */
  after?: { hold?: { file: string; key: string }; jobs: readonly After[] | ((stderr: string) => readonly After[]) };
}

/** How a job's run ended (direct.ts Ran), with what its `after` made in order. */
export type Done = Ran & { made?: Made[] };

/** Supply a key the engine no longer holds from the blob store (outputs.ts). */
const supplied = (key: string): Promise<Uint8Array> => readOutputFile(key, "objects");

/** This machine's engine, rooted in `APP_ENGINE_FOLDER` when set or the user's shared engine folder. */
const engineHere = (): Promise<Engine> => engineOn(ROOT, {}, process.env.APP_ENGINE_FOLDER?.trim() || undefined);

/** Scheduling options for a job: idle class when running ahead of an ask, until an ask waits on it (`lift`), else as requested. */
function howAsked(job: Job): { now?: boolean; idle?: boolean; signal?: AbortSignal; lift?: Lift } {
  const idle = aheadSignal();
  if (!idle) return { now: job.now, signal: job.signal };
  return { idle: true, signal: job.signal ? AbortSignal.any([job.signal, idle]) : idle, ...(job.lift ? { lift: job.lift } : {}) };
}

async function runJob(job: Job): Promise<Done> {
  const { warm } = job;
  const ran = warm
    ? await warmRun(engineHere(), { bin: job.bin, args: warm.args, init: warm.init, request: warm.request, run: job.run, timeout: job.timeout, maxOutput: job.maxOutput, maxWritten: job.maxWritten, ...howAsked(job) })
    : await engineRun(engineHere(), { bin: job.bin, args: job.args, env: job.env, run: job.run, timeout: job.timeout, maxOutput: job.maxOutput, maxWritten: job.maxWritten, alone: job.alone, ...howAsked(job) });
  const after = job.after;
  const jobs = after && ran.end === "exited" ? [...(typeof after.jobs === "function" ? after.jobs(ran.stderr) : after.jobs)] : undefined;
  // An engine that does not start keeps nothing: every `after` job fails with its reason.
  const asked = job.lift?.asked;
  const made = after && jobs ? await engineHere().then((here) => madeOf(job.run, { ...(after.hold ? { hold: after.hold } : {}), jobs }, here, asked ? undefined : aheadSignal(), job.now || asked), (e: Error) => jobs.map((): Made => ({ error: e.message }))) : undefined;
  return made ? { ...ran, made } : ran;
}

/** Run a geometry job directly in the local engine, supplying any unheld keys from the blob store first. */
async function compute(job: Name, args: unknown[], now?: boolean): Promise<Timed<unknown>> {
  const engine = await engineHere();
  const keys = keysOf(args);
  if (keys.length) for (const key of await engine.lacking(keys)) await engine.hold(key, await supplied(key));
  const idle = now ? undefined : aheadSignal();
  return engine.compute(job, args, now ? { now } : idle ? { idle: true, signal: idle } : {});
}

/** Sentence shown when a run did not carry through. */
export const lost = (why: unknown): string => `The build engine did not finish this run (${typeof why === "string" ? why : words(why)}). Nothing is wrong with the part: try again in a moment.`;

const words = (e: unknown): string => {
  const err = e as Error & { cause?: { code?: string; message?: string } };
  return [err?.message ?? String(e), err?.cause?.code ?? err?.cause?.message].filter(Boolean).join(": ");
};

/** Retry a geometry job once if the engine evicted a held key between check and read. */
async function again(runCompute: (job: Name, args: unknown[]) => Promise<Timed<unknown>>, job: Name, args: unknown[]): Promise<Timed<unknown>> {
  try {
    return await runCompute(job, args);
  } catch (e) {
    if (!(e instanceof Error) || !e.message.startsWith(NOT_HELD)) throw e;
    return runCompute(job, args);
  }
}

/** How many renders a batch asks for at once. */
export const rendersAtOnce = (): number => PLACES;

/** Whether this machine currently runs on battery. */
export const boxOnBattery = async (): Promise<boolean> => (await engineHere()).onBattery();

/** Warm the local engine and warm build123d daemon once per process (src/server.ts). */
export const boxReady = once((): void => {
  const where = locatePython();
  void engineHere().then((engine) => where && warmReady(engine, where.bin, pythonWarm.args, pythonWarm.init(where)), () => undefined);
});

/** Local engine folders for runs and per-language build caches. */
export async function boxFolders(): Promise<{ runs: string; languages: string }> {
  const { hello } = await engineHere();
  return { runs: hello.runs, languages: join(hello.folder, "languages") };
}

/**
 * Remove a run folder once its job finishes, retrying briefly on Windows where
 * file handles or antivirus scanners can lag behind process exit.
 */
export async function removeRun(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }).catch(() => undefined);
}

/** Folders of runs currently in flight, each exclusive to one run. */
const running = new Set<string>();

/** Run a job to completion in the local engine, deferring ahead-of-ask work while asked work runs. */
export async function run(job: Job): Promise<Done> {
  if (running.has(job.run)) throw new Error(`${job.run} is the folder of a run in flight: a run's folder is its own while it runs (box.ts Job \`run\`)`);
  running.add(job.run);
  try {
    const idle = aheadSignal();
    if (!idle) return await asAsked(() => runJob(job));
    if (!(await whenQuiet(idle))) return { end: "stopped", code: null, stdout: "", stderr: "", error: "The operation was aborted", ms: 0 };
    return await runJob(job);
  } finally {
    running.delete(job.run);
  }
}

/**
 * Run a geometry job in the local engine, returning its cached answer when
 * already stored for the same engine code, system, and arguments.
 */
async function timedInBox<K extends Name>(job: K, ...args: SentArgs<Parameters<Jobs[K]>>): Promise<Timed<Result<K>>> {
  const name = keptAs(job, args);
  const keeps = job !== KEPT_BY_ASKER;
  const kept = keeps ? ((await readJob(name)) as Timed<Result<K>> | null) : null;
  if (kept) return kept;
  const idle = aheadSignal();
  if (idle && !(await whenQuiet(idle))) throw new JobFailed(`${job} was not run: the work it was made for ended`);
  const runCompute = () => again((j, a) => compute(j, a), job, args) as Promise<Timed<Result<K>>>;
  const done = await (idle ? runCompute() : asAsked(runCompute));
  if (keeps) keepJob(name, done);
  return done;
}

/** Job whose answer is kept by its caller's conversation rather than the output blob cache. */
const KEPT_BY_ASKER: Name = "pictureArea";

/** Persist `after` job outputs alongside a kept render so future processes read them directly. */
export function keepAnswers(jobs: readonly After[], made: readonly Timed<unknown>[]): void {
  jobs.forEach((t, i) => made[i] && keepJob(keptAs(t.job, t.args), made[i]));
}

/** Cache key for a job answer, prefixed with the first build key so sweepOutputs reclaims it together. */
function keptAs(job: Name, args: unknown[]): string {
  const hash = createHash("sha256").update(`${engineCode()} ${SYSTEM}\0${job}\0`).update(encode(args)).digest("hex");
  return `${keysOf(args)[0] ?? "jobs"}.${job}.${hash}`;
}

/** A geometry job of jobs.ts in the local engine (`timedInBox`): its result. */
export const inBox = <K extends Name>(job: K, ...args: SentArgs<Parameters<Jobs[K]>>): Promise<Result<K>> => timedInBox(job, ...args).then((done) => done.result);

/** A plugin's jobs, by name, each a function of what it takes. */
type PluginJobs = Readonly<Record<string, (...args: never[]) => unknown>>;

/**
 * Typed access to a plugin's engine-half jobs (`<plugin>.<job>`):
 * `inBox` caches results, `after` builds a follow-up descriptor, and `now`
 * runs uncached with priority.
 */
export function boxJobs<J extends PluginJobs, N extends readonly [unknown, unknown] = never>(plugin: string) {
  const asked = timedInBox as unknown as (job: string, ...args: unknown[]) => Promise<Timed<unknown>>;
  return {
    inBox<K extends keyof J & string>(job: K, ...args: SentArgs<Parameters<J[K]>, N>): Promise<Awaited<ReturnType<J[K]>>> {
      return asked(`${plugin}.${job}`, ...args).then((done) => done.result as Awaited<ReturnType<J[K]>>);
    },
    after<K extends keyof J & string>(job: K, ...args: SentArgs<Parameters<J[K]>, N>): After<Awaited<ReturnType<J[K]>>> {
      return { job: `${plugin}.${job}` as Name, args };
    },
    now<K extends keyof J & string>(job: K, ...args: SentArgs<Parameters<J[K]>, N>): Promise<Awaited<ReturnType<J[K]>>> {
      return again((j, a) => compute(j, a, true), `${plugin}.${job}` as Name, args).then((done) => done.result as Awaited<ReturnType<J[K]>>);
    },
  };
}

/** What each of `T` made: its result, and how long it ran. */
export type MadeBy<T extends readonly After[]> = { -readonly [I in keyof T]: T[I] extends After<infer R> ? Timed<R> : never };

/** Unwrap `Done.made` in order, throwing `JobFailed` if any `after` job failed. */
export function madeAs<T extends readonly After[]>(made: Made[]): MadeBy<T> {
  for (const one of made) if ("error" in one) throw new JobFailed(one.error);
  return made as MadeBy<T>;
}

/** Run `after` jobs individually for a render read back from storage. */
export function madeOfKept<T extends readonly After[]>(jobs: T): Promise<MadeBy<T>> {
  const job = timedInBox as (job: Name, ...args: unknown[]) => Promise<Timed<unknown>>;
  return Promise.all(jobs.map((t) => job(t.job, ...t.args))) as Promise<MadeBy<T>>;
}

import { join } from "node:path";
import type { Engine } from "./engine";
import type { Written } from "./held";

/**
 * The box's work besides a run (box.ts `inBox`): the jobs of the native
 * engine (engine/, engine.ts), each a function of the values it reads that
 * returns plain data — objects, arrays, strings, numbers, typed arrays — so
 * it crosses to the engine and back (values.ts).
 * What a job reads of a build is named, not sent (held.ts): the engine
 * reads it from the file it keeps.
 *
 * The core's own job follows no render: an area of a picture pictured
 * closer, for inspect_file's region (`pictureArea`, commands/files.ts), the
 * engine's (engine/core/), declared here by what it takes and answers.
 * Every other is a plugin's half of the engine's (CAD's measures, meshes
 * and pictures of a part, `cad.measureBuild`; the exports' files,
 * `exports.stl`; print's Bambu project, `print.bambuFile`; a model
 * imported, `import.model`), asked through box.ts `boxJobs` as
 * `<id>.<job>`, typed beside its server half.
 *
 * What a job needs of the program the server reads and hands it as plain
 * facts, or it is in what the job is handed already; what the program
 * says of a build the server reads after the job.
 *
 * This file imports nothing but Node's own modules and the engine's types:
 * the engine's tests run engine.ts, which imports it, under Node alone.
 */

/** The core's jobs, the native engine's (engine/core/), by what they take and answer. */
export interface Jobs {
  /** `region` — [left, top, right, bottom], fractions from the top left, already held to that shape by the caller — of the picture `bytes`, or why it could not be read (engine/core/picture.cpp). */
  pictureArea(bytes: Uint8Array, mimeType: string, region: readonly number[], longest: number, most: number, options?: { grid?: boolean; brighten?: boolean }): Area | { unread: string };
}

/** An area of a picture, pictured closer: in the picture's own format, a JPEG as a JPEG and a PNG, with its transparency, as a PNG. */
interface Area {
  mimeType: string;
  data: Uint8Array;
  /** The picture's size, px. */
  of: [number, number];
  /** The area's size in the picture, px, and as pictured. */
  cut: [number, number];
  size: [number, number];
  scale: number;
  /** Pixel spacing in original-image pixels and top-left crop origin, present when `grid` is requested. */
  gridStep?: number;
  origin?: [number, number];
}

/** The longest a job may run, ms: the box admits it for this much of a person's day (box.ts). */
export const JOB_TIMEOUT = 120_000;

/** A job, by name: the core's (`Jobs`), or a plugin's, `<id>.<job>`, as its server half types it. */
export type Name = keyof Jobs;
/** What a job answers. */
export type Result<K extends Name> = Awaited<ReturnType<Jobs[K]>>;

/** A job's result, and how long it ran in the engine, in whole ms, as a run's time is (direct.ts Ran): what doing it again costs. Not the wait for its turn. */
export interface Timed<R> {
  result: R;
  ms: number;
}

/**
 * A job of what the box makes of a run before it answers it (box.ts Job
 * `after`): its arguments name what the run wrote, the file it holds by its
 * key or a path in the run's folder (held.ts). `R` is what it answers, for
 * the types alone, which a run's `made` is typed by (box.ts MadeBy).
 */
export interface After<R = unknown> {
  job: Name;
  args: unknown[];
  /** Never set: what the job answers, for the types alone. */
  readonly answers?: R;
}

/** What a job made, and how long it ran, ms; or why it did not. */
export type Made = Timed<unknown> | { error: string };

/** What keeps the files a job names (engine.ts): the engine, the one writer of what the box keeps, whose kept-data folder its jobs read, and which runs the jobs of a run's `after`. */
type Keeper = Pick<Engine, "holdFile" | "compute">;

/**
 * A job of the box that did not answer: it threw or ran past its time, or
 * the box did not carry it through. What it was asked to read is what made
 * it fail, not the program, so the build it was part of is said to have
 * failed in its words (render.ts renderProject), rather than the request or
 * the turn that asked ending on it; and a route that asked it answers it in
 * its words, with its `status` (the route guard, src/routes/api/-guard.ts):
 * 422 where the job did not answer what it was asked, 503 where the box did
 * not carry it through — the engine not there or ended — which asking
 * again in a moment may get past.
 */
export class JobFailed extends Error {
  readonly status: 422 | 503;
  // Written out, not as the constructor's: the box's server runs this file as Node strips its types.
  constructor(message: string, status: 422 | 503 = 422) {
    super(message);
    this.status = status;
  }
}

/**
 * What the jobs of a run's `after` (box.ts Job) make of what it wrote in its
 * run folder `dir`, side by side, each with how long it ran or why it did
 * not: what either box does once a program has exited, before it answers.
 * With `hold`, the file it wrote at the top of the folder is kept by the
 * engine under its key first (`keeper`), which the jobs name it by
 * (held.ts), read where the run wrote it (engine.ts `holdFile`): its bytes
 * cross to nobody for it. A run that wrote none made nothing — a program
 * writes no file for an empty part — and nothing is kept, which the jobs
 * read as no triangles. Each is the engine's, of the idle class with
 * `idle`. Undefined where something that is not a file is in its place:
 * what a program left there is not followed. Where the engine could not
 * keep the file, every job says why. What a job names of the folder
 * (held.ts `written`) it is given where that is.
 */
export async function madeOf(dir: string, after: { hold?: { file: string; key: string }; jobs: After[] }, keeper: Keeper, idle?: AbortSignal, now?: boolean): Promise<Made[] | undefined> {
  if (after.hold) {
    let file: boolean;
    try {
      file = await keeper.holdFile(after.hold.key, join(dir, after.hold.file));
    } catch (e) {
      return after.jobs.map((): Made => ({ error: (e as Error).message }));
    }
    if (!file) return undefined;
  }
  const opts = idle ? { idle: true, signal: idle } : now ? { now: true } : {};
  return Promise.all(
    after.jobs.map(({ job, args }: After): Promise<Made> =>
      Promise.resolve()
        .then(() => keeper.compute(job, inRun(dir, args) as unknown[], opts))
        .then(
          (made): Made => made,
          (e: Error): Made => ({ error: e.message }),
        ),
    ),
  );
}

/** Values with each name of what the run wrote (held.ts `Written`) made into where it is in the run folder `dir`; a path out of the folder is refused. */
function inRun(dir: string, value: unknown): unknown {
  if (!value || typeof value !== "object" || ArrayBuffer.isView(value)) return value;
  if (Array.isArray(value)) return value.map((v) => inRun(dir, v));
  const { written } = value as Partial<Written>;
  if (typeof written === "string") {
    if (!written.split("/").every((part) => part && part !== "." && part !== "..")) throw new Error(`not a path in the run's folder: ${JSON.stringify(written)}`);
    return join(dir, written);
  }
  return Object.fromEntries(Object.entries(value).map(([k, x]) => [k, inRun(dir, x)]));
}

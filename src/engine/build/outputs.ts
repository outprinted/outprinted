import { memo, perProcess } from "@platform/shared/process.ts";
import { appCommit } from "../../shared/env";
import { engineCode } from "../../shared/built";
import { aheadSignal } from "./ahead";
import { getBlob, putBlob, streamBlob, sweepBlobs } from "../../store/blobs";
import type { Timed } from "./jobs";
import { type Build, BUILD_KEYS } from "./state";
import { SYSTEM } from "./system";
import { decode, encode } from "./values";

/**
 * Persistent blob cache (`src/store/blobs.ts`, under `outputs/`) for build
 * artifacts, reports, derived views, engine job results, parameter sweeps, and
 * OrcaSlicer slices so identical builds and jobs are never recomputed across
 * restarts. Writes are atomic (`store.ts`); the hourly sweep (`src/commands/workspace.ts`)
 * prunes entries unused for a week.
 */

const at = (name: string) => `outputs/${name}`;

/** A program's run as it is kept: what it wrote, what it said, and how long it took, ms. */
interface StoredRun {
  output: Uint8Array;
  stderr: string;
  ms: number;
}

/** The stored run of this key, its file of `format`, or null when there is none whole. */
export async function readOutput(key: string, format: string): Promise<StoredRun | null> {
  const [said, output] = await Promise.all([getBlob(at(`${key}.json`)), getBlob(at(`${key}.${format}`))]);
  const meta = said && parse(said);
  return meta && output && typeof meta.stderr === "string" && typeof meta.ms === "number" ? { output, stderr: meta.stderr, ms: meta.ms } : null;
}

/**
 * What a stored run said and how long it took, without its file: what a
 * document opened again reads (runner.ts keptRender), its file staying here
 * for the box to be handed by key. The JSON is written after the file
 * (`keepOutput`), so where it is, the file is too. Null when there is none.
 */
export async function readSaid(key: string): Promise<Omit<StoredRun, "output"> | null> {
  await runsKept.get(key);
  const said = await getBlob(at(`${key}.json`));
  const meta = said && parse(said);
  return meta && typeof meta.stderr === "string" && typeof meta.ms === "number" ? { stderr: meta.stderr, ms: meta.ms } : null;
}

/**
 * The runs of this process being kept (`keepOutput`), by key, until they are:
 * a read of one (`readSaid`) waits for it, so the same program asked again
 * meanwhile — a setting two of a sweep's meet at, which it asks one after
 * the other (checks/sweep.ts) — reads it rather than building it
 * again, on a store whose write takes a while as on one whose does not.
 */
const runsKept = perProcess("keeping-outputs", () => new Map<string, Promise<void>>());

/** The program that made the run kept under `key`, as it named itself (runner.ts programVersion, `keepOutput`'s `program`); null where none is said. */
export async function madeByProgram(key: string): Promise<string | null> {
  const said = await getBlob(at(`${key}.json`));
  const meta = said && parse(said);
  return meta && typeof meta.program === "string" ? meta.program : null;
}

/** Keep a run and its file of `format`, without waiting: the file first, since an output is read only when its JSON is there too. `program` is the program that wrote it, as it names itself (runner.ts programVersion), which a document opened again reads to tell whether another made its build (`madeByProgram`, document/ahead.ts rebuildAhead). */
export function keepOutput(key: string, format: string, run: StoredRun, program: string | null): void {
  const kept = (async () => {
    await putBlob(at(`${key}.${format}`), run.output);
    await putBlob(at(`${key}.json`), Buffer.from(JSON.stringify({ stderr: run.stderr, ms: run.ms, program })));
  })()
    .catch((e) => console.error(`[cad] could not keep output ${key}:`, e instanceof Error ? e.message : e))
    .finally(() => {
      if (runsKept.get(key) === kept) runsKept.delete(key);
    });
  runsKept.set(key, kept);
}

/**
 * The file of `format` a run kept under `key` wrote, as a box that no
 * longer holds the key is handed it (box.ts `supplied`). What a job names
 * was rendered, and so kept. Throws when it is not kept, which a job then
 * says.
 */
export async function readOutputFile(key: string, format: string): Promise<Uint8Array> {
  const bytes = await getBlob(at(`${key}.${format}`));
  if (bytes) return bytes;
  throw new Error(`the build ${key.slice(0, 12)} is no longer kept: build it again`);
}

/**
 * Alias a stored output and its derived blobs (`keeps`, e.g. viewport mesh)
 * from key `from` to `to` for note-only changes (`render.ts sameBuild`).
 */
export async function keepAs(from: string, to: string, keeps: ReadonlyArray<(key: string) => string>, format: string, program: string | null): Promise<void> {
  if (from === to) return;
  try {
    const [run, ...kept] = await Promise.all([readOutput(from, format), ...keeps.map((nameOf) => getBlob(at(nameOf(from))))]);
    if (run) keepOutput(to, format, run as NonNullable<typeof run>, program);
    keeps.forEach((nameOf, i) => {
      const bytes = kept[i];
      if (bytes) void keptOnce(nameOf(to), async () => bytes);
    });
  } catch (e) {
    console.error(`[cad] could not keep output ${to}:`, e instanceof Error ? e.message : e);
  }
}

/** How many names each of `keptOnce` and `madeOnce` keeps in mind at most: past it, the least recently asked of those made, never one still being made. */
const MAKING = 1024;
/** How long what was made is taken to be kept: a day, well inside the week the sweep keeps it for after it was written. */
const MADE_FOR = 24 * 60 * 60 * 1000;

/** What this process has kept, or found kept, by name: each looked for and put once a day (`MADE_FOR`), since the week's sweep (`sweepOutputs`) may take what is not a document's build as it stands, and a process up longer would name what is gone. One whose write the store refused is forgotten. */
const keeping = perProcess("kept-once", () => memo<string, Promise<string>>({ keep: () => MADE_FOR, most: MAKING }));

/**
 * Compute and persist `name` once across processes (for content-addressed
 * outputs such as a render's viewport mesh in `src/cad/read.ts`); failures are
 * never cached.
 */
export function keptOnce(name: string, make: () => Promise<Uint8Array>): Promise<string> {
  return keeping.get(name, async (drop) => {
    const there = await streamBlob(at(name));
    if (there) {
      await there.cancel().catch(() => undefined);
      return name;
    }
    const bytes = await make();
    putBlob(at(name), bytes).catch((e) => {
      drop();
      console.error(`[cad] could not keep ${name}:`, e instanceof Error ? e.message : e);
    });
    return name;
  });
}

/**
 * The form a build is kept in (`keepBuild`). Moved when what a build holds
 * (state.ts Build) changes, so a build kept in another form is read as none
 * and made again.
 */
const BUILD_FORMAT = 1;

/**
 * Keep a build (state.ts Build) under its key, without waiting: what a
 * document reads back when it is opened again instead of reading the
 * render back (document/session.ts), its report, echoes and what the
 * readers of its echoes kept as they were made. What it is depends on what
 * the key names alone — the program, its files and what runs it — with what
 * the app read of the render on the day it was made. What the readers kept
 * is written as the build's own keys where `read` stands (the BOM's
 * `bought`, where it has always been), so a build is kept in the one form
 * whichever plugins read it, and read back so (`readBuild`).
 */
export function keepBuild(build: Build): void {
  const flat = Object.fromEntries(Object.entries(build).flatMap(([name, value]) => (name === "read" ? Object.entries(value as Record<string, unknown>) : [[name, value]])));
  putBlob(at(`${build.output}.build.json`), Buffer.from(JSON.stringify({ format: BUILD_FORMAT, build: flat }))).catch((e) => console.error(`[cad] could not keep build ${build.output}:`, e instanceof Error ? e.message : e));
}

/** A build's own keys (state.ts): every other key a kept build has is what a reader of its echoes kept (`keepBuild`). */
const OWN = new Set(BUILD_KEYS);

/** The build kept under `key`, or null when none is kept in this form: what the readers of its echoes kept taken back under `read`, where the first of them stood. */
export async function readBuild(key: string): Promise<Build | null> {
  const stored = await getBlob(at(`${key}.build.json`));
  const kept = stored && parse(stored);
  const flat = kept?.format === BUILD_FORMAT ? (kept.build as Record<string, unknown> | undefined) : undefined;
  if (!flat || flat.output !== key || typeof flat.code !== "string" || (flat.report as Build["report"] | undefined)?.ok !== true) return null;
  const read: Record<string, unknown> = {};
  const entries: Array<[string, unknown]> = [];
  for (const [name, value] of Object.entries(flat)) {
    if (OWN.has(name)) entries.push([name, value]);
    else {
      if (!entries.some(([n]) => n === "read")) entries.push(["read", read]);
      read[name] = value;
    }
  }
  if (!entries.some(([n]) => n === "read")) entries.push(["read", read]);
  return Object.fromEntries(entries) as unknown as Build;
}

/** Keep what was made of a build under `name`, without waiting: a read of it in this process waits for the write. */
export function keepMade(name: string, bytes: Uint8Array): void {
  putBlob(at(name), bytes).catch((e) => console.error(`[cad] could not keep ${name}:`, e instanceof Error ? e.message : e));
}

/** What was made under `name`, as it is read, or null when nothing is kept under it. */
export const streamMade = (name: string): Promise<ReadableStream<Uint8Array> | null> => streamBlob(at(name));

/** What was made under `name`, whole, or null: for what is read in a request, never kept. */
export const readMade = (name: string): Promise<Uint8Array | null> => getBlob(at(name));

/** What this process has made, or found kept, by name, as when it was written: each made once, while what asked for it waits for it, and kept in mind a day from then. One whose write the store refused is forgotten. */
const making = perProcess("made-once", () => memo<string, Promise<number>>({ keep: (at) => at + MADE_FOR - Date.now(), most: MAKING }));

/**
 * What names the code that makes what `madeOnce` keeps: the app's commit,
 * the engine's sources, which a server run from source has changed with
 * its edits where its commit has not (built.ts `engineCode`), and the
 * system it runs on (system.ts).
 */
const madeBy = (): string => `${appCommit() ?? "source"} ${engineCode()} ${SYSTEM}`;

/** The stamp kept beside what was made under `name`, written after it: the code that made it, and when. */
const stampOf = (name: string) => at(`${name}.made`);

/**
 * `name` made by `make` once and kept: the name, once it is on its way to
 * the store. What another process kept under the name is sent as it is,
 * neither made nor put again, where the same code made it less than a day
 * ago. Made again a day on, so
 * the sweep never takes it from under a process that still names it; and
 * where another commit made it, whose code may make it otherwise. A failure
 * is not kept, nor a name whose write the store refused, and the next ask
 * makes it again. Work made ahead of an ask (ahead.ts) makes it in a slot
 * of its own, which an ask never waits on: made at the idle class, and its
 * jobs dropped where the ask ends it, it would hold the ask back or fail it;
 * the ask reads what it kept, once it is kept, and makes it itself before.
 */
export function madeOnce(name: string, make: () => Promise<Uint8Array>): Promise<string> {
  return making
    .get(aheadSignal() ? `${name}\0ahead` : name, async (drop) => {
      const stamp = await getBlob(stampOf(name));
      const was = stamp && parse(stamp);
      if (was && was.by === madeBy() && typeof was.at === "number" && Date.now() - was.at < MADE_FOR) return was.at;
      const bytes = await make();
      // The stamp after what it stamps: where it is, all of that is.
      putBlob(at(name), bytes)
        .then(() => putBlob(stampOf(name), Buffer.from(JSON.stringify({ by: madeBy(), at: Date.now() }))))
        .catch((e) => {
          drop();
          console.error(`[cad] could not keep ${name}:`, e instanceof Error ? e.message : e);
        });
      return Date.now();
    })
    .then(() => name);
}

/**
 * What the box answered a geometry job, kept under `name` (box.ts
 * timedInBox names it by the job, what it was given and the geometry code),
 * or null when nothing whole is kept there.
 */
export async function readJob(name: string): Promise<Timed<unknown> | null> {
  const kept = await getBlob(at(name));
  if (!kept) return null;
  try {
    return decode(kept) as Timed<unknown>;
  } catch {
    return null;
  }
}

/** Keep what the box answered a job, without waiting. */
export function keepJob(name: string, done: Timed<unknown>): void {
  putBlob(at(name), encode(done)).catch((e) => console.error(`[cad] could not keep ${name}:`, e instanceof Error ? e.message : e));
}

/** What a check kept beside this build's output under `name` (`<key>.<name>.json`: the parameter sweep's, `sweep`), or null. */
export async function readBeside(key: string, name: string): Promise<unknown> {
  const stored = await getBlob(at(`${key}.${name}.json`));
  return stored && parse(stored);
}

/** Keep what a check worked out of this build's program under `name`, without waiting. */
export function keepBeside(key: string, name: string, value: unknown): void {
  putBlob(at(`${key}.${name}.json`), Buffer.from(JSON.stringify(value))).catch((e) => console.error(`[cad] could not keep ${name} ${key}:`, e instanceof Error ? e.message : e));
}

/** How long an output nothing holds on to is kept after it was written: a week. */
const KEPT_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Delete what is kept of neither these builds — the documents' as they
 * stand, by key, and everything made of them — nor written in the week
 * before `now`.
 */
export async function sweepOutputs(keep: ReadonlySet<string>, now = Date.now()): Promise<void> {
  await sweepBlobs("outputs", now - KEPT_MS, (name) => keep.has(name.split(".")[0]));
}

function parse(bytes: Uint8Array): Record<string, unknown> | null {
  try {
    return JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    return null;
  }
}

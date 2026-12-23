/**
 * What a job names instead of being sent it: a file the engine keeps by the
 * key the store has it under (engine.ts, outputs.ts). Only the key of the file
 * is read of a name (`keysOf`). An engine that no longer holds one says so
 * (`NOT_HELD`) and is handed it once, from the store (box.ts). A job of a run's
 * `after` may name what that run just wrote, by its path (`written`).
 */

/** A name of something the box holds, as a job is sent it in place of the thing: what kind of name (`held`), and the key of the file it names, where it names one; names nested in it are named as their own. */
interface HeldName {
  held: string;
  key?: string;
}

/** Whether a value is a name of something held, rather than the thing. */
const isName = (x: unknown): x is HeldName => !!x && typeof x === "object" && !ArrayBuffer.isView(x) && typeof (x as { held?: unknown }).held === "string";

/** How a box says it does not hold a key a job names, at the start of the job's error: `${NOT_HELD} <key>`. */
export const NOT_HELD = "the box does not hold";

/**
 * What a program wrote, by its path in its run folder: what a job of the
 * run's `after` (box.ts Job) reads where it was written, a slice's G-code,
 * which the box reads for the few kilobytes of it the app wants rather than
 * sending it (print's engine/gcode.cpp). The box puts where that is in its place
 * before the job runs (jobs.ts madeOf); the job reads it as a path
 * (`RunPath`).
 */
export interface Written {
  written: string;
}

/** A path in a run's folder, as a job of its `after` reads it: what it was named by is `Written`. */
type RunPath = string & { readonly inRun: true };

/** What the run wrote at `path` in its folder. */
export const written = (path: string): Written => ({ written: path });

/** A name a box half's jobs are sent in place of what they take, as a pair: what it takes, and its name (`src/cad/mesh/names.ts` `MeshNames` for CAD jobs that take meshes). */
type NamePair = readonly [unknown, unknown];

/** The name `T` may be sent as, of the pairs `N`; never where none names it. */
type NameOf<T, N extends NamePair> = N extends readonly [infer F, infer H] ? ([T] extends [F] ? H : never) : never;

/**
 * What a job is sent in place of what it reads: each value a pair of `N`
 * names may be sent as its name (a mesh as a `Held`, a build's objects as
 * a `HeldObjects`), or as itself; a path in the run's folder is named
 * (`Written`). A job of the core's names nothing (`N` none).
 */
export type Sent<T, N extends NamePair = never> = T extends RunPath
  ? Written
  : T extends ArrayBufferView
    ? T | NameOf<T, N>
    : T extends readonly unknown[]
      ? number extends T["length"]
        ? NameOf<T, N> | { [K in keyof T]: Sent<T[K], N> }
        : { [K in keyof T]: Sent<T[K], N> }
      : T extends object
        ? [NameOf<T, N>] extends [never]
          ? { [K in keyof T]: Sent<T[K], N> }
          : T | NameOf<T, N>
        : T;

/** A job's arguments as it is sent them (`Sent`), a list. */
export type SentArgs<A extends unknown[], N extends NamePair = never> = Sent<A, N> extends infer S extends unknown[] ? S : never;

/** Every key the values name, each once: what the box must hold before the job runs. */
export function keysOf(values: unknown, into = new Set<string>()): string[] {
  if (values && typeof values === "object" && !ArrayBuffer.isView(values)) {
    if (isName(values) && typeof values.key === "string") into.add(values.key);
    for (const v of Array.isArray(values) ? values : Object.values(values)) keysOf(v, into);
  }
  return [...into];
}

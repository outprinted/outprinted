import { perProcess } from "@platform/shared/process.ts";
import type { BuildState } from "./state";

/**
 * Per-document WeakMap caches (`src/cad/state.ts cadOf`, `sweep.ts sweepState`),
 * stored via `perProcess` (@platform/shared/process.ts) so Vite HMR re-evaluations
 * share the same maps. `snapshotOf` clones a document's caches for concurrent
 * checks/exports and merges unreplaced entries back; `letGoBeside` evicts from
 * both the copy and the document it was handed back to.
 */

/** Every name's map, as this process keeps them: asked each time, so a module evaluated again, or kept from before a restart, finds the process's own. */
const kept = () => perProcess("kept-beside", () => new Map<string, WeakMap<BuildState, Record<string, unknown>>>());

/** Of an entry a copy's work went into (`snapshotOf`), the document's entry that work is handed back to. */
const handedBack = () => perProcess("kept-handed-back", () => new WeakMap<object, object>());

/** One name's map, made where the process has none. */
function mapOf(name: string): WeakMap<BuildState, Record<string, unknown>> {
  const all = kept();
  let map = all.get(name);
  if (!map) all.set(name, (map = new WeakMap()));
  return map;
}

/** What `name` keeps beside a document: one object a document, made when first asked for. */
export function keptBeside<T extends object>(name: string): (doc: BuildState) => T {
  mapOf(name);
  return (doc) => {
    const map = mapOf(name);
    let entry = map.get(doc);
    if (!entry) map.set(doc, (entry = {}));
    return entry as T;
  };
}

/** Let go of all that is kept beside a document: its build changed while its program and files did not, as when a part it links moved (document/links.ts), which every cache keyed by them would miss. */
export function forgetBeside(doc: BuildState): void {
  for (const map of kept().values()) map.delete(doc);
}

/**
 * A copy of the document to check while the document moves on: its fields,
 * and beside it what every cache keeps of the document now. `keep()` copies
 * back to the document each entry the copy's work replaced, where the
 * document's still holds what it held when the copy was made: a reader that
 * replaced one meanwhile started from a newer state, and is not overwritten.
 * Whether it copied any back, it says.
 */
export function snapshotOf<D extends BuildState>(doc: D): { copy: D; keep(): boolean } {
  const copy = { ...doc };
  const seeded = [...kept().values()].map((map) => {
    let entry = map.get(doc);
    if (!entry) map.set(doc, (entry = {}));
    const was = { ...entry };
    const checked = { ...was };
    map.set(copy, checked);
    handedBack().set(checked, entry);
    return { map, was };
  });
  return {
    copy,
    keep() {
      let back = false;
      for (const { map, was } of seeded) {
        const now = map.get(doc)!;
        const checked = map.get(copy)!;
        for (const key of new Set([...Object.keys(was), ...Object.keys(checked)])) {
          if (now[key] !== was[key] || checked[key] === was[key]) continue;
          now[key] = checked[key];
          back = true;
        }
      }
      return back;
    },
  };
}

/**
 * Let go of what `key` of an entry kept beside a document holds, where
 * `still` says it is still what the caller made: on that entry, and on the
 * document's its work was handed back to, where it was made on a copy
 * (`snapshotOf`). So what the completion gate's copy made and handed back,
 * to be kept a while, goes from the document when its time is up.
 */
export function letGoBeside<T extends object, K extends keyof T>(entry: T, key: K, still: (value: T[K] | undefined) => boolean): void {
  for (let e: object | undefined = entry; e; e = handedBack().get(e)) if (still((e as T)[key])) Reflect.deleteProperty(e, key);
}

/**
 * Per-process singletons (`perProcess`), memoization with failure retention rules
 * (`memo`, `once`, `held`), abort helpers, and shutdown hooks (`onStop`).
 * Registries live on `globalThis` via `Symbol.for` so Vite dev HMR reloads share
 * live turns, sessions, processes, timers, and slots instead of splitting state.
 * Browser-safe and dependency-free.
 */
export function perProcess<T>(name: string, make: () => T): T {
  const key = Symbol.for(`process.${name}`);
  const g = globalThis as Record<symbol, unknown>;
  if (!(key in g)) g[key] = make();
  return g[key] as T;
}

/** How long a value made is kept, ms, by what it came to: for good (Infinity), for a while, or not at all (0), when the next ask makes it again. */
export type Keep<V> = (value: V) => number;

/** What a memo keeps under a key: what was made; until when, ms since the epoch (Infinity while it is made, and for good); and what it came to, once it has. */
interface Kept<V> {
  value: V;
  until: number;
  settled?: { value: Awaited<V> };
}

/** Values made by key and kept by the rules (the header). */
export interface Memo<K, V> {
  /**
   * What is kept under `key`; else what `make` makes now, kept by the rules.
   * `make` is handed `drop`, which forgets what it made, and nothing made
   * after it, where that turns out to be no answer: called while `make`
   * runs, nothing of it is kept; while it is still being made, those who
   * asked meanwhile are handed it and the next ask makes it again (a slice
   * the box did not carry through); after it settled, the same (a write of
   * it the store refused). A `make` that throws keeps nothing.
   */
  get(key: K, make: (drop: () => void) => V): V;
  /** A copy of what is kept under `key` now, without making it or counting as an ask. */
  peek(key: K): Kept<V> | undefined;
  /** Forget what is kept under `key`; given `was`, only where that is still what is kept. */
  delete(key: K, was?: V): void;
  /** Forget everything, handing back what was kept: a connection, to be closed. */
  clear(): V[];
}

const isThenable = (v: unknown): v is PromiseLike<unknown> => typeof (v as { then?: unknown } | null)?.then === "function";

/** A memo, by the rules: what it made kept as long as `keep` says (for good, unless it says), at most `most` of them (all, unless it says). */
export function memo<K, V>({ keep = () => Infinity, most = Infinity }: { keep?: Keep<Awaited<V>>; most?: number } = {}): Memo<K, V> {
  const entries = new Map<K, Kept<V>>();
  const live = (key: K): Kept<V> | undefined => {
    const e = entries.get(key);
    if (e && e.until <= Date.now()) entries.delete(key);
    return e && e.until > Date.now() ? e : undefined;
  };
  // The least recently asked first; those still being made stay, however many there are.
  const evict = () => {
    for (const [key, e] of entries) {
      if (entries.size <= most) return;
      if (e.settled) entries.delete(key);
    }
  };
  const settle = (key: K, e: Kept<V>, value: Awaited<V>) => {
    if (entries.get(key) !== e) return;
    e.settled = { value };
    const ms = keep(value);
    if (ms > 0) e.until = Date.now() + ms;
    else entries.delete(key);
    evict();
  };
  return {
    get(key, make) {
      const kept = live(key);
      if (kept) {
        entries.delete(key);
        entries.set(key, kept);
        return kept.value;
      }
      let mine: Kept<V> | undefined;
      let dropped = false;
      const value = make(() => {
        if (!mine) dropped = true;
        else if (entries.get(key) === mine) entries.delete(key);
      });
      if (dropped) return value;
      const e: Kept<V> = (mine = { value, until: Infinity });
      entries.set(key, e);
      if (isThenable(value))
        value.then(
          (v) => settle(key, e, v as Awaited<V>),
          () => entries.get(key) === e && entries.delete(key),
        );
      else settle(key, e, value as Awaited<V>);
      evict();
      return value;
    },
    peek(key) {
      const e = live(key);
      return e && { ...e };
    },
    delete(key, was) {
      if (was === undefined || entries.get(key)?.value === was) entries.delete(key);
    },
    clear() {
      const all = [...entries.values()].map((e) => e.value);
      entries.clear();
      return all;
    },
  };
}

/** One value, made by `make` when first asked for and kept by the rules: what a slot of one keeps (a kernel, a highlighter). `drop` forgets it; given `was`, only where that is still what is kept. */
export interface Once<V> {
  (): V;
  drop(was?: V): void;
}

/** A slot of one, by the rules: a memo with one key. */
export function once<V>(make: (drop: () => void) => V, rules?: { keep?: Keep<Awaited<V>> }): Once<V> {
  const one = memo<true, V>(rules);
  return Object.assign(() => one.get(true, make), { drop: (was?: V) => one.delete(true, was) });
}

/**
 * The rules for a promise the caller keeps in a place of its own, where a
 * memo cannot be: a field of what is kept beside a document, which a copy
 * of the document is handed as it is and hands back, or a view's state.
 * `made`, handed back,
 * with `drop(made)` called once it rejects, or once what it came to has been
 * kept as long as `keep` says (for good, unless it says). `drop` forgets it
 * only where the place still holds `made`: by identity, so what replaced it
 * stays.
 */
export function held<V>(made: Promise<V>, drop: (made: Promise<V>) => void, keep: Keep<V> = () => Infinity): Promise<V> {
  made.then(
    (value) => {
      const ms = keep(value);
      if (ms <= 0) drop(made);
      // A timer that keeps no process up for it.
      else if (ms < Infinity) (setTimeout(() => drop(made), ms) as { unref?: () => void }).unref?.();
    },
    () => drop(made),
  );
  return made;
}

/**
 * One asker's wait on work others may share — a download a memo keeps, a
 * search in flight — given up when its `signal` aborts, with the signal's
 * reason, and the work left to finish for the rest: one asker's Stop
 * neither cancels what another waits on nor poisons what is kept of it.
 * Without a signal, the work itself.
 */
export function abandonOnAbort<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

/** What waits on the process's stop (`onStop`), and the listener that tells it. */
const stops = () =>
  perProcess("at-stop", () => {
    const waiting = new Set<() => void>();
    const tell = () => {
      process.off("SIGTERM", tell);
      const told = [...waiting];
      waiting.clear();
      for (const then of told) {
        try {
          then();
        } catch {
          // One that could not let go keeps none of the rest waiting.
        }
      }
    };
    return { waiting, tell };
  });

/**
 * `then`, told once as the server's process is asked to stop: SIGTERM, or
 * on Windows its stdin's end, which emits it. What holds a
 * connection open lets it go there — a page's socket — since the server drain
 * (`SERVER_SHUTDOWN_TIMEOUT`) waits for every connection to end. Only where
 * something drains at SIGTERM: elsewhere the signal ends the process, and
 * a listener of ours would keep it alive. The function returned forgets
 * `then`.
 */
export function onStop(then: () => void): () => void {
  const { waiting, tell } = stops();
  if (!process.listeners("SIGTERM").includes(tell)) {
    if (process.listenerCount("SIGTERM") === 0) return () => {};
    process.on("SIGTERM", tell);
  }
  waiting.add(then);
  return () => {
    waiting.delete(then);
    if (waiting.size === 0) process.off("SIGTERM", tell);
  };
}

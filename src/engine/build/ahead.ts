import { AsyncLocalStorage } from "node:async_hooks";
import { perProcess } from "@platform/shared/process.ts";

/**
 * Work nobody has asked for yet, made ahead of an ask so the ask finds it
 * made: the build an outside agent's write of a document's files starts,
 * which build_project then reads (src/mcp/server.ts), and the check after
 * a version, which check_params and the completion gate read (document/ahead.ts
 * `checkAhead`). It is made exactly as the ask would make it — the same
 * jobs with the same arguments, kept by the same keys (outputs.ts, box.ts
 * timedInBox) — so what it kept is the ask's answer, and where it is not
 * done the ask makes the rest.
 *
 * Every job of the box it asks is of the engine's idle class (box.ts): a
 * child that waits for nothing anyone waits on to be in the engine's line
 * and the machine to be on mains, runs at the system's idle priority and is
 * stopped where it is while asked work runs (engine/core/line.hpp), held to
 * the processor's time it has had, not the clock's, so a machine busy with
 * other work makes it later and never ends it for that (engine/core/engine.hpp). And
 * none is asked of the box while a job someone waits on is in flight in this
 * process, nor until QUIET_MS after the last ended (`whenQuiet`): the
 * engine sees its own work, not the server's own thread between two jobs
 * of an ask, and work at the
 * idle priority on a core's other thread still slows the one beside it
 * (measured: a small part's set_param 20 to 90% slower without it). Its
 * signal ends it: its jobs in the engine are ended, and the stop signal of
 * the work running (stop.ts) says it was stopped, so what it had not
 * finished is kept nowhere.
 */
const running = new AsyncLocalStorage<AbortSignal>();

/** `work` run as work nobody asked for, ended by `signal`. */
export function ahead<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  return running.run(signal, work);
}

/** `work` run as no work made ahead, whatever the code calling it is part of: no newer write ends it. */
export const outsideAhead = <T>(work: () => T): T => running.exit(work);

/** The signal of the work nobody asked for that the running code is part of; undefined in work someone asked for. */
export const aheadSignal = (): AbortSignal | undefined => running.getStore();

/**
 * A render made ahead that asks came to wait on (runner.ts keptRender), once
 * it began in the box (`started`): while one waits it runs as asked work
 * would, no longer held while asked work runs (engine.ts `lift`), so an ask that
 * finds it under way waits only for what is left of it; once none waits it
 * is work made ahead again.
 */
export class Lift {
  #waiting = 0;
  #started = false;
  readonly #told = new Set<(asked: boolean) => void>();

  /** Whether an ask waits on it now. */
  get asked(): boolean {
    return this.#waiting > 0;
  }

  /** Whether it began in the box: before that an ask has nothing of it to wait for. */
  get started(): boolean {
    return this.#started;
  }

  /** It began in the box. */
  start(): void {
    this.#started = true;
  }

  /** One more ask waits on it, until the function returned is called. */
  wait(): () => void {
    if (this.#waiting++ === 0) this.#tell(true);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      if (--this.#waiting === 0) this.#tell(false);
    };
  }

  /** `then` with each change of whether an ask waits on it, until the function returned is called. */
  onChange(then: (asked: boolean) => void): () => void {
    this.#told.add(then);
    return () => this.#told.delete(then);
  }

  #tell(asked: boolean): void {
    for (const then of [...this.#told]) then(asked);
  }
}

/** How long after the last job someone waits on work made ahead waits before asking the box for one, ms: longer than the server's own work between two jobs of one ask. */
const QUIET_MS = 250;

/** The jobs of the box someone waits on in flight in this process, and when the last ended. */
const asked = perProcess("asked-of-the-box", () => ({ running: 0, endedAt: 0 }));

/** `job`, a job of the box someone waits on (box.ts): work made ahead asks for none while it runs. */
export async function asAsked<T>(job: () => Promise<T>): Promise<T> {
  asked.running++;
  try {
    return await job();
  } finally {
    asked.running--;
    asked.endedAt = Date.now();
  }
}

/** Once no job of the box someone waits on has run in this process for QUIET_MS: true, or false where `signal` ended the work first. */
export async function whenQuiet(signal: AbortSignal): Promise<boolean> {
  for (;;) {
    if (signal.aborted) return false;
    const left = asked.running ? QUIET_MS : asked.endedAt + QUIET_MS - Date.now();
    if (left <= 0) return true;
    await new Promise<void>((done) => {
      const end = () => {
        clearTimeout(wait);
        signal.removeEventListener("abort", end);
        done();
      };
      const wait = setTimeout(end, left);
      // Nothing waits on it: it keeps no process running.
      wait.unref();
      signal.addEventListener("abort", end, { once: true });
    });
  }
}

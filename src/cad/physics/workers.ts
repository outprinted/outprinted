import { availableParallelism } from "node:os";

/**
 * What takes long, done off the server's own thread by a few warm workers: a
 * process or a thread that does one thing at a time. They are started as
 * there is work for them and let go once they have had none for a while.
 */

export interface Worker<Ask, Answer> {
  /** It takes no more work. */
  readonly gone: boolean;
  ask(what: Ask): Promise<Answer>;
  end(): void;
}

/** This many at once, on a machine that has other things to do as well. */
export const AT_ONCE = Math.max(2, Math.min(4, availableParallelism() >> 2));

interface Job<Ask, Answer> {
  what: Ask;
  /** The lower goes first. */
  turn: number;
  resolve: (answer: Answer) => void;
  reject: (e: Error) => void;
  on?: Worker<Ask, Answer>;
}

export class Workers<Ask, Answer> {
  private free = new Map<Worker<Ask, Answer>, NodeJS.Timeout>();
  private busy = new Set<Worker<Ask, Answer>>();
  private queue: Job<Ask, Answer>[] = [];
  private readonly start: () => Worker<Ask, Answer>;
  private readonly idleMs: number;

  /** Of what `start` starts, each let go after `idleMs` with nothing to do. */
  constructor(start: () => Worker<Ask, Answer>, idleMs: number) {
    this.start = start;
    this.idleMs = idleMs;
  }

  /** `what` done, in its `turn`; `drop` lets go of it, done or not. */
  run<T extends Answer>(what: Ask, turn = 0): { done: Promise<T>; drop: () => void } {
    const job = { what, turn } as Job<Ask, Answer>;
    const done = new Promise<T>((resolve, reject) => Object.assign(job, { resolve, reject }));
    // What is dropped is of no more interest to anyone, nor that it failed.
    done.catch(() => undefined);
    const at = this.queue.findIndex((j) => j.turn > turn);
    this.queue.splice(at < 0 ? this.queue.length : at, 0, job);
    this.next();
    return {
      done,
      drop: () => {
        this.queue = this.queue.filter((j) => j !== job);
        job.on?.end();
        job.reject(new Error("no longer wanted"));
      },
    };
  }

  private next() {
    while (this.queue.length && this.busy.size < AT_ONCE) {
      const job = this.queue.shift()!;
      let worker = [...this.free.keys()].find((w) => !w.gone);
      for (const [w, idle] of this.free) if (w === worker || w.gone) clearTimeout(idle), this.free.delete(w);
      try {
        worker ??= this.start();
      } catch (e) {
        job.reject(e as Error);
        continue;
      }
      const on = worker;
      job.on = on;
      this.busy.add(on);
      void on
        .ask(job.what)
        .then(job.resolve, job.reject)
        .finally(() => {
          job.on = undefined;
          this.busy.delete(on);
          if (!on.gone) this.free.set(on, setTimeout(() => (this.free.delete(on), on.end()), this.idleMs).unref());
          this.next();
        });
    }
  }
}

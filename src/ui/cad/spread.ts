/**
 * Work that would hold the page if it were done in one go, a printer's beads
 * laid or a part cut open: written as a generator that yields wherever it can
 * be left off, and done a little at a time between the page's frames.
 */
export type Work<T> = Generator<void, T, void>;

/** How long one go lasts, ms: most of a frame for what the person is waiting for, a corner of one for what is made ahead. */
const GO = { waited: 12, ahead: 5 };

/** Do `work` between frames till `signal` stops it, sooner while `waited` says someone is waiting for it. One that is stopped never settles. */
export function spread<T>(work: Work<T>, waited: () => boolean, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    let finished = false;
    const stop = () => {
      if (finished) return;
      finished = true;
      signal.removeEventListener("abort", stop);
      work.return(undefined as T);
    };
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    const go = () => {
      if (finished || signal.aborted) return stop();
      try {
        const until = performance.now() + (waited() ? GO.waited : GO.ahead);
        do {
          const step = work.next();
          if (step.done) {
            finished = true;
            signal.removeEventListener("abort", stop);
            return resolve(step.value);
          }
        } while (performance.now() < until);
      } catch (e) {
        finished = true;
        signal.removeEventListener("abort", stop);
        return reject(e);
      }
      next();
    };
    const next = () => {
      if (finished) return;
      if (waited()) return atOnce(go);
      // Not every browser says when it is idle (Safari does not).
      typeof requestIdleCallback === "undefined" ? setTimeout(go, 16) : requestIdleCallback(go, { timeout: 100 });
    };
    next();
  });
}

/** Has `go` done as soon as the page has seen to what else it has to do. A timer that a timer set is kept waiting 4 ms, which is a fifth of all the time there is for what a person waits for. */
function atOnce(go: () => void): void {
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = () => {
    port1.close();
    go();
  };
  port2.postMessage(null);
}

/** Do `work` in one go, where the page would show what is not done. */
export function whole<T>(work: Work<T>): T {
  for (;;) {
    const step = work.next();
    if (step.done) return step.value;
  }
}

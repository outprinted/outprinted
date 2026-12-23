import { AsyncLocalStorage } from "node:async_hooks";
import { abandonOnAbort as abandon } from "@platform/shared/process.ts";

/**
 * One agent turn, from the harness's side: how long it may take and whether it
 * has been stopped, kept in AsyncLocalStorage so tools and builds join it
 * without threading request context through every call.
 */

type EndReason = "stopped" | "timeout";

export interface Run {
  /** Aborted by Stop or by the deadline, whichever comes first. */
  signal: AbortSignal;
  timeoutMs: number;
  /** The outcome of a turn the run was aborted under. */
  cut(): { status: "timeout"; message: string } | { status: "stopped" };
  /** Clear the timer and the Stop listener. */
  dispose(): void;
}

/** Start a run: Stop signal + optional deadline composed into one AbortSignal. */
export function startRun(stop?: AbortSignal, timeoutMs = Infinity): Run {
  const controller = new AbortController();
  let reason: EndReason | undefined;
  const limit = `${Math.round(timeoutMs / 1000)} s`;
  const end = (why: EndReason) => {
    if (reason) return;
    reason = why;
    controller.abort(new DOMException(why === "timeout" ? `the turn reached its ${limit} limit` : "stopped by the user", "AbortError"));
  };
  const timer = Number.isFinite(timeoutMs) ? setTimeout(() => end("timeout"), timeoutMs) : undefined;
  const onStop = () => end("stopped");
  if (stop?.aborted) onStop();
  else stop?.addEventListener("abort", onStop, { once: true });
  return {
    signal: controller.signal,
    timeoutMs,
    cut: () => (reason === "timeout" ? { status: "timeout", message: `reached the ${limit} turn limit` } : { status: "stopped" }),
    dispose() {
      clearTimeout(timer);
      stop?.removeEventListener("abort", onStop);
    },
  };
}

const scope = new AsyncLocalStorage<Run>();

/** Run `fn` inside a run's scope. */
export function withRun<T>(run: Run, fn: () => T): T {
  return scope.run(run, fn);
}

/** Run `fn` as part of no run, whatever run the code calling it belongs to. */
export const outsideRun = <T>(fn: () => T): T => scope.exit(fn);

/** The signal of the run this code belongs to; undefined outside a turn. */
export function runSignal(): AbortSignal | undefined {
  return scope.getStore()?.signal;
}

/** A wait for `work` given up when this code's run ends. */
export const abandonOnAbort = <T>(work: Promise<T>, signal = runSignal()): Promise<T> => abandon(work, signal);

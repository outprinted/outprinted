import { perProcess } from "@platform/shared/process.ts";
import { aheadSignal, outsideAhead } from "./ahead";

/**
 * Whether the work the running code is part of was stopped — an agent's
 * turn, by Stop or by its deadline, or work made ahead of an ask that a
 * newer write or the ask itself ended (ahead.ts) — so that a render it
 * asked for is ended, a check it started stops where it is (checks/sweep.ts,
 * checks/verify.ts) and a change it still had waiting is not applied
 * (document/session.ts mutateCode).
 */
const turnSlot = perProcess<{ current: () => AbortSignal | undefined; outside: <T>(fn: () => T) => T }>("engine-stop-signal", () => ({ current: () => undefined, outside: (fn) => fn() }));

/** How a turn's signal is read, and how code is run outside any turn (@platform/agent/turn/run.ts). */
export function registerStopSignal(fn: () => AbortSignal | undefined, outside: <T>(fn: () => T) => T): void {
  turnSlot.current = fn;
  turnSlot.outside = outside;
}

/**
 * Run `fn` as work no one asked for and no stop can end: a rebuild of the
 * parts linking a part (document/links.ts), the STEP of a part that many
 * builds wait on (linked.ts). It is run outside the turn and the work made
 * ahead the code calling it is part of, rather than in a context kept from
 * before, which would be whatever context first loaded its module.
 */
export function unasked<T>(fn: () => T): T {
  return turnSlot.outside(() => outsideAhead(fn));
}

/** The two signals as one, made once for each pair. */
const both = new WeakMap<AbortSignal, WeakMap<AbortSignal, AbortSignal>>();

export function stopSignal(): AbortSignal | undefined {
  const asked = turnSlot.current();
  const mine = aheadSignal();
  if (!asked || !mine) return asked ?? mine;
  const of = both.get(asked) ?? both.set(asked, new WeakMap()).get(asked)!;
  return of.get(mine) ?? of.set(mine, AbortSignal.any([asked, mine])).get(mine)!;
}

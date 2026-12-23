import { json } from "@platform/shared/response.ts";
import { perProcess } from "@platform/shared/process.ts";

/**
 * Per-process concurrency ceiling for renders and parameter sweeps started from
 * the API: over the cap returns 429 with `Retry-After` rather than queuing work
 * indefinitely. Agent turns have their own ceiling (`packages/agent/turn/admit.ts`).
 */
const LIMITS = {
  /** Renders started straight from the API: saving a program, exporting it. */
  render: 8,
  /** Panel-triggered checks (parameter sweeps); background ahead checks take no slot. */
  check: 2,
};

type Work = keyof typeof LIMITS;

const inFlight = perProcess("limits", () => new Map<Work, number>());

/**
 * Take a slot for `work`, or return the 429 response. Callers must release in a
 * `finally` block so thrown streams cannot leak slots.
 */
export function claim(work: Work): { release: () => void } | { response: Response } {
  const cap = LIMITS[work];
  const now = inFlight.get(work) ?? 0;
  if (now >= cap) {
    return { response: json({ error: `too many ${work}s at once (${cap}); try again in a moment` }, 429, { "retry-after": "5" }) };
  }
  inFlight.set(work, now + 1);
  let released = false;
  return {
    release: () => {
      if (released) return;
      released = true;
      const left = (inFlight.get(work) ?? 1) - 1;
      if (left > 0) inFlight.set(work, left);
      else inFlight.delete(work);
    },
  };
}

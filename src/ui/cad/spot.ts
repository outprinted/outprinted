import { useEffect, useRef } from "react";
import type { Spot } from "../../shared/types";

/**
 * A place on the part asked to be shown, from wherever the page says of
 * one (the status bar's report, the Print tab's checks): the stage turns
 * the view to it and rings it (Viewport `showSpot`), the plates or their
 * layers give it back to the part, and a phone shows its model.
 */
const told = new Set<(sessionId: string, spot: Spot) => void>();

export function showSpot(sessionId: string, spot: Spot): void {
  for (const tell of told) tell(sessionId, spot);
}

/** Do `then` each time a spot of `sessionId`'s part is asked to be shown. */
export function useSpotAsked(sessionId: string | null, then: (spot: Spot) => void): void {
  const latest = useRef(then);
  latest.current = then;
  useEffect(() => {
    if (!sessionId) return;
    const tell = (of: string, spot: Spot) => of === sessionId && latest.current(spot);
    told.add(tell);
    return () => void told.delete(tell);
  }, [sessionId]);
}

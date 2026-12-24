import { useEffect, useState } from "react";

/** A switch this browser keeps under `key`: `fallback` until it is turned the other way, and wherever storage is blocked. */
export function keptSwitch(key: string, fallback: boolean): boolean {
  try {
    return localStorage.getItem(key) === String(!fallback) ? !fallback : fallback;
  } catch {
    return fallback;
  }
}

/**
 * A kept switch (`keptSwitch`) and its setter, which keeps it for next time
 * where the browser lets it. `fallback` in the first drawing, as the server
 * draws the page, and what is kept from then on.
 */
export function useKeptSwitch(key: string, fallback: boolean): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(fallback);
  useEffect(() => setOn(keptSwitch(key, fallback)), [key, fallback]);
  const set = (to: boolean) => {
    setOn(to);
    try {
      localStorage.setItem(key, String(to));
    } catch {
      // Not remembered for next time; still used now.
    }
  };
  return [on, set];
}

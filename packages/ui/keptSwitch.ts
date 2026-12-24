import { useEffect, useState } from "react";

/** A switch this browser keeps under `key`: `fallback` until it is turned the other way, and wherever storage is blocked. */
export function keptSwitch(key: string, fallback: boolean): boolean {
  try {
    return localStorage.getItem(key) === String(!fallback) ? !fallback : fallback;
  } catch {
    return fallback;
  }
}

/** Keep a switch for next time, and whether the browser let it. */
export function keepSwitch(key: string, on: boolean): boolean {
  try {
    localStorage.setItem(key, String(on));
    return true;
  } catch {
    return false;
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
    // Where it is not remembered for next time, it is still used now.
    keepSwitch(key, to);
  };
  return [on, set];
}

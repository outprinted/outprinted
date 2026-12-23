import { useSyncExternalStore } from "react";

/**
 * A value held for the page outside React, which the components that draw
 * from it (`useStore`) draw again as it is set. `server` is what a page
 * drawn on the server, and so its first drawing in the browser, sees.
 */
export function store<T>(first: T, server: T = first) {
  let now = first;
  const told = new Set<() => void>();
  return {
    get: () => now,
    server,
    set(next: T) {
      now = next;
      for (const tell of told) tell();
    },
    watch(tell: () => void) {
      told.add(tell);
      return () => void told.delete(tell);
    },
  };
}

type Store<T> = ReturnType<typeof store<T>>;

/** The store's value, or what `select` takes from it, drawn again as it is set. */
export function useStore<T, S = T>(held: Store<T>, select: (value: T) => S = (value) => value as unknown as S): S {
  return useSyncExternalStore(
    held.watch,
    () => select(held.get()),
    () => select(held.server),
  );
}

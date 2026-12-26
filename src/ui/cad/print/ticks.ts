import { sendJson } from "@platform/ui/fetch.ts";
import { useHeldWrites } from "@platform/ui/held.ts";

/**
 * The ticks as the document keeps them (print's key, cad/print/routes.ts), with the ones
 * made here shown at once until the view has them in (useHeldWrites): a view
 * written before a tick landed does not take it back, and one written after,
 * from here or another device, shows what it says. Starting over unticks
 * every step and says which were ticked, which `restore` ticks again in one
 * request (the tab's Undo), so a reload straight after keeps them all.
 */
export function useTicks(sessionId: string, ticked: string[] | undefined, rev: number | undefined) {
  const here = useHeldWrites<boolean>(rev);
  // Kept alive, so a tick sent as the page is left or reloaded still lands.
  const send = (step: string | string[] | null, done: boolean) => () =>
    sendJson(`/api/session/${encodeURIComponent(sessionId)}/print`, { step, done }, { keepalive: true });
  const done = (key: string) => here.held(key) ?? (ticked ?? []).includes(key);
  const tick = (keys: string | string[], on: boolean) => here.write(Object.fromEntries([keys].flat().map((k) => [k, on])), send(keys, on));
  return {
    done,
    /** One, or several of them in one request. */
    tick,
    clear: (): string[] => {
      const all = [...new Set([...(ticked ?? []), ...here.keys])];
      here.write(Object.fromEntries(all.map((k) => [k, false])), send(null, false));
      return all.filter(done);
    },
    restore: (keys: string[]) => {
      if (keys.length) tick(keys, true);
    },
  };
}

export type Ticks = ReturnType<typeof useTicks>;

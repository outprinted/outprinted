import { useEffect, useRef, useState } from "react";

/**
 * Whether the view at write count `seen` has in it a write whose answer
 * said `until`, sent while the view was at `from`: it has reached that
 * count, or is below the one it was sent at (the server started over).
 */
export const inView = (seen: number, until: number, from: number) => seen >= until || seen < from;

/**
 * Values a page writes optimistically to a versioned view, by key — shown at
 * once and held while the write is on its way, then until a view whose write
 * count (`rev`) reaches the one its answer said. A stale view reaching the
 * page after the write does not overwrite it; a newer view from here or
 * another device wins. A refused or failed write is dropped so the view shows
 * the server state.
 */
export function useHeldWrites<V>(rev: number | undefined) {
  type Write = { value: V; n: number; from: number; until?: number };
  const [writes, setWrites] = useState<Record<string, Write>>({});
  const seen = useRef(rev ?? 0);
  seen.current = rev ?? 0;
  const count = useRef(0);
  const settle = () =>
    setWrites((all) => {
      const left = Object.entries(all).filter(([, w]) => w.until === undefined || !inView(seen.current, w.until, w.from));
      return left.length === Object.keys(all).length ? all : Object.fromEntries(left);
    });
  useEffect(settle, [rev]);
  return {
    /** What this page wrote for `key` that the view does not have in yet. */
    held: (key: string): V | undefined => writes[key]?.value,
    /** The keys of those. */
    keys: Object.keys(writes),
    /** `values` shown at once, by their keys, and written by `send`, the request whose answer says the write count it was made at (`rev`). */
    write: (values: Record<string, V>, send: () => Promise<Response>) => {
      const n = ++count.current;
      const from = seen.current;
      setWrites((all) => ({ ...all, ...Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { value, n, from }])) }));
      /** This write's entries, answered: held until the view has them, or dropped. */
      const answered = (until: number | null) => {
        setWrites((all) => Object.fromEntries(Object.entries(all).flatMap(([key, w]): [string, Write][] => (w.n !== n ? [[key, w]] : until === null ? [] : [[key, { ...w, until }]]))));
        settle();
      };
      void send()
        .then(async (r) => {
          const { rev } = r.ok ? ((await r.json().catch(() => ({}))) as { rev?: unknown }) : { rev: null };
          answered(typeof rev === "number" ? rev : r.ok ? from : null);
        })
        .catch(() => answered(null));
    },
  };
}

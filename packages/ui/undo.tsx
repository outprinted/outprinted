import { useEffect, useState, type ReactNode } from "react";
import { Button } from "./button";

/**
 * The one way back from a removal one tap makes — a photo, a tick, a line
 * of a list: the removal is done at once, as a reload, another device and the agent then see it, and a line
 * says what went, with Undo, which puts it back as a write of its own (the
 * caller's `undo`). A confirm before each would ask every time to spare the
 * rare slip; this asks nothing. One at a time: another removal's line takes
 * its place, and it goes by itself after UNDO_MS, when Undo is pressed, or
 * when what it would put back is no longer what the page shows (`drop`).
 */
const UNDO_MS = 10_000;

export function useUndo(): { offer: (said: string, undo: () => unknown) => void; drop: () => void; notice: ReactNode } {
  const [offered, setOffered] = useState<{ said: string; undo: () => unknown } | null>(null);
  useEffect(() => {
    if (!offered) return;
    const t = setTimeout(() => setOffered((now) => (now === offered ? null : now)), UNDO_MS);
    return () => clearTimeout(t);
  }, [offered]);
  return {
    offer: (said, undo) => setOffered({ said, undo }),
    drop: () => setOffered(null),
    notice: offered && (
      <div role="status" className="flex items-center gap-2 rounded-md border border-border bg-surface-2 py-1 pr-1 pl-3 text-foreground text-meta">
        <span className="min-w-0 flex-1">{offered.said}</span>
        <Button
          size="xs"
          variant="outline"
          onClick={() => {
            setOffered(null);
            void offered.undo();
          }}
        >
          Undo
        </Button>
      </div>
    ),
  };
}

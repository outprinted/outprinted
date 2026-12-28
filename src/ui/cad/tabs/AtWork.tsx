import { type RefObject, useEffect, useRef } from "react";
import { cn } from "@platform/ui/utils.ts";
import type { V3 } from "../measure";
import type { ViewportHandle } from "../Viewport";

/**
 * The agent on the stage, while a turn runs: what it is doing in a few
 * words by the part, and Follow, which takes the person to what it has just
 * changed as each build lands (stage.tsx).
 */

/** How far the label keeps from the stage's edges, and from the tools across its top, px. */
const EDGE = 10;
const TOP = 58;

/** By the part, a small arrow at its top saying which: placed as the viewport draws, not by React, as the view turns. */
export function AtWorkLabel({ said, viewport }: { said: string; viewport: RefObject<ViewportHandle | null> }) {
  const label = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const view = viewport.current;
    if (!view) return;
    return view.onFrame((place) => {
      const el = label.current;
      const stage = el?.offsetParent;
      const box = view.sectionState().bounds;
      if (!el || !stage || !box) return;
      const middle: V3 = [(box.min[0] + box.max[0]) / 2, (box.min[1] + box.max[1]) / 2, box.max[2]];
      // The box as a whole, whichever way its pieces are posed.
      const at = place(middle, -1);
      el.style.visibility = at ? "" : "hidden";
      if (!at) return;
      const x = Math.min(Math.max(at.x, EDGE), stage.clientWidth - el.offsetWidth - EDGE);
      const y = Math.min(Math.max(at.y - el.offsetHeight, TOP), stage.clientHeight - el.offsetHeight - EDGE);
      el.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
    });
  }, [viewport]);
  return (
    <div ref={label} data-testid="at-work" role="status" style={{ visibility: "hidden" }} className="pointer-events-none absolute top-0 left-0 z-10 flex items-end pb-2 pl-1">
      <svg viewBox="0 0 16 16" aria-hidden className="absolute bottom-0 left-0 size-3.5 fill-primary stroke-background" strokeWidth="1.2" strokeLinejoin="round">
        <path d="M1 15 L4.5 3.5 L8 8 L13 9.5 Z" />
      </svg>
      <span className="ml-3 mb-1 whitespace-nowrap rounded-full rounded-bl-sm bg-primary px-2.5 py-1 font-medium text-meta text-primary-foreground shadow-black/30 shadow-lg">{said}</span>
    </div>
  );
}

/** At the bar's end: what the agent is doing, where the part has no label of it, and Follow. */
export function AtWorkBar({ said, follow, onFollow, phone }: { said?: string; follow: boolean; onFollow: (on: boolean) => void; phone: boolean }) {
  return (
    <div className="flex shrink-0 items-center gap-2 pl-1">
      {said && !phone && (
        <span role="status" className="max-w-44 truncate text-meta text-muted-foreground">
          {said}
        </span>
      )}
      <button
        type="button"
        role="switch"
        aria-checked={follow}
        aria-label="Follow the agent"
        title={follow ? "Going to what the agent changes as each build lands. Press to stay where you are" : "Go to what the agent changes as each build lands"}
        onClick={() => onFollow(!follow)}
        className={cn(
          "inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full px-2.5 font-medium text-meta outline-none transition-colors pointer-coarse:h-control focus-visible:ring-2 focus-visible:ring-ring",
          follow ? "bg-primary text-primary-foreground" : "bg-primary/10 text-primary ring-1 ring-primary/40 ring-inset hover:bg-primary/20",
        )}
      >
        <span aria-hidden className={cn("size-1.5 animate-pulse rounded-full", follow ? "bg-primary-foreground" : "bg-primary")} />
        {follow ? "Following" : "Follow"}
      </button>
    </div>
  );
}

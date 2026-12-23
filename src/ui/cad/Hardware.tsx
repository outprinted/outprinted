import { Button } from "@platform/ui/button.tsx";
import { cn } from "@platform/ui/utils.ts";
import { AlertTriangleIcon, BoltIcon } from "lucide-react";
import type { HardwareState } from "./Viewport";

/**
 * The Hardware switch, for a program that draws bought parts: the screws,
 * nuts and bearings the part takes, drawn where they go. A view, as Explode
 * is: the server shows the part with them as its language draws them (an
 * exact build with the parts it marks bought: CAD's explode.ts
 * hardwareView), the
 * viewport shows it, and Explode and Play pull it apart and play it while
 * the switch is on. The program, its checks and its exports stay without them, and the
 * model is told nothing. On and not drawn, it says so beside it, as Play
 * says what its loop found.
 */
interface Props {
  /** The program has the switch (the document's panel); none, no control. */
  available: boolean;
  on: boolean;
  /** The part with its hardware drawn on its way, or not drawn (Viewport `onHardware`). */
  state: HardwareState;
  busy: boolean;
  onChange: (on: boolean) => void;
  /** The toolbar's words are hidden (ViewportToolbar `Room`): its icon, named Hardware for screen readers. */
  compact: boolean;
}

export function HardwareControl({ available, on, state, busy, onChange, compact }: Props) {
  if (!available) return null;
  const loading = state === "loading";
  return (
    <>
      <span className="mx-0.5 h-5 w-px bg-border" />
      <Button
        size="sm"
        variant={on ? "active" : "ghost"}
        aria-pressed={on}
        aria-label="Hardware"
        disabled={busy}
        onClick={() => onChange(!on)}
        title="Draw the bought parts — screws, nuts, bearings — where they go. A view: the program, its checks and its exports stay without them."
      >
        <BoltIcon className={cn(loading && "animate-pulse")} />
        {!compact && <span>{loading ? "preparing…" : "Hardware"}</span>}
      </Button>
      {on && state === "not drawn" && (
        <span
          className="flex h-7 items-center gap-1.5 rounded-md bg-destructive/15 px-2 text-destructive text-meta ring-1 ring-destructive/40 ring-inset"
          title="The part with its hardware drawn did not come: it does not build with the switch on, or the server did not answer. Turn Hardware off and on to ask again; the next build asks again too."
        >
          <AlertTriangleIcon className="size-4" />
          <span className="font-medium">not drawn</span>
        </span>
      )}
    </>
  );
}

import { XIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "./button";
import { cn } from "./utils";

/**
 * A line over the bottom of the page, clear of the status bar and of a
 * phone's views whichever view asked for it, until its × is clicked: what
 * went wrong (`alert`, said at once), or what a click did (read out when the
 * reader is free).
 */
export function Toast({ icon, alert = false, onClose, children }: { icon: ReactNode; alert?: boolean; onClose: () => void; children: ReactNode }) {
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-16 z-50 flex justify-center px-3">
      <div
        className={cn("pointer-events-auto flex max-w-md items-start gap-2 rounded-lg border bg-surface-2 py-2 pr-1 pl-3 text-meta text-foreground shadow-lg", alert ? "border-destructive/40" : "border-border-strong")}
        {...(alert ? { role: "alert" } : { role: "status", "aria-live": "polite" as const })}
      >
        {icon}
        <span className="min-w-0 flex-1 py-0.5">{children}</span>
        <Button size="icon-sm" variant="ghost" onClick={onClose} aria-label="Close" title="Close">
          <XIcon />
        </Button>
      </div>
    </div>
  );
}

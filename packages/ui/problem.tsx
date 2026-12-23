import { CircleAlertIcon } from "lucide-react";
import type { ReactNode } from "react";

/** Inline error banner with an alert icon, used across dialogs and settings sections. */
export function Problem({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="mt-3 flex gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-body text-foreground">
      <CircleAlertIcon className="mt-0.5 size-4 shrink-0 text-destructive" />
      <span className="min-w-0 break-words">{children}</span>
    </p>
  );
}

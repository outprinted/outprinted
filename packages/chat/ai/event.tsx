import { CircleAlertIcon, InfoIcon, OctagonXIcon, SquareIcon } from "lucide-react";
import type { ReactNode } from "react";
import type { NoticeLevel } from "@platform/agent/protocol.ts";
import { cn } from "@platform/ui/utils.ts";

/**
 * A note about the run itself inside a turn — cut short, stopped, failed, the
 * conversation summarized — which is neither the model's words nor a tool
 * call. A part of its own, not words of the reply, it sits in the flow in
 * the order it happened and never ends up in the text the model reads back
 * on the next turn. An app's own events in a turn are its own to draw.
 */
const NOTICE = {
  error: { icon: OctagonXIcon, className: "border-destructive/40 bg-destructive/10 text-destructive" },
  warning: { icon: CircleAlertIcon, className: "border-warning/40 bg-warning/10 text-warning" },
  info: { icon: InfoIcon, className: "border-border bg-surface-2 text-muted-foreground" },
  stopped: { icon: SquareIcon, className: "border-border bg-surface-2 text-muted-foreground" },
} as const;

export function Notice({ level, children }: { level: NoticeLevel; children: ReactNode }) {
  const { icon: Icon, className } = NOTICE[level];
  return (
    <div className={cn("flex items-start gap-2 break-words rounded-lg border px-3 py-2 text-meta leading-relaxed", className)} role={level === "error" ? "alert" : undefined}>
      <Icon className="mt-px size-3.5 shrink-0" />
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

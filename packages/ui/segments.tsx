import { type ComponentProps, useId } from "react";
import { cn } from "./utils";

export interface Segment<T extends string | number> {
  value: T;
  label: string;
  /** Something is wrong with it: its words are amber, and this says what. */
  warn?: string;
}

/**
 * A few values side by side, one of them chosen: a group of radio buttons,
 * so the arrow keys move between them, named by a label that points at it or
 * by `aria-label`. `radioId` names the chosen one, for a label to lead to.
 */
export function Segments<T extends string | number>({ segments, value, onChange, disabled, radioId, className, ...props }: { segments: ReadonlyArray<Segment<T>>; value: T; onChange: (value: T) => void; disabled?: boolean; radioId?: string } & Omit<ComponentProps<"div">, "onChange" | "role">) {
  // A group's own name: one setting can be on screen twice, and two groups of one name would be one to the browser.
  const name = useId();
  return (
    <div role="radiogroup" className={cn("flex max-w-full rounded-lg border border-border-strong p-0.5", className)} {...props}>
      {segments.map((s) => (
        <label
          key={s.value}
          title={s.warn}
          className={cn(
            "relative flex min-w-0 items-center justify-center rounded-md px-2 py-1 text-meta tabular-nums transition-colors has-focus-visible:[box-shadow:var(--focus)] pointer-coarse:min-h-8",
            disabled && "opacity-50",
            value === s.value ? "bg-surface-3 ring-1 ring-border-strong" : "hover:bg-surface-3/50",
            s.warn ? "text-warning" : value === s.value ? "text-foreground" : "text-muted-foreground",
          )}
        >
          {/* Over the whole segment and unseen, so what is pressed, focused and read out is the radio button itself. */}
          <input type="radio" name={name} id={value === s.value ? radioId : undefined} checked={value === s.value} disabled={disabled} onChange={() => onChange(s.value)} aria-label={s.warn ? `${s.label}: ${s.warn}` : s.label} className="absolute inset-0 cursor-pointer opacity-0 disabled:cursor-default" />
          <span className="truncate">{s.label}</span>
        </label>
      ))}
    </div>
  );
}

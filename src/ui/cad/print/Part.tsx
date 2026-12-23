import type { ReactNode } from "react";
import { cn } from "@platform/ui/utils.ts";

/** A section of the Print tab under its title, with what goes beside the title. */
export function Part({ title, aside, testid, children }: { title: string; aside?: ReactNode; testid?: string; children?: ReactNode }) {
  return (
    <section aria-label={title} data-testid={testid} className="border-border border-t px-3 py-2.5 first:border-t-0">
      <div className="flex min-h-7 items-center gap-2">
        <h4 className="min-w-0 flex-1 truncate font-medium text-body text-foreground">{title}</h4>
        {aside}
      </div>
      {children && <div className="mt-1.5">{children}</div>}
    </section>
  );
}

/** A list to pick from, as wide as its section. */
export const SELECT = "h-control min-w-0 flex-1 w-full cursor-pointer rounded-md border border-border bg-surface-2 px-2 text-body text-foreground outline-none focus:border-border-strong";

/** The button that takes back what the person set beside it. */
export const RESET = "inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-primary hover:bg-surface-3 pointer-coarse:size-control";

/** Colors as the part's own swatches show them; an empty one where the program set none. */
export function Swatches({ colors, faint }: { colors: ReadonlyArray<string | null>; faint?: boolean }) {
  return (
    <span className={cn("flex shrink-0 gap-0.5", faint && "opacity-40")}>
      {colors.map((c, i) => (
        <span key={i} className="inline-block size-3 rounded-sm border border-border-strong" style={c ? { background: c } : undefined} title={c ?? "No color set"} />
      ))}
    </span>
  );
}

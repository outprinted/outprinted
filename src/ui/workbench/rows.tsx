import type { ReactNode } from "react";

/** Row layout primitives for the Print tab's bill of materials and bought-parts lists. */

export function Heading({ children, aside }: { children: ReactNode; aside?: ReactNode }) {
  return (
    <div className="flex items-center gap-2 border-border border-b bg-surface-2/60 px-3 py-1.5 text-meta text-muted-foreground">
      <span className="min-w-0 flex-1">{children}</span>
      {aside && <span className="-my-1 shrink-0">{aside}</span>}
    </div>
  );
}

export function Row({ children, testid }: { children: ReactNode; testid: string }) {
  return (
    <div className="flex min-h-9 items-center gap-2 border-border/70 border-b px-3 py-1" data-testid={testid}>
      {children}
    </div>
  );
}

export function Note({ children, testid }: { children: ReactNode; testid?: string }) {
  return (
    <p className="border-border/70 border-b px-3 py-2 text-dim text-meta" data-testid={testid}>
      {children}
    </p>
  );
}

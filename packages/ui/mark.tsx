import { useId, useMemo } from "react";
import { cn } from "./utils";

/** A small picture something is known by: the inside of an `<svg>` of its `viewBox`. */
export interface MarkSvg {
  viewBox: string;
  body: string;
}

/** A mark, in its own colors or the text's, filled even-odd, with any path of class `foreground` drawn in the page's text color; the ids inside it are made unique to this instance so multiple marks on one page do not collide. */
export function MarkIcon({ mark, className }: { mark: MarkSvg; className?: string }) {
  const own = useId().replace(/[^\w-]/g, "");
  const body = useMemo(() => mark.body.replace(/(id="|url\(#)([\w-]+)/g, `$1$2-${own}`), [mark.body, own]);
  return <svg viewBox={mark.viewBox} fill="currentColor" fillRule="evenodd" aria-hidden="true" focusable="false" className={cn("size-4 shrink-0 [&_.foreground]:fill-foreground", className)} dangerouslySetInnerHTML={{ __html: body }} />;
}

/** Where what a mark stands for is: ready (connected, signed in), wanting the person (a sign-in), at work, there and no more (installed, not connected), or not there (not installed), its mark dimmed. */
export type MarkState = "ready" | "wants" | "busy" | "idle" | "absent";

const DOT: Record<Exclude<MarkState, "idle" | "absent">, string> = { ready: "bg-success", wants: "bg-warning", busy: "bg-primary animate-pulse" };

/** A row's mark, a tile with a dot at its corner saying its state in color, and in words to a screen reader (`said`): an initial where there is no mark. */
export function MarkTile({ mark, name, state, said, className }: { mark?: MarkSvg; name: string; state: MarkState; said: string; className?: string }) {
  return (
    <span role="img" aria-label={said} className={cn("relative inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-surface-3/60", state === "absent" && "opacity-55", className)}>
      {mark ? <MarkIcon mark={mark} className="size-[18px]" /> : <span className="font-semibold text-meta">{name.slice(0, 1).toUpperCase()}</span>}
      {state !== "idle" && state !== "absent" && <span aria-hidden className={cn("absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2 ring-surface-2", DOT[state])} />}
    </span>
  );
}

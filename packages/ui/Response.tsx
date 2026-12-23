import { createContext, lazy, Suspense } from "react";
import { cn } from "./utils";
import type { Elements } from "./Markdown";

/**
 * Text in Markdown, rendered (Markdown.tsx): a reply in a conversation, a
 * note a page shows. The rendering — Streamdown and the Markdown parsers —
 * is loaded the first time
 * something is shown, not with the page: a page with no conversation never
 * loads it unless it shows a note, and a page whose conversation has
 * nothing said yet draws without waiting for it. Until it arrives the text
 * shows as it was written.
 */
const Rendered = lazy(() => import("./Markdown").then((m) => ({ default: m.Markdown })));

/** A file of the page's own that a text links to or shows. */
export interface LinkedFile {
  /** Where its bytes are: a picture's source, and the address of a link to it. */
  url: string;
  /** Shows it on the page, as a click on a link to it does. */
  open: () => void;
}

/**
 * What the page makes of an address in a text that names a file and no web
 * page — `file:///…/main.py`, `images/fit.png` — as an agent links what it
 * wrote: the file, or undefined for one the page does not have, whose link
 * is then its words alone.
 */
export const LinkedFiles = createContext<(address: string) => LinkedFile | undefined>(() => undefined);

/** `own` replaces some of the elements, kept the same from render to render (Markdown.tsx). */
export function Response({ text, className, own }: { text: string; className?: string; own?: Elements }) {
  return (
    <Suspense fallback={<p className={cn("min-w-0 whitespace-pre-wrap break-words", className)}>{text}</p>}>
      <Rendered text={text} className={className} own={own} />
    </Suspense>
  );
}

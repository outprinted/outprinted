import { useMemo } from "react";
import { cn } from "./utils";
import { escapeHtml, highlight, language as grammarOf } from "./highlight";

/**
 * A block of code: a fence in Markdown, a file shown whole, a program or the
 * arguments on a tool card. Highlighted synchronously by highlight.ts, or
 * plain escaped HTML for tags with no grammar.
 */
export function CodeBlock({ code, language, className }: { code: string; language: string; className?: string }) {
  const grammar = grammarOf(language);
  // A reply re-renders with every token that streams in; its finished blocks need not be highlighted again.
  const html = useMemo(() => (grammar ? highlight(code, grammar) : escapeHtml(code)), [grammar, code]);
  return (
    <pre
      className={cn("thin-scrollbar m-0 w-full max-w-full overflow-auto rounded-md border border-border bg-background p-2 font-mono text-meta text-foreground", className)}
      // A long conversation holds many of these: the browser lays out only the ones near the screen.
      style={{ containIntrinsicSize: "auto 200px", contentVisibility: "auto" }}
    >
      {/* Its language named as Markdown's HTML names it (`language-…`), so what a copy of it pastes is a fence in that language again. */}
      <code className={language ? `language-${language}` : undefined} dangerouslySetInnerHTML={{ __html: html }} />
    </pre>
  );
}

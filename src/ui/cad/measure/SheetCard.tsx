import { RulerIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "@platform/ui/button.tsx";
import { OnMyPhone } from "./OnMyPhone";

/**
 * A measuring sheet the agent gave the person (the measure tool), as it
 * shows in the transcript: what is to be measured and a way to the sheet's
 * page. The page's address is the tool's own answer, which names the sheet's
 * number, so each card opens its own sheet, not the latest, and needs no
 * document of its own. Progress is on the document's Measuring sheet button.
 * On the desktop app, Open on my phone opens it on the person's phone.
 */
function safeMeasureHref(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  if (/^\/measure\/[\w-]+(?:\?sheet=\d+)?$/.test(raw)) return raw;
  try {
    const parsed = new URL(raw);
    const sameOrigin = typeof window === "undefined" || parsed.origin === window.location.origin;
    if (
      sameOrigin &&
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      /^\/measure\/[\w-]+$/.test(parsed.pathname) &&
      (!parsed.search || /^\?sheet=\d+$/.test(parsed.search))
    ) {
      return `${parsed.pathname}${parsed.search}`;
    }
  } catch {
    // Reject malformed, cross-origin, or non-HTTP(S) links.
  }
  return undefined;
}

export function SheetCard({ input, text }: { input: unknown; text: string }) {
  const { title, steps } = (input ?? {}) as { title?: string; steps?: unknown[] };
  const rawPage = /\S*\/measure\/\S+/.exec(text)?.[0];
  const page = safeMeasureHref(rawPage);
  const [, id, n] = /\/measure\/([\w-]+)(?:\?sheet=(\d+))?/.exec(page ?? "") ?? [];
  return (
    <section className="w-full min-w-0 rounded-lg border border-primary/40 bg-surface-2" aria-label="A measuring sheet">
      <header className="flex items-center gap-2 border-border/70 border-b px-3 py-2 text-meta">
        <RulerIcon className="size-3.5 shrink-0 text-primary" />
        <span className="truncate font-medium text-foreground">A measuring sheet for you</span>
      </header>
      <div className="flex flex-col gap-2 p-3">
        <p className="text-body">
          <span className="font-medium">{title ?? "Measurements"}</span>
          {steps?.length ? <span className="text-muted-foreground"> · {steps.length} step{steps.length > 1 ? "s" : ""}</span> : null}
        </p>
        <p className="text-meta text-muted-foreground">Each step shows what to measure and with which jaws. When you press Done, your answers come back here as your next message.</p>
        {page && <OpenSheet href={page} />}
        {id && <OnMyPhone id={id} sheet={n ? Number(n) : undefined} />}
      </div>
    </section>
  );
}

/**
 * The sheet the document is waiting for, at the end of the conversation in
 * place of Continue and Resume: whatever carries on before Done carries on
 * without the answers, on guesses. Typing still works.
 */
export function SheetWaiting({ id, sheet }: { id: string; sheet: { href: string; n: number; title: string; answered: number; steps: number } }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dismiss = async () => {
    setBusy(true);
    setError(null);
    const res = await fetch(`/api/session/${encodeURIComponent(id)}/sheet?n=${sheet.n}`, { method: "DELETE" }).catch(() => null);
    if (!res) {
      setBusy(false);
      return setError("Could not dismiss the sheet: the server did not answer.");
    }
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      setBusy(false);
      setError(body.error ?? "Could not dismiss the sheet.");
    }
  };
  return (
    <div className="flex flex-col gap-2">
      <p>
        Waiting for measuring sheet {sheet.n}, "{sheet.title}": {sheet.answered} of {sheet.steps} steps answered. Done on the sheet sends the answers on.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <OpenSheet href={sheet.href} />
        <Button variant="ghost" disabled={busy} onClick={() => void dismiss()}>
          {busy ? "Dismissing…" : "Dismiss"}
        </Button>
      </div>
      {error && <p className="text-destructive text-meta" role="alert">{error}</p>}
    </div>
  );
}

/** The document's Measuring sheet button, in the app bar while the sheet waits: its page and how far the person got. On a phone this is the way to it. */
export function SheetButton({ sheet }: { sheet: { href: string; title: string; answered: number; steps: number } }) {
  const safe = safeMeasureHref(sheet.href);
  return (
    <Button
      variant="active"
      className="px-2 sm:px-3"
      disabled={!safe}
      onClick={() => safe && window.location.assign(safe)}
      title={`Measuring sheet: ${sheet.title}, ${sheet.answered} of ${sheet.steps} steps answered`}
      aria-label={`Measuring sheet, ${sheet.answered} of ${sheet.steps} answered`}
    >
      <RulerIcon />
      <span className="hidden md:inline">Measuring sheet</span>
      <span className="tabular-nums">
        {sheet.answered}/{sheet.steps}
      </span>
    </Button>
  );
}

function OpenSheet({ href }: { href: string }) {
  const safe = safeMeasureHref(href);
  if (!safe) return null;
  return (
    <Button className="w-fit" onClick={() => window.location.assign(safe)}>
      <RulerIcon /> Open the measuring sheet
    </Button>
  );
}

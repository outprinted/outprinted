import { useState } from "react";
import { Button } from "@platform/ui/button.tsx";
import type { FitAnswer, Fitted, Size } from "../../../cad/measure/sizes";
import type { Ask } from "../../workbench/rail";
import { sendJson } from "@platform/ui/fetch.ts";

/** What the fit route says (measure's routes.ts `fit`): the sizes in doubt, how many are on file, and the last answer to "Did it fit?". */
export type Fit = { unconfirmed: Size[]; sizes: number; last: Fitted | null; fitted: boolean };

const SAID: Record<FitAnswer, string> = { fits: "It fits", loose: "Too loose", tight: "Too tight" };

/**
 * "Did it fit?", the last card of the Print tab's steps for a part measured to fit
 * something, or with a test print (TestCard): the app's own question, answered once the latest version is
 * printed and kept in measurements.json as a version (measure's
 * measurements.ts answerFit). It fits confirms the sizes in doubt, whose
 * line goes from the tab and the status bar; Too loose and Too tight send
 * the agent the request the server words for them, or, with no agent in the
 * app, copy it (`ask`).
 */
export function FitCard({ sessionId, fit, test, busy, own, ask }: { sessionId: string; fit: Fit; test: boolean; busy: boolean; own: boolean; ask: (a: Ask) => void }) {
  const [sending, setSending] = useState<FitAnswer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const answer = async (a: FitAnswer) => {
    setSending(a);
    setError(null);
    const res = await sendJson(`/api/session/${encodeURIComponent(sessionId)}/fit`, { answer: a }).catch(() => null);
    const said = (await res?.json().catch(() => null)) as { request?: string; error?: string } | null;
    setSending(null);
    if (!res?.ok) return setError(said?.error ?? "The answer could not be kept: the server did not answer.");
    if (said?.request) ask({ words: said.request });
  };
  const { unconfirmed, last } = fit;
  return (
    <section aria-label="Did it fit?" className="border-border border-b px-3 py-2.5" data-testid="print-fit">
      <p className="font-semibold text-body text-foreground">Did it fit?</p>
      <p className="text-meta text-muted-foreground">
        Once {test ? "the test print" : "it"} is printed.{unconfirmed.length ? ` It fits confirms ${unconfirmed.map((x) => x.title).join(", ")}.` : ""}
        {last && ` Last answered for version ${last.version}: ${SAID[last.answer].toLowerCase()}.`}
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        {(["fits", "loose", "tight"] as const).map((a) => (
          <Button key={a} size="sm" variant="outline" disabled={busy || sending !== null} onClick={() => void answer(a)} title={a !== "fits" && own ? "Copies a request for your agent" : undefined}>
            {SAID[a]}
          </Button>
        ))}
      </div>
      {error && (
        <p role="alert" className="mt-1 text-destructive text-meta">
          {error}
        </p>
      )}
    </section>
  );
}

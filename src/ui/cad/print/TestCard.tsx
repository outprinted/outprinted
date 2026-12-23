import { useState } from "react";
import { Button } from "@platform/ui/button.tsx";
import { boughtWords, offersTest, testRequest, type TestPrint } from "../../../cad/print/region";
import { printTime } from "../../../cad/print/shared";
import { capital, fmt, plural } from "@platform/shared/fmt.ts";
import type { Ask } from "../../workbench/rail";

/**
 * A test print of a fit, among the Print tab's steps: the box of the part the agent
 * named (testprint.ts), what of the part it holds, pictured, its time and
 * grams as sliced, its 3MF to save and Clear; where none is named, the part
 * has a fit to test (`fitted`) and its print as sliced takes over an hour,
 * the offer of one, which asks the agent
 * to name the box, or, with no agent in the app, copies the request (`ask`).
 * Did it fit? (FitCard) closes it.
 */
export function TestCard({ sessionId, test, seconds, fitted, busy, own, ask, cleared }: { sessionId: string; test: TestPrint | null; seconds: number | null; fitted: boolean; busy: boolean; own: boolean; ask: (a: Ask) => void; cleared: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const base = `/api/session/${encodeURIComponent(sessionId)}`;
  if (!test) {
    if (seconds === null || !offersTest(seconds, fitted)) return null;
    return (
      <section aria-label="Test print" className="border-border border-b bg-surface-2 px-3 py-2.5" data-testid="print-test-offer">
        <p className="font-semibold text-body text-foreground">Print a short test of this fit first</p>
        <p className="text-meta text-muted-foreground">This print takes {printTime(seconds)}. A box of the part around the fit prints alone in minutes, cut from the part as it is.</p>
        <Button className="mt-2" size="sm" variant="outline" disabled={busy} onClick={() => ask({ words: testRequest(seconds) })}>
          {own ? "Copy a request for your agent" : "Ask for a test print"}
        </Button>
      </section>
    );
  }
  const clear = async () => {
    setError(null);
    const res = await fetch(`${base}/print/test`, { method: "DELETE" }).catch(() => null);
    if (!res?.ok) return setError("The test print could not be cleared: the server did not answer.");
    cleared();
  };
  return (
    <section aria-label="Test print" className="border-border border-b px-3 py-2.5" data-testid="print-test">
      <div className="flex items-baseline gap-2">
        <p className="flex-1 font-semibold text-body text-foreground">Test print</p>
        {test.sliced && (
          <span className="shrink-0 font-mono text-meta" data-testid="print-test-time" title="Print time, as sliced">
            {printTime(test.sliced.seconds)} · {fmt(test.sliced.grams, test.sliced.grams < 10 ? 1 : 0)} g
          </span>
        )}
      </div>
      <p className="text-meta text-muted-foreground">
        {test.pieces.length ? `${capital(test.pieces.join(", "))}, cut to ${test.box} as laid out to print` : `The box ${test.box}`}
        {test.pauses ? `, pausing ${plural(test.pauses, "time")}` : ""}.{test.bought ? ` ${capital(boughtWords(test.bought))}.` : ""}
      </p>
      {test.unavailable && <p className="mt-1 text-meta text-warning">{capital(test.unavailable)}.</p>}
      {test.picture && <img src={test.picture} alt="The test print's plate" className="mt-2 max-h-48 rounded-md border border-border" />}
      <div className="mt-2 flex flex-wrap gap-2">
        {test.pieces.length > 0 && (
          <a href={`${base}/print/test/file`} download className="inline-flex h-7 items-center rounded-md border border-border bg-surface-2 px-2.5 font-medium text-foreground text-meta hover:border-border-strong hover:bg-surface-3">
            Save test 3MF
          </a>
        )}
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void clear()}>
          Clear
        </Button>
      </div>
      {error && (
        <p role="alert" className="mt-1 text-destructive text-meta">
          {error}
        </p>
      )}
    </section>
  );
}

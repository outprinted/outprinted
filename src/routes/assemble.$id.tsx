import { lazy, Suspense, useEffect } from "react";
import { brand } from "../shared/built";

const AssemblePage = lazy(() => import("../ui/cad/print/AssemblePage"));

/**
 * Focused bench/phone IKEA-style assembly guide route (`/assemble/:id`).
 */
export function AssembleRoute({ id, search }: { id: string; search: string }) {
  useEffect(() => {
    document.title = `Assembly guide · ${brand().name}`;
  }, []);
  const query = new URLSearchParams(search);
  const rawStep = query.get("step");
  const initialStep = rawStep && /^\d+$/.test(rawStep) ? Number(rawStep) : undefined;
  return (
    <Suspense fallback={<div className="grid min-h-dvh place-items-center bg-background text-body text-muted-foreground" aria-live="polite">Loading assembly guide…</div>}>
      <AssemblePage id={id} initialStep={initialStep} />
    </Suspense>
  );
}

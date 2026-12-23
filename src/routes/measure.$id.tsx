import { lazy, Suspense, useEffect } from "react";
import { brand } from "../shared/built";

const SheetPage = lazy(() => import("../ui/cad/measure/SheetPage"));

/**
 * Measuring sheet route (`/measure/:id`). `phone` marks sheets opened through
 * the phone door (`apps/product/desktop/phone.ts`), which reaches this sheet
 * and nothing else of the app.
 */
export function MeasureRoute({ id, search }: { id: string; search: string }) {
  useEffect(() => {
    document.title = `Measuring sheet · ${brand().name}`;
  }, []);
  const query = new URLSearchParams(search);
  const rawSheet = query.get("sheet");
  const sheet = rawSheet && /^\d+$/.test(rawSheet) ? Number(rawSheet) : undefined;
  const phone = query.get("phone") === "true" ? true : undefined;
  return (
    <Suspense fallback={<div className="grid min-h-dvh place-items-center bg-background text-body text-muted-foreground" aria-live="polite">Loading measuring sheet…</div>}>
      <SheetPage id={id} sheet={sheet} phone={phone} />
    </Suspense>
  );
}

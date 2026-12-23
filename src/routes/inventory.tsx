import { lazy, Suspense, useEffect } from "react";
import { brand } from "../shared/built";

const InventoryPage = lazy(() => import("../ui/cad/InventoryPage"));

/** Standalone inventory route (`/inventory`). */
export function InventoryRoute() {
  useEffect(() => {
    document.title = `Inventory · ${brand().name}`;
  }, []);
  return (
    <Suspense fallback={<div className="grid min-h-dvh place-items-center bg-background text-body text-muted-foreground" aria-live="polite">Loading inventory…</div>}>
      <InventoryPage />
    </Suspense>
  );
}

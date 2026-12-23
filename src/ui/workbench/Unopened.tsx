import { Button } from "@platform/ui/button.tsx";

/**
 * What the page shows in place of the workbench when the link it was opened
 * with leads to none of the person's documents (src/routes/index.tsx): said
 * plainly, with the way on (`onNext`: a new document). The app bar above it
 * stays, with the person's documents. A deleted document, one never made and
 * another person's are one answer from the server (src/routes/api/-guard.ts),
 * so they are one sentence here.
 */
export function Unopened({ onNext }: { onNext: () => void }) {
  return (
    <main className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
      <h1 className="font-semibold text-doc text-foreground">Part not found</h1>
      <p className="max-w-sm text-body text-muted-foreground">This part could not be found. It may have been deleted.</p>
      <Button onClick={onNext}>New part</Button>
    </main>
  );
}

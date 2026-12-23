import { setDefaultLanguage } from "@platform/ui/highlight.ts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { Link, useLocation } from "./router";
import { AssembleRoute } from "./routes/assemble.$id";
import { HomePage } from "./routes/index";
import { InventoryRoute } from "./routes/inventory";
import { MeasureRoute } from "./routes/measure.$id";
import { ReportReviewRoute } from "./routes/reports.$id";
import { brand } from "./shared/built";
import "./styles.css";

/**
 * Browser SPA entry point: initializes syntax highlighting defaults, mounts
 * React Query, and switches between the five SPA routes (`/`, `/inventory`,
 * `/measure/:id`, `/assemble/:id`, `/reports/:id`).
 */

// Untagged code fences in this app default to Python (build123d).
setDefaultLanguage("python");

// Lists are fetched when the page asks, not whenever the window regains
// focus, and a request that failed is not repeated behind the user's back.
const queries = new QueryClient({
  defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
});

function decodeParam(raw: string): string | undefined {
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined;
  }
}

function NotFound() {
  useEffect(() => {
    document.title = brand().name;
  }, []);
  return (
    <main className="grid min-h-dvh place-items-center bg-background p-6 text-foreground">
      <div className="max-w-sm space-y-3 text-center">
        <h1 className="font-semibold text-title text-foreground">Page not found</h1>
        <p className="text-body text-muted-foreground">The address you opened does not match a page in {brand().name}.</p>
        <Link to="/" className="inline-flex h-control items-center justify-center rounded-md bg-primary px-4 font-medium text-body text-primary-foreground transition-colors hover:bg-primary-strong">
          Back to parts
        </Link>
      </div>
    </main>
  );
}

function App() {
  const { pathname, search } = useLocation();
  const path = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  if (path === "/") return <HomePage />;
  if (path === "/inventory") return <InventoryRoute />;
  const measure = /^\/measure\/([^/]+)$/.exec(path);
  if (measure) {
    const id = decodeParam(measure[1]!);
    if (id !== undefined) return <MeasureRoute id={id} search={search} />;
  }
  const assemble = /^\/assemble\/([^/]+)$/.exec(path);
  if (assemble) {
    const id = decodeParam(assemble[1]!);
    if (id !== undefined) return <AssembleRoute id={id} search={search} />;
  }
  const report = /^\/reports\/([^/]+)$/.exec(path);
  if (report) {
    const id = decodeParam(report[1]!);
    if (id !== undefined) return <ReportReviewRoute id={id} />;
  }
  return <NotFound />;
}

createRoot(document.getElementById("app")!).render(
  <QueryClientProvider client={queries}>
    <App />
  </QueryClientProvider>,
);

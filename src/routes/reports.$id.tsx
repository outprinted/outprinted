import { ReportPage } from "@platform/chat/ReportPage.tsx";
import { ChevronLeftIcon } from "lucide-react";
import { useEffect } from "react";
import { Link } from "../router";
import { brand } from "../shared/built";

/** Standalone review page (`/reports/:id`) wired to `@platform/chat/ReportPage.tsx`. */
export function ReportReviewRoute({ id }: { id: string }) {
  const name = brand().name;
  useEffect(() => {
    document.title = `Report · ${name}`;
  }, [name]);
  return (
    <ReportPage
      id={id}
      appName={name}
      things="parts, files"
      back={
        <Link to="/" className="flex w-fit items-center gap-1 text-meta text-muted-foreground transition-colors hover:text-foreground">
          <ChevronLeftIcon className="size-3.5" /> {name}
        </Link>
      }
    />
  );
}

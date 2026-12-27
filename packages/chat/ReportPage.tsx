import { MessageSquareWarningIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@platform/ui/button.tsx";
import { cn } from "@platform/ui/utils.ts";
import { REPORT_KIND_LABEL, ReportFields, ReportFollowUp, ReportSendError, useReport } from "./ReportCard";

/** Standalone review page for an issue report drafted over MCP or in the app, letting the person inspect the scrubbed payload, send privately, optionally open a public GitHub issue, dismiss, or withdraw it. */
export function ReportPage({ id, appName, things = "files", back }: { id: string; appName: string; things?: string; back: ReactNode }) {
  const { kept, send, remove } = useReport(id);
  const data = kept.data;
  const present = data?.status === "present" ? data : undefined;
  const current = present?.report;
  const meta = present?.meta;
  const preview = present?.preview;
  const github = present?.github;
  const isSent = current?.outgoing === "sent";
  const busy = send.isPending || remove.isPending;

  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-2xl flex-col gap-4 bg-background px-4 pt-[max(20px,env(safe-area-inset-top))] pb-8 text-body text-foreground">
      <header className="flex flex-col gap-2">
        {back}
        <h1 className="flex items-center gap-2 font-medium text-title">
          <MessageSquareWarningIcon className="size-5 text-primary" /> Issue report
        </h1>
      </header>

      {kept.isPending && <p className="text-muted-foreground">Loading report…</p>}

      {kept.isError && (
        <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-destructive text-meta">
          Could not load report: {kept.error.message}
        </p>
      )}

      {data?.status === "gone" && (
        <section className="rounded-lg border border-border bg-surface-2 p-4">
          <h2 className="font-medium text-body text-foreground">
            {data.state === "withdrawn" ? "Withdrawn" : data.state === "dismissed" ? "Dismissed" : "Report not found"}
          </h2>
          <p className="mt-1 text-meta text-muted-foreground">
            {data.state === "withdrawn"
              ? `Withdrawn: deleted from ${appName}'s servers.`
              : data.state === "dismissed"
                ? "Dismissed: never sent."
                : "No report has that id: it was dismissed, withdrawn, or never drafted."}
          </p>
        </section>
      )}

      {current && (
        <section className={cn("overflow-hidden rounded-lg border bg-surface-2", isSent ? "border-border" : "border-primary/40")}>
          <div className="flex flex-wrap items-start justify-between gap-3 border-border/70 border-b px-4 py-3">
            <div className="min-w-0 flex-1">
              <p className="font-medium text-body text-foreground">
                {isSent ? "Sent" : "Draft report"}: {current.title}
              </p>
              <p className="mt-0.5 text-meta text-muted-foreground">
                {isSent
                  ? `${REPORT_KIND_LABEL[current.kind]}, sent privately to the people who build ${appName}.`
                  : `${REPORT_KIND_LABEL[current.kind]}, saved locally — not sent until you click Send report.`}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {isSent ? (
                <Button disabled={busy} onClick={() => remove.mutate(true)} size="sm" variant="outline">
                  {remove.isPending ? "Withdrawing…" : "Withdraw"}
                </Button>
              ) : (
                <>
                  <Button disabled={busy} onClick={() => send.mutate()} size="sm" variant="default">
                    {send.isPending ? "Sending…" : "Send report"}
                  </Button>
                  <Button disabled={busy} onClick={() => remove.mutate(false)} size="sm" variant="outline">
                    {remove.isPending ? "Dismissing…" : "Dismiss"}
                  </Button>
                </>
              )}
            </div>
          </div>

          {isSent && <ReportFollowUp report={current} github={github} className="border-t-0 border-b px-4 py-3" />}

          {send.isError && <ReportSendError error={send.error} github={github} className="px-4 pt-3" />}
          {remove.isError && <p className="px-4 pt-3 text-destructive text-meta">Could not {isSent ? "withdraw" : "dismiss"} report: {remove.error.message}</p>}

          <ReportFields report={current} meta={meta} preview={preview} appName={appName} things={things} isSent={isSent} className="gap-3 p-4" />
        </section>
      )}
    </main>
  );
}

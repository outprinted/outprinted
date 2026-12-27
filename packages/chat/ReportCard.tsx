import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDownIcon, ExternalLinkIcon, MessageSquareWarningIcon } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import type { Filed, ReportGithubLinks, ReportMeta, ReportOutcome, ReportPreview } from "@platform/shared/report.ts";
import { scrubbed } from "@platform/shared/reporting.ts";
import { Button } from "@platform/ui/button.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@platform/ui/collapsible.tsx";
import { CopyButton } from "@platform/ui/copy.tsx";
import { cn } from "@platform/ui/utils.ts";

/**
 * Shared report review state and transcript card for agent-drafted issue
 * reports: drafts stay local with a server-scrubbed preview plus Send report
 * and Dismiss buttons; sent reports show a private reference, optional
 * server-built GitHub follow-up links, and Withdraw. Both the inline card and
 * the standalone review page (`ReportPage.tsx`) share `useReport`,
 * `ReportFollowUp`, `ReportSendError`, and `ReportFields`.
 */

export const REPORT_KIND_LABEL = { bug: "Bug", missing: "Missing", idea: "Idea" } as const;

export type ReportLookup =
  | { status: "present"; report: Filed; meta?: ReportMeta; preview?: ReportPreview; github?: ReportGithubLinks }
  | { status: "gone"; state?: ReportOutcome };

type ReportPayload = {
  report?: Filed;
  meta?: ReportMeta;
  preview?: ReportPreview;
  github?: ReportGithubLinks;
  state?: unknown;
  code?: unknown;
  error?: string;
};

class ReportApiError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Shared React Query lookup and send/dismiss/withdraw mutations for `/api/reports/<id>`. */
export function useReport(id: string) {
  const queries = useQueryClient();
  const at = `/api/reports/${encodeURIComponent(id)}`;
  const key = ["report", id];

  const kept = useQuery({
    queryKey: key,
    queryFn: async (): Promise<ReportLookup> => {
      const r = await fetch(at);
      const data = (await r.json().catch(() => ({}))) as ReportPayload;
      if (r.status === 404) {
        const state = data.state === "dismissed" || data.state === "withdrawn" ? data.state : undefined;
        return { status: "gone", ...(state ? { state } : {}) };
      }
      if (!r.ok || !data.report) throw new ReportApiError(data.error ?? `the reports API answered ${r.status}`, r.status, typeof data.code === "string" ? data.code : undefined);
      return {
        status: "present",
        report: data.report,
        ...(data.meta ? { meta: data.meta } : {}),
        ...(data.preview ? { preview: data.preview } : {}),
        ...(data.github ? { github: data.github } : {}),
      };
    },
  });

  const send = useMutation({
    mutationFn: async (): Promise<{ report: Filed; meta?: ReportMeta; preview?: ReportPreview; github?: ReportGithubLinks }> => {
      const r = await fetch(at, { method: "POST", headers: { "x-report-confirm": "1" } });
      const data = (await r.json().catch(() => ({}))) as ReportPayload;
      if (!r.ok || !data.report) throw new ReportApiError(data.error ?? `the reports API answered ${r.status}`, r.status, typeof data.code === "string" ? data.code : undefined);
      return {
        report: data.report,
        ...(data.meta ? { meta: data.meta } : {}),
        ...(data.preview ? { preview: data.preview } : {}),
        ...(data.github ? { github: data.github } : {}),
      };
    },
    onSuccess: ({ report: sent, meta, preview, github }) => {
      remove.reset();
      queries.setQueryData<ReportLookup>(key, (prev) => {
        const nextMeta = meta ?? (prev?.status === "present" ? prev.meta : undefined);
        const nextPreview = preview ?? (prev?.status === "present" ? prev.preview : undefined);
        const nextGithub = github ?? (prev?.status === "present" ? prev.github : undefined);
        return {
          status: "present",
          report: sent,
          ...(nextMeta ? { meta: nextMeta } : {}),
          ...(nextPreview ? { preview: nextPreview } : {}),
          ...(nextGithub ? { github: nextGithub } : {}),
        };
      });
    },
  });

  const remove = useMutation({
    mutationFn: async (wasSent: boolean): Promise<ReportOutcome> => {
      const r = await fetch(at, { method: "DELETE" });
      if (!r.ok && r.status !== 404) {
        const data = (await r.json().catch(() => ({}))) as ReportPayload;
        throw new ReportApiError(data.error ?? `the reports API answered ${r.status}`, r.status, typeof data.code === "string" ? data.code : undefined);
      }
      return wasSent ? "withdrawn" : "dismissed";
    },
    onSuccess: (outcome) => {
      send.reset();
      queries.setQueryData<ReportLookup>(key, (): ReportLookup => ({ status: "gone", state: outcome }));
    },
  });

  return { kept, send, remove };
}

/** Whether a send error came specifically from a build with no private report receiver configured (`code: "NO_RECEIVER"`). */
const isReceiverUnavailable = (error: unknown): boolean => error instanceof ReportApiError && error.code === "NO_RECEIVER";

/** Send failure banner shared by `ReportCard` and `ReportPage`, offering the public GitHub fallback only when no private receiver is configured. */
export function ReportSendError({ error, github, className }: { error: unknown; github?: ReportGithubLinks; className?: string }) {
  const message = error instanceof Error ? error.message : String(error);
  const fallbackUrl = isReceiverUnavailable(error) ? github?.issue : undefined;
  return (
    <p className={cn("flex flex-wrap items-center gap-x-2 gap-y-1 text-destructive text-meta", className)}>
      <span>Could not send report: {message}</span>
      {fallbackUrl && (
        <a href={fallbackUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-medium text-primary hover:underline">
          Open public GitHub issue instead
          <ExternalLinkIcon className="size-3" />
        </a>
      )}
    </p>
  );
}

/** Post-send private receipt with copyable reference id and optional public GitHub issue follow-up. */
export function ReportFollowUp({ report, github, className }: { report: Filed; github?: ReportGithubLinks; className?: string }) {
  const shortId = report.id.slice(0, 8);
  return (
    <div className={cn("flex flex-col gap-1.5 border-border/70 border-t bg-surface-3/40 text-meta", className)}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-muted-foreground">
          <span>
            Reference{" "}
            <code className="rounded bg-surface-3 px-1 py-0.5 font-mono text-foreground">{shortId}</code>
          </span>
          <CopyButton text={report.id}>Copy ID</CopyButton>
        </div>
        {github && (
          <div className="flex flex-wrap items-center gap-2">
            <a href={github.issues} target="_blank" rel="noreferrer" className="text-muted-foreground transition-colors hover:text-foreground hover:underline">
              Browse issues
            </a>
            <a
              href={github.issue}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-6 items-center gap-1 rounded-md border border-border bg-surface-2 px-2 font-medium text-foreground text-meta transition-colors hover:border-border-strong hover:bg-surface-3 pointer-coarse:h-9"
            >
              Open on GitHub
              <ExternalLinkIcon className="size-3" />
            </a>
          </div>
        )}
      </div>
      {github && <p className="text-dim">GitHub issues are public. Withdraw deletes only the private report.</p>}
    </div>
  );
}

/** Scrubbed preview of every field that leaves the machine when a report is sent. */
export function ReportFields({
  report,
  meta,
  preview,
  appName,
  things = "files",
  isSent,
  className,
}: {
  report: Filed;
  meta?: ReportMeta;
  preview?: ReportPreview;
  appName: string;
  things?: string;
  isSent: boolean;
  className?: string;
}) {
  const by = preview?.by ?? (report.by && scrubbed([report.by.harness, report.by.harnessVersion, report.by.model, report.by.effort].filter(Boolean).join(" · ")));
  const metadata = [
    by,
    meta?.version && `version ${meta.version}`,
    meta?.system,
    report.commit && `${appName} ${report.commit.replace(/^([0-9a-f]{12})[0-9a-f]{28}/, "$1")}`,
    `via ${report.door}`,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <dl className={cn("grid text-meta", className)}>
      <p className="text-dim">{isSent ? "Sent privately to the team:" : "Preview of what will be sent privately:"}</p>
      <Field label="Title">{preview?.title ?? scrubbed(report.title)}</Field>
      <Field label="What happened">{preview?.happened ?? scrubbed(report.happened)}</Field>
      <Field label="What you said">{preview?.said ?? scrubbed(report.said)}</Field>
      <Field label="To see it again">{preview?.repro ?? scrubbed(report.repro)}</Field>
      {(preview?.workaround ?? report.workaround) && <Field label="Done instead">{preview?.workaround ?? scrubbed(report.workaround!)}</Field>}
      {metadata && <Field label="Included metadata">{metadata}</Field>}
      <p className="text-dim">Your {things}, document name, and the rest of your chat stay on this computer — only the fields shown above are sent.</p>
    </dl>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="font-medium text-dim">{label}</dt>
      <dd className="whitespace-pre-wrap break-words text-foreground">{children}</dd>
    </div>
  );
}

/** Inline collapsible report card shown inside a conversation transcript. */
export function ReportCard({ report, appName, things = "files" }: { report: Filed; appName: string; things?: string }) {
  const { kept, send, remove } = useReport(report.id);
  const [removedAs, setRemovedAs] = useState<ReportOutcome | null>(null);
  const [open, setOpen] = useState(false);
  const [initialized, setInitialized] = useState(false);

  useEffect(() => {
    if (initialized || !kept.data) return;
    setInitialized(true);
    setOpen(kept.data.status === "present" && kept.data.report.outgoing === "draft");
  }, [initialized, kept.data]);

  const gone = kept.data?.status === "gone";
  const present = kept.data?.status === "present" ? kept.data : undefined;
  const current = present?.report ?? report;
  const meta = present?.meta;
  const preview = present?.preview;
  const github = present?.github;
  const isSent = current.outgoing === "sent";
  const isDraft = !isSent;
  const busy = send.isPending || remove.isPending;
  const goneState = kept.data?.status === "gone" ? kept.data.state : undefined;
  const wasWithdrawn = goneState ? goneState === "withdrawn" : removedAs === "withdrawn" || (removedAs === null && report.outgoing === "sent");

  const heading = gone ? (wasWithdrawn ? "Withdrawn" : "Dismissed") : isSent ? "Sent" : "Draft report";
  const subtitle = gone
    ? wasWithdrawn
      ? `Withdrawn: deleted from ${appName}'s servers.`
      : "Dismissed: never sent."
    : isSent
      ? `${REPORT_KIND_LABEL[current.kind]}, sent privately to the people who build ${appName}.`
      : `${REPORT_KIND_LABEL[current.kind]}, saved locally — not sent until you click Send report.`;

  const dismissOrWithdraw = (wasSent: boolean) => {
    remove.mutate(wasSent, { onSuccess: (outcome) => setRemovedAs(outcome) });
  };

  return (
    <Collapsible
      aria-label={`Report: ${current.title}`}
      asChild
      open={open}
      onOpenChange={(next) => {
        setInitialized(true);
        setOpen(next);
      }}
    >
      <section className={cn("group not-prose w-full min-w-0 overflow-hidden rounded-lg border bg-surface-2", gone ? "border-border opacity-70" : "border-primary/40")}>
        <div className="flex items-start gap-2.5 px-3 py-2">
          <CollapsibleTrigger className="flex min-w-0 flex-1 items-start gap-2.5 text-left">
            <span className="mt-px flex size-6 shrink-0 items-center justify-center rounded-md bg-primary/15 text-primary">
              <MessageSquareWarningIcon className="size-3.5" />
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className={cn("font-medium text-body text-foreground", gone && "line-through")}>
                {heading}: {current.title}
              </span>
              <span className="text-meta text-muted-foreground">{subtitle}</span>
            </span>
            <ChevronDownIcon className="mt-1 size-3.5 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180" />
          </CollapsibleTrigger>
          {present && (
            <div className="flex shrink-0 items-center gap-1.5">
              {isDraft ? (
                <>
                  <Button disabled={busy} onClick={() => send.mutate()} size="xs" variant="default">
                    {send.isPending ? "Sending…" : "Send report"}
                  </Button>
                  <Button disabled={busy} onClick={() => dismissOrWithdraw(false)} size="xs" variant="outline">
                    {remove.isPending ? "Dismissing…" : "Dismiss"}
                  </Button>
                </>
              ) : (
                <Button disabled={busy} onClick={() => dismissOrWithdraw(true)} size="xs" variant="outline">
                  {remove.isPending ? "Withdrawing…" : "Withdraw"}
                </Button>
              )}
            </div>
          )}
        </div>
        {present && isSent && <ReportFollowUp report={current} github={github} className="px-3 py-2" />}
        {send.isError && <ReportSendError error={send.error} github={github} className="px-3 pb-2" />}
        {remove.isError && <p className="px-3 pb-2 text-destructive text-meta">Could not {isSent ? "withdraw" : "dismiss"} report: {remove.error.message}</p>}
        <CollapsibleContent className="border-border/70 border-t">
          <ReportFields report={current} meta={meta} preview={preview} appName={appName} things={things} isSent={isSent} className="gap-2 p-3" />
        </CollapsibleContent>
      </section>
    </Collapsible>
  );
}

import { ArrowUpRightIcon, BellIcon, ClipboardCheckIcon, type LucideIcon, SendIcon } from "lucide-react";
import type { Received, Sender } from "@platform/agent/protocol.ts";
import { Response } from "@platform/ui/Response.tsx";
import { cn } from "@platform/ui/utils.ts";

/**
 * A message another document put into this one's chat, shown as that
 * document's and not the person's: a document's report to the one that
 * leads it, the lead's brief to one, the app's word to the lead on one.
 * Who sent it is the message's own record
 * (@platform/agent/protocol.ts `Received`), never read back out of its words.
 */

const KIND: Record<Sender["kind"], { icon: LucideIcon; said: string }> = {
  report: { icon: ClipboardCheckIcon, said: "Report from" },
  brief: { icon: SendIcon, said: "Brief from the lead of" },
  notice: { icon: BellIcon, said: "About" },
};

/** Who sent it, in a line: "Report from Tray", the name a link that opens that document, where it is not the one open (`here`). */
export function SenderLine({ from, onOpen, here, className }: { from: Sender; onOpen?: (id: string) => void; here?: string | null; className?: string }) {
  const kind = KIND[from.kind];
  return (
    <span className={cn("flex min-w-0 items-center gap-1.5 text-meta text-muted-foreground", className)}>
      <kind.icon className="size-3.5 shrink-0" aria-hidden />
      <span className="shrink-0">{kind.said}</span>
      {onOpen && from.doc !== here ? (
        <button type="button" onClick={() => onOpen(from.doc)} title={`Open ${from.name}`} className="inline-flex min-w-0 cursor-pointer items-center gap-0.5 font-medium text-primary hover:underline">
          <span className="truncate">{from.name}</span>
          <ArrowUpRightIcon className="size-3.5 shrink-0" aria-hidden />
        </button>
      ) : (
        <span className="truncate font-medium text-foreground">{from.name}</span>
      )}
    </span>
  );
}

/** The message whole: who sent it and what more its card says of it, over its words. */
export function ReceivedCard({ received, onOpen, here }: { received: Received; onOpen?: (id: string) => void; here?: string | null }) {
  const { from, text } = received;
  return (
    <section className="w-full min-w-0 self-stretch rounded-lg border border-border bg-surface-2" aria-label={`${KIND[from.kind].said} ${from.name}`} data-role="received">
      <header className="flex flex-col gap-0.5 border-border/70 border-b px-3 py-1.5">
        <SenderLine from={from} onOpen={onOpen} here={here} />
        {from.about && <span className="text-dim text-meta">{from.about}</span>}
      </header>
      {text.trim() && (
        <div className="px-3 py-2 text-body">
          <Response className="leading-relaxed" text={text} />
        </div>
      )}
    </section>
  );
}

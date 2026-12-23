import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@platform/ui/button.tsx";
import { getJson, sendJson } from "@platform/ui/fetch.ts";
import { BAMBU_LAB } from "../../../cad/print/printers";
import { slotWords, spoolWords } from "../../../cad/print/spools";
import type { PrintDeliveryMode, PrintJobDraft } from "../../../shared/printJob";
import type { useLoaded } from "./Loaded";
import { usePickBambuSendMode, usePrinterChosen, usePrinterMake } from "./Printer";
import { PrintSendCard } from "./PrintSendCard";

/**
 * A plate sent to a Bambu printer: which printer, by what way and from which
 * slot, then the job as it would be sent, to be confirmed on its card
 * (PrintSendCard) before anything moves. A job an agent made waits here too.
 */

const jobsKey = (sessionId: string) => ["print-send-list", sessionId];

/** The document's print jobs waiting to be confirmed, made here or by an agent. */
export function usePrintJobs(sessionId: string): PrintJobDraft[] {
  const bambu = usePrinterMake() === BAMBU_LAB;
  return useQuery({ queryKey: jobsKey(sessionId), queryFn: () => getJson<{ jobs: PrintJobDraft[] }>(`/api/session/${encodeURIComponent(sessionId)}/print/send`), enabled: bambu }).data?.jobs ?? [];
}

/** Off a Mac or Windows Bambu Connect has no app to open, so the printer is sent to itself. */
const usualMode = (): PrintDeliveryMode => (typeof navigator !== "undefined" && /Linux/i.test(navigator.userAgent) && !/Windows|Macintosh|Mac OS X/i.test(navigator.userAgent) ? "lan" : "connect");

const FIELD = "h-7 w-52 max-w-full cursor-pointer rounded-md border border-border bg-background px-2 text-foreground text-meta outline-none focus:border-border-strong pointer-coarse:h-9";

export function Send({ sessionId, plate, several, filaments, printer, target, onTarget }: { sessionId: string; plate: number; several: boolean; filaments: number; printer: ReturnType<typeof useLoaded>; target: string; onTarget: (id: string) => void }) {
  const chosen = usePrinterChosen().data;
  const pickMode = usePickBambuSendMode();
  const queries = useQueryClient();
  const [spool, setSpool] = useState("");
  const mode = chosen?.bambuSendMode ?? usualMode();
  const jobs = usePrintJobs(sessionId);
  const spools = printer.loaded && "spools" in printer.loaded ? printer.loaded.spools.filter((s) => !s.empty) : [];
  const unread = printer.loaded && "unavailable" in printer.loaded ? printer.loaded.unavailable : null;

  const stage = useMutation({
    mutationFn: async (): Promise<PrintJobDraft> => {
      const r = await sendJson(`/api/session/${encodeURIComponent(sessionId)}/print/send`, { plate: plate + 1, ...(chosen?.bambuSendMode ? { mode: chosen.bambuSendMode } : {}), ...(spool ? { spool } : {}), ...(target ? { printer: target } : {}) });
      const said = (await r.json().catch(() => ({}))) as { job?: PrintJobDraft; error?: string };
      if (!r.ok || !said.job) throw new Error(said.error ?? `the server answered ${r.status}`);
      return said.job;
    },
    onSuccess: () => queries.invalidateQueries({ queryKey: jobsKey(sessionId) }),
  });

  return (
    <div className="space-y-2 text-meta" data-testid="print-send-panel">
      {printer.printers.length > 1 && (
        <label className="flex items-center justify-between gap-2 text-foreground">
          <span>Printer</span>
          <select
            value={target}
            data-testid="print-send-target-printer"
            onChange={(e) => {
              onTarget(e.target.value);
              setSpool("");
              stage.reset();
            }}
            className={FIELD}
          >
            <option value="">Active ({printer.printers.find((p) => p.active)?.name ?? "default"})</option>
            {printer.printers.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
                {p.model ? ` (${p.model})` : ""}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className="flex items-center justify-between gap-2 text-foreground">
        <span>Send via</span>
        <select
          value={mode}
          data-testid="print-send-mode"
          onChange={(e) => {
            stage.reset();
            void pickMode(e.target.value as PrintDeliveryMode);
          }}
          className={FIELD}
        >
          <option value="connect">Bambu Connect (Cloud)</option>
          <option value="lan">Direct LAN (Dev mode)</option>
          {printer.bridgeConfigured && <option value="bridge">FULU Bridge</option>}
        </select>
      </label>
      {filaments <= 1 ? (
        <label className="flex items-center justify-between gap-2 text-foreground">
          <span>From slot</span>
          <select value={spool} onChange={(e) => setSpool(e.target.value)} className={FIELD}>
            <option value="">{mode === "connect" && !spools.length ? "Pick in Bambu Connect" : "The spool that matches"}</option>
            {spools.map((s) => (
              <option key={s.slot} value={s.slot}>
                {slotWords(s)}: {spoolWords(s)}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <p className="text-muted-foreground">
          {several ? `Plate ${plate + 1}` : "It"} prints in {filaments} filaments: each goes to the loaded spool that matches it, for you to check on the job.
        </p>
      )}
      {unread && <p className={mode === "lan" ? "text-warning" : "text-muted-foreground"}>{mode === "lan" ? unread : "The printer is not read here, so its slots are picked in Bambu Connect."}</p>}
      {stage.isError && (
        <p role="alert" className="text-destructive">
          {stage.error.message}
        </p>
      )}
      <Button size="sm" variant="outline" disabled={stage.isPending} onClick={() => stage.mutate()} data-testid="print-send-panel-stage">
        {stage.isPending ? "Preparing…" : "Review print job"}
      </Button>
      {jobs.map((job) => (
        <PrintSendCard key={job.id} job={job} />
      ))}
    </div>
  );
}

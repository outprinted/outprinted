import { PrinterIcon, RotateCcwIcon, TriangleAlertIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Button } from "@platform/ui/button.tsx";
import { cn } from "@platform/ui/utils.ts";
import { fmt } from "@platform/shared/fmt.ts";
import type { Bill } from "../../../cad/print/bill";
import type { PrintPlan } from "../../../cad/print/file";
import { ANOTHER, BAMBU_LAB, PRINTERS } from "../../../cad/print/printers";
import { colorName } from "../../../cad/print/spools";
import type { TabProps } from "../../workbench/rail";
import { Filaments } from "./Filaments";
import { type PrintJob, resetOf, usePresets } from "./job";
import { useLoaded } from "./Loaded";
import { Part, RESET, SELECT } from "./Part";
import { PlateList } from "./PlateList";
import { PrintBar } from "./PrintBar";
import { PrinterPicker, useActivePrinter, usePickPrinter, usePrinterChosen, usePrinterMake } from "./Printer";
import { atWork, PrinterMonitor } from "./PrinterMonitor";
import { usePrintStage } from "./PrintStage";
import { Process } from "./Process";
import { useChosen } from "./shown";
import { EditsSaid } from "./StepCards";

/**
 * Where the print is laid out, set and sliced: the plates and the pieces on
 * them, the printer, what each color prints in, and every setting of the
 * process, with the plate chosen sliced and printed from the foot of it
 * (PrintBar.tsx). The stage shows the plates meanwhile (PrintStage.tsx).
 */
export function SliceView({ job, bill, colorNames, onAms, ...tab }: TabProps & { job: PrintJob; bill: Bill | null | undefined; colorNames: Record<string, string>; onAms?: () => void }) {
  const { sessionId, view, edits, busy, ask } = tab;
  const { plan, laid } = job;
  const plate = Math.max(0, Math.min(useChosen(sessionId).plate, (laid?.plates.length ?? 1) - 1));
  usePrintStage(job, plate);
  const bambu = usePrinterMake() === BAMBU_LAB;
  const [target, setTarget] = useState("");
  const printer = useLoaded(bambu, target || undefined);
  const read = bambu && !!printer.optIn?.enabled;
  const first = read && atWork(printer.loaded);
  const monitor = read && <PrinterMonitor sessionId={sessionId} title={view?.title ?? undefined} plate={plate + 1} printerTarget={target || undefined} enabled prominent={first} onAsk={ask} busy={busy} />;
  return (
    <>
      <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto" data-testid="print-slice">
        {first && <div className="border-border border-b px-3 py-2.5">{monitor}</div>}
        <EditsSaid edits={edits} busy={busy} />
        {job.lost && <Alert>The plates could not be worked out: {job.lost}</Alert>}
        {job.unkept && <Alert>It was not kept: {job.unkept}</Alert>}
        {plan === undefined && !job.lost && (
          <p className="px-3 py-2.5 text-meta text-muted-foreground" aria-live="polite">
            Laying the part out…
          </p>
        )}
        {plan === null && (
          <div className="flex items-center gap-2 px-3 py-4 text-muted-foreground">
            <PrinterIcon className="size-4 shrink-0 text-dim" />
            <p className="text-body">Once the part builds, its plates show here.</p>
          </div>
        )}
        {plan && "refused" in plan && <Alert>It cannot be laid out to print: {plan.refused}</Alert>}
        {laid && <PlateList job={job} plan={laid} plate={plate} bill={bill} report={view?.report} edits={edits} busy={busy} />}
        {plan !== null && plan !== undefined && <PrinterPart job={job} plan={laid} printer={printer} monitor={!first && monitor} />}
        {laid && !laid.own && (
          <>
            <Filaments job={job} plan={laid} plate={plate} printer={printer} colorNames={colorNames} onAms={onAms} busy={busy} />
            <Process job={job} plan={laid} />
            <Forgotten job={job} plan={laid} />
          </>
        )}
      </div>
      {laid && <PrintBar job={job} plan={laid} plate={plate} view={view} printer={printer} target={target} onTarget={setTarget} />}
    </>
  );
}

function Alert({ children }: { children: ReactNode }) {
  return (
    <div role="alert" className="border-destructive/40 border-b bg-destructive/10 px-3 py-2 text-destructive text-meta">
      {children}
    </div>
  );
}

/** Where a nozzle's width stands in a printer preset's name. */
const NOZZLE = /\s+(\d+(?:\.\d+)?)\s+nozzle$/i;

/** The printer the print is for, the plate it prints on, and how it is now. */
function PrinterPart({ job, plan, printer, monitor }: { job: PrintJob; plan: PrintPlan | null; printer: ReturnType<typeof useLoaded>; monitor: ReactNode }) {
  const { choices, change, bed } = job;
  const chosen = usePrinterChosen().data;
  const pick = usePickPrinter();
  const [changing, setChanging] = useState(false);
  const live = printer.loaded && "spools" in printer.loaded ? printer.loaded : undefined;
  const connected = live?.model ? PRINTERS.find((p) => `${p.make} ${p.model}`.toLowerCase() === live.model!.toLowerCase()) : undefined;
  const active = useActivePrinter();
  const name = plan?.printer ?? active?.name ?? ANOTHER;
  const nozzle = Number(NOZZLE.exec(name)?.[1] ?? Number.NaN);
  const beds = usePresets()?.beds ?? [];
  const installed = live?.state?.nozzleDiameter;
  const abrasive = live?.state?.nozzleType === "stainless_steel" && plan?.filaments.find((f) => /\b(?:CF|GF)\b/i.test(f.preset));
  const unfit =
    installed !== undefined && Math.abs(installed - nozzle) > 0.05
      ? `The nozzle on it is ${installed} mm, and it is sliced for ${nozzle} mm.`
      : abrasive
        ? `The nozzle on it is stainless steel: ${abrasive.material} wears it out, and wants a hardened one.`
        : null;
  const asking = !!chosen && !chosen.picked && !connected;
  return (
    <Part
      title="Printer"
      aside={
        !asking && (
          <Button size="xs" variant="ghost" onClick={() => setChanging(!changing)}>
            {changing ? "Cancel" : "Change"}
          </Button>
        )
      }
    >
      {asking && (
        <div className="mb-2" data-testid="print-printer-ask">
          <p className="font-medium text-body text-foreground">Which printer do you have?</p>
          <PrinterPicker className="mt-1" />
        </div>
      )}
      {changing && <PrinterPicker className="mb-2" picked={() => setChanging(false)} />}
      <div className="flex items-center gap-2.5">
        <PrinterIcon className="size-5 shrink-0 text-dim" />
        <div className="min-w-0 flex-1">
          <p className="truncate text-body text-foreground" data-testid="print-printer">
            {name.replace(NOZZLE, "")}
          </p>
          <p className="truncate text-meta text-muted-foreground">
            {[plan?.bed && `${plan.bed.map((v) => fmt(v)).join(" × ")} mm`, Number.isFinite(nozzle) && `${nozzle} mm nozzle`, !chosen?.picked && (connected?.name === name ? "found on your network" : "assumed until you pick yours")].filter(Boolean).join(", ")}
          </p>
        </div>
      </div>
      {plan?.own && <p className="mt-1.5 text-meta text-muted-foreground">Laid out for its bed, and not sliced: the slicer here has no profile of it. Save the 3MF and set its pieces out as here in your printer's own slicer.</p>}
      {connected && !chosen?.picked && connected.name !== name && (
        <Button size="xs" variant="outline" className="mt-1.5" onClick={() => void pick({ name: connected.name })}>
          Use the {connected.make} {connected.model} on your network
        </Button>
      )}
      {bed && beds.length > 0 && (
        <div className="mt-2 flex items-center gap-1">
          <select aria-label="Build plate" data-testid="print-bed" value={bed} onChange={(e) => change({ bed: e.target.value })} className={cn(SELECT, choices.bed === bed && "border-primary/60")}>
            {!beds.includes(bed) && <option value={bed}>{bed}</option>}
            {beds.map((b) => (
              <option key={b} value={b}>
                {b}
              </option>
            ))}
          </select>
          {choices.bed === bed && (
            <button type="button" onClick={() => change({ bed: null })} title="Back to the printer's own plate" aria-label="Reset the build plate" className={RESET}>
              <RotateCcwIcon className="size-3.5" />
            </button>
          )}
        </div>
      )}
      {unfit && (
        <p className="mt-1.5 flex items-start gap-1.5 text-meta text-warning" data-testid="print-nozzle-warning">
          <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
          {unfit}
        </p>
      )}
      {monitor && <div className="mt-2">{monitor}</div>}
    </Part>
  );
}

/** A filament as it is said where it has no row: "blue PLA", by its slot's key "PLA #3D5A80". */
const filamentSaid = (key: string) => key.replace(/^(.*) (#\w{6})$/, (_, material: string, color: string) => `${colorName(color)} ${material}`);

/** What is still set of pieces and filaments the print no longer has: kept, as one may come back under its name, and said, as it is nowhere else to be seen. */
function Forgotten({ job, plan }: { job: PrintJob; plan: PrintPlan }) {
  const { pieces = {}, filaments = {} } = job.choices;
  const lost = {
    pieces: Object.keys(pieces).filter((key) => !plan.pieces.some((p) => p.key === key)),
    filaments: Object.keys(filaments).filter((key) => !plan.filaments.some((f) => f.key === key)),
  };
  const names = [...lost.pieces, ...lost.filaments.map(filamentSaid)];
  if (!job.current || !names.length) return null;
  const only = (of: Record<string, object>, keys: string[]) => Object.fromEntries(keys.map((key) => [key, resetOf(of[key])]));
  return (
    <div className="flex items-center gap-2 border-border border-t px-3 py-2 text-dim text-meta" data-testid="print-forgotten">
      <p className="min-w-0 flex-1">
        What you set of {names.join(", ")} is kept, though the print no longer has {names.length > 1 ? "them" : "it"}.
      </p>
      <Button size="xs" variant="ghost" onClick={() => job.change({ ...(lost.pieces.length ? { pieces: only(pieces, lost.pieces) } : {}), ...(lost.filaments.length ? { filaments: only(filaments, lost.filaments) } : {}) })}>
        Forget it
      </Button>
    </div>
  );
}

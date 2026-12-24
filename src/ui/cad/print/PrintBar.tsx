import { CheckIcon, ChevronDownIcon, ChevronUpIcon, DownloadIcon, InfoIcon, LocateFixedIcon, SquareIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import { Button, type ButtonProps } from "@platform/ui/button.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@platform/ui/dropdown-menu.tsx";
import { MenuItem, Popover } from "@platform/ui/popover.tsx";
import { Spinner } from "@platform/ui/spinner.tsx";
import { cn } from "@platform/ui/utils.ts";
import type { PrintPlan } from "../../../cad/print/file";
import { BAMBU_EXPORT } from "../../../cad/print/formats";
import { BAMBU_LAB } from "../../../cad/print/printers";
import { grams, printTime } from "../../../cad/print/shared";
import { allSliced, slicedPlates, totalsOf } from "../../../cad/print/sliced";
import { exportPath } from "../../../shared/exports";
import type { DocumentView } from "../../../shared/types";
import { openerLink, OpenerNeeds } from "../../workbench/ExportMenu";
import { CAD_OPENERS } from "../../workbench/exports";
import { showSpot } from "../spot";
import { checksOf, type Said } from "./checks";
import type { PrintJob } from "./job";
import type { useLoaded } from "./Loaded";
import { usePrinterMake } from "./Printer";
import { Send, usePrintJobs } from "./Send";
import { choose, useChosen } from "./shown";
import { StarAsk } from "./StarAsk";

/**
 * The Slice view's foot, in view however far its settings are scrolled:
 * what the plate chosen comes to, what to look at before it is printed, and
 * the two things done with it, Slice and Print. The checks, and what sending
 * it to the printer asks, open over it.
 */
export function PrintBar({ job, plan, plate, view, printer, target, onTarget }: { job: PrintJob; plan: PrintPlan; plate: number; view: DocumentView | null; printer: ReturnType<typeof useLoaded>; target: string; onTarget: (id: string) => void }) {
  const { sessionId, slices } = job;
  const chosen = useChosen(sessionId);
  const jobs = usePrintJobs(sessionId);
  const several = plan.plates.length > 1;
  const state = job.at(plate);
  const sliced = state && "sliced" in state ? state.sliced : undefined;
  const checks = checksOf(view?.report, plan, job.said, plate);
  // A job waiting to be confirmed opens what sends it, until that is closed.
  const drawer = chosen.drawer === undefined && jobs.some((j) => j.status === "draft") ? "send" : chosen.drawer;
  const toggle = (to: "checks" | "send") => choose(sessionId, { drawer: drawer === to ? null : to });
  const done = slicedPlates(slices).length;
  const all = several && slices && done > 1 ? totalsOf(slices) : undefined;
  return (
    <div className="flex max-h-[70%] shrink-0 flex-col border-border-strong border-t bg-surface-2" data-testid="print-bar">
      {drawer && (
        <div className="thin-scrollbar min-h-0 overflow-y-auto border-border border-b px-3 py-2" data-testid="print-drawer">
          <div className="mb-1 flex items-center gap-2">
            <h4 className="min-w-0 flex-1 font-medium text-body text-foreground">{drawer === "checks" ? (several ? `Checks of plate ${plate + 1}` : "Checks") : several ? `Send plate ${plate + 1} to the printer` : "Send it to the printer"}</h4>
            <Button size="icon-sm" variant="ghost" aria-label="Close" onClick={() => choose(sessionId, { drawer: null })}>
              <XIcon />
            </Button>
          </div>
          {drawer === "checks" ? (
            checks.map((c) => <Check key={c.words} job={job} said={c} />)
          ) : (
            <Send sessionId={sessionId} plate={plate} several={several} filaments={sliced?.grams.filter((g) => g > 0).length ?? 1} printer={printer} target={target} onTarget={onTarget} />
          )}
        </div>
      )}
      <ChecksLine checks={checks} open={drawer === "checks"} onToggle={() => toggle("checks")} />
      <div className={cn("flex items-baseline gap-2 px-3 text-body", !job.current && "opacity-50")} aria-live="polite">
        <span className={cn("min-w-0 flex-1", !job.unavailable && "truncate")} data-testid="print-plate-said">
          {several && !job.unavailable && <span className="text-muted-foreground">Plate {plate + 1}: </span>}
          {sliced ? (
            <span className="text-foreground tabular-nums">
              <span data-testid="print-time" title="How long it prints, as sliced">
                {printTime(sliced.seconds)}
              </span>
              {", "}
              <span data-testid="print-grams" title="Its filament, with the purge and the prime tower">
                {grams(sliced.grams.reduce((a, b) => a + b, 0))}
              </span>
            </span>
          ) : (
            <StateSaid job={job} plan={plan} plate={plate} />
          )}
        </span>
        {all && (
          <span className="shrink-0 text-dim text-meta tabular-nums" data-testid="print-total" title={allSliced(slices) ? "Every plate together" : `The ${done} plates sliced so far, together`}>
            {allSliced(slices) ? "All" : `${done} of ${plan.plates.length}`}: {printTime(all.seconds)}, {grams(all.grams)}
          </span>
        )}
      </div>
      {job.failed && (
        <p role="alert" className="px-3 pt-1 text-destructive text-meta">
          It could not be sliced: {job.failed}
        </p>
      )}
      <div className="flex gap-2 px-3 pt-2 pb-2.5">
        {!plan.own && <SliceButton job={job} plates={plan.plates.length} plate={plate} />}
        <PrintButton job={job} plan={plan} plate={plate} view={view} sliced={!!sliced} sending={drawer === "send"} onSend={() => toggle("send")} />
      </div>
      <StarAsk ready={!!sliced && !checks.some((c) => c.state === "failed")} />
    </div>
  );
}

const ICON = { failed: XIcon, warns: TriangleAlertIcon, hint: InfoIcon, passed: CheckIcon };
const TONE = { failed: "text-destructive", warns: "text-warning", hint: "text-muted-foreground", passed: "text-success" };

/** The worst of the checks in a line, with how many more there are to look at; it opens them all. */
function ChecksLine({ checks, open, onToggle }: { checks: readonly Said[]; open: boolean; onToggle: () => void }) {
  const toSee = checks.filter((c) => c.state === "failed" || c.state === "warns");
  const worst = toSee[0] ?? { state: "passed" as const, words: "Nothing to look at before it prints" };
  const Icon = ICON[worst.state];
  const Arrow = open ? ChevronDownIcon : ChevronUpIcon;
  return (
    <button type="button" aria-expanded={open} onClick={onToggle} title={open ? "Close the checks" : "Every check"} data-testid="print-checks" className={cn("flex w-full cursor-pointer items-center gap-1.5 px-3 pt-2 pb-1 text-left text-meta hover:text-foreground", worst.state === "passed" ? "text-muted-foreground" : TONE[worst.state])}>
      <Icon className={cn("size-3.5 shrink-0", TONE[worst.state])} />
      <span className="min-w-0 flex-1 truncate">{worst.words}</span>
      {toSee.length > 1 && <span className="shrink-0">+{toSee.length - 1}</span>}
      <Arrow className="size-3.5 shrink-0 text-dim" />
    </button>
  );
}

function Check({ job, said: { state, words, at, fix } }: { job: PrintJob; said: Said }) {
  const Icon = ICON[state];
  return (
    <div className="flex items-start gap-2 py-1 text-meta" data-testid="print-check" data-state={state}>
      <Icon className={cn("mt-px size-3.5 shrink-0", TONE[state])} />
      <div className="min-w-0 flex-1">
        <p className={state === "passed" || state === "hint" ? "text-muted-foreground" : "text-foreground"}>{words}</p>
        {(fix || at) && (
          <div className="mt-1 flex flex-wrap gap-1.5">
            {fix && (
              <Button size="xs" variant="outline" onClick={() => job.change(fix.change)}>
                {fix.label}
              </Button>
            )}
            {at && (
              <Button size="xs" variant="ghost" onClick={() => showSpot(job.sessionId, at)} title="Show where it is on the part">
                <LocateFixedIcon />
                Show where
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/** Why a plate has no time yet. */
function StateSaid({ job, plan, plate }: { job: PrintJob; plan: PrintPlan; plate: number }) {
  const state = job.at(plate);
  if (plan.own) return <span className="text-muted-foreground">Sliced in your printer's own slicer</span>;
  if (job.unavailable) return <span className="text-meta text-muted-foreground">Not sliced: {job.unavailable}</span>;
  if (state && "slicing" in state)
    return (
      <span className="inline-flex items-center gap-1.5 text-muted-foreground" data-testid="print-slicing">
        <Spinner className="size-3.5" />
        Slicing…
      </span>
    );
  if (state && "refused" in state) return <span className="text-destructive">The slicer refuses it</span>;
  if (state && "stopped" in state) return <span className="text-destructive">The slicer did not finish</span>;
  return <span className="text-muted-foreground">Not sliced yet</span>;
}

/** The menu's half of a button with a menu joined to it. */
const MENU = "rounded-l-none border-l-0 px-1.5 shadow-[-1px_0_0_0_rgb(0_0_0/0.25)]";

/**
 * Slice the plate chosen, and beside it every plate, and whether a plate is
 * sliced on the click or as the print changes. It says Stop while a slice
 * this page asked for runs, and Slice again where the last one came to nothing.
 */
function SliceButton({ job, plates, plate }: { job: PrintJob; plates: number; plate: number }) {
  const state = job.at(plate);
  const several = plates > 1;
  const sliced = !!state && "sliced" in state;
  const slicing = !!state && "slicing" in state;
  const again = !!state && ("refused" in state || "stopped" in state);
  const slice = () => {
    job.slice(plate);
    choose(job.sessionId, { stage: "layers" });
  };
  const variant: ButtonProps["variant"] = sliced || slicing ? "outline" : "default";
  return (
    <span className="flex min-w-0 flex-1">
      {slicing && job.stop ? (
        <Button variant={variant} className="min-w-0 flex-1 rounded-r-none" onClick={job.stop}>
          <SquareIcon className="fill-current" />
          Stop
        </Button>
      ) : (
        <Button variant={variant} className="min-w-0 flex-1 rounded-r-none" disabled={!!job.unavailable || sliced || slicing} onClick={slice} title={job.unavailable ?? "Slice it for your printer with OrcaSlicer: its time, its filament and its layers"}>
          {slicing ? "Slicing…" : sliced ? "Sliced" : `${again ? "Slice again" : "Slice"}${several ? `${again ? ":" : ""} plate ${plate + 1}` : ""}`}
        </Button>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant={variant} className={MENU} aria-label="More ways to slice">
            <ChevronDownIcon />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-64">
          {several && (
            <>
              <DropdownMenuItem disabled={!!job.unavailable || allSliced(job.slices)} onSelect={() => job.slice()}>
                Slice all {plates} plates
              </DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          )}
          <DropdownMenuLabel className="font-normal text-meta text-muted-foreground">In this browser, a plate is sliced</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={job.auto ? "auto" : "click"} onValueChange={(v) => job.switchAuto(v === "auto")}>
            <DropdownMenuRadioItem value="click">On the click</DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="auto">As the print changes</DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </span>
  );
}

const gcodePath = (sessionId: string, plate: number) => `/api/session/${encodeURIComponent(sessionId)}/print/gcode?plate=${plate + 1}`;

/** A link drawn as the kit's button. */
const LINK = "inline-flex h-control min-w-0 flex-1 items-center justify-center gap-2 whitespace-nowrap rounded-md rounded-r-none px-3 font-medium text-body transition-colors [&_svg]:size-4";
const LINK_LOOK = { default: "bg-primary text-primary-foreground hover:bg-primary-strong", outline: "border border-border bg-surface-2 text-foreground hover:border-border-strong hover:bg-surface-3" };

/**
 * Print the plate chosen: sent to a Bambu printer, and saved as G-code for
 * another, or as the project where the slicer here has no profile of it.
 * Beside it, the project opened in the slicer's own app or saved, for what
 * is done there.
 */
function PrintButton({ job, plan, plate, view, sliced, sending, onSend }: { job: PrintJob; plan: PrintPlan; plate: number; view: DocumentView | null; sliced: boolean; sending: boolean; onSend: () => void }) {
  const make = usePrinterMake();
  const bambu = make === BAMBU_LAB;
  const several = plan.plates.length > 1;
  const versions = view?.history.length ?? 0;
  const { sessionId } = job;
  const project = exportPath(sessionId, BAMBU_EXPORT.id);
  const gcode = sliced ? gcodePath(sessionId, plate) : undefined;
  const look = sliced || plan.own ? "default" : "outline";
  return (
    <span className="flex min-w-0 flex-1">
      {bambu ? (
        <Button variant={look} className="min-w-0 flex-1 rounded-r-none" aria-expanded={sending} onClick={onSend} data-testid="print-send-toggle" title="Send it to your printer: you check the job before it goes">
          {several ? `Print plate ${plate + 1}` : "Print"}
        </Button>
      ) : (
        <a href={plan.own ? project : gcode} download aria-disabled={!plan.own && !gcode} title={plan.own ? "The pieces on their plates, for your printer's own slicer" : gcode ? "Its G-code, for your printer" : "Slice it first"} className={cn(LINK, LINK_LOOK[look], "aria-disabled:pointer-events-none aria-disabled:opacity-40")} data-testid="print-save">
          <DownloadIcon />
          {plan.own ? "Save 3MF" : several ? `Save plate ${plate + 1}` : "Save G-code"}
        </a>
      )}
      <Popover
        align="end"
        side="top"
        title="Other ways to print it"
        panelClassName="w-[min(320px,calc(100vw-24px))]"
        className={cn("inline-flex h-control items-center rounded-md", MENU, LINK_LOOK[look])}
        label={<ChevronDownIcon className="size-4" aria-label="More ways to print" />}
      >
        {(close) => (
          <>
            {versions > 0 &&
              CAD_OPENERS.filter((o) => o.export === BAMBU_EXPORT.id && o.opens(make)).map((o) => (
                <div key={o.name}>
                  <MenuItem href={openerLink(o, { id: sessionId, title: view?.title, versions })} title={o.explain} onSelect={close}>
                    <span className="font-medium">{o.name}</span>
                  </MenuItem>
                  <OpenerNeeds opener={o} className="-mt-1 px-2.5 pb-1.5" />
                </div>
              ))}
            <MenuItem href={project} download hint="Every plate, each color on its own filament, with what you set here" onSelect={close}>
              <span className="font-medium">Save 3MF</span>
            </MenuItem>
            {!plan.own && (
              <MenuItem href={gcode} download disabled={!gcode} hint={gcode ? "As it is sliced, for your printer to print" : "Once it is sliced"} onSelect={close}>
                <span className="font-medium">{several ? `Save plate ${plate + 1}'s G-code` : "Save its G-code"}</span>
              </MenuItem>
            )}
          </>
        )}
      </Popover>
    </span>
  );
}

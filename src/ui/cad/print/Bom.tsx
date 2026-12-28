import { useQuery } from "@tanstack/react-query";
import { CheckIcon } from "lucide-react";
import { Button } from "@platform/ui/button.tsx";
import { sendJson } from "@platform/ui/fetch.ts";
import { useHeldWrites } from "@platform/ui/held.ts";
import { cn } from "@platform/ui/utils.ts";
import { fmt } from "@platform/shared/fmt.ts";
import type { Bill } from "../../../cad/print/bill";
import type { BomView } from "../../../cad/print/bom/types";
import type { CadView } from "../../../cad/shared";
import { estimateBuildCost, formatUsd } from "../../../cad/print/cost";
import { grams, printTime } from "../../../cad/print/shared";
import { allSliced, totalsOf } from "../../../cad/print/sliced";
import type { DocumentView } from "../../../shared/types";
import type { TabProps } from "../../workbench/rail";
import { Heading, Note, Row } from "../../workbench/rows";
import { focusPart, samePart, setHoveredPart, useHoveredPart } from "../partFocus";
import { BoughtParts, nonHostBought, useOnHand } from "./BoughtParts";
import { billQuery, type PrintJob } from "./job";
import { Swatches } from "./Part";
import { printedPieceKey } from "./readiness";

/**
 * What the part takes: the parts to buy (BoughtParts.tsx), the pieces to
 * print, each ticked once it is, the filament of the whole print once every
 * plate is sliced, and what it all costs.
 */
export function Bom({ job, ...tab }: TabProps & { job: PrintJob }) {
  const { sessionId, build, view } = tab;
  const { ticked, rev, bought: rawBought, parts: viewParts, purchases, bomChoices } = (view ?? {}) as Partial<DocumentView> & Partial<CadView> & BomView & { ticked?: string[] };
  const bought = nonHostBought(rawBought, viewParts);
  const ticks = useHeldWrites<boolean>(rev);
  const isPrinted = (name: string) => ticks.held(printedPieceKey(name)) ?? (ticked ?? []).includes(printedPieceKey(name));
  const toggle = (name: string) => {
    const step = printedPieceKey(name);
    const done = !isPrinted(name);
    ticks.write({ [step]: done }, () => sendJson(`/api/session/${encodeURIComponent(sessionId)}/print`, { step, done }));
  };
  const hovered = useHoveredPart(sessionId);
  const asked = useQuery(billQuery(sessionId, build));
  /** Undefined until the first answer; null with nothing built. */
  const bill = build === null ? null : asked.data?.bill;
  const error = asked.error?.message;
  const { slices } = job;
  const totals = slices && allSliced(slices) ? totalsOf(slices) : undefined;
  const onHand = useOnHand((bought?.length ?? 0) > 0);
  const cost = estimateBuildCost({ filament: totals?.filament, bought, purchases, bomChoices, stock: onHand?.items });
  const printed = bill?.printed.filter((r) => r.count > 0) ?? [];

  return (
    <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto" data-testid="bom">
      <BoughtParts {...tab} />

      {error && (
        <div role="alert" className="border-destructive/40 border-b bg-destructive/10 px-3 py-2 text-destructive text-meta">
          The bill of materials could not be worked out: {error}
        </div>
      )}
      {bill === undefined && !error && (
        <p className="border-border/70 border-b px-3 py-2 text-meta text-muted-foreground" aria-live="polite">
          Reading the part…
        </p>
      )}
      {bill && (
        <>
          <Heading>
            Printed parts
            {printed.length > 0 && (
              <span className="ml-1.5 font-mono text-dim">
                {printed.filter((r) => isPrinted(r.name)).length}/{printed.length}
              </span>
            )}
          </Heading>
          {bill.printed.length === 0 && <Note>Nothing to print: no pieces of this part are printed.</Note>}
          {bill.printed.map((row, i) => (
            <PrintedPart key={row.setting ?? i} row={row} done={isPrinted(row.name)} hovered={samePart(hovered, { kind: "printed", name: row.name })} onHover={(on) => setHoveredPart(sessionId, on ? { kind: "printed", name: row.name } : null)} onToggle={() => toggle(row.name)} onFocus={() => focusPart(sessionId, { kind: "printed", name: row.name })} />
          ))}
          {bill.uncounted.map((said) => (
            <p key={said} className="border-border/70 border-b px-3 py-2 text-meta text-warning" data-testid="bom-uncounted">
              {said}.
            </p>
          ))}

          <Heading>Filament</Heading>
          {totals ? (
            <>
              {totals.filament.map((f) => (
                <Row key={`${f.material} ${f.color}`} testid="bom-filament">
                  <Swatches colors={[f.color]} />
                  <span className="min-w-0 flex-1 truncate text-body text-foreground">
                    {f.material}
                    <span className="ml-2 font-mono text-dim text-meta">{f.color ?? "no color set"}</span>
                  </span>
                  <span className="shrink-0 font-mono text-foreground text-meta">{grams(f.grams)}</span>
                </Row>
              ))}
              {totals.filament.length > 1 && (
                <Row testid="bom-filament-total">
                  <span className="flex-1 text-body text-foreground">Total</span>
                  <span className="shrink-0 font-mono text-foreground text-meta">{grams(totals.grams)}</span>
                </Row>
              )}
              <Note>
                Sliced with {slices!.slicer}, {printTime(totals.seconds)} of printing{slices!.plates.length > 1 ? ` on ${slices!.plates.length} plates` : ""}, the purge between filaments and the prime tower counted.
              </Note>
            </>
          ) : job.unavailable ? (
            <Note>Not sliced: {job.unavailable}</Note>
          ) : (
            <div className="flex items-center gap-2 border-border/70 border-b px-3 py-2" data-testid="bom-unsliced">
              <p className="min-w-0 flex-1 text-dim text-meta">How much it takes shows once every plate is sliced.</p>
              <Button size="xs" variant="outline" disabled={job.slicing || !slices} onClick={() => job.slice()}>
                {job.slicing ? "Slicing…" : "Slice it"}
              </Button>
            </div>
          )}

          {(cost.hasFilament || cost.hasHardware) && (
            <>
              <Heading>Estimated cost</Heading>
              <Row testid="bom-cost">
                <span className="min-w-0 flex-1 text-body text-foreground">
                  {cost.hasToBuyHardware ? "To spend" : "In all"}
                  <span className="block text-dim text-meta">{[cost.hasHardware && `${formatUsd(cost.totalUsd)} in all`, cost.hasFilament && `${formatUsd(cost.filamentUsd)} of filament`, cost.unpricedCount > 0 && `${cost.unpricedCount} without a price`].filter(Boolean).join(", ")}</span>
                </span>
                <span className="shrink-0 font-mono text-body text-foreground">~{formatUsd(cost.hasToBuyHardware ? cost.toSpendUsd : cost.totalUsd)}</span>
              </Row>
            </>
          )}
        </>
      )}
    </div>
  );
}

/** A piece to print: ticked once it is printed, shown on the part by its name. */
function PrintedPart({ row, done, hovered, onHover, onToggle, onFocus }: { row: Bill["printed"][number]; done: boolean; hovered: boolean; onHover: (on: boolean) => void; onToggle: () => void; onFocus: () => void }) {
  return (
    <div onMouseEnter={() => onHover(true)} onMouseLeave={() => onHover(false)} className={cn(hovered && "bg-select/15")}>
      <Row testid="bom-printed">
        <button
          type="button"
          role="checkbox"
          aria-checked={done}
          aria-label={`Mark ${row.name} printed`}
          title={done ? `${row.name} is printed: click to unmark it` : `Mark ${row.name} as printed`}
          onClick={onToggle}
          className={cn("inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded border transition-colors", done ? "border-success bg-success/15 text-success" : "border-border-strong bg-background text-transparent hover:border-primary")}
        >
          <CheckIcon className="size-3" />
        </button>
        <Swatches colors={row.colors} faint={row.count === 0} />
        <button type="button" onClick={onFocus} className={cn("min-w-0 flex-1 cursor-pointer truncate rounded-sm text-left text-body hover:text-primary", row.count === 0 ? "text-dim" : done ? "text-muted-foreground line-through decoration-border-strong" : "text-foreground")} title={`Show ${row.name} on the part`}>
          {row.name}
          {row.count > 1 && <span className="ml-1.5 font-mono text-meta text-muted-foreground">×{row.count}</span>}
          {row.count === 0 && <span className="ml-1.5 text-meta">left off</span>}
        </button>
        <span className="shrink-0 font-mono text-dim text-meta">{row.size.map((x) => fmt(x, 1)).join(" × ")} mm</span>
      </Row>
    </div>
  );
}

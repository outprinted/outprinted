import { ChevronRightIcon, CircleCheckIcon, Maximize2Icon, SparklesIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "@platform/ui/button.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@platform/ui/collapsible.tsx";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@platform/ui/dialog.tsx";
import { cn } from "@platform/ui/utils.ts";
import { amiss, explainAsked, figures, holdsAt, holdsSaid, valueAt, within, withUnit } from "../../../cad/study/reading";
import type { DeclaredStudy, StudyValue } from "../../../cad/study/types";
import { Chart } from "./Chart";
import { InputSlider } from "./InputSlider";
import { keyOf, piecesOf } from "./pieces";

/** The chart's line for a value of no one piece: the ink of the page, which no piece is colored in. */
const WHOLE = "var(--text)";

/** What it says about its limit, "at most 25 MPa, PETG across its layers"; the words left out where the program gave none. */
const limitSaid = ({ limit, unit }: StudyValue) => limit && `at ${limit.side === "max" ? "most" : "least"} ${withUnit(figures(limit.value), unit)}${limit.label === "Limit" ? "" : ` · ${limit.label}`}`;

interface Props {
  study: DeclaredStudy;
  /** The value the chart draws. */
  value: StudyValue;
  x: number;
  onX: (x: number) => void;
  onValue: (key: string) => void;
  /** The piece lit up, here and on the stage. */
  lit: string | null;
  onLit: (piece: string | null) => void;
  ask: (words: string) => void;
  phone: boolean;
}

export function StudyPanel({ study, value, x, onX, onValue, lit, onLit, ask, phone }: Props) {
  const [large, setLarge] = useState(false);
  const { at, values } = study;
  const holds = holdsAt(study, x);
  const verdict = holdsSaid(study, holds);
  const pieces = piecesOf(study);
  const colorOf = (v: StudyValue) => pieces.find((p) => p.key === keyOf(v))?.color;
  const head = values.find((v) => v.headline) ?? values[0]!;
  const now = valueAt(at, head.values, x);
  const good = within(head, now);
  const chart = (height: number) => <Chart study={study} value={value} x={x} onX={onX} color={colorOf(value) ?? WHOLE} height={height} />;
  const slider = <InputSlider study={study} x={x} onX={onX} holds={holds.span} />;
  const title = (
    <div className="flex min-w-0 items-center gap-1.5">
      <span aria-hidden className="h-0.5 w-3.5 shrink-0 rounded-full" style={{ background: colorOf(value) ?? WHOLE }} />
      <span className="truncate font-medium">
        {value.label}
        {value.unit && <span className="font-normal text-muted-foreground"> ({value.unit})</span>}
      </span>
    </div>
  );

  // What is passed at this input: the value on show, or one of the others, which its row says.
  const past = good === false ? `${amiss(head)} its limit` : holds.now === false ? "Past a limit" : null;
  const question = study.about && <p className="text-muted-foreground">{study.about}</p>;
  const explain = (
    <button type="button" onClick={() => ask(explainAsked(study, x))} className="inline-flex cursor-pointer items-center gap-1.5 self-start rounded-md bg-primary/15 px-2.5 py-1 font-medium text-primary transition-colors hover:bg-primary/25 pointer-coarse:py-2">
      <SparklesIcon className="size-3.5" />
      Explain this result
    </button>
  );
  const number = (
    <div>
      <div className="text-meta text-muted-foreground">{head.label}</div>
      <div className={cn("font-semibold tracking-tight", phone ? "text-2xl" : "text-[30px] leading-9")}>
        {now === null ? "No value" : figures(now)}
        {/* A degree or a percent sign is part of the number, as withUnit has it: small and apart it reads as a speck. */}
        {now !== null && head.unit && (withUnit("", head.unit) === head.unit ? head.unit : <span className="ml-1 font-medium text-foreground/80 text-title tracking-normal">{head.unit}</span>)}
      </div>
    </div>
  );
  const state = (past || good) && (
    <span className={cn("inline-flex items-center gap-1 font-medium text-meta", past ? "text-destructive" : "text-success")}>
      {past ? <TriangleAlertIcon className="size-3.5" /> : <CircleCheckIcon className="size-3.5" />}
      {past ?? "Within its limit"}
    </span>
  );
  const holding = verdict && (
    <div className="font-medium" data-testid="study-holds">
      {verdict.line}
    </div>
  );
  const result = (
    <div data-testid="study-result" className={cn("rounded-lg px-3 py-2.5", past ? "bg-destructive/12" : holds.now ? "bg-success/12" : "bg-surface-2", phone && "flex items-end justify-between gap-3 py-2")}>
      {phone ? (
        <>
          {number}
          <div className="flex flex-col items-end gap-0.5 text-right">
            {state}
            {holding}
            {/* Which value it is, where it is not the one said beside it. */}
            {verdict?.why && [holds.by.from, holds.by.to].some((v) => v && v !== head) && <div className="text-meta text-muted-foreground">{verdict.why}</div>}
          </div>
        </>
      ) : (
        <>
          <div className="flex flex-wrap items-end justify-between gap-x-3">
            {number}
            <div className="pb-1.5">{state}</div>
          </div>
          {verdict && (
            <div className="mt-1.5 border-foreground/10 border-t pt-1.5">
              {holding}
              {verdict.why && <div className="text-meta text-muted-foreground">{verdict.why}</div>}
            </div>
          )}
        </>
      )}
    </div>
  );

  // The slider right under the number it moves, then the chart and every value: what answers it is in sight as it is dragged. What is read once comes after.
  return (
    <>
      <div className={cn("flex flex-col gap-2.5 px-4", phone ? "pt-2.5 pb-2" : "pt-4 pb-3")}>
        {!phone && (
          <div>
            <h2 className="mb-0.5 font-semibold text-title">{study.name}</h2>
            {question}
          </div>
        )}
        {result}
        {slider}
      </div>

      <div className="flex flex-col gap-1 px-4 pb-3">
        <div className="flex items-center justify-between gap-2">
          {title}
          {!phone && (
            <Button size="icon-sm" variant="ghost" onClick={() => setLarge(true)} aria-label="Enlarge" title="See the chart large">
              <Maximize2Icon />
            </Button>
          )}
        </div>
        {chart(phone ? 146 : 176)}
      </div>

      <ul className="flex flex-col px-2 pb-2" aria-label="What the study works out">
        {values.map((v) => {
          const is = valueAt(at, v.values, x);
          const over = within(v, is) === false;
          const piece = keyOf(v) ?? null;
          return (
            <li key={v.key}>
              <button
                type="button"
                aria-pressed={v.key === value.key}
                onClick={() => onValue(v.key)}
                onPointerEnter={() => onLit(piece)}
                onPointerLeave={() => onLit(null)}
                onFocus={() => onLit(piece)}
                onBlur={() => onLit(null)}
                className={cn("flex w-full cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 text-left transition-colors", v.key === value.key ? "bg-surface-3" : lit && lit === piece ? "bg-surface-2" : "hover:bg-surface-2")}
              >
                <span aria-hidden className={cn("mt-1.5 size-2.5 shrink-0 rounded-full", !colorOf(v) && "border-2 border-dim")} style={{ background: colorOf(v) }} />
                <span className="min-w-0 flex-1">
                  <span className="flex items-baseline justify-between gap-2">
                    <span className="text-foreground/90">{v.label}</span>
                    <span className={cn("inline-flex shrink-0 items-center gap-1 font-medium tabular-nums", over && "text-destructive")}>
                      {over && <TriangleAlertIcon aria-label={`${amiss(v)} its limit`} className="size-3.5" />}
                      {is === null ? "–" : withUnit(figures(is), v.unit)}
                    </span>
                  </span>
                  {(v.limit || v.part) && <span className="block text-dim text-meta">{limitSaid(v) ?? v.part}</span>}
                </span>
              </button>
            </li>
          );
        })}
      </ul>

      <div className="flex flex-col gap-2.5 px-4 pb-3">
        {explain}
        {phone && question}
      </div>
      <Details study={study} />
      <p className="mt-auto border-border border-t px-4 py-2.5 text-dim text-meta">An estimate by the program's own formulas, not a test. Try a real part before you rely on it.</p>

      <Dialog open={large} onOpenChange={setLarge}>
        <DialogContent className="top-[10vh] flex max-h-[80vh] max-w-4xl flex-col gap-4 overflow-y-auto p-5" aria-describedby={undefined}>
          <DialogTitle className="pr-10 font-semibold text-title">{study.name}</DialogTitle>
          <DialogClose />
          <div className="flex flex-col gap-1 [--surface:var(--surface-2)]">
            {title}
            {chart(Math.min(420, Math.round(0.48 * window.innerHeight)))}
          </div>
          {slider}
          <Numbers study={study} />
        </DialogContent>
      </Dialog>
    </>
  );
}

const ROW = "flex w-full cursor-pointer items-center justify-between py-2.5 font-medium";

/** What the study leaves out, where its formulas come from, and what each value is about. */
function Details({ study }: { study: DeclaredStudy }) {
  const [open, setOpen] = useState(false);
  const lists = ([["What it assumes", study.assumes], ["Where it comes from", study.sources]] as const).filter(([, said]) => said.length);
  if (!lists.length) return null;
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="border-border border-t px-4">
      <CollapsibleTrigger className={ROW}>
        Details
        <ChevronRightIcon className={cn("size-4 text-muted-foreground transition-transform", open && "rotate-90")} />
      </CollapsibleTrigger>
      <CollapsibleContent className="flex flex-col gap-3 pb-3">
        {lists.map(([title, said]) => (
          <section key={title}>
            <h3 className="font-medium text-meta text-muted-foreground">{title}</h3>
            <ul className="mt-1 flex list-disc flex-col gap-1 pl-4 text-foreground/90 marker:text-dim">
              {said.map((s) => (
                <li key={s} className="break-words">
                  {s}
                </li>
              ))}
            </ul>
          </section>
        ))}
      </CollapsibleContent>
    </Collapsible>
  );
}

/** Every value at eleven places along the input, as numbers: the chart for who reads a table better. */
function Numbers({ study: { at, values, input } }: { study: DeclaredStudy }) {
  const [open, setOpen] = useState(false);
  const rows = Array.from({ length: 11 }, (_, i) => at[0]! + ((at.at(-1)! - at[0]!) * i) / 10);
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="border-border border-t">
      <CollapsibleTrigger className={ROW}>
        The numbers
        <ChevronRightIcon className={cn("size-4 text-muted-foreground transition-transform", open && "rotate-90")} />
      </CollapsibleTrigger>
      <CollapsibleContent className="overflow-x-auto">
        <table className="w-full text-right tabular-nums">
          <thead className="text-meta text-muted-foreground">
            <tr>
              {[{ label: input.label, unit: input.unit }, ...values].map((v, i) => (
                <th key={i} scope="col" className="py-1 pl-4 font-medium first:pl-0 first:text-left">
                  {v.label}
                  {v.unit && ` (${v.unit})`}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((x) => (
              <tr key={x} className="border-border border-t">
                <th scope="row" className="py-1 text-left font-normal">
                  {figures(x)}
                </th>
                {values.map((v) => {
                  const now = valueAt(at, v.values, x);
                  return (
                    <td key={v.key} className={cn("py-1 pl-4", within(v, now) === false && "text-destructive")}>
                      {now === null ? "–" : figures(now)}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </CollapsibleContent>
    </Collapsible>
  );
}

import { ChevronRightIcon, CircleCheckIcon, Maximize2Icon, SparklesIcon, TriangleAlertIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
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

/** What it says about its limit, "Limit ≤ 25 MPa · PETG across its layers"; the words left out where the program gave none. */
const limitSaid = ({ limit, unit }: StudyValue) => limit && `Limit ${limit.side === "max" ? "≤" : "≥"} ${withUnit(figures(limit.value), unit)}${limit.label === "Limit" ? "" : ` · ${limit.label}`}`;

interface Props {
  study: DeclaredStudy;
  /** The value the chart draws and the hero card reports. */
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
  const [moreBelow, setMoreBelow] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  // Suppress synthetic pointerenter/pointerleave/focus fired by vertical layout shifts right after
  // clicking a metric row or alert pill; only re-arm hover once the pointer actually moves > 2 px.
  const suppressAt = useRef<{ x: number; y: number } | null>(null);
  const isSuppressedAt = (x: number, y: number) => {
    const at = suppressAt.current;
    return !!at && Math.hypot(x - at.x, y - at.y) <= 2;
  };
  const checkScroll = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    setMoreBelow(el.scrollHeight - el.scrollTop - el.clientHeight > 6);
  }, []);
  useEffect(() => {
    checkScroll();
    const seen = new ResizeObserver(checkScroll);
    if (scroller.current) seen.observe(scroller.current);
    if (body.current) seen.observe(body.current);
    return () => seen.disconnect();
  }, [checkScroll, study.id]);

  const { at, values } = study;
  const holds = holdsAt(study, x);
  const verdict = holdsSaid(study, holds);
  const pieces = piecesOf(study);
  const colorOf = (v: StudyValue) => pieces.find((p) => p.key === keyOf(v))?.color;
  const now = valueAt(at, value.values, x);
  const good = within(value, now);
  // Other metrics currently past their own limit, surfaced as clickable pills so the selected metric's status stays truthful.
  const failing = values.flatMap((v) => {
    if (v.key === value.key) return [];
    const current = valueAt(at, v.values, x);
    return within(v, current) === false && current !== null ? [{ value: v, now: current }] : [];
  });
  const chart = (height: number) => <Chart study={study} value={value} x={x} onX={onX} color={colorOf(value) ?? WHOLE} height={height} />;
  const slider = <InputSlider study={study} x={x} onX={onX} holds={holds} />;
  const unitLabel = value.unit ? withUnit("", value.unit).trim() : "";
  const title = (
    <div className="flex min-w-0 items-center gap-1.5">
      <span aria-hidden className="h-0.5 w-3.5 shrink-0 rounded-full" style={{ background: colorOf(value) ?? WHOLE }} />
      <span className="truncate font-medium">
        {value.label}
        {unitLabel && <span className="font-normal text-muted-foreground"> ({unitLabel})</span>}
      </span>
    </div>
  );

  const ownPast = good === false ? `${amiss(value)} its limit` : null;
  const question = study.about && (
    <p title={study.about} className="line-clamp-2 text-meta text-muted-foreground leading-4">
      {study.about}
    </p>
  );
  const explain = (
    <button type="button" onClick={() => ask(explainAsked(study, x))} className="inline-flex cursor-pointer items-center gap-1.5 self-start rounded-md bg-primary/15 px-2.5 py-1 font-medium text-meta text-primary transition-colors hover:bg-primary/25 pointer-coarse:py-2">
      <SparklesIcon className="size-3.5" />
      Explain this result
    </button>
  );
  const unitSuffix = value.unit ? withUnit("", value.unit) : "";
  const number = (
    <div>
      <div className="text-meta text-muted-foreground leading-4">{value.label}</div>
      <div className={cn("font-semibold tracking-tight tabular-nums", phone ? "text-2xl" : "text-[26px] leading-7")}>
        {now === null ? "No value" : figures(now)}
        {/* Tight units (°, %, ×, :1) join directly onto the number; word units get breathing room. */}
        {now !== null && unitSuffix && (!unitSuffix.startsWith(" ") ? unitSuffix : <span className="ml-1.5 font-medium text-[15px] text-foreground/80 tracking-normal">{unitSuffix.trimStart()}</span>)}
      </div>
    </div>
  );
  const state = (ownPast || good) && (
    <span className={cn("inline-flex shrink-0 items-center gap-1 font-medium text-meta", ownPast ? "text-destructive" : "text-success")}>
      {ownPast ? <TriangleAlertIcon className="size-3.5" /> : <CircleCheckIcon className="size-3.5" />}
      {ownPast ?? "Within its limit"}
    </span>
  );
  const otherFailures = failing.length > 0 && (
    <div className="mt-1 flex flex-col gap-1">
      {failing.map(({ value: f, now: fNow }) => (
        <button
          key={f.key}
          type="button"
          onClick={(e) => {
            suppressAt.current = { x: e.clientX, y: e.clientY };
            onLit(null);
            onValue(f.key);
          }}
          className="inline-flex w-full cursor-pointer items-center justify-between gap-1.5 rounded-md border border-destructive/35 bg-destructive/12 px-2 py-0.5 text-left font-medium text-destructive text-meta transition-colors hover:bg-destructive/20"
        >
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <TriangleAlertIcon className="size-3.5 shrink-0" />
            <span className="truncate">{f.label} past limit</span>
            <span className="shrink-0 tabular-nums">({withUnit(figures(fNow), f.unit)})</span>
          </span>
          <ChevronRightIcon className="size-3.5 shrink-0 opacity-75" />
        </button>
      ))}
    </div>
  );
  const holding = verdict && (
    <div className="font-medium leading-snug" data-testid="study-holds">
      {verdict.line}
    </div>
  );
  const resultTone = ownPast ? "bg-destructive/12" : failing.length ? "bg-surface-2 ring-1 ring-inset ring-destructive/40" : holds.now ? "bg-success/12" : "bg-surface-2";
  const result = (
    <div data-testid="study-result" className={cn("rounded-lg px-2.5 py-1.5", resultTone)}>
      {phone ? (
        <>
          <div className="flex items-end justify-between gap-3">
            {number}
            <div className="flex flex-col items-end gap-0.5 text-right">
              {state}
              {holding}
              {/* Which value it is, where it is not the one said beside it. */}
              {verdict?.why && [holds.by.from, holds.by.to].some((v) => v && v !== value) && <div className="text-meta text-muted-foreground">{verdict.why}</div>}
            </div>
          </div>
          {otherFailures}
        </>
      ) : (
        <>
          <div className="flex flex-wrap items-end justify-between gap-x-2 gap-y-0.5">
            {number}
            <div className="pb-0.5">{state}</div>
          </div>
          {otherFailures}
          {verdict && (
            <div className="mt-1 border-foreground/10 border-t pt-1">
              {holding}
              {verdict.why && <div className="text-meta text-muted-foreground leading-4">{verdict.why}</div>}
            </div>
          )}
        </>
      )}
    </div>
  );

  // The slider right under the number it moves, then the chart and every value: what answers it is in sight as it is dragged. What is read once comes after.
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div ref={scroller} onScroll={checkScroll} className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        <div ref={body} className="flex min-h-full shrink-0 flex-col">
          <div className={cn("flex flex-col gap-1.5 px-3.5", phone ? "pt-2 pb-1.5" : "pt-2 pb-1")}>
            {!phone && (
              <div>
                <h2 className="mb-0.5 font-semibold text-[15px] leading-5">{study.name}</h2>
                {question}
              </div>
            )}
            {result}
            {slider}
          </div>

          <div className="flex flex-col gap-0.5 px-3.5 pb-1">
            <div className="flex items-center justify-between gap-2">
              {title}
              {!phone && (
                <Button size="icon-sm" variant="ghost" className="size-6" onClick={() => setLarge(true)} aria-label="Enlarge" title="See the chart large">
                  <Maximize2Icon className="size-3.5" />
                </Button>
              )}
            </div>
            {chart(phone ? 132 : 130)}
          </div>

          <ul className="flex flex-col gap-0.5 px-2 pb-1.5" aria-label="What the study works out">
            {values.map((v) => {
              const is = valueAt(at, v.values, x);
              const over = within(v, is) === false;
              const piece = keyOf(v) ?? null;
              const sub = limitSaid(v) ?? v.part;
              return (
                <li key={v.key}>
                  <button
                    type="button"
                    aria-pressed={v.key === value.key}
                    onClick={(e) => {
                      suppressAt.current = { x: e.clientX, y: e.clientY };
                      onLit(null);
                      onValue(v.key);
                    }}
                    onPointerEnter={(e) => {
                      if (isSuppressedAt(e.clientX, e.clientY)) return;
                      suppressAt.current = null;
                      onLit(piece);
                    }}
                    onPointerMove={(e) => {
                      if (isSuppressedAt(e.clientX, e.clientY)) return;
                      suppressAt.current = null;
                      onLit(piece);
                    }}
                    onPointerLeave={(e) => {
                      if (isSuppressedAt(e.clientX, e.clientY)) return;
                      suppressAt.current = null;
                      onLit(null);
                    }}
                    onFocus={(e) => {
                      if (!suppressAt.current && e.currentTarget.matches(":focus-visible")) onLit(piece);
                    }}
                    onBlur={() => onLit(null)}
                    className={cn("flex w-full cursor-pointer items-start gap-2 rounded-md px-2 py-1 text-left transition-colors", v.key === value.key ? "bg-surface-3" : lit && lit === piece ? "bg-surface-2" : "hover:bg-surface-2")}
                  >
                    <span aria-hidden className={cn("mt-1.5 size-2 shrink-0 rounded-full", !colorOf(v) && "border-2 border-dim")} style={{ background: colorOf(v) }} />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-baseline justify-between gap-2">
                        <span className="truncate text-foreground/90">{v.label}</span>
                        <span className={cn("inline-flex shrink-0 items-center gap-1 font-medium tabular-nums", over && "text-destructive")}>
                          {over && <TriangleAlertIcon aria-label={`${amiss(v)} its limit`} className="size-3.5" />}
                          {is === null ? "–" : withUnit(figures(is), v.unit)}
                        </span>
                      </span>
                      {sub && (
                        <span title={sub} className="block truncate text-dim text-meta leading-4">
                          {sub}
                        </span>
                      )}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>

          <div className="flex flex-col gap-2 px-3.5 pb-1.5">
            {explain}
            {phone && question}
          </div>
          <Details study={study} />
          <p className="mt-auto border-border border-t px-3.5 py-1.5 text-[11px] text-dim leading-tight">Formula estimate, not a physical test. Verify on a real print before relying on it.</p>
        </div>
      </div>
      {moreBelow && <div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-7 bg-gradient-to-t from-surface via-surface/80 to-transparent" />}

      <Dialog open={large} onOpenChange={setLarge}>
        <DialogContent className="top-[7.5vh] flex max-h-[85vh] max-w-4xl flex-col gap-3 overflow-y-auto p-5" aria-describedby={undefined}>
          <DialogTitle className="pr-10 font-semibold text-title">{study.name}</DialogTitle>
          <DialogClose />
          <div className="flex flex-col gap-1 [--surface:var(--surface-2)]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              {title}
              {state}
            </div>
            {otherFailures}
            {chart(Math.min(360, Math.round(0.38 * window.innerHeight)))}
          </div>
          {slider}
          <Numbers study={study} />
          <Details study={study} inset />
        </DialogContent>
      </Dialog>
    </div>
  );
}

const ROW = "flex w-full cursor-pointer items-center justify-between py-1.5 font-medium";

/** What the study leaves out, where its formulas come from, and what each value is about. */
function Details({ study, inset = false }: { study: DeclaredStudy; inset?: boolean }) {
  const [open, setOpen] = useState(false);
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open && inset) requestAnimationFrame(() => content.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }));
  }, [open, inset]);
  const lists = ([["What it assumes", study.assumes], ["Where it comes from", study.sources]] as const).filter(([, said]) => said.length);
  if (!lists.length) return null;
  return (
    <Collapsible open={open} onOpenChange={setOpen} className={cn("border-border border-t", !inset && "px-3.5")}>
      <CollapsibleTrigger className={ROW}>
        Details
        <ChevronRightIcon className={cn("size-4 text-muted-foreground transition-transform", open && "rotate-90")} />
      </CollapsibleTrigger>
      <CollapsibleContent ref={content} className="flex flex-col gap-3 pb-3">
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
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open) requestAnimationFrame(() => content.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }));
  }, [open]);
  const rows = Array.from({ length: 11 }, (_, i) => at[0]! + ((at.at(-1)! - at[0]!) * i) / 10);
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="border-border border-t">
      <CollapsibleTrigger className={ROW}>
        The numbers
        <ChevronRightIcon className={cn("size-4 text-muted-foreground transition-transform", open && "rotate-90")} />
      </CollapsibleTrigger>
      <CollapsibleContent ref={content} className="overflow-x-auto pb-1">
        <table className="w-full text-right tabular-nums">
          <thead className="text-meta text-muted-foreground">
            <tr>
              {[{ label: input.label, unit: input.unit }, ...values].map((v, i) => (
                <th key={i} scope="col" className="py-1 pl-4 font-medium first:pl-0 first:text-left">
                  {v.label}
                  {v.unit && ` (${withUnit("", v.unit).trim()})`}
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

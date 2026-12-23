import { SlidersHorizontalIcon, TriangleAlertIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Spinner } from "@platform/ui/spinner.tsx";
import { cn } from "@platform/ui/utils.ts";
import { plural } from "@platform/shared/fmt.ts";
import type { Bill } from "../../../cad/print/bill";
import type { PrintPlan } from "../../../cad/print/file";
import type { PrintPiece } from "../../../cad/print/jobs";
import { COUNTS, pieceSlug } from "../../../cad/print/settings";
import { printTime } from "../../../cad/print/shared";
import type { PanelEdits } from "../../state/panel";
import { checksOf, worstOf } from "./checks";
import type { PlateState, PrintJob } from "./job";
import { Part, Swatches } from "./Part";
import { choose, useChosen } from "./shown";

/**
 * The plates the print goes on, one of them chosen, here or on the stage,
 * and the pieces on it: how many of each, the plate each goes on, and the
 * way to settings of its own.
 */

/** The most pieces listed before the rest are asked for: past them the printer and the settings are too far down. */
const LISTED = 8;

/** What a plate's card says of its slice. */
function stateSaid(state: PlateState): { said: string; tone: string } {
  if (!state) return { said: "Not sliced", tone: "text-dim" };
  if ("sliced" in state) return { said: printTime(state.sliced.seconds), tone: "text-foreground" };
  if ("slicing" in state) return { said: "Slicing…", tone: "text-muted-foreground" };
  return { said: "refused" in state ? "Refused" : "Not finished", tone: "text-destructive" };
}

export function PlateList({ job, plan, plate, bill, report, edits, busy }: { job: PrintJob; plan: PrintPlan; plate: number; bill: Bill | null | undefined; report: unknown; edits: PanelEdits; busy: boolean }) {
  const { sessionId } = job;
  const chosen = useChosen(sessionId);
  const [every, setEvery] = useState(false);
  const several = plan.plates.length > 1;
  const pieces = plan.pieces.filter((p) => p.plates.includes(plate));
  const rowOf = (key: string) => bill?.printed.find((r) => r.setting && pieceSlug(r.setting) === key);
  const left = bill?.printed.filter((r) => r.count === 0) ?? [];
  const listed = every ? pieces : pieces.slice(0, LISTED);
  const named = new Set(plan.pieces.flatMap((p) => p.names));
  /** Pieces nothing is set of by itself, their names without a letter or digit to go by. */
  const unnamed = (plan.plates[plate]?.pieces ?? []).filter((name) => !named.has(name));
  return (
    <Part title={several ? "Plates" : "Plate"} testid="print-plates" aside={<span className="text-dim text-meta">{several ? `${plan.plates.length} plates` : plural(plan.plates[0]?.pieces.length ?? 0, "piece")}</span>}>
      {several && (
        <div role="radiogroup" aria-label="Plate" className="mb-2 grid grid-cols-[repeat(auto-fill,minmax(96px,1fr))] gap-1.5">
          {plan.plates.map((p, i) => {
            const state = job.at(i);
            const { said, tone } = plan.own ? { said: plural(p.pieces.length, "piece"), tone: "text-muted-foreground" } : stateSaid(state);
            const worst = worstOf(checksOf(report, plan, job.said, i));
            const mine = i === plate;
            return (
              <button
                key={i}
                type="button"
                role="radio"
                aria-checked={mine}
                aria-label={`Plate ${i + 1}: ${plan.own ? said : `${plural(p.pieces.length, "piece")}, ${said}`}`}
                title={p.pieces.join(", ")}
                data-testid="print-plate-card"
                onClick={() => choose(sessionId, { plate: i, piece: undefined, scope: "print", ...(chosen.stage === "model" ? { stage: "plates" as const } : {}) })}
                className={cn("relative cursor-pointer overflow-hidden rounded-md border bg-surface-2 text-left transition-colors", mine ? "border-primary ring-1 ring-primary" : "border-border hover:border-border-strong")}
              >
                {p.picture ? <img src={p.picture} alt="" className={cn("aspect-[4/3] w-full bg-background object-cover", !mine && "opacity-70")} /> : <span className="block aspect-[4/3] w-full bg-background" />}
                <span className="absolute top-1 left-1.5 font-semibold text-foreground text-meta tabular-nums [text-shadow:0_0_4px_#000]">{i + 1}</span>
                {worst && <TriangleAlertIcon role="img" aria-label={worst === "failed" ? "It will not print well" : "Something to check"} className={cn("absolute top-1.5 right-1.5 size-3.5 drop-shadow", worst === "failed" ? "text-destructive" : "text-warning")} />}
                <span className={cn("flex h-6 items-center gap-1 truncate px-1.5 text-[11px] tabular-nums", tone, !job.current && "opacity-50")}>
                  {state && "slicing" in state && <Spinner className="size-3" />}
                  {said}
                </span>
              </button>
            );
          })}
        </div>
      )}
      <ul className="-mx-3">
        {listed.map((p) => {
          const row = rowOf(p.key);
          const on = plan.plates[plate]!.pieces.filter((name) => p.names.includes(name)).length;
          return <PieceRow key={p.key} job={job} plan={plan} piece={p} colors={row?.colors ?? []} count={row?.count ?? on} here={on} setting={row?.setting} edits={edits} busy={busy} mine={chosen.piece === p.key} own={chosen.piece === p.key && chosen.scope === "piece"} />;
        })}
        {every || pieces.length <= LISTED ? (
          unnamed.map((name) => (
            <li key={name} className="flex h-8 items-center px-3 text-body text-foreground">
              {name}
            </li>
          ))
        ) : (
          <li className="px-3 pt-0.5">
            <button type="button" onClick={() => setEvery(true)} className="cursor-pointer text-meta text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">
              Show {pieces.length - LISTED + unnamed.length} more
            </button>
          </li>
        )}
        {left.map((r) => (
          <li key={r.setting ?? r.name} className="flex min-h-9 items-center gap-2 px-3" data-testid="print-left-off">
            <Swatches colors={r.colors} faint />
            <span className="min-w-0 flex-1 truncate text-body text-dim">
              {r.name} <span className="text-meta">left off</span>
            </span>
            {r.setting && <Count piece={r.name} setting={r.setting} count={0} edits={edits} busy={busy} />}
          </li>
        ))}
      </ul>
    </Part>
  );
}

function PieceRow({ job, plan, piece, colors, count, here, setting, edits, busy, mine, own }: { job: PrintJob; plan: PrintPlan; piece: PrintPiece; colors: ReadonlyArray<string | null>; count: number; here: number; setting: string | undefined; edits: PanelEdits; busy: boolean; mine: boolean; own: boolean }) {
  const { sessionId, choices, change } = job;
  const set = choices.pieces?.[piece.key];
  const changed = Object.keys(set?.changed ?? {}).length;
  /** The one piece there is goes on the one plate, and is set as the whole print is. */
  const alone = plan.pieces.length === 1 && plan.plates.length === 1;
  return (
    <li data-testid="print-piece" data-key={piece.key} className={cn("flex min-h-9 items-center gap-2 px-3", mine && "bg-select/15")}>
      <Swatches colors={colors} />
      <button type="button" aria-pressed={mine} onClick={() => choose(sessionId, mine ? { piece: undefined, scope: "print" } : { piece: piece.key })} title={mine ? piece.name : `Show ${piece.name} on its plate`} className="min-w-0 flex-1 cursor-pointer truncate text-left text-body text-foreground hover:text-primary">
        {piece.name}
        {here !== count && <span className="ml-1.5 text-dim text-meta">{here} here</span>}
      </button>
      {setting && <Count piece={piece.name} setting={setting} count={count} edits={edits} busy={busy} />}
      {!plan.own && (!alone || set?.plate !== undefined) && (
        <select
          aria-label={`Plate of ${piece.name}`}
          title={set?.plate ? `You put ${piece.name} on plate ${set.plate}` : `The plate ${piece.name} goes on`}
          value={set?.plate ?? ""}
          onChange={(e) => change({ pieces: { [piece.key]: { plate: e.target.value ? Number(e.target.value) : null } } })}
          className={cn("h-6 shrink-0 cursor-pointer rounded-md border bg-background px-1 text-meta outline-none pointer-coarse:h-9", set?.plate ? "border-primary/60 text-primary" : "border-border text-muted-foreground")}
        >
          <option value="">Auto</option>
          {Array.from({ length: Math.max(plan.plates.length + 1, set?.plate ?? 0) }, (_, i) => (
            <option key={i} value={i + 1}>
              {i < plan.plates.length ? `Plate ${i + 1}` : "New plate"}
            </option>
          ))}
        </select>
      )}
      {!plan.own && (!alone || changed > 0) && (
        <button
          type="button"
          aria-pressed={own}
          aria-label={`Settings of ${piece.name}`}
          title={changed ? `${plural(changed, "setting")} of its own` : `Set ${piece.name} apart from the rest of the print`}
          onClick={() => choose(sessionId, own ? { scope: "print" } : { piece: piece.key, scope: "piece" })}
          className={cn("inline-flex h-6 min-w-6 shrink-0 cursor-pointer items-center justify-center gap-1 rounded-md px-1 text-meta tabular-nums hover:bg-surface-3 pointer-coarse:size-9", changed ? "text-primary" : "text-dim hover:text-foreground", own && "bg-surface-3")}
        >
          <SlidersHorizontalIcon className="size-3.5" />
          {changed > 0 && changed}
        </button>
      )}
    </li>
  );
}

/** How long a count box rests before what is typed or stepped in it goes: a run of keys or arrow clicks is one version. */
const COUNT_REST_MS = 600;

/**
 * How many of a piece to print, typed or stepped, 0 to leave it off: the
 * program's count of it (the panel's `count`), one version a change, Undo
 * taking it back. It shows the count as it goes, until the bill has it.
 */
function Count({ piece, setting, count, edits, busy }: { piece: string; setting: string; count: number; edits: PanelEdits; busy: boolean }) {
  const held = edits.held(setting);
  const now = held?.kind === "number" ? held.value : count;
  const [typed, setTyped] = useState<string | null>(null);
  const rest = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(rest.current), []);
  const send = (text: string) => {
    clearTimeout(rest.current);
    setTyped(null);
    const n = Number(text);
    if (text.trim() && Number.isInteger(n) && n >= COUNTS.least && n <= COUNTS.most && n !== now) edits.count(setting, n);
  };
  return (
    <input
      type="number"
      inputMode="numeric"
      min={COUNTS.least}
      max={COUNTS.most}
      step={1}
      aria-label={`How many ${piece}`}
      title={`How many ${piece} to print, 0 to leave it off`}
      value={typed ?? String(now)}
      disabled={busy}
      onChange={(e) => {
        const text = e.target.value;
        setTyped(text);
        clearTimeout(rest.current);
        rest.current = setTimeout(() => send(text), COUNT_REST_MS);
      }}
      onBlur={(e) => typed !== null && send(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") send(e.currentTarget.value);
        if (e.key === "Escape") {
          clearTimeout(rest.current);
          setTyped(null);
        }
      }}
      className="h-6 w-12 shrink-0 rounded-md border border-border bg-background px-1.5 text-right font-mono text-foreground text-meta tabular-nums disabled:opacity-50 pointer-coarse:h-9"
    />
  );
}

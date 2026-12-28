import { cn } from "@platform/ui/utils.ts";
import { figures, type Holds, withUnit } from "../../../cad/study/reading";
import type { DeclaredStudy } from "../../../cad/study/types";
import { INPUT_COLOR } from "./pieces";
import { scrubStep } from "./scale";

/**
 * The one thing a study changes, on a wide track a thumb can take: filled as
 * far as it stands, the stretch past a limit red above the fill so the danger
 * zone is never hidden, and a mark where the program has it. The browser's own
 * slider lies over what is drawn, so keys and a screen reader work it as any
 * other.
 */
export function InputSlider({ study: { input, at }, x, onX, holds }: { study: DeclaredStudy; x: number; onX: (x: number) => void; holds: Holds }) {
  const [lo, hi] = [at[0]!, at.at(-1)!];
  const part = (v: number) => (v - lo) / (hi - lo);
  // The thumb's middle goes from one half of itself inside the track to the other.
  const left = (v: number) => `calc(11px + ${part(v)} * (100% - 22px))`;
  const rightOf = (v: number) => `calc(11px + ${1 - part(v)} * (100% - 22px))`;
  const step = scrubStep(lo, hi, input.start);
  const moved = Math.abs(x - input.start) > (hi - lo) * 1e-6;
  const past = holds.now === false;
  const span = holds.span;
  // When passing, begin the cyan fill at the passing stretch so a left-hand danger band stays pure red.
  const fillLeft = !past && span && span.from > lo ? left(span.from) : "0px";
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-muted-foreground">{input.label}</span>
        <span className="font-medium tabular-nums" data-testid="study-input">
          {withUnit(figures(x), input.unit)}
        </span>
      </div>
      <div className="relative h-6 pointer-coarse:h-10">
        <div className="absolute inset-0 overflow-hidden rounded-md bg-surface-3">
          <div
            className={cn("absolute inset-y-0", past ? "bg-destructive/35" : "opacity-45")}
            style={{ left: fillLeft, right: rightOf(x), ...(past ? {} : { background: INPUT_COLOR }) }}
          />
          {span ? (
            <>
              {span.from > lo && <div className="absolute inset-y-0 left-0 border-destructive/75 border-r bg-destructive/28" style={{ width: left(span.from) }} />}
              {span.to < hi && <div className="absolute inset-y-0 right-0 border-destructive/75 border-l bg-destructive/28" style={{ left: left(span.to) }} />}
            </>
          ) : (
            past && <div className="absolute inset-0 bg-destructive/28" />
          )}
        </div>
        <span aria-hidden className="absolute -bottom-1 h-1.5 w-0.5 -translate-x-1/2 rounded-full bg-muted-foreground" style={{ left: left(input.start) }} />
        <input
          type="range"
          aria-label={input.label}
          aria-valuetext={withUnit(figures(x), input.unit)}
          data-testid="study-slider"
          min={lo}
          max={hi}
          step={step}
          value={x}
          // The end is in reach where it is no whole number of steps away.
          onChange={(e) => onX(Number(e.target.value) + step * 0.999 > hi ? hi : Number(e.target.value))}
          className="peer absolute inset-0 m-0 size-full cursor-pointer touch-pan-y opacity-0"
        />
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute inset-y-0.5 w-[18px] -translate-x-1/2 rounded shadow-black/50 shadow-md peer-focus-visible:shadow-(--focus)",
            past ? "bg-destructive ring-1 ring-white/25 ring-inset" : "bg-foreground",
          )}
          style={{ left: left(x) }}
        />
      </div>
      <div className="flex justify-between text-dim text-meta tabular-nums">
        <span>{withUnit(figures(lo), input.unit)}</span>
        {moved && (
          <button type="button" onClick={() => onX(input.start)} className="cursor-pointer text-muted-foreground underline decoration-border-strong underline-offset-2 hover:text-foreground">
            Back to {withUnit(figures(input.start), input.unit)}
          </button>
        )}
        <span>{withUnit(figures(hi), input.unit)}</span>
      </div>
    </div>
  );
}

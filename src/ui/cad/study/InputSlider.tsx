import { figures, type Span, withUnit } from "../../../cad/study/reading";
import type { DeclaredStudy } from "../../../cad/study/types";
import { INPUT_COLOR } from "./pieces";
import { stepOf } from "./scale";

/**
 * The one thing a study changes, on a wide track a thumb can take: filled as
 * far as it stands, the stretch past a limit red, and a mark where the
 * program has it. The browser's own slider lies over what is drawn, so keys
 * and a screen reader work it as any other.
 */
export function InputSlider({ study: { input, at }, x, onX, holds }: { study: DeclaredStudy; x: number; onX: (x: number) => void; holds: Span | null }) {
  const [lo, hi] = [at[0]!, at.at(-1)!];
  const part = (v: number) => (v - lo) / (hi - lo);
  // The thumb's middle goes from one half of itself inside the track to the other.
  const left = (v: number) => `calc(11px + ${part(v)} * (100% - 22px))`;
  const step = stepOf(0, hi - lo, 120);
  const moved = Math.abs(x - input.start) > (hi - lo) * 1e-6;
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-muted-foreground">{input.label}</span>
        <span className="font-medium tabular-nums" data-testid="study-input">
          {withUnit(figures(x), input.unit)}
        </span>
      </div>
      <div className="relative h-8 pointer-coarse:h-10">
        <div className="absolute inset-0 overflow-hidden rounded-md bg-surface-3">
          {holds && (
            <>
              <div className="absolute inset-y-0 left-0 bg-destructive/20" style={{ width: holds.from > lo ? left(holds.from) : 0 }} />
              <div className="absolute inset-y-0 right-0 bg-destructive/20" style={{ left: holds.to < hi ? left(holds.to) : "100%" }} />
            </>
          )}
          <div className="absolute inset-y-0 left-0 opacity-45" style={{ width: left(x), background: INPUT_COLOR }} />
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
        <span aria-hidden className="pointer-events-none absolute inset-y-0.5 w-[18px] -translate-x-1/2 rounded bg-foreground shadow-black/50 shadow-md peer-focus-visible:shadow-(--focus)" style={{ left: left(x) }} />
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

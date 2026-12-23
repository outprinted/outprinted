import { CheckIcon, RotateCcwIcon, SlidersHorizontalIcon } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { Button } from "@platform/ui/button.tsx";
import { Segments } from "@platform/ui/segments.tsx";
import { Switch } from "@platform/ui/switch.tsx";
import { cn } from "@platform/ui/utils.ts";
import { formatNumber } from "@platform/shared/fmt.ts";
import type { PanelParam, ParamValue } from "../../shared/types";
import type { Range, Refused } from "../state/panel";
import { controlOf } from "./controls";

/**
 * One parameter's control, as the Parameters tab lists it (Program.tsx) and
 * a setting named in the Print tab's steps opens it (print's StepCards.tsx): a
 * switch, a few values side by side or a menu of many (controls.ts), a
 * slider with its number and range, a list of numbers, a color or text, with
 * its reset, its line and what the sweep found. It turns the value; the inspector's queue (state/panel.ts) makes the edit. A value the
 * program's own `assert` refused is said under it in amber, the control back
 * at the value the program holds: a limit of the design, not a crash.
 */

/** A number as a field being edited holds it: every digit the program holds, no float noise past them. */
const exact = (n: number) => String(Number(n.toPrecision(15)));

let colorCtx: CanvasRenderingContext2D | null | undefined;

/** "#7e9e78" for anything CSS understands; the color input wants six hex digits. */
function toHex6(css: string): string {
  const trimmed = css.trim();
  const hex6 = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/i.exec(trimmed);
  if (hex6) return `#${hex6[1].toLowerCase()}`;
  const hex3 = /^#([0-9a-f])([0-9a-f])([0-9a-f])[0-9a-f]?$/i.exec(trimmed);
  if (hex3) return `#${hex3[1]}${hex3[1]}${hex3[2]}${hex3[2]}${hex3[3]}${hex3[3]}`.toLowerCase();
  if (typeof document === "undefined") return "#000000";
  if (colorCtx === undefined) colorCtx = document.createElement("canvas").getContext("2d");
  if (!colorCtx) return "#000000";
  // Reset first so an unrecognized CSS string cannot inherit the previous color on the reused context.
  colorCtx.fillStyle = "#000000";
  colorCtx.fillStyle = trimmed;
  return colorCtx.fillStyle.startsWith("#") ? colorCtx.fillStyle : "#000000";
}

/** A refused value as the line under its control says it, as the sweep's line does (cad/checks/sweepReport.ts refusals): "8 mm", "[1, 2]", "“M3”"; a switch's, "this setting". */
function refusedValue(v: ParamValue, unit?: string | null): string {
  switch (v.kind) {
    case "number":
      return `${formatNumber(v.value)}${unit ? ` ${unit}` : ""}`;
    case "vector":
      return `[${v.values.map(formatNumber).join(", ")}]`;
    case "string":
      return `“${v.value}”`;
    case "bool":
      return "this setting";
  }
}

export function ParamRow({
  p,
  disabled,
  stale,
  resetTitle,
  onReset,
  onChange,
  onCommit,
  onCancel,
  onRange,
  limit,
}: {
  p: PanelParam;
  disabled: boolean;
  stale?: boolean;
  resetTitle?: string;
  onReset: () => void;
  onChange: (v: ParamValue) => void;
  onCommit: () => void;
  /** What its fields hold and have not sent is taken back (Escape). */
  onCancel: () => void;
  onRange: (r: Range) => void;
  /** A value of it the program refused, and why (state/panel.ts `limits`). */
  limit?: Refused;
}) {
  const v = p.value;
  const [editingRange, setEditingRange] = useState(false);
  const [invalid, setInvalid] = useState<string | null>(null);
  const range = p.slider ?? { min: 0, max: 0, step: 1 };
  const id = `param-${p.name}`;
  const dead = p.check?.dead;
  const control = controlOf(p);
  /** A value picked, not dragged or typed: the whole of the edit. */
  const pick = (value: ParamValue) => {
    onChange(value);
    setTimeout(onCommit, 0);
  };
  const resetButton = resetTitle && (
    <Button size="icon-sm" variant="ghost" disabled={disabled} onClick={onReset} title={resetTitle} aria-label={`Reset ${p.heading}`}>
      <RotateCcwIcon />
    </Button>
  );
  const passed = p.check?.ok ? [p.check.text.replace(/^✓\s*/, ""), p.check.title].filter(Boolean).join(". ") : undefined;
  const head = (at?: ReactNode) => (
    // What does not fit beside a long heading goes under it.
    <div className="flex min-h-control min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      <label htmlFor={id} className="min-w-0 max-w-full truncate text-body text-foreground" title={`${p.name} — line ${p.line}`}>
        {p.heading}
      </label>
      {/* A slider says it along its track. */}
      {passed && !(p.check?.track && control.as === "field") && (
        <span role="img" aria-label={passed} title={passed} className={cn("shrink-0 text-success", stale && "opacity-60")}>
          <CheckIcon className="size-3.5" />
        </span>
      )}
      {dead && (
        <span className={cn("shrink-0 rounded bg-warning/15 px-1.5 text-meta text-warning", stale && "opacity-60")} title="Turning this changed nothing: the value is written out in what it builds instead of read from this name.">
          wired to nothing
        </span>
      )}
      <span className="flex-1" />
      {resetButton}
      {at}
    </div>
  );
  const refused = limit && (
    <p role="status" className="text-meta text-warning leading-snug" data-testid="param-limit">
      The program refuses {refusedValue(limit.value, p.unit)}: {limit.why}.
    </p>
  );
  /** The lines under the control: what is wrong with its value, what it is, and what the sweep found wrong. */
  const under = (
    <>
      {invalid && <p role="alert" className="text-destructive text-meta">{invalid}</p>}
      {!invalid && (refused || (p.offRange && <p className="text-meta text-warning">{p.offRange}</p>))}
      {p.description && <p className="text-meta text-muted-foreground leading-snug">{p.description}</p>}
      {p.check && !p.check.ok && (
        <p className={cn("text-meta text-warning leading-snug", stale && "opacity-60")} title={p.check.title}>
          {p.check.text}
        </p>
      )}
    </>
  );
  const rangeButton = (
    <Button
      size="icon-sm"
      variant={editingRange ? "active" : "ghost"}
      aria-label={`Range of ${p.heading}`}
      title={p.declared ? `Slider range ${formatNumber(range.min)} to ${formatNumber(range.max)}, step ${formatNumber(range.step)}, from the program. Edit it.` : "The slider range is a guess; set it in the program"}
      aria-pressed={editingRange}
      onClick={() => setEditingRange((x) => !x)}
    >
      <SlidersHorizontalIcon />
    </Button>
  );
  const rangeEditor = editingRange && <RangeEditor name={p.name} range={range} disabled={disabled} onApply={onRange} />;

  if (control.as === "switch") {
    return (
      <div className="space-y-1 py-1">
        {head(
          <>
            {control.says && <span className={cn("max-w-[45%] truncate text-meta", control.is ? "text-foreground" : "text-dim")}>{control.says}</span>}
            <Switch id={id} on={control.is} disabled={disabled} onChange={(on) => pick(on ? control.on : control.off)} />
          </>,
        )}
        {under}
      </div>
    );
  }
  if (control.as === "menu" || control.as === "segments") {
    const { offers } = control;
    const here = v.kind === "vector" ? "" : String(v.value);
    /** Both give a value back as text. */
    const pickText = (text: string) => {
      const to = offers.find((o) => String(o.value.value) === text);
      if (to) pick(to.value);
    };
    if (control.as === "menu")
      return (
        <div className="space-y-1 py-1">
          {head()}
          <select id={id} value={here} disabled={disabled} onChange={(e) => pickText(e.target.value)} className="h-control w-full rounded-md border border-border bg-surface-2 px-2 text-body text-foreground outline-none focus:border-border-strong">
            {offers.map((o) => <option key={String(o.value.value)} value={String(o.value.value)}>{o.label}</option>)}
          </select>
          {under}
        </div>
      );
    const segments = (
      <Segments
        aria-label={p.heading}
        radioId={id}
        segments={offers.map((o) => ({ value: String(o.value.value), label: o.label, ...(o.unbuilt ? { warn: "the check could not build it" } : {}) }))}
        value={here}
        disabled={disabled}
        onChange={pickText}
      />
    );
    return (
      <div className="space-y-1 py-1">
        {head(
          <span className="ml-auto flex min-w-0 max-w-full items-center gap-2">
            {segments}
            {/* A count's range is the program's to set, as a slider's is; a choice's values are written out in it. */}
            {!p.options && rangeButton}
          </span>,
        )}
        {under}
        {rangeEditor}
      </div>
    );
  }
  if (v.kind === "number") {
    const { track } = p.check ?? {};
    return (
      <div className="space-y-1 py-1">
        {head(<NumberField id={id} value={v.value} step={range.step} unit={p.unit} disabled={disabled} onChange={(n) => onChange({ kind: "number", value: n })} onCommit={onCommit} onCancel={onCancel} onInvalid={setInvalid} size="text" />)}
        <div className="flex items-center gap-2">
          <span className="relative flex min-w-0 flex-1" title={passed}>
            <input
              type="range"
              aria-label={`${p.heading} slider`}
              min={range.min}
              max={range.max}
              step={range.step}
              value={v.value}
              disabled={disabled}
              onChange={(e) => onChange({ kind: "number", value: Number(e.target.value) })}
              onPointerUp={onCommit}
              onKeyUp={onCommit}
              className={cn("h-6 w-full min-w-0 cursor-pointer pointer-coarse:h-control", p.check?.outside && "[accent-color:var(--warning)]")}
            />
            {track && <Checked track={track} range={range} said={passed ?? p.check!.text} stale={stale} />}
          </span>
          {rangeButton}
        </div>
        {under}
        {rangeEditor}
      </div>
    );
  }
  if (v.kind === "vector") {
    // A point's axes, or a longer list's places in it (a Print group's pauses), four to a row.
    const axes = v.values.length > 4 ? v.values.map((_, i) => String(i + 1)) : ["x", "y", "z", "w"];
    return (
      <div className="space-y-1 py-1">
        {head()}
        <div className={v.values.length > 4 ? "grid grid-cols-4 gap-1.5" : "flex items-center gap-1.5"}>
          {v.values.map((n, i) => (
            <span key={i} className="flex min-w-0 flex-1 items-center gap-1">
              <span className="font-mono text-dim text-meta">{axes[i]}</span>
              <NumberField
                id={i === 0 ? id : undefined}
                value={n}
                step={range.step}
                disabled={disabled}
                onChange={(val) => onChange({ kind: "vector", values: v.values.map((x, j) => (j === i ? val : x)) })}
                onCommit={onCommit}
                onCancel={onCancel}
                onInvalid={setInvalid}
                label={`${p.heading} ${axes[i]}`}
                size="wide"
              />
            </span>
          ))}
        </div>
        {under}
      </div>
    );
  }
  // Strings: a color, or free text.
  const written = String(v.value);
  const text = (width: string) => (
    <input
      id={id}
      type="text"
      value={written}
      disabled={disabled}
      onChange={(e) => onChange({ kind: "string", value: e.target.value })}
      onBlur={onCommit}
      onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
      spellCheck={false}
      className={cn("h-control rounded-md border border-border bg-surface-2 px-2 font-mono text-body text-foreground outline-none focus:border-border-strong", width)}
    />
  );
  if (p.color) {
    return (
      <div className="space-y-1 py-1">
        {head()}
        <div className="flex items-center gap-2">
          <input
            type="color"
            aria-label={`${p.heading} swatch`}
            value={toHex6(written)}
            disabled={disabled}
            onChange={(e) => onChange({ kind: "string", value: e.target.value })}
            onBlur={onCommit}
            className="h-control w-11 cursor-pointer rounded-md border border-border bg-surface-2 p-1"
          />
          {text("w-32")}
        </div>
        {under}
      </div>
    );
  }
  return (
    <div className="space-y-1 py-1">
      {head()}
      {text("w-full")}
      {under}
    </div>
  );
}

/** How far in from a range input's ends its thumb stops, half its width, so a mark along it stands where the thumb does. */
const THUMB = "8px";

/**
 * What the range check built, along a slider: green from where to where, and
 * hatched amber out to the end it could not build. Beyond both the check did
 * not look.
 */
function Checked({ track: { built, swept }, range, said, stale }: { track: NonNullable<NonNullable<PanelParam["check"]>["track"]>; range: Range; said: string; stale?: boolean }) {
  const at = (n: number) => `${(100 * (Math.min(range.max, Math.max(range.min, n)) - range.min)) / (range.max - range.min || 1)}%`;
  const span = ([from, to]: readonly [number, number]) => ({ left: at(from), width: `calc(${at(to)} - ${at(from)})` });
  return (
    <span role="img" aria-label={said} className={cn("pointer-events-none absolute bottom-0 h-[3px]", stale && "opacity-60")} style={{ left: THUMB, right: THUMB }}>
      <span className="absolute inset-y-0 rounded-full [background:repeating-linear-gradient(90deg,var(--warning)_0_3px,transparent_3px_6px)]" style={span(swept)} />
      <span className="absolute inset-y-0 rounded-full bg-background" style={span(built)} />
      <span className="absolute inset-y-0 rounded-full bg-success" style={span(built)} />
    </span>
  );
}

/**
 * The slider's range, editable: min, step and max, applied to the program as a
 * `// [min:step:max]` comment when a field is left. The range is what the
 * program says (or the panel's guess when it says nothing) until then.
 */
function RangeEditor({ name, range, disabled, onApply }: { name: string; range: Range; disabled: boolean; onApply: (r: Range) => void }) {
  const [draft, setDraft] = useState<Range>(range);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => setDraft(range), [range.min, range.step, range.max]);
  const commit = () => {
    const { min, step, max } = draft;
    if (!(step > 0)) return setProblem("Step must be more than 0.");
    if (!(min < max)) return setProblem("Min must be less than max.");
    setProblem(null);
    if (min === range.min && step === range.step && max === range.max) return;
    onApply({ min, step, max });
  };
  return (
    <div className="rounded-md border border-border bg-surface-2/60 p-2">
      <div className="flex items-center gap-2">
        {(["min", "step", "max"] as const).map((k) => (
          <span key={k} className="flex min-w-0 flex-1 items-center gap-1.5">
            <span className="text-dim text-meta">{k}</span>
            <NumberField value={draft[k]} step={k === "step" ? draft.step / 10 || 0.1 : draft.step} disabled={disabled} label={`${k} of ${name}`} onChange={(n) => setDraft((d) => ({ ...d, [k]: n }))} onCommit={commit} onInvalid={setProblem} size="wide" />
          </span>
        ))}
      </div>
      <p className={cn("mt-1.5 text-meta", problem ? "text-destructive" : "text-dim")}>{problem ?? "Written into the program as a range comment when you leave a field."}</p>
    </div>
  );
}

/**
 * A number field that behaves: it shows its value as the panel says one and,
 * being edited, every digit of it, so what is typed and the arrow keys' steps
 * (Shift for ten) start from the value the program holds, not a rounding of
 * it; typing "4." does not snap to 4 mid-keystroke, Enter and blur commit,
 * Escape puts the value back — what was typed and not yet sent taken back
 * with `onCancel`, where the field's edits are a document's — and text that
 * is not a number says so instead of silently doing nothing. A view's field
 * (Move's) has nothing to commit. It is as wide as it needs, as a box; or as
 * its place (`wide`); or it reads as text, as wide as what it says, until
 * pointed at or edited (`text`).
 */
export function NumberField({ id, value, step, unit, disabled, onChange, onCommit, onCancel, onInvalid, size, label }: { id?: string; value: number; step: number; unit?: string | null; disabled: boolean; onChange: (n: number) => void; onCommit?: () => void; onCancel?: () => void; onInvalid?: (message: string | null) => void; size?: "wide" | "text"; label?: string }) {
  const [text, setText] = useState(formatNumber(value));
  const [focused, setFocused] = useState(false);
  const [bad, setBad] = useState(false);
  useEffect(() => {
    if (!focused) setText(formatNumber(value));
  }, [value, focused]);
  const flag = (message: string | null) => {
    setBad(!!message);
    onInvalid?.(message);
  };
  const plain = size === "text";
  return (
    <span className={cn("relative flex items-center", size === "wide" ? "w-full min-w-0" : "shrink-0", !size && "w-24", plain && "font-mono text-body")} style={plain ? { width: `calc(${Math.max(text.length, 2) + (unit ? unit.length + 1 : 0)}ch + 18px)` } : undefined}>
      <input
        id={id}
        type="text"
        inputMode="decimal"
        value={text}
        aria-label={label}
        aria-invalid={bad}
        disabled={disabled}
        onFocus={() => {
          setFocused(true);
          setText(exact(value));
        }}
        onChange={(e) => {
          setText(e.target.value);
          const n = Number(e.target.value);
          if (e.target.value.trim() !== "" && Number.isFinite(n)) {
            flag(null);
            onChange(n);
          } else flag(e.target.value.trim() === "" ? "Enter a number." : `“${e.target.value}” is not a number. Use digits and a decimal point, like 12.5.`);
        }}
        onBlur={() => {
          setFocused(false);
          setText(formatNumber(value));
          flag(null);
          onCommit?.();
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          if (e.key === "Escape") {
            flag(null);
            // The keystrokes already handed on are taken back too, and the field shows the document's value once it lets go.
            if (onCancel) {
              onCancel();
              (e.target as HTMLInputElement).blur();
            } else setText(exact(value));
          }
          if (e.key === "ArrowUp" || e.key === "ArrowDown") {
            e.preventDefault();
            const mult = e.shiftKey ? 10 : 1;
            const n = Number(exact(value + (e.key === "ArrowUp" ? step : -step) * mult));
            setText(exact(n));
            flag(null);
            onChange(n);
          }
        }}
        onKeyUp={(e) => { if (e.key === "ArrowUp" || e.key === "ArrowDown") onCommit?.(); }}
        className={cn(
          "h-control w-full min-w-0 rounded-md border bg-surface-2 px-2 text-right font-mono text-body text-foreground outline-none focus:border-border-strong",
          unit && !plain && "pr-8",
          bad ? "border-destructive" : plain ? "border-transparent bg-transparent hover:border-border focus:bg-surface-2" : "border-border",
        )}
        style={plain && unit ? { paddingRight: `calc(${unit.length + 1}ch + 8px)` } : undefined}
      />
      {unit && <span className="pointer-events-none absolute right-2 text-dim text-meta">{unit}</span>}
    </span>
  );
}

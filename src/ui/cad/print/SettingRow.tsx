import { RotateCcwIcon } from "lucide-react";
import { useId, useState } from "react";
import { Switch } from "@platform/ui/switch.tsx";
import { cn } from "@platform/ui/utils.ts";
import { type ChoiceOption, choicesOf, idle, NONE, type NumberOption, type Option, optionSaid, optionTakes, optionValue, type TextOption, type ValueOf } from "../../../cad/print/options";

/** A value typed and not sent yet, and whether it was found to be none the setting takes. */
interface Typed {
  text: string;
  wrong?: true;
}

/** What each control is drawn in: as wide for every kind, so a group's line up. */
const FIELD = "h-7 w-full min-w-0 rounded-md border bg-background text-meta text-foreground outline-none focus:border-border-strong pointer-coarse:h-9";

const MARK = "ml-1.5 whitespace-nowrap rounded border border-border px-1 text-[10px] text-dim";

const SWITCHED: ChoiceOption["choices"] = [
  ["1", "On"],
  ["0", "Off"],
];

/**
 * One of the slicer's settings (cad/print/options.ts) in a list of them: its
 * label, with the way to what OrcaSlicer tells of it, its control, and once
 * the person has changed it, the way back to what is under it.
 */
export function SettingRow({
  option,
  valueOf,
  under,
  changed,
  asked,
  stands,
  onChange,
}: {
  option: Option;
  /** What it is now, and the others, as the slicer's profiles write them. */
  valueOf: ValueOf;
  /** What it is where the person does not set it. */
  under: string;
  /** The person set it. */
  changed: boolean;
  /** What is under it is what the part's program asks for, and not the preset's. */
  asked: boolean;
  /** What the printer or the process has, where that is what it is now. */
  stands: string | undefined;
  /** Takes a value the setting takes, or null for what is under it. */
  onChange: (value: string | null) => void;
}) {
  const id = useId();
  const [typed, setTyped] = useState<Typed | null>(null);
  const value = valueOf(option.key);
  const set = (to: string | null) => onChange(to === under ? null : to);
  const own: ChoiceOption["choices"] = option.own ? [[NONE, `The ${option.own}'s${stands ? `: ${optionSaid(option, stands)}` : ""}`]] : [];
  const name = option.label;
  return (
    <div className="group px-3 py-0.5" data-testid="print-setting" data-key={option.key} data-changed={changed || undefined}>
      <div className="grid min-h-8 grid-cols-[minmax(0,1fr)_8.5rem_1.5rem] items-center gap-x-2">
        <span className="min-w-0 text-meta leading-4">
          <label htmlFor={id} className={changed ? "text-primary" : "text-muted-foreground"}>
            {option.label}
          </label>
          {asked && !changed && (
            <span className={MARK} title="The part's program asks for this, in its Print group">
              program
            </span>
          )}
          {idle(option.key, valueOf) && (
            <span className={MARK} title="It changes nothing as the print's other settings are now">
              unused
            </span>
          )}
        </span>
        {option.kind === "switch" && !option.own ? (
          <span className="flex justify-end">
            <Switch id={id} on={value === "1"} onChange={(on) => set(on ? "1" : "0")} />
          </span>
        ) : option.kind === "switch" || option.kind === "choice" ? (
          <ChoiceField id={id} choices={[...own, ...(option.kind === "switch" ? SWITCHED : choicesOf(option, valueOf))]} said={optionSaid(option, value)} value={value} changed={changed} onChange={set} />
        ) : (
          <TypedField id={id} option={option} value={value} stands={stands} changed={changed} typed={typed} onType={setTyped} onChange={set} />
        )}
        {changed ? (
          <button
            type="button"
            onClick={() => {
              setTyped(null);
              onChange(null);
            }}
            title={`Back to ${optionSaid(option, under)}`}
            aria-label={`Reset ${name}`}
            className="inline-flex size-6 cursor-pointer items-center justify-center rounded text-primary hover:bg-surface-3"
          >
            <RotateCcwIcon className="size-3" />
          </button>
        ) : (
          <span />
        )}
      </div>
      {typed?.wrong && (
        <p role="alert" className="pb-1 text-right text-destructive text-meta">
          It takes {optionTakes(option)}.
        </p>
      )}
    </div>
  );
}

function ChoiceField({ id, choices, said, value, changed, onChange }: { id: string; choices: ChoiceOption["choices"]; said: string; value: string; changed: boolean; onChange: (value: string) => void }) {
  return (
    <select id={id} value={value} onChange={(e) => onChange(e.target.value)} className={cn(FIELD, "cursor-pointer px-1.5", changed ? "border-primary/60" : "border-border")}>
      {/* What it is, where that is no choice with the others as they are, or a preset's own that is not offered here. */}
      {!choices.some(([v]) => v === value) && <option value={value}>{said}</option>}
      {choices.map(([v, label]) => (
        <option key={v} value={v}>
          {label}
        </option>
      ))}
    </select>
  );
}

/**
 * A number or a template typed: sent on Enter or as the field is left, put
 * back on Escape, and what the setting does not take said under it rather
 * than sent. A number emptied goes back to what is under it, or to the
 * printer's where a filament may have its own. What is typed stays as the
 * value under it changes, as a preset just picked is read.
 */
function TypedField({
  id,
  option,
  value,
  stands,
  changed,
  typed,
  onType,
  onChange,
}: {
  id: string;
  option: NumberOption | TextOption;
  value: string;
  stands: string | undefined;
  changed: boolean;
  typed: Typed | null;
  onType: (typed: Typed | null) => void;
  onChange: (value: string | null) => void;
}) {
  const number = option.kind === "number" ? option : undefined;
  const bare = (v: string) => (number?.percent === "only" ? v.replace(/%$/, "") : v);
  const shown = typed?.text ?? (value === NONE ? "" : bare(value));
  const wrong = !!typed?.wrong;
  const beside = number?.named?.find(([v]) => v === shown)?.[1] ?? (shown.endsWith("%") ? "" : number?.unit);
  const send = () => {
    if (!typed) return;
    // A comma, where the person's decimals are written with one.
    const text = number ? typed.text.trim().replace(",", ".") : typed.text;
    const to = text || !number ? optionValue(option, text) : option.own ? NONE : null;
    if (to === undefined) return onType({ text: typed.text, wrong: true });
    onType(null);
    if (to !== value) onChange(to);
  };
  return (
    <span className={cn("relative block", wrong && "text-destructive")}>
      <input
        id={id}
        inputMode={number ? "decimal" : "text"}
        autoComplete="off"
        value={shown}
        placeholder={value === NONE ? bare(stands ?? "") : undefined}
        list={number?.named && `${id}-named`}
        aria-invalid={wrong || undefined}
        title={`Takes ${optionTakes(option)}`}
        onChange={(e) => onType({ text: e.target.value })}
        onFocus={(e) => e.currentTarget.select()}
        onBlur={send}
        onKeyDown={(e) => {
          if (e.key === "Enter") send();
          if (e.key === "Escape" && typed) {
            e.stopPropagation();
            onType(null);
          }
        }}
        className={cn(FIELD, "pl-2 tabular-nums placeholder:text-dim", number ? "pr-12" : "pr-2", wrong ? "border-destructive" : changed ? "border-primary/60" : "border-border")}
      />
      {number?.named && (
        <datalist id={`${id}-named`}>
          {number.named.map(([v, label]) => (
            <option key={v} value={v}>
              {label}
            </option>
          ))}
        </datalist>
      )}
      {beside && <span className="-translate-y-1/2 pointer-events-none absolute top-1/2 right-2 text-[11px] text-dim">{beside}</span>}
    </span>
  );
}

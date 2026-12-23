import type { PanelParam, ParamValue } from "../../shared/types";

/** A value that is one thing, not a list. */
type Scalar = Exclude<ParamValue, { kind: "vector" }>;

/** One value a control offers; `unbuilt` where it is past what the range check built. */
interface Offer {
  value: Scalar;
  label: string;
  unbuilt?: true;
}

/**
 * What a parameter is turned with: a switch for on or off, or for nothing or
 * one thing; its few values side by side; a menu of many; or its own field.
 */
export type Control =
  | { as: "switch"; on: Scalar; off: Scalar; is: boolean; says?: string }
  | { as: "segments"; offers: Offer[] }
  | { as: "menu"; offers: Offer[] }
  | { as: "field" };

/** A choice's word for leaving the thing out. */
const NOTHING = /^(none|no|off|without|nothing)$/i;
/** A choice's word that says no more than that the switch is on. */
const ON = /^(yes|on|with)$/i;

/** The most values shown side by side: of a choice, and of a count, whose labels are a digit or two. */
const MOST_WORDS = 4;
const MOST_COUNTS = 6;

/** The letters a line of the panel at its narrowest fits, each value's padding counted as PAD of them. */
const ROW = 34;
const PAD = 3;

const letters = (offers: readonly Offer[]) => offers.reduce((sum, o) => sum + o.label.length + PAD, 0);

const same = (a: ParamValue, b: ParamValue) => a.kind !== "vector" && b.kind !== "vector" && a.value === b.value;

/** The control of `p`, by what it can be set to. */
export function controlOf(p: PanelParam): Control {
  const v = p.value;
  if (v.kind === "bool") return { as: "switch", on: { kind: "bool", value: true }, off: { kind: "bool", value: false }, is: v.value };
  const offers = offersOf(p);
  if (!offers) return { as: "field" };
  if (p.options && offers.length === 2) {
    const off = offers.find((o) => NOTHING.test(o.label.trim()));
    const on = offers.find((o) => o !== off);
    // A value that is neither of the two is shown as the menu shows it, not as off.
    if (off && on && offers.some((o) => same(o.value, v))) return { as: "switch", on: on.value, off: off.value, is: same(on.value, v), ...(ON.test(on.label.trim()) ? {} : { says: on.label }) };
  }
  if (offers.length > (p.options ? MOST_WORDS : MOST_COUNTS) || letters(offers) > ROW || !offers.some((o) => same(o.value, v))) return p.options ? { as: "menu", offers } : { as: "field" };
  return { as: "segments", offers };
}

/** The values `p` is one of: its choice's, or a count's, each whole number of the range the program sets it. */
function offersOf(p: PanelParam): Offer[] | undefined {
  const v = p.value;
  if (p.options && (v.kind === "number" || v.kind === "string")) return p.options.map((o) => ({ value: v.kind === "number" ? { kind: "number", value: Number(o.value) } : { kind: "string", value: String(o.value) }, label: o.label }));
  // A guessed range follows the value, and a size has a unit: neither is a count to pick from.
  if (v.kind !== "number" || !p.slider || !p.declared || p.unit) return undefined;
  const { min, max, step } = p.slider;
  if (![min, max, step].every(Number.isInteger) || step < 1 || max <= min || (max - min) / step >= MOST_COUNTS) return undefined;
  const built = p.check?.track?.built;
  return Array.from({ length: Math.floor((max - min) / step) + 1 }, (_, i) => min + i * step).map((n) => ({
    value: { kind: "number", value: n },
    label: String(n),
    ...(built && (n < built[0] || n > built[1]) ? { unbuilt: true as const } : {}),
  }));
}

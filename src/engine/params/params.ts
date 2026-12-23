import { readPython, setPython } from "../../cad/build123d/program";
import { isWholePrintParam, printSlider } from "../../cad/print/group";
import { formatNumber } from "@platform/shared/fmt.ts";
import type { ParamValue } from "../../shared/types";

/**
 * Parameter types and helpers for reading, formatting, validating, and applying
 * settings on main.py programs.
 */

export interface Param {
  name: string;
  valueStart: number;
  valueEnd: number;
  /** 1-based. */
  line: number;
  value: ParamValue;
  /** The value as written, so a number keeps its form until it is turned. */
  raw: string;
  description?: string;
  group: string;
  hidden: boolean;
  range?: { min: number; max: number; step?: number };
  options?: Array<{ value: number | string; label: string }>;
  unit?: string;
  /** Declared whole (`: int`): slider steps by one, fractions are refused. */
  whole?: boolean;
  /**
   * Tagged `advanced` after its range (`thread_len = 8  # [4:1:12] advanced`):
   * a knob most people never turn, so the panel folds it away at its foot
   * (PanelParam `advanced`), and the sweep checks it only when asked to
   * (cad/checks/sweepJudge.ts `candidates`).
   */
  advanced?: true;
}

interface Derived {
  name: string;
  expr: string;
  line: number;
  reads: string[];
}

export interface PanelNote {
  line: number;
  message: string;
}

export interface Reading {
  readonly src: string;
  readonly broken: boolean;
  readonly params: readonly Param[];
  readonly groups: readonly string[];
  readonly derived: readonly Derived[];
  readonly asserts: readonly (readonly string[])[];
}

export interface AddedParam {
  name: string;
  value: ParamValue;
  range?: { min: number; step: number; max: number };
  options?: readonly string[];
  /** Words after its range or choices, which the panel heads its control with. */
  description?: string;
}

export function formatValue(v: ParamValue): string {
  switch (v.kind) {
    case "number": return formatNumber(v.value);
    case "bool": return v.value ? "true" : "false";
    case "string": return JSON.stringify(v.value);
    case "vector": return `[${v.values.map(formatNumber).join(", ")}]`;
  }
}

/**
 * A number as a program is written with it: the shortest text that reads
 * back as the same number, so a value set or a range
 * written keeps every digit it was given (`0.0393701`, `0.000012`), and one
 * very small or large is written as both C++ and Python read it
 * (`1e-7`). The panel's controls send values already on their step.
 */
export function writtenNumber(n: number): string {
  return Object.is(n, -0) ? "0" : String(n);
}

/** Whether two values are the same value, every digit counted, as a program built with each would be. */
export function sameValue(a: ParamValue, b: ParamValue): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "vector" && b.kind === "vector") return a.values.length === b.values.length && a.values.every((x, i) => x === b.values[i]);
  return (a as { value: unknown }).value === (b as { value: unknown }).value;
}

/**
 * A value as a tool or a link gives it, as the parameter's own kind of value;
 * null when the kinds do not match. A list of numbers is a vector only at the
 * length the program's is: `size = [10, 20, 30]` given two numbers would
 * build something else.
 */
export function paramValueOf(value: unknown, like: ParamValue): ParamValue | null {
  const number = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
  if (like.kind === "number" && number(value)) return { kind: "number", value };
  if (like.kind === "bool" && typeof value === "boolean") return { kind: "bool", value };
  if (like.kind === "string" && typeof value === "string") return { kind: "string", value };
  if (like.kind === "vector" && Array.isArray(value) && value.length === like.values.length && value.every(number)) return { kind: "vector", values: value };
  // A choice parameter's option may be a number written as a string, or the other way round.
  if (like.kind === "number" && typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return { kind: "number", value: Number(value) };
  if (like.kind === "string" && number(value)) return { kind: "string", value: String(value) };
  return null;
}

/**
 * Parameter values by name, as a tool call or a link gives them: a look's
 * `params`, set_param's one value, an export's setting. Nothing is known of
 * them until atSetting reads them against the program.
 */
export type Setting = Record<string, unknown>;

/**
 * The program at a setting: each named parameter's value written, once
 * its value is one the program offers — a parameter it has, a value of that
 * parameter's kind, whole where it is declared whole, one of its choices,
 * inside its declared range; a list of numbers is checked for its kind and
 * length only. The first value that is
 * not is refused in one sentence saying what would be, so the look,
 * set_param and an export all refuse in the same words, and a near miss
 * never builds the program's fallback branch. `values` are the setting as
 * set, in the parameters' own kinds, in the order given. A person at the
 * panel may go past a declared range (`range: false`): the control says the
 * checks did not sample it there.
 */
export async function atSetting(src: string, setting: Setting, { range = true }: { range?: boolean } = {}): Promise<{ code: string; values: Array<[string, ParamValue]> } | { refused: string }> {
  const { params } = await readPython(src);
  const changes: Array<[Param, ParamValue]> = [];
  const values: Array<[string, ParamValue]> = [];
  const problems: string[] = [];
  for (const [name, given] of Object.entries(setting)) {
    const p = params.find((x) => x.name === name);
    if (!p) {
      problems.push(`no parameter named ${name}; main.py has ${params.map((x) => x.name).join(", ") || "none"}`);
      continue;
    }
    const v = paramValueOf(given, p.value);
    const whole = p.whole || isWholePrintParam(p);
    if (!v || (whole && v.kind === "number" && !Number.isInteger(v.value))) {
      problems.push(`${name} is ${kindOf(p, whole)} (now ${formatValue(p.value)}), not ${JSON.stringify(given)}`);
      continue;
    }
    if (v.kind !== "vector" && p.options?.length && !p.options.some((o) => String(o.value) === String(v.value))) {
      problems.push(`${name}: ${formatValue(v)} is not one of: ${p.options.map((o) => (o.label === String(o.value) ? o.label : `${o.value} (${o.label})`)).join(", ")}`);
      continue;
    }
    if (range && v.kind === "number" && p.range && (v.value < p.range.min || v.value > p.range.max)) {
      problems.push(`${name}: ${formatNumber(v.value)} is outside its range, ${formatNumber(p.range.min)} to ${formatNumber(p.range.max)}`);
      continue;
    }
    changes.push([p, v]);
    values.push([name, v]);
  }
  if (problems.length) return { refused: problems.join("; ") };
  return { code: setPython(src, changes), values };
}

/** What a parameter takes, as a refusal says it. */
function kindOf({ value: v, whole }: Param, requireWhole = whole): string {
  if (v.kind === "vector") return `a list of ${v.values.length} number${v.values.length === 1 ? "" : "s"}`;
  return v.kind === "number" ? (requireWhole ? "a whole number" : "a number") : v.kind === "bool" ? "true or false" : "a string";
}

/**
 * The program with its parameter values left out. Two programs of one shape
 * differ only in values the panel turns: a slider moved, a field typed in.
 * A range annotation, a module or anything else written is a new shape.
 */
export function shapeOf({ src, params }: Reading): string {
  return params.reduceRight((out, p) => out.slice(0, p.valueStart) + out.slice(p.valueEnd), src);
}

/** Named CSS colors; a string parameter holding one is a color. */
const CSS_COLORS = new Set("aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen".split(" "));

export function isColor(p: Param): boolean {
  if (p.value.kind !== "string") return false;
  const v = p.value.value.trim().toLowerCase();
  return /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/.test(v) || CSS_COLORS.has(v);
}

/**
 * A slider needs a range even when the program gave none. Zero to twice the
 * value covers "a bit bigger, a bit smaller", which is what a first drag is
 * for; the number field beside it takes anything. A whole number's slider
 * runs over whole numbers, by one where the program says no step: its
 * values are the ones it takes (atSetting).
 */
export function inferRange(p: Param): { min: number; max: number; step: number } {
  const whole = p.whole || isWholePrintParam(p);
  if (whole && p.range) {
    const min = Math.ceil(p.range.min);
    return { min, max: Math.max(min, Math.floor(p.range.max)), step: Math.max(1, Math.round(p.range.step ?? 1)) };
  }
  if (!p.range) {
    const printed = printSlider(p);
    if (printed) return printed;
  }
  const v = p.value.kind === "number" ? p.value.value : 0;
  const decimals = (/\.(\d+)/.exec(p.raw)?.[1].length ?? 0);
  const step = p.range?.step ?? (whole ? 1 : decimals ? Number(`1e-${decimals}`) : Math.abs(v) < 10 && !Number.isInteger(v / 2) ? 0.5 : 1);
  if (p.range) return { min: p.range.min, max: p.range.max, step };
  if (v === 0) return { min: -10, max: 10, step };
  const hi = Math.abs(v) * 2;
  return v > 0 ? { min: 0, max: hi, step } : { min: -hi, max: 0, step };
}

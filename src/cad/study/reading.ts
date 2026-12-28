import type { DeclaredStudy, StudyValue } from "./types";

/**
 * A study read at a point of its input: between two of the points it was
 * worked out at a value is on the line between them, and where one is
 * missing there is none. Where a value passes its limit is found the same
 * way, so what the page says it holds to is not rounded to a sample.
 */

/** The study's value at `x` of its input, null where it has none. */
export function valueAt(at: readonly number[], values: ReadonlyArray<number | null>, x: number): number | null {
  if (!at.length || x < at[0]! || x > at.at(-1)!) return null;
  const i = Math.max(1, at.findIndex((a) => a >= x));
  const [a, b] = [at[i - 1]!, at[i]!];
  const [va, vb] = [values[i - 1] ?? null, values[i] ?? null];
  if (x === a) return va;
  if (x === b) return vb;
  return va === null || vb === null ? null : va + ((vb - va) * (x - a)) / (b - a);
}

/** A stretch of the input, both its ends in it. */
export interface Span {
  from: number;
  to: number;
}

const keeps = (limit: NonNullable<StudyValue["limit"]>, v: number) => {
  const tol = 1e-9 * Math.max(1, Math.abs(limit.value));
  return limit.side === "max" ? v <= limit.value + tol : v >= limit.value - tol;
};

/** Whether a value is on the right side of its limit; null where it has no limit or no value. */
export const within = ({ limit }: Pick<StudyValue, "limit">, v: number | null): boolean | null => (!limit || v === null ? null : keeps(limit, v));

/** Which side of its limit a value that is not within it is: too much, or too little. */
export const amiss = ({ limit }: Pick<StudyValue, "limit">): "Over" | "Under" => (limit?.side === "min" ? "Under" : "Over");

/** Where along the input a value is on the right side of its limit, in order; the whole of where it has a value, where it has no limit. */
export function goodFor(at: readonly number[], { values, limit }: Pick<StudyValue, "values" | "limit">): Span[] {
  const out: Span[] = [];
  let open: number | null = null;
  const shut = (to: number) => {
    if (open !== null) out.push({ from: open, to });
    open = null;
  };
  for (let i = 0; i < at.length; i++) {
    const v = values[i] ?? null;
    const before = i ? (values[i - 1] ?? null) : null;
    if (v === null) {
      if (i) shut(at[i - 1]!);
      continue;
    }
    const good = !limit || keeps(limit, v);
    if (before === null) {
      if (good) open = at[i]!;
      continue;
    }
    const was = !limit || keeps(limit, before);
    if (good === was) continue;
    const t = Math.max(0, Math.min(1, (limit!.value - before) / (v - before)));
    const crossed = at[i - 1]! + (at[i]! - at[i - 1]!) * t;
    if (good) open = crossed;
    else shut(crossed);
  }
  shut(at.at(-1)!);
  return out;
}

/** Whether a value is at its limit at `x`, and not past it or short of it. */
export function atLimit(at: readonly number[], { values, limit }: Pick<StudyValue, "values" | "limit">, x: number): boolean {
  const v = valueAt(at, values, x);
  return !!limit && v !== null && Math.abs(v - limit.value) <= 1e-6 * Math.max(1, Math.abs(limit.value));
}

/** What is in both. */
function both(a: readonly Span[], b: readonly Span[]): Span[] {
  return a.flatMap((s) => b.flatMap((t) => (Math.max(s.from, t.from) <= Math.min(s.to, t.to) ? [{ from: Math.max(s.from, t.from), to: Math.min(s.to, t.to) }] : [])));
}

/** What a study's limits come to, all of them together: a part holds only as far as the first of them to be passed. */
export interface Holds {
  /** Whether every value is within its limit at `x`; null where the study sets none, or has none there. */
  now: boolean | null;
  /** The stretch it holds over: the one `x` is in, else the nearest; null where there is none. */
  span: Span | null;
  /** Whether that stretch ends ahead of the study: at a limit, or where a value with one stops. */
  ends: { from: boolean; to: boolean };
  /** The value it ends by. */
  by: { from?: StudyValue; to?: StudyValue };
}

export function holdsAt({ at, values }: Pick<DeclaredStudy, "at" | "values">, x: number): Holds {
  const limited = values.filter((v) => v.limit);
  if (!limited.length) return { now: null, span: null, ends: { from: false, to: false }, by: {} };
  const said = limited.map((v) => within(v, valueAt(at, v.values, x)));
  const now = said.includes(false) ? false : said.includes(null) ? null : true;
  const spans = limited.map((v) => goodFor(at, v)).reduce(both);
  const away = (s: Span) => Math.max(s.from - x, x - s.to, 0);
  const span = spans.length ? spans.reduce((a, b) => (away(b) < away(a) ? b : a)) : null;
  if (!span) return { now, span, ends: { from: false, to: false }, by: {} };
  const ends = { from: span.from > at[0]!, to: span.to < at.at(-1)! };
  const ending = (side: keyof Span) => ends[side] && limited.find((v) => goodFor(at, v).some((s) => s[side] === span[side]));
  const [least, most] = [ending("from"), ending("to")];
  return { now, span, ends, by: { ...(least ? { from: least } : {}), ...(most ? { to: most } : {}) } };
}

function rounded(n: number, toward: "near" | "down" | "up", sig = 3): { value: number; text: string } {
  if (!n) return { value: 0, text: "0" };
  const mag = Math.floor(Math.log10(Math.abs(n)));
  const step = 10 ** Math.max(-20, mag - (sig - 1));
  // A hair of float noise is not a step: 8.4 over 0.01 is 840.0000000000001.
  const steps = n / step;
  const whole = Math.abs(steps - Math.round(steps)) < 1e-6 ? Math.round(steps) : toward === "down" ? Math.floor(steps) : toward === "up" ? Math.ceil(steps) : Math.round(steps);
  const digits = Math.max(0, sig - 1 - mag);
  const value = Number((whole * step).toFixed(Math.min(20, digits))) || 0;
  return { value, text: value.toLocaleString("en-US", { maximumFractionDigits: 20 }) };
}

/** A number to three figures, as a person reads it: "228", "21.8", "0.0032", "12,400". `toward` rounds it to the side that promises less. */
export function figures(n: number, toward: "near" | "down" | "up" = "near"): string {
  return rounded(n, toward).text;
}

/** Both ends of a passing stretch, rounded inward to enough figures not to cross; null where they still meet or cross. */
function stretchBounds(span: Span): [string, string] | null {
  if (span.from >= span.to) return null;
  for (let sig = 3; sig <= 6; sig++) {
    const lo = rounded(span.from, "up", sig);
    const hi = rounded(span.to, "down", sig);
    if (lo.value < hi.value) return [lo.text, hi.text];
  }
  return null;
}

/** One end of a one-sided passing stretch, rounded inward to enough figures to stay inside it; null where it still meets or crosses the far end. */
function oneBound(span: Span, side: "from" | "to"): string | null {
  if (span.from >= span.to) return null;
  for (let sig = 3; sig <= 6; sig++) {
    const bound = rounded(span[side], side === "to" ? "down" : "up", sig);
    if (side === "to" ? bound.value > span.from : bound.value < span.to) return bound.text;
  }
  return null;
}

/** A point inside a stretch that collapsed under rounding, to enough figures to stay inside it. */
function pointIn(span: Span): string {
  const mid = (span.from + span.to) / 2;
  const eps = span.from === span.to ? 1e-12 * Math.max(1, Math.abs(mid)) : 0;
  for (let sig = 3; sig <= 15; sig++) {
    const p = rounded(mid, "near", sig);
    if (p.value >= span.from - eps && p.value <= span.to + eps) return p.text;
  }
  return rounded(mid, "near", 6).text;
}

/** Which value a study opens on: a failing one at start, else the one that sets its limit, else its headline. */
export function initialValue(study: Pick<DeclaredStudy, "at" | "values" | "input">): StudyValue | undefined {
  const { at, values, input } = study;
  const head = values.find((v) => v.headline) ?? values[0];
  if (!head) return undefined;
  const failing = values.filter((v) => within(v, valueAt(at, v.values, input.start)) === false);
  if (failing.length) return failing.includes(head) ? head : failing[0];
  const holds = holdsAt(study, input.start);
  const { span, by } = holds;
  if (by.from === head || by.to === head) return head;
  if (by.from && by.to && span) return Math.abs(input.start - span.from) < Math.abs(span.to - input.start) ? by.from : by.to;
  return by.to ?? by.from ?? head;
}

/** Units that attach directly to their number with no intervening space; ASCII "x" renders as "×". */
const TIGHT_UNIT = /^(?:[°%×x]|:\d+)$/;

/** A number with its unit: "21.8 MPa", "45°", "80%", "9.21:1", "3.92×". */
export const withUnit = (n: string, unit: string) => {
  if (!unit) return n;
  const shown = unit === "x" ? "×" : unit;
  return `${n}${TIGHT_UNIT.test(unit) ? "" : " "}${shown}`;
};

/** What its limits come to, in a line: "Holds up to 6.87 bar", with the value that ends it. Null where the study sets none. */
export function holdsSaid({ at, values, input }: Pick<DeclaredStudy, "at" | "values" | "input">, { span, ends, by }: Holds): { line: string; why?: string } | null {
  if (!values.some((v) => v.limit)) return null;
  const [lo, hi] = [at[0]!, at.at(-1)!].map((x) => withUnit(figures(x), input.unit)) as [string, string];
  if (!span) return { line: values.some((v) => v.limit && v.values.includes(null)) ? `Keeps to all its limits nowhere from ${lo} to ${hi}` : `Past a limit all the way from ${lo} to ${hi}` };
  if (!ends.from && !ends.to) return { line: `Holds all the way to ${hi}`, why: "End of swept range" };
  let line: string;
  if (ends.from && ends.to) {
    const bounds = stretchBounds(span);
    line = bounds ? `Holds from ${withUnit(bounds[0], input.unit)} to ${withUnit(bounds[1], input.unit)}` : `Holds at ${withUnit(pointIn(span), input.unit)}`;
  } else {
    const bound = oneBound(span, ends.to ? "to" : "from");
    line = bound ? `Holds ${ends.to ? "up to" : "from"} ${withUnit(bound, input.unit)}` : `Holds at ${withUnit(pointIn(span), input.unit)}`;
  }
  if (by.from && by.to && by.from !== by.to) return { line, why: `Low end: ${by.from.label}. High end: ${by.to.label}` };
  const one = by.to ?? by.from;
  return { line, ...(one ? { why: `${one.label} ${atLimit(at, one, by.to ? span.to : span.from) ? "reaches its limit there" : `has no value ${by.to ? "past" : "before"} that`}` } : {}) };
}

/** What the agent is asked as a person wants a result explained: every number on their screen, so it speaks of those and works out none of its own. */
export function explainAsked(study: DeclaredStudy, x: number): string {
  const { values, input, at, assumes } = study;
  const rows = values.map((v) => {
    const now = valueAt(at, v.values, x);
    const good = within(v, now);
    const limit = v.limit && ` (limit: at ${v.limit.side === "max" ? "most" : "least"} ${withUnit(figures(v.limit.value), v.unit)}${v.limit.label === "Limit" ? "" : `, ${v.limit.label}`}${good === null ? "" : good ? ", kept" : ", passed"})`;
    return `- ${v.label}${v.part ? `, of ${v.part}` : ""}: ${now === null ? "no value" : withUnit(figures(now), v.unit)}${limit ?? ""}`;
  });
  const said = holdsSaid(study, holdsAt(study, x));
  return [
    `Explain this result of the study "${study.name}", in plain words. With ${input.label.toLowerCase()} at ${withUnit(figures(x), input.unit)}:`,
    ...rows,
    ...(said ? [`${said.line}. ${said.why ? `${said.why}.` : ""}`.trim()] : []),
    ...(assumes.length ? [`It assumes: ${assumes.join(" ")}`] : []),
    "What does it mean for using the part, what limits it, and which one change to the part would help most? Change nothing yet.",
  ].join("\n");
}

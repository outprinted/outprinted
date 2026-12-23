/**
 * Canonical echo-line representation shared by BOM declarations
 * (`src/cad/print/bom/declared.ts`), print steps (`src/cad/print/steps.ts`),
 * and build report echoes (`src/engine/build/echoes.ts`).
 */

/** A value an echo gives that the steps read: a number, a string, true or false. */
export type Value = number | boolean | string;

/** One argument of an echo line: its name when it was given by one, and its value in the echo form. */
export interface EchoArg {
  name?: string;
  raw: string;
}

/**
 * An echo line: its text as the report quotes it, its arguments, and
 * whether the program's own echo() wrote it, as its language says — an
 * echo of the program's own debugging, which the agent is told of, where a
 * library's chatter is left out (engine/build/echoes.ts).
 */
export interface EchoLine {
  text: string;
  args: EchoArg[];
  own: boolean;
}

/** An echo line of these arguments, its text written as the echo form writes one. */
export const echoLine = (args: EchoArg[], own: boolean): EchoLine => ({ text: args.map((a) => (a.name ? `${a.name} = ${a.raw}` : a.raw)).join(", "), args, own });

/** An argument's value, when it is one the steps read: a string, true or false, a finite number. */
export function echoValue(raw: string): Value | undefined {
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    try {
      const s = JSON.parse(raw);
      if (typeof s === "string") return s;
    } catch {
      // Fall back to raw inner text for unescaped legacy echo strings.
    }
    return raw.slice(1, -1);
  }
  if (raw === "true" || raw === "false") return raw === "true";
  const n = Number(raw);
  return raw !== "" && Number.isFinite(n) ? n : undefined;
}

/** An argument's value when it is a point, three finite numbers in brackets — `[12.5, -40, 18]` — which a step's picture reads. */
function echoPoint(raw: string): [number, number, number] | undefined {
  const m = /^\[([^\][]*)\]$/.exec(raw);
  const xs = m?.[1].split(",").map((x) => x.trim());
  if (xs?.length !== 3 || xs.some((x) => x === "")) return undefined;
  const p = xs.map(Number);
  return p.every(Number.isFinite) ? (p as [number, number, number]) : undefined;
}

/** Whether an echoed value is taken as true: all but false, 0, "", [] and undef. */
export function echoTruthy(raw: string): boolean {
  return !(raw === "false" || raw === "undef" || raw === '""' || /^\[\s*\]$/.test(raw) || (raw !== "" && Number(raw) === 0));
}

/** A point in the part's own millimeters, as the program echoes it: where a step's picture puts its mark. */
export type Point = [number, number, number];

/**
 * Extracts named scalar values, 3D points, and unreadable names from build echo
 * lines for print steps (`src/cad/print/steps.ts`). Skips names reserved by
 * echo readers (`declared`) and lines mixing unnamed and named arguments.
 */
export function echoedValues(lines: EchoLine[], declared: ReadonlySet<string> = new Set()): { values: Record<string, Value>; points: Record<string, Point>; unread: Record<string, string> } {
  const values: Record<string, Value> = {};
  const points: Record<string, Point> = {};
  const unread: Record<string, string> = {};
  for (const { args } of lines) {
    const named = args.filter((a) => a.name && !declared.has(a.name));
    const mixed = named.length < args.length;
    for (const a of named) {
      const name = a.name!;
      if (name in values || name in points) continue;
      const value = mixed ? undefined : echoValue(a.raw);
      const point = mixed || value !== undefined ? undefined : echoPoint(a.raw);
      if (value !== undefined) values[name] = value;
      else if (point) points[name] = point;
      else unread[name] ??= mixed ? "echoed beside an argument with no name" : unreadable(a.raw);
    }
  }
  for (const name of [...Object.keys(values), ...Object.keys(points)]) delete unread[name];
  return { values, points, unread };
}

/** Why a value echoed is not one the steps read. */
function unreadable(raw: string): string {
  if (raw === "undef") return "undef";
  if (raw.startsWith("[")) return "a list";
  if (/^-?(inf|nan)$/.test(raw)) return `${raw}, not a number`;
  return "not a number, a string, or true or false";
}

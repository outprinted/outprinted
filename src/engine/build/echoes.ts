import { BOUGHT } from "../../cad/print/bom/declared";
import { STEPS_READER } from "../../cad/print/notes";
import { echoedValues, type EchoLine, type Point, type Value } from "../../shared/echo";
import { shortened } from "@platform/shared/fmt.ts";
import type { Diagnostic } from "../../shared/types";

/**
 * Classifies build echo lines (`src/shared/echo.ts`) in priority order:
 * 1. EchoReader declarations (`src/cad/print/bom/declared.ts` bought parts).
 * 2. `echo("WARNING: …")` warnings.
 * 3. Values/points referenced by `how-to-print.md` (`src/cad/print/notes.ts`).
 * 4. The program's own `echo()` lines (reported as observations).
 * 5. Library chatter (omitted).
 *
 * Called once per build in `renderProject` (never in sweeps/motion) with
 * deduplication and a 100-line cap (`counted`).
 */
export function readEchoes(
  echo: readonly EchoLine[],
  project: { files: ReadonlyMap<string, Uint8Array>; kept?: Readonly<Record<string, unknown>> },
  extraSkipped = 0,
): { read: Record<string, unknown>; values: Record<string, Value>; points: Record<string, Point>; unread: Record<string, string>; diagnostics: Diagnostic[] } {
  let rest = [...echo];
  const said: Diagnostic[] = [];
  const read: Record<string, unknown> = {};
  const run = { kept: project.kept ?? {} };
  for (const reader of echoReaders()) {
    if (!reader.take) continue;
    const taken = reader.take(rest, run);
    rest = taken.rest;
    for (const d of taken.said) said.push(d);
    if (reader.key) read[reader.key] = taken.kept;
  }
  const steps = new Set(echoReaders().flatMap((reader) => [...(reader.names?.(project.files) ?? [])]));
  for (const line of rest) {
    if (WARNING.test(line.text)) said.push({ code: "echo-warning", category: "compilation", severity: "warning", message: `echo: ${shortened(line.text)}` });
    else if (line.args.length && line.args.every((a) => a.name && steps.has(a.name))) continue;
    else if (line.own) said.push({ code: "echo", category: "compilation", severity: "info", message: `echo: ${shortened(line.text)}` });
  }
  return { read, ...echoedValues(rest, new Set(echoReaders().flatMap((reader) => reader.declares ?? []))), diagnostics: counted(said, extraSkipped) };
}

/**
 * What each reader says of what it kept, for a build that ran, after the
 * echoes and before the run's status (the BOM's count of its parts): those
 * that say nothing left out. Each is the agent's, an observation in the
 * category "tally", which a status bar leaves out, the person having the
 * plugin's own view of what it counts.
 */
export const talliesOf = (read: Readonly<Record<string, unknown>>): Diagnostic[] =>
  echoReaders().flatMap((reader) => {
    const said = reader.key && reader.tally ? reader.tally(read[reader.key]) : undefined;
    return said ? [{ ...said, category: "tally", severity: "info" as const }] : [];
  });

/** What the document's view says of what each reader kept, under its key, after the values the program echoes: those that say nothing left out. */
export const viewsOf = (read: Readonly<Record<string, unknown>>): Record<string, unknown> =>
  Object.fromEntries(
    echoReaders().flatMap((reader) => {
      const said = reader.key && reader.view ? reader.view(read[reader.key]) : undefined;
      return said === undefined ? [] : [[reader.key!, said]];
    }),
  );

/**
 * Reader hook for build echoes (`BOUGHT` for BOM declarations, `STEPS_READER`
 * for `how-to-print.md` names/points).
 */
export interface EchoReader {
  files?(path: string): boolean;
  names?(files: ReadonlyMap<string, Uint8Array>): Iterable<string>;
  key?: string;
  /** The names its declarations take, which are its own and no value of the program's, wherever an echo gives them (the BOM's `bom`, `have`, `url`). */
  declares?: readonly string[];
  take?(lines: EchoLine[], run: { kept: Readonly<Record<string, unknown>> }): { rest: EchoLine[]; said: Diagnostic[]; kept: unknown };
  tally?(kept: unknown): Pick<Diagnostic, "code" | "message"> | undefined;
  view?(kept: unknown): unknown;
}

const echoReaders = (): readonly EchoReader[] => [BOUGHT, STEPS_READER];

/**
 * Whether reading a build's echoes reads this file of its project: by where
 * it is, whether or not the program names it — a file a plugin's reader
 * reads (print's steps). A file added there changes the report, if not the
 * part (render.ts sameBuild).
 */
export const readByEchoes = (path: string): boolean => echoReaders().some((reader) => !!reader.files?.(path));

/** A warning by its first word, as most libraries echo one. */
const WARNING = /^"\s*WARNING\b/i;

/**
 * How many of what a build's echoes say are said: an echo in a loop of
 * values says another line each time round, and a program that echoed
 * 200,000 was a report of 16 MB, past what a model reads, and one its
 * build threw on rather than answer.
 */
const MOST_SAID = 100;

/** Diagnostics said once each, with how many times they came: an echo in a loop says the same thing every time round. The first MOST_SAID of them, and then how many lines more there were. */
function counted(all: Diagnostic[], extra = 0): Diagnostic[] {
  const seen = new Map<string, { d: Diagnostic; n: number }>();
  let more = extra;
  for (const d of all) {
    const again = seen.get(d.message);
    if (again) again.n++;
    else if (seen.size < MOST_SAID) seen.set(d.message, { d, n: 1 });
    else more++;
  }
  const said = [...seen.values()].map(({ d, n }) => (n > 1 ? { ...d, message: `${d.message} (×${n})` } : d));
  return more ? [...said, { code: "echo", category: "compilation", severity: "info", message: `echo: ${more.toLocaleString("en-US")} more lines, not listed` }] : said;
}

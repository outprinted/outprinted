import { UNCONFIRMED_NOTE } from "../../cad/measure/measurements";
import { STEPS_NOTE } from "../../cad/print/notes";
import { told as cadTold } from "../../cad/report";
import { plural, shortened, within } from "@platform/shared/fmt.ts";
import { perProcess } from "@platform/shared/process.ts";
import type { BuildReport, Diagnostic } from "../../shared/types";
import type { BuildState } from "../build/state";
import { faultOf, INTENDED, intendedLine, type Marked, markOf, samePlace } from "../checks/intended";
import { advice, adviceApplies } from "./advice";

/**
 * Terse build report returned to agents and MCP clients (`reported`): typed
 * fields plus human-readable lines combining CAD metrics (`src/cad/report.ts`),
 * sorted faults/observations/advice (`advice.ts`), and notes (`ReportNote`).
 * The faults come first: an agent's harness cuts the middle or the end out of
 * a long answer, and what is to be repaired is not to go with it.
 */

/** A diagnostic as one line of a report: where, then what. */
export function describe(d: Diagnostic): string {
  const at = d.line ? ` (line ${d.line}${d.file ? ` of ${d.file}` : ""})` : d.file ? ` (${d.file})` : "";
  return `${d.about ? `${d.about}: ` : ""}${d.message}${at}`;
}

/** How many alike a list says each of before it folds them, and how many of them it says in full then. */
const ALIKE = 6;
const IN_FULL = 3;
/** A line but for its numbers: what it is about, wherever on the part and however much. */
const kindOf = (line: string) => line.replace(/-?\d+(\.\d+)?/g, "#");

/**
 * Diagnostics as a list's lines, those of many pieces alike but for their
 * numbers — the thin walls of a dial's sixty ticks — told by the first few,
 * the rest counted and named: an orrery's 56 such lines and its pieces'
 * names came to 20 KB, and its agent's harness cut out the middle. What the
 * program says itself is never folded, and the report's fields keep each.
 */
function folded(items: readonly Diagnostic[]): string[] {
  const sortOf = (d: Diagnostic) => `${d.code}\n${kindOf(d.message)}`;
  const sorts = new Map<string, Diagnostic[]>();
  for (const d of items) {
    if (!d.about) continue;
    const alike = sorts.get(sortOf(d)) ?? [];
    sorts.set(sortOf(d), alike);
    alike.push(d);
  }
  return items.flatMap((d) => {
    const alike = d.about ? sorts.get(sortOf(d))! : [d];
    const at = alike.indexOf(d);
    if (alike.length < ALIKE || at < IN_FULL) return [describe(d)];
    return at === IN_FULL ? [`${alike.length - IN_FULL} more like it: ${within(alike.slice(IN_FULL).map((a) => a.about!), 600)}`] : [];
  });
}

/** A part of a report: lines of its own, or a list under its title. */
interface Section {
  title?: string;
  lines: readonly string[];
  /** The same lines without what changed since the build before, where they say it (Told `facts`). */
  facts?: readonly string[];
}

const worded = ({ title, lines }: Section): readonly string[] => (title ? [`${title}:`, ...lines.map((l) => `  - ${l}`)] : lines);

/**
 * A build as a model is told it: the report as a tool returns it (the
 * agent's build card shows it), its lines and the parts they are of, how
 * many faults it names, and the kind's word for what to do after one with
 * none.
 */
interface Said {
  report: { ok: boolean } & Record<string, unknown>;
  sections: readonly Section[];
  lines: string[];
  faults: number;
  next?: string;
}

/** One who is told a document's reports — an MCP client, or a session of the app's agent — and what the last they were given said. */
export interface Reader {
  had?: readonly Section[];
}

/** Kept while the app holds the document: after that, a reader is given the whole again. */
const readers = perProcess("reportReaders", () => new WeakMap<BuildState, Map<string, Reader>>());

export function readerOf(s: BuildState, name: string): Reader {
  const of = readers.get(s) ?? new Map<string, Reader>();
  const reader = of.get(name) ?? {};
  readers.set(s, of.set(name, reader));
  return reader;
}

/** A report given whole. One of a build that failed leaves its reader with the last of one that did not. */
export function whole(said: Said, reader: Reader = {}): string[] {
  if (said.report.ok) reader.had = said.sections;
  return said.lines;
}

/** How many lines are said of what is gone, and how much of each. */
const GONE = 6;
const GONE_LONG = 160;

/**
 * A report given to a reader who has the last one: what is new in it; what
 * the last one listed, and this one nothing of the kind; and how many lines
 * are the same. Three in four of the lines that looks gave had been given
 * before, up to 10 kB of them around the one the look was for.
 */
export function news(said: Said, reader: Reader = {}): string[] {
  const { had } = reader;
  const lines = whole(said, reader);
  if (!had || !said.report.ok) return lines;
  const known = new Set(had.flatMap(({ title = "", lines, facts = lines }) => facts.map((f) => `${title}\n${f}`)));
  const fresh = said.sections.map(({ title, lines, facts = lines }): Section => ({ title, lines: lines.filter((_, i) => !known.has(`${title ?? ""}\n${facts[i]}`)) })).filter((s) => s.lines.length);
  // Nothing of its kind in any list: a fault that was marked intended is said still, with a word after it.
  const kinds = said.sections.flatMap((s) => s.lines.map(kindOf));
  const gone = had.flatMap(({ title, lines }) => (title ? lines.filter((l) => !kinds.some((k) => k.startsWith(kindOf(l)))).map((l) => `${title}: ${shortened(l, GONE_LONG)}`) : []));
  if (!fresh.length && !gone.length) return ["(Its report is the last one you were given, line for line; build_project gives it whole.)"];
  const count = (of: readonly Section[]) => of.reduce((n, s) => n + s.lines.length, 0);
  const same = count(said.sections) - count(fresh);
  return [
    ...fresh.flatMap(worded),
    ...(gone.length ? worded({ title: "no longer said", lines: [...gone.slice(0, GONE), ...(gone.length > GONE ? [`… ${gone.length - GONE} more`] : [])] }) : []),
    ...(same ? [`(${plural(same, "more line is", "more lines are")} as in the last report you were given; build_project gives a whole one.)`] : []),
  ];
}

/**
 * Extra note appended to a build report (e.g. `STEPS_NOTE` in
 * `src/cad/print/notes.ts` for `how-to-print.md` mismatches, `UNCONFIRMED_NOTE`
 * in `src/cad/measure/measurements.ts` for sizes in doubt), emitted after
 * every build and note-only version.
 */
export interface ReportNote {
  readonly key: string;
  of(s: BuildState): Promise<string | undefined>;
}

/** What each note says of the build as it stands, by its key, in order: those that say nothing left out. */
export async function notesOf(s: BuildState): Promise<Array<{ key: string; text: string }>> {
  const said = await Promise.all(([STEPS_NOTE, UNCONFIRMED_NOTE] as readonly ReportNote[]).map(async (note) => ({ key: note.key, text: await note.of(s) })));
  return said.filter((n): n is { key: string; text: string } => !!n.text);
}

export async function reported(s: Marked, r: BuildReport, before: BuildReport | null | undefined, asked: ReadonlySet<string>): Promise<Said> {
  const told = await cadTold(s, r, before);
  const intended: string[] = [];
  const open = (d: Diagnostic) => {
    const marked = !!markOf(s.intended, faultOf(d));
    if (marked) intended.push(intendedLine(describe(d)));
    return !marked;
  };
  const pick = (f: (d: Diagnostic) => boolean) => {
    const out = r.diagnostics.filter((d) => f(d) && open(d));
    return out.length ? out : undefined;
  };
  const words = (items?: readonly Diagnostic[]) => items?.map(describe);
  const list = (title: string, lines?: readonly string[]): Section[] => (lines?.length ? [{ title, lines }] : []);
  if (!r.ok) {
    // A build that failed is no fault's to mark: its warnings are said as they are.
    const said = r.diagnostics.filter((d) => d.severity !== "error" && d.category === "compilation").map(describe);
    const warnings = said.length ? said : undefined;
    const lines = [...String(r.error ?? "").split("\n").filter(Boolean).map((l) => `error: ${l}`), ...(warnings ?? []).map((w) => `warning: ${w}`), ...told.lines];
    return { report: { ok: false, build: r.build, error: r.error, warnings, ...told.fields, ...told.since, ...told.after }, sections: [{ lines }], lines, faults: 0 };
  }
  const noted = await notesOf(s);
  const all = advice();
  const advised = new Set(all.map((a) => a.category));
  const faults = pick((d) => d.severity !== "info" && !advised.has(d.category));
  const observations = pick((d) => d.severity === "info" && !advised.has(d.category));
  const given = all.map((a) => ({ ...a, items: adviceApplies(a, asked) ? pick((d) => d.category === a.category) : undefined }));
  // The build's own faults name their pieces too: one said there is the same one here.
  const said = r.diagnostics.map(faultOf);
  const own = told.faults?.items.filter((d) => !said.some((f) => samePlace(f, faultOf(d))) && open(d)) ?? [];
  const what = { ...told.fields, faults: words(faults), observations: words(observations), ...Object.fromEntries(given.map((a) => [a.key, words(a.items)])), ...(intended.length ? { intended } : {}) };
  const rest = { ...told.after, ...(own.length ? { [told.faults!.key]: words(own) } : {}), ...Object.fromEntries(noted.map((n) => [n.key, n.text])) };
  const sections: Section[] = [
    ...list("faults", faults && folded(faults)),
    ...(told.faults ? list(told.faults.title, folded(own)) : []),
    { lines: told.lines, facts: told.facts },
    ...list("observations", observations && folded(observations)),
    ...given.flatMap((a) => list(a.title, a.items && folded(a.items))),
    ...list(INTENDED, intended),
    { lines: noted.map((n) => n.text) },
  ];
  return {
    report: { ok: true, build: r.build, ...what, ...told.since, ...rest },
    sections,
    lines: sections.flatMap(worded),
    faults: (faults?.length ?? 0) + own.length,
    ...(told.next ? { next: told.next } : {}),
  };
}

import type { BuildState } from "../build/state";
import type { CheckResult, Diagnostic, Fault, Intended } from "../../shared/types";

/*
 * Faults marked intended: one the person judged meant so, with Intended in
 * the status bar's report — kept with the document (session.ts `intended`),
 * not in its program — is not counted by the status bar nor sent by Fix
 * (session.ts viewOf, checks.ts problemsOf), held to by no check at
 * handover (verify.ts completionUnmet), and listed apart wherever a report
 * a model reads lists faults (output/report.ts reported, check_print,
 * check_params, check_motion), so the agent does not repair it. Only the person marks
 * one: an agent given a command to mark faults took a sliver it could
 * repair for its own fit gap, and finished on it or stopped to ask.
 * Each check says its faults as diagnostics, so a fault is marked by what
 * they say of it, never by its words:
 *
 * - its kind, the diagnostic's code ("open-surface", "fragment-candidate",
 *   "sweep-dead"), which a status bar item carries too (CheckItem `fault`);
 * - its place, what its check names it by (Diagnostic `about`: a piece, a
 *   parameter, a motion); one its check names by nothing more is of the
 *   build as a whole where it is measured, and else placed by its words, so
 *   another of its kind said otherwise is another fault;
 * - its size, where its check measures how far it goes (Diagnostic `size`:
 *   a wall's thickness, the open edges, a loose body's volume), and which
 *   way is worse.
 *
 * A mark covers every fault of its kind and place no worse than its size:
 * a piece's open edges, wherever on it, no more than marked. The fault
 * comes back as itself — counted, sent, held to — when it changes: another
 * kind, another place, or past the size marked (more open edges, a bigger
 * loose body). A mark of a fault measured holds no fault of its kind and
 * place that is not, which cannot be told no worse; a status bar item
 * names its fault as the diagnostic that says it does (CheckItem `fault`),
 * so one mark covers both.
 */

/** A diagnostic as the fault it says: one its check neither names by anything nor measures is placed by its words. */
export function faultOf(d: Diagnostic): Fault {
  const size = d.size ? d.measurements?.[d.size.of] : undefined;
  const measured = typeof size === "number";
  const place = d.about ?? (measured ? undefined : d.message);
  return { kind: d.code, ...(place ? { place } : {}), ...(measured ? { size, worse: d.size!.worse } : {}) };
}

/** Whether two faults are of one kind and place: one mark is of both, whatever their sizes. */
export const samePlace = (a: Fault, b: Fault): boolean => a.kind === b.kind && (a.place ?? "") === (b.place ?? "");

/** The mark that covers a fault: of its kind and place, and not grown past. */
export function markOf(marks: readonly Intended[] | undefined, fault: Fault | undefined): Intended | undefined {
  return fault ? marks?.find((m) => samePlace(m, fault) && noWorse(fault, m)) : undefined;
}

/** A fault no further than a mark's size on the side its check calls worse; a mark with no size holds it whatever it measures. */
function noWorse(fault: Fault, mark: Fault): boolean {
  if (mark.size === undefined) return true;
  if (fault.size === undefined) return false;
  return mark.worse === "less" ? fault.size >= mark.size : fault.size <= mark.size;
}

/** A fault as a report lists it marked: its words, then who marked it. */
export const intendedLine = (said: string): string => `${said} — marked intended by the person`;

/** The title a report lists the faults marked intended under, apart from those to repair. */
export const INTENDED = "marked intended, not to repair";

/** What a document marks, as a check or a report reads it: the engine's, with the marks kept on it (session.ts `intended`). */
export type Marked = BuildState & { readonly intended?: readonly Intended[] };

/**
 * A check's verdict with the faults marked intended taken out: what is left
 * to repair, the check met where nothing is (unavailable where it says why
 * it could not measure the rest), and what was taken out. The gate and
 * every report of a check's verdict hand it here.
 */
export function verdictApart(doc: Marked, r: CheckResult): { result: CheckResult; intended: Diagnostic[] } {
  const intended: Diagnostic[] = [];
  const left = r.diagnostics.filter((d) => {
    const marked = !!markOf(doc.intended, faultOf(d));
    if (marked) intended.push(d);
    return !marked;
  });
  if (!intended.length) return { result: r, intended };
  return { result: withLeft(r, left), intended };
}

/** A check's verdict with only `left` of its diagnostics: one that failed on those taken out alone is met, or unavailable where it says why it could not measure the rest (`detail`). */
export function withLeft(r: CheckResult, left: Diagnostic[]): CheckResult {
  return { ...r, diagnostics: left, ...(r.state === "failed" && !left.length ? { state: r.detail ? "unavailable" : "passed" } : {}) };
}

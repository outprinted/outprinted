import { emptyBuild, unmetOf } from "../../cad/read";
import type { Verdict } from "@platform/agent/turn/gate.ts";
import type { CheckResult, Diagnostic } from "../../shared/types";
import { snapshotOf } from "../build/kept";
import { type BuildState, isStale } from "../build/state";
import { stopSignal } from "../build/stop";
import { advice, adviceApplies, ruledOut } from "../output/advice";
import { describe } from "../output/report";
import { type Check, type Checked, checks } from "./check";
import { faultOf, markOf, verdictApart, withLeft } from "./intended";

/*
 * The checks run by code rather than left to the model, as the table has
 * them (check.ts), each a plugin's, and whether a turn left a finished
 * build. Each result is typed — passed, failed, not run, or unavailable —
 * and a measurement that could not be made is never counted as a pass, nor
 * as a fault: it says nothing of the part, so the agent is not asked to
 * repair it, and the person is told what was not checked.
 */

/** A check's fault, as its results carry it. */
export const fail = (code: string, category: Diagnostic["category"], message: string, extra: Partial<Diagnostic> = {}): Diagnostic => ({ code, category, severity: "error", message, ...extra });

/** The checks named, on the current program, in the table's order. A program that does not build fails each of them. */
export async function runChecks(s: Checked, names: ReadonlySet<string>, onCheck?: (label: string) => void): Promise<CheckResult[]> {
  if (!names.size) return [];
  if (!s.report?.ok) {
    const why = fail("no-build", "compilation", `the program does not build: ${s.report?.error ?? "not rendered"}`);
    return [...names].map((check) => ({ check, state: "failed", diagnostics: [why] }));
  }
  const out: CheckResult[] = [];
  for (const check of checks()) {
    if (!names.has(check.name)) continue;
    onCheck?.(check.label);
    out.push(await check.run(s));
  }
  return out;
}

/** The checks that have not passed: failed, or could not be measured. "not-run" (a motion check on a part that does not move) is not a failure. */
const notPassed = (results: CheckResult[]) => results.filter((r) => r.state === "failed" || r.state === "unavailable");

/** Each unmet check in a line (info notes belong to the person, not to repair lists). */
export function describeUnmet(results: CheckResult[]): string[] {
  return notPassed(results).flatMap((r) =>
    r.state === "unavailable"
      ? [`${r.check}: could not be checked — ${r.detail ?? "no measurement"}`]
      : r.diagnostics.filter((d) => d.severity !== "info").map((d) => `${r.check}: ${describe(d)}`),
  );
}

/**
 * A check's verdict without its faults of an advice's category when that advice
 * does not apply (`adviceApplies`). A check left with none of its faults is met.
 */
function unadvised(r: CheckResult, asked: ReadonlySet<string>): CheckResult {
  const dropped = new Set(advice().filter((a) => !adviceApplies(a, asked)).map((a) => a.category));
  if (!dropped.size) return r;
  const left = r.diagnostics.filter((d) => !dropped.has(d.category));
  if (left.length === r.diagnostics.length) return r;
  return withLeft(r, left);
}

/** Which runner a check uses at handover under `asked`: full `run` when unconditional or asked, `quick` when neither asked nor ruled out, else skipped. */
function runnerOf(c: Check, asked: ReadonlySet<string>): ((doc: Checked) => Promise<CheckResult>) | undefined {
  if (!c.advice || asked.has(c.advice)) return c.run;
  if (c.quick && !asked.has(ruledOut(c.advice))) return c.quick;
  return undefined;
}

/** A verdict belongs to the exact program, supporting files and measured build, and the faults marked intended. */
const completionState = (s: Checked, asked: ReadonlySet<string>) => JSON.stringify([s.code, s.filesId, s.report, s.shown?.code, s.shown?.filesId, [...asked].sort(), s.intended ?? []]);
/**
 * Each document's last receipt. Its scope, a turn's request context, is held
 * weakly: the receipt only tells that turn from the next, and a document
 * stays in memory long after its turn (document/store.ts SESSION_LIMIT),
 * where the context, held, kept the agent's whole run with it, the turn's
 * conversation and its pictures: 43 MB a document after a turn of 60 steps
 * that read 15 pictures of 0.8 MB, and 610 MB while each step's request was
 * kept too.
 */
const completions = new WeakMap<BuildState, { scope: WeakRef<object>; state: string; result: Promise<Verdict> }>();

/**
 * Required validation at handover, never during the design's step observer:
 * whether the build is anything to judge, what the document's kind finds
 * wrong with it (CAD: its geometry, an assembly's pieces), then every check of the
 * table, in its order — a check under an advice runs full when asked, runs its
 * `quick` check when neither asked nor ruled out (`ruledOut`), and skips when
 * ruled out; `unadvised` filters advice-category faults the same way.
 * The checks run on a copy of the document, seeded with what is kept
 * beside it (build/kept.ts), so a concurrent edit cannot mix two projects;
 * it invalidates the receipt instead. What the checks worked out is handed
 * back to the document, where nothing replaced it meanwhile, for Play, the
 * panel and the checks a person or a model asks for, and `handed` is called
 * then. The gate and the final
 * outcome share the receipt, so an unchanged finish attempt costs no more
 * renders, but for a check cut short (`again`), which the next attempt
 * carries on. A fault the person marked intended (intended.ts) holds nobody:
 * it is taken out of the kind's and each check's, and a check left with none
 * is met.
 *
 * `unmet` is what is wrong with the part for the agent to repair; `unchecked`
 * holds checks that could not finish after a retry and informational notes
 * (bed size, supports) handed to the person when printing was not asked for.
 */
export async function completionUnmet(
  s: Checked,
  asked: ReadonlySet<string> = new Set(),
  scope: object = s,
  handed: () => void = () => undefined,
  onCheck?: (label: string) => void,
): Promise<Verdict> {
  const state = completionState(s, asked);
  const held = completions.get(s);
  if (held?.state === state && held.scope.deref() === scope) return held.result;
  const { copy: project, keep } = snapshotOf(s);
  const result = (async () => {
    let unmet: string[];
    let unchecked: string[] = [];
    let again = false;
    const empty = project.report?.ok ? emptyBuild(project) : undefined;
    if (!project.report) unmet = ["the project has not been built"];
    else if (!project.report.ok) unmet = [`the latest version does not build: ${(project.report.error ?? "").split("\n")[0]}`];
    else if (empty) unmet = [empty];
    else if (isStale(project)) unmet = ["the latest version has not been built"];
    else {
      const build = await unmetOf(project);
      unmet = build.faults.filter((d) => !markOf(project.intended, faultOf(d))).map(describe);
      const held = async (names: ReadonlySet<string>) => {
        const out: CheckResult[] = [];
        for (const c of checks()) {
          if (!names.has(c.name)) continue;
          const run = runnerOf(c, asked);
          if (!run) continue;
          onCheck?.(c.label);
          out.push(verdictApart(project, unadvised(await run(project), asked)).result);
        }
        return out;
      };
      const first = await held(new Set(checks().flatMap((c) => (runnerOf(c, asked) ? [c.name] : []))));
      const cut = new Set(first.flatMap((r) => (r.state === "unavailable" && r.again ? [r.check] : [])));
      const more = cut.size && !stopSignal()?.aborted ? await held(cut) : [];
      const results = first.map((r) => more.find((m) => m.check === r.check) ?? r);
      unmet.push(...describeUnmet(results.filter((r) => r.state === "failed")));
      const notes = results.flatMap((r) => r.diagnostics.filter((d) => d.severity === "info").map(describe));
      unchecked = [...new Set([...build.unchecked, ...describeUnmet(results.filter((r) => r.state === "unavailable")), ...notes])];
      again = results.some((r) => r.again);
    }
    if (completionState(s, asked) !== state) unmet = ["the project changed during handover validation; the current version needs checking"];
    // Share the gate's work with Play, the panel and explicit checks. Never
    // replace a cache a concurrent reader started while validation ran.
    else if (!stopSignal()?.aborted && keep()) handed();
    const unique = [...new Set(unmet)];
    const listed = unique.length > 8 ? [...unique.slice(0, 8), `… and ${unique.length - 8} more unmet checks`] : unique;
    return { state, unmet: listed, unchecked, again };
  })()
    .then(({ again, ...answer }) => {
      if (again && completions.get(s)?.result === result) completions.delete(s);
      return answer;
    })
    .catch((err: unknown) => {
      // A check that threw is no verdict on the project: not kept, so the next attempt on the same state runs it again.
      if (completions.get(s)?.result === result) completions.delete(s);
      return { state, unmet: [], unchecked: [`the checks could not finish: ${err instanceof Error ? err.message : String(err)}`] };
    });
  completions.set(s, { scope: new WeakRef(scope), state, result });
  return result;
}

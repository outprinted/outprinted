import { z } from "zod";
import { builtDoc, type Doc, FAULTS, OK, rebuild, refused, type Result } from "../../commands/commands";
import { announce } from "../../document/events";
import { countSweep, type Session } from "../../document/session";
import { aheadSignal } from "../../engine/build/ahead";
import type { Check, Checked } from "../../engine/checks/check";
import { INTENDED, intendedLine, verdictApart } from "../../engine/checks/intended";
import { describeUnmet, fail } from "../../engine/checks/verify";
import { describe } from "../../engine/output/report";
import { shapeOf } from "../../engine/params/params";
import { claim } from "../../shared/limits";
import { listed } from "@platform/shared/fmt.ts";
import type { CheckResult, Diagnostic } from "../../shared/types";
import { readPython } from "../build123d/program";
import { ASKED_SWEEP_MS, recalled, sweepOf, type SweepReport, sweepState } from "./sweep";
import { isGateFault, starvedIn, type SweepOptions } from "./sweepJudge";
import { describeSweep, linesOf, sweepChecks } from "./sweepReport";

async function sameShape(a: string, b: string): Promise<boolean> {
  return shapeOf(await readPython(a)) === shapeOf(await readPython(b));
}

async function ofShape(s: Checked) {
  const sw = sweepState(s).sweep;
  return sw && sw.files === (s.filesId ?? "") && (sw.code === s.code || (await sameShape(sw.code, s.code))) ? sw : undefined;
}

/** The verdict shared by check_params and the completion gate. */
function parametricResult(r: SweepReport): CheckResult {
  const diagnostics: Diagnostic[] = [];
  // One the machine failed (sweep.ts `measure`) is no verdict on the program: below, nothing was swept.
  if (!r.baseline.ok && !r.baseline.unfinished) diagnostics.push(fail("baseline-fails", "parameters", `the program does not build as written: ${r.baseline.error ?? "render failed"}`));
  for (const n of r.panel) diagnostics.push(fail("off-panel", "parameters", `off the panel: ${n.message}`, { line: n.line }));
  for (const m of r.still) diagnostics.push(fail("sweep-still", "parameters", m.message, { line: m.line, about: m.name }));
  // Nor is a value it did not render (sweep.ts `unfinished`): below, not checked; nor a setting that only moves pieces apart (`moves`), which the sweep says for the agent to say what it is.
  // A wall too thin to print is printing's, as CAD's report says one (its thin-wall): the completion gate holds only a part to print to it (verify.ts `unadvised`).
  for (const p of r.swept) for (const f of p.faults.filter(isGateFault)) diagnostics.push(fail(`sweep-${f.kind}`, f.kind === "thin" ? "printing" : "parameters", f.message, { line: p.line, about: p.name }));
  const unrendered = r.swept.filter((p) => p.faults.some((f) => f.kind === "unfinished")).map((p) => p.name);
  const starved = starvedIn(r).map((x) => x.name);
  const unchecked = !r.baseline.ok
    ? [`the program as written was not rendered: ${r.baseline.error ?? "the build server did not finish"}`]
    : [...(unrendered.length ? [`not rendered: ${unrendered.join(", ")}`] : []), ...(starved.length ? [`the time a check is given ran out before both ends of ${listed(starved, "and")} were built`] : [])];
  // Said of a check that failed too: one whose every fault is taken out (verify.ts unadvised, a mark) is then not checked, rather than met.
  const short = unchecked.length ? { detail: unchecked.join("; "), again: true as const } : {};
  if (diagnostics.length) return { check: "parametric", state: "failed", diagnostics, ...short };
  if (unchecked.length) return { check: "parametric", state: "unavailable", diagnostics: [], ...short };
  return { check: "parametric", state: "passed", diagnostics: [] };
}

export const parametric: Check = {
  name: "parametric",
  label: "Checking parameters…",
  tool: "check_params",
  async run(s) {
    const t0 = Date.now();
    const session = "bag" in s ? (s as Session) : undefined;
    const sweep = sweepOf(s, { timeBudgetMs: ASKED_SWEEP_MS });
    if (session) announce(session);
    try {
      const r = await sweep;
      if (session) countSweep(session, Date.now() - t0);
      return parametricResult(r);
    } finally {
      if (session) announce(session);
    }
  },
  async items(s) {
    await recalled(s);
    const { verdict } = sweepState(s);
    return sweepChecks(verdict?.result, !!verdict && (verdict.files !== (s.filesId ?? "") || !(await sameShape(verdict.code, s.code))));
  },
};

/** Whether a parameter sweep on this shape of the program is currently running. */
export async function sweepChecking(s: Checked): Promise<boolean> {
  const sweep = await ofShape(s);
  return !!sweep && !sweep.verdict;
}

/**
 * Start a parameter sweep ahead after a version, or when the user asks from
 * the panel (`advanced`: of the advanced parameters too), announcing on
 * start and finish.
 */
export async function startSweep(s: Checked, announce: () => void, options: Pick<SweepOptions, "advanced"> = {}): Promise<void> {
  const slot = aheadSignal() ? { release: () => undefined } : claim("check");
  if ("response" in slot) return;
  const work = Promise.allSettled([sweepOf(s, { timeBudgetMs: ASKED_SWEEP_MS, ...options })]);
  announce();
  try {
    await work;
    let ended: object | undefined;
    for (let on = sweepState(s).sweep; on && !on.verdict && on !== ended; on = sweepState(s).sweep) {
      ended = on;
      await Promise.allSettled([on.report]);
    }
  } finally {
    slot.release();
    announce();
  }
}

/** Mark that a document loaded from disk may recall its persisted sweep verdict on first view. */
export function sweepLoaded(s: Checked): void {
  sweepState(s).loaded = true;
}

/** Carry forward the cached sweep/verdict when only non-build files changed. */
export function sweepSameBuild(s: Checked, filesId: string | undefined): void {
  const { sweep, verdict } = sweepState(s);
  if (sweep?.files === (s.filesId ?? "")) sweep.files = filesId ?? "";
  if (verdict?.files === (s.filesId ?? "")) verdict.files = filesId ?? "";
}

export { linesOf as sweepPanelLines };

const CHECK_PARAMS_SCHEMA = z.object({ only: z.array(z.string()).optional().describe("param names, advanced ones too; default all but advanced") });

async function checkParams(p: Doc, a: z.infer<typeof CHECK_PARAMS_SCHEMA>): Promise<Result> {
  const s = await builtDoc(p);
  if (!("id" in s)) return s;
  if (a.only?.length) {
    const have = (await readPython(s.code)).params.map((x) => x.name);
    const missing = a.only.filter((n) => !have.includes(n));
    if (missing.length) return refused(`no parameter named ${missing.join(", ")}; the program has ${have.join(", ") || "none"}`);
  }
  const t0 = Date.now();
  // The sweep is computed once per version of the program: asked again of the one it last answered for, it is the same
  // answer. The sweep a page ran unasked is in the same slot, but nobody asked for it: it is no last check.
  // Of the parameters it named: an answer of some of them is not one of them all, nor the other way round.
  const kept = sweepState(s);
  const [code, files, only] = [s.code, s.filesId ?? "", a.only?.length ? [...new Set(a.only)].sort().join("\n") : undefined];
  const again = kept.answered?.code === code && kept.answered.files === files && kept.answered.only === only;
  const r = await sweepOf(s, { timeBudgetMs: ASKED_SWEEP_MS, ...(a.only?.length ? { only: a.only } : {}) });
  // One cut short is no answer to give again: the next ask sweeps on (sweep.ts answers).
  kept.answered = r.unfinished || starvedIn(r).length ? undefined : { code, files, ...(only ? { only } : {}) };
  countSweep(s, Date.now() - t0);
  // The benchmark's `checked` column reads this: evidence the check was asked for.
  s.checkedParams = true;
  // What the person marked intended is no problem: said apart, after the rest.
  const { result: verdict, intended } = verdictApart(s, parametricResult(r));
  const problems = verdict.state === "failed" ? verdict.diagnostics.length : verdict.state === "unavailable" ? 1 : 0;
  s.repeatedCheck = again && problems > 0;
  return {
    lines: [
      ...(again ? ["The program has not changed since the last check, so this is the same answer."] : []),
      describeSweep(r, s.intended),
      ...(verdict.state === "unavailable" ? describeUnmet([verdict]) : []),
      ...(intended.length ? [`${INTENDED}:`, ...intended.map((d) => `- ${intendedLine(describe(d))}`)] : []),
    ],
    exit: problems ? FAULTS : OK,
    next: verdict.state === "failed" ? `fix each on the line named — a narrower range, a name where a number was, a derived value${rebuild("check again")}` : verdict.state === "unavailable" ? "nothing to repair: the check was cut short, and nothing it rendered is at fault. check_params again carries on from there; or leave the rest, and say in your reply what was not checked" : "the sliders hold at both ends",
  };
}

/** check_params: the sweep asked for by name, of the parameters named or every one not advanced. */
export const CHECK_PARAMS = {
  schema: CHECK_PARAMS_SCHEMA,
  description: "For a finished part, once, before handing it over: sweep every parameter but the advanced ones (or those named) to its range ends and report dead params, build/mesh/thin-wall faults, and assert refusals with line numbers. Each end is a build; while still changing the part, look with params shows one setting.",
  readOnly: true,
  run: checkParams,
};

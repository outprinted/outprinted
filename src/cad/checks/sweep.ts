/**
 * Parameter sweep orchestration and per-document caching.
 * Drives each turnable parameter to its range ends/options, narrows failing
 * sliders, checks assertion-tied corners, and caches results beside builds.
 */
import { endAhead, leaveRunning } from "../../document/session";
import { aheadSignal } from "../../engine/build/ahead";
import { rendersAtOnce } from "../../engine/build/box";
import { keptBeside, letGoBeside } from "../../engine/build/kept";
import { keepBeside, readBeside } from "../../engine/build/outputs";
import { type Build, type BuildState, isStale } from "../../engine/build/state";
import { stopSignal } from "../../engine/build/stop";
import { formatValue, inferRange, type PanelNote, type Param, type Reading } from "../../engine/params/params";
import { abandonOnAbort, held } from "@platform/shared/process.ts";
import type { ParamValue } from "../../shared/types";
import { refOf, withProject } from "../../store/project";
import { firstActive, inactivePython, readPython, setPython } from "../build123d/program";
import * as cadOps from "../ops";
import { printedAs } from "../print/group";
import {
  alternatives,
  byMachine,
  candidates,
  type Fault,
  identical,
  judge,
  leftAdvanced,
  measure,
  measuredBuild,
  mentioned,
  offeredBy,
  type ParamSweep,
  type Sample,
  sound,
  starvedIn,
  type SweepOptions,
  type SweepReport,
  unmeasured,
  valuesFor,
} from "./sweepJudge";

export type { SweepReport };

/** Renders given to a sweep with no time budget; one with a time budget is held by its deadline alone, so one carried on reaches the parameters the last left. */
const DEFAULT_BUDGET = 24;

/** Wall-clock budget for a sweep the person or the agent asked for, so it answers within ~75 s: variants not finished in time are reported unchecked rather than stalling the turn, and go on rendering, kept for the next ask (`SweepOptions.left`). */
export const ASKED_SWEEP_MS = 75_000;

/** Minimum wall-clock allowance after baseline for the initial round of variants; scales up to `FIRST_ROUND_FACTOR * baseline.ms` (capped at `MAX_FIRST_ROUND_MS`) so slow parts still check their first batch. */
const FINISH_FLOOR_MS = 15_000;
const FIRST_ROUND_FACTOR = 4;
const MAX_FIRST_ROUND_MS = 120_000;

/** TTL for caching an unfinished sweep in memory so page polls do not re-trigger immediately. */
const UNFINISHED_FOR = 60_000;

/** Sidecar cache version (`<key>.sweep8.json`); bump when report semantics change. */
const KEPT_AS = "sweep8";

/** Per-document sweep promise, latest panel verdict, and last `check_params` answer key. */
export const sweepState = keptBeside<{
  sweep?: { code: string; files: string; report: Promise<SweepReport>; verdict?: SweepReport; ahead?: true };
  verdict?: { code: string; files: string; result: SweepReport };
  loaded?: boolean;
  recalled?: Promise<void>;
  answered?: { code: string; files: string; only?: string };
}>("sweep");
type Kept = ReturnType<typeof sweepState>;

/** Sweep a program's parameters in parallel, reusing `shown` as the default baseline when provided. */
export async function sweepProgram(code: string, options: SweepOptions = {}, shown?: Build): Promise<SweepReport> {
  const t0 = Date.now();
  const refine = options.refine ?? 0;
  const read = await readPython(code);
  const panel: PanelNote[] = [];
  for (const p of read.params) {
    if (p.hidden || p.value.kind !== "number" || !p.range) continue;
    if (p.range.min > p.range.max) {
      panel.push({ line: p.line, message: `${p.name} has a reversed range [${p.range.min}:${p.range.max}] — min must be <= max` });
    } else if (p.range.step !== undefined && p.range.step <= 0) {
      panel.push({ line: p.line, message: `${p.name} has a non-positive step (${p.range.step}) — step must be > 0` });
    } else if (p.value.value < p.range.min || p.value.value > p.range.max) {
      panel.push({ line: p.line, message: `${p.name} defaults to ${p.value.value}, outside its declared range [${p.range.min}:${p.range.max}]` });
    }
  }
  const { sweep, skipped } = candidates(read.params, options);
  const chosen = sweep.filter((p) => !options.only || options.only.includes(p.name));
  if (options.only) for (const p of sweep) if (!options.only.includes(p.name)) skipped.push({ name: p.name, why: "not asked for" });

  const defaults: ParamValue = { kind: "string", value: "default" };
  const deadline = t0 + (options.timeBudgetMs ?? Infinity);
  // The same at every setting: none of the print is swept (sweepJudge.ts candidates).
  const as = printedAs(read);
  const baseline: Sample = shown ? await measuredBuild(shown, defaults, "the defaults", as) : await measure(code, defaults, "the defaults", as);
  let renders = shown ? 0 : 1;

  if (!baseline.ok) {
    return { baseline, swept: [], skipped, panel, still: [], renders, ms: Date.now() - t0, budgetMs: options.timeBudgetMs, ...(baseline.unfinished ? { unfinished: true as const } : {}) };
  }
  const slots = aheadSignal() ? 1 : rendersAtOnce();
  // Idle ahead sweeps are governed by engine CPU time and ended by `endAhead` when asked work starts (ahead.ts), so never cut them by wall clock.
  const budgetCut = Number.isFinite(deadline) && !aheadSignal() ? new AbortController() : undefined;
  const firstRoundFloor = Math.min(MAX_FIRST_ROUND_MS, Math.max(FINISH_FLOOR_MS, Math.round(baseline.ms * FIRST_ROUND_FACTOR)));
  const finishAt = budgetCut ? Math.max(deadline, Date.now() + firstRoundFloor) : Infinity;
  // What renders as the time runs out goes on, nobody waiting on it: ended, a part whose one render takes longer than a check is given would start it over at each ask, and never be checked.
  const rendering = new Set<Promise<unknown>>();
  const left = new AbortController();
  const budgetTimer = budgetCut
    ? setTimeout(() => {
        budgetCut.abort();
        if (rendering.size) options.left?.(left, Promise.allSettled(rendering));
      }, Math.max(0, finishAt - Date.now()))
    : undefined;
  budgetTimer?.unref();
  const exhausted = () => !!budgetCut?.signal.aborted;
  // Serialize concurrent renders of identical source code so colliding gated-parameter variants share the cached build.
  const building = new Map<string, Promise<unknown>>();
  const untilCut = <T>(work: Promise<T>): Promise<T | undefined> => abandonOnAbort(work, budgetCut?.signal).catch((e: unknown) => (exhausted() ? undefined : Promise.reject(e)));
  const measureOne = async (src: string, value: ParamValue, literal: string, against?: Sample): Promise<Sample | undefined> => {
    const prev = building.get(src);
    if (prev) await untilCut(prev);
    const stop = stopSignal();
    if (exhausted() && !stop?.aborted) return undefined;
    const run = measure(src, value, literal, as, against, stop ? AbortSignal.any([stop, left.signal]) : left.signal);
    const done = run.then(
      () => undefined,
      () => undefined,
    ).then(() => {
      rendering.delete(done);
      if (building.get(src) === run) building.delete(src);
    });
    building.set(src, run);
    rendering.add(done);
    return untilCut(run);
  };
  try {
    const budget = options.budget ?? (options.timeBudgetMs !== undefined ? Infinity : DEFAULT_BUDGET);

    const idle = await inactivePython(read)();
    const switchOn = async (p: Param): Promise<{ src: string; under: string } | null> => {
      const controls = read.params.filter((c) => c.name !== p.name && !c.hidden);
      const trials: Array<{ pairs: Array<readonly [Param, ParamValue]>; setting: Record<string, ParamValue> }> = [];
      for (const c of controls) {
        for (const v of alternatives(c)) trials.push({ pairs: [[c, v]], setting: { [c.name]: v } });
      }
      // Try activating doubly-gated parameters (e.g. `has_lid = True` and `lid_style = "hinged"`) using boolean/choice pairs.
      const switches = controls.filter((c) => c.value.kind === "bool" || (c.options?.length ?? 0) > 1).slice(0, 8);
      for (let i = 0; i < switches.length; i++) {
        const a = switches[i]!;
        for (const va of alternatives(a)) {
          for (let j = i + 1; j < switches.length; j++) {
            const b = switches[j]!;
            for (const vb of alternatives(b)) trials.push({ pairs: [[a, va], [b, vb]], setting: { [a.name]: va, [b.name]: vb } });
          }
        }
      }
      const hit = await firstActive(read, p.name, trials.map((t) => t.setting));
      if (hit < 0) return null;
      const { pairs } = trials[hit]!;
      return { src: setPython(code, pairs), under: pairs.map(([c, v]) => `${c.name} = ${formatValue(v)}`).join(", ") };
    };

    const plan: Array<{ p: Param; values: ParamValue[]; whole: boolean; src: string; under?: string }> = [];
    const unreached: Param[] = [];
    const settings = new Map<string, string>();
    const programsAt = new Map<string, Reading>();
    let left = budget - renders;
    for (const chosenParam of chosen) {
      let p = chosenParam;
      let src = code;
      let under: string | undefined;
      if (idle.has(p.name)) {
        const on = await switchOn(p);
        if (!on) {
          unreached.push(p);
          continue;
        }
        if (!settings.has(on.src)) {
          if (left <= 1) {
            skipped.push({ name: p.name, why: "no budget left" });
            continue;
          }
          settings.set(on.src, on.under);
          left--;
        }
        ({ src, under } = on);
        let at = programsAt.get(src);
        if (!at) programsAt.set(src, (at = await readPython(src)));
        p = at.params.find((x) => x.name === p.name)!;
      }
      const wanted = valuesFor(p);
      const values = wanted.slice(0, Math.max(0, left));
      if (!values.length) {
        skipped.push({ name: p.name, why: left <= 0 ? "no budget left" : "nothing to vary" });
        continue;
      }
      left -= values.length;
      plan.push({ p, values, whole: values.length === wanted.length, src, under });
      if (values.length < wanted.length) skipped.push({ name: p.name, why: "partly checked, no budget left" });
    }

    const bases = new Map<string, Sample>([[code, baseline]]);
    const settingSrcs = [...settings.keys()];
    const settingBase = (src: string) => measureOne(src, defaults, `the defaults with ${settings.get(src)}`);
    const flat = plan.flatMap(({ p, values, src, under }) => values.map((value) => ({ p, value, src, under })));
    const literalOf = ({ p, value, under }: { p: Param; value: ParamValue; under?: string }) => `${p.name} = ${formatValue(value)}${under ? ` with ${under}` : ""}`;
    const settingBases = await withinAllowance(settingSrcs, deadline, settingBase, slots, exhausted);
    settingSrcs.forEach((src, i) => {
      if (settingBases[i]) bases.set(src, settingBases[i]);
    });
    renders += settingBases.filter(Boolean).length;

    const results = await withinAllowance(
      flat,
      deadline,
      async (item) => (bases.has(item.src) ? measureOne(setPython(item.src, [[item.p, item.value]]), item.value, literalOf(item), bases.get(item.src)) : undefined),
      slots,
      exhausted,
    );
    renders += results.filter(Boolean).length;

    const swept: ParamSweep[] = [];
    const behind: Array<{ p: Param; src: string; base: Sample }> = [];
    const testedRanges: Array<{ min: number; max: number } | null> = [];
    let at = 0;
    for (const { p, values, whole: allValues, src, under } of plan) {
      const base = bases.get(src)!;
      const samples = results
        .slice(at, at + values.length)
        .filter((s): s is Sample => s !== undefined)
        .map((s) => ({ ...s, faults: judge(s, base, offeredBy(p)) }));
      at += values.length;
      if (samples.length < values.length && !skipped.some((x) => x.name === p.name && /budget/.test(x.why)))
        skipped.push({ name: p.name, why: samples.length ? "partly checked, no budget left" : "no budget left" });
      if (!samples.length) continue;
      const r = p.value.kind === "number" ? inferRange(p) : { min: 0, max: 0 };
      const faults: Fault[] = samples.flatMap((s) => s.faults);

      // Only flag "dead" when every planned value actually rendered and built without refusal.
      const built = samples.filter((s) => s.ok && !s.refusal);
      if (allValues && samples.length === values.length && built.length && built.every((s) => identical(s, base))) {
        faults.unshift({
          kind: "dead",
          message: mentioned(read, p)
            ? `${p.name} changes nothing${under ? `, even with ${under}` : ""}: nothing the geometry uses depends on it`
            : `${p.name} is never used: the name appears nowhere below its own line`,
        });
      }
      // The value it is at was built, as the baseline; past the range's ends it is the person's own, which the panel says the checks did not sample.
      const rendered = p.value.kind === "number" && p.value.value >= r.min && p.value.value <= r.max ? [p.value.value] : [];
      for (const s of samples) if (s.value.kind === "number") rendered.push(s.value.value);
      const tested = rendered.length ? { min: Math.min(...rendered), max: Math.max(...rendered) } : null;

      const whole = p.value.kind === "number" && samples.every(sound);
      swept.push({
        name: p.name,
        group: p.group,
        line: p.line,
        range: r,
        annotated: !!p.range,
        slider: p.value.kind === "number" && !p.options?.length,
        under,
        samples,
        faults,
        domain: whole ? tested : null,
      });
      behind.push({ p, src, base });
      testedRanges.push(tested);
    }

    // Second pass: bisect failing numeric sliders in parallel using remaining budget.
    let allowance = Math.max(0, budget - renders);
    const work = swept
      .map((s, i) => ({ s, p: behind[i].p, i }))
      .filter(({ s, p }) => Date.now() < deadline && !exhausted() && refine > 0 && p.value.kind === "number" && !p.options?.length && s.domain === null && !s.samples.some((x) => x.unfinished))
      .map(({ s, p, i }) => {
        const steps = Math.min(refine, Math.floor(allowance / 2));
        allowance -= steps * 2;
        return { s, p, i, steps };
      })
      .filter(({ steps }) => steps > 0);

    const narrowed = await withinAllowance(work, deadline, ({ s, p, i, steps }) => narrow(behind[i].src, p, s.samples, testedRanges[i] ?? s.range, behind[i].base, steps, deadline, exhausted, measureOne), slots, exhausted);
    work.forEach(({ i }, n) => {
      if (!narrowed[n]) return;
      swept[i].domain = narrowed[n].domain;
      renders += narrowed[n].renders;
    });

    // Third pass: test corners of annotated slider pairs referenced by the same assertion.
    const corners = tiedCorners(
      read,
      swept.map((s, i) => ({ s, ...behind[i] })).filter(({ s, p, src }) => src === code && s.annotated && p.value.kind === "number" && !p.options?.length),
    );
    const cornerSamples = await withinAllowance(
      corners.slice(0, Math.max(0, budget - renders)),
      deadline,
      ({ a, b, va, vb }) =>
        measureOne(
          setPython(code, [
            [a.p, va],
            [b.p, vb],
          ]),
          va,
          `${a.p.name} = ${formatValue(va)} with ${b.p.name} = ${formatValue(vb)}`,
          baseline,
        ),
      slots,
      exhausted,
    );
    corners.forEach(({ a }, n) => {
      const s = cornerSamples[n];
      if (!s) return;
      renders++;
      // Refused by the program's own assertion: what the guide has it write one for (guide.ts "Say the couplings out loud"), and no fault.
      if (!s.refusal) a.s.faults.push(...judge(s, baseline, "range"));
    });

    // Append gated parameters after narrowing so `swept` and `behind` stay aligned by index.
    for (const p of unreached) {
      swept.push({
        name: p.name,
        group: p.group,
        line: p.line,
        range: p.value.kind === "number" ? inferRange(p) : { min: 0, max: 0 },
        annotated: !!p.range,
        slider: p.value.kind === "number" && !p.options?.length,
        samples: [],
        faults: [
          {
            kind: "gated",
            message: `${p.name} changes nothing at these settings: the defaults switch off everything that reads it, and no single other setting switches it on, so nothing here has checked it — not a fault, but not checked either`,
          },
        ],
        domain: null,
      });
    }
    const unfinished = [...settingBases, ...results, ...cornerSamples, ...narrowed].some((s) => s?.unfinished);
    const built = [baseline, ...settingBases, ...results, ...cornerSamples].filter((x): x is Sample => !!x?.ok && !x.refusal);
    // An advanced parameter left unswept still counts as everywhere: a knob on a feature the part has seldom sets a motion
    // going, and most parts have one, which would otherwise leave a motion that moves nothing unsaid in nearly every part.
    const everywhere = !unfinished && !unreached.length && !skipped.some((x) => /budget|not asked/.test(x.why));
    const still = everywhere ? (baseline.still ?? []).filter((m) => built.every((x) => x.still?.some((y) => y.name === m.name))) : [];
    const motionless = still.map(({ name, line }) => ({
      name,
      line,
      message: `${name} moves no piece at any setting${built.length > 1 ? ` of the ${built.length} built` : ""}: it moves pieces the build shows by setting their location, and none moves; it is not played`,
    }));
    return { baseline, swept, skipped, panel, still: motionless, renders, ms: Date.now() - t0, budgetMs: options.timeBudgetMs, ...(unfinished ? { unfinished: true as const } : {}) };
  } finally {
    clearTimeout(budgetTimer);
    // Ended by a fault, not by its time: nothing of it goes on.
    if (!exhausted()) left.abort();
    budgetCut?.abort();
  }
}

/** Run up to `slots` items in parallel, stopping new starts past `deadline` after the initial round. */
async function withinAllowance<T, R>(
  items: readonly T[],
  deadline: number,
  run: (item: T) => Promise<R>,
  slots: number,
  exhausted: () => boolean,
): Promise<Array<R | undefined>> {
  const results: Array<R | undefined> = Array(items.length).fill(undefined);
  let next = 0;
  await Promise.all(
    Array.from({ length: slots }, async () => {
      while (next < items.length && !stopSignal()?.aborted && !exhausted() && (next < slots || Date.now() < deadline)) {
        const i = next++;
        results[i] = await run(items[i]);
      }
    }),
  );
  return results;
}

/** Sound end-pairs for every pair of swept parameters referenced together by an assertion. */
function tiedCorners(
  read: Reading,
  swept: ReadonlyArray<{ s: ParamSweep; p: Param }>,
): Array<{ a: { s: ParamSweep; p: Param }; b: { s: ParamSweep; p: Param }; va: ParamValue; vb: ParamValue }> {
  const names = swept.map((x) => x.p.name);
  const byName = new Map(swept.map((x) => [x.p.name, x]));
  const worked = new Map(read.derived.map((d) => [d.name, d.reads]));
  const reads = (name: string, seen: Set<string>): string[] => {
    if (names.includes(name)) return [name];
    const of = worked.get(name);
    if (of === undefined || seen.has(name)) return [];
    seen.add(name);
    return of.flatMap((n) => reads(n, seen));
  };
  const pairs = new Map<string, [string, string]>();
  for (const asserted of read.asserts) {
    const tied = [...new Set(asserted.flatMap((n) => reads(n, new Set())))].sort((x, y) => names.indexOf(x) - names.indexOf(y));
    for (let i = 0; i < tied.length; i++) for (let j = i + 1; j < tied.length; j++) pairs.set(`${tied[i]} ${tied[j]}`, [tied[i], tied[j]]);
  }
  const ends = (samples: readonly Sample[]) => samples.filter(sound).filter((s) => !s.refusal).map((s) => s.value);
  return [...pairs.values()].flatMap(([na, nb]) => {
    const a = byName.get(na)!,
      b = byName.get(nb)!;
    return ends(a.s.samples).flatMap((va) => ends(b.s.samples).map((vb) => ({ a, b, va, vb })));
  });
}

/** Bisect each failing end of a numeric slider toward its default to find the widest sound domain. */
async function narrow(
  code: string,
  p: Param,
  samples: Sample[],
  range: { min: number; max: number },
  baseline: Sample,
  steps: number,
  deadline: number,
  exhausted: () => boolean,
  measureOne: (src: string, value: ParamValue, literal: string, against?: Sample) => Promise<Sample | undefined>,
): Promise<{ domain: { min: number; max: number } | null; renders: number; unfinished?: true }> {
  if (p.value.kind !== "number") return { domain: null, renders: 0 };
  const here = p.value.value;
  let renders = 0;
  let unfinished = false;
  const at = async (v: number) => {
    if (Date.now() >= deadline || stopSignal()?.aborted || exhausted()) return undefined;
    const s = await measureOne(setPython(code, [[p, { kind: "number", value: v }]]), { kind: "number", value: v }, `${p.name} = ${v}`, baseline);
    if (!s) return undefined;
    renders++;
    unfinished ||= !!s.unfinished;
    if (s.unfinished) return undefined;
    return sound({ ...s, faults: judge(s, baseline, offeredBy(p)) });
  };
  const edge = async (bad: number) => {
    let good = here;
    let ill = bad;
    for (let i = 0; i < steps; i++) {
      const mid = !p.whole ? (good + ill) / 2 : ill > good ? Math.floor((good + ill) / 2) : Math.ceil((good + ill) / 2);
      if (mid === good || Math.abs(mid - good) < Math.abs(range.max - range.min) * 0.02) break;
      const measured = await at(mid);
      if (measured === undefined) break;
      if (measured) good = mid;
      else ill = mid;
    }
    // Round to 3 decimals only when the rounded value stays strictly between default and `ill`.
    const r = Math.round(good * 1000) / 1000;
    return (r - ill) * (here - ill) > 0 && (r - here) * (ill - here) >= 0 ? r : good;
  };
  const low = samples.find((s) => s.value.kind === "number" && s.value.value < here);
  const high = samples.find((s) => s.value.kind === "number" && s.value.value > here);
  const min = low && !sound(low) ? await edge(range.min) : range.min;
  const max = high && !sound(high) ? await edge(range.max) : range.max;
  return { domain: max > min ? { min, max } : null, renders, ...(unfinished ? { unfinished: true as const } : {}) };
}

/**
 * Whether a sweep answers an ask. One its time ran out on answers only an ask
 * that `waited` on it while it ran, with no more time of its own: an ask
 * after it sweeps on, the renders it made read back. Nor does one that left
 * the advanced parameters answer an ask that wants them.
 */
function answers(r: SweepReport, options: SweepOptions, waited: boolean): boolean {
  if (r.unfinished || (options.advanced && leftAdvanced(r))) return false;
  if (!starvedIn(r).length) return true;
  return waited && options.timeBudgetMs !== undefined && (r.budgetMs ?? 0) >= options.timeBudgetMs;
}

/** Sweep a document's current program once per version, backed by memory and sidecar disk cache. */
export async function sweepOf(s: BuildState, options: SweepOptions = {}): Promise<SweepReport> {
  const project = refOf({ filesId: s.filesId, linked: s.shown?.linked });
  const shown = s.shown && !isStale(s) ? s.shown : undefined;
  const sweep = () => withProject(project, () => sweepProgram(s.code, { refine: 2, left: (stop, done) => leaveRunning(s, stop, done), ...options }, shown));
  if (options.only?.length) return sweep();
  const files = s.filesId ?? "";
  const kept = sweepState(s);
  const ahead = !!aheadSignal();

  for (let was = kept.sweep; was?.code === s.code && was.files === files; was = kept.sweep) {
    if (!ahead && was.ahead && !was.verdict) {
      endAhead(s, "check");
      break;
    }
    const waited = !was.verdict && !was.ahead;
    const cached = await was.report.catch(() => null);
    if (cached && answers(cached, options, waited)) return cached;
    if (kept.sweep === was) break;
  }
  const sweeping = (async () => {
    const key = await cadOps.keyOf(s);
    const stored = key ? ((await readBeside(key, KEPT_AS)) as SweepReport | null) : null;
    if (stored && answers(stored, options, false)) return stored;
    const swept = await sweep();
    if (key && swept.baseline.ok && !swept.unfinished && !stopSignal()?.aborted && !(ahead && starvedIn(swept).length)) keepBeside(key, KEPT_AS, swept);
    return swept;
  })().catch((e: unknown): SweepReport => {
    console.error("[cad] the parameter sweep could not run:", e instanceof Error ? e.message : e);
    return {
      baseline: byMachine(unmeasured({ kind: "string", value: "default" }, "the defaults", 0), e),
      swept: [],
      skipped: [],
      panel: [],
      still: [],
      renders: 0,
      ms: 0,
      budgetMs: options.timeBudgetMs,
      unfinished: true,
    };
  });
  const report = held(sweeping, (mine) => letGoBeside(kept, "sweep", (e) => e?.report === mine), (r) => (stopSignal()?.aborted ? 0 : r.unfinished ? UNFINISHED_FOR : Infinity));
  const entry: NonNullable<Kept["sweep"]> = { code: s.code, files, report, ...(ahead ? { ahead: true as const } : {}) };
  kept.sweep = entry;
  report.then(
    (r) => {
      if (stopSignal()?.aborted) return;
      entry.verdict = r;
      if (kept.sweep === entry) kept.verdict = { code: entry.code, files: entry.files, result: r };
    },
    () => undefined,
  );
  return report;
}

/** Populate the panel verdict from disk for a reloaded document without starting a new sweep. */
export async function recalled(s: BuildState): Promise<void> {
  const kept = sweepState(s);
  const { shown } = s;
  if (!kept.loaded || kept.verdict || !shown) return kept.recalled;
  kept.recalled ??= readBeside(shown.output, KEPT_AS).then(
    (stored) => {
      if (stored) kept.verdict ??= { code: shown.code, files: shown.filesId ?? "", result: stored as SweepReport };
    },
    () => void (kept.recalled = undefined),
  );
  return kept.recalled;
}

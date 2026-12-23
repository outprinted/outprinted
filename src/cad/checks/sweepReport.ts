import { fmt, formatNumber, plural } from "@platform/shared/fmt.ts";
import type { Checked, PanelLines } from "../../engine/checks/check";
import { firstSentence } from "../../engine/checks/checks";
import { markOf } from "../../engine/checks/intended";
import { formatValue, type Param, type Reading, shapeOf } from "../../engine/params/params";
import type { CheckItem, Intended, Panel, PanelParam } from "../../shared/types";
import { recalled, sweepState } from "./sweep";
import { type FaultKind, isPanelFault, leftAdvanced, type ParamSweep, type Refused, starvedIn, type SweepReport } from "./sweepJudge";

/**
 * Formatting a `SweepReport` for all three consumers: the agent summary
 * (`describeSweep`), the parameter panel (`linesOf`), and the status bar
 * (`sweepChecks`).
 */

const baselineError = (r: SweepReport): string | undefined => (r.baseline.ok ? undefined : (r.baseline.error ?? "the program does not build"));

const sampledOf = (p: ParamSweep): string[] => p.samples.map((x) => formatValue(x.value));

function whereIs(p: ParamSweep): string {
  const narrowed = p.domain && (p.domain.min !== p.range.min || p.domain.max !== p.range.max);
  return [
    `line ${p.line}`,
    p.group ? `group ${p.group}` : "",
    !p.slider ? "" : p.annotated ? `range [${p.range.min}, ${p.range.max}]` : `range guessed — the program writes none; the panel offers [${p.range.min}, ${p.range.max}]`,
    narrowed ? `builds within [${p.domain!.min}, ${p.domain!.max}]` : "",
  ]
    .filter(Boolean)
    .join(", ");
}

/** Concise sweep summary for the model, excluding faults marked intended; with the advanced parameters it left, where it swept others. */
export function describeSweep(r: SweepReport, marks?: readonly Intended[]): string {
  const said = summary(r, marks);
  const advanced = r.skipped.filter((x) => x.why === "advanced").map((x) => x.name);
  return r.baseline.ok && r.swept.length && advanced.length ? `${said}\nNot swept, being advanced: ${advanced.join(", ")}; check_params sweeps one named in only.` : said;
}

function summary(r: SweepReport, marks?: readonly Intended[]): string {
  if (!r.baseline.ok)
    return r.baseline.unfinished
      ? `The sweep could not render the program as written (${r.baseline.error ?? "the build server did not finish"}): nothing was swept, and that says nothing of the program. Check again in a moment.`
      : `The program does not build as written: ${r.baseline.error ?? "render failed"}`;
  const lines: string[] = [];
  const rank: FaultKind[] = ["dead", "broke", "empty", "nonmanifold", "bodies", "sitting", "refused", "thin", "gated"];
  const marked = (p: SweepReport["swept"][number], f: { kind: string }) => !!markOf(marks, { kind: `sweep-${f.kind}`, place: p.name });
  const all = r.swept.flatMap((p) => p.faults.filter((f) => !marked(p, f)).map((f) => ({ ...f, at: whereIs(p) })));
  const anyMarked = r.swept.some((p) => p.faults.some((f) => marked(p, f)));
  const faults = all.filter((f) => f.kind !== "guessed" && f.kind !== "unfinished" && f.kind !== "moves").sort((a, b) => rank.indexOf(a.kind) - rank.indexOf(b.kind));
  const seen = all.filter((f) => f.kind === "guessed");
  const moving = all.filter((f) => f.kind === "moves");
  const unrendered = all.filter((f) => f.kind === "unfinished");
  const starved = starvedIn(r);
  const alsoSeen = [
    ...(moving.length
      ? [
          `Also seen, settings that only move pieces apart (not faults: where moving them is the setting's job, a gap or a stroke, say so; else place each piece from the one it sat with, so it follows it): ${moving
            .slice(0, 4)
            .map((f) => f.message)
            .join("; ")}${moving.length > 4 ? `; …and ${moving.length - 4} more` : ""}`,
        ]
      : []),
    ...(seen.length
      ? [
          `Also seen at the ends of ranges the panel guessed (not faults — write a range, or keep the value off the panel): ${seen
            .slice(0, 4)
            .map((f) => f.message)
            .join("; ")}${seen.length > 4 ? `; …and ${seen.length - 4} more` : ""}`,
        ]
      : []),
    ...(unrendered.length
      ? [
          `Not checked, the build server not having rendered ${unrendered.length > 1 ? "them" : "it"} (check again in a moment): ${unrendered
            .slice(0, 4)
            .map((f) => f.message)
            .join("; ")}${unrendered.length > 4 ? `; …and ${unrendered.length - 4} more` : ""}`,
        ]
      : []),
    ...(starved.length
      ? [
          `Not checked yet, the time a check is given having run out first (nothing to repair; asked again, the check carries on from here): ${starved
            .map((x) => (/partly/.test(x.why) ? `${x.name} at one end of its range only` : x.name))
            .join(", ")}`,
        ]
      : []),
  ];
  const missing = r.panel.map((n) => `- off the panel: ${n.message}`);
  const still = r.still.filter((m) => !markOf(marks, { kind: "sweep-still", place: m.name })).map((m) => `- ${m.message} (line ${m.line})`);
  if (!faults.length && !still.length && missing.length) return [`${plural(missing.length, "control")} the panel cannot show:`, ...missing, "Fix each at the line named.", ...alsoSeen].join("\n");
  if (!faults.length && !still.length) {
    const names = r.swept.map((s) => (s.under ? `${s.name} with ${s.under}` : s.name));
    if (names.length && (alsoSeen.length || anyMarked))
      return [
        `Swept ${plural(names.length, "parameter")} in ${r.renders} renders; no problems${unrendered.length || starved.length ? " in what was rendered" : ""}${anyMarked ? " but what is marked intended" : ""}.`,
        ...alsoSeen,
      ].join("\n");
    if (names.length) {
      return `Swept ${plural(names.length, "parameter")} (${names.join(", ")}) across ${names.length > 1 ? "their ranges" : "its range"}: the part builds at every value, one closed surface throughout. Nothing to fix.`;
    }
    if (starved.length) return ["Swept no parameter: the time a check is given ran out first.", ...alsoSeen].join("\n");
    return r.skipped.length
      ? `Nothing to sweep: ${r.skipped.map((s) => `${s.name} (${s.why})`).join(", ")}.`
      : "No turnable parameters: the program has no top-level literals to sweep.";
  }
  lines.push(`Swept ${plural(r.swept.length, "parameter")} in ${r.renders} renders; ${plural(faults.length + missing.length + still.length, "problem")}:`);
  lines.push(...missing, ...still);
  for (const f of faults.slice(0, 8)) lines.push(`- ${f.message} (${f.at})`);
  if (faults.length > 8) lines.push(`- …and ${faults.length - 8} more`);
  lines.push(...alsoSeen);
  lines.push(
    `Fix each one at its source: a dead parameter means the geometry is using a number where it should be using the name — or the parameter should not be there at all; a piece that sits otherwise with another than at the defaults is placed where it does not follow the piece it sits on or in — place it from that piece, so it goes where that piece goes at every value; a value that breaks or goes thin means either the geometry must handle it or the range is wrong, so narrow the \`# [min:step:max]\` annotation, or add assert naming the constraint; a value your own assert refuses inside your own range means the two contradict each other — narrow the annotation to what the assert allows, or derive the dependent dimension so the combination cannot arise; and a motion that moves no piece at any setting moves a copy, or a piece no setting shows — move the pieces build() shows, or delete the motion.`,
  );
  return lines.join("\n");
}

/** The sweep's lines in the panel of the program `read`, its texts read through `readOf`. */
export async function linesOf(s: Checked, { read, readOf }: { read: Reading; readOf(code: string): Promise<Reading> }): Promise<PanelLines> {
  await recalled(s);
  const { verdict } = sweepState(s);
  const checks = new Map((verdict?.result.swept ?? []).map((c) => [c.name, c]));
  return {
    ...(verdict ? { over: sweepLine(read, await readOf(verdict.code), verdict.result, verdict.files !== (s.filesId ?? "")) } : {}),
    under: (p) => {
      const c = checks.get(p.name);
      return c && checkOf(p, c);
    },
  };
}

function checkOf(p: Param, c: ParamSweep): NonNullable<PanelParam["check"]> {
  const { value: v, unit } = p;
  const dead = c.faults.some((f) => f.kind === "dead");
  const domain = c.domain ? ([c.domain.min, c.domain.max] as const) : null;
  const outside = !!domain && v.kind === "number" && (v.value < domain[0] || v.value > domain[1]);
  // A span only means something for a plain number; a choice and a toggle have values, not a range between them.
  const span = domain && v.kind === "number" && !p.options ? domain : null;
  const sampled = sampledOf(c);
  const tried = c.samples.flatMap((x) => (x.value.kind === "number" ? [x.value.value] : []));
  // A dead parameter builds everywhere, so a span drawn for it would only tell the user the slider works — the opposite of what is wrong with it.
  const track = span && !dead ? { track: { built: span, swept: [Math.min(span[0], ...tried), Math.max(span[1], ...tried)] as const } } : {};
  if (!c.faults.length) {
    // Every option only where every other one was built: one the sweep's time ran out before is not said to build.
    const every = !p.options || sampled.length >= p.options.length - 1;
    const text = span ? `✓ Builds at ${formatNumber(span[0])} and ${formatNumber(span[1])}${unit ? ` ${unit}` : ""}` : every ? "✓ Every option builds" : `✓ Builds at ${sampled.join(", ")}`;
    return { ok: true, text, ...(sampled.length ? { title: `Sampled at ${sampled.join(", ")}, with the other parameters at their defaults` } : {}), ...track, dead, outside };
  }
  const broken = c.faults.find((f) => f.kind !== "dead");
  const builds = span ? `Builds from ${formatNumber(span[0])} to ${formatNumber(span[1])}${unit ? ` ${unit}` : ""}` : "";
  const text = broken?.refusal
    ? [...(builds ? [`${builds}.`] : []), ...refusals(c.faults.flatMap((f) => f.refusal ?? []), unit)].join(" ")
    : broken
      ? `${builds ? `${builds}; ` : ""}${broken.message.replace(/^[^:]+:\s*/, "")}`
      : c.faults[0].message.replace(/^\S+\s/, "");
  return { ok: false, text, title: c.faults.map((f) => f.message).join("\n"), ...track, dead, outside };
}

function refusals(refused: readonly Refused[], unit: string | undefined): string[] {
  const reasons = new Map<string, string[]>();
  for (const { value, why, line } of refused) {
    const reason = `${why.replace(/\.$/, "")}${line ? ` (line ${line})` : ""}`;
    reasons.set(reason, [...(reasons.get(reason) ?? []), unit && Number.isFinite(Number(value)) ? `${value} ${unit}` : value]);
  }
  return [...reasons].map(([reason, values]) => `The program refuses ${values.join(" and ")}: ${reason}.`);
}

function sweepLine(read: Reading, swept: Reading, report: SweepReport, filesMoved: boolean): NonNullable<Panel["sweep"]> {
  const stale = filesMoved || (swept !== read && shapeOf(swept) !== shapeOf(read));
  const error = baselineError(report);
  const faulty = report.swept.filter((c) => c.faults.some(isPanelFault)).length;
  const note = stale
    ? undefined
    : error
      ? { text: `Ranges not checked: ${error}`, warn: true, failed: true }
      : faulty
        ? { text: report.swept.length === 1 ? "The sampled parameter has a problem at a range end." : `${faulty} of ${report.swept.length} sampled parameters ${faulty === 1 ? "has" : "have"} a problem at a range end.`, warn: true }
        : undefined;
  // Sampled only once whole: one its time ran out on, or a value of which the build server did not render, Check ranges sweeps on.
  const whole = !starvedIn(report).length && !report.swept.some((c) => c.faults.some((f) => f.kind === "unfinished"));
  const sampled = !stale && !error && whole ? `One parameter at a time, set to the ends of its range with the others at their defaults — ${report.renders} renders. Values in between and combinations were not rendered.` : undefined;
  return { stale, ...(sampled ? { sampled } : {}), ...(sampled && leftAdvanced(report) ? { unswept: true as const } : {}), ...(note ? { note } : {}) };
}

/** Status bar check items derived directly from a `SweepReport`. */
export function sweepChecks(sweep: SweepReport | null | undefined, stale = false): CheckItem[] {
  if (!sweep) return [];
  const old = stale ? " (for an earlier version of the program)" : "";
  const error = baselineError(sweep);
  if (error) return [{ id: "sweep", level: "info", title: `Ranges not checked: ${firstSentence(error)}` }];
  const items: CheckItem[] = [];
  for (const p of sweep.swept) {
    const sampled = sampledOf(p);
    for (const [i, f] of p.faults.entries()) {
      const own =
        f.kind === "dead"
          ? `${p.name} changes nothing`
          : f.kind === "gated"
            ? `${p.name} not checked: no single setting switches it on`
            : f.kind === "unfinished"
              ? `${p.name} not checked: the build server did not render it`
              : f.kind === "moves"
                ? `${p.name} moves pieces apart`
                : undefined;
      const title = own ?? firstSentence(f.message);
      const rest = own || title.endsWith("…") ? f.message : f.message.slice(title.length).replace(/^[\s.;—]+/, "");
      items.push({
        id: `param:${p.name}:${i}`,
        // Of an earlier program, a fault is said and not counted: the build on screen was not swept, and Fix sends what the checks flag on it.
        level: stale || !isPanelFault(f) ? "info" : "warn",
        param: p.name,
        title,
        ...(rest || old ? { detail: `${rest}${rest && sampled.length ? `. Sampled: ${sampled.join(", ")}` : ""}${old}.`.trimStart() } : {}),
        // As the sweep's verdict names it (parameters.ts parametricResult), so one mark covers both.
        fault: { kind: `sweep-${f.kind}`, place: p.name },
      });
    }
  }
  for (const m of sweep.still) items.push({ id: `still:${m.name}`, level: stale ? "info" : "warn", title: `${m.name} moves nothing at any setting`, detail: `${m.message}${old}.`, fault: { kind: "sweep-still", place: m.name } });
  const starved = starvedIn(sweep);
  // Swept with nothing to sample: said, so the status bar does not take it for a sweep not run.
  if (!sweep.swept.length && !starved.length) return [{ id: "sweep", level: "ok", title: `No parameter to sample${old}`, ...(sweep.skipped.length ? { detail: `Left alone: ${sweep.skipped.map((s) => `${s.name} (${s.why})`).join(", ")}.` } : {}) }];
  // A setting that only moves pieces apart is said, and is no fault.
  const clean = sweep.swept.filter((p) => p.faults.every((f) => f.kind === "moves"));
  // One the time ran out on after its first value is said so, not passed as one set to both ends.
  const partly = starved.filter((s) => /partly/.test(s.why)).map((s) => s.name);
  if (sweep.swept.length && clean.length === sweep.swept.length && !sweep.still.length) {
    items.unshift({
      id: "sweep",
      level: "ok",
      title: `Sampled checks passed: ${[...(clean.length > partly.length ? [plural(clean.length - partly.length, "parameter")] : []), ...(partly.length ? [`${partly.join(", ")} at one end only`] : [])].join(", and ")}${old}`,
      detail: `Each parameter was set to the ends of its range${partly.length ? ` (${partly.join(", ")} to one end only, the time running out)` : ""}, one at a time with the others at their defaults, and the part rendered sound at every sample (${plural(sweep.renders, "render")}). Values in between and combinations of parameters were not rendered, and a render cannot show fit or strength.${sampledList(sweep)}`,
    });
  } else if (sweep.swept.length) {
    items.push({ id: "sweep", level: "info", title: `Sampled ${plural(sweep.swept.length, "parameter")}, ${clean.length} without faults${old}`, detail: `One parameter at a time, at the ends of its range (${plural(sweep.renders, "render")}).${sampledList(sweep)}` });
  }
  if (starved.length) {
    items.push({ id: "sweep:budget", level: "info", title: `${plural(starved.length, "parameter")} not sampled: time budget ran out`, detail: `${starved.map((s) => s.name).join(", ")}${sweep.budgetMs ? ` — the automatic check stops after about ${fmt(sweep.budgetMs / 1000, 1)} s` : ""}. Check ranges runs the rest.` });
  }
  return items;
}

function sampledList(sweep: SweepReport): string {
  const lines = sweep.swept.flatMap((p) => {
    const sampled = sampledOf(p);
    return sampled.length ? [`${p.name}: ${sampled.join(", ")}`] : [];
  });
  return lines.length ? ` Sampled — ${lines.join("; ")}.` : "";
}

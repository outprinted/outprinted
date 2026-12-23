import { z } from "zod";
import { builtDoc, type Doc, FAULTS, OK, rebuild, refused, type Result } from "../../commands/commands";
import { type Session, settled } from "../../document/session";
import { aheadSignal } from "../../engine/build/ahead";
import { keptBeside } from "../../engine/build/kept";
import { stopSignal } from "../../engine/build/stop";
import type { Check, Checked } from "../../engine/checks/check";
import { listed, plural } from "@platform/shared/fmt.ts";
import { faultOf, INTENDED, intendedLine, markOf } from "../../engine/checks/intended";
import { fail } from "../../engine/checks/verify";
import { describe } from "../../engine/output/report";
import { json } from "@platform/shared/response.ts";
import type { CheckItem, Diagnostic } from "../../shared/types";
import { BUILD123D } from "../build123d/names";
import { motionsOf } from "../build123d/program";
import { treeMotions } from "../build123d/tree";
import { framesAhead } from "../read";
import { FRAMES } from "../shared";
import { onScreen } from "../state";
import { checkMotion, checkMotions, type MotionReport, positionsOf } from "./loop";

/**
 * A mechanism's motion: each motion of the program, by name, measured
 * (loop.ts) one at a time from rest; judged at handover (the `motion`
 * check), asked for by name (`check_motion`, which lists apart what the
 * person marked intended, as the gate takes it out of the check's verdict),
 * shown by Play once it has played (`GET /api/session/<id>/motion?motion=<name>`,
 * which the page's half names), and measured ahead for a version left on
 * screen (`prepare`), so none of them waits on it. Where the gate's or that
 * measure finds a motion is no mechanism, the status bar lists it (`items`),
 * read from that measure, so "Checks passed" is not said of a part the gate
 * holds the agent to.
 */

/** What the motion is called in a sentence: by its name, before what is said of it. */
const named = (r: MotionReport) => `${r.motion.name}: `;

/** Each kind of a motion's fault by its code: a position that does not build, parts that share space. */
const MOTION_FAULT: Record<MotionReport["faults"][number]["kind"], string> = { broke: "motion-broke", collides: "motion-collision" };

/** A motion's fault as the checks say one: about the motion, which the gate's sentence names first ("doors: …"), and a collision measured by what it loses, so a mark of one as intended is held to both. */
const diagnosticOf = (r: MotionReport, f: MotionReport["faults"][number]): Diagnostic =>
  fail(MOTION_FAULT[f.kind], "geometry", f.message, { about: r.motion.name, ...(f.lost !== undefined ? { measurements: { lost: f.lost }, size: { of: "lost", worse: "more" as const } } : {}) });

/** The motions as the check last measured them, kept beside the document (build/kept.ts) with the program and files they are of: what the status bar lists, the gate's measure handed back to the document as the gate's work is. */
const measuredOf = keptBeside<{ last?: { code: string; files: string; reports: MotionReport[] } }>("motion");

/** Each of the program's motions measured, and kept as the check's last measure of this program. */
async function measure(s: Checked): Promise<MotionReport[]> {
  const [code, files] = [s.code, s.filesId ?? ""];
  const reports = await checkMotions(s);
  if (s.code === code && (s.filesId ?? "") === files && !stopSignal()?.aborted && !aheadSignal()?.aborted) measuredOf(s).last = { code, files, reports };
  return reports;
}

/** The check's last measure of the program as it stands; none where it has not measured it. */
function measuredNow(s: Checked): MotionReport[] | undefined {
  const last = measuredOf(s).last;
  return last && last.code === s.code && last.files === (s.filesId ?? "") ? last.reports : undefined;
}

/**
 * What the status bar lists of a motion: where it is no mechanism, as the
 * gate tells the agent, one item for its positions where parts pass through
 * each other and one for those that do not build, each called as Move
 * calls the motion (its words after its range, or its name), the worst
 * position said under it, and marked as that position's fault, so a mark
 * holds while no position is worse.
 */
function motionItems(s: Checked, reports: MotionReport[]): CheckItem[] {
  // "Lid sink (mm)": its words without the unit, in a sentence.
  const called = new Map(treeMotions(s).map((m) => [m.name, m.about.replace(/\s*\([^()]*\)$/, "") || m.name]));
  return reports.flatMap((r) => {
    const name = called.get(r.motion.name) ?? r.motion.name;
    const of = (kind: MotionReport["faults"][number]["kind"]) => r.faults.filter((f) => f.kind === kind).sort((a, b) => (b.lost ?? 0) - (a.lost ?? 0));
    const collides = of("collides");
    const broke = of("broke");
    const item = (kind: string, title: string, faults: MotionReport["faults"]): CheckItem => ({
      id: `motion:${r.motion.name}:${kind}`,
      level: "warn",
      title: `${name}: ${title}`,
      detail: `${faults[0].message}${faults.length > 1 ? `; and ${plural(faults.length - 1, "more position")} like it` : ""}.`,
      fault: faultOf(diagnosticOf(r, faults[0])),
    });
    return [
      ...(collides.length ? [item("collides", r.collided === r.frames ? "parts share space wherever it stands" : `parts pass through each other at ${r.collided} of ${r.frames} positions`, collides)] : []),
      ...(broke.length ? [item("broke", `${plural(broke.length, "position")} of ${r.frames} do${broke.length === 1 ? "es" : ""} not build`, broke)] : []),
    ];
  });
}

/** The motion check: a program that does not move has nothing to check, and a motion measured short of its positions is not a pass. */
export const motion: Check = {
  name: "motion",
  label: "Checking motion…",
  tool: "check_motion",
  async run(s) {
    if ((await motionsOf(s.code)).length === 0) return { check: "motion", state: "not-run", diagnostics: [], detail: "the program says no motion" };
    const reports = await measure(s);
    if (!reports.length) return { check: "motion", state: "not-run", diagnostics: [], detail: "the build plays none of the program's motions, as its warnings say" };
    const faults = reports.flatMap((r) => r.faults.map((f) => diagnosticOf(r, f)));
    const short = reports.filter((r) => r.frames < positionsOf(r, FRAMES));
    const unchecked = short.length ? { detail: short.map((r) => `${named(r)}${r.frames} of ${positionsOf(r, FRAMES)} positions measured before the time a check is given ran out`).join("; "), again: true as const } : {};
    return { check: "motion", state: faults.length ? "failed" : short.length ? "unavailable" : "passed", diagnostics: faults, ...unchecked };
  },
  // Where the part is quick enough to render (read.ts framesAhead), once a program, and not of a person's turn of the panel (document/ahead.ts prepare): a fault it finds is told, as the gate's is.
  async prepare(s, still, announce) {
    if (measuredNow(s) || !(await framesAhead(s)) || !still()) return;
    if (motionItems(s, await measure(s)).length && still()) announce();
  },
  async items(s) {
    const reports = measuredNow(s);
    return reports ? motionItems(s, reports) : [];
  },
};

/** What one named motion's run through its range looked like, as Play asks for it once it plays: `{ moves: false }` for a program that does not move, a build without a motion of that name, or none asked. */
async function playedLoop(s: Checked, motion: string | null): Promise<{ moves: false } | ({ moves: true } & MotionReport)> {
  if (!motion || (await motionsOf(s.code)).length === 0 || !treeMotions(s).some((m) => m.name === motion)) return { moves: false };
  return { moves: true, ...(await checkMotion(s, { motion })) };
}

/** Route handler for GET /api/session/<id>/motion. */
export const MOTION_ROUTE = {
  GET: async ({ open, request }: { open(): Promise<Session>; request: Request }) => {
    const s = await open();
    await settled(s);
    return json(await playedLoop(onScreen(s), new URL(request.url).searchParams.get("motion")));
  },
};

/** What a motion that runs clear keeps apart all along it. */
const apartOf = ({ printed, bought }: MotionReport["pieces"]): string =>
  bought ? ` — ${plural(printed, "printed piece")} and ${plural(bought, "bought part")} clear of each other throughout` : printed > 1 ? ` — ${printed} separate pieces throughout` : "";

/** A report in check_motion's lines: what it measured, the snaps the program declares that shared space where they may, how close it came, and its worst faults; `marked`, where the person marked some intended, which are not among them. */
function described(r: MotionReport, n: number, marked = false): string[] {
  const faults = r.faults.slice().sort((x, y) => (x.kind === "broke" ? -1 : y.kind === "broke" ? 1 : (y.lost ?? 0) - (x.lost ?? 0)));
  const of = positionsOf(r, n);
  const span = `${r.frames} positions from ${r.motion.from} to ${r.motion.to}${r.motion.loops ? ", round and round" : ""}`;
  const snaps = r.snapped ?? [];
  // Where along the motion a snap shared space: "lid_open = 4 to 14".
  const over = (stretches: Array<[number, number]>) => `${r.motion.name} = ${stretches.map(([a, b]) => (a === b ? `${a}` : `${a} to ${b}`)).join(" and ")}`;
  return [
    named(r) +
      (!faults.length && r.frames < of
        ? `motion could not be fully checked: ${r.frames} of ${of} positions sampled before the time budget ran out`
        : r.ok
          ? marked
            ? `${span}, nothing to repair but what is marked intended`
            : `${span}, all clear${snaps.length ? " but for the snaps the program declares" : ""}${apartOf(r.pieces)}`
          : r.collided === r.frames
            ? `parts share space at all ${r.frames} positions`
            : `${r.collided + faults.filter((x) => x.kind === "broke").length} of the ${r.frames} positions are wrong`),
    ...(r.giving.length ? [`${named(r)}not weighed, as the program marks ${r.giving.length > 1 ? "them" : "it"} gives_way: ${listed(r.giving, "and")}`] : []),
    ...snaps.map((x) => `${named(r)}snap: ${x.a} and ${x.b}, which the program declares snap over each other, share at most ${x.most} mm³ at ${over(x.over)}, clear of each other at both ends and at rest: no fault`),
    ...(r.worst?.lost ? [`${named(r)}closest: ${r.motion.name} = ${r.worst.value}, ${r.worst.lost} mm³ lost${snaps.length ? " besides the snaps" : ""} against a limit of ${r.worst.limit} mm³`] : []),
    ...faults.slice(0, 6).map((x) => `- ${x.message}`),
    ...(faults.length > 6 ? [`- … and ${faults.length - 6} more positions like these`] : []),
  ];
}

/** A report of `n` steps with the faults the person marked intended taken out (src/engine/checks/intended.ts), as the gate takes them out of the motion check's verdict, and those it took out. */
function apart(s: Checked, r: MotionReport, n: number): { r: MotionReport; intended: Diagnostic[] } {
  const marked = r.faults.filter((f) => markOf(s.intended, faultOf(diagnosticOf(r, f))));
  if (!marked.length) return { r, intended: [] };
  const faults = r.faults.filter((f) => !marked.includes(f));
  const collides = (fs: MotionReport["faults"]) => fs.filter((f) => f.kind === "collides").length;
  // Where pieces share space at every position, one fault stands for them all.
  const collided = r.collided > collides(r.faults) ? (collides(faults) ? r.collided : 0) : collides(faults);
  return { r: { ...r, faults, collided, ok: !faults.length && r.frames === positionsOf(r, n) }, intended: marked.map((f) => diagnosticOf(r, f)) };
}

const CHECK_MOTION_SCHEMA = z.object({
  frames: z.number().int().min(4).max(240).optional().describe(`positions per motion (default ${FRAMES})`),
  motion: z.string().optional().describe("single motion name; default all"),
});

/** check_motion: each named motion or the one asked for, at as many positions as asked, but for what the person marked intended, said apart. */
export const CHECK_MOTION = {
  schema: CHECK_MOTION_SCHEMA,
  description: "Sweep each motion across its range and report part collisions, margin, or broken positions.",
  readOnly: true,
  run: async (p: Doc, a: { frames?: number; motion?: string }): Promise<Result> => {
    const s = await builtDoc(p);
    if (!("id" in s)) return s;
    if ((await motionsOf(s.code)).length === 0) return refused(`${BUILD123D.main} says no motion: there is none to check`, "say each way the part moves as a motion (the guide's mechanism section) if it should move");
    const n = a.frames ?? FRAMES;
    const motions = treeMotions(s);
    if (a.motion && !motions.some((m) => m.name === a.motion)) return refused(`the build has no motion named ${a.motion}: ${motions.length ? `its motions are ${motions.map((m) => m.name).join(", ")}` : "it plays none, as its warnings say"}`);
    if (!motions.length) return refused("the build plays none of the program's motions: its warnings say why");
    const measured = await checkMotions(s, { frames: n, ...(a.motion ? { only: a.motion } : {}) });
    const taken = measured.map((r) => apart(s, r, n));
    const reports = taken.map((t) => t.r);
    const intended = taken.flatMap((t) => t.intended);
    const ok = reports.every((r) => r.ok);
    const faults = reports.flatMap((r) => r.faults);
    const short = !faults.length && reports.some((r) => r.frames < positionsOf(r, n));
    return {
      lines: [
        ...taken.flatMap((t) => described(t.r, n, t.intended.length > 0)),
        ...(intended.length ? [`${INTENDED}:`, ...intended.slice(0, 3).map((d) => `- ${intendedLine(describe(d))}`), ...(intended.length > 3 ? [`- … and ${intended.length - 3} more positions like these`] : [])] : []),
      ],
      exit: ok ? OK : FAULTS,
      next: short
        ? "nothing to repair: the check was cut short, and nothing it measured is at fault. check_motion again carries on from there; or leave the rest, and say in your reply what was not checked"
        : ok
          ? intended.length
            ? "nothing to repair but what the person marked intended"
            : "the mechanism runs clear"
          : `fix the ratio, the phase or the clearance between the parts that share space${rebuild("check again")}`,
    };
  },
};

import { capital, fmt } from "@platform/shared/fmt.ts";
import type { PlateSaid, SlicesSaid } from "../../../cad/print/bill";
import type { ChoicesChange } from "../../../cad/print/choices";
import type { PrintPlan } from "../../../cad/print/file";
import { sliceAt, slicesIn } from "../../../cad/print/sliced";
import { foundIn } from "../../../cad/shapes";
import type { Diagnostic, Spot } from "../../../shared/types";

/**
 * What a plate passes, fails and is warned of before it is printed, a line
 * each, worst first: what its layout says, what the slicer made of it, and
 * what the build found of the part as it prints. A warning a setting answers
 * comes with the change that sets it.
 */
export interface Said {
  state: "failed" | "warns" | "hint" | "passed";
  words: string;
  /** Of the part, whichever plate it is asked of. */
  part?: true;
  /** Where on the part it is. */
  at?: Spot;
  fix?: { label: string; change: ChoicesChange };
}

/** What the report has of the part as it prints: what it found wrong, its skin and its thinnest wall. */
type Reported = { diagnostics?: Diagnostic[]; printability?: { manifold?: boolean; minWall?: number | null } | null } | null | undefined;

/** What the build finds of a part that shows in its print (cad/shapes.ts), and how much it matters there. */
const FOUND: ReadonlyMap<string, Said["state"]> = new Map([["open-surface", "failed"], ["zero-skin", "failed"], ["thin-wall", "warns"], ["small-letters", "warns"], ["letters-on-bed", "warns"], ["narrow-wall", "hint"]]);

const WORST: readonly Said["state"][] = ["failed", "warns", "hint", "passed"];

const of = (said: PlateSaid[] | undefined, plate: number) => (said ?? []).filter(({ at }) => at === plate).map(({ said }) => said);

/** The checks of the plate at `plate`, from 0, of a print laid out as `plan` and sliced as `said` has it, of the part `report` measured. */
export function checksOf(report: unknown, plan: PrintPlan, said: SlicesSaid | undefined, plate: number): Said[] {
  const checks: Said[] = [];
  const add = (state: Said["state"], words: string, more: Omit<Said, "state" | "words"> = {}) => checks.push({ state, words: capital(words), ...more });
  // The one piece there is, is set as the whole print is: where the person looks for it.
  const setOn = (piece: string, key: string, value: string): ChoicesChange => (plan.pieces.length > 1 ? { pieces: { [piece]: { changed: { [key]: value } } } } : { changed: { [key]: value } });
  const supported = (piece: string | undefined): Pick<Said, "fix"> => (piece && !plan.own ? { fix: { label: "Turn on supports", change: setOn(piece, "enable_support", "1") } } : {});

  const slices = slicesIn(said?.slicing);
  const state = slices?.plates[plate];
  const sliced = sliceAt(slices, plate);
  // A piece larger than the bed is what the slicer refuses of it: said once, before it is sliced.
  for (const words of plan.oversize) add("failed", words);
  if (state && "refused" in state && !plan.oversize.length) add("failed", `the slicer refuses ${plan.plates.length > 1 ? `plate ${plate + 1}` : "it"}: ${state.refused}`);
  if (state && "stopped" in state) add("failed", `the slicer did not finish: ${state.stopped}`);

  const laid = plan.plates[plate];
  for (const t of laid?.tips ?? []) {
    const brim: Pick<Said, "fix"> = t.piece && !plan.own ? { fix: { label: "Add a brim", change: setOn(t.piece, "brim_type", "outer_only") } } : {};
    add(t.falls ? "failed" : "warns", t.said, t.falls ? supported(t.piece) : brim);
  }
  for (const s of laid?.support ?? []) add("warns", s.said, { ...(s.at ? { at: s.at } : {}), ...supported(s.piece) });
  for (const words of laid?.turns ?? []) add("hint", words);
  if (sliced) {
    for (const words of [...of(said?.short, plate), ...of(said?.hurried, plate)]) add("warns", words);
    if (sliced.warning) add("warns", `the slicer warns: ${sliced.warning}`);
  }

  const { diagnostics = [], printability: measured } = (report as Reported) ?? {};
  const found = (plan.faults ? foundIn(diagnostics, plan.faults) : diagnostics).filter((d) => FOUND.has(d.code));
  for (const { code, message, at } of found) add(FOUND.get(code)!, message, { part: true, ...(at ? { at: { at, name: code === "narrow-wall" || code === "thin-wall" ? "thinnest wall" : "here" } } : {}) });

  if (!plan.oversize.length) add("passed", plan.own ? "fits the bed" : "fits the plate");
  // Whether it needs none or has them: the slicer warns of no overhang.
  if (laid && !laid.support.length) add("passed", "nothing hangs without support");
  if (measured && measured.manifold !== false) add("passed", "watertight", { part: true });
  if (typeof measured?.minWall === "number" && !found.some((d) => d.code.endsWith("-wall"))) add("passed", `walls at least ${fmt(Math.min(measured.minWall, 9.9), 1)} mm`, { part: true });
  return checks.sort((a, b) => WORST.indexOf(a.state) - WORST.indexOf(b.state));
}

/** The worst a plate's own checks say of it, for its card; none where nothing of it needs a look. */
export const worstOf = (checks: readonly Said[]): "failed" | "warns" | undefined => {
  const worst = checks.find((c) => !c.part)?.state;
  return worst === "failed" || worst === "warns" ? worst : undefined;
};

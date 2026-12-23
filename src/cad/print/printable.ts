import { capital } from "@platform/shared/fmt.ts";
import type { Check } from "../../engine/checks/check";
import { faultOf } from "../../engine/checks/intended";
import { fail } from "../../engine/checks/verify";
import type { CheckItem, CheckResult, Diagnostic } from "../../shared/types";
import { isAssembly } from "../build123d/tree";
import { explodeView } from "../explode";
import { unconfirmedOn } from "../measure/measurements";
import { fitNotTested, type Size } from "../measure/sizes";
import type { CadReport } from "../shared";
import { hurriedOf, type PlateSaid, shortHere } from "./bill";
import { planHere, printPlan, type Tip, tipsOf } from "./file";
import type { PrintDoc } from "./choices";
import { slicedHere, sliceOf } from "./slice";
import { refusalsOf, slicedPlates, slicesIn, type Slicing, stopsOf } from "./sliced";

/**
 * The diagnostics that fail the printable check: faults of the part as
 * printed (a hole, a skin, a wall too thin, letters too small or stood on)
 * and colors that cannot be printed on their own filament. Overhangs and a
 * missing flat base are print setup, and solids touching along an edge are
 * repaired by every slicer.
 */
const PRINT_FAILS = new Set(["open-surface", "zero-skin", "thin-wall", "small-letters", "letters-on-bed", "empty-geometry"]);

/** The slicer's own support-necessity warning. */
const SUPPORT_WARNING = /^It seems object .* has (floating regions|floating cantilever|large overhangs)\b/;

/** What the check reads of a part's report (CAD's): whether it built, its faults, and whether its walls were measured, the thinnest among them. */
type Measured = { ok: boolean; diagnostics: Diagnostic[]; printability?: { minWall: number | null } | null };

/** One-line informational print note (bed size or supports) handed to the person when printing was not explicitly asked for. */
const note = (code: string, message: string): Diagnostic => ({ code, category: "printing", severity: "info", message });

/**
 * The quick print checks (mesh holes, zero skins, walls too thin to print,
 * unprintable letters, pieces that tip over, pieces too big for the bed, and
 * overhangs that need supports), without invoking the real slicer. When
 * `strict` is false (printing was neither asked for nor ruled out), bed-size
 * and support findings are `info` notes for the person instead of repairs.
 * Of one plate, from 1, where one is named: what stands on the others is left
 * out, and a piece larger than the bed is the slicer's to refuse there.
 */
async function quickChecks(s: PrintDoc, strict: boolean, plate?: number): Promise<
  | { early: CheckResult }
  | {
      report: Measured;
      diagnostics: Diagnostic[];
      support: string[] | { refused: string } | null;
      oversize: string[];
    }
> {
  const report = s.report as Measured | null;
  // A build with nothing to print, all of it subtracted away or marked bought, has no walls to measure: it fails, in its report's words.
  const empty = report?.ok ? report.diagnostics.filter((d) => d.code === "empty-geometry") : [];
  if (empty.length) return { early: { check: "printable", state: "failed", diagnostics: empty.map((d) => ({ ...d, severity: "error" })) } };
  if (!report?.ok || !report.printability) return { early: { check: "printable", state: "unavailable", diagnostics: [], detail: "the part has no measured build" } };
  const plan = await printPlan(s);
  const planned = plan && "plates" in plan ? plan : undefined;
  const plates = planned?.plates.filter((_, at) => plate === undefined || at === plate - 1) ?? [];
  const elsewhere = new Set(plate === undefined ? [] : planned?.pieces.filter((p) => !p.plates.includes(plate - 1)).map((p) => p.name));
  const own = report.diagnostics.filter((d) => PRINT_FAILS.has(d.code));
  let diagnostics: Diagnostic[] = own.map((d) => ({ ...d, severity: "error" }));
  if (isAssembly(s.report as CadReport)) {
    const view = await explodeView(s);
    if (view && view.pieces.length > 1) {
      // What a piece stands on is said of the whole as it is laid out, not of a piece's faults.
      diagnostics = [
        ...own.filter((d) => d.code === "empty-geometry" || d.code === "letters-on-bed"),
        ...view.faults.flatMap((f) => (elsewhere.has(f.name) ? [] : f.diagnostics.filter((d) => PRINT_FAILS.has(d.code)))),
      ].map((d) => ({ ...d, severity: "error" }));
    }
  }
  // What the slicer will want supports for, laid out as the export has it (agpl/support.cpp).
  const support = !plan || "refused" in plan ? plan : plates.flatMap((p) => p.support.map(({ said }) => said));
  if (Array.isArray(support)) {
    for (const said of support) {
      diagnostics.push(
        strict
          ? fail("needs-support", "printing", `${said}. Stand it another way, give what hangs a 45° slope under it, or set supports = True in the Print group where no pose avoids it`)
          : note("needs-support", said),
      );
    }
  }
  // A piece whose weight stands past what it stands on tips over as it prints; one tall on a narrow base may, which check_print, the Print tab and the status bar warn of.
  for (const t of plates.flatMap((p) => p.tips)) {
    if (t.falls) diagnostics.push(tipsOver(t));
  }
  // A piece larger than the bed, said with its size before anything is sliced, and for a printer nothing slices for: what the slicer then refuses is that.
  const oversize = plate === undefined ? (planned?.oversize ?? []) : [];
  for (const said of oversize) diagnostics.push(strict ? fail("too-big", "printing", said) : note("too-big", said.replace(/ — split it, or turn it to fit$/, "")));
  return { report, diagnostics, support, oversize };
}

/**
 * Quick printability check run by default at the end of a turn when printing
 * was neither explicitly asked for nor ruled out: skips the real slicer, fails
 * on holes, thin walls, unprintable letters, and tipping pieces, and surfaces
 * bed-size and support needs as `info` notes to the person.
 */
async function quickPrintable(s: PrintDoc): Promise<CheckResult> {
  const quick = await quickChecks(s, false);
  if ("early" in quick) return quick.early;
  const { report, diagnostics } = quick;
  const repairs = diagnostics.filter((d) => d.severity !== "info");
  const unmeasured = report.printability!.minWall === null && !repairs.length;
  const state = repairs.length ? "failed" : unmeasured ? "unavailable" : "passed";
  return {
    check: "printable",
    state,
    diagnostics,
    ...(unmeasured ? { detail: "the thinnest wall could not be measured" } : {}),
  };
}

/**
 * The full printable check (quick checks plus the real slicer on the Bambu 3MF):
 * run when the request or project explicitly asks for printing, and by
 * check_print; of one plate, from 1, before that is sent to the printer.
 * Where it cannot slice (no printer named, no slicer installed), the check says so
 * as unavailable beside its verdict on the mesh; for a printer given by its
 * bed alone, which nothing here slices for, it passes on the rest and says
 * it was not sliced.
 */
export async function printable(s: PrintDoc, plate?: number): Promise<CheckResult> {
  const report = s.report as Measured | null;
  if (!report?.ok || !report.printability || report.diagnostics.some((d) => d.code === "empty-geometry")) {
    const early = await quickChecks(s, true, plate);
    if ("early" in early) return early.early;
  }
  // The slice needs nothing worked out below, which is worked out while it slices: after it, a cable organizer's
  // plates took 0.4 s of a 1.6 s check. Its failure is thrown where it is awaited, not left unhandled until then.
  const sliced = sliceOf(s, { plate });
  sliced.catch(() => undefined);
  const quick = await quickChecks(s, true, plate);
  if ("early" in quick) return quick.early;
  const { diagnostics, support, oversize } = quick;
  const slicing = await sliced;
  const all = slicesIn(slicing);
  const slices = all && { ...all, plates: all.plates.map((p, at) => (plate === undefined || at === plate - 1 ? p : null)) };
  if (slices) {
    if (!oversize.length) for (const why of refusalsOf(slices)) diagnostics.push(fail("slicer-refuses", "printing", `the slicer refuses it: ${why}`));
    for (const { at, plate: { warning } } of slicedPlates(slices)) {
      // OrcaSlicer's word on support is the same warning by looser rules: where the support check has spoken, it is not said twice.
      if (!warning || (Array.isArray(support) && SUPPORT_WARNING.test(warning))) continue;
      diagnostics.push(fail("slicer-warns", "printing", `the slicer warns${slices.plates.length > 1 ? ` on plate ${at + 1}` : ""}: ${warning}`));
    }
  }
  const unmeasured = quick.report.printability!.minWall === null && !diagnostics.length;
  const stopped = slices ? stopsOf(slices) : [];
  const unsliced = "unavailable" in slicing ? `not sliced: ${slicing.unavailable}` : stopped.length ? `not sliced: ${stopped.join("; ")}` : undefined;
  // A printer nothing slices for checks all but the slice, and says so.
  const never = "unavailable" in slicing && !!slicing.own;
  const state = diagnostics.length ? "failed" : unmeasured || (unsliced && !never) ? "unavailable" : "passed";
  return {
    check: "printable",
    state,
    diagnostics,
    ...(unmeasured ? { detail: "the thinnest wall could not be measured" } : unsliced ? { detail: unsliced } : {}),
    // Not sliced for now, where asking again may (a run cut short): no verdict keeps it.
    ...(state === "unavailable" && stopped.length ? { again: true as const } : {}),
  };
}

/** A piece whose weight stands past what it stands on, as the check fails on it. */
const tipsOver = (t: Tip) => fail("tips-over", "printing", t.said);

/**
 * The part as printed, piece by piece, and the slicer's word on it (`run`) or
 * the quick checks alone (`quick`) when printing was neither asked for nor ruled
 * out. For a version left on screen it makes the plates the Print tab shows
 * ahead, made and kept as the tab's own request would make them (file.ts
 * printPlan), so that request finds them ready, and the status bar lists a piece
 * that may tip over once they are; not the slice, which holds the box for
 * minutes, and is made when the person asks for it, with the Print tab's Slice
 * (bill.ts).
 */
export const PRINTABLE: Check = {
  name: "printable",
  label: "Checking printability…",
  advice: "printing",
  tool: "check_print",
  run: (doc) => printable(doc),
  quick: quickPrintable,
  prepare: async (doc, still, announce) => {
    if (tipsOf(await printPlan(doc)).length && still()) announce();
  },
  items: async (doc) => {
    const slicing = slicedHere(doc);
    return [...refusedItems(slicing), ...tipItems(tipsOf(planHere(doc))), ...shortItems(await shortHere(doc)), ...hurriedItems(slicing), ...untestedItems(await unconfirmedOn(doc))];
  },
};

/**
 * What the status bar lists of the pieces that may tip over, as the plan
 * this process has for the build on screen says them (file.ts planHere):
 * one whose weight stands past what it stands on a fault, as the check
 * fails on it, and marked intended with it; one tall on a narrow base a
 * warning, as check_print says it.
 */
function tipItems(tips: Tip[]): CheckItem[] {
  return tips.map((t, i): CheckItem => ({ id: `print-tips:${i}`, level: t.falls ? "error" : "warn", ...halves(t.said), fault: t.falls ? faultOf(tipsOver(t)) : { kind: "may-tip", place: t.said } }));
}

/**
 * What the status bar lists of the sizes in doubt (measure's sizes.ts): no
 * fault of the part, so not counted, but listed while no print has been
 * answered "It fits" on the Print tab.
 */
function untestedItems(sizes: Size[]): CheckItem[] {
  if (!sizes.length) return [];
  const each = sizes.map((x) => `${x.title}, ${x.values.join(", ")} ${x.unit} (sheet ${x.sheet})`).join("; ");
  return [{ id: "fit-untested", level: "info", title: fitNotTested(sizes), detail: `Marked not sure on the measuring sheet: ${each}. A print of it answered "It fits" on the Print tab confirms ${sizes.length > 1 ? "them" : "it"}.` }];
}

/**
 * What the status bar lists of a slice the slicer refused (too big for the
 * printer's plate, a piece it cannot lay down): a fault of the print, as the
 * Print tab's checks say it, so the two say the same once it is sliced. Only
 * what was sliced for the build on screen: nothing is sliced for it here.
 */
function refusedItems(slicing: Slicing | undefined): CheckItem[] {
  const slices = slicesIn(slicing);
  return (slices?.plates ?? []).flatMap((p, at): CheckItem[] => (p && "refused" in p ? [{ id: `print-refused:${at}`, level: "error", title: `The slicer refuses to print ${slices!.plates.length > 1 ? `plate ${at + 1}` : "it"}`, detail: `The slicer refuses it: ${p.refused}.` }] : []));
}

/**
 * What the status bar lists of the print: where the slice made for the
 * build on screen (the Print tab's, or check_print's) stops short of the
 * part, as the bill says it (bill.ts shortOf), what is left out the title and the
 * heights under it. A thing to look at, which the person may mark intended
 * (a fin left thin to test a printer), plate by plate.
 */
function shortItems(short: PlateSaid[]): CheckItem[] {
  return short.map(({ said: sentence }, i) => {
    const cut = sentence.indexOf(": ");
    const what = sentence.slice(cut + 2);
    return {
      id: `print-short:${i}`,
      level: "warn",
      title: `${capital(what)} of the print`,
      detail: `${sentence.slice(0, cut)}, as sliced to print.`,
      fault: { kind: "slice-short", ...(/^Plate \d+/.test(sentence) ? { place: sentence.split("'")[0] } : {}) },
    };
  });
}

/** What the status bar lists of a slice that goes up faster than its filament sets, as check_print warns of it (bill.ts hurriedOf): nothing the part fails on, which the person may mark intended. */
function hurriedItems(slicing: Slicing | undefined): CheckItem[] {
  const slices = slicesIn(slicing);
  return (slices ? hurriedOf(slices) : []).map(({ said }, i) => {
    const { title, detail } = halves(said);
    return { id: `print-hurried:${i}`, level: "warn", title, detail, fault: { kind: "prints-hurried", place: title } };
  });
}

/** What a sentence says is wrong, as an item's title, and why, as its detail: "<what>: <why>". */
function halves(said: string): { title: string; detail: string } {
  const cut = said.lastIndexOf(": ");
  return { title: capital(said.slice(0, cut)), detail: `${capital(said.slice(cut + 2))}.` };
}

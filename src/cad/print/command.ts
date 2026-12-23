import { z } from "zod";
import { builtDoc, FAULTS, OK, type Doc, rebuild, type Result } from "../../commands/commands";
import { fmt, plural } from "@platform/shared/fmt.ts";
import { INTENDED, intendedLine, verdictApart } from "../../engine/checks/intended";
import { describe } from "../../engine/output/report";
import { describeUnmet, runChecks } from "../../engine/checks/verify";
import { readPython } from "../build123d/program";
import { stepPictures } from "../ops";
import { unconfirmedOn } from "../measure/measurements";
import { unconfirmedLine } from "../measure/sizes";
import { hurriedOf, listed, printedRows, shortOf, uncountedOf } from "./bill";
import { printerNow } from "./chosen";
import { BAMBU, printPlan, tipsOf } from "./file";
import { printSettings } from "./group";
import { BAMBU_PRINTER } from "./bambu/printer";
import { choicesSaid } from "./choices";
import { slicedBefore, sliceOf } from "./slice";
import { allSliced, slicedPlates, type Slices, slicesIn, stopsOf, totalsOf } from "./sliced";
import { printTime } from "./shared";
import { runwayWarning, spoolFor } from "./spools";

/**
 * check_print: the printable check run now (printable.ts), with the pieces
 * that would print with much less support another way down (file.ts
 * printPlan), as advice, those tall on a narrow base that may tip over as
 * they print (file.ts tipsOf), as a warning, as are those that go up faster
 * than their filament sets (bill.ts hurriedOf) and a count of the Print
 * group that counts no piece (bill.ts uncountedOf), the printer where the person has not picked theirs
 * and it was assumed (chosen.ts), for the agent to ask them, what the slice came to (its filament, time,
 * printer and settings), how many plates it takes and what is on each, pictured, where it stops short of the part and why, as the
 * Print tab says it (bill.ts shortOf), and what
 * changing filament costs a print in more than one, as the slice the check
 * just read has it, what the person set on the Print tab over the program's
 * own settings (choices.ts), and the sizes the person doubts that no print has
 * confirmed (measure's sizes.ts); its next line names the export that
 * hands the Bambu project over, where the table has one.
 */
export const CHECK_PRINT = {
  schema: z.object({}),
  description: "Verify printability: watertightness, thin walls, floating regions, tipping over, slicer fit/warnings, orientation advice, filament/time, and multi-filament swap waste.",
  readOnly: true,
  run: checkPrint,
};

async function checkPrint(p: Doc): Promise<Result> {
  const s = await builtDoc(p);
  if (!("id" in s)) return s;
  // The slice, once per plate (slice.ts), and the check at once: the check reads the same slices and works out the rest while they are made. What a print in several filaments spends changing them is read of them below.
  // A plate the slicer stopped at before is sliced again, with longer: asking again is asking for that.
  const before = slicesIn(await slicedBefore(s));
  const [slicing, [checked]] = await Promise.all([sliceOf(s, { again: !!before && stopsOf(before).length > 0 }), runChecks(s, new Set(["printable"]))]);
  const slices = slicesIn(slicing);
  // What the person marked intended fails nothing: said apart.
  const { result: r, intended } = verdictApart(s, checked);
  const changes = slices && allSliced(slices) ? filamentChanges(slices) : undefined;
  const { counts, overrides } = printSettings(await readPython(s.shown!.code)).settings;
  const [plan, printed, unconfirmed] = await Promise.all([printPlan(s), printedRows(s, s.shown!, counts), unconfirmedOn(s)]);
  // A piece that would print with much less support another way down: advice, never a fault.
  const turns = plan && "plates" in plan ? plan.plates.flatMap((pl) => pl.turns) : [];
  // A tall piece on a narrow base may tip over: a warning; one whose weight stands past its base fails the check above.
  const tips = tipsOf(plan);
  const short = slices ? (await shortOf(s, slices, printed, plan)).map(({ said }) => said) : [];
  const uncounted = await uncountedOf(s.shown!, printed, counts, overrides);
  const now = printerNow();
  const assumed = now.assumed ? now.printer.name : null;
  const doubt = unconfirmedLine(unconfirmed);
  const plates = plan && "plates" in plan ? plan.plates : [];
  const warnings = [
    ...tips.filter((t) => !t.falls).map((t) => `${t.said}: brim = True in the Print group, or a base as wide as a tenth of its height`),
    ...(slices ? hurriedOf(slices).map(({ said }) => `${said}: a ring some 20 mm across, as tall as the print and on the bed 5 mm clear of it, printed() moving it too where it moves the part, marked support = True, prints beside it and is thrown away`) : []),
    ...uncounted,
  ];
  if (slices) {
    // Use cached LAN spool status so check_print never stalls on a fresh subnet scan.
    const cached = BAMBU_PRINTER.peek();
    if (cached && "spools" in cached) {
      for (const f of totalsOf(slices).filament) {
        const matched =
          spoolFor(f, cached.spools) ??
          (!f.color
            ? cached.spools.find((sp) => !sp.empty && !sp.unassigned && sp.material?.toUpperCase() === f.type.toUpperCase())
            : undefined);
        const warn = matched ? runwayWarning(f.grams, matched) : undefined;
        if (warn) warnings.push(warn);
      }
    }
  }
  return {
    lines: [
      r.state === "passed" ? (intended.length ? "printable: nothing to repair but what is marked intended" : `printable: watertight, no skins, no wall a slicer leaves out, ${r.detail ?? "and the slicer takes it"}`) : r.state === "unavailable" ? `printable: could not be checked — ${r.detail}` : "printable: fails",
      ...(r.state === "failed" ? describeUnmet([r]).map((u) => `- ${u}`) : []),
      ...(intended.length ? [`${INTENDED}:`, ...intended.map((d) => `- ${intendedLine(describe(d))}`)] : []),
      ...turns.map((t) => `advice: ${t} — lay it out turned so, unless it must print this way up`),
      ...warnings.map((w) => `warning: ${w}`),
      ...(assumed ? [`printer: assumed, the ${assumed}: the person has not picked theirs — ask them which printer they have; they pick it on the Print tab, and the plates are laid out and sliced for it`] : []),
      ...(slices && allSliced(slices) ? [sliceLine(slices)] : []),
      ...choicesSaid(s.printChoices),
      ...(plates.length ? [`plates: ${plates.length}${plates.length > 1 ? ` — ${plates.map((pl, i) => `plate ${i + 1}: ${listed(pl.pieces)}`).join("; ")}` : ""}`] : []),
      ...short,
      ...(changes ? [changes] : []),
      ...(doubt ? [doubt] : []),
    ],
    ...(await platesPicture(plates, now.printer.name)),
    exit: r.state === "passed" ? OK : FAULTS,
    next: r.state === "passed" ? `it prints${warnings.length ? ", but what is warned of may spoil it: repair that, or tell the person, first" : ""}; export_model (${BAMBU.id})` : r.again ? "nothing to repair: check_print again slices it once more, with longer" : `repair what is named${rebuild("check again")}`,
  };
}

/** Past these, a sheet of plates shows each too small to read. */
const MOST_PLATES = 9;

/** The plates as they are laid out: one alone as its picture, several in one sheet, each captioned by its number. */
async function platesPicture(plates: ReadonlyArray<{ picture: string | null }>, printer: string): Promise<Pick<Result, "pictures">> {
  const drawn = plates.flatMap((pl, i) => (pl.picture ? [{ caption: `plate ${i + 1}`, png: pl.picture }] : []));
  if (!drawn.length) return {};
  if (drawn.length === 1) return { pictures: { dataUrl: drawn[0].png, shows: plates.length > 1 ? `${drawn[0].caption} as laid out for the ${printer}` : `the plate as laid out for the ${printer}` } };
  const shown = drawn.slice(0, MOST_PLATES);
  const [sheet] = await stepPictures(undefined, shown, { width: 480, height: 360, sheet: true });
  return { pictures: { dataUrl: sheet.dataUrl, shows: `${shown.length < plates.length ? `${shown.length} of the ${plates.length}` : `the ${plates.length}`} plates as laid out for the ${printer}, each captioned` } };
}

/**
 * What the slice came to, for the agent to tell the person: the filament
 * and the time, and
 * what sliced it for which printer, plate and settings.
 */
function sliceLine(slices: Slices): string {
  const { grams, seconds } = totalsOf(slices);
  return `sliced: ${fmt(grams, grams < 10 ? 1 : 0)} g of filament and ${printTime(seconds)}, as ${slices.slicer} slices it for the ${slices.printer}${slices.bed ? ` on its ${slices.bed}` : ""} at ${slices.process}`;
}

/**
 * What changing filament costs a print in more than one, as OrcaSlicer
 * sliced it (slice.ts changesOf): the swaps, and the grams flushed and laid
 * down as the prime tower, against the grams in all, with the layer height
 * a color's edge goes on. The numbers /ams compares before and after.
 */
function filamentChanges(slices: Slices): string | undefined {
  const { layers } = slices;
  const { swaps, flushed, tower, filament, grams: all } = totalsOf(slices);
  if (!swaps && filament.length < 2) return undefined;
  const grams = (g: number) => `${fmt(g, 2)} g`;
  const plates = slicedPlates(slices).map((p) => p.plate);
  const each = plates.length > 1 ? ` (${plates.map((x, i) => `plate ${i + 1}: ${x.swaps}`).join(", ")})` : "";
  const first = layers.first !== layers.height ? `, the first ${fmt(layers.first)} mm` : "";
  const varied = plates.flatMap((x) => x.varied ?? []);
  const heights = varied.length ? `variable layers from ${fmt(Math.min(...varied), 2)} to ${fmt(Math.max(...varied), 2)} mm` : `${fmt(layers.height)} mm layers${first}`;
  return `filament changes, as ${slices.slicer} slices it for the ${slices.printer} in ${heights}: ${plural(swaps, "swap")}${each}, ${grams(flushed)} flushed and ${grams(tower)} in the prime tower, of ${grams(all)} of filament in all`;
}

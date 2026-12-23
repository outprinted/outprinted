import { z } from "zod";
import { fmt } from "@platform/shared/fmt.ts";
import { measurementsIn, readingOf, recordedSheets } from "./sheet";
import type { SheetStep } from "./types";

/**
 * The sizes a document's measuring sheets put on file, and what printing
 * has said of them since, both as measurements.json keeps them: a size the
 * person marked "not sure" stays unconfirmed — in the status bar, on the
 * Print tab, in check_print and in every build's report — until a print of
 * the part is answered "It fits" on the Print tab. That answer counts for
 * the readings it was given over, so a size measured again "not sure" is in
 * doubt again until a printed fit test clears it.
 */

/** A size on file: the latest reading of a number step, by its id, over every sheet; `unsure` where the person doubted it. */
export interface Size {
  step: string;
  sheet: number;
  title: string;
  values: number[];
  unit: string;
  /** What the person typed, where it was not the number kept: "5/16 in". */
  typed?: string[];
  tool?: SheetStep["tool"];
  unsure?: true;
  /** When the person corrected the reading in the Measured panel, after its sheet was done (`withCorrection`). */
  corrected?: number;
}

/**
 * A size as a part of a project reads it (build123d/sizes.py `_sizes`): the
 * project's (`of`), unless the part has its own of that id, which wins,
 * `over` the project's it takes the place of.
 */
export type ResolvedSize = Size & { of?: "project"; over?: Size };

/** The sizes a document reads: its own, and its project's where it is a part of one, each as the build resolves it. */
export function resolvedSizes(own: readonly Size[], project: readonly Size[] = []): ResolvedSize[] {
  const mine = new Set(own.map((x) => x.step));
  return [...own.map((x) => ({ ...x, ...(project.find((p) => p.step === x.step) ? { over: project.find((p) => p.step === x.step) } : {}) })), ...project.filter((x) => !mine.has(x.step)).map((x) => ({ ...x, of: "project" as const }))];
}

/** What the person said of a print on the Print tab's "Did it fit?". */
export type FitAnswer = "fits" | "loose" | "tight";

/** One answer as measurements.json keeps it: when, the version printed, and the sizes then in doubt, by step and sheet, which "fits" confirms. */
export interface Fitted {
  answer: FitAnswer;
  at: string;
  version: number;
  sizes: Array<{ step: string; sheet: number }>;
}

export const FIT_ANSWERS = ["fits", "loose", "tight"] as const satisfies readonly FitAnswer[];

const FITTED = z.object({ answer: z.enum(FIT_ANSWERS), at: z.string(), version: z.int(), sizes: z.array(z.object({ step: z.string(), sheet: z.int() })) });

/** Every size the sheets measured, its latest reading: a step measured again on a later sheet is that sheet's, one answered there with a note alone keeps its reading. */
export function sizesOnFile(text: string | undefined): Size[] {
  const sizes = new Map<string, Size>();
  for (const sheet of recordedSheets(text).sort((a, b) => a.n - b.n)) {
    for (const st of sheet.steps) {
      const a = sheet.answers[st.id];
      if (st.kind !== "number" || !a?.values?.length) continue;
      sizes.set(st.id, { step: st.id, sheet: sheet.n, title: st.title, values: a.values, unit: st.unit ?? "mm", ...(a.typed ? { typed: a.typed } : {}), ...(st.tool ? { tool: st.tool } : {}), ...(a.unsure ? { unsure: true } : {}), ...(a.corrected ? { corrected: a.corrected } : {}) });
    }
  }
  return [...sizes.values()];
}

/** The answers measurements.json holds, oldest first; what does not read as one is left out. */
export function fitsOnFile(text: string | undefined): Fitted[] {
  const fits = measurementsIn(text)?.rest.fits;
  if (!Array.isArray(fits)) return [];
  // Each as the file has it, what else it holds too, written back as it was (`withFit`).
  return fits.filter((f): f is Fitted => FITTED.safeParse(f).success);
}

/** The sizes in doubt: marked not sure, and no print answered "It fits" since they were read. */
export function unconfirmed(text: string | undefined): Size[] {
  const confirmed = new Set(fitsOnFile(text).flatMap((f) => (f.answer === "fits" ? f.sizes.map((x) => `${x.sheet}/${x.step}`) : [])));
  return sizesOnFile(text).filter((x) => x.unsure && !confirmed.has(`${x.sheet}/${x.step}`));
}

/**
 * measurements.json with the person's answer for the version they printed,
 * naming the sizes then in doubt; undefined where the file is not one the
 * sheets wrote, which is not merged into.
 */
export function withFit(text: string | undefined, answer: FitAnswer, version: number, at = new Date()): string | undefined {
  const file = measurementsIn(text);
  if (!file) return undefined;
  const fitted: Fitted = { answer, at: at.toISOString(), version, sizes: unconfirmed(text).map((x) => ({ step: x.step, sheet: x.sheet })) };
  return `${JSON.stringify({ sheets: file.sheets, ...file.rest, fits: [...fitsOnFile(text), fitted] }, null, 2)}\n`;
}

/**
 * measurements.json with the person's correction of a size, typed in the
 * Measured panel: its reading on the sheet it was read from, as they typed
 * it (sheet.ts readingOf), one reading in place of those it had, not in
 * doubt, marked corrected. Refused, in a sentence for the page, where the
 * file is not one the sheets wrote, has no size of that id, or the reading
 * does not read as a number.
 */
export function withCorrection(text: string | undefined, step: string, reading: string, at = new Date()): { text: string; was: Size; now: Size } | { refused: string } {
  const file = measurementsIn(text);
  if (!file) return { refused: "measurements.json is not one the measuring sheets wrote, so a reading cannot be corrected in it" };
  const was = sizesOnFile(text).find((x) => x.step === step);
  if (!was) return { refused: `measurements.json has no size ${step}` };
  const read = readingOf(reading, was.unit, was.unit);
  if (!read) return { refused: `"${reading}" does not read as a size in ${was.unit}` };
  const corrected = (st: Record<string, unknown>) => {
    const { values: _, typed: __, unsure: ___, ...rest } = st;
    return { ...rest, values: [read.value], ...(read.typed ? { typed: [read.typed] } : {}), corrected: at.toISOString() };
  };
  const sheets = file.sheets.map((sh) => (sh.sheet !== was.sheet || !Array.isArray(sh.steps) ? sh : { ...sh, steps: sh.steps.map((st) => (st && typeof st === "object" && st.id === step && st.kind !== "photo" ? corrected(st as unknown as Record<string, unknown>) : st)) }));
  const next = `${JSON.stringify({ sheets, ...file.rest }, null, 2)}\n`;
  return { text: next, was, now: sizesOnFile(next).find((x) => x.step === step)! };
}

const TOOL: Record<NonNullable<SheetStep["tool"]>, string> = { outside: "the caliper's outside jaws", inside: "the caliper's inside jaws", depth: "the caliper's depth rod", step: "the caliper's step", ruler: "a ruler or tape" };

/** A size for the agent: "rim-depth (Across the rim): 136.62 mm, with the caliper's outside jaws, sheet 2, marked not sure". */
function sizeWords(x: Size): string {
  return `${x.step} (${x.title}): ${x.values.join(", ")} ${x.unit}${x.typed ? ` (typed ${x.typed.join(", ")})` : ""}${x.tool ? `, with ${TOOL[x.tool]}` : ""}, sheet ${x.sheet}${x.corrected ? ", corrected by hand" : ""}${x.unsure ? ", marked not sure" : ""}`;
}

/** A size as the panel's Measured row shows it: the number the program reads (build123d/sizes.py measured, the mean of its readings), and how it was taken. */
export function sizeRow(x: Size): { reading: string; how: string } {
  const mean = x.values.reduce((a, b) => a + b, 0) / x.values.length;
  return {
    reading: `${fmt(mean, 2)} ${x.unit}${x.values.length > 1 ? `, the mean of ${x.values.join(", ")}` : ""}${x.typed ? `, typed ${x.typed.join(", ")}` : ""}`,
    how: `${x.title}${x.tool ? `, with ${TOOL[x.tool]}` : ""}, sheet ${x.sheet}${x.corrected ? ", corrected by hand" : ""}`,
  };
}

/** The sizes in doubt as a line of the build's report and of check_print: what the agent does about them. */
export function unconfirmedLine(sizes: Size[]): string | undefined {
  if (!sizes.length) return undefined;
  return `not confirmed by a print: ${sizes.map(sizeWords).join("; ")} — the person doubts ${sizes.length > 1 ? "these" : "it"}: do not present the part as finished; offer a short test print of that fit first (test_print, a box around it), and the person answers Did it fit? on the Print tab`;
}

/** The words the Print tab names sizes by, as the person saw them on the sheet: "Fit not tested: Across the rim, Hook width". */
export const fitNotTested = (sizes: Size[]) => `Fit not tested: ${sizes.map((x) => x.title).join(", ")}`;

/**
 * "Too loose" or "Too tight", as the request the agent is sent, or the
 * person copies for theirs: the version printed, the sizes in doubt with
 * their readings and how each was measured — every size on file where none
 * is in doubt — and the one change asked for.
 */
export function fitRequest(answer: Exclude<FitAnswer, "fits">, version: number, text: string | undefined): string {
  const doubt = unconfirmed(text);
  const sizes = doubt.length ? doubt : sizesOnFile(text);
  const way = answer === "loose" ? "too loose" : "too tight";
  return [
    `I printed version ${version} of this part, and it is ${way}.`,
    ...(sizes.length ? [doubt.length ? "The sizes in doubt, which no print has confirmed:" : "The sizes it was measured to:", ...sizes.map((x) => `- ${sizeWords(x)}`)] : ["No size of it is on file from a measuring sheet."]),
    `Make it ${answer === "loose" ? "tighter" : "looser"} by changing one number: the gap the program keeps for this fit, where it keeps one as its own parameter, else the size most likely read wrong. Say which you changed, from what to what. Where a size may be wrong, ask for it again with measure.`,
  ].join("\n");
}

import { z } from "zod";
import { BROKEN, builtDoc, type Doc, OK, refused, type Result } from "../../commands/commands";
import { type Session, setTestPrint } from "../../document/session";
import { fmt } from "@platform/shared/fmt.ts";
import { bambuExport, printPlan } from "./file";
import { boughtWords, type Region, readRegion, regionWords, type TestPrint } from "./region";
import { printTime } from "./shared";
import { sliceOf } from "./slice";
import { allSliced, refusalsOf, type Slicing, stopsOf, totalsOf } from "./sliced";

/**
 * A test print: a box of the part, named by the agent (`test_print`) and
 * kept on its document, printed alone — the real part cut to it, never a
 * part of its own — so a fit is tried in minutes before a print of hours.
 * Its pieces are what of each the box holds (engine/print/printing.cpp `within`),
 * in the print's settings, each set down on the bed by its lowest layer,
 * as a piece that does not reach the bed is anyway (engine/print/project.cpp
 * plate_plan), and sliced afresh, so its supports are those it needs cut
 * as it is; the heights the program pauses at inside the box pause it.
 * The Print tab shows it, and Did it fit? closes it.
 */

/** How long a test print should take at the most, seconds: one past it is said to be long for a test. */
const TEST_LONG = 1800;

/** The test print of the box the document keeps, planned and sliced; null where none is named or nothing is built. */
export async function testPrintOf(s: Session): Promise<TestPrint | null> {
  const region = s.testPrint;
  if (!region || !s.shown) return null;
  return testOf(s, region);
}

/** A test print of `region`: what of the part it holds, planned, and sliced. */
async function testOf(s: Session, region: Region): Promise<TestPrint> {
  const box = regionWords(region);
  const plan = await printPlan(s, region);
  if (!plan) return { region, box, pieces: [], picture: null, pauses: 0, unavailable: "the box holds none of the part" };
  if ("refused" in plan) return { region, box, pieces: [], picture: null, pauses: 0, unavailable: plan.refused };
  const slicing = await sliceOf(s, { region });
  const loose = plan.loose ?? [];
  const after = loose.filter((l) => l.piece !== null).length;
  return {
    region,
    box,
    pieces: plan.plates.flatMap((p) => p.pieces),
    picture: plan.plates[0]?.picture ?? null,
    pauses: plan.plates.reduce((n, p) => n + p.pauses.length, 0),
    ...(loose.length ? { bought: { after, outside: loose.length - after } } : {}),
    ...slicedOf(slicing),
  };
}

function slicedOf(slicing: Slicing): Pick<TestPrint, "sliced" | "unavailable"> {
  if ("unavailable" in slicing) return slicing;
  const refused = refusalsOf(slicing);
  if (!allSliced(slicing)) return { unavailable: refused.length ? `the slicer refused it: ${refused.join("; ")}` : stopsOf(slicing).join("; ") };
  const { seconds, grams } = totalsOf(slicing);
  return { sliced: { seconds, grams } };
}

/** The Bambu 3MF of the test print the document keeps, as the Print tab saves it; null where none is named, or it holds nothing. */
export async function testPrintFile(s: Session): Promise<Uint8Array | { refused: string } | null> {
  if (!s.testPrint) return null;
  const made = await bambuExport(s, s.testPrint);
  return made && ("refused" in made ? { refused: made.refused } : made.file);
}

const CORNER = z.array(z.number()).length(3);

/** test_print: name the box a test print is of, plan and slice it, and keep it on the document for the Print tab; null clears it. */
export const TEST_PRINT = {
  schema: z.object({
    box: z
      .object({ min: CORNER, max: CORNER })
      .nullable()
      .describe("crop box in print-layout coords (mm); null clears"),
  }),
  description: "Crop the laid-out part to a box for a quick test print slice on the Print tab (with matching pauses), or pass null to clear.",
  readOnly: false,
  run: testPrint,
};

async function testPrint(p: Doc, a: { box: { min: number[]; max: number[] } | null }): Promise<Result> {
  const s = await builtDoc(p);
  if (!("id" in s)) return s;
  if (a.box === null) {
    await setTestPrint(s, undefined);
    return { lines: ["test print cleared"], exit: OK };
  }
  const region = readRegion(a.box);
  if (!region) return refused("the box's min is not below its max on every axis", "name its lowest corner as min and its highest as max");
  const test = await testOf(s, region);
  // A box that cannot be printed is not kept: the Print tab would show what cannot be made.
  if (!test.pieces.length) return refused(`the test print of ${test.box} cannot be made: ${test.unavailable}`, "name a box that holds the fit, in the coordinates the part is laid out to print in");
  await setTestPrint(s, region);
  const time = test.sliced ? `${printTime(test.sliced.seconds)} and ${fmt(test.sliced.grams, test.sliced.grams < 10 ? 1 : 0)} g, as sliced` : `not sliced: ${test.unavailable}`;
  return {
    lines: [
      `test print: ${test.box} of the part as laid out to print — ${test.pieces.join(", ")}, cut to it, on one plate; ${time}`,
      ...(test.pauses ? [`pauses: ${test.pauses}, at the heights the program pauses at inside the box`] : []),
      ...(test.bought ? [`bought parts: ${boughtWords(test.bought)}`] : []),
      ...(test.sliced && test.sliced.seconds > TEST_LONG ? [`warning: ${printTime(test.sliced.seconds)} is long for a test: a smaller box around the fit prints sooner`] : []),
    ],
    ...(test.picture ? { pictures: { dataUrl: test.picture, shows: `test print slice (${test.box}) laid out on the plate` } } : {}),
    exit: test.sliced ? OK : BROKEN,
    next: "tell the person the test print is on the Print tab: they save it there, print it, and answer Did it fit?",
  };
}

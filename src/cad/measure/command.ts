import { z } from "zod";
import { OK, type Doc, refused, type Result } from "../../commands/commands";
import { drivenBy } from "../../document/session";
import { plural } from "@platform/shared/fmt.ts";
import { carryOver, dismissSheet, missingPhotos, newSheetNumber, setSheet, sheetOf, sheetPictures } from "./measurements";
import { describeSheet, isOpen, MEASUREMENTS } from "./sheet";
import type { Sheet, SheetStep } from "./types";

/**
 * The measure command, at both doors (server.ts registers it before
 * add_file, a part's command): its arguments, what both doors say it does,
 * and what it does — a sheet given the person, its steps' pictures checked
 * first (a dry run), or the answers so far read back.
 */

/** What it does, as both doors list it. */
const DESCRIPTION = "Open a mobile measuring sheet for real-world caliper readings/photos (omit steps to read answers so far; set dismiss: true to close an open sheet).";

const XYZ = z.array(z.number()).length(3);
const XY = z.array(z.number()).length(2);
const STEP = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/),
  kind: z.enum(["number", "photo"]).optional(),
  title: z.string().min(1).max(80),
  how: z.string().min(1).max(600),
  tool: z.enum(["outside", "inside", "depth", "step", "ruler"]).optional(),
  unit: z.string().max(8).optional(),
  readings: z.number().int().min(1).max(5).optional(),
  hint: z.string().max(300).optional(),
  on: z
    .object({ from: XYZ, to: XYZ, view: z.enum(["top", "bottom", "front", "back", "left", "right", "isometric"]).optional() })
    .optional()
    .describe("line on built part (mm)"),
  photo: z.string().max(200).optional().describe("project JPEG path"),
  marks: z
    .array(z.object({ at: XY, to: XY.optional(), label: z.string().max(2).optional().describe("1–2 digit label, e.g. '1'") }))
    .max(8)
    .optional()
    .describe("photo markers in 0..1"),
});
const MEASURE = z.object({
  title: z.string().min(1).max(60).optional(),
  steps: z.array(STEP).min(1).max(20).optional().describe("omit to read current answers"),
  dry_run: z.boolean().optional().describe("preview step pictures without sending"),
  dismiss: z.boolean().optional().describe("close the open sheet without answers when the person declines to measure"),
});

/**
 * A measuring sheet for the person: made here, answered on its own page
 * (/measure/<id>?sheet=<n>, which stays its page once others follow it),
 * written into the project on Done (measurements.ts). One given while
 * another is open replaces it, keeping the person's answers to the steps it
 * asks again (sheet.ts carriedOver); where it keeps less, the replaced sheet
 * goes into the project as it stood (measurements.ts carryOver), and the
 * answer says what was kept where: a replaced sheet threw away readings and
 * photos unsaid.
 * In-app chat turns (including ACP coding agents via MCP) deliver completed
 * answers as the next chat message; standalone MCP clients read them directly.
 */
async function measure(p: Doc, a: z.infer<typeof MEASURE>): Promise<Result> {
  const s = await p.current();
  const page = (n: number) => p.link(`/measure/${encodeURIComponent(s.id)}?sheet=${n}`);
  const kept = sheetOf(s);
  if (a.dismiss) {
    if (a.steps) return refused("dismiss closes the open sheet and takes no steps");
    const r = await dismissSheet(s);
    if ("refused" in r) return refused(r.refused);
    return {
      lines: [`Measuring sheet ${r.sheet.n}, "${r.sheet.title}", dismissed.`],
      exit: OK,
      next: "carry on without the measuring sheet",
    };
  }
  if (!a.steps) {
    if (!kept) return refused("no measuring sheet has been given on this document", "measure with a title and steps");
    return {
      lines: describeSheet(kept),
      exit: OK,
      next: kept.done
        ? `the answers are in ${MEASUREMENTS} and the photos under measurements/ (in the workspace; use inspect_file for zoomed regions); read each size in the program with measured("<step id>")`
        : kept.dismissed
          ? "the measuring sheet was dismissed; carry on without it, or call measure with new steps if needed"
          : `the person is still measuring at ${page(kept.n)}`,
    };
  }
  if (!a.title) return refused("a measuring sheet needs a title");
  const ids = a.steps.map((st) => st.id);
  const twice = ids.filter((id, i) => ids.indexOf(id) !== i);
  if (twice.length) return refused(`each step needs its own id; ${[...new Set(twice)].join(", ")} is used twice`);
  const steps = a.steps.map((st) => ({ ...st, kind: st.kind ?? "number" })) as SheetStep[];
  const off = steps.find((st) => st.marks?.some((m) => [...m.at, ...(m.to ?? [])].some((f) => f < 0 || f > 1) || (m.label !== undefined && !/^\d{1,2}$/.test(m.label))));
  if (off) return refused(`${off.id}'s marks are fractions from 0 to 1 of the photo's width and height, each labeled with a number of one or two digits`);
  const missing = await missingPhotos(s, steps);
  if (missing.length) return refused(`${missing.join(", ")} ${missing.length > 1 ? "are" : "is"} not a JPEG in the project: marks go on a photo the person sent (assets/…) or an earlier sheet took (measurements/<sheet>-<step>.jpg)`, "with none of the place, ask for one on a sheet of photo steps first");
  const unbuilt = steps.some((st) => st.on) && !s.shown ? " Nothing is built yet, so no line on the part can be drawn." : "";
  if (a.dry_run) {
    const pictures = await sheetPictures(s, steps);
    return {
      lines: [`A dry run: the person has not been given the sheet. ${pictures ? `The picture shows ${pictures.shows}.` : "No step has a picture to show."}${unbuilt}`],
      exit: OK,
      ...(pictures ? { pictures } : {}),
      next: "check that each line lands where you mean, then measure again without dry_run",
    };
  }
  const open = kept && isOpen(kept) ? kept : undefined;
  const n = await newSheetNumber(s);
  const carried = open ? await carryOver(s, open, n, steps) : undefined;
  if (carried && "refused" in carried) return refused(`sheet ${open!.n}, which this one would replace, could not be kept in the project: ${carried.refused}`, `the person's sheet ${open!.n} stays open; give this one once the project can be written`);
  // Asked inside a piece of the driver's work — the app's agent's turn, or a coding agent's it runs, over MCP — the
  // sheet is that conversation's, on the model the work ran on (document/driver.ts `work`).
  const asking = drivenBy(s);
  const sheet: Sheet = {
    n,
    title: a.title,
    steps,
    answers: carried?.answers ?? {},
    at: Date.now(),
    door: asking ? "app" : "mcp",
    ...(asking ? { model: asking.model, ...(asking.effort ? { effort: asking.effort } : {}) } : {}),
  };
  await setSheet(s, sheet);
  const replaced = open && carried ? ` It replaces sheet ${open.n}, "${open.title}", which was not done${carried.kept.length ? `, and keeps the person's answers to ${carried.kept.join(", ")}` : ""}.` : "";
  const photos = open && Object.values(open.answers).some((x) => x.photo) ? ", its photos under measurements/" : "";
  const recorded = open && carried?.recorded ? ` Sheet ${open.n} is kept in ${MEASUREMENTS} as it stood, marked replaced${photos}.${carried.trimmed.map((t) => ` ${t}.`).join("")}` : "";
  const left = open && carried?.left.length ? [`Sheet ${open.n}'s answers to the steps this one does not ask:`, ...carried.left] : [];
  return {
    lines: [`Measuring sheet ${sheet.n}, "${sheet.title}", is open with ${plural(sheet.steps.length, "step")}: ${page(sheet.n)}${replaced}${recorded}${unbuilt}`, ...left],
    exit: OK,
    waits: true,
    next:
      sheet.door === "app"
        ? "the turn ends here: the person answers on the sheet, and their answers are the next message"
        : "give the person the link (on another device the document's Measuring sheet button opens it); after they press Done, measure with no steps gives the answers",
  };
}

export const MEASURE_COMMAND = { schema: MEASURE, description: DESCRIPTION, readOnly: false, run: measure };

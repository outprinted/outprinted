import { createHash } from "node:crypto";
import { isProject, projectOf } from "../../document/projects";
import { type Session, setSheet as saveSheet } from "../../document/session";
import { perProcess } from "@platform/shared/process.ts";
import { changeFiles } from "../../commands/draft";
import { deleteBlobs, documentBlobs, getBlob, putBlob } from "../../store/blobs";
import { madeOnce, readMade } from "../../engine/build/outputs";
import { projectFile as fileOf } from "../../store/project";
import { stepPictures } from "../ops";
import type { BuildState } from "../../engine/build/state";
import type { ReportNote } from "../../engine/output/report";
import { carriedOver, MEASUREMENTS, nextSheetNumber, photoPath, recordedSheets, unanswered, withSheet, type ShownSheet } from "./sheet";
import { type FitAnswer, fitRequest, type ResolvedSize, resolvedSizes, type Size, sizesOnFile, unconfirmed, unconfirmedLine, withCorrection, withFit } from "./sizes";
import type { Sheet, SheetStep } from "./types";

/**
 * A measuring sheet going into the project: its number, and Done. The
 * answers are kept with the document while the person measures (sheet.ts);
 * Done writes measurements.json beside SOURCES.md and the photos under
 * measurements/ as one version (the core's `changeFiles`), where both agents read
 * them like any other file, and the program's parameters cite them.
 *
 * The document keeps only its latest sheet; the ones before it are read back
 * from measurements.json for their pages, so the file stays the one place
 * they are kept. A past sheet's red line is drawn on the part as it is now,
 * by CAD's stepPictures.
 */

/** A step's picture, as CAD draws it (src/cad/shapes.ts StepPicture). */
type StepPicture = Parameters<typeof stepPictures>[1][number];

/** Every photo of a document's sheets in the blob store, kept with the document (the core's `documentBlobs`). */
const sheetBlobs = (doc: string) => documentBlobs("sheets", doc);

/** Where a step's photo waits for Done. */
export const photoBlob = (doc: string, sheet: Pick<Sheet, "n">, step: string) => `${sheetBlobs(doc)}/${sheet.n}/${step}.jpg`;

/** The document's measuring sheet, with the person's answers so far; none where no agent gave one. */
export const sheetOf = (s: Session): Sheet | undefined => s.sheet;

export const setSheet = (s: Session, sheet: Sheet | undefined): Promise<void> => saveSheet(s, sheet);

/** A file as the project holds it now, read by its path: the draft's when there is unbuilt work, else the current version's. */
function projectFile(s: Session, path: string): Promise<Uint8Array | undefined> {
  return fileOf(s.draft?.filesId ?? s.filesId, path);
}

async function measurementsText(s: Session): Promise<string | undefined> {
  const body = await projectFile(s, MEASUREMENTS);
  return body ? new TextDecoder().decode(body) : undefined;
}

/** measurements.json as the build on screen was made with it; none where it has none. */
export async function measurementsOn(s: BuildState): Promise<string | undefined> {
  const body = await fileOf(s.shown?.filesId ?? s.filesId, MEASUREMENTS);
  return body ? new TextDecoder().decode(body) : undefined;
}

/**
 * The sizes a document reads, each from the measurements.json it is kept
 * in, as that file stands, unbuilt work included (`measurementsText`): its
 * own, and where it is a part of a project, the project's (sizes.ts
 * resolvedSizes), as its next build reads them (links.ts measurementsOf).
 * The one place that says which file a size is from, for what the Measured
 * panel lists and where a correction of it is written (`correctSize`).
 */
async function sizeFiles(s: Session): Promise<{ sizes: ResolvedSize[]; own?: string; project?: { s: Session; text?: string } }> {
  const own = await measurementsText(s);
  const project = isProject(s) ? undefined : await projectOf(s.id);
  const text = project && (await measurementsText(project));
  return { sizes: resolvedSizes(sizesOnFile(own), sizesOnFile(text)), own, ...(project ? { project: { s: project, text } } : {}) };
}

/** The sizes a document reads, its project's among them, as the Measured panel lists them (`sizeFiles`). */
export const sizesOf = async (s: Session): Promise<ResolvedSize[]> => (await sizeFiles(s)).sizes;

/**
 * The person's correction of a size from the Measured panel, into the
 * measurements.json it is read from (`sizeFiles`, sizes.ts withCorrection),
 * a version of its own that Undo takes back, or unbuilt work where the
 * document has some: the document's own, or its project's, whose parts
 * that read it are rebuilt and whose parts open are told, as each lists
 * the project's sizes (draft.ts changeFiles). `note`, for the person, where
 * the build on screen does not take it now.
 */
export async function correctSize(s: Session, step: string, reading: string): Promise<{ saved: "version" | "draft"; of?: "project"; note?: string } | { refused: string }> {
  const { sizes, own, project } = await sizeFiles(s);
  const shared = sizes.find((x) => x.step === step)?.of && project;
  const r = withCorrection(shared ? shared.text : own, step, reading);
  if ("refused" in r) return r;
  const saved = await changeFiles(shared ? shared.s : s, { add: new Map([[MEASUREMENTS, new TextEncoder().encode(r.text)]]) }, `corrected ${step}: ${r.was.values.join(", ")} → ${r.now.values.join(", ")} ${r.now.unit}`);
  if ("refused" in saved) return saved;
  const last = s.history.at(-1);
  const note =
    !shared && saved.saved === "draft" && last
      ? "Kept with the unbuilt work: the build on screen takes it when that is built."
      : shared && last && s.printed && s.printed >= last.at
        ? "This part is printed: its build keeps the reading it was printed with until it is built again."
        : undefined;
  return { saved: saved.saved, ...(shared ? { of: "project" as const } : {}), ...(note ? { note } : {}) };
}

/** The sizes of the build on screen in doubt (sizes.ts unconfirmed): what the status bar, the Print tab, check_print and the build's report name. */
export const unconfirmedOn = async (s: BuildState): Promise<Size[]> => unconfirmed(await measurementsOn(s));

const ANSWERED: Record<FitAnswer, string> = { fits: "it fits", loose: "too loose", tight: "too tight" };

/**
 * The person's answer to "Did it fit?" for the latest version, the one the
 * Print tab shows, into measurements.json as a version of its own, which Undo
 * takes back (sizes.ts withFit): "It fits" confirms the sizes in doubt. Too
 * loose and too tight come with the request for the agent (sizes.ts
 * fitRequest).
 */
export async function answerFit(s: Session, answer: FitAnswer): Promise<{ saved: "version" | "draft"; request?: string } | { refused: string }> {
  const version = s.history.length;
  if (!version) return { refused: "nothing is built yet, so nothing was printed" };
  const text = withFit(await measurementsText(s), answer, version);
  if (text === undefined) return { refused: `${MEASUREMENTS} is not one the measuring sheets wrote, so the answer cannot be kept in it` };
  const r = await changeFiles(s, { add: new Map([[MEASUREMENTS, new TextEncoder().encode(text)]]) }, `printed v${version}: ${ANSWERED[answer]}`);
  if ("refused" in r) return r;
  return { saved: r.saved, ...(answer === "fits" ? {} : { request: fitRequest(answer, version, text) }) };
}

/** What each build's report says of the sizes in doubt, under `unconfirmed`: said after every build, so the agent never hands the part over as if they were sure. */
export const UNCONFIRMED_NOTE: ReportNote = { key: "unconfirmed", of: async (s) => unconfirmedLine(await unconfirmedOn(s)) };

const isJpeg = (b: Uint8Array | undefined) => !!b && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;

/** The steps' photos that are not a JPEG in the project, which is all a mark can go on. */
export async function missingPhotos(s: Session, steps: SheetStep[]): Promise<string[]> {
  const named = steps.filter((st) => st.photo).map((st) => st.photo!);
  const found = await Promise.all(named.map(async (p) => isJpeg(await projectFile(s, p))));
  return named.filter((_, i) => !found[i]);
}

/** Build a native `stepPictures` input from a step's annotated photo or 3D measurement line; null if neither. */
async function pictureOf(s: Session, st: SheetStep, caption: string): Promise<StepPicture | null> {
  if (st.photo) {
    const jpeg = await projectFile(s, st.photo);
    return isJpeg(jpeg) ? { caption, photo: { jpeg: jpeg!, marks: st.marks ?? [] } } : null;
  }
  return st.on && s.shown ? { caption, line: st.on } : null;
}

/**
 * The number a new sheet on this document takes: past the ones
 * measurements.json holds and the document's own, an open one it replaces
 * too, so a page still on that one cannot answer into the new (routes.ts).
 */
export async function newSheetNumber(s: Session): Promise<number> {
  return Math.max(nextSheetNumber(await measurementsText(s)), (sheetOf(s)?.n ?? 0) + 1);
}

/** Every sheet of the document in order: those in measurements.json, with the document's own — open, or done last — in place of its number. */
export async function documentSheets(s: Session): Promise<ShownSheet[]> {
  const own = sheetOf(s);
  const recorded = recordedSheets(await measurementsText(s)).filter((x) => x.n !== own?.n);
  return [...recorded, ...(own ? [own] : [])].sort((a, b) => a.n - b.n);
}

/** The sheet numbered n, or with no number the document's own. */
export async function sheetNumbered(s: Session, n?: number): Promise<ShownSheet | undefined> {
  return n === undefined ? sheetOf(s) : (await documentSheets(s)).find((x) => x.n === n);
}

/** A step's photo, waiting in the blob store; only a step of the sheet names one, so a path from a request never reaches the store. */
export function sheetPhoto(s: Session, step: string) {
  const sheet = sheetOf(s);
  return sheet?.steps.some((st) => st.id === step) ? getBlob(photoBlob(s.id, sheet, step)) : Promise.resolve(null);
}

/** A step that has no picture to draw. */
class Unpictured extends Error {}

/**
 * A step's picture for the person's page, on sheet n or the document's own:
 * its line on the built part (PNG), or its photo with the marks on it (JPEG).
 * Null for a step with neither, or a line with nothing built to draw it on.
 * Drawn in the box once by this process for the document, sheet, step,
 * build and files, and kept in the store (outputs.ts madeOnce): the page
 * asks again on every visit.
 */
export async function stepPicture(s: Session, step: string, n?: number): Promise<{ body: Uint8Array; type: string } | null> {
  const sheet = await sheetNumbered(s, n);
  const st = sheet?.steps.find((x) => x.id === step);
  if (!sheet || !st) return null;
  const name = `${createHash("sha256").update([s.id, sheet.n, step, s.shown?.output, s.draft?.filesId ?? s.filesId].join("\0")).digest("hex")}.picture`;
  try {
    await madeOnce(name, async () => {
      const item = await pictureOf(s, st, "");
      if (!item) throw new Unpictured();
      const [picture] = await stepPictures(item.line ? s.shown : undefined, [item], { width: 800, height: 600 });
      if (!picture) throw new Unpictured();
      return new TextEncoder().encode(picture.dataUrl);
    });
  } catch (e) {
    if (e instanceof Unpictured) return null;
    throw e;
  }
  const kept = await readMade(name);
  if (!kept) return null;
  const dataUrl = new TextDecoder().decode(kept);
  return { body: new Uint8Array(Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64")), type: dataUrl.slice(5, dataUrl.indexOf(";")) };
}

/**
 * Every step's picture on one sheet, captioned by step, for the agent to
 * check before the person is given them: lines on the part, and photos with
 * a grid in tenths over them to read off where the marks landed. Null when
 * no step has a picture.
 */
export async function sheetPictures(s: Session, steps: SheetStep[]): Promise<{ dataUrl: string; shows: string } | null> {
  const made = await Promise.all(steps.map(async (st, i) => ({ st, item: await pictureOf(s, st, `step ${i + 1}`) })));
  const shown = made.filter((x): x is { st: SheetStep; item: StepPicture } => !!x.item);
  if (!shown.length) return null;
  const [picture] = await stepPictures(s.shown, shown.map((x) => x.item), { width: 480, height: 360, sheet: true });
  if (!picture) return null;
  const photos = shown.some((x) => x.item.photo);
  return {
    dataUrl: picture.dataUrl,
    shows: `${shown.map((x) => `${x.item.caption} (${x.st.id})`).join(", ")}, as the person will see them${shown.length > 1 ? ", tiled and captioned" : ""}: a line on the part in red${photos ? "; on a photo, the marks in red over a grid of tenths numbered 1 to 9 from the top left, which the person does not see" : ""}`,
  };
}

/** Forget the photos of a sheet that has been written into the project, or replaced. */
const dropSheetPhotos = (doc: string, n: number) => deleteBlobs(`${sheetBlobs(doc)}/${n}`);

/**
 * What a new sheet numbered n, of these steps, keeps of the open sheet it
 * replaces (sheet.ts carriedOver): the answers, each kept one's photo moved
 * to the new sheet's number. Where it holds less than the person entered —
 * a step it no longer asks, fewer readings — the open sheet first goes into
 * the project as it stood, marked replaced, its photos with it, as one
 * version (`recorded`): those photos lived only in the blob store, and went.
 * Refused, nothing has changed, and the open sheet stays. The open sheet's
 * photos then leave the blob store.
 */
export async function carryOver(s: Session, open: Sheet, n: number, steps: SheetStep[]): Promise<(ReturnType<typeof carriedOver> & { recorded: boolean }) | { refused: string }> {
  const carried = carriedOver(open, steps);
  const recorded = carried.left.length > 0 || carried.trimmed.length > 0;
  if (recorded) {
    const r = await intoProject(s, open, `measurements: ${open.title}, replaced by sheet ${n}`, n);
    if ("refused" in r) return r;
  }
  for (const [step, a] of Object.entries(carried.answers)) {
    if (!a.photo) continue;
    const body = await getBlob(photoBlob(s.id, open, step));
    if (body) await putBlob(photoBlob(s.id, { n }, step), body);
    else delete a.photo;
  }
  await dropSheetPhotos(s.id, open.n);
  return { ...carried, recorded };
}

/**
 * Done: every step answered, the sheet and its photos go into the project,
 * and the sheet is marked done. Returns the photos as they were saved, so
 * they can go with the next message of the conversation that asked
 * (routes.ts, the core's `answersSentOn`).
 */
export async function finishSheet(s: Session): Promise<{ saved: "version" | "draft"; photos: Array<{ step: string; path: string; body: Uint8Array }> } | { refused: string }> {
  const sheet = sheetOf(s);
  if (!sheet) return { refused: "there is no measuring sheet on this document" };
  const key = `${s.id}/${sheet.n}`;
  if (sheet.done || finishing.has(key)) return { refused: "this sheet is done already" };
  if (sheet.dismissed) return { refused: "this sheet was dismissed" };
  const left = unanswered(sheet);
  if (left.length) return { refused: `answer every step first: ${left.map((st) => st.id).join(", ")}` };
  // Taken before anything awaits: a second Done meanwhile — a double tap, another device — is done already, not a second version and turn.
  finishing.add(key);
  try {
    return await finished(s, sheet);
  } finally {
    finishing.delete(key);
  }
}

/**
 * Dismiss the open measuring sheet without saving it to measurements.json,
 * dropping any pending step photos from the blob store.
 */
export async function dismissSheet(s: Session): Promise<{ sheet: Sheet } | { refused: string }> {
  const sheet = sheetOf(s);
  if (!sheet) return { refused: "there is no measuring sheet on this document" };
  const key = `${s.id}/${sheet.n}`;
  if (sheet.done || finishing.has(key)) return { refused: "this sheet is done already" };
  if (sheet.dismissed) return { refused: "this sheet was already dismissed" };
  finishing.add(key);
  try {
    const dismissed: Sheet = { ...sheet, dismissed: Date.now() };
    await setSheet(s, dismissed);
    await dropSheetPhotos(s.id, sheet.n);
    return { sheet: dismissed };
  } finally {
    finishing.delete(key);
  }
}

/** The sheets being finished in this process, by document and number. */
const finishing = perProcess("sheetsFinishing", () => new Set<string>());

/** The rest of a sheet's Done, which no other Done is doing. */
async function finished(s: Session, sheet: Sheet): Promise<{ saved: "version" | "draft"; photos: Array<{ step: string; path: string; body: Uint8Array }> } | { refused: string }> {
  const r = await intoProject(s, { ...sheet, done: Date.now() }, `measurements: ${sheet.title}`);
  if ("refused" in r) return r;
  await setSheet(s, r.written);
  await dropSheetPhotos(s.id, sheet.n);
  return { saved: r.saved, photos: r.photos };
}

/**
 * A sheet into the project as one version, labeled `label`: measurements.json
 * with it in, done, or replaced by sheet `by` (sheet.ts withSheet), and each
 * of its photos under measurements/. `written` is the sheet as the file says
 * it.
 */
async function intoProject(s: Session, sheet: Sheet, label: string, by?: number): Promise<{ saved: "version" | "draft"; photos: Array<{ step: string; path: string; body: Uint8Array }>; written: Sheet } | { refused: string }> {
  const photos: Array<{ step: string; path: string; body: Uint8Array }> = [];
  const answers = { ...sheet.answers };
  for (const st of sheet.steps) {
    if (!answers[st.id]?.photo) continue;
    const body = await getBlob(photoBlob(s.id, sheet, st.id));
    // A photo the store lost is not named in the file as if it were there.
    if (body) photos.push({ step: st.id, path: photoPath(sheet, st.id), body });
    else answers[st.id] = { ...answers[st.id], photo: false };
  }
  const written = { ...sheet, answers };
  const merged = withSheet(await measurementsText(s), written, by);
  const files = new Map<string, Uint8Array>([[MEASUREMENTS, new TextEncoder().encode(merged.text)], ...photos.map((p) => [p.path, p.body] as [string, Uint8Array])]);
  // A measurements.json this did not write is kept beside the new one, not merged into or lost.
  if (merged.kept !== undefined) files.set("measurements.old.json", new TextEncoder().encode(merged.kept));
  const r = await changeFiles(s, { add: files }, label);
  if ("refused" in r) return r;
  return { saved: r.saved, photos, written };
}

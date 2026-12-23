import { z } from "zod";
import { plural } from "@platform/shared/fmt.ts";
import type { Sheet, SheetAnswer, SheetStep } from "./types";

/**
 * A measuring sheet, as data: which of its steps are answered, what an
 * answer from the page may hold, where each photo goes in the project, and
 * the words the sheet is reported in — to the agent that asked, and in the
 * project's measurements.json, which is also where a sheet done before the
 * document's latest is read back from to be shown on its page. Every number
 * starts empty and only the person fills it in: a guess of the agent's, shown
 * as an answer to accept, was clicked and read back as a measurement.
 */

export const MEASUREMENTS = "measurements.json";
const PHOTOS = "measurements";

/** Where a step's photo goes in the project on Done. */
export const photoPath = (sheet: Pick<Sheet, "n">, step: string) => `${PHOTOS}/${sheet.n}-${step}.jpg`;

/** Where it waits until then: in the blob store, kept with the document (measurements.ts `photoBlob`). */

/**
 * A number step has a reading, a photo step its photo; either is answered as
 * well by asking to be shown again or by a note alone — "I don't understand",
 * "a ruler won't fit there" — which Done then takes to the agent, rather than
 * leaving it on a sheet that cannot be finished.
 */
export function isAnswered(step: SheetStep, a: SheetAnswer | undefined): boolean {
  if (!a) return false;
  if (a.again || a.note) return true;
  return step.kind === "photo" ? !!a.photo : !!a.values?.length;
}

export const unanswered = (sheet: Sheet) => sheet.steps.filter((st) => !isAnswered(st, sheet.answers[st.id]));

/** Whether a measuring sheet is still open and awaiting answers. */
export const isOpen = <T extends Pick<Sheet, "done" | "dismissed">>(sheet: T | undefined): sheet is T => !!sheet && !sheet.done && !sheet.dismissed;

/** The sheet as the document's button shows it. */
export const sheetSummary = (sheet: Sheet) => ({
  n: sheet.n,
  title: sheet.title,
  steps: sheet.steps.length,
  answered: sheet.steps.length - unanswered(sheet).length,
  ...(sheet.done ? { done: sheet.done } : {}),
  ...(sheet.dismissed ? { dismissed: sheet.dismissed } : {}),
});

/** Reads a persisted measuring sheet from document JSON. */
export function readSheet(written: unknown): Sheet | undefined {
  const sheet = written as Partial<Sheet> | null | undefined;
  return sheet && typeof sheet.n === "number" && Array.isArray(sheet.steps) && sheet.answers && typeof sheet.answers === "object" ? (sheet as Sheet) : undefined;
}

/** The units a length is typed in on the sheet, by how many millimeters each is: a step in either takes its readings in either. */
const LENGTH: Record<string, number> = { mm: 1, in: 25.4 };

/** Whether a step's readings can be typed in millimeters or in inches: a length in one of them. */
export const switchable = (step: Pick<SheetStep, "unit">) => (step.unit ?? "mm") in LENGTH;

/**
 * A reading as typed on the sheet: a decimal, a comma as its point; a
 * fraction, "5/16"; or a whole number and a fraction, "1 5/16" — in
 * `typedIn`, or in a unit written after it ("5/16 in", `5/16"`, "8 mm"). As
 * the step's `unit` keeps it: converted where it was typed in the other
 * length, to a hundredth of a millimeter or a ten-thousandth of an inch,
 * with what was typed and its unit where that is not the number kept.
 * Undefined for an empty box, null for what does not read as one.
 */
export function readingOf(text: string, typedIn: string, unit: string): { value: number; typed?: string } | null | undefined {
  const t = text.trim().toLowerCase().replace(",", ".");
  if (!t) return undefined;
  const [, body, said] = /^(.*?)\s*(mm|inches|inch|in|")?$/.exec(t)!;
  const from = said === undefined ? typedIn : said === "mm" ? "mm" : "in";
  const fraction = /^(?:(\d+)[\s-]+)?(\d+)\s*\/\s*(\d+)$/.exec(body);
  const n = fraction ? Number(fraction[1] ?? 0) + Number(fraction[2]) / Number(fraction[3]) : /^[+-]?(\d+\.?\d*|\.\d+)$/.test(body) ? Number(body) : NaN;
  if (!Number.isFinite(n)) return null;
  if (from === unit) return { value: n, ...(fraction ? { typed: `${body} ${from}` } : {}) };
  if (!(from in LENGTH) || !(unit in LENGTH)) return null;
  const places = unit === "mm" ? 100 : 10000;
  return { value: Math.round((n * LENGTH[from]) / LENGTH[unit] * places) / places, typed: `${body} ${from}` };
}

/**
 * An answer as the page sends it, checked against its step: at most as many
 * readings as the step asks for, each a finite number, and what was typed
 * for each where the page sends it, which must read as those readings; the
 * two flags; a note. A photo is stored by the route and only marked here.
 * The error is a sentence for the page.
 */
export function readAnswer(step: SheetStep, body: Record<string, unknown>, photo: boolean): SheetAnswer | string {
  const answer: SheetAnswer = { at: Date.now() };
  // An empty list is no reading.
  if (body.values !== undefined && !(Array.isArray(body.values) && !body.values.length)) {
    if (step.kind === "photo") return `${step.id} asks for a photo, not a number`;
    const values = Array.isArray(body.values) ? body.values : [body.values];
    if (!values.every((v) => typeof v === "number" && Number.isFinite(v))) return "each reading has to be a number";
    if (values.length > (step.readings ?? 1)) return `${step.id} asks for ${plural(step.readings ?? 1, "reading")}`;
    if (values.length) answer.values = values as number[];
  }
  if (body.typed !== undefined) {
    const typed = body.typed;
    const unit = step.unit ?? "mm";
    if (!answer.values || !Array.isArray(typed) || typed.length !== answer.values.length || !typed.every((t) => typeof t === "string" && t.length <= 40)) return "typed is what was typed for each reading";
    if (!typed.every((t: string, i) => readingOf(t, unit, unit)?.value === answer.values![i])) return "what was typed does not read as the readings";
    answer.typed = typed;
  }
  for (const flag of ["unsure", "again"] as const) {
    if (body[flag] === undefined) continue;
    if (typeof body[flag] !== "boolean") return `${flag} is true or false`;
    if (body[flag]) answer[flag] = true;
  }
  if (body.note !== undefined) {
    if (typeof body.note !== "string" || body.note.length > 500) return "a note is text, 500 characters at most";
    if (body.note.trim()) answer.note = body.note.trim();
  }
  if (photo) answer.photo = true;
  return answer;
}

/** A step's answer in words: its readings and unit, or what the person said instead. */
function answerText(sheet: Sheet, step: SheetStep): string {
  const a = sheet.answers[step.id];
  return a && isAnswered(step, a) ? answerWords(sheet, step, a) : "not answered";
}

function answerWords(sheet: Sheet, step: SheetStep, a: SheetAnswer): string {
  const parts: string[] = [];
  if (a.values?.length) parts.push(`${a.values.join(", ")} ${step.unit ?? "mm"}${a.typed ? ` (typed ${a.typed.join(", ")})` : ""}${a.unsure ? " (not sure)" : ""}`);
  else if (step.kind === "number") parts.push("no reading");
  if (a.again) parts.push("asks to be shown again");
  if (a.photo) parts.push(`${step.kind === "photo" ? "photo" : "photo of the reading"} ${sheet.done ? photoPath(sheet, step.id) : "taken"}`);
  else if (step.kind === "photo") parts.push("no photo");
  if (a.note) parts.push(`note: "${a.note}"`);
  return parts.join("; ");
}

/** The sheet in words, for the agent: how far it got, and each step's answer. */
export function describeSheet(sheet: Sheet): string[] {
  if (sheet.dismissed) return [`Measuring sheet ${sheet.n}, "${sheet.title}": dismissed.`];
  const left = unanswered(sheet).length;
  const state = sheet.done ? `done, saved in ${MEASUREMENTS}` : left ? `${sheet.steps.length - left} of ${sheet.steps.length} steps answered so far` : "every step answered; waiting for Done";
  return [`Measuring sheet ${sheet.n}, "${sheet.title}": ${state}.`, ...sheet.steps.map((st) => `- ${st.id} (${st.title}): ${answerText(sheet, st)}`)];
}

/**
 * What a new sheet keeps of the open one it replaces, so that sending a sheet
 * again, a step added or reworded, throws away nothing the person entered:
 * the answer to each step it asks again by the same id, kind and unit — the
 * readings, as many as the step asks for now, "not sure", the note and the
 * photo. "Show me again" is not kept: the new sheet shows the step again.
 * `kept` names the steps whose answers it keeps; `left` says in words the
 * answers of the steps it no longer asks, and `trimmed` the steps that now
 * ask fewer readings than the person took: what the new sheet does not hold,
 * which the replaced sheet keeps in the project (measurements.ts carryOver).
 */
export function carriedOver(open: Sheet, steps: SheetStep[]): { answers: Record<string, SheetAnswer>; kept: string[]; left: string[]; trimmed: string[] } {
  const answers: Record<string, SheetAnswer> = {};
  const left: string[] = [];
  const trimmed: string[] = [];
  for (const was of open.steps) {
    const a = open.answers[was.id];
    if (!a?.values?.length && !a?.photo && !a?.note) continue;
    const now = steps.find((st) => st.id === was.id && st.kind === was.kind && (st.unit ?? "mm") === (was.unit ?? "mm"));
    if (!now) {
      left.push(`- ${was.id} (${was.title}): ${answerWords(open, was, a)}`);
      continue;
    }
    const { again: _, values, typed, ...rest } = a;
    const most = now.readings ?? 1;
    if (values && values.length > most) trimmed.push(`${now.id} keeps the first ${most} of its ${values.length} readings`);
    answers[now.id] = { ...rest, ...(values?.length ? { values: values.slice(0, most), ...(typed ? { typed: typed.slice(0, most) } : {}) } : {}) };
  }
  return { answers, kept: Object.keys(answers), left, trimmed };
}

/**
 * A done sheet as the next message to the app's agent: its answers in words,
 * and its photos attached so the model sees them, in the order the words
 * name them.
 */
export function sheetMessage(sheet: Sheet, photos: Array<{ step: string; body: Uint8Array }>): { text: string; files: string[] } {
  return {
    text: [...describeSheet(sheet), ...(photos.length ? [`The photos are attached in this order: ${photos.map((p) => p.step).join(", ")}.`] : [])].join("\n"),
    files: photos.map((p) => `data:image/jpeg;base64,${Buffer.from(p.body).toString("base64")}`),
  };
}

/**
 * One step as measurements.json keeps it: what it asked, enough to show it
 * again as it was asked, and its answer. `photo` is the answer's photo in the
 * project, as the files already written say it, so the photo the step's
 * marks were drawn on is kept as `on_photo`.
 */
interface RecordedStep {
  id: string;
  kind: SheetStep["kind"];
  title: string;
  how: string;
  tool?: SheetStep["tool"];
  unit?: string;
  readings?: number;
  hint?: string;
  on?: SheetStep["on"];
  on_photo?: string;
  marks?: SheetStep["marks"];
  values?: number[];
  typed?: string[];
  unsure?: boolean;
  again?: boolean;
  note?: string;
  photo?: string;
  /** When the person corrected the reading in the Measured panel, as an ISO date (sizes.ts withCorrection). */
  corrected?: string;
}

/** One sheet as measurements.json keeps it: done, or replaced before it was. */
interface Recorded {
  sheet: number;
  title: string;
  /** When Done was pressed, as an ISO date. */
  done?: string;
  /** When sheet `replaced_by` took its place before Done, as an ISO date: it is kept as it stood then, so nothing the person entered is lost. */
  replaced?: string;
  replaced_by?: number;
  steps: RecordedStep[];
}

/** A sheet as its page shows it: the document's own, or one read back from measurements.json, with the sheet that replaced it before it was done. */
export type ShownSheet = Pick<Sheet, "n" | "title" | "steps" | "answers" | "done" | "dismissed"> & { replaced?: number };

/** A sheet as measurements.json keeps it: done, or replaced by sheet `by` before it was. */
function record(sheet: Sheet, by?: number): Recorded {
  return {
    sheet: sheet.n,
    title: sheet.title,
    ...(by === undefined ? { done: new Date(sheet.done ?? Date.now()).toISOString() } : { replaced: new Date().toISOString(), replaced_by: by }),
    steps: sheet.steps.map((st) => {
      const a = sheet.answers[st.id] ?? { at: 0 };
      return {
        id: st.id,
        kind: st.kind,
        title: st.title,
        how: st.how,
        ...(st.tool ? { tool: st.tool } : {}),
        ...(st.kind === "number" ? { unit: st.unit ?? "mm" } : {}),
        ...(st.readings ? { readings: st.readings } : {}),
        ...(st.hint ? { hint: st.hint } : {}),
        ...(st.on ? { on: st.on } : {}),
        ...(st.photo ? { on_photo: st.photo, ...(st.marks ? { marks: st.marks } : {}) } : {}),
        ...(a.values?.length ? { values: a.values, ...(a.typed ? { typed: a.typed } : {}) } : {}),
        ...(a.unsure ? { unsure: true } : {}),
        ...(a.again ? { again: true } : {}),
        ...(a.note ? { note: a.note } : {}),
        ...(a.photo ? { photo: photoPath(sheet, st.id) } : {}),
      };
    }),
  };
}

/** An existing measurements.json: its sheets, and what else it holds, the prints' answers (sizes.ts); none when there is no file, or it is not one this wrote. */
export function measurementsIn(text: string | undefined): { sheets: Recorded[]; rest: Record<string, unknown> } | undefined {
  if (text === undefined) return { sheets: [], rest: {} };
  try {
    const { sheets, ...rest } = JSON.parse(text) as { sheets?: unknown };
    return Array.isArray(sheets) && sheets.every((x) => Number.isSafeInteger(x?.sheet) && x.sheet >= 1) ? { sheets, rest } : undefined;
  } catch {
    return undefined;
  }
}

const sheetsIn = (text: string | undefined): Recorded[] | undefined => measurementsIn(text)?.sheets;

const words = (x: unknown) => (typeof x === "string" ? x : undefined);

/** A field that is left out where it does not hold what it should. */
const lenient = <T extends z.ZodType>(t: T) => t.optional().catch(undefined);
const POINT = z.tuple([z.number(), z.number(), z.number()]);
const AT = z.tuple([z.number(), z.number()]);

/**
 * A step of a recorded sheet as this reads it: each field that holds what
 * it should, the rest left out, and nothing for one with no id. The file is
 * the project's, which a person or an agent may write by hand, and its
 * steps are shown on the sheet's page and drawn in the engine as this
 * writes them: a step of `null` stopped every sheet's page of the document
 * with a server error, and a note or a reading not as this writes it took
 * the sheet's page down in the browser.
 */
const RECORDED_STEP = z.object({
  id: z.string().min(1),
  kind: z.enum(["number", "photo"]).catch("number"),
  title: lenient(z.string()),
  how: z.string().catch(""),
  tool: lenient(z.enum(["outside", "inside", "depth", "step", "ruler"]) satisfies z.ZodType<SheetStep["tool"]>),
  unit: lenient(z.string()),
  readings: lenient(z.int().min(1).max(5)),
  hint: lenient(z.string()),
  on: lenient(z.object({ from: lenient(POINT), to: lenient(POINT), view: lenient(z.string()) })),
  on_photo: lenient(z.string()),
  marks: lenient(z.array(z.object({ at: AT, to: lenient(AT), label: lenient(z.string()) }).nullable().catch(null))),
  values: lenient(z.array(z.number())),
  typed: lenient(z.array(z.string())),
  unsure: lenient(z.literal(true)),
  again: lenient(z.literal(true)),
  note: lenient(z.string()),
  photo: lenient(z.string()),
  corrected: lenient(z.string()),
});

function recordedStep(x: unknown): RecordedStep | undefined {
  const read = RECORDED_STEP.safeParse(x);
  if (!read.success) return undefined;
  const st = read.data;
  const marks = st.marks?.flatMap((m) => (m ? [{ at: m.at, ...(m.to ? { to: m.to } : {}), ...(m.label ? { label: m.label } : {}) }] : []));
  return {
    id: st.id,
    kind: st.kind,
    title: st.title ?? st.id,
    how: st.how,
    ...(st.tool ? { tool: st.tool } : {}),
    ...(st.unit ? { unit: st.unit } : {}),
    ...(st.readings ? { readings: st.readings } : {}),
    ...(st.hint ? { hint: st.hint } : {}),
    ...(st.on?.from && st.on.to ? { on: { from: st.on.from, to: st.on.to, ...(st.on.view ? { view: st.on.view } : {}) } } : {}),
    ...(st.on_photo ? { on_photo: st.on_photo } : {}),
    ...(marks?.length ? { marks } : {}),
    ...(st.values ? { values: st.values, ...(st.typed?.length === st.values.length ? { typed: st.typed } : {}) } : {}),
    ...(st.unsure ? { unsure: true } : {}),
    ...(st.again ? { again: true } : {}),
    ...(st.note ? { note: st.note } : {}),
    ...(st.photo ? { photo: st.photo } : {}),
    ...(st.corrected ? { corrected: st.corrected } : {}),
  };
}

/**
 * The sheets measurements.json holds, read back to be shown: each step as it
 * was asked and the answer it got, dated when the sheet was done, or when
 * another replaced it, which `replaced` names. A record written before a
 * field was kept shows without it. A recorded sheet, done or replaced, never
 * shows as a form to fill in, even when its date does not read.
 */
export function recordedSheets(text: string | undefined): ShownSheet[] {
  return (sheetsIn(text) ?? []).map((r) => {
    const done = Date.parse(words(r.done) ?? words(r.replaced) ?? "") || 1;
    const steps = (Array.isArray(r.steps) ? (r.steps as unknown[]) : []).flatMap((st) => recordedStep(st) ?? []);
    return {
      n: r.sheet,
      title: words(r.title) ?? `Sheet ${r.sheet}`,
      done,
      ...(typeof r.replaced_by === "number" ? { replaced: r.replaced_by } : {}),
      steps: steps.map(({ values, typed, unsure, again, note, photo, on_photo, corrected, ...asked }) => ({ ...asked, ...(on_photo ? { photo: on_photo } : {}) })),
      answers: Object.fromEntries(
        steps.map((st) => [
          st.id,
          {
            at: done,
            ...(st.values ? { values: st.values, ...(st.typed ? { typed: st.typed } : {}) } : {}),
            ...(st.unsure ? { unsure: true } : {}),
            ...(st.again ? { again: true } : {}),
            ...(st.note ? { note: st.note } : {}),
            ...(st.photo ? { photo: true } : {}),
            ...(Date.parse(st.corrected ?? "") ? { corrected: Date.parse(st.corrected!) } : {}),
          },
        ]),
      ),
    };
  });
}

/** The number a new sheet takes: one more than any measurements.json already holds. */
export function nextSheetNumber(text: string | undefined): number {
  return Math.max(0, ...(sheetsIn(text) ?? []).map((x) => x.sheet)) + 1;
}

/**
 * measurements.json with this sheet in it, done, or replaced by sheet `by`:
 * added, or in place of the one of the same number. A file this did not
 * write is not merged into; `kept` says it was left as it was, under another
 * name, so nothing the agent wrote is lost.
 */
export function withSheet(text: string | undefined, sheet: Sheet, by?: number): { text: string; kept?: string } {
  const file = measurementsIn(text);
  const next = [...(file?.sheets ?? []).filter((x) => x.sheet !== sheet.n), record(sheet, by)].sort((a, b) => a.sheet - b.sheet);
  return { text: `${JSON.stringify({ sheets: next, ...file?.rest }, null, 2)}\n`, ...(file ? {} : { kept: text }) };
}

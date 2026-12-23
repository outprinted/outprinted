import { json } from "@platform/shared/response.ts";
import type { Session } from "../../document/session";
import { deleteBlobs, putBlob } from "../../store/blobs";
import { documentExists, ready, settled } from "../../document/session";
import { sendAnswersOn } from "../../document/driver";
import { answerFit, correctSize, dismissSheet, documentSheets, finishSheet, measurementsOn, photoBlob, setSheet, sheetNumbered, sheetOf, sheetPhoto, stepPicture } from "./measurements";
import { readAnswer, sheetMessage } from "./sheet";
import { FIT_ANSWERS, type FitAnswer, fitsOnFile, sizesOnFile, unconfirmed } from "./sizes";
import type { Sheet } from "./types";
import { readsFit } from "../build123d/program";
import { treeHardware } from "../build123d/tree";

/**
 * Measuring sheet routes under `/api/session/$id/sheet*`:
 * - `GET/POST/DELETE /sheet`: read open/archived sheet, save one step answer (kept on document until Done), or dismiss the open sheet without saving answers
 * - `POST /sheet/done`: commit sheet and photos to `measurements.json` and post chat reply if chat-initiated
 * - `GET /sheet/photo`: serve a step's pending photo blob
 * - `GET /sheet/picture`: render a step's 3D measurement line or marked photo
 * - `GET /fit`: the sizes on file of the build on screen, those in doubt, and the last answer to "Did it fit?"
 * - `POST /fit`: the person's answer for the latest version, kept in `measurements.json`, with the request Too loose and Too tight send
 * - `POST /size`: the person's correction of a size from the Measured panel, into the `measurements.json` it is read from, the project's for a part that reads the project's
 */

/** What a route under a document's id is called with, as much of it as these read. */
interface Call {
  request: Request;
  params: { id: string };
  open(): Promise<Session>;
}

/** A photo is stored as sent; this bounds one. */
const PHOTO_BYTES = 8 * 1024 * 1024;

const noDocument = () => json({ error: "no such document" }, 404);

/** An answer or Done from the page of a sheet other than the open one — one it replaced — refused, so it lands on no sheet but its own; none for the open one. */
function notOpen(named: unknown, open: Sheet): Response | undefined {
  if (named === open.n) return undefined;
  return json({ error: typeof named === "number" ? `This is sheet ${named}, which sheet ${open.n} has replaced: reload the page to answer that one.` : "This names no sheet: reload the page." }, 409);
}

export const sheet = {
  GET: async ({ params, request, open }: Call) => {
    if (!(await documentExists(params.id))) return noDocument();
    const s = await open();
    const n = new URL(request.url).searchParams.get("n");
    const shown = await sheetNumbered(s, n === null ? undefined : Number(n));
    if (!shown) return json({ error: `this document has no measuring sheet${n === null ? "" : ` ${n}`}` }, 404);
    return json({ sheet: shown, title: s.title, sheets: (await documentSheets(s)).map((x) => ({ n: x.n, title: x.title })) });
  },

  POST: async ({ params, request, open }: Call) => {
    if (!(await documentExists(params.id))) return noDocument();
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return json({ error: "the body is not JSON" }, 400);
    }
    const s = await open();
    const sheet = sheetOf(s);
    if (!sheet) return json({ error: "this document has no measuring sheet" }, 404);
    const other = notOpen(body.sheet, sheet);
    if (other) return other;
    if (sheet.done) return json({ error: "this sheet is done; the agent has its answers" }, 409);
    if (sheet.dismissed) return json({ error: "this sheet was dismissed" }, 409);
    const step = sheet.steps.find((st) => st.id === body.step);
    if (!step) return json({ error: `the sheet has no step ${String(body.step)}` }, 400);

    let photo = !!sheet.answers[step.id]?.photo;
    if (body.photo === null) {
      await deleteBlobs(photoBlob(s.id, sheet, step.id));
      photo = false;
    } else if (body.photo !== undefined) {
      const m = typeof body.photo === "string" ? /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(body.photo) : null;
      if (!m) return json({ error: "a photo is sent as a JPEG data URL" }, 400);
      const bytes = Buffer.from(m[1], "base64");
      if (bytes.length > PHOTO_BYTES) return json({ error: "the photo is too large" }, 413);
      await putBlob(photoBlob(s.id, sheet, step.id), bytes);
      photo = true;
    }
    const answer = readAnswer(step, body, photo);
    if (typeof answer === "string") return json({ error: answer }, 400);
    // Read again after the awaits above: another answer may have been saved meanwhile.
    const now = sheetOf(s);
    if (now?.n !== sheet.n || now.done) return json({ error: "the sheet changed meanwhile; reload it" }, 409);
    await setSheet(s, { ...now, answers: { ...now.answers, [step.id]: answer } });
    return json({ ok: true, answer });
  },

  DELETE: async ({ params, request, open }: Call) => {
    if (!(await documentExists(params.id))) return noDocument();
    const s = await open();
    const current = sheetOf(s);
    if (!current) return json({ error: "this document has no measuring sheet" }, 404);
    const n = new URL(request.url).searchParams.get("n");
    if (n !== null) {
      const parsed = Number(n);
      const other = notOpen(Number.isSafeInteger(parsed) ? parsed : undefined, current);
      if (other) return other;
    }
    const r = await dismissSheet(s);
    if ("refused" in r) return json({ error: r.refused }, 409);
    return json({ ok: true });
  },
};

export const done = {
  POST: async ({ request, params, open }: Call) => {
    if (!(await documentExists(params.id))) return noDocument();
    const s = await open();
    // Read from a copy: the body goes on with the request to whoever sends the answers, for its endpoint.
    const named = ((await request.clone().json().catch(() => null)) as { sheet?: unknown } | null)?.sheet;
    const current = sheetOf(s);
    const other = current && notOpen(named, current);
    if (other) return other;
    const r = await finishSheet(s);
    if ("refused" in r) return json({ error: r.refused }, 409);
    const sheet = sheetOf(s)!;
    const { text, files } = sheetMessage(sheet, r.photos);
    const message = { text, files: files.map((url) => ({ url, mediaType: "image/jpeg" })) };
    const sending = sheet.door === "app" ? sendAnswersOn({ doc: s, message, ...(sheet.model ? { model: sheet.model } : {}), ...(sheet.effort ? { effort: sheet.effort } : {}), request }) : undefined;
    if (!sending) return json({ ok: true, saved: r.saved });
    const { sent, error } = await sending;
    return json({ ok: true, saved: r.saved, sent, ...(error ? { sendError: error } : {}) });
  },
};

export const photo = {
  GET: async ({ params, request, open }: Call) => {
    if (!(await documentExists(params.id))) return noDocument();
    const step = new URL(request.url).searchParams.get("step") ?? "";
    const body = await sheetPhoto(await open(), step);
    if (!body) return json({ error: "no photo for that step" }, 404);
    return new Response(body as BodyInit, { headers: { "content-type": "image/jpeg", "cache-control": "no-store" } });
  },
};

export const picture = {
  GET: async ({ params, request, open }: Call) => {
    if (!(await documentExists(params.id))) return noDocument();
    const s = await open();
    await settled(s);
    const q = new URL(request.url).searchParams;
    const n = q.get("n");
    const made = await stepPicture(s, q.get("step") ?? "", n === null ? undefined : Number(n));
    if (!made) return json({ error: "no picture for that step" }, 404);
    return new Response(made.body as BodyInit, { headers: { "content-type": made.type, "cache-control": "no-store" } });
  },
};

/**
 * What the Print tab says of the fit: the sizes in doubt, how many are on
 * file, and the last answer to "Did it fit?" (sizes.ts), as the build on
 * screen was made with them; and whether the part has a fit to test at all
 * (`fitted`): sizes on file or read with measured(), a gap kept with fit(),
 * or bought parts set into it. A long print of a part with none of those is
 * offered no test of its fit.
 */
export const fit = {
  GET: async ({ params, open }: Call) => {
    if (!(await documentExists(params.id))) return noDocument();
    const s = await ready(await open());
    const text = await measurementsOn(s);
    const sizes = sizesOnFile(text).length;
    const fitted = sizes > 0 || (await readsFit(s.code)) || !!(s.shown && treeHardware(s));
    return json({ unconfirmed: unconfirmed(text), sizes, last: fitsOnFile(text).at(-1) ?? null, fitted });
  },

  POST: async ({ params, request, open }: Call) => {
    if (!(await documentExists(params.id))) return noDocument();
    const answer = ((await request.json().catch(() => null)) as { answer?: unknown } | null)?.answer;
    if (!FIT_ANSWERS.includes(answer as FitAnswer)) return json({ error: `answer is one of ${FIT_ANSWERS.join(", ")}` }, 400);
    const r = await answerFit(await ready(await open()), answer as FitAnswer);
    return "refused" in r ? json({ error: r.refused }, 409) : json({ ok: true, ...r });
  },
};

/** `{ step, reading }`: the reading as typed, in the size's unit or with another written after it ("5/16 in"). */
export const size = {
  POST: async ({ params, request, open }: Call) => {
    if (!(await documentExists(params.id))) return noDocument();
    const body = (await request.json().catch(() => null)) as { step?: unknown; reading?: unknown } | null;
    if (typeof body?.step !== "string" || typeof body.reading !== "string" || body.reading.length > 40) return json({ error: "step is a size's id, and reading what was typed for it" }, 400);
    const r = await correctSize(await ready(await open()), body.step, body.reading);
    return "refused" in r ? json({ error: r.refused }, 409) : json({ ok: true, ...r });
  },
};

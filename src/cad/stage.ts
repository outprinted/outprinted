import { createHash } from "node:crypto";
import { z } from "zod";
import { keepMade, readMade } from "../engine/build/outputs";
import type { BuildState } from "../engine/build/state";
import { plural } from "@platform/shared/fmt.ts";
import type { Drawing } from "./drawings";
import { drawingsOn, drawnCount, drawnHash, drawnNotes, personShown } from "./drawn";
import { type FaceNote, POINTED, pointedNotes } from "./pointed";
import { type Frame, isSectionPlane, type SectionPlane } from "./section";
import { drawnSheet } from "./sheet";
import { sourcesInTime } from "./source";
import { cadOf, onScreen } from "./state";

/** What the person currently points at or drew in the viewport. */
export interface Pointed {
  at: number;
  words: string;
  /** What is selected, in words, where anything is: all that is news after an answer that gives the drawings. */
  selected?: string;
  said(): Promise<{ lines: string[]; pictures: string[] }>;
}

/** What of what the person points at a call's answer gives itself, so a line after it does not send the model on for it: all of it (pointed), or their drawings (read_drawings). */
export type Gives = "pointing" | "drawings";

/**
 * A part's stage, as the server keeps it: what the page's viewport reports
 * of itself — the plane it cuts its section on, what the person points at,
 * their own view of their drawings — kept in CAD's cache of the document
 * (state.ts `cadOf`), in this process only, as the page's own state is, and
 * lost with the document's session, the screenshot itself in the store. It
 * reaches the server two ways: with each message to the app's agent, in the
 * body of the turn's request (`message`), and as the person points (the
 * pointing route, `pointAt`). What a model is told of it: the notes of what
 * was pointed at with the message, and what is pointed at now (`pointing`,
 * MCP's pointed, with the person's view), each with what the person drew on
 * the part, which the document keeps (drawn.ts); a model's pictures of a
 * part are cut on the plane kept here.
 */

/** A screenshot of the viewport as the document keeps it: its view, the plane a section was cut on, and the name the store keeps its picture under. */
export interface Shot {
  view: string;
  section?: SectionPlane;
  picture: string;
}

/** The page's screenshots kept in the store, each under the hash of its picture, and named here by that. */
function keepShots(frames: Array<{ view: string; dataUrl: string; section?: SectionPlane | undefined }>): Shot[] {
  return frames.map((f) => {
    const picture = `${createHash("sha256").update(f.dataUrl).digest("hex")}.shot`;
    keepMade(picture, new TextEncoder().encode(f.dataUrl));
    return { view: f.view, picture, ...(f.section ? { section: f.section } : {}) };
  });
}

/** The screenshots kept, as the page took them; one the store no longer has is left out. */
async function readShots(shots: Shot[]): Promise<Frame[]> {
  const read = await Promise.all(shots.map(async (s) => ({ s, bytes: await readMade(s.picture) })));
  return read.flatMap(({ s, bytes }) => (bytes ? [{ view: s.view, dataUrl: new TextDecoder().decode(bytes), ...(s.section ? { section: s.section } : {}) }] : []));
}

/** What a message's `asked` carries of the stage: the faces pointed at. Its other fields are the asker's own, or an old turn's markers, and left out here. */
const ASKED = z.object(POINTED);

/**
 * What the page reports as the person points (the pointing route): the
 * section plane, where it names one, and the faces selected, none clearing
 * them; and its view of the person's drawings, their strokes numbered
 * (`drawn`), null where it shows none. A report without it — a chat's view
 * of the part, which pictures none — leaves the one kept.
 */
export function pointAt(doc: BuildState, body: { faces: FaceNote[]; section?: SectionPlane | undefined; drawn?: { view: string; dataUrl: string; section?: SectionPlane | undefined } | null }): void {
  const cache = cadOf(doc);
  if (body.section) cache.section = body.section;
  cache.pointing = body.faces.length ? { faces: body.faces, at: Date.now() } : undefined;
  if (body.drawn !== undefined) cache.drawnView = body.drawn ? keepShots([body.drawn])[0] : undefined;
}

/**
 * What a message from the page carries of the viewport: the plane it cuts
 * on, kept for every picture of the part from now on; and what was pointed
 * at and the lines of the program it came by, as the notes the model reads
 * after the message's words. Null where it is not what the page sends.
 */
export async function message(doc: BuildState, body: Record<string, unknown>): Promise<string[] | null> {
  const asked = ASKED.safeParse(body.asked ?? {});
  if (!asked.success) return null;
  const cache = cadOf(doc);
  if (isSectionPlane(body.section)) cache.section = body.section;
  const { faces = [] } = asked.data;
  return [...pointedNotes(faces, await sourcesInTime(onScreen(doc), faces)), ...drawingsTold(doc)];
}

/**
 * What a message tells the app's agent of the drawings on the part: where
 * the person's shown drawings changed since it was last told, that they
 * drew and the drawings in words, read_drawings giving their points and a
 * picture of them; that they are gone, where they are; else, while any are
 * drawn, a line that they are still there. What it was told is kept by its
 * hash (state.ts `toldDrawings`).
 */
function drawingsTold(doc: BuildState): string[] {
  const cache = cadOf(doc);
  const drawings = drawingsOn(doc).filter((d) => !d.hidden);
  const person = personShown(drawings);
  const hash = person.length ? drawnHash(person) : undefined;
  const was = cache.toldDrawings;
  cache.toldDrawings = hash;
  const built = !!doc.shown;
  if (hash !== was) return hash ? drawnNotes(drawings, { built }) : [`The person's drawings${built ? " on the part" : ""}, which you were told of, are gone: erased or hidden.`];
  if (!drawings.length) return [];
  const mine = drawings.length - person.length;
  return [`Still ${built ? "on the part" : "drawn"}, as you were last told: ${[person.length && `the person's ${plural(person.length, "drawing")}`, mine && `${plural(mine, "note")} of yours`].filter(Boolean).join(" and ")}; read_drawings gives them again.`];
}

/**
 * What the person points at now, as the page last reported it, and what
 * they drew on the part: the notes an agent outside the app reads, and
 * below them the person's own view of their drawings, their strokes
 * numbered, where their page reported one, and the part with the drawings
 * on it; none while nothing is pointed at or drawn. It changes (`at`) as
 * either does, so the next call is told: the drawings as seen when last
 * asked, by their hash (state.ts `drawn`).
 */
export function pointing(doc: BuildState): Pointed | undefined {
  const cache = cadOf(doc);
  const p = cache.pointing;
  const drawings = drawingsOn(doc);
  const person = personShown(drawings);
  const hash = person.length ? drawnHash(person) : undefined;
  if (!hash) cache.drawn = undefined;
  else if (cache.drawn?.hash !== hash) cache.drawn = { hash, at: Date.now() };
  const drawn = cache.drawn;
  if (!p && !drawn) return undefined;
  return {
    at: Math.max(p?.at ?? 0, drawn?.at ?? 0),
    words: pointingWords(p?.faces ?? [], person),
    ...(p?.faces.length ? { selected: pointingWords(p.faces, []) } : {}),
    said: async () => {
      const [view] = drawn && cache.drawnView ? await readShots([cache.drawnView]) : [];
      const sheet = drawn ? await drawnSheet(doc, drawings) : null;
      return {
        lines: [...(p ? pointedNotes(p.faces, await sourcesInTime(onScreen(doc), p.faces)) : []), ...(drawn ? drawnNotes(drawings.filter((d) => !d.hidden), { view: !!view, sheet: !!sheet, built: !!doc.shown }) : [])],
        pictures: [...(view ? [view.dataUrl] : []), ...(sheet ? [sheet.dataUrl] : [])],
      };
    },
  };
}

/** "2 faces selected", "2 drawings (5 strokes) drawn", or both. */
function pointingWords(faces: unknown[], drawings: readonly Drawing[]): string {
  return [faces.length ? `${plural(faces.length, "face")} selected` : "", drawings.length ? `${drawnCount(drawings)} drawn` : ""].filter(Boolean).join(" and ");
}

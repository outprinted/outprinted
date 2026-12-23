import { createHash } from "node:crypto";
import { type Session, setDrawings } from "../document/session";
import type { BuildState } from "../engine/build/state";
import { plural } from "@platform/shared/fmt.ts";
import { type Drawer, type Drawing, drawingNotes, type Edit, editDrawings, strokesAndLabels } from "./drawings";

/**
 * The drawings on a part as the server keeps them (drawings.ts says what
 * they are): CAD's key on a document, `drawings`, written down with it and
 * said in its view, so every open page draws them and is told at once of
 * each change; each edit applied and kept in one step, the person's from
 * the page (routes.ts DRAWINGS), a model's with `draw_on_part` (draw.ts);
 * and what a model is told of them, with a message (stage.ts `message`)
 * and as what the person points at over MCP (stage.ts `pointing`).
 */

/** The drawings on a document, oldest first; none on a posed/look copy. */
export const drawingsOn = (doc: BuildState): Drawing[] => ("drawings" in doc ? (doc as Session).drawings : undefined) ?? [];

/**
 * The drawings after `edits` by `by`, each applied in turn, kept in the
 * same step as they are read — nothing awaited between, so two pages and a
 * model drawing at once each edit what the one before left — and the write;
 * a sentence where one edit is refused, and nothing is kept.
 */
export function keepEdits(s: Session, edits: readonly Edit[], by: Drawer): { drawings: Drawing[]; written: Promise<void> } | string {
  const now = Date.now();
  let drawings = drawingsOn(s);
  for (const edit of edits) {
    const next = editDrawings(drawings, edit, by, now);
    if (typeof next === "string") return next;
    drawings = next;
  }
  return { drawings, written: setDrawings(s, drawings.length ? drawings : undefined) };
}

/** An edit of the person's kept, and written down: the drawings as they then are, or the sentence that refuses it. What /drawings (routes.ts) keeps one with, and a chat's view of the part (mcp/appTools.ts `view_annotate`). */
export async function keptByHand(s: Session, edit: Edit): Promise<Drawing[] | string> {
  const kept = keepEdits(s, [edit], "person");
  if (typeof kept === "string") return kept;
  await kept.written;
  return kept.drawings;
}

/** The person's drawings shown now: what a model is told of without asking. */
export const personShown = (drawings: readonly Drawing[]): Drawing[] => drawings.filter((d) => d.by === "person" && !d.hidden);

/** Drawings by a hash of what they hold, to know when they change. */
export const drawnHash = (drawings: readonly Drawing[]): string => createHash("sha256").update(JSON.stringify(drawings)).digest("hex").slice(0, 32);

/** "2 drawings (5 strokes and 1 label)". */
export function drawnCount(drawings: readonly Drawing[]): string {
  const of = strokesAndLabels(drawings);
  return `${plural(drawings.length, "drawing")}${of ? ` (${of})` : ""}`;
}

/**
 * What a model is told of the person's drawings, with the drawings in the
 * words of `drawingNotes` after it: whether they sketched before a build or
 * drew on the part, where the pictures of it are (`pictured`: their own view,
 * its strokes tagged with their numbers, as their page last reported it, and
 * the server's sheet, both below), and that read_drawings gives every point.
 */
export function drawnNotes(drawings: readonly Drawing[], pictured: { view?: boolean; sheet?: boolean; built?: boolean } = {}): string[] {
  const built = pictured.built ?? true;
  const view = pictured.view ? "the first picture below is their viewport, with the ink" : "";
  const numbered = view ? `${view}, their strokes tagged with the numbers below` : "";
  const sheet = pictured.sheet
    ? built
      ? `the last picture below shows the part with the ink over it, from where they drew and from every side`
      : `the last picture below shows their sketch on the 10 mm grid, from where they drew and from every side`
    : "";
  const seen = numbered || sheet ? `: ${[numbered, sheet].filter(Boolean).join("; ")}` : "";
  const lead = built
    ? `The person drew on the part in 3D${seen}. Positions are world coordinates in mm, where the program has the part, an assembly put together; read_drawings gives each stroke's points, to build along, and a picture of them.`
    : `The person drew a 3D sketch before building a part${seen}. Positions are world coordinates in mm, Z up (the floor grid is z = 0); read_drawings gives each stroke's points, to build along, and a multi-view picture of the sketch.`;
  return [
    [
      lead,
      ...drawnAbout(drawings),
      built ? "Answer what they ask about a drawing, and change the part only where they ask for a change." : "Use the sketch and their words to understand the intended part shape and proportions.",
    ].join(" "),
    ...drawingNotes(drawings),
  ];
}

/** What a model is told of the ink besides its lines, each in a sentence, where any of it calls for one: that the faces strokes are on are those of the version each drawing was drawn on, and that ink drawn on a pose is kept at rest. */
export function drawnAbout(drawings: readonly Drawing[]): string[] {
  const ink = drawings.flatMap((d) => [...d.strokes, ...d.labels]);
  return [
    ...(drawings.some((d) => d.strokes.some((s) => s.on)) ? ["The faces a stroke is on are those of the version its drawing was drawn on: the part may have changed there since."] : []),
    ...(ink.some((i) => i.motions) ? ["Ink drawn with the part posed by its motions is kept where its piece is at rest, its faces too; the motions' values say the pose it was drawn on."] : []),
  ];
}

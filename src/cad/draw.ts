import { z } from "zod";
import { type Command, type Doc, OK, refused, type Result } from "../commands/commands";
import type { Session } from "../document/session";
import { DRAWING_LIMITS, drawingId, drawingNotes, type Drawing, EDIT, type Edit, INKS, type Label, length, simplify, type Stroke, strokeBounds, strokeName, strokeNumbers, WIDTH } from "./drawings";
import { drawingsOn, drawnAbout, keepEdits } from "./drawn";
import type { CadReport } from "./shared";
import { fmt, plural } from "@platform/shared/fmt.ts";
import { drawnSheet } from "./sheet";

/**
 * The drawings on a part at both doors (server.ts registers them after
 * look, a part's commands): `read_drawings`, which gives a model what the
 * person drew over the part in 3D, every stroke's points in mm so it can
 * build along them, and a picture of the part with the ink on it; and
 * `draw_on_part`, which draws a model's own note on the part to show the
 * person what it means — lines, loops, circles, arrows and labels, the
 * shapes made into points here so a model need not compute them — and
 * erases its own. Neither builds anything or makes a version: the drawings
 * are the document's (drawn.ts), not the program's.
 */

type V3 = [number, number, number];

/** A stroke is given a model at most this many points, simplified to fit (`pointsOf`). */
const MOST_POINTS = 60;
/** A stroke's points are simplified to within this share of the part's size, at the least. */
const TOLERANCE = 0.0005;
/** The points a model is given of all its strokes at most in one answer: the rest one drawing at a time. */
const ANSWER_POINTS = 3000;
/** The points a circle is drawn with. */
const CIRCLE_POINTS = 48;

// Every schema goes out on every turn of an MCP client's, so these say what a name does not (src/mcp/server.test.ts holds the list lean): the limits are the drawings' own, said by EDIT where a call passes one.
const XYZ = z.array(z.number()).length(3);

const READ_DRAWINGS = z.object({
  drawing: z.string().optional().describe("id or name; default all"),
});

const DRAW_ON_PART = z.object({
  name: z.string().optional().describe('label, e.g. "Thin wall"'),
  color: z.string().optional().describe(`${Object.keys(INKS).join("/")} or #rrggbb (default red)`),
  strokes: z.array(z.object({ points: z.array(XYZ), closed: z.boolean().optional(), arrow: z.boolean().optional() })).optional(),
  circles: z.array(z.object({ center: XYZ, radius: z.number().positive(), normal: XYZ.optional() })).optional(),
  arrows: z.array(z.object({ from: XYZ, to: XYZ })).optional(),
  labels: z.array(z.object({ at: XYZ, text: z.string() })).optional(),
  erase: z.union([z.literal("mine"), z.array(z.string())]).optional().describe('note/stroke ids or "mine"'),
});

/** A model's ink by its name or #rrggbb, red where it names none; none for anything else. */
function inkOf(color: string | undefined): string | undefined {
  if (!color) return INKS.red;
  const named = (INKS as Record<string, string>)[color.toLowerCase()];
  return named ?? (/^#[0-9a-fA-F]{6}$/.test(color) ? color.toLowerCase() : undefined);
}

const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a: V3): V3 | undefined => {
  const l = length(a);
  return l > 1e-12 ? [a[0] / l, a[1] / l, a[2] / l] : undefined;
};

/** A circle round `center` facing `normal`, as a closed loop of CIRCLE_POINTS points; none for a normal of no length. */
function circlePoints(center: V3, radius: number, normal: V3): V3[] | undefined {
  const n = unit(normal);
  if (!n) return undefined;
  const u = unit(cross(n, Math.abs(n[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]))!;
  const v = cross(n, u);
  return Array.from({ length: CIRCLE_POINTS }, (_, k) => {
    const a = (2 * Math.PI * k) / CIRCLE_POINTS, c = Math.cos(a) * radius, s = Math.sin(a) * radius;
    return [center[0] + c * u[0] + s * v[0], center[1] + c * u[1] + s * v[1], center[2] + c * u[2] + s * v[2]] as V3;
  });
}

/** The edits a call of draw_on_part asks for, made: its erase first, then its new drawing, each stroke and label an id of its own; or the sentence that refuses it. */
function editsOf(a: z.infer<typeof DRAW_ON_PART>, version: number): { edits: Edit[]; drawing?: string } | string {
  const edits: Edit[] = [];
  if (a.erase === "mine") edits.push({ op: "clear", by: "agent" });
  else if (a.erase?.length) edits.push({ op: "erase", ids: a.erase });
  const color = inkOf(a.color);
  if (!color) return `${a.color} is no ink: name one of ${Object.keys(INKS).join(", ")}, or give #rrggbb`;
  const stroke = (points: V3[], o: { closed?: boolean; arrow?: boolean } = {}): Stroke => ({ id: drawingId(), points, color, width: WIDTH.agent, ...(o.closed ? { closed: true } : {}), ...(o.arrow ? { arrow: true } : {}) });
  const strokes: Stroke[] = (a.strokes ?? []).map((st) => stroke(st.points as V3[], st));
  for (const c of a.circles ?? []) {
    const points = circlePoints(c.center as V3, c.radius, (c.normal ?? [0, 0, 1]) as V3);
    if (!points) return "a circle's normal is the way it faces, and has a length: [0, 0, 1] faces up";
    strokes.push(stroke(points, { closed: true }));
  }
  for (const arrow of a.arrows ?? []) {
    if (arrow.from.every((x, k) => x === arrow.to[k])) return "an arrow goes from one point to another: its from and to are the same";
    strokes.push(stroke([arrow.from as V3, arrow.to as V3], { arrow: true }));
  }
  const labels: Label[] = (a.labels ?? []).map((l) => ({ id: drawingId(), at: l.at as V3, text: l.text, color }));
  if (!strokes.length && !labels.length) return edits.length ? { edits } : "draw_on_part draws strokes, circles, arrows or labels, or erases: none was given";
  const drawing = drawingId();
  const made = EDIT.safeParse({ op: "draw", drawing, ...(a.name !== undefined ? { name: a.name } : {}), version, strokes, labels });
  if (!made.success) {
    const issue = made.error.issues[0];
    return `that cannot be drawn: ${issue ? `${issue.path.join(".")}: ${issue.message}` : "it is not a drawing"} (a note holds at most ${DRAWING_LIMITS.strokes} strokes of ${DRAWING_LIMITS.points} points and ${DRAWING_LIMITS.labels} labels of ${DRAWING_LIMITS.text} characters, its name ${DRAWING_LIMITS.name})`;
  }
  return { edits: [...edits, made.data], drawing };
}

/** A model draws on the part, or erases its own notes: kept at once, every open page told, the answer what was drawn and a picture of it on the part. */
async function drawOnPart(p: Doc, a: z.infer<typeof DRAW_ON_PART>): Promise<Result> {
  const s = await p.current();
  const made = editsOf(a, s.history.length);
  if (typeof made === "string") return refused(made);
  const before = drawingsOn(s);
  const kept = keepEdits(s, made.edits, "agent");
  if (typeof kept === "string") return refused(kept);
  await kept.written;
  const lines: string[] = [];
  if (a.erase) {
    const had = new Set(before.flatMap((d) => (d.by === "agent" ? [d.id, ...d.strokes.map((st) => st.id), ...d.labels.map((l) => l.id)] : [])));
    const left = new Set(kept.drawings.flatMap((d) => [d.id, ...d.strokes.map((st) => st.id), ...d.labels.map((l) => l.id)]));
    const erased = a.erase === "mine" ? [...had].filter((id) => !left.has(id)) : a.erase.filter((id) => had.has(id));
    const unknown = a.erase === "mine" ? [] : a.erase.filter((id) => !had.has(id));
    lines.push(erased.length ? `Erased ${a.erase === "mine" ? "every note of yours" : erased.join(", ")}.` : "Nothing of yours was there to erase.");
    if (unknown.length) lines.push(`No note, stroke or label of yours has the id ${unknown.join(", ")}.`);
  }
  const drawn = made.drawing ? kept.drawings.find((d) => d.id === made.drawing) : undefined;
  // The drawing's own line first, which a conversation's card of the call shows closed (its title says it drew).
  if (drawn) lines.push(...drawingNotes([drawn]), s.shown ? "The person sees it on the part now." : "The person sees it on the canvas now.");
  const sheet = await drawnSheet(s, kept.drawings);
  if (!sheet) lines.push(s.shown ? "Nothing is drawn on the part now." : "Nothing is drawn now.");
  return {
    lines,
    exit: OK,
    ...(sheet ? { pictures: { dataUrl: sheet.dataUrl, shows: sheet.shows } } : {}),
    ...(drawn ? { next: `check that it lands where you mean; erase it (erase: ["${drawn.id}"]) once it is answered` } : {}),
  };
}

/** draw_on_part: a model's ink on the part, and its erasing. */
export const DRAW_ON_PART_COMMAND: Command = {
  schema: DRAW_ON_PART,
  description: "Draw temporary 3D ink notes (strokes, circles, arrows, labels in mm) on the part; not geometry. Erase your notes once done.",
  readOnly: false,
  run: drawOnPart,
};

/** The tolerance a stroke's points are simplified to: TOLERANCE of the size of the part on screen, or of the drawings' where nothing is built. */
function toleranceOf(s: Session, drawings: readonly Drawing[]): number {
  const box = ((s.shown?.report ?? s.report) as CadReport | null | undefined)?.bbox ?? (() => {
    const all = drawings.flatMap((d) => [...d.strokes.flatMap((st) => st.points), ...d.labels.map((l) => l.at)]);
    const [min, max] = strokeBounds(all.length ? all : [[0, 0, 0]]);
    return { min, max };
  })();
  return Math.hypot(box.max[0] - box.min[0], box.max[1] - box.min[1], box.max[2] - box.min[2]) * TOLERANCE;
}

/** A stroke's points as a model is given them: simplified to within `tolerance`, or further, as far as it takes to leave at most MOST_POINTS, and how far that was. */
function pointsOf(st: Stroke, tolerance: number): { points: V3[]; within: number } {
  let within = tolerance;
  let points = simplify(st.points, within);
  while (points.length > MOST_POINTS) {
    within = Math.max(within, 1e-3) * 2;
    points = simplify(st.points, within);
  }
  return { points, within };
}

const at = (p: V3) => `[${p.map((x) => fmt(x, 1)).join(", ")}]`;

/** The drawings on the part, as a model reads them: in words, every stroke's points, and the part with the ink on it. */
async function readDrawings(p: Doc, a: z.infer<typeof READ_DRAWINGS>): Promise<Result> {
  const s = await p.current();
  const all = drawingsOn(s).filter((d) => !d.hidden);
  const shown = a.drawing ? all.filter((d) => d.id === a.drawing || d.name === a.drawing) : all;
  if (!shown.length) return a.drawing ? refused(`no drawing is named or has the id ${a.drawing}`, "read_drawings with no drawing names every one") : { lines: [s.shown ? "Nothing is drawn on the part." : "Nothing is drawn yet."], exit: OK, next: "the person draws with the viewport's Draw tool; draw_on_part draws a note of yours" };
  const tolerance = toleranceOf(s, all);
  // Numbered among all the person's shown, whichever are read.
  const numbers = strokeNumbers(all);
  // In the order the words name them: the person's first.
  const strokes = [...shown.filter((d) => d.by === "person"), ...shown.filter((d) => d.by === "agent")].flatMap((d) => d.strokes);
  const given: string[] = [];
  let points = 0;
  const later: string[] = [];
  for (const st of strokes) {
    const kept = pointsOf(st, tolerance);
    if (points + kept.points.length > ANSWER_POINTS) {
      later.push(st.id);
      continue;
    }
    points += kept.points.length;
    given.push(`  ${strokeName(st, numbers)}${st.closed ? ", closed" : ""}${kept.within > tolerance ? `, within ${fmt(kept.within, 2)} mm` : ""}: ${kept.points.map(at).join(", ")}`);
  }
  const sheet = await drawnSheet(s, all);
  return {
    lines: [
      ...drawingNotes(shown, numbers),
      ...drawnAbout(shown),
      ...(given.length ? [`Each stroke's points, in order, mm, to within ${fmt(tolerance, 3)} mm of what was drawn, or as a stroke says where ${MOST_POINTS} points could not hold it so:`, ...given] : []),
      ...(later.length ? [`The points of ${plural(later.length, "more stroke")} come one drawing at a time: read_drawings with that drawing.`] : []),
    ],
    exit: OK,
    ...(sheet ? { pictures: { dataUrl: sheet.dataUrl, shows: sheet.shows } } : {}),
  };
}

/** read_drawings: the drawings on the part, as a model reads them. */
export const READ_DRAWINGS_COMMAND: Command = {
  schema: READ_DRAWINGS,
  description: "Read 3D drawings & labels on the part (mm coordinates + image) to build along user ink.",
  readOnly: true,
  gives: "drawings",
  run: readDrawings,
};

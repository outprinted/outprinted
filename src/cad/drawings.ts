import { z } from "zod";
import { fmt, plural } from "@platform/shared/fmt.ts";
import { faceLabel, motionsAt } from "./pointed";

/**
 * Browser-safe schemas and pure edit helpers for 3D ink/label annotations
 * stored on documents (world coordinates in mm, independent of program versions).
 */

type V3 = [number, number, number];

/** Who drew it: the person, by hand on the page (or in a chat's view of the part), or a model, with `draw_on_part`. */
const DRAWER = z.enum(["person", "agent"]);
export type Drawer = z.infer<typeof DRAWER>;

/** The inks the Draw tool offers, by the name a model is told; a stroke may be any #rrggbb. */
export const INKS = { green: "#22c55e", red: "#ef4444", yellow: "#facc15", blue: "#3b82f6", white: "#f8fafc", black: "#111827" } as const;

/** What a document's drawings may hold at most, so a stray loop can't fill the document; `faces`, the faces a stroke names of those it is on, and `kind`, the words of each; `motions`, those a stroke or label says it was drawn at. */
export const DRAWING_LIMITS = { drawings: 100, strokes: 600, points: 600, allPoints: 60_000, labels: 200, text: 140, name: 60, faces: 8, kind: 240, motions: 20 } as const;

/** A stroke's width on screen, in pixels, whatever the distance. */
export const WIDTH = { least: 1, most: 24, pencil: 4, agent: 3 } as const;

const ID = z.string().regex(/^[A-Za-z0-9_-]{1,40}$/);
const POINT = z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]);
const COLOR = z.string().regex(/^#[0-9a-fA-F]{6}$/);

/** A face of the part as a stroke names it (pointed.ts FaceNote): its kind, with the surface it lies on where the build knows it exactly, its area in mm² and its center, where the program has the part. */
const FACE = z.object({ kind: z.string().max(DRAWING_LIMITS.kind), area: z.number().finite().nonnegative(), center: POINT });

/**
 * What of the part a stroke lies on or circles, as the page worked it out
 * from the view it was drawn on: the faces, most of it first, at most
 * DRAWING_LIMITS.faces of them, and how many in all where there are more
 * (`count`); for a loop round part of the surface, the region it takes in:
 * its area in mm², its triangles and their
 * box, where the program has the part. A dot's face is the one under it, a
 * line's those under its ink. Of the version its drawing was drawn on.
 */
const ON = z.object({
  faces: z.array(FACE).max(DRAWING_LIMITS.faces),
  count: z.number().int().positive().optional(),
  region: z.object({ area: z.number().finite().nonnegative(), triangles: z.number().int().positive(), bounds: z.tuple([POINT, POINT]) }).optional(),
});
export type On = z.infer<typeof ON>;

/** The values a part's named motions were at as ink was drawn on it posed (pointed.ts FaceNote `motions`), by name: the ink is kept at rest all the same. */
const MOTIONS = z.record(z.string().max(80), z.number().finite()).refine((m) => Object.keys(m).length <= DRAWING_LIMITS.motions, `at most ${DRAWING_LIMITS.motions} motions`);

/** A line of ink: its points in order; one point is a dot. */
export const STROKE = z.object({
  id: ID,
  points: z.array(POINT).min(1).max(DRAWING_LIMITS.points),
  color: COLOR,
  /** Pixels on screen. */
  width: z.number().min(WIDTH.least).max(WIDTH.most),
  /** Its last point joins its first: a loop round something. */
  closed: z.boolean().optional(),
  /** An arrowhead at its last point. */
  arrow: z.boolean().optional(),
  /** Laid on the part's surface, point by point, rather than on a plane facing the eye. */
  surface: z.boolean().optional(),
  /** The assembly's pieces it was drawn on, most of it first ("lid", "magnet (2 of 6)"): the viewport moves it with the first as the assembly is pulled apart and posed by its motions. */
  pieces: z.array(z.string().max(80)).max(8).optional(),
  /** What of the part it lies on or circles; none for ink that touches none of it, and for a model's. */
  on: ON.optional(),
  /** Drawn on the part posed by its named motions, at these values; kept at rest, its points and faces moved back with its pieces. */
  motions: MOTIONS.optional(),
});
export type Stroke = z.infer<typeof STROKE>;

/** A few words pinned at a point. */
const LABEL = z.object({
  id: ID,
  at: POINT,
  text: z.string().trim().min(1).max(DRAWING_LIMITS.text),
  color: COLOR,
  /** The assembly's pieces it was pinned on, as a stroke's `pieces`: it moves with the first as the assembly is pulled apart and posed. */
  pieces: z.array(z.string().max(80)).max(8).optional(),
  /** Pinned on the part posed by its named motions, at these values, as a stroke's `motions`. */
  motions: MOTIONS.optional(),
});
export type Label = z.infer<typeof LABEL>;

/** Where the camera was as a drawing was begun: the view it reads best from. */
const EYE = z.object({ from: POINT, to: POINT, up: POINT });
export type Eye = z.infer<typeof EYE>;

/** One drawing: the strokes and labels of one go with the Draw tool, or one call of `draw_on_part`. */
const DRAWING = z.object({
  id: ID,
  by: DRAWER,
  name: z.string().trim().min(1).max(DRAWING_LIMITS.name),
  /** When it was begun, ms since the epoch. */
  at: z.number(),
  /** The number of the version on screen as it was begun (the history's length then). */
  version: z.number().int().min(0).optional(),
  eye: EYE.optional(),
  /** Hidden by the person: kept, not drawn, and not said to a model. */
  hidden: z.boolean().optional(),
  strokes: z.array(STROKE),
  labels: z.array(LABEL),
});
export type Drawing = z.infer<typeof DRAWING>;

/** A document's drawings, oldest first. */
const DRAWINGS = z.array(DRAWING);

/**
 * One change to a document's drawings, as the page sends it to `/drawings`
 * and `draw_on_part` makes it: each applied whole or not at all, by
 * `editDrawings`, so two pages and a model drawing at once lose nothing.
 *
 * - `draw`: add strokes and labels to the drawing `drawing`, begun with
 *   `name`, `eye` and `version` where it is new (and again where Undo
 *   brings back one erased whole, with `by`, whose it was: the person may
 *   bring back a model's note they erased). An id already there is
 *   replaced. Nothing to add begins no drawing.
 * - `erase`: take out the strokes, labels and whole drawings with these ids.
 * - `show`: hide a drawing, or show it again; `rename`: name it anew.
 * - `clear`: take out every drawing, or every one of a drawer's.
 */
export const EDIT = z.discriminatedUnion("op", [
  z.object({ op: z.literal("draw"), drawing: ID, by: DRAWER.optional(), name: z.string().trim().min(1).max(DRAWING_LIMITS.name).optional(), eye: EYE.optional(), version: z.number().int().min(0).optional(), strokes: z.array(STROKE).max(DRAWING_LIMITS.strokes).default([]), labels: z.array(LABEL).max(DRAWING_LIMITS.labels).default([]) }),
  z.object({ op: z.literal("erase"), ids: z.array(ID).min(1).max(DRAWING_LIMITS.strokes) }),
  z.object({ op: z.literal("show"), drawing: ID, hidden: z.boolean() }),
  z.object({ op: z.literal("rename"), drawing: ID, name: z.string().trim().min(1).max(DRAWING_LIMITS.name) }),
  z.object({ op: z.literal("clear"), by: DRAWER.optional() }),
]);
export type Edit = z.infer<typeof EDIT>;

/** A new id for a drawing, a stroke or a label: 16 hex digits from `getRandomValues`, which a page served over plain http has too (`randomUUID` is a secure page's only). */
export const drawingId = (): string => Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");

/**
 * The drawings after one edit by `by`, at `now`; a sentence where it would
 * take them past a limit (`DRAWING_LIMITS`), or where a model would change
 * the person's (`theirs`), and they stay as they were. Pure: the server
 * keeps what it answers in one step, with nothing awaited between reading
 * the drawings and writing them.
 */
export function editDrawings(drawings: readonly Drawing[], edit: Edit, by: Drawer, now: number): Drawing[] | string {
  const touched = by === "agent" ? theirs(drawings, edit) : undefined;
  if (touched) return `"${touched.name}" (id ${touched.id}) is the person's drawing: a model changes only its own`;
  switch (edit.op) {
    case "draw": {
      const had = drawings.find((d) => d.id === edit.drawing);
      // The person may draw into a model's note (Undo bringing back what they erased of it), a model never into theirs.
      if (had && had.by === "person" && by === "agent") return `the drawing ${edit.drawing} is the person's: draw a drawing of your own`;
      if (!had && !edit.strokes.length && !edit.labels.length) return [...drawings];
      const ids = new Set([...edit.strokes.map((s) => s.id), ...edit.labels.map((l) => l.id)]);
      const whose = by === "person" && edit.by ? edit.by : by;
      const base: Drawing = had ?? { id: edit.drawing, by: whose, name: edit.name ?? nextName(drawings, whose), at: now, ...(edit.version !== undefined ? { version: edit.version } : {}), ...(edit.eye ? { eye: edit.eye } : {}), strokes: [], labels: [] };
      const drawn: Drawing = { ...base, strokes: [...base.strokes.filter((s) => !ids.has(s.id)), ...edit.strokes], labels: [...base.labels.filter((l) => !ids.has(l.id)), ...edit.labels] };
      const next = had ? drawings.map((d) => (d === had ? drawn : d)) : [...drawings, drawn];
      return overLimit(next) ?? next;
    }
    case "erase": {
      const gone = new Set(edit.ids);
      return drawings.flatMap((d) => {
        if (gone.has(d.id)) return [];
        const kept = { ...d, strokes: d.strokes.filter((s) => !gone.has(s.id)), labels: d.labels.filter((l) => !gone.has(l.id)) };
        return kept.strokes.length || kept.labels.length ? [kept] : [];
      });
    }
    case "show":
      return drawings.map((d) => (d.id === edit.drawing ? withHidden(d, edit.hidden) : d));
    case "rename":
      return drawings.map((d) => (d.id === edit.drawing ? { ...d, name: edit.name } : d));
    case "clear":
      return edit.by ? drawings.filter((d) => d.by !== edit.by) : [];
  }
}

/**
 * The person's drawing a model's edit would erase, hide, rename or clear,
 * a stroke or label of it among what it erases: the person draws on a
 * model's notes and erases them, a model never theirs. Drawing into one is
 * `draw`'s to refuse, in its own words.
 */
function theirs(drawings: readonly Drawing[], edit: Edit): Drawing | undefined {
  const person = drawings.filter((d) => d.by === "person");
  switch (edit.op) {
    case "erase": {
      const gone = new Set(edit.ids);
      return person.find((d) => gone.has(d.id) || d.strokes.some((s) => gone.has(s.id)) || d.labels.some((l) => gone.has(l.id)));
    }
    case "show":
    case "rename":
      return person.find((d) => d.id === edit.drawing);
    case "clear":
      return edit.by === "agent" ? undefined : person[0];
    case "draw":
      return undefined;
  }
}

function withHidden(d: Drawing, hidden: boolean): Drawing {
  const { hidden: _was, ...rest } = d;
  return hidden ? { ...rest, hidden: true } : rest;
}

/** "Drawing 3", or "Model's note 2": the next free name of a drawer's. */
function nextName(drawings: readonly Drawing[], by: Drawer): string {
  const stem = by === "person" ? "Drawing" : "Model's note";
  const taken = new Set(drawings.map((d) => d.name));
  let n = drawings.filter((d) => d.by === by).length + 1;
  while (taken.has(`${stem} ${n}`)) n++;
  return `${stem} ${n}`;
}

/** Which limit the drawings are past, in a sentence; none where they are within all. */
function overLimit(drawings: readonly Drawing[]): string | undefined {
  const L = DRAWING_LIMITS;
  const strokes = drawings.reduce((n, d) => n + d.strokes.length, 0);
  const points = drawings.reduce((n, d) => n + d.strokes.reduce((m, s) => m + s.points.length, 0), 0);
  const labels = drawings.reduce((n, d) => n + d.labels.length, 0);
  if (drawings.length > L.drawings) return `a part holds at most ${L.drawings} drawings: erase some first`;
  if (strokes > L.strokes) return `a part holds at most ${L.strokes} strokes: erase some first`;
  if (points > L.allPoints) return `a part's strokes hold at most ${L.allPoints} points in all: erase some, or draw with fewer points`;
  if (labels > L.labels) return `a part holds at most ${L.labels} labels: erase some first`;
  return undefined;
}

/** A document's drawings as written down, or none where nothing of them is usable. */
export function readDrawings(written: unknown): Drawing[] | undefined {
  const read = DRAWINGS.safeParse(written);
  return read.success && read.data.length ? read.data : undefined;
}

/**
 * A polyline with the points it does without dropped: none of those kept
 * lies further than `tolerance` from the line through its neighbors kept
 * (Ramer–Douglas–Peucker), the ends always kept. What a model is given of a
 * stroke, and what the page keeps of the ink it lays.
 */
export function simplify(points: readonly V3[], tolerance: number): V3[] {
  if (points.length <= 2) return [...points];
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, points.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    let far = -1, most = tolerance;
    for (let i = a + 1; i < b; i++) {
      const d = offLine(points[i], points[a], points[b]);
      if (d > most) { most = d; far = i; }
    }
    if (far < 0) continue;
    keep[far] = 1;
    stack.push([a, far], [far, b]);
  }
  return points.filter((_, i) => keep[i]);
}

/** How far p lies from the segment a–b. */
function offLine(p: V3, a: V3, b: V3): number {
  const ab = sub(b, a), ap = sub(p, a);
  const len2 = dot(ab, ab);
  const u = len2 ? Math.max(0, Math.min(1, dot(ap, ab) / len2)) : 0;
  return length(sub(ap, [ab[0] * u, ab[1] * u, ab[2] * u]));
}
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const length = (a: V3) => Math.sqrt(dot(a, a));

/** A stroke's length along its points, in mm. */
function strokeLength(s: Pick<Stroke, "points" | "closed">): number {
  let n = 0;
  for (let i = 1; i < s.points.length; i++) n += length(sub(s.points[i], s.points[i - 1]));
  return s.closed && s.points.length > 2 ? n + length(sub(s.points[0], s.points[s.points.length - 1])) : n;
}

/** The box round a stroke's points: [min, max]. */
export function strokeBounds(points: readonly V3[]): [V3, V3] {
  const lo: V3 = [Infinity, Infinity, Infinity], hi: V3 = [-Infinity, -Infinity, -Infinity];
  for (const p of points) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], p[k]); hi[k] = Math.max(hi[k], p[k]); }
  return [lo, hi];
}

/** A color as a model is told it: the ink's name where it is one of the Draw tool's, else its hex. */
function inkName(color: string): string {
  const named = Object.entries(INKS).find(([, hex]) => hex.toLowerCase() === color.toLowerCase());
  return named ? named[0] : color.toLowerCase();
}

const at = (p: V3) => `(${p.map((x) => fmt(x, 1)).join(", ")})`;

/** The faces a stroke is on, each named as a face selected is (pointed.ts faceLabel) where there are a few, else how many and the largest. */
function facesSaid(on: On): string {
  const all = on.count ?? on.faces.length;
  if (all <= 4) return on.faces.map((f) => `the ${faceLabel(f)}`).join("; ");
  return `${all} faces, the largest being the ${faceLabel(on.faces[0])}`;
}

/** What of the part a dot, a line or a loop is on, in words: the face under a dot, the region a loop circles, the faces a line crosses. */
function onSaid(s: Stroke): string {
  const on = s.on;
  if (!on || (!on.faces.length && !on.region)) return "";
  const faces = on.faces.length ? ` on ${facesSaid(on)}` : "";
  if (s.points.length === 1) return faces;
  if (!on.region) return ` that crosses ${facesSaid(on)}`;
  const [lo, hi] = on.region.bounds;
  return ` that circles a region of ${fmt(on.region.area, 1)} mm² (${plural(on.region.triangles, "triangle")}) within ${at(lo)}–${at(hi)}${faces}`;
}

/** The pieces ink is on, and the motions' values the part was posed at as it was drawn, in words after a comma each. */
function ofPieces(ink: { pieces?: string[]; motions?: Record<string, number> }): string {
  const pieces = ink.pieces?.length ? `, on the piece${ink.pieces.length > 1 ? "s" : ""} ${ink.pieces.join(", ")}` : "";
  return `${pieces}${ink.motions ? `, drawn with ${motionsAt(ink.motions)}` : ""}`;
}

/** A stroke in a line of words: its ink, shape, length, ends and box, what of the part it is on, the pieces, and the pose it was drawn on. */
function strokeLabel(s: Stroke): string {
  if (s.points.length === 1) return `${inkName(s.color)} a dot at ${at(s.points[0])}${onSaid(s)}${ofPieces(s)}`;
  const [lo, hi] = strokeBounds(s.points);
  const shape = s.closed ? "a loop" : s.arrow ? "an arrow" : "a line";
  const ends = s.closed ? `round ${at(lo)}–${at(hi)}` : `from ${at(s.points[0])} to ${at(s.points[s.points.length - 1])}${s.arrow ? " (the head)" : ""}, within ${at(lo)}–${at(hi)}`;
  return `${inkName(s.color)} ${shape} ${fmt(strokeLength(s), 1)} mm long${s.surface ? " laid on the surface" : ""} ${ends}${onSaid(s)}${ofPieces(s)}`;
}

/** "5 strokes and 1 label": what drawings hold between them. */
export function strokesAndLabels(drawings: readonly Drawing[]): string {
  const strokes = drawings.reduce((k, d) => k + d.strokes.length, 0);
  const labels = drawings.reduce((k, d) => k + d.labels.length, 0);
  return [strokes && plural(strokes, "stroke"), labels && plural(labels, "label")].filter(Boolean).join(" and ");
}

/** A drawing in a line of words: whose, its name, and what it holds; its strokes' and labels' lines follow it in `drawingNotes`. */
function drawingHead(d: Drawing): string {
  const when = d.version === undefined ? "" : d.version === 0 ? " before any build" : ` on version ${d.version}`;
  return `"${d.name}" (id ${d.id}), ${d.by === "person" ? "drawn by the person" : "drawn by a model"}${when}: ${strokesAndLabels([d])}`;
}

/**
 * The numbers the person's strokes go by, by id: of their drawings shown,
 * oldest first, each one's strokes in order, from 1. The page tags its view
 * of the part with them (ink.ts `numberTags`) and a model is told the same
 * (`drawingNotes`), so a message may say "make 2 like 1". A model's strokes
 * have none.
 */
export function strokeNumbers(drawings: readonly Drawing[]): Map<string, number> {
  const numbers = new Map<string, number>();
  for (const d of drawings) if (d.by === "person" && !d.hidden) for (const s of d.strokes) numbers.set(s.id, numbers.size + 1);
  return numbers;
}

/** A stroke as a model is told to name it: "stroke 2 (id …)" by its number where it has one (`strokeNumbers`), else "stroke …" by its id. */
export const strokeName = (s: Stroke, numbers: ReadonlyMap<string, number>): string => {
  const n = numbers.get(s.id);
  return n ? `stroke ${n} (id ${s.id})` : `stroke ${s.id}`;
};

/**
 * What a model is told of the drawings on a part: each one shown, whose it
 * is, and each stroke and label of it in a line, its id first so it can be
 * erased by it, the person's strokes by their numbers too (`strokeNumbers`,
 * of the drawings `numbers` are counted in: these, unless they are some of
 * them); the person's first. Empty where nothing is drawn, or all of it is
 * hidden.
 */
export function drawingNotes(drawings: readonly Drawing[], numbers: ReadonlyMap<string, number> = strokeNumbers(drawings)): string[] {
  const shown = [...drawings.filter((d) => !d.hidden && d.by === "person"), ...drawings.filter((d) => !d.hidden && d.by === "agent")];
  if (!shown.length) return [];
  return shown.flatMap((d) => [drawingHead(d), ...d.strokes.map((s) => `  ${strokeName(s, numbers)}: ${strokeLabel(s)}`), ...d.labels.map((l) => `  label ${l.id}: "${l.text}" in ${inkName(l.color)} at ${at(l.at)}${ofPieces(l)}`)]);
}

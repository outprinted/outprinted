/**
 * What the person pointed at in the viewport — the faces they selected — as
 * data and in words. The page sends the data
 * with a message, and as it changes for an agent outside the app (the
 * pointing route), and shows the words on its chips; the note a model is
 * sent is made of the same words (pointedNotes), for the app's agent
 * with a message and over MCP (pointed), both through CAD's stage on the
 * server (stage.ts), so "this face" means
 * the same thing on every side.
 */
import type { Surface } from "./mesh/triangles";
import { z } from "zod";
import { fmt } from "@platform/shared/fmt.ts";
import { SECTION_PLANE } from "./section";
import type { SourceStep } from "./shared";

type V3 = [number, number, number];

const POINT = z.tuple([z.number(), z.number(), z.number()]);
/** The values its motions were at, by name, for a part posed by named motions. */
const AT = z.record(z.string(), z.number()).optional();
export const FACE = z.object({ kind: z.string(), area: z.number(), center: POINT, motions: AT, body: z.number().int().min(0).optional(), rest: POINT.optional() });
/** Faces as the page sends them, with a message (stage.ts message) and to the pointing route. */
export const POINTED = {
  faces: z.array(FACE).optional(),
};
/** The plane a section was cut on, a malformed one left out rather than refusing what it came with. */
const SECTION = SECTION_PLANE.optional().catch(undefined);
/** A picture of the viewport: the view it is, its picture, and the plane a section was cut on. */
const FRAME = z.object({ view: z.string(), dataUrl: z.string().startsWith("data:image/"), section: SECTION });

/** What the page's stage reports of what is pointed at, with the section plane, and its own view of the person's drawings, their strokes numbered (`drawn`, null where it shows none): what /pointing takes (routes.ts POINTING), and a chat's view of the part (the core's MCP `view_point`), which pictures none and leaves the one kept. */
export const POINTING_FIELDS = { ...POINTED, section: SECTION, drawn: FRAME.nullable().optional() };

/** A face as it is named: its kind, its area and where it sits. */
export interface FaceNote {
  kind: string;
  area: number;
  center: V3;
  /** Selected on a part its named motions posed: the value each was at, by name (`{ doors: 80 }`). */
  motions?: Record<string, number>;
  /** Which of the build's solids it is of, and where it is with the part at rest, where that is not `center`: what finds the code it came by (source.ts). */
  body?: number;
  rest?: V3;
}

/**
 * What the person pointed at, as the notes a model is sent: the in-app agent
 * with their message (stage.ts message); an MCP client asking `pointed`
 * (stage.ts pointing). Empty when nothing is pointed at.
 */
export function pointedNotes(faces: FaceNote[], sources: ReadonlyArray<readonly SourceStep[] | null> = []): string[] {
  const notes: string[] = [];
  if (faces.length) {
    notes.push(
      `The user has selected ${faces.length === 1 ? "a face" : `${faces.length} faces`} of the current model in the viewport: ${faces.map((f) => faceLabel(f)).join("; ")}. ` +
        `Positions are world coordinates in mm. ${cameBy(faces.length, sources)}`,
    );
  }
  if (faces.some((x) => x.motions)) notes.push("A position given with its motions' values is where those motions put the part, as the viewport showed it; look with those motions to see the part there.");
  return notes;
}

/** What of the program each face selected came by, those that came by the same said together; what is not known is left to the model. */
function cameBy(count: number, sources: ReadonlyArray<readonly SourceStep[] | null>): string {
  const by = new Map<string, number[]>();
  for (let i = 0; i < count; i++) {
    const said = sources[i]?.length ? sourceSaid(sources[i]!) : "";
    by.set(said, [...(by.get(said) ?? []), i + 1]);
  }
  const named = (at: number[]) => (count === 1 ? "it" : `${at.length === 1 ? "face" : "faces"} ${at.length < 3 ? at.join(" and ") : `${at.slice(0, -1).join(", ")} and ${at.at(-1)}`}`);
  return [...by].map(([said, at]) => (said ? `In main.py, ${named(at)} ${at.length === 1 ? "is" : "are"} ${said}.` : `Work out which part of the program produces ${named(at)}.`)).join(" ");
}

/** The longest a call is quoted: past it, its line says where to read the rest. */
const QUOTED = 120;

/** "made on line 14 by `fillet(edges, 3)`, drawn on line 11 by `Rectangle(width, depth)`, from the parameters width and depth" */
function sourceSaid(steps: readonly SourceStep[]): string {
  const quoted = (code: string) => {
    const one = code.replace(/\s+/g, " ");
    return one.length > QUOTED ? `${one.slice(0, QUOTED)}…` : one;
  };
  const read = [...new Set(steps.flatMap((s) => s.settings))];
  return [...steps.map((s) => `${s.role} on line ${s.line} by \`${quoted(s.code)}\``), ...(read.length ? [`from the parameter${read.length > 1 ? "s" : ""} ${read.join(", ")}`] : [])].join(", ");
}

/**
 * A face of the part's mesh as it is named (its face group): its kind
 * (`faceKind`), its area and its center. A face selected and a face ink is
 * on are named by it alike, on the page and to the model.
 */
export function faceNote(f: { kind: string; surface?: Surface; area: number; center: V3 }): FaceNote {
  return { kind: faceKind(f.kind, f.surface), area: f.area, center: f.center };
}

/**
 * A face's kind as the model and the chip name it: the surface it lies on
 * where the build knows it exactly (an exact build's: "cylindrical
 * (radius 2.5 mm, Ø 5 mm, axis (0, 0, 1) through (10, 0, -5))"), with its
 * place where the part is at rest; else what its triangles say ("planar").
 */
function faceKind(kind: string, surface: Surface | undefined): string {
  if (!surface) return kind;
  const p = (v: readonly number[]) => `(${v.map((x) => fmt(x, 2)).join(", ")})`;
  const mm = (x: number) => `${fmt(x, 3)} mm`;
  switch (surface.kind) {
    case "plane":
      return `planar (normal ${p(surface.normal)})`;
    case "cylinder":
      return `cylindrical (radius ${mm(surface.radius)}, Ø ${mm(2 * surface.radius)}, axis ${p(surface.axis)} through ${p(surface.at)})`;
    case "cone":
      return `conical (half-angle ${fmt(surface.angle, 2)}°, axis ${p(surface.axis)}, apex ${p(surface.apex)})`;
    case "sphere":
      return `spherical (radius ${mm(surface.radius)}, Ø ${mm(2 * surface.radius)}, center ${p(surface.center)})`;
    case "torus":
      return `toroidal (radius ${mm(surface.minor)} around a circle of radius ${mm(surface.major)}, axis ${p(surface.axis)} through ${p(surface.center)})`;
    case "other":
      return `freeform (${surface.of})`;
  }
}

/** "planar face, 400mm² at [0, 0, 20]", and on a part its motions posed ", with doors at 80" */
export function faceLabel(f: FaceNote): string {
  return `${f.kind} face, ${fmt(f.area, 1)}mm² at [${f.center.map((x) => fmt(x, 1)).join(", ")}]${poseLabel(f)}`;
}

/** Where in its motions a moving part was when it was pointed at or pictured, as the viewport showed it: each of its named motions' values; nothing for the part at rest. */
export function poseLabel(pose: { motions?: Record<string, number> }): string {
  return pose.motions ? `, with ${motionsAt(pose.motions)}` : "";
}

/** A part's named motions at these values, in words: "doors at 80, lid at 30". */
export const motionsAt = (motions: Record<string, number>): string =>
  Object.entries(motions)
    .map(([name, v]) => `${name} at ${fmt(v, 3)}`)
    .join(", ");

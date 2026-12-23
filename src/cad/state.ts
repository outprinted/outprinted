import { keptBeside } from "../engine/build/kept";
import { type Build, type BuildState, isStale } from "../engine/build/state";
import { isColor, type Reading } from "../engine/params/params";
import type { Diagnostic } from "../shared/types";
import { buildIdOf } from "../store/files";
import { readPython } from "./build123d/program";
import type { ExplodeView } from "./explode";
import { type Held, output } from "./mesh/names";
import type { FaceNote } from "./pointed";
import type { SectionPlane } from "./section";
import type { MeshIdentity } from "./shared";
import type { PieceFaults } from "./shapes";
import type { MotionFrame } from "./checks/loop";
import type { Shot } from "./stage";

/**
 * What CAD keeps of a document beside the core's BuildState: the views it
 * caches for the project that `code` and `filesId` are — the pulled-apart
 * view with its pieces at rest, their faults and what they share, the
 * positions along its motions — each a name of what the box holds or the
 * store keeps, never triangles;
 * and its stage as the page reports it, whatever the program (stage.ts),
 * with what a model was told of the drawings on the part (drawn.ts).
 * Kept beside the document (build/kept.ts), so a module evaluated again
 * finds it, it is dropped with the document, and what the completion gate
 * works out of it on a copy of the document is handed back.
 */
export interface CadCache {
  /** The section plane the viewport last cut on, as the page reports it: a model's pictures of the part are cut on it. */
  section?: SectionPlane;
  /** What the person points at in the viewport now — the faces selected — as the page reports it (/api/session/<id>/pointing), for an agent outside the app (MCP's pointed). */
  pointing?: { faces: FaceNote[]; at: number };
  /** The person's drawings shown as the app's agent was last told of them with a message, by their hash (drawn.ts drawnHash): told again only once they change (stage.ts message). */
  toldDrawings?: string;
  /** The person's drawings shown as an agent outside the app was last asked about, by their hash, and when they were seen to change: what is pointed at moves with them (stage.ts pointing). */
  drawn?: { hash: string; at: number };
  /** The person's own view of their drawings, their strokes numbered, kept in the store, as their page last reported it with what they point at (stage.ts pointAt): shown to an agent outside the app above the sheet of them. */
  drawnView?: Shot;
  /** The pulled-apart view, its mesh by id, how its bodies move, its pieces at rest, their faults and what they share; see explode.ts. What the status bar says of its pieces once a read has had it made (read.ts cadAfterRead): their names, faults and the fault of those that share space. */
  explode?: { code: string; files: string; view: Promise<ExplodeView | null>; ahead?: boolean; done?: boolean; pieces?: { names: string[]; faults: PieceFaults; overlap?: Diagnostic } };
  /** The positions along its motions as the motion check weighs them (checks/loop.ts spinFrames), by motion and position. */
  spin?: { code: string; files: string; frames: Map<string, Promise<MotionFrame | null>> };
}

/** CAD's cache of a document. */
export const cadOf = keptBeside<CadCache>("cad");

/** A build's triangles, as a job names them: what the box holds under its key. */
export const triangles = (b: Build): Held => output(b.output);

/** The program with color values removed: builds matching this differ only in color. */
function motionOf({ src, params }: Reading): string {
  return params.filter(isColor).reduceRight((out, p) => out.slice(0, p.valueStart) + out.slice(p.valueEnd), src);
}

type Identified = { code: string; filesId?: string; linked?: { key: string }; shown?: { linked?: { key: string } } };

/** Identifies a build and its geometry-affecting (color-stripped) motion hash: a build's, or a document's as built, with the parts it was built against. */
export async function identityOf(doc: Identified, p: Identified = doc): Promise<MeshIdentity> {
  const linked = (p.linked ?? p.shown?.linked)?.key;
  return { build: buildIdOf(p.code, p.filesId, linked), motion: buildIdOf(motionOf(await readPython(p.code)), p.filesId, linked) };
}

/** The build on screen of the program as it stands: what an exact build's pieces and its pulled-apart view are of, and none where the program does not build. */
export const builtNow = (s: BuildState) => (s.report?.ok && s.shown && s.shown.code === s.code && (s.shown.filesId ?? "") === (s.filesId ?? "") ? s.shown : undefined);

/** Of each document, the document of its build on screen while its program has moved on from it, made once per build so what is worked out of it is kept (`onScreen`). */
const shownBeside = keptBeside<{ output?: string; doc?: BuildState }>("cad-on-screen");

/**
 * The document the viewport's own views are of — pulled apart, Play's
 * positions, the moves, the hardware drawn, the motion Play shows: the document
 * itself, or, where its latest edit did not build, a document of its build
 * on screen, the last good one, so the views go on working on what is on
 * screen (routes.ts, the checks' /motion). One per build, kept beside the
 * document, as each view caches on the document it is of.
 */
export function onScreen(s: BuildState): BuildState {
  const shown = s.shown;
  if (!shown || !isStale(s)) return s;
  const kept = shownBeside(s);
  if (kept.output !== shown.output || !kept.doc) {
    kept.output = shown.output;
    kept.doc = { id: s.id, code: shown.code, ...(shown.filesId ? { filesId: shown.filesId } : {}), title: s.title, history: s.history, report: shown.report, shown };
  }
  return kept.doc;
}

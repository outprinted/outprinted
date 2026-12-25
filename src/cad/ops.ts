import { memo, perProcess } from "@platform/shared/process.ts";
import { aheadSignal } from "../engine/build/ahead";
import type { Sent } from "../engine/build/held";
import { keptRender, outputKey, timeoutFrom } from "../engine/build/runner";
import type { Build, BuildState } from "../engine/build/state";
import { posesText, stillIn } from "./build123d/poses";
import { saidSolids } from "./build123d/tree";
import { after, type EngineJobs, inBox } from "./jobs";
import { type Held, type HeldObjects, type MeshNames, objects } from "./mesh/names";
import type { Sitting } from "./pieces";
import type { PrintedAs } from "./print/settings";
import type { StepPicture } from "./shapes";
import { triangles } from "./state";

/**
 * What a memo below keeps an answer under: the key of the objects the box
 * holds, those held aside among them with `all`; and work made ahead of an
 * ask (ahead.ts) in a slot of its own, which an ask never waits on, as
 * `madeOnce` keeps it: its jobs ended where the ask ends it, it would fail
 * the ask. The ask's own job reads what one made ahead kept, once it kept it
 * (box.ts timedInBox).
 */
const slotOf = (of: HeldObjects) => `${of.key}${of.all ? " all" : ""}${aheadSignal() ? "\0ahead" : ""}`;

/** A build's solids by name, by the key of the objects the box holds. */
const pieceNamesOf = perProcess("cad-piece-names", () => memo<string, Promise<string[]>>({ most: 256 }));

/** An exact build's assembly breakdown: pieces, explode map, moves, faults, and at-rest overlaps. */
type Assembly = NonNullable<ReturnType<EngineJobs["assembly"]>>;

/** An exact build's assembly, by the key of the objects the box holds: asked of the box once, what its program says of the objects under a key being the same whoever asks, the views of a build on screen and laid out to print alike. */
const assemblies = perProcess("cad-assemblies", () => memo<string, Promise<Assembly | null>>({ most: 256 }));

/** A build's solids by name, in their order, memoized per held objects. */
export const pieceNames = (of: HeldObjects) => pieceNamesOf.get(slotOf(of), () => inBox("pieceNames", of));

/** The viewport's mesh numbered by its solids, now. */
export const exactMesh = (of: HeldObjects) => inBox("exactMesh", of);

/** The viewport's fit map of `pieces` (tree.ts piecesOf), and its figures. */
export const fitMapMesh = (pieces: Array<{ name: string; statements: number[]; bought?: true }>, of: HeldObjects, chords: readonly number[] | null) => inBox("fitMapMesh", pieces, of, chords);

/**
 * An exact build's assembly, all that is known of it apart, in one job: its
 * pieces at rest, named, each solid set in the one its program says (`hosts`),
 * pulled apart as its program's `exploded()` moves them (`far`) or straight
 * out from its middle, each piece's faults and which share space at rest,
 * each solid cut as finely as `chords` says, and which piece each support
 * and blank of those `beside` the part is for; none for fewer than two solids.
 */
export const assembly = (of: HeldObjects, hosts: readonly number[], far: Array<number[] | null> | null, chords: readonly number[] | null, beside: { supports: readonly number[]; blanks: readonly number[]; laid: Held[] | null } | null, as: PrintedAs) =>
  assemblies.get(slotOf(of), () => inBox("assembly", of, hosts, far, chords, beside, as));

/** Each printed piece's own faults, its solids given, printed as its `as` says rather than as its program does. */
export const pieceFaults = (pieces: Array<{ name: string; solids: Held[]; as: PrintedAs }>) => inBox("pieceFaults", pieces);

/** What each two pieces share as `built` and what of it counts at each of a motion's positions, in one native `overlapsAt` job (engine/cad/solids.hpp overlaps_at). */
export function overlapsAt(pieces: Array<{ name: string; statements: number[]; bought?: true }>, built: Held[], positions: Held[][], chords?: readonly number[]) {
  return inBox("overlapsAt", pieces, built, positions, chords);
}

/** What each printed piece shares with each bought part drawn where it goes, in one native `boughtOverlaps` job (engine/cad/solids.hpp bought_overlaps). */
export function boughtOverlaps(pieces: Array<{ name: string; statements: number[]; bought?: true }>, of: HeldObjects, chords?: readonly number[]) {
  return inBox("boughtOverlaps", pieces, of, chords);
}

/** The piece nearest a point, and its middle, in the box (mesh/triangles.ts nearestOf). */
export function nearestOf(pieces: Held[], at: number[]) {
  return inBox("nearestOf", pieces, at);
}

/** Renders a program at one setting and measures it in the box beside the render, printed as `as` says; `from`: how long the part took as it was, ms. */
export async function setting(code: string, literal: string, as: PrintedAs, against: Sitting | null, signal?: AbortSignal, from?: number) {
  const { run } = await keptRender(code, { format: "objects", timeoutMs: timeoutFrom(from), signal, after: (key, kept) => [after("measureSetting", objects(key), literal, against, kept ? saidSolids(kept) : undefined, objects(key, true), as)] as const });
  return { ...run, poses: posesText(run), still: stillIn(run) };
}

/** Measures an existing build as a setting, with its kept poses. */
export async function measured(build: Build, literal: string, as: PrintedAs) {
  return { ...(await inBox("measureSetting", objects(build.output), literal, null, saidSolids(build.read), undefined, as)), poses: posesText(build), still: stillIn(build) };
}

/** Cache key of the build for `doc`'s program and files. */
export const keyOf = (doc: BuildState): Promise<string | undefined> => outputKey(doc.code, doc.filesId, doc.shown?.linked?.key);

/** Steps' pictures, as the box draws them: each line on the build given (none, with nothing given), each photo with its marks, each mesh as the box holds it (print's step pictures). */
export function stepPictures(build: Build | undefined, items: Sent<StepPicture, MeshNames>[], opts: { width: number; height: number; sheet?: boolean }) {
  return inBox("stepPictures", build ? triangles(build) : null, items, opts);
}

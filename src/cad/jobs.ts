import { boxJobs } from "../engine/build/box";
import type { Left, LeftAsk } from "./build123d/behind";
import type { MeshNames } from "./mesh/names";
import type { ParsedMesh } from "./mesh/triangles";
import type { ExplodeMap, Overlap, Piece, Sitting } from "./pieces";
import type { PrintedAs } from "./print/settings";
import type { Measured, MeasuredPart, PieceFaults, Snapshot, SnapshotOptions, StepPicture, Vec3 } from "./shapes";
import type { FitMapStats } from "./shared";

/** A build's printed solids as its run says them, by their places: the one each is set in, -1 for the first of a piece; those that are no part of it, where there are any: the supports made with it and its pause blanks; and the label of its own each has in a piece of several, where any has one (tree.ts `saidSolids`). */
export interface SaidSolids {
  hosts: number[];
  supports?: number[];
  labels?: Array<string | null>;
}

/** Native engine CAD job RPC table (`cad.*`, implemented in `engine/cad/`). */
export type EngineJobs = {
  overlapsAt(
    pieces: Array<{ name: string; statements: number[]; bought?: true }>,
    built: Array<ParsedMesh | null>,
    positions: Array<Array<ParsedMesh | null>>,
    chords?: readonly number[],
  ): { limit: number; built: Overlap[]; at: Overlap[][] };
  boughtOverlaps(pieces: Array<{ name: string; statements: number[]; bought?: true }>, meshes: ParsedMesh[], chords?: readonly number[]): Overlap[];
  measureBuild(objects: ParsedMesh[], build: string, said?: SaidSolids, laid?: ParsedMesh[] | null, as?: PrintedAs): MeasuredPart;
  measureSetting(objects: ParsedMesh[], literal: string, against?: Sitting | null, said?: SaidSolids, all?: ParsedMesh[], as?: PrintedAs): Measured;
  /** Each printed piece's own faults, its solids given and how it prints, where it has any; a part of one solid has no name (""). */
  pieceFaults(pieces: Array<{ name: string; solids: ParsedMesh[]; as: PrintedAs }>): PieceFaults;
  leftBehind(objects: ParsedMesh[], ask: LeftAsk): Left[];
  nearestOf(meshes: ParsedMesh[], at: number[]): { piece: number; middle: number[] };
  meshBytes(mesh: ParsedMesh): Uint8Array;
  exactMesh(objects: ParsedMesh[]): Uint8Array;
  pieceNames(objects: ParsedMesh[]): string[];
  assembly(
    objects: ParsedMesh[],
    hosts: readonly number[],
    far: Array<number[] | null> | null,
    chords: readonly number[] | null,
    /** The supports made with the part and its pause blanks, by their places, and the solids as they are laid out to print where that is not as built. */
    beside?: { supports: readonly number[]; blanks: readonly number[]; laid: ParsedMesh[] | null } | null,
    as?: PrintedAs,
    /** `supports` and `blanks`: the piece each of those asked of stands by or goes into, by its place among `pieces`. */
  ): { pieces: Array<Pick<Piece, "name" | "volume" | "statements">>; map: ExplodeMap; moves: Vec3[]; faults: PieceFaults; overlaps: Overlap[]; supports: number[]; blanks: number[] } | null;
  pictures(mesh: ParsedMesh | null, opts?: SnapshotOptions): Snapshot[];
  thumbnails(mesh: ParsedMesh | null): [Uint8Array, Uint8Array] | [];
  /** The fit map (engine/cad/fit.hpp): sent the pieces by name, the build's objects, those held aside too, and how far each lies from its faces. */
  fitMap(pieces: Array<{ name: string; statements: number[]; bought?: true }>, objects: ParsedMesh[], chords: readonly number[] | null, opts?: SnapshotOptions): { stats: FitMapStats; pictures: Snapshot[] } | null;
  fitMapMesh(pieces: Array<{ name: string; statements: number[]; bought?: true }>, objects: ParsedMesh[], chords: readonly number[] | null): { stats: FitMapStats; mesh: Uint8Array } | null;
  stepPictures(mesh: ParsedMesh | null, items: StepPicture[], opts?: { width?: number; height?: number; sheet?: boolean }): Snapshot[];
};

export const { inBox, after } = boxJobs<EngineJobs, MeshNames>("cad");

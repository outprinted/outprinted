import type { ParsedMesh } from "../mesh/triangles";
import type { MeshNames } from "../mesh/names";
import { boxJobs } from "../../engine/build/box";
import type { ModelFormat } from "./formats";

/** Native engine import & comparison RPC types (`import.*`, implemented in `engine/import/`). */

export type Vec3 = [number, number, number];

/** A piece of material one solid has and the other lacks: its volume, its box and where it is. */
export interface Region {
  volume: number;
  min: Vec3;
  max: Vec3;
  at: Vec3;
}

/** A picture, a PNG as a data URL, and the views it shows ("isometric+top"). */
interface Snapshot {
  view: string;
  dataUrl: string;
}

/** One face of the model, as measured. */
export interface Face {
  kind: "flat" | "round" | "curved";
  body: number;
  area: number;
  min: Vec3;
  max: Vec3;
  /** Flat: the plane, normal · p = offset, the normal pointing out of the material. */
  normal?: Vec3;
  offset?: number;
  /** Round: the axis's direction, a point on it at the middle of the span, the radius, the span along the axis, how much of the circle the face covers (degrees), and whether it faces the axis (a hole) or away from it (a boss, a shaft, a round). */
  axis?: Vec3;
  at?: Vec3;
  radius?: number;
  span?: [number, number];
  arc?: number;
  hole?: boolean;
}

interface BodyFacts {
  name: string;
  color: string | null;
  volume: number;
  area: number;
  min: Vec3;
  max: Vec3;
  triangles: number;
  /** Every edge on exactly two triangles: a closed solid a program can cut and join. */
  closed: boolean;
  /** Pieces of it that do not touch: a print plate of parts in one STL is several. */
  shells: number;
}

/** A section's outline: its loops, each a closed polygon in the plane's own two coordinates. */
interface Section {
  axis: "x" | "y" | "z";
  offset: number;
  loops: Array<{ points: Array<[number, number]>; area: number; hole: boolean; circle?: { at: [number, number]; radius: number } }>;
}

export interface Inspection {
  bodies: BodyFacts[];
  min: Vec3;
  max: Vec3;
  volume: number;
  area: number;
  faces: Face[];
  /** The share of the area in flat and round faces: near 1 for a machined part, low for a scan or a figure. */
  regular: number;
  section?: Section;
}

export interface SurfaceGap {
  /** The share of the surface's area within the tolerance of the other. */
  within: number;
  mean: number;
  p95: number;
  max: number;
  /** Where the largest gap is, and whether that point of the surface is outside the other solid (else inside it). */
  worst: Vec3;
  outside: boolean;
}

export interface Comparison {
  tolerance: number;
  part: { volume: number; min: Vec3; max: Vec3 };
  model: { volume: number; min: Vec3; max: Vec3 };
  /** Null when either is not a closed solid: only the surfaces are compared then. */
  solids: { shared: number; overlap: number; missing: Region[]; extra: Region[] } | null;
  partToModel: SurfaceGap;
  modelToPart: SurfaceGap;
  match: boolean;
}

/** What an import is made of: each body by name and color, the STL written of it where the import writes one (right way out), and the model's extent; with `inspect` and `picture`, its measurements and a sheet of it as the file has it; and the bodies a slicer painted, whose paint the import does not keep. */
export interface Imported {
  bodies: Array<{ at?: number; name: string; color: string | null }>;
  painted: string[];
  /** Whether the file is placed as it is: one the document's language reads as it is (`reads`), a file of solids whole, a mesh of one body the right way out. Otherwise each body is an STL of its own (`stls`). */
  direct: boolean;
  stls: Uint8Array[];
  min: number[];
  max: number[];
  inspection?: Inspection;
  picture?: Snapshot;
}

/** What a model file is read from: a mesh file's bytes, or the objects of the language's build of a file of solids, which the half refuses as bytes. */
type Source = Uint8Array | ParsedMesh[];

/** How a comparison is asked: its tolerance (none: a thousandth of the model's size), and its sheet, `width` wide, its rows named the part and the reference unless `labels` names them. */
interface CompareOptions {
  tolerance?: number;
  pictures?: { width: number; labels?: [part: string, model: string] };
}

/** Native engine import job RPC table (`import.*`). */
export type ImportJobs = {
  /** Parse/orient an imported model file (optional inspection, section, and preview sheet); STLs use `header` (`stlHeader`). */
  model(source: Source, format: ModelFormat, header: string, opts?: { reads?: boolean; inspect?: { only?: string; section?: { axis: "x" | "y" | "z"; offset: number } }; picture?: { width: number; height: number } }): Imported | { error: string };
  /** Compare a built part against an imported reference model. */
  compare(part: ParsedMesh, source: Source, format: ModelFormat, opts?: CompareOptions): { comparison: Comparison; picture?: Snapshot } | { error: string };
  /** Compare two built versions of a part. */
  versions(after: ParsedMesh, before: ParsedMesh, opts?: CompareOptions): { comparison: Comparison; picture?: Snapshot };
};

export const importJobs = boxJobs<ImportJobs, MeshNames>("import");

/**
 * Browser-safe geometry, measurement, viewport mesh, and view-sheet types
 * shared between the native engine RPC layer, server, and browser UI.
 */
import type { ParsedMesh, Surface } from "./mesh/triangles";
import type { Otherwise, Sitting } from "./pieces";
import type { SectionPlane } from "./section";

/** Canonical snapshot views in sheet tiling order (bottom under top, back under front, right under left). */
export const VIEW_NAMES = ["isometric", "top", "front", "left", "section", "bottom", "back", "right"] as const;

/** Isometric corners named by the two sides they face (front −Y, right +X). */
export const CORNERS = ["front-right", "front-left", "back-right", "back-left"] as const;
export type Corner = (typeof CORNERS)[number];

/** Column count for tiling a view sheet into at most two rows. */
export function sheetColumns(views: number): number {
  return Math.min(views, Math.max(2, Math.ceil(views / 2)));
}

export type Vec3 = [number, number, number];

/** Geometry/printing diagnostic shape emitted by the native engine. */
interface Diagnostic {
  code: string;
  category: "geometry" | "printing";
  severity: "error" | "warning" | "info";
  message: string;
  /** The piece of an assembly it is about (the core's `about`). */
  about?: string;
  /** Where on the part, in words ("at (12, 0, 40)"). */
  where?: string;
  /** The same place as a point (the core's `at`). */
  at?: Vec3;
  measurements?: Record<string, number>;
  /** Which measurement says how far it goes, and which way is worse (the core's `size`). */
  size?: { of: string; worse: "more" | "less" };
  /** The line of the program it is of, and its file where that is not main.py: letters' (build123d/letters.py). */
  line?: number;
  file?: string;
}

/** Printability measurements computed by `engine/cad/printability.cpp`. */
export interface Printability {
  /** Every edge is shared by exactly two triangles. */
  manifold: boolean;
  /** Edges with only one triangle — holes in the surface. */
  openEdges: number;
  /** Edges with three or more triangles — self-touching surfaces. */
  nonManifoldEdges: number;
  /**
   * Surface area, mm², facing down at less of a slope than the print's
   * material holds up with nothing under it (engine/cad/printability.hpp
   * Unheld), excluding the bottom plane, as the part lies to print: laid out where
   * its program's `printed()` lays the build out (build123d/tree.ts `laid`).
   */
  overhangArea: number;
  /** overhangArea as a fraction of the whole surface. */
  overhangFraction: number;
  /** The flat downward area on the lowest plane as the part lies to print: what it stands on. */
  base: { area: number; z: number } | null;
  /** Thinnest wall, mm, from inward ray casts; null when nothing was hit. */
  minWall: number | null;
  /** Where the thinnest wall is: the surface point its ray was cast from. */
  minWallAt?: [number, number, number];
  /**
   * What crossed a threshold, typed: a hole or a skin is a fault of the
   * geometry ("geometry"), and solids touching along an edge or a face an
   * observation of it; overhangs, a missing base, a narrow wall and a knife
   * edge are advice for printing ("printing", information). A wall under
   * PRINT_WALL's line, or the print's layer, is "thin-wall", a printing warning that fails
   * the printable check (verify.ts).
   */
  diagnostics: Diagnostic[];
}

/** Build geometry measurements computed by `engine/cad/measure.cpp`. */
export interface Measures {
  /** Its volume, `bbox` and `centerOfMass` are its solids' own where the run measured them (build123d/mesh.py write_vxob), else its triangles', which fall short of a curved face; its area is its triangles'. */
  volume?: number;
  area?: number;
  bbox?: { min: Vec3; max: Vec3; size: Vec3 };
  centerOfMass?: Vec3;
  /** Triangles. */
  faceCount?: number;
  /** Separate bodies, colored inserts included: one for a single piece, several for an assembly of parts — or for a fragment left floating. */
  solidCount?: number;
  /** Volume of each body that is not a colored insert, mm³, largest first: the pieces, and any fragment. */
  bodyVolumes?: number[];
  /** Volume of each colored insert, mm³, largest first: a body of one color set in a piece of another (engine/cad/measure.cpp body_info), which prints with that piece. */
  insertVolumes?: number[];
  /** Volume of each support made with the part and each of its pause blanks (`support = True`, `"blank"`), mm³, largest first: none of them a body of it, nor in any other figure here. */
  supportVolumes?: number[];
  /** Distinct colors the program painted, "#rrggbb". */
  colors?: string[];
  /** Manifold, overhang, base and wall-thickness figures for printing. */
  printability?: Printability;
  /** An exact build's pieces, its solids, where it has more than one: an assembly from its build on (src/cad/build123d/tree.ts). */
  pieces?: number;
}

/** A part's build as the box measured it: the core's fields as the box has them, beside its measures. */
export interface MeasuredPart extends Measures {
  ok: boolean;
  build?: string;
  diagnostics: Diagnostic[];
}

/**
 * What a printer can make of a wall, mm — the one place these numbers live,
 * which the engine measures walls against (engine/cad/printability.cpp), the checks word
 * and the guide tells the model.
 * A wall with parallel faces thinner than one extrusion line (sideways) or
 * one layer (up and down, the print's own: group.ts printedAs) is left out by
 * the slicer: that fails the printable check. Anything under `advice` — a thin wall, or a tooth tip, a serif or an
 * edge tapering to a point — prints, but poorly: advice.
 */
export const PRINT_WALL = { line: 0.4, advice: 0.8 } as const;

/**
 * The form the viewport's mesh is written in (mesh/meshbin.ts), which
 * the page reads (meshbin.ts readMesh) and refuses in any other: a mesh is
 * kept by it (read.ts meshName), so one kept in a form the
 * page no longer reads is never sent. Moved with any change to what a mesh
 * holds or how.
 */
export const MESH_FORMAT = 3;

/** A part's mesh as the page reads it (meshbin.ts readMesh), with the face map that makes picking possible. */
export interface MeshPayload {
  positions: Float32Array;
  /** Each vertex's, from its face group's triangles: a group is smooth within itself. */
  normals: Float32Array;
  index: Uint32Array;
  /** One entry per smoothing group: the index range it owns, and its stable id. */
  groups: Array<{
    /** The body this face is part of; faces of one body move together when an assembly is exploded. */
    body: number;
    faceId: string;
    start: number;
    count: number;
    kind: "planar" | "other";
    area: number;
    center: Vec3;
    /** "#rrggbb" when the program colored this face. */
    color?: string;
    /** The surface it lies on, where the kernel that made the solid said (an exact build's: a hole's cylinder, a fillet's torus). */
    surface?: Surface;
  }>;
  /** Per-vertex rgb in 0..1, from the groups' colors, present when the program colored any. */
  colors?: Float32Array;
  /**
   * The feature lines (engine/cad/viewport.cpp), each as two of the vertices
   * above, chain after chain: chain i is lines starts[i] to starts[i + 1],
   * closed[i] 1 when it comes back to where it began.
   */
  edges: { lines: Uint32Array; starts: Uint32Array; closed: Uint8Array };
}

/** One body of a render: how big, where, its box's size, whether it is a colored insert set in a larger body of another color rather than a piece, the largest body read with it, and whether it is a fragment (engine/cad/measure.cpp `fragment`, the one rule the report's warnings say too). */
interface BodyInfo {
  volume: number;
  where: string;
  size: Vec3;
  insert: boolean;
  largest: number;
  fragment: boolean;
}

/** Setting measurements read by the parameter sweep (`src/cad/checks/sweepJudge.ts`). */
export interface Measured {
  ok: boolean;
  volume?: number;
  size?: Vec3;
  bodies?: number;
  /** Each body with where it is and whether it is a colored insert, so a fragment can be named and an inlay not mistaken for one. */
  bodyDetail?: BodyInfo[];
  /** Center of mass, so a parameter that only slides something is not called dead. */
  centroid?: Vec3;
  /** How the material spreads about the center of mass: the second moments per unit volume, xx, yy, zz, xy, xz, yz, mm². Four holes moved in together leave the volume, the box and the center of mass as they were, and not these. */
  spread?: number[];
  /** Triangles: a rounded corner adds these before it adds measurable volume. */
  triangles?: number;
  manifold?: boolean;
  /** A wall a slicer would leave out (PRINT_WALL and the print's layer), mm, a stroke of letters among them; none where there is none. */
  tooThin?: number;
  /** The distinct colors painted, sorted, so a parameter that only changes color is not called dead. */
  colors?: string[];
  /** Each support made with the part and each pause blank, its volume and the middle of it, mm³ and mm, so a parameter that only moves or shapes one is not called dead. */
  supports?: Array<[number, number, number, number]>;
  /** How its solids sit with each other, two by two, where it has several, an exact build's: what the sweep holds a setting to the defaults' by. */
  sitting?: Sitting;
  /** Held to the defaults' sitting, which of its pieces sit otherwise than there. */
  otherwise?: Otherwise;
  /** What it is not, as a fault of the setting: nothing came out. */
  faults: Array<{ kind: "empty"; message: string }>;
}

/** Each piece of an assembly whose surface is open or whose walls are thin, with its own diagnostics, named for it. */
export type PieceFaults = Array<{ name: string; manifold: boolean; openEdges?: number; nonManifoldEdges?: number; minWall: number | null; minWallAt?: Vec3; diagnostics: Diagnostic[] }>;

/** What a report says of the whole as it lies to print, which no piece's own faults say (engine/cad/printability.cpp `own`). */
const OF_THE_WHOLE: ReadonlySet<string> = new Set(["empty-geometry", "overhang", "no-base", "letters-on-bed"]);

/** What a report found of the part as it prints, each piece's own faults taken from `faults` rather than from it. */
export const foundIn = <D extends { code: string }>(said: readonly D[], faults: PieceFaults): Array<D | Diagnostic> => [...said.filter((d) => OF_THE_WHOLE.has(d.code)), ...faults.flatMap((f) => f.diagnostics)];

/** A picture of the part. */
export interface Snapshot {
  view: string;
  /** PNG, as a data URL. */
  dataUrl: string;
  /** Present on the section render: the plane it was cut on. */
  section?: SectionPlane;
}

/** Which pictures of a part, and how. */
export interface SnapshotOptions {
  width?: number;
  height?: number;
  /** The plane for the section view; the viewport's default when absent. */
  section?: SectionPlane;
  /** Which views to make; all of them by default. */
  views?: string[];
  /** One picture with the views tiled (`sheetColumns`), each captioned with its name, instead of one picture per view. */
  sheet?: boolean;
  /** Only what lies in this box, cut at its walls and framed close up. */
  box?: { min: number[]; max: number[] };
  /** The corner the isometric view looks from; front-right, the viewport's, when absent. One from another is named with it: "isometric back-left". */
  corner?: Corner;
  /** Drawings laid over every view, framed with the part (sheet.ts drawnSheet): none for a build's own pictures. */
  ink?: Ink;
  /** A camera as the viewport had it (drawings.ts Eye): a view from it first, named "as drawn". */
  eye?: { from: Vec3; to: Vec3; up: Vec3 };
}

/**
 * Drawings on a part as the pictures draw them (drawings.ts Drawing): each
 * stroke a line two pixels wide through its points in world mm, in its sRGB
 * "#rrggbb", faint where the part hides it, joined round where `closed`, an
 * arrowhead at its last point where `arrow`, a stroke of one point a dot;
 * each label its text in capitals beside a dot at its point.
 */
export interface Ink {
  strokes: Array<{ points: Vec3[]; color: string; closed?: boolean; arrow?: boolean }>;
  labels: Array<{ at: Vec3; text: string; color: string }>;
}

/** Two points on the part, in the program's millimeters, that a person is asked to measure between, and the side they are seen from: when absent, from above for a line that lies flat and from the front for one that stands. */
interface Dimension {
  from: Vec3;
  to: Vec3;
  view?: string;
}

/** A mark on a person's photo: a dot at `at`, and a line on to `to`, in fractions of the photo's width and height from its top left; a number beside the dot. */
interface PhotoMark {
  at: [number, number];
  to?: [number, number];
  label?: string;
}

/**
 * A step's picture, with its caption on a sheet of several: a measuring
 * sheet's line on the part, or marks on a photo (a JPEG); or a print step's
 * place on the part (`mark`), seen from `view` or from outside the part
 * towards it — out from `around`, the middle of the piece it is on, where
 * that is known — with what stands well in front of it left out and a red
 * ring round it; with no place, the whole part.
 */
export interface StepPicture {
  caption: string;
  line?: Dimension;
  photo?: { jpeg: Uint8Array; marks: PhotoMark[] };
  mark?: { at?: Vec3; view?: string; around?: Vec3 };
  /** The part it is drawn on, where it is not the one all the others are: a print step's pieces pulled apart. */
  mesh?: ParsedMesh;
  /** A picture made already, as these are written (a PNG data URL): a pause's (engine/cad/pictures.cpp `render_cut_picture`), on the agent's sheet beside the steps'. */
  png?: string;
}

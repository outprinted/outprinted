import type { NumberAt } from "../shared/numberAt";
import type { BuildReport, DocumentView, Panel } from "../shared/types";
import type { Drawing } from "./drawings";
import type { Measures } from "./shapes";

export { MESH_FORMAT, type MeshPayload } from "./shapes";

/**
 * CAD types shared between server and browser UI.
 */

/** A part's build report: the core's fields and CAD's geometry/printability measures. */
export interface CadReport extends BuildReport, Measures {}

/**
 * Which geometry a mesh is, as the server names it (state.ts
 * identityOf): the document's own and every view derived from a build —
 * pulled apart, posed, with its hardware drawn — so the page tells
 * them apart without reading a program.
 */
export interface MeshIdentity {
  /** The build: the program and its files (BuildReport.build). */
  build: string;
  /** What can move it: the program with its colors' values left out, and the same files, hashed. Two builds alike in it differ only in color, so what was derived from one is repainted for the other. */
  motion: string;
}

/**
 * One call of main.py's a face came by, as the program was traced
 * (build123d/sources.py): the one that shaped it (`made`), what that was
 * drawn by, what put it in its place, and the calls of the program's own
 * functions it was made in.
 */
export interface SourceStep {
  role: "made" | "drawn" | "placed" | "called";
  /** Its lines, 1-based, and its text. */
  line: number;
  endLine: number;
  code: string;
  /** The parameters its numbers are worked out of, by name. */
  settings: string[];
  /** The numbers written out in it, and those of its parameters the panel hides. */
  numbers: SourceNumber[];
}

/** A number written out in the program that a face is made by, with what it is given as (`radius`). */
export interface SourceNumber {
  label: string;
  at: NumberAt;
  value: number;
  /** Only whole numbers are taken there: a count. */
  whole?: true;
  /** How far one press of an arrow key turns it. */
  step: number;
}

/**
 * A handle a face is dragged by: the one number it turns, and how the face
 * goes with it. Measured on the part (handles.ts): the face goes `rate` mm
 * along `dir` for each 1 the number grows by, from `at` where it is `value`.
 */
export interface FaceHandle {
  /** The parameter's name, with which of a list's numbers (`item`); else where the number is written out. */
  turns: { name: string; item?: number } | { number: SourceNumber };
  value: number;
  at: [number, number, number];
  dir: [number, number, number];
  rate: number;
  /** It sizes a round face, which no size of 0 or less makes. */
  radius?: true;
}

/** A printed piece and a bought part at their tightest, as the fit map finds them (engine/cad/fit.hpp `Tightest`). */
export interface FitPair {
  printed: string;
  bought: string;
  /** How far apart they are, mm; less than 0, how deep the piece's surface goes into the part. */
  gap: number;
  /** Where, on the piece's surface; for a part `buried`, its middle. */
  at: [number, number, number];
  /** The part lies wholly inside the piece's plastic, with no room made for it, `gap` under its surface. */
  buried?: true;
  /** The program marks one of the two `press_fit`: it presses in by design. */
  pressed?: true;
}

/** How a part's printed pieces fit its bought parts drawn where they go: each two at their tightest, and the printed surface by its gap to them. */
export interface FitMapStats {
  /** Each printed piece and bought part within 0.5 mm of each other, or buried, those buried first and then the tightest; where none are, the nearest two. */
  pairs: FitPair[];
  interferingAreaMm2: number;
  touchingAreaMm2: number;
  closeFitAreaMm2: number;
  clearAreaMm2: number;
}

/** A motion of an exact build's program, as the page and a report say it (poses.ts Motion, its kept positions left out): a function of one value over a range. */
export interface MotionRange {
  /** Its function's name. */
  name: string;
  /** Its range, as its def line gives it: at 0, in it, every piece is where it is built. */
  from: number;
  to: number;
  /** What its def line says it is, after its range ("Door angle (°)"). */
  about: string;
  /** Its pieces are back where they started at its range's end: Play goes round it, not there and back. */
  loops: boolean;
  /** True when this motion animates bought hardware alone, so Play/Move auto-enables Hardware when off. */
  hardwareOnly?: boolean;
}

/** How many positions along a motion the motion check measures by default (checks/loop.ts). */
export const FRAMES = 24;

/**
 * A part's stage in a chat's view (the core's AppView `stage`,
 * mcpapp/stage.ts partStage): the build on screen's mesh, by its kept name, gzipped and
 * written in base64, `size` characters in all, of which `chunk` is those
 * from `from`; nothing where nothing is built. A host takes about 150,000
 * characters of a call's answer, and a part's mesh is up to some 1.6
 * million so written, so it comes a chunk a call (`MESH_CHUNK`).
 */
export interface MeshInChat {
  mesh?: string;
  size?: number;
  from?: number;
  chunk?: string;
  /** In the first answer, which geometry the mesh is, as the server names it (MeshIdentity): what a view derived from it must be of. */
  build?: string;
  motion?: string;
  /** And what the viewport offers on the build on screen, as the page's view says it (CadView): its take-apart slider, its motions, its pieces, and whether it draws bought parts. */
  explode?: ExplodeSlider;
  motions?: MotionRange[];
  pieces?: string[];
  hardware?: true;
  /** And the drawings on the part (drawings.ts), hidden ones too, which the view draws and edits as the page does (ui/Draw.tsx). */
  drawings?: Drawing[];
}

/** A view derived from the build on screen, as /mesh answers its query (`derived`), for a chat's view: the mesh of the build it is of (`of`, its kept name, as MeshInChat names it; none where nothing is built), the answer's type, and its bytes gzipped in base64, a chunk a call. */
export interface DerivedInChat {
  derived: string;
  of: string;
  type: string;
  size: number;
  from: number;
  chunk: string;
}

/** The picture of the build on screen, for a chat's view where it cannot draw the part in 3D (sheet.ts `stagePicture`): a data URL, none where nothing is built. */
export interface PictureInChat {
  picture?: string;
}

export type CadStage = MeshInChat | DerivedInChat | PictureInChat;

/** How many characters of the mesh one answer carries: under what Claude's apps take of one, 150,000. */
export const MESH_CHUNK = 100_000;

/** A part's program panel: the core's, and CAD's fields of it (build123d/tree.ts hasHardwarePanel), which the viewport reads. */
export interface CadPanel extends Panel {
  /** The program has a hardware switch: the viewport offers Hardware, its bought parts drawn in place. */
  hardware: boolean;
}

/** An assembly's take-apart slider, which the viewport drives as a view. */
export interface ExplodeSlider {
  min: number;
  max: number;
  step: number;
  value: number;
}

/** One named part of the build on screen, printed or bought, mapped to its solid indices. */
export interface PartEntry {
  /** Stable identifier (`printed:<name>` or `bought:<name>`). */
  id: string;
  /** Display and BOM name. */
  name: string;
  kind: "printed" | "bought";
  /** The BOM's name for it where that is another: the group's it is bought in, as a phone is with its screen. */
  purchase?: string;
  /** Parent assembly path prefix (e.g. `body` or `frame/arms`) when nested inside a labeled Compound. */
  group?: string;
  /** Pieces or instances grouped under this name. */
  count: number;
  /** Solid indices in build order (`0..printed-1` printed, `printed..total-1` bought). */
  bodies: number[];
  /** Raw solid names from the build, for matching exploded-view body names. */
  solidNames: string[];
  /** True when all solids belong to a stationary horizontal mounting host (`have=True, fixed=True` desk/table/shelf). */
  host?: true;
}

/**
 * A part's document as the page holds it: the core's view, and what CAD
 * adds to it (read.ts cadView). Its `motion` is of the
 * geometry it holds, the last build that succeeded, as `build` is; absent
 * when it holds none.
 */
export interface CadView extends DocumentView {
  /** The program panel, with CAD's fields. */
  panel: CadPanel;
  /** What can move the build on screen (MeshIdentity.motion). */
  motion?: string;
  /** The kept name of the build's mesh on screen (read.ts meshName); none with nothing built. */
  mesh?: string;
  /** What can move the program as it stands, built or not (MeshIdentity.motion): Explode and Play start over when it changes, while a failed edit leaves `build` and `motion` on the geometry on screen. */
  programMotion: string;
  /** An assembly's pieces, by name, counted pulled apart (explode.ts), once they are known. */
  pieces?: string[];
  /** Named printed and bought parts of the build on screen, with their solid indices for the Parts Tree and BOM highlighting. */
  parts?: PartEntry[];
  /** The motions of the build on screen, where it keeps where they move its pieces (an exact build's, poses.ts): the page moves them itself, from the moves `?poses=1` sends, Play fetching no frames; Play's menu lists them, and each is a slider. */
  motions?: MotionRange[];
  /** Its take-apart slider, where its build on screen has more than one piece: the pieces' own, not a parameter (build123d/tree.ts treeViewFields). */
  explode?: ExplodeSlider;
  /** True when the build defines a `printed()` pose so the viewport can toggle Print bed layout instantaneously. */
  hasPrintedPose?: boolean;
  /** Number of declared MuJoCo physics trials in main.py (0/omitted when single-solid zero-config). */
  physicsTrials?: number;
  /** The studies its program declares (`@study`), each a tab over the stage; what they found is `GET …/studies`'s. */
  studies?: Array<{ id: string; name: string }>;
  /** Number of declared structural FEA load cases (`clamp()`/`load()`) in main.py. */
  loadCases?: number;
  /** The drawings on the part, oldest first, the document's whatever the version (drawings.ts; CAD's key, drawn.ts); none for none. */
  drawings?: Drawing[];
}

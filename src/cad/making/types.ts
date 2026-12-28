import type { MountedHost } from "../host";
import type { Purchase } from "../print/bom/types";
import type { ToolNeed } from "../print/bom/tools";

/**
 * How a part is made and put together, from the first plate to the last
 * screw: what `GET /api/session/:id/making` answers and the Build it tab
 * plays and lists. A piece is named as the view's parts are (`PartEntry.id`)
 * and drawn by its solids' places in the build's mesh with its bought parts
 * (`GET …/making/mesh/<build>`, read.ts buildAllMesh), in the assembled part's own
 * coordinates, mm.
 */

type Vec3 = [number, number, number];

/** How a piece comes to be: printed on a plate, cut from a sheet, milled from a block, molded in a press, made by hand, or bought. */
export type Process = "print" | "laser" | "mill" | "mold" | "hand" | "buy";

/** A program's own steps, as build123d/making.py says them, its parts by their solids' places in the order it gave them. */
export interface DeclaredMaking {
  steps: Array<{ title: string; solids: number[]; note?: string; tool?: ToolKind; look?: Vec3; up?: Vec3 }>;
  before: string[];
}

/** One thing on the bench: a piece the person makes or a part they buy, with all its copies. */
export interface MakingPiece {
  /** `PartEntry.id`: `printed:<name>` or `bought:<name>`. */
  id: string;
  name: string;
  count: number;
  process: Process;
  /** Each copy's solids, by their places in the mesh. */
  copies: number[][];
  /** How each copy stands by itself on the bench: row-major 3×4 from the assembled part's coordinates, its middle at 0, 0 and its lowest point at z = 0. */
  rests: number[][];
  /** Stationary mounting surface (`have=True, fixed=True` desk/table/workbench/shelf): never gathered onto the mat or flipped. */
  fixed?: true;
}

/** What is made in one go: a plate, a sheet, a block, a shot. "Make the lid". */
export interface MakeGroup {
  id: string;
  /** What is done: "Print 6 parts". */
  title: string;
  /** What comes of it, as a heading: "Make the hanger and 5 more". */
  heading: string;
  process: Exclude<Process, "buy">;
  /** What it makes, the largest first: pieces by id, with how many copies of each. */
  makes: Array<{ id: string; count: number }>;
  /** Printed: the plate it is, from 0, as `…/print/plates` numbers them, and what the slicer says of it, where it is sliced. */
  plate?: number;
  /**
   * Where each solid lies as it is made: row-major 3×4, assembled coordinates
   * to the plate's, mm, its bed at z = 0 and its corner at 0, 0; for a piece
   * cut, milled or molded, flat with its middle at 0, 0. The supports made
   * with a piece are among a plate's, though no piece has them, and so are
   * the bought parts it closes over, `with` the solid each is laid into.
   */
  lies?: Array<{ solid: number; move: number[]; with?: number }>;
  /** Printed: the plate's own size, mm. */
  bed?: [number, number];
  minutes?: number;
  grams?: number;
  layerMm?: number;
  material?: string;
  /** What to do, one sentence each, in order. */
  how: string[];
  /** What it is ticked off by, all of them together: the pieces it makes every copy of in the assembly guide's kit, and its plate on the Print tab. */
  ticks: string[];
}

/** A part to have before starting, as the Print tab's shopping list has it: whether or not it is drawn. */
export interface MakingBuy {
  name: string;
  count: number;
  purchase: Purchase;
  /** The shop's page picked for it. */
  url?: string;
}

/** A tool as it is drawn in the hand, at work on a step. */
export type ToolKind = "hex-key" | "screwdriver" | "nut-driver" | "wrench" | "soldering-iron" | "glue" | "press" | "cutters" | "hammer";

/** Solids that go in together, and the way in: they start `from` away from their place, come in along it, and turn `turns` times about it where they are screwed. */
export interface PutMove {
  solids: number[];
  from: Vec3;
  /** Where they come from to there, on from `from`: beside the part, where an arm over their place leaves no way straight in. */
  aside?: Vec3;
  /** A solid of the piece they go into while it still lies by itself on the bench: an insert's lid, the peg a cap sits on. They go on with it from there. */
  into?: number;
  turns?: number;
  /** It goes round what is there and closes on it, a tie or a strap: the line through the middle of the loop it is then. */
  round?: { at: Vec3; along: Vec3 };
  /** The tool that drives it home, held with its tip `at` and its shaft along `along`, out of the part; glue is put on there before it comes. */
  tool?: { kind: ToolKind; at: Vec3; along: Vec3; sizeMm?: number };
}

export interface PutStep {
  number: number;
  title: string;
  /** What to do and what to watch for, a sentence or three. */
  body: string;
  /** What goes in: pieces by id, with how many copies of each. */
  takes: Array<{ id: string; count: number }>;
  /** One after the other, or at once where two share a place in the list; none where it is of what is there already. */
  moves: PutMove[][];
  /** The solids it is of. */
  about: number[];
  /** What it is ticked off by, shared with the assembly guide (print/assembly/types.ts assembleTickKey). */
  tick: string;
  /** Which way the assembly is looked at from, out of the part; unset, the way that shows the moves best. */
  look?: Vec3;
  /** Which side of the assembly, or of the piece it is done to by itself, is up on the bench for it, its own direction; unset, as it was built (+z). */
  up?: Vec3;
  /** A captive part laid in while its printed host is paused mid-print: the host solid and the print-bed height (mm) right below the roof that closes over it. */
  pause?: { host: number; z: number };
  /** Step takes place at the stationary mounted host (desk/table/shelf) rather than on the cutting mat. */
  installed?: true;
}

export interface MakingPlan {
  /** The build it is of (BuildReport.build). */
  build: string;
  title: string;
  pieces: MakingPiece[];
  /** What to know ahead of starting: "Before you start". */
  before: string[];
  /** What to have at hand, `kind` how it is drawn. */
  tools: Array<ToolNeed & { kind?: ToolKind }>;
  /** What is bought, by the shopping list. */
  buy: MakingBuy[];
  groups: MakeGroup[];
  steps: PutStep[];
  /** Stationary horizontal mounting surface extended seamlessly during installation chapters. */
  host?: MountedHost;
  /** Solid indices marked `gives_way = True` that visibly flex around obstacles during installation moves. */
  flexible?: number[];
}

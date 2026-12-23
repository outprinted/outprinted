import type { Held } from "./mesh/names";
import type { Vec3 } from "./shapes";

/** Assembly piece, explode, sitting, and overlap shapes returned by the native engine. */

export interface ExplodeMap {
  /** Explode value this mesh was rendered at. */
  value: number;
  min: number;
  max: number;
  /** Displacement per unit of explode, per body, in mesh order. */
  vectors: Vec3[];
  /** Body names in mesh order. */
  names: string[];
  /** Program's own explode value where the slider starts. */
  rest: number;
  /** Displacement per unit of explode, per solid, in build order. */
  statements: Vec3[];
}

export interface Piece {
  name: string;
  mesh: Held;
  volume: number;
  /** Solid indices in build order making up this piece (including inserts). */
  statements: number[];
  /** The supports made to hold it up as it prints (`support = True`), where they stand: they print with it and come off. */
  supports?: Held[];
  /** The blanks laid into it while it prints (`support = "blank"`), each by its name as it prints, apart, where it sits in the piece, and the height to pause at where that is not its top there. */
  blanks?: Array<{ name: string; mesh: Held; inside: Held; z?: number }>;
}

type Sits = "shares" | "touches" | "near" | "apart";

/** Pairwise piece relationships for one render, used by the sweep to compare against defaults. */
export interface Sitting {
  names: string[];
  volumes: number[];
  /** Where each piece's middle lies in the box of them all, 0 to 1 along each axis: what tells pieces of a kind apart where a setting lists them in another order. */
  places: Vec3[];
  /** Connected-component count per piece when any one_piece piece has detached inserts. */
  parts?: number[];
  pairs: Array<{ a: number; b: number; sits: Sits; shared: number; gap: number }>;
}

type Sat = { sits: Sits; shared: number; gap: number; of?: { piece: string; volume: number } };

/** Pieces whose pairwise sitting relationship changed relative to the defaults. */
export interface Otherwise {
  pieces: Array<{ piece: string; with: Array<{ other: string; was?: Sat; now: Sat; through?: string; added?: string }> }>;
  /** one_piece pieces whose colored inserts detached from the rest of the piece at this setting: in how many parts each comes, and came at the defaults (`was`), and those off it, the furthest first, by the label of the largest solid of each, or its color where it has none, and where that is, mm. */
  detached?: Array<{ piece: string; was: number; parts: number; loose: Array<{ label?: string; color?: string; at: Vec3; gap: number }> }>;
  moves: boolean;
  near: number;
  contact: number;
}

export interface Overlap {
  a: string;
  b: string;
  /** Shared volume in mm³. */
  volume: number;
  /** Approximate center of shared volume in mm. */
  at: Vec3;
  /** One of the two, or both, is a bought part drawn where it goes. */
  bought?: true;
}

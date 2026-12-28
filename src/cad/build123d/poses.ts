import type { Build } from "../../engine/build/state";
import type { Diagnostic } from "../../shared/types";
import type { RenderResult } from "../../engine/build/runner";
import { compose, IDENTITY, inverse, type Moments } from "../moves";
import type { MarkedBought } from "../print/bom/types";
import type { MotionRange } from "../shared";
import type { DeclaredMaking, Process } from "../making/types";
import type { DeclaredPhysics } from "../physics/types";
import type { DeclaredStudy } from "../study/types";
import type { DeclaredLoadCase } from "../sim/types";

/**
 * Per-solid rigid transforms (`3×4` row-major matrices in mm, indexed by solid
 * order) emitted by build123d builds for `exploded()`, `printed()`, and
 * motion keyframes so the viewport and checks reuse one build without rerunning.
 */

/** The solids a pose moves, each by its place in the build, with its move; a solid left out stays at rest. */
type Pose = Record<number, number[]>;

/** A motion of the program's, its pieces' moves kept at positions along its range. */
interface Motion extends MotionRange {
  /** Its pieces' moves at `of` + 1 values evenly from `from` to `to`, both ends among them; null from one its program threw at, which its run said as a warning. */
  positions: Array<Pose | null>;
}

export interface Poses {
  /** After `exploded()`: the far end of the explode slider. */
  exploded?: Pose;
  /** After `printed()`: the part laid out to print. */
  printed?: Pose;
  /** Where a look at a motion's value has the part: its solids are built there, every other pose is from where they are at rest. */
  moment?: Pose;
  /** Its motions, in the order the program defines them, the first outermost where two move one piece. */
  motions?: Motion[];
  /** Its motions that move no piece at this setting of its parameters (a module a layout leaves out), by name, at their lines: not played here, and no fault but where the parameter sweep finds one still at every setting (`stillIn`). */
  still?: Array<{ name: string; line: number }>;
}

/**
 * What a run says of its solids, in its order (build123d/runner.py's MADE line): the piece each
 * is of, equal numbers one piece, which its program says (`one_piece`);
 * how many at the end are bought, held aside (`bought`), and which of them
 * go in once the part is printed (`after`); and which snap over which
 * (`snaps`).
 */
export interface Made {
  pieces: number[];
  bought: number;
  /** Solid names in build order (printed first, bought last), matching viewport body indices: of a solid set in a piece of several, the piece's. */
  names?: string[];
  /** Mapping from viewport body index `h` (printed first, bought last) to STEP solid index `k = stepOrder[h]`. */
  stepOrder?: number[];
  /** The label of its own each printed solid has in a piece of several (`one_piece`), by its place, where any has one. */
  labels?: Array<string | null>;
  /** BOM names for each bought solid in build order, matching `Bought.name`. */
  boughtNames?: string[];
  /** What each bought solid is bought as, by its place in `marked`: all of a phone's solids the phone. */
  boughtOf?: number[];
  /** Those bought fitted once the part is printed (`bought = "after"`), by their places: the print never pauses for them. */
  after?: number[];
  /** How far each solid's triangles may lie from its faces, mm, by its place: each cut to its own size. */
  chords?: number[];
  /** What the program's bought parts are bought as, in its order (build123d/runner.py `bought_apart`): what the BOM lists (tree.ts markedBought). */
  marked?: MarkedBought[];
  /** Each two solids, by their places, the lower first, that its program says snap over each other (`marks(clip).snaps_over = "lid"`): what the motion check lets share space in the middle of a motion (tree.ts snapsOf). */
  snaps?: Array<[number, number]>;
  /** Groups of printed solids that move against each other in use yet print together in place (`print_in_place = True`). */
  printInPlace?: Array<{ name: string; solids: number[] }>;
  /** The supports made with the part (`support = True`), by their places: they print beside the piece they hold up and come off it. */
  supports?: number[];
  /** Its pause blanks (`support = "blank"`), by their places, each with the height its program pauses at where that is not its top (`pause_z`), as the part is laid out to print: printed apart, and laid into a piece while it prints. */
  blanks?: Array<{ solid: number; z?: number }>;
  /** Solid indices, printed or bought, marked `press_fit = True`: what each piece of them shares at rest is by design (tree.ts pressedOf). */
  pressFit?: number[];
  /** Bought solids marked `fixed = True`, by their places: they stay put whatever moves off them (behind.ts). */
  fixed?: number[];
  /** Bought solids marked `gives_way = True`, by their places: they bend, press in or are taken off as the part moves, so a motion meets nothing with them (tree.ts treeFrames). */
  givesWay?: number[];
  /** Dynamically evaluated `pauses` heights from the program's runtime scope. */
  pauses?: number[];
  /** Per-solid exact mass/inertia and explicit MuJoCo rigid bodies, joints, props, and trials. */
  physics?: DeclaredPhysics;
  /** How its printed solids are made where that is not by printing (`panel.made_by = "laser"`), by their places. */
  madeBy?: Record<number, Exclude<Process, "print" | "buy">>;
  /** What those are of, as their `material` is said, by their places. */
  madeOf?: Record<number, string>;
  /** The steps it is put together by and what to know first, as its program says them (`build_step`, `before_start`; build123d/making.py). */
  making?: DeclaredMaking;
  /** What it does as one thing about it changes (`@study`; build123d/studies.py). */
  studies?: DeclaredStudy[];
  /** Structural load cases declared via `clamp()` and `load()` for `check_load` and the simulation viewport. */
  loadCases?: DeclaredLoadCase[];
}

/** The printed solids that are no part of what is made, by their places: the supports made with it and its pause blanks. */
export const supportsIn = (made: Made): Set<number> => new Set([...(made.supports ?? []), ...(made.blanks ?? []).map((b) => b.solid)]);

/** Non-bought, non-support solid indices that are printed: drops a piece (`made.pieces[i]`) only when every solid in it is marked `made_by`. */
export function printedSolids(made: Made): number[] {
  const rested = made.pieces.length - made.bought;
  const props = supportsIn(made);
  const byPiece = new Map<number, number[]>();
  for (let i = 0; i < rested; i++) {
    if (props.has(i)) continue;
    const g = made.pieces[i]!;
    const list = byPiece.get(g);
    if (list) list.push(i);
    else byPiece.set(g, [i]);
  }
  const out: number[] = [];
  for (const solids of byPiece.values()) {
    if (!made.madeBy || !solids.every((i) => made.madeBy![i])) out.push(...solids);
  }
  return out;
}

/** The line a run says what it made on. */
const SAID = "MADE: ";

/**
 * What a run said it made, as its reader keeps it with the build (run.ts
 * `said`): its poses and its solids' pieces; and what its report says of
 * them: the motions it plays, so whoever wrote them sees which it plays and
 * how, one line each, so the status report titles each whole, and those
 * that move no piece at this setting, not played here. None where it said
 * none.
 */
export function madeSaid(stderr: string): { kept?: { poses?: Poses; made: Made }; diagnostics: Diagnostic[] } {
  const line = stderr.split("\n").find((l) => l.trim().startsWith(SAID));
  if (!line) return { diagnostics: [] };
  const { poses, ...made } = JSON.parse(line.trim().slice(SAID.length)) as Made & { poses?: Poses };
  const motions = poses?.motions ?? [];
  const still = (poses?.still ?? []).map(({ name, line }): Diagnostic => ({ code: "motions", category: "compilation", severity: "info", line, message: `${name} moves no piece at this setting, so it is not played here` }));
  return { kept: { ...(poses ? { poses } : {}), made }, diagnostics: [...motions.map((m): Diagnostic => ({ code: "motions", category: "compilation", severity: "info", message: `moves: ${rangeOf(m)}` })), ...still] };
}

/** The motions a build, or a run at a setting, moves no piece by there, by name, at their lines (`Poses.still`): what the parameter sweep holds to every setting it builds (ops.ts setting, measured). */
export const stillIn = (of: Build | Pick<RenderResult, "kept">): Array<{ name: string; line: number }> => ("read" in of ? posesOf(of) : (of.kept?.poses as Poses | undefined))?.still ?? [];

/** What a build keeps of what its run said of its solids; none where it built nothing. */
export const madeOf = (built: Build): Made | undefined => built.read.made as Made | undefined;

/** What a build keeps of its poses; none where its program has none. */
export const posesOf = (built: Build): Poses | undefined => built.read.poses as Poses | undefined;

/**
 * A build's poses as one text, of a build kept or of a run (a setting's,
 * as the sweep renders it): what the parameter sweep holds a setting to the
 * defaults by (checks/sweepJudge.ts identical), so a parameter that moves only
 * `exploded()` or a motion is not one that changes nothing.
 */
export const posesText = (of: Build | Pick<RenderResult, "kept">): string => JSON.stringify(("read" in of ? posesOf(of) : of.kept?.poses) ?? null);

/** A motion's range as a sentence says it ("doors from 0 to 80, there and back"). */
const rangeOf = (m: MotionRange): string => `${m.name} from ${m.from} to ${m.to}, ${m.loops ? "round and round" : "there and back"}`;

/** Each of a build's solids' move in a pose, in their order, `count` of them; undefined where the pose leaves it at rest. */
export const movesOf = (count: number, moved: Pose): Array<number[] | undefined> => Array.from({ length: count }, (_, i) => moved[i]);

/** How a build's solids lie to print, from where they are in it: as `printed()` lays them out, each taken back to rest first from a look's moment; undefined where they print as they are. */
export function layoutOf(poses: Poses | undefined): Pose | undefined {
  const { printed, moment } = poses ?? {};
  if (!moment) return printed;
  const back = Object.entries(moment).map(([i, move]) => [i, compose(printed?.[Number(i)] ?? IDENTITY, inverse(move))] as const);
  return { ...printed, ...Object.fromEntries(back) };
}

/** A motion as its pieces' moves at each kept position, of the build's `count` solids in their order: what the page moves them with (CAD's moves.ts movesAt), and the box weighs them at. */
export const momentsOf = (count: number, motion: Motion): Moments => motion.positions.map((m) => m && movesOf(count, m).map((x) => x ?? null));

/** A build's motion by its name; undefined where it has none of that name. */
export const motionOf = (built: Build, name: string): Motion | undefined => posesOf(built)?.motions?.find((m) => m.name === name);

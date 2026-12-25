import { memo, perProcess } from "@platform/shared/process.ts";
import { keptBeside } from "../../engine/build/kept";
import { keptOnce, madeOnce } from "../../engine/build/outputs";
import { keptRender, timeoutFrom } from "../../engine/build/runner";
import type { Build, BuildState } from "../../engine/build/state";
import type { Reading } from "../../engine/params/params";
import type { Diagnostic } from "../../shared/types";
import { refOf, withProject } from "../../store/project";
import type { ExplodeView } from "../explode";
import { pressedIn } from "../fits";
import type { Overlap } from "../pieces";
import type { SaidSolids } from "../jobs";
import { type Held, joined, moved, objects, output, placed } from "../mesh/names";
import type { Moments } from "../moves";
import { assembly, boughtOverlaps, exactMesh, fitMapMesh, overlapsAt, pieceNames } from "../ops";
import { printedAs } from "../print/group";
import { meshName } from "../read";
import type { CadPanel, CadReport, CadView, FitMapStats, MotionRange } from "../shared";
import type { MotionFrame } from "../checks/loop";
import { builtNow } from "../state";
import { layoutOf, type Made, madeOf, momentsOf, motionOf, movesOf, type Poses, posesOf, supportsIn } from "./poses";
import { marksBought, readPython } from "./program";

/**
 * Assembly decomposition, explode layout, motion frames, and hardware/print
 * views derived from build123d `.objects` builds and their cached poses.
 */

/**
 * The views of a part that are its one build seen another way, which CAD
 * shows and prints as documents beside it (`hardwareView`, `layoutView`):
 * with its bought parts drawn (`hardware`, the Hardware switch), or laid out to
 * print (`layout`, every file made to print), as its program poses it in
 * `printed()`; each kept per build on screen, and each knowing what it is.
 */
const views = keptBeside<{ hardware?: { output: string; view: BuildState }; layout?: { output: string; view: BuildState } }>("build123d");
const viewing = perProcess("build123d-viewing", () => new WeakMap<BuildState, "hardware" | "layout">());

/** The view `as` of the build on screen, made once per build: a document of the same program, files and build. */
function viewOf(s: BuildState, as: "hardware" | "layout"): BuildState | null {
  const built = builtNow(s);
  if (!built) return null;
  const kept = views(s);
  const was = kept[as];
  if (was?.output === built.output) {
    viewing.set(was.view, as);
    return was.view;
  }
  const view: BuildState = { id: s.id, code: s.code, ...(s.filesId ? { filesId: s.filesId } : {}), title: s.title, history: s.history, report: s.report, shown: built };
  viewing.set(view, as);
  kept[as] = { output: built.output, view };
  return view;
}

/**
 * What a view of the part shows of its build: its build, whether its
 * bought parts held aside are drawn with the rest (the Hardware view's),
 * where its program lays its pieces out to print (the layout's), and what
 * its run said of its pieces; none where it does not build as it stands.
 */
interface Shows {
  built: Build;
  all: boolean;
  laid?: NonNullable<Poses["exploded"]>;
  made: Made;
}

function shows(s: BuildState): Shows | null {
  const built = builtNow(s);
  const made = built && madeOf(built);
  if (!built || !made) return null;
  const as = viewing.get(s);
  const laid = as === "layout" ? layoutOf(posesOf(built)) : undefined;
  return { built, all: as === "hardware" && !!made.bought, ...(laid ? { laid } : {}), made };
}

/** The objects a view shows, as the box holds them: the part's, and its bought parts after them where it draws them. */
const objectsOf = (w: Shows) => objects(w.built.output, w.all);

/** How many solids a view shows, as its run said them: the part's, and its bought parts where it draws them (build123d/mesh.py `write_vxob` writes one object a solid, those bought last, held aside). */
const countOf = (w: Pick<Shows, "all" | "made">) => (w.all ? w.made.pieces.length : w.made.pieces.length - w.made.bought);

/** Object `i` of a view, where it stands there: laid out to print where it is the layout (`moves`, each object's, by its place). */
const outputOf = (w: Shows, i: number, moves: Array<number[] | undefined>): Held => {
  const m = moves[i];
  return m ? placed(output(w.built.output, i), m) : output(w.built.output, i);
};

/** Each object's move where a view lays the part out to print, by its place; none moved in any other view. */
const layoutMoves = (w: Shows): Array<number[] | undefined> => (w.laid ? movesOf(countOf(w), w.laid) : Array.from({ length: countOf(w) }, () => undefined));

/** The first object of each object's piece, by its place, as its program says its pieces (`made`): itself for one that is the first, and for a support, which is of no piece. */
function firstsOf(made: Made): number[] {
  const supports = supportsIn(made);
  const first = new Map<number, number>();
  return made.pieces.map((piece, i) => {
    if (supports.has(i)) return i;
    if (!first.has(piece)) first.set(piece, i);
    return first.get(piece)!;
  });
}

/** The object each of the part's first `count` objects is set in, by its place: the first of its piece; -1 for that one. */
const hostsFrom = (made: Made, count: number): number[] =>
  firstsOf(made)
    .slice(0, count)
    .map((first, i) => (first < i ? first : -1));

/** Compute the exploded assembly view, per-piece faults, and at-rest overlaps in one native `assembly` job; null for < 2 solids. */
async function treeView(s: BuildState): Promise<ExplodeView | null> {
  const w = shows(s);
  if (!w) return null;
  const { built, made } = w;
  const count = countOf(w);
  const exploded = posesOf(built)?.exploded, printed = layoutOf(posesOf(built));
  const { supports = [], blanks = [] } = made;
  // Group solids belonging to the same `one_piece` (printed or bought); printed and bought piece IDs are disjoint.
  const hosts = hostsFrom(made, count);
  const as = (pose: NonNullable<Poses["exploded"]>) => movesOf(count, pose).map((m, i) => (m ? placed(output(built.output, i), m) : output(built.output, i)));
  const beside = supports.length || blanks.length ? { supports, blanks: blanks.map((b) => b.solid), laid: supports.length && printed ? as(printed) : null } : null;
  const apart = await assembly(objectsOf(w), hosts, exploded ? movesOf(count, exploded).map((m) => m ?? null) : null, made.chords ?? null, beside, printedAs(await readPython(built.code)));
  if (!apart) return null;
  const moves = layoutMoves(w);
  const solids = Array.from({ length: count }, (_, i) => outputOf(w, i, moves));
  const { moves: far, pieces, supports: holding, blanks: filling, ...rest } = apart;
  const held = pieces.map((p, k) => {
    // A blank sits in its piece as the part is drawn, so where that piece is laid, wherever the blank itself is laid to print.
    const laid = moves[p.statements[0]!];
    const own = supports.filter((_, i) => holding[i] === k).map((i) => solids[i]!);
    const inlaid = blanks
      .filter((_, i) => filling[i] === k)
      .map(({ solid, z }) => ({ name: made.names?.[solid] ?? "pause_blank", mesh: solids[solid]!, inside: laid ? placed(output(built.output, solid), laid) : output(built.output, solid), ...(z === undefined ? {} : { z }) }));
    return { ...p, mesh: joined(p.statements.map((i) => solids[i]!)), ...(own.length ? { supports: own } : {}), ...(inlaid.length ? { blanks: inlaid } : {}) };
  });
  return { ...rest, triangles: joined(far.map((by, i) => moved(output(built.output, i), by))), solids, pieces: held };
}

/** The positions of each build's motions at the steps the motion check asks, by motion and steps (`stepsOf`). */
const stepped = new WeakMap<Build, Map<string, Promise<Moments | null>>>();

/**
 * The positions of the build on screen's motion named `motion` at `of`
 * steps from one end of its range to the other, both ends among them, where
 * its run kept other positions (24 steps, or more where a piece turns fast):
 * its program run again, ending in a line its runner plays that motion at
 * those steps by (build123d/poses.py `parse_motion_directives`), and kept by the
 * run's key as any build, so a check asked again plays nothing. Null where
 * that run played none; it throws where the machine did not finish it, as a
 * position not measured this time.
 */
function stepsOf(w: Shows, motion: string, of: number): Promise<Moments | null> {
  const { built } = w;
  const kept = stepped.get(built) ?? new Map<string, Promise<Moments | null>>();
  stepped.set(built, kept);
  const key = `${motion}@${of}`;
  const was = kept.get(key);
  if (was) return was;
  const code = `${built.code.replace(/\n*$/, "\n")}# motions in steps: ${JSON.stringify({ [motion]: of })}\n`;
  const made = withProject(refOf(built), () => keptRender(code, { format: "objects", timeoutMs: timeoutFrom(built.ms), now: true })).then(({ run }) => {
    if (run.unfinished) throw new Error(run.errors.join("\n"));
    const m = run.ok ? (run.kept?.poses as Poses | undefined)?.motions?.find((x) => x.name === motion) : undefined;
    return m ? momentsOf(countOf(w), m) : null;
  });
  kept.set(key, made);
  made.catch(() => kept.delete(key));
  return made;
}

type Motion = NonNullable<Poses["motions"]>[number];

/** Whether a motion moves `solids` alike, each the same way at each of its positions, or none of them: whatever they share as built they share all along it. */
const movedAlike = (m: Motion, solids: readonly number[]): boolean => m.positions.every((pose) => new Set(solids.map((i) => JSON.stringify(pose?.[i] ?? null))).size <= 1);

/** Whether `motion` animates only bought hardware solids and leaves every printed solid at rest. */
function isHardwareOnlyMotion(made: Made | undefined, motion: Motion): boolean {
  if (!made?.bought) return false;
  const rested = made.pieces.length - made.bought;
  let movesPrinted = false;
  let movesBought = false;
  for (const pos of motion.positions) {
    if (!pos) continue;
    for (const k of Object.keys(pos)) {
      if (Number(k) < rested) movesPrinted = true;
      else movesBought = true;
    }
  }
  return !movesPrinted && movesBought;
}

/** Summary range for a build motion, annotated with `hardwareOnly` when it moves bought parts alone. */
function rangeOfMotion(made: Made | undefined, m: Motion): MotionRange {
  const { positions: _, ...range } = m;
  return isHardwareOnlyMotion(made, m) ? { ...range, hardwareOnly: true } : range;
}

/** An exact build's motions as the page moves its solids by them: each one's range, and its moves at each kept position in the solids' order (poses.ts momentsOf); null where the build has none or the program does not build. */
export function treeMoments(s: BuildState): Array<MotionRange & { moments: Moments }> | null {
  const w = shows(s);
  const motions = w && posesOf(w.built)?.motions;
  if (!w || !motions?.length) return null;
  return motions.map((m) => ({ ...rangeOfMotion(w.made, m), moments: momentsOf(countOf(w), m) }));
}

/** Per-solid 3×4 transforms into the print layout, in build solid order; null where the part prints as it is built. */
export function treePrintedPose(s: BuildState): Array<number[] | null> | null {
  const w = shows(s);
  const printed = w && layoutOf(posesOf(w.built));
  if (!w || !printed) return null;
  return movesOf(countOf(w), printed).map((m) => m ?? null);
}

/** The motions of the build on screen, in the order its program defines them, without their positions; none where it has none. */
export function treeMotions(s: BuildState): MotionRange[] {
  const built = builtNow(s);
  const made = built && madeOf(built);
  return (built && posesOf(built)?.motions?.map((m) => rangeOfMotion(made, m))) ?? [];
}

/** A piece of a build: its name, its solids by their places, and whether it is bought, and gives way as the part moves (`gives_way = True`). */
interface PieceMade {
  name: string;
  statements: number[];
  bought?: true;
  gives?: true;
}

/** The pieces of a build, each named by its first solid's place; a support made with it is off them, and is none. */
function pieceGroups(made: Made): PieceMade[] {
  const rested = made.pieces.length - made.bought;
  const supports = supportsIn(made);
  const groups = new Map<number, PieceMade>();
  firstsOf(made).forEach((first, i) => {
    if (supports.has(i)) return;
    const entry = groups.get(first);
    if (entry) entry.statements.push(i);
    else groups.set(first, { name: String(i), statements: [i], ...(i >= rested ? { bought: true } : {}), ...(made.givesWay?.includes(i) ? { gives: true } : {}) });
  });
  return [...groups.values()];
}

/**
 * The pieces of the build on screen by name, the printed as `printed` names
 * them, the assembly's pieces pulled apart, or as one piece by its program's
 * name where there are not two; the bought by their names in the BOM.
 */
export function piecesOf(s: BuildState, printed?: ReadonlyArray<{ name: string; statements: readonly number[] }>): PieceMade[] {
  const built = builtNow(s);
  const made = built && madeOf(built);
  if (!made) return [];
  const rested = made.pieces.length - made.bought;
  const supports = supportsIn(made);
  const whole = Array.from({ length: rested }, (_, i) => i).filter((i) => !supports.has(i));
  const own = printed ?? [{ name: made.names?.[whole[0]!] ?? "the part", statements: whole }];
  const bought = pieceGroups(made).filter((p) => p.bought);
  return [...own.map(({ name, statements }) => ({ name, statements: [...statements] })), ...bought.map((p) => ({ ...p, name: made.boughtNames?.[p.statements[0]! - rested] ?? made.names?.[p.statements[0]!] ?? "a bought part" }))];
}

/**
 * Positions `is` of `of` along the motion named `motion` of the build on
 * screen, its bought parts among its pieces, weighed in one job of the box
 * (ops.ts overlapsAt): where its program puts them there, never a place
 * between two its run kept, which a piece carried round a circle cuts inside
 * of (`stepsOf`). A bought part that gives way (`gives_way`) is in nobody's
 * way, and is not weighed. What two pieces share that the motion moves alike
 * is no fault of the motion where one of them is a press fit: they share it
 * by design, at every position. Null where the build has no such motion or
 * does not build, and `error` at a position its run did not play: the motion
 * threw before that point, or put a piece at a place that is not a number, as
 * its warnings say.
 */
async function treeFrames(s: BuildState, motion: string, is: readonly number[], of: number): Promise<Array<MotionFrame | null>> {
  const shown = shows(s);
  const m = shown && motionOf(shown.built, motion);
  if (!shown || !m) return is.map(() => null);
  const w = { ...shown, all: !!shown.made.bought };
  const { built, made } = w;
  const kept = m.positions.length - 1;
  const moments = kept % of === 0 ? momentsOf(countOf(w), m) : await stepsOf(w, motion, of);
  const poses = is.map((i) => moments?.[kept % of === 0 ? (i * kept) / of : i] ?? null);
  const played = poses.filter((p) => !!p);
  const pieces = pieceGroups(made).filter((p) => !p.gives);
  const solids = Array.from({ length: countOf(w) }, (_, i) => output(built.output, i));
  const weighed = played.length ? await overlapsAt(pieces, solids, played.map((pose) => solids.map((solid, i) => (pose[i] ? placed(solid, pose[i]) : solid))), made.chords) : null;
  const pieceAt = new Map(pieces.map((p) => [p.name, p]));
  const pressed = new Set(made.pressFit ?? []);
  const fits = new Map<string, boolean>();
  const fitted = (o: Overlap): boolean => {
    const key = `${o.a} ${o.b}`;
    const both = [...pieceAt.get(o.a)!.statements, ...pieceAt.get(o.b)!.statements];
    if (!fits.has(key)) fits.set(key, both.some((i) => pressed.has(i)) && movedAlike(m, both));
    return fits.get(key)!;
  };
  const marked = (o: Overlap): Overlap => (pieceAt.get(o.a)!.bought || pieceAt.get(o.b)!.bought ? { ...o, bought: true } : o);
  const asBuilt = weighed?.built.map(marked) ?? [];
  let next = 0;
  return poses.map((pose, k) => {
    if (pose) return { overlaps: weighed!.at[next++]!.filter((o) => !fitted(o)).map(marked), built: asBuilt, limit: weighed!.limit };
    const value = m.from + ((m.to - m.from) * is[k]!) / of;
    return { overlaps: [], built: asBuilt, limit: 0, error: `${motion}(${Number(value.toFixed(3))}) was not played, as the build's warnings say` };
  });
}

/**
 * The bought parts of an exact build the print closes over, drawn where
 * they go, as the box holds them: not those fitted once it is printed
 * (`bought = "after"`), so that a print pauses for those sealed in alone.
 */
export function treeHardware(s: BuildState): Held | null {
  const w = shows(s);
  if (!w?.made.bought) return null;
  const all = { ...w, all: true };
  const moves = layoutMoves(all);
  const rested = w.made.pieces.length - w.made.bought;
  const after = new Set(w.made.after ?? []);
  const kept = Array.from({ length: w.made.bought }, (_, j) => rested + j).filter((i) => !after.has(i));
  return kept.length ? joined(kept.map((i) => outputOf(all, i, moves))) : null;
}

/** Warn when a program declares its own boolean `hardware` parameter instead of marking bought parts with `.bought`. */
export function hardwareSetting(read: Reading): Diagnostic[] {
  const p = read.params.find((x) => /^hardware$/i.test(x.name) && x.value.kind === "bool");
  if (!p) return [];
  return [{ code: "hardware-setting", category: "parameters", severity: "warning", line: p.line, message: `\`${p.name}\` is a setting of this program's own, not the viewport's Hardware switch, which draws the parts the program marks bought, and only those: mark each bought part, \`phone.bought = "after"\` for one fitted once the part is printed, \`magnet.bought = True\` for one the print closes over, keep it in the build whatever is set, and delete the setting` }];
}

/** Explode slider bounds for assemblies: assembled at 0, exploded at 100. */
const TREE_SLIDER = { min: 0, max: 100, step: 1, value: 0 };

/** Whether a build may be an assembly to pull apart: its report counts its pieces (Measures `pieces`, more than one solid), or there is no report yet to say. */
export const isAssembly = (report?: CadReport): boolean => !report || !!report.pieces;

export const treeExplode = (s: BuildState): Promise<ExplodeView | null> | null => (builtNow(s) ? treeView(s) : null);

export const treeNamed = async (s: BuildState): Promise<string | undefined> => (s.shown ? (await pieceNames(objects(s.shown.output)))[0] : undefined);

export function treeFramesAt(s: BuildState, is: readonly number[], of: number, motion: string): Promise<MotionFrame | null>[] {
  const batch = treeFrames(s, motion, is, of);
  return is.map((_, k) => batch.then((fs) => fs[k] ?? { overlaps: [], built: [], limit: 0, error: `the build has no motion named ${motion}` }));
}

export const markedBought = (kept: Readonly<Record<string, unknown>>): NonNullable<Made["marked"]> => (kept.made as Made | undefined)?.marked ?? [];

/** Each two pieces the program says snap over each other, by their first solids' places, as a motion's positions name them (`treeFrames`). */
export function snapsOf(s: BuildState): Array<[string, string]> {
  const built = builtNow(s);
  const made = built && madeOf(built);
  if (!made?.snaps) return [];
  const firsts = firstsOf(made);
  const pairs = new Map(made.snaps.map(([i, j]) => [firsts[i]!, firsts[j]!].sort((a, b) => a - b)).map(([a, b]) => [`${a} ${b}`, [String(a), String(b)] as [string, string]]));
  return [...pairs.values()].filter(([a, b]) => a !== b);
}

/** The names of those of `pieces` the program says press into a neighbor (`press_fit = True`): what such a piece shares at rest it shares by design. */
export function pressedOf(s: BuildState, pieces: ReadonlyArray<{ name: string; statements: readonly number[] }>): Set<string> {
  const built = builtNow(s);
  const marked = new Set((built && madeOf(built)?.pressFit) ?? []);
  return new Set(pieces.filter((p) => p.statements.some((i) => marked.has(i))).map((p) => p.name));
}

/** What each build's printed pieces share with its bought parts (`treeBoughtOverlaps`). */
const boughtShared = new WeakMap<Build, Promise<Overlap[]>>();

/**
 * What the printed pieces of the build on screen share with its bought parts
 * drawn where they go, at rest (ops.ts boughtOverlaps), both by name
 * (`piecesOf`). A piece marked `press_fit` presses in by design, a heat-set
 * insert or a screw that cuts its own thread, and is not weighed. Null where
 * the build has no bought part, or nothing printed.
 */
export function treeBoughtOverlaps(s: BuildState, printed?: ReadonlyArray<{ name: string; statements: readonly number[] }>): Promise<Overlap[]> | null {
  const built = builtNow(s);
  const made = built && madeOf(built);
  if (!built || !made?.bought || made.pieces.length <= made.bought) return null;
  const was = boughtShared.get(built);
  if (was) return was;
  const pressed = new Set(made.pressFit ?? []);
  const pieces = piecesOf(s, printed).filter((p) => !p.statements.some((i) => pressed.has(i)));
  const shared = boughtOverlaps(pieces, objects(built.output, true), made.chords);
  boughtShared.set(built, shared);
  shared.catch(() => boughtShared.delete(built));
  return shared;
}

export function printInPlaceOf(s: BuildState): NonNullable<Made["printInPlace"]> {
  const built = builtNow(s);
  return (built && madeOf(built)?.printInPlace) ?? [];
}

/** The part with the bought parts its program marks drawn in place (the Hardware switch); null where it marks none. */
export function hardwareView(s: BuildState): BuildState | null {
  const built = builtNow(s);
  return built && madeOf(built)?.bought ? viewOf(s, "hardware") : null;
}

/** The part as it lies to print; null where that is as it is built. */
export function layoutView(s: BuildState): BuildState | null {
  const built = builtNow(s);
  return built && layoutOf(posesOf(built)) ? viewOf(s, "layout") : null;
}

/** Whether the part's program lays it out to print, with a `printed()`. */
export function laysOut(s: BuildState): boolean {
  const built = builtNow(s);
  return !!built && !!posesOf(built)?.printed;
}

export function laidPieces(key: string, readings?: Readonly<Record<string, unknown>>): Held[] | undefined {
  const made = readings?.made as Made | undefined;
  const pose = layoutOf(readings?.poses as Poses | undefined);
  if (!made || !pose) return undefined;
  return Array.from({ length: made.pieces.length - made.bought }, (_, i) => (pose[i] ? placed(output(key, i), pose[i]) : output(key, i)));
}

export function wholePart(s: BuildState): Held | undefined {
  const w = shows(s);
  if (!w || (!w.laid && !w.all)) return undefined;
  const moves = layoutMoves(w);
  return joined(moves.map((_, i) => outputOf(w, i, moves)));
}

/** The part as it is used, the supports made with it off: undefined where it has none, so the whole of it is. */
export function barePart(s: BuildState): Held | undefined {
  const w = shows(s);
  const supports = w && supportsIn(w.made);
  if (!w || !supports?.size) return undefined;
  const moves = layoutMoves(w);
  return joined(moves.flatMap((_, i) => (supports.has(i) ? [] : [outputOf(w, i, moves)])));
}

/**
 * What a fit map of the build on screen is sent (ops.ts fitMapMesh, the
 * sheet's fitMap job): its pieces by name (`piecesOf`, its `printed` pieces
 * where it is an assembly), those `kept` alone where only they are asked
 * of, with every bought part; its objects, those held aside too; and how
 * far each lies from its faces. With them, the names of those marked
 * `press_fit` (`pressedOf`). Null without a printed piece and a bought part.
 */
export function fitOf(s: BuildState, printed?: ReadonlyArray<{ name: string; statements: readonly number[] }>, kept?: ReadonlySet<string>) {
  const built = builtNow(s);
  const made = built && madeOf(built);
  if (!built || !made?.bought || made.pieces.length <= made.bought) return null;
  const all = piecesOf(s, printed);
  const pieces = kept ? all.filter((p) => p.bought || kept.has(p.name)) : all;
  return { pieces, objects: objects(built.output, true), chords: made.chords ?? null, pressed: pressedOf(s, pieces) };
}

const fitMapCache = perProcess("cad-fit-map-mesh", () => memo<string, Promise<{ mesh: string; stats: FitMapStats } | null>>({ most: 64 }));

/** The viewport's fit map of the build on screen (`fitOf`), and its figures. */
export function treeFitMap(s: BuildState, printed?: ReadonlyArray<{ name: string; statements: readonly number[] }>): Promise<{ mesh: string; stats: FitMapStats } | null> | null {
  const fit = fitOf(s, printed);
  if (!fit) return null;
  const { key } = fit.objects;
  return fitMapCache.get(`${key}\n${JSON.stringify(fit.pieces)}`, async () => {
    const res = await fitMapMesh(fit.pieces, fit.objects, fit.chords);
    if (!res) return null;
    const mesh = meshName(`${key}-fitmap`);
    await madeOnce(mesh, async () => res.mesh);
    return { mesh, stats: pressedIn(res.stats, fit.pressed) };
  });
}

export function hardwareMesh(s: BuildState): Promise<string> | null {
  const w = shows(s);
  return w?.all ? keptOnce(meshName(`${w.built.output}-all`), () => exactMesh(objects(w.built.output, true))) : null;
}

export const hasHardwarePanel = (read: Reading): Pick<CadPanel, "hardware"> => ({ hardware: marksBought(read) });

/** What a run says of a build's printed solids, as the box measures them by: the one each is set in (`hostsFrom`), those that are no part of it, and what each is in its piece. */
export function saidSolids(readings: Readonly<Record<string, unknown>>): SaidSolids | undefined {
  const made = readings.made as Made | undefined;
  if (!made) return undefined;
  const supports = [...supportsIn(made)];
  return { hosts: hostsFrom(made, made.pieces.length - made.bought), ...(supports.length ? { supports } : {}), ...(made.labels ? { labels: made.labels } : {}) };
}

export function treeViewFields(doc: BuildState, report?: CadReport): Pick<CadView, "explode" | "motions" | "hasPrintedPose"> {
  const made = doc.shown ? madeOf(doc.shown) : undefined;
  const poses = doc.shown ? posesOf(doc.shown) : undefined;
  return {
    ...((report?.pieces ?? 0) > 1 ? { explode: TREE_SLIDER } : {}),
    ...(poses?.motions?.length ? { motions: poses.motions.map((m) => rangeOfMotion(made, m)) } : {}),
    ...(poses?.printed ? { hasPrintedPose: true } : {}),
  };
}

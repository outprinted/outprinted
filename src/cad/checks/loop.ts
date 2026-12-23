import { listed } from "@platform/shared/fmt.ts";
import { held } from "@platform/shared/process.ts";
import { aheadSignal } from "../../engine/build/ahead";
import { rendersAtOnce } from "../../engine/build/box";
import type { BuildState } from "../../engine/build/state";
import { stopSignal } from "../../engine/build/stop";
import { isAssembly, piecesOf, snapsOf, treeFramesAt, treeMotions } from "../build123d/tree";
import { describeOverlaps, explodeView } from "../explode";
import type { Overlap } from "../pieces";
import { type CadReport, FRAMES } from "../shared";
import { type CadCache, cadOf } from "../state";

/**
 * Evaluates a single mechanism motion across its frames for collisions and
 * build failures. Program-declared snap fits (`snaps_over`) are excused only
 * when the pair is clear at rest and at both ends of the motion and overlaps
 * transiently mid-stroke; press fits (`press_fit`) share at every position
 * what they share at rest, and no more.
 */

/** A position along a motion weighed in the box, its pieces by their first solids' places (tree.ts treeFrames; `piecesOf` names them). */
export interface MotionFrame {
  /** What each two pieces share there that may be a fault: of a bought part, only what the motion adds to what it shares as built (engine/cad/solids.hpp overlaps_at). */
  overlaps: Overlap[];
  /** What each two share as the part is built. */
  built: Overlap[];
  /** How much the printed pieces may share there together, mm³ (engine/cad/solids.hpp shared_limit). */
  limit: number;
  /** Why it has no pieces, where the program puts none there. */
  error?: string;
}

/** Positions `is` of `of` along `motion`, memoized per program, files, motion, and phase. */
function spinFrames(s: BuildState, is: readonly number[], of: number, motion: string): Promise<Array<MotionFrame | null>> {
  const real = (i: number) => Number.isInteger(i) && i >= 0 && i <= of;
  const cache = spinPositions(s).frames;
  const keyOf = (i: number) => `${motion}@${i / of}`;
  const idle = !!aheadSignal();
  const fresh = [...new Set(is.filter((i) => real(i) && !cache.has(keyOf(i))))];
  if (idle) {
    const built = fresh.length ? treeFramesAt(s, fresh, of, motion) : [];
    const made = new Map(fresh.map((i, k) => [i, built[k]!]));
    for (const [i, f] of made) {
      const key = keyOf(i);
      void f.then(
        (v) => {
          if (!cache.has(key)) cache.set(key, Promise.resolve(v));
        },
        () => undefined,
      );
    }
    return Promise.all(is.map((i) => (!real(i) ? Promise.resolve(null) : (cache.get(keyOf(i)) ?? made.get(i)!))));
  }
  if (fresh.length)
    treeFramesAt(s, fresh, of, motion).forEach((f, k) => {
      const key = keyOf(fresh[k]);
      cache.set(key, held(f, (mine) => cache.get(key) === mine && cache.delete(key)));
    });
  return Promise.all(is.map((i) => (real(i) ? cache.get(keyOf(i))! : Promise.resolve(null))));
}

function spinPositions(s: BuildState): NonNullable<CadCache["spin"]> {
  const files = s.filesId ?? "";
  const cache = cadOf(s);
  if (cache.spin?.code !== s.code || cache.spin.files !== files) cache.spin = { code: s.code, files, frames: new Map() };
  return cache.spin;
}

/** Two pieces, by their names, either way round. */
const pairOf = ({ a, b }: { a: string; b: string }) => [a, b].sort().join("\n");

const volumeOf = (overlaps: readonly Overlap[]) => overlaps.reduce((v, o) => v + o.volume, 0);

const hundredths = (n: number) => Math.round(n * 100) / 100;

/** Positions batched per native `overlapsAt` job so static solids and static-vs-static pairs run once across the sweep. */
const POSITIONS_PER_JOB = 25;

/** What a turn of the mechanism went wrong at, by frame. */
interface MotionFault {
  frame: number;
  kind: "broke" | "collides";
  message: string;
  /** How much volume a collision loses, mm³. */
  lost?: number;
}

export interface MotionReport {
  /** The motion it measured, by name and over its range. */
  motion: { name: string; from: number; to: number; loops: boolean };
  ok: boolean;
  frames: number;
  /** How many pieces it weighed, the printed and the bought parts. */
  pieces: { printed: number; bought: number };
  /** The bought parts the program says give way (`gives_way = True`), by name, which it did not weigh. */
  giving: string[];
  faults: MotionFault[];
  /** How many positions have parts sharing space — every one, when they sit inside each other, which is then a single fault. */
  collided: number;
  /** The position that lost the most volume, a fault before any other, how much, and the most it may lose (`limit`), nothing where a bought part is in it: how close the motion came. `t` is its share of the motion's range, `value` the motion's value there. What a snap shared where it is let (`snapped`) is not counted. */
  worst?: { frame: number; t: number; value: number; lost: number; limit: number };
  /** Each two pieces the program says snap over each other that shared space where they are let (`snapsAlong`): by name, the most they shared, mm³, and over which stretches of the motion, each its first and last value. None of those positions is a fault. */
  snapped?: Snapped[];
  ms: number;
}

interface Snapped {
  a: string;
  b: string;
  most: number;
  over: Array<[number, number]>;
}

/**
 * Move the mechanism through one motion and say where it is not a mechanism.
 *
 * Two rigid parts in one place at once share its volume, and where nothing
 * collides no two share any. That makes one number a position, what its
 * pieces share, a collision test for any moving program: gears whose teeth
 * pass through each other, a crank through its housing, an arm through the
 * steel post beside it. The printed pieces are held to a limit their faceting
 * stays under, and a bought part to nothing past what it shares as built. A
 * position that does not build is the other fault. The motion is the build's
 * named `motion`, which every caller takes from the build's own
 * (build123d/tree.ts treeMotions).
 */
export async function checkMotion(s: BuildState, opts: { timeBudgetMs?: number; frames?: number; motion: string }): Promise<MotionReport> {
  const t0 = Date.now();
  const n = opts.frames ?? FRAMES;
  const named = treeMotions(s).find((m) => m.name === opts.motion);
  if (!named) throw new Error(`the build has no motion named ${opts.motion}`);
  // Measured from one end of its range to the other, both ends among its positions unless it comes round to its start.
  const count = named.loops ? n : n + 1;
  const valueAt = (i: number) => Math.round((named.from + ((named.to - named.from) * i) / n) * 1000) / 1000;
  // A heavy part can cost seconds a frame, and a check that never returns is
  // worse than one that says how far it got: positions are taken in an order
  // that spreads them over the motion, so a check cut short still covers it.
  const budget = opts.timeBudgetMs ?? ONE_MOTION_MS;
  // Positions are started in that order, several at a time, and none after the budget is spent or the turn that asked is stopped, in batches weighed in one job each.
  const frames: At[] = [];
  const order = spread(count);
  let next = 0;
  await Promise.all(
    Array.from({ length: rendersAtOnce() }, async () => {
      while (next < order.length && Date.now() - t0 <= budget && !stopSignal()?.aborted) {
        const batch = order.slice(next, (next += POSITIONS_PER_JOB));
        // Positions whose render the machine failed throw, and are not measured this time: the check is short of them, and asks again the next.
        const made = await spinFrames(s, batch, n, named.name).catch(() => []);
        made.forEach((f, k) => f && frames.push({ ...f, at: batch[k] }));
      }
    }),
  );
  frames.sort((a, b) => a.at - b.at);
  const pieces = piecesOf(s, (isAssembly(s.report as CadReport) ? await explodeView(s) : null)?.pieces);
  const nameAt = new Map(pieces.flatMap((p) => p.statements.map((i) => [String(i), p.name] as const)));
  const byName = (o: Overlap): Overlap => ({ ...o, a: nameAt.get(o.a) ?? o.a, b: nameAt.get(o.b) ?? o.b });
  const said = (i: number) => `position ${i} of ${n} (${named.name} = ${valueAt(i)})`;

  const snaps = snapsAlong(snapsOf(s), frames, { name: named.name, n, loops: named.loops, valueAt, nameOf: (solid) => nameAt.get(solid) ?? solid });
  const built = frames.flatMap((f) => {
    if (f.error) return [];
    const overlaps = f.overlaps.filter((o) => !snaps.free.has(pairOf(o)));
    const lost = volumeOf(overlaps);
    const struck = overlaps.some((o) => o.bought);
    // Which pairs are at fault: a bought part with any other, two printed pieces past the limit.
    return [{ at: f.at, lost, limit: struck ? 0 : f.limit, over: struck || lost > f.limit, pairs: overlaps.filter((o) => o.bought || o.volume > f.limit) }];
  });
  const collided = built.filter((p) => p.over).sort((a, b) => b.lost - a.lost);
  const worst = collided[0] ?? built.reduce<(typeof built)[number] | undefined>((w, p) => (w && w.lost >= p.lost ? w : p), undefined);

  const faults: MotionFault[] = frames.flatMap((f) => (f.error ? [{ frame: f.at, kind: "broke" as const, message: `${said(f.at)}: ${f.error}` }] : []));
  if (built.length > 1 && collided.length === built.length) {
    // The same loss at every position is pieces placed inside each other: one fault, not one a frame.
    faults.push({
      frame: collided[0].at,
      kind: "collides",
      message: `at every one of the ${built.length} positions at least ${collided.at(-1)!.lost.toFixed(1)} mm³ of the part is in two places at once: two pieces share space wherever the mechanism stands (a clearance of zero or less, or a part placed inside another; a piece pressed into another by design, moving with it, is marked press_fit = True)`,
    });
  } else {
    for (const p of collided) faults.push({ frame: p.at, kind: "collides", lost: p.lost, message: `${said(p.at)}: ${p.lost.toFixed(1)} mm³ of the part is in two places at once — parts are passing through each other` });
    faults.sort((a, b) => a.frame - b.frame);
  }
  // Name colliding pieces across up to 3 distinct colliding positions, worst first, so multiple colliding pairs surface in one pass.
  const faultAt = (at: number) => faults.find((f) => f.kind === "collides" && f.frame === at) ?? faults.find((f) => f.kind === "collides")!;
  const seen = new Set<string>();
  for (const p of collided.slice(0, 3)) {
    const fresh = p.pairs.filter((o) => !seen.has(pairOf(o)));
    for (const o of fresh) seen.add(pairOf(o));
    if (fresh.length) faultAt(p.at).message += `; at ${named.name} = ${valueAt(p.at)}, ${describeOverlaps(fresh.map(byName))}`;
  }
  if (worst?.over) {
    const bought = new Set(pieces.flatMap((p) => (p.bought ? p.statements.map(String) : [])));
    const struck = [...new Set(collided.flatMap((p) => p.pairs.flatMap((o) => [o.a, o.b].filter((k) => bought.has(k)).map((k) => nameAt.get(k)!))))];
    const [are, it] = struck.length > 1 ? ["are bought parts", "them"] : ["is a bought part", "it"];
    if (struck.length) faultAt(worst.at).message += `; ${listed(struck, "and")} ${are}: make room for ${it}, or move in the motion what of ${it} turns with the piece; one that bends, presses in or is taken off first is marked gives_way = True`;
    // A snap declared that is not let off says why, with the fault.
    if (snaps.held.length) faultAt(worst.at).message += `; ${snaps.held.join("; ")}`;
  }
  const weighed = pieces.filter((p) => !p.gives);
  return {
    motion: { name: named.name, from: named.from, to: named.to, loops: named.loops },
    ok: faults.length === 0 && frames.length === count,
    frames: frames.length,
    pieces: { printed: weighed.filter((p) => !p.bought).length, bought: weighed.filter((p) => p.bought).length },
    giving: [...new Set(pieces.flatMap((p) => (p.gives ? [p.name] : [])))],
    faults,
    collided: collided.length,
    ...(worst ? { worst: { frame: worst.at, t: Math.round((worst.at / n) * 1000) / 1000, value: valueAt(worst.at), lost: hundredths(worst.lost), limit: hundredths(worst.limit) } } : {}),
    ...(snaps.snapped.length ? { snapped: snaps.snapped } : {}),
    ms: Date.now() - t0,
  };
}

type At = MotionFrame & { at: number };

/**
 * Where the snaps a program declares (build123d/tree.ts snapsOf) are let share space
 * along one motion (this module's header says why so little): two pieces
 * it says snap over each other, clear of each other at both ends of its
 * range and at rest, at a position in its middle, as far past the limit as
 * they like. None is let off where an end did not build or was not measured.
 * `free`, the pairs let off (`pairOf`), and how far each went, `snapped`;
 * `held`, each two declared that share space at an end or at rest, in words.
 */
function snapsAlong(
  declared: ReadonlyArray<[string, string]>,
  frames: readonly At[],
  m: { name: string; n: number; loops: boolean; valueAt: (i: number) => number; nameOf: (solid: string) => string },
): { free: Set<string>; snapped: Snapped[]; held: string[] } {
  const none = { free: new Set<string>(), snapped: [], held: [] };
  // Its ends (one that loops ends where it starts) and rest, a position where one is at 0, else the part as it is built.
  const restAt = Array.from({ length: m.n + 1 }, (_, i) => i).find((i) => m.valueAt(i) === 0);
  const firm = [...new Set([0, ...(m.loops ? [] : [m.n]), ...(restAt === undefined ? [] : [restAt])])].map((i) => frames.find((f) => f.at === i));
  if (!declared.length || firm.some((f) => !f || f.error)) return none;
  const free = new Set<string>();
  const snapped: Snapped[] = [];
  const held: string[] = [];
  for (const [a, b] of declared) {
    const pair = pairOf({ a, b });
    const theirs = (overlaps: readonly Overlap[]) => overlaps.filter((o) => pairOf(o) === pair);
    const shared = (overlaps: readonly Overlap[]) => volumeOf(theirs(overlaps));
    const at = firm.find((f) => shared(f!.overlaps) > 0);
    const where = at ? `at ${m.name} = ${m.valueAt(at.at)}, ${at.at === 0 || at.at === m.n ? "an end of its range" : "where the part is built"}` : shared(frames[0]!.built) > 0 ? "where the part is built" : undefined;
    const [x, y] = [m.nameOf(a), m.nameOf(b)];
    if (where) {
      held.push(`${x} and ${y} are declared to snap, but share space ${where}: a snap may share space only in the middle of a motion, its two pieces clear of each other at both ends and at rest`);
      continue;
    }
    const through = frames.filter((f) => shared(f.overlaps) > 0);
    if (!through.some((f) => theirs(f.overlaps).some((o) => o.bought) || shared(f.overlaps) > f.limit)) continue;
    free.add(pair);
    // Each stretch of positions one after another, by its first and last value.
    const runs: number[][] = [];
    for (const { at: i } of through) {
      if (runs.at(-1)?.at(-1) === i - 1) runs.at(-1)!.push(i);
      else runs.push([i]);
    }
    snapped.push({ a: x, b: y, most: hundredths(Math.max(...through.map((f) => shared(f.overlaps)))), over: runs.map((run) => [m.valueAt(run[0]), m.valueAt(run.at(-1)!)]) });
  }
  return { free, snapped, held };
}

/** What all of a check's motions share, and the most one of them takes of it, so a check answers within a client's tool timeout. */
const ALL_MOTIONS_MS = 120_000;
const ONE_MOTION_MS = 90_000;

/**
 * A program's motions measured, or the one named `only`: each from one end of
 * its range to the other, one at a time from rest. The time is shared out as
 * they go, and a position measured is kept beside the document, so a check
 * cut short, asked again, carries on from the positions it has.
 */
export async function checkMotions(s: BuildState, { frames, only }: { frames?: number; only?: string } = {}): Promise<MotionReport[]> {
  const list = treeMotions(s).filter((m) => !only || m.name === only);
  const reports: MotionReport[] = [];
  const started = Date.now();
  for (let i = 0; i < list.length; i++) {
    if (stopSignal()?.aborted) break;
    const remaining = Math.max(5_000, ALL_MOTIONS_MS - (Date.now() - started));
    const share = Math.min(ONE_MOTION_MS, Math.floor(remaining / (list.length - i)));
    reports.push(await checkMotion(s, { motion: list[i]!.name, timeBudgetMs: share, ...(frames ? { frames } : {}) }));
  }
  return reports;
}

/** How many positions a report of `n` steps measures when none is cut short: `n` + 1 for a motion, `n` for one that comes round to its start. */
export const positionsOf = (r: MotionReport, n: number): number => (r.motion.loops ? n : n + 1);

/**
 * The positions of a motion in an order that covers it as it goes: the ends,
 * then the middle, then the quarters, so a check that runs out of time has
 * looked all the way round rather than at one arc of it.
 */
export function spread(n: number): number[] {
  const out: number[] = [];
  for (let step = n; step >= 1; step = Math.floor(step / 2)) {
    for (let i = 0; i < n; i += step) if (!out.includes(i)) out.push(i);
    if (step === 1) break;
  }
  return out;
}

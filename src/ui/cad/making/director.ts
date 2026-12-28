import * as THREE from "three";
import type { MakeGroup, MakingPlan, PutMove, PutStep, ToolKind } from "../../../cad/making/types";
import { compose, IDENTITY, inverse, moved, slid } from "../../../cad/moves";
import { matrixOf } from "../matrix";
import { type Block, type Flat, laidOut, type Sight } from "./layout";

/**
 * What the Build it tab plays: a plan (cad/making/types.ts) as chapters along
 * a line of time, and the picture at any moment of it. The picture is worked
 * out from the moment alone, never from the one before it, so the line can
 * be dragged both ways and a step jumped to. Nothing here draws: the scene
 * (play.ts) puts the picture on the stage. Seconds and mm, z up, the
 * mat's middle at 0, 0 (workshop.ts).
 */

export type V3 = [number, number, number];
export type Move = readonly number[];

/** What moves as one: a copy of a piece, by its solids, with the points of it furthest out every way, in the assembled part's coordinates. */
export interface Body {
  piece: string;
  solids: readonly number[];
  points: readonly V3[];
}

/** The machine of a group, as the scene stands it on the bench: where what it makes is once made, from the work's own coordinates, and the box round the machine and round its work. */
export interface Station {
  made: Move;
  machine: Box;
  work: Box;
}

export interface Box {
  min: V3;
  max: V3;
}

/** What the camera frames and from where: the way to it from the middle of the box, turned round z and up, degrees, 0 at the front. */
export interface Shot {
  box: Box;
  /** What of the box is really there, where it is worth coming closer than its empty corners let. */
  points?: readonly V3[];
  turn: number;
  rise: number;
}

type ChapterKind = "before" | "make" | "gather" | "put";

/** One of the line's steps, as the dock counts them and the panel lists them. */
export interface Chapter {
  /** Its place among them, from 1. */
  number: number;
  kind: ChapterKind;
  title: string;
  start: number;
  end: number;
  /** Completed still moment for paused manual stepping (e.g. finished on the machine bed before liftoff). */
  settled?: number;
  /** The group it makes, or the step it puts together. */
  group?: MakeGroup;
  step?: PutStep;
}

type CueSound = "tap" | "click" | "screw" | "whirr" | "done";

/** A sound at its moment, heard where the play passes it. */
interface Cue {
  at: number;
  sound: CueSound;
  gain: number;
}

/** A body in the picture: where it is, how much of it shows, and how far it is lit white, each 0 to 1. */
interface BodyShown {
  pose: Move;
  shown: number;
  white: number;
  /** How far a tie or a strap is open, 0 closed to 1 straight (band.ts). */
  open?: number;
  /** How much of the machine's layers, drawn thicker than they are, it still shows as it comes off that. */
  layers?: number;
  /** Print-bed Z height (mm) above which a host body is cut away during a captive-insert pause step. */
  cut?: number;
}

interface Picture {
  bodies: BodyShown[];
  /** True when the chapter takes place at the stationary mounted host (desk/table/shelf) instead of the cutting mat. */
  installed?: boolean;
  /** The machine at work, how far on, and how much of it shows; `making` while what it makes is still its own to draw. */
  machine?: { group: string; done: number; shown: number; making: boolean };
  tool?: { kind: ToolKind; sizeMm?: number; pose: Move; turns: number; shown: number };
}

export interface Timeline {
  chapters: Chapter[];
  /** When the last thing is in its place: the part is built from here to the end. */
  built: number;
  end: number;
  cues: Cue[];
  /** How much larger the bench is than drawn, for a part its mat has no room for. */
  benchScale: number;
  at(t: number): Picture;
  /** What the camera frames at `t`, turning slowly; `cut` where the shot there began. Pass `snap` to take the current shot directly without blending from the previous one (e.g. after jumping straight to a chapter). */
  shotAt(t: number, snap?: boolean): { shots: Array<{ shot: Shot; share: number }>; cut: number };
  /** The chapter playing at `t`. */
  chapterAt(t: number): Chapter;
  /** The group whose machine has to stand for the picture and the shot at `t`: it is on the bench, or what it made is on its way from it. */
  machineAt(t: number): string | undefined;
  /** The group whose machine is the next to come after `t`. */
  machineAfter(t: number): string | undefined;
}

export interface Room {
  /** The mat's half-width and half-depth. */
  mat: readonly [number, number];
  /** A group's machine as it stands, asked for only where the picture needs it (`Timeline.machineAt`): building one takes a moment. */
  station(group: string): Station;
}

const clamp = (v: number, lo = 0, hi = 1): number => Math.min(hi, Math.max(lo, v));
const ease = (s: number): number => THREE.MathUtils.smoothstep(s, 0, 1);
const share = (t: number, from: number, to: number): number => clamp((t - from) / Math.max(1e-6, to - from));
const lerp = (a: number, b: number, s: number): number => a + (b - a) * s;
const scaled = (v: V3, by: number): V3 => [v[0] * by, v[1] * by, v[2] * by];
const plus = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const length = (v: V3): number => Math.hypot(...v);

/** The box round some points once moved. */
export function boxed(points: Iterable<V3>, move: Move = IDENTITY): Box {
  const min: V3 = [Infinity, Infinity, Infinity], max: V3 = [-Infinity, -Infinity, -Infinity];
  let any = false;
  for (const p of points) {
    any = true;
    const v = moved(move, p);
    for (let k = 0; k < 3; k++) {
      if (v[k]! < min[k]!) min[k] = v[k]!;
      if (v[k]! > max[k]!) max[k] = v[k]!;
    }
  }
  return any ? { min, max } : { min: [0, 0, 0], max: [0, 0, 0] };
}

const united = (...boxes: Box[]): Box => {
  const finite = boxes.filter((b) => b.min.every(Number.isFinite) && b.max.every(Number.isFinite));
  return finite.length ? boxed(finite.flatMap((b) => [b.min, b.max])) : { min: [0, 0, 0], max: [0, 0, 0] };
};
const middleOf = ({ min, max }: Box): V3 => scaled(plus(min, max), 0.5);
const grown = (b: Box, by: number): Box => ({ min: plus(b.min, [-by, -by, 0]), max: plus(b.max, [by, by, by]) });

const parted = (m: Move): THREE.Quaternion => new THREE.Quaternion().setFromRotationMatrix(matrixOf(m));

/** The move that turns by `q` and takes `about` to `to`. */
function turned(q: THREE.Quaternion, about: V3, to: V3): number[] {
  const e = new THREE.Matrix4().makeRotationFromQuaternion(q).elements;
  const r = [e[0]!, e[4]!, e[8]!, 0, e[1]!, e[5]!, e[9]!, 0, e[2]!, e[6]!, e[10]!, 0];
  const at = moved(r, about);
  return [r[0]!, r[1]!, r[2]!, to[0] - at[0], r[4]!, r[5]!, r[6]!, to[1] - at[1], r[8]!, r[9]!, r[10]!, to[2] - at[2]];
}

/** The turn about z, then the tip, that brings `up` of the part straight up: over sideways, as a hand turns a thing over. */
function upright(up: V3): Move {
  const v = new THREE.Vector3(...up).normalize();
  if (v.z > 0.9999) return IDENTITY;
  const q = v.z < -0.9999 ? new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI) : new THREE.Quaternion().setFromUnitVectors(v, new THREE.Vector3(0, 0, 1));
  return turned(q, [0, 0, 0], [0, 0, 0]);
}

/** Up over what is in the way, then across, then down: how high a thing is carried at `s` of its way, 0 to 1 of the height, and how far across it is. */
const carried = (s: number): number => ease(s / 0.32) * ease((1 - s) / 0.3);
const crossed = (s: number): number => ease((s - 0.2) / 0.55);

/** What turns over the mat, lifted by as much as it takes for none of it to go through that. */
function overMat(points: readonly V3[], pose: Move): Move {
  const low = boxed(points, pose).min[2];
  return low < 0 ? compose(slid([0, 0, -low]), pose) : pose;
}

/** A thing's way through the air from one pose to another, about its own middle `about`, over whatever stands up to `over`. */
function flown(from: Move, to: Move, about: V3, s: number, over: number): Move {
  if (s <= 0) return from;
  if (s >= 1) return to;
  const a = moved(from, about), b = moved(to, about);
  const along = crossed(s);
  const straight = lerp(a[2], b[2], along);
  const high = Math.max(over, a[2], b[2]);
  const q = parted(from).slerp(parted(to), ease((s - 0.15) / 0.65));
  return turned(q, about, [lerp(a[0], b[0], along), lerp(a[1], b[1], along), lerp(straight, high, carried(s))]);
}

/** A piece's way off its machine and onto the mat, about its own middle `about`: out by the front, which is open, to `front`, along that till it is `past` the machine's side, and only then back to where it lies, over whatever stands up to `over`. */
function takenOut(from: Move, to: Move, about: V3, s: number, [past, front]: readonly [number, number], over: number): Move {
  if (s <= 0) return from;
  if (s >= 1) return to;
  const a = moved(from, about), b = moved(to, about);
  const across = (s: number): number => lerp(a[0], b[0], ease((s - 0.38) / 0.44));
  let [clear, late] = [0.38, 0.7];
  for (let k = 0; k < 12; k++) {
    const mid = (clear + late) / 2;
    if (across(mid) < past) clear = mid;
    else late = mid;
  }
  const y = lerp(lerp(a[1], front, ease(s / 0.4)), b[1], ease((s - clear) / (0.83 - clear)));
  const z = lerp(a[2] + 12 * ease(s / 0.12), Math.max(a[2], b[2] + 30, over), ease((s - 0.3) / 0.3));
  return turned(parted(from).slerp(parted(to), ease((s - 0.4) / 0.45)), about, [across(s), y, lerp(z, b[2], ease((s - 0.81) / 0.19))]);
}

/** Seconds: how long each thing a chapter does takes. */
const T = { before: 4.6, print: 5.2, printAgain: 3.8, machineOut: 1.8, land: 1.0, takes: 2.1, turn: 0.75, fly: 0.95, press: 0.6, set: 0.35, spun: 0.8, reach: 0.4, close: 1.3, swing: 1.0, glue: 1.1, look: 2.6, tail: 3.4, least: 3 } as const;
/** And how long each tool takes to drive a thing home, once it is on it. */
const DRIVES: Record<ToolKind, number> = { "hex-key": 0.85, screwdriver: 0.85, "nut-driver": 0.85, wrench: 1.3, "soldering-iron": 1.7, press: 1.1, hammer: 1.2, cutters: 0.7, glue: T.press };

/** How long before its chapter a machine starts to show, seconds. */
const COMES = 0.35;

/** A stretch of a body's life: from `at` on, it is where `pose` says. */
interface Span {
  at: number;
  pose(t: number): Move;
}

interface Track {
  spans: Span[];
  /** When it is first seen, and seen whole. */
  seen: number;
  whole: number;
  /** When it is lit: the middle of each flash. */
  flashes: number[];
  /** How far it is open, a tie or a strap. */
  open?(t: number): number;
  /** When it leaves the machine it was made on. */
  leaves?: number;
}

/** The last of some things begun by `t`, by its place; the first where none is. */
function begun(of: readonly unknown[], start: (k: number) => number, t: number): number {
  let k = of.length - 1;
  while (k > 0 && start(k) > t) k--;
  return Math.max(0, k);
}

/** The pose a line of stretches gives at `t`. */
const poseAt = (spans: readonly Span[], t: number): Move => spans[begun(spans, (k) => spans[k]!.at, t)]!.pose(t);

/**
 * A thing on its way in. It comes through the air to the mouth of its way at
 * `into`, and goes in along that. What a tool drives or a thread draws in is
 * first set in its hole by hand, at `set`, and stands proud of it till the
 * tool is on it, at `met`; it is home at `home`.
 */
interface MoveTimed {
  move: PutMove;
  bodies: number[];
  /** A point of it that its turning leaves in place. */
  about: V3;
  /** What it goes into: a body lying by itself, or none for the assembly. */
  host?: number;
  fly: number;
  into: number;
  set: number;
  met: number;
  home: number;
  /** How far out it stands as it is set, mm. */
  proud: number;
}

/** A thing on its way in, by its bodies. */
type Going = Pick<MoveTimed, "move" | "bodies">;

/** What of a step is done from one side: what goes in there, the way that is seen to come, and where it is looked at from, degrees. */
interface Side {
  host: number | undefined;
  way: V3;
  moves: Going[];
  turn: number;
  rise: number;
}

/** Where the camera is as nothing else asks: a little round from the front, degrees. */
const FRONT = 32;
/** How fast it goes on round as a step plays, degrees a second. */
const DRIFT = 2.2;

/** The bodies' plan as chapters, and the picture at any moment of them. */
export function timelineOf(plan: MakingPlan, bodies: readonly Body[], room: Room): Timeline {
  const at = new Map<number, number>();
  bodies.forEach((b, i) => b.solids.forEach((s) => at.set(s, i)));
  const pieces = new Map(plan.pieces.map((p) => [p.id, p]));
  const processOf = (i: number) => pieces.get(bodies[i]!.piece)?.process ?? "print";
  const restOf = (i: number): Move => {
    const p = pieces.get(bodies[i]!.piece);
    const k = p?.copies.findIndex((c) => c[0] === bodies[i]!.solids[0]) ?? -1;
    return p?.rests[k] ?? IDENTITY;
  };
  const middles = bodies.map((b) => middleOf(boxed(b.points)));
  const whole = boxed(bodies.flatMap((b) => b.points));
  const center = middleOf(whole);

  // What a print closes over goes where its piece goes, unless an explicit step places it at the slicer pause.
  const stepSolids = new Set(plan.steps.flatMap((s) => s.moves.flat().flatMap((m) => m.solids)));
  const host = new Map<number, number>();
  for (const g of plan.groups) for (const l of g.lies ?? []) if (l.with !== undefined && !stepSolids.has(l.solid) && at.has(l.solid) && at.has(l.with)) host.set(at.get(l.solid)!, at.get(l.with)!);
  const fixedHostBodies = new Set(bodies.flatMap((b, i) => (pieces.get(b.piece)?.fixed ? [i] : [])));
  const free = bodies.map((_, i) => i).filter((i) => !host.has(i) && !fixedHostBodies.has(i));

  /** Which piece lying by itself each thing is put into, an insert into its lid: it goes on with that from there. */
  const riding = new Map<number, number>();
  const moving = plan.steps.map((s) =>
    s.moves.flat().map((m) => {
      const of = [...new Set(m.solids.flatMap((x) => at.get(x) ?? []))].filter((i) => !host.has(i) && !fixedHostBodies.has(i));
      const own = of.filter((i) => !riding.has(i));
      if (m.into !== undefined && at.has(m.into)) for (const i of own) riding.set(i, at.get(m.into)!);
      return { move: m, bodies: own, riders: of.filter((i) => !own.includes(i)) };
    }),
  );
  const riders = (h: number): number[] => [...riding].filter(([, v]) => v === h).flatMap(([i]) => [i, ...riders(i)]);
  const hasBenchSteps = plan.steps.some((s) => !s.installed);
  // If bench prep steps precede an installation step (e.g. C-clamp assembled on mat, then clamped onto desk),
  // keep the bench base out of `goesIn` so it stands on the mat during prep steps before sliding onto the host.
  const goesIn = new Set(
    plan.steps.flatMap((s, k) => (hasBenchSteps && s.installed ? [] : moving[k]!.flatMap((m) => m.bodies))),
  );
  /** What stands in its place on the mat from the start: what no bench step puts in. */
  const base = free.filter((i) => !goesIn.has(i));

  // How the assembly stands in each step: the side up it is worked on from, on what is in it by the end of the step, clear of the mat for what comes from below it.
  // Installed steps at a stationary mounted host stay upright at IDENTITY (matching the extended host mesh 1:1).
  const there = new Set(base);
  const stands: Move[] = [];
  const standing = (up: V3 | undefined, of: Iterable<number>, coming: ReadonlyArray<{ move: PutMove; bodies: number[] }> = []): Move => {
    const turn = upright(up ?? [0, 0, 1]);
    const points = [...of].flatMap((i) => bodies[i]!.points);
    const low = boxed(points.length ? points : [center], turn).min[2];
    const swept = coming.flatMap((m) => m.bodies.flatMap((i) => bodies[i]!.points.map((p) => plus(p, mouthOf(m.move)))));
    const under = swept.length ? boxed(swept, turn).min[2] : Infinity;
    const c = moved(turn, center);
    return compose(slid([-c[0], -c[1], -Math.min(low, under)]), turn);
  };
  const first = plan.host && !hasBenchSteps ? IDENTITY : standing(undefined, base);
  plan.steps.forEach((s, k) => {
    const mine = moving[k]!.filter((m) => m.move.into === undefined);
    const into = moving[k]!.filter((m) => m.move.into !== undefined);
    const all = [...there, ...mine.flatMap((m) => [...m.bodies, ...m.riders])];
    const last = stands.at(-1) ?? first;
    // Work on a piece lying by itself leaves the assembly as it stands; installed steps anchor cleanly at IDENTITY on the stationary host.
    stands.push(s.installed ? IDENTITY : into.length && !mine.length ? last : standing(s.up as V3 | undefined, all, mine));
    for (const i of all) there.add(i);
  });
  const finished = plan.host ? IDENTITY : standing(undefined, free);

  // The sides each step is worked on and looked at from, before anything has its place on the bench: nothing may wait in front of what is looked at.
  const sights: Sight[] = [];
  const sides: Side[][] = [];
  const inPlace = new Set(base);
  let faced = FRONT;
  plan.steps.forEach((step, k) => {
    const lying = upright((step.up as V3 | undefined) ?? [0, 0, 1]), of: Side[] = [];
    const standOf = (host: number | undefined) => (host === undefined ? stands[k]! : lying);
    for (const m of moving[k]!) {
      const host = m.move.into === undefined ? undefined : at.get(m.move.into)!;
      const way = opens(m.move, standOf(host)), last = of.at(-1);
      if (last && last.host === host && (last.way[0] * way[0] + last.way[1] * way[1] > -0.2 || Math.abs(way[2]) > 0.6)) last.moves.push(m);
      else of.push({ host, way, moves: [m], turn: 0, rise: 0 });
      if (host === undefined) for (const i of m.bodies) inPlace.add(i);
    }
    for (const [j, side] of of.entries()) {
      const { host, moves } = side, stand = standOf(host), work = host === undefined ? [...inPlace] : [host, ...riders(host)];
      const look = step.look ? turnOnly(stand, unit(step.look as V3)) : undefined, flat = look ?? side.way;
      if (Math.hypot(flat[0], flat[1]) > 0.5) {
        const from = (Math.atan2(flat[0], -flat[1]) * 180) / Math.PI;
        faced = look ? from : nearestTurn(faced, [from - 38, from + 38]);
      } else if (j === 0 && Math.abs(faced) > 60) faced = FRONT;
      side.turn = faced;
      const minRise = step.installed ? -36 : 4;
      const baseRise = look ? clamp((Math.asin(clamp(look[2], -1, 1)) * 180) / Math.PI, minRise, 80) : flat[2] > 0.6 ? into(moves, stand, work, faced) : 20;
      side.rise = step.pause ? Math.max(baseRise, 50) : baseRise;
      const { min, max } = united(...closeUps(moves, stand, work));
      sights.push({ step: k, of: host ?? { min: [min[0], min[1]], max: [max[0], max[1]] }, low: host === undefined ? min[2] : 0, turn: side.turn, rise: side.rise });
    }
    for (const m of moving[k]!) if (m.move.into === undefined) for (const i of m.riders) inPlace.add(i);
    sides.push(of);
  });

  // Where everything waits: round the room the assembly takes, what is made behind and beside it, what is bought before it.
  const stood = stands.length ? stands : [first];
  const footprint = united(
    ...stood.flatMap((a, k) => {
      const pts = [...new Set([...base, ...moving.slice(0, k + 1).flat().flatMap((m) => m.bodies)])].flatMap((i) => bodies[i]!.points);
      return pts.length ? [boxed(pts, a)] : [];
    }),
    boxed(free.flatMap((i) => bodies[i]!.points), finished),
  );
  const reach = Math.max(12, Math.min(40, length(plus(footprint.max, scaled(footprint.min, -1))) * 0.12));
  const waiting = [...goesIn].filter((i) => !host.has(i));
  const kinds = new Map<string, number[]>();
  for (const i of waiting) {
    const key = `${bodies[i]!.piece.replace(/[\s_-]+\d+$/, "")}`;
    kinds.set(key, [...(kinds.get(key) ?? []), i]);
  }
  const sizeOf = (i: number): V3 => { const b = boxed(bodies[i]!.points, restOf(i)); return plus(b.max, scaled(b.min, -1)); };
  // Until when some of a kind waits: what goes in alone, or the last of them, is off the bench before anything is looked at.
  const waitsTill = (of: number[]): number => Math.max(...moving.map((step, k) => (step.reduce((n, m) => n + (m.bodies.some((i) => of.includes(i)) ? 1 : 0), 0) > 1 ? k : step.some((m) => m.bodies.some((i) => of.includes(i))) ? k - 1 : -1)));
  const blocks = [...kinds.values()].map((of): Block => ({ sizes: of.map(sizeOf), front: processOf(of[0]!) === "buy", till: waitsTill(of) }));
  const looked = sights.map(({ of, ...s }) => ({ ...s, of: typeof of === "number" ? [...kinds.values()].findIndex((b) => b.includes(of)) : of }));
  // What goes in level comes low over the mat, and its tool behind it: nothing waits in their way.
  const clear = moving.flatMap((step, k) =>
    step.flatMap((m): Box[] => {
      if (m.move.into !== undefined) return [];
      const way = opens(m.move, stands[k]!);
      if (Math.abs(way[2]) > 0.7) return [];
      const swept = boxed(m.bodies.flatMap((i) => bodies[i]!.points.flatMap((p) => [p, plus(p, mouthOf(m.move))])), stands[k]!);
      if (!m.move.tool || m.move.tool.kind === "glue") return [swept];
      const tip = moved(stands[k]!, m.move.tool.at as V3), out = turnOnly(stands[k]!, m.move.tool.along as V3);
      const end = plus(tip, scaled(out, length(m.move.from as V3) + (m.move.tool.kind === "press" ? 120 : 75)));
      return [united(swept, grown(boxed([tip, end]), 13))];
    }).map(({ min, max }): Flat => ({ min: [min[0], min[1]], max: [max[0], max[1]] })),
  );
  const layout = laidOut(blocks, { min: [footprint.min[0] - reach, footprint.min[1] - reach], max: [footprint.max[0] + reach, footprint.max[1] + reach] }, clear, looked, room.mat);
  const homes = new Map<number, Move>();
  [...kinds.values()].forEach((of, b) => of.forEach((i, k) => homes.set(i, compose(slid([...layout.at[b]![k]!, 0]), restOf(i)))));
  for (const i of base) homes.set(i, first);
  const benchScale = Math.max(1, layout.reach[0] / room.mat[0], layout.reach[1] / room.mat[1]);

  const homeBox = (i: number) => boxed(bodies[i]!.points, homes.get(i)!);

  const chapters: Chapter[] = [];
  const cues: Cue[] = [];
  /** `follows` is what it shows from moment to moment, for a shot that goes along with what moves. */
  const shots: Array<{ at: number; over: number; shot: Shot; drift: number; follows?(t: number): Box }> = [];
  const tracks: Track[] = bodies.map(() => ({ spans: [], seen: Infinity, whole: Infinity, flashes: [] }));
  let now = 0;
  const chapter = (kind: ChapterKind, title: string, takes: number, more: Partial<Chapter> = {}): Chapter => {
    const c: Chapter = { number: chapters.length + 1, kind, title, start: now, end: now + takes, ...more };
    chapters.push(c);
    now += takes;
    return c;
  };
  const shoot = (when: number, over: number, box: Box, turn: number, rise: number, drift = DRIFT) => shots.push({ at: when, over, shot: { box, turn, rise }, drift });
  /** The finished part, as large as the stage has room for (framed on the local assembly, not the extended 1.4 m host wings). */
  const hostHeroTurn = plan.host
    ? (Math.atan2(plan.host.outward[0] * 0.82 - plan.host.outward[1] * 0.57, -(plan.host.outward[1] * 0.82 + plan.host.outward[0] * 0.57)) * 180) / Math.PI
    : FRONT - 8;
  const shootFinished = (when: number, over: number, turn: number, rise: number, drift: number) => {
    const points = [...free, ...fixedHostBodies].flatMap((i) => bodies[i]!.points.map((v) => moved(finished, v)));
    shots.push({ at: when, over, shot: { box: boxed(points), points, turn, rise }, drift });
  };
  // The finished part first, while the person reads what to know.
  const shownFinished = plan.before.length ? chapter("before", "Before you start", T.before) : undefined;
  if (shownFinished) shootFinished(0, 0, plan.host ? hostHeroTurn : FRONT - 8, plan.host ? 16 : 24, 5);

  // Each thing made: the machine at work, then its pieces off it and onto the mat.
  const machines: Array<{ group: MakeGroup; start: number; made: number; gone: number; end: number }> = [];
  const made = new Set<number>();
  const mat = united(footprint, ...waiting.map(homeBox));
  plan.groups.forEach((group, g) => {
    const own = free.filter((i) => !made.has(i) && group.makes.some((m) => m.id === bodies[i]!.piece) && (!group.lies || group.lies.some((l) => bodies[i]!.solids.includes(l.solid))));
    const landed = [...made];
    for (const i of own) made.add(i);
    const work = !group.lies ? 0 : g ? T.printAgain : T.print;
    const lieOf = (i: number) => group.lies?.find((l) => bodies[i]!.solids.includes(l.solid))?.move;
    const lying = (i: number) => boxed(bodies[i]!.points, lieOf(i));
    if (work) inTurn(own, lying);
    // Each is down by the time the next comes over it, unless there are too many to wait for; and what goes over to another's side is well on its way before that leaves.
    const swaps = (i: number, j: number) => work > 0 && (middleOf(lying(i))[0] - middleOf(lying(j))[0]) * (middleOf(homeBox(i))[0] - middleOf(homeBox(j))[0]) < 0;
    const gap = Math.min(0.2 * T.takes, 2 / Math.max(1, own.length)), after: number[] = [];
    own.forEach((i, k) => after.push(k ? Math.max(after[k - 1]! + gap, ...own.slice(0, k).map((j, n) => (swaps(i, j) ? after[n]! + 0.6 * T.takes : 0))) : 0));
    // As far back as any of it reaches while it is turned.
    const back = Math.max(...own.map((i) => middleOf(lying(i))[1] + sizeOfBox(lying(i)) / 2));
    const each = work ? T.takes : T.land;
    const lands = each + (after.at(-1) ?? 0);
    const c = chapter("make", group.title, Math.max(T.least, work + (work ? Math.max(T.machineOut, 0.35 + lands) : lands) + 0.7), { group });
    const off = c.start + work;
    if (work) {
      // Paused stepping on a fabrication chapter shows the completed piece still lying in its print/cut orientation on the machine bed.
      c.settled = off - 0.05;
      // Once the machine fades out and every piece has landed, the quiet tail no longer needs the machine built.
      const doneMachine = Math.min(c.end, off + Math.max(T.machineOut, 0.35 + lands + 0.52));
      machines.push({ group, start: c.start, made: off, gone: off + T.machineOut, end: doneMachine });
      for (let t = c.start + 0.3; t < off - 0.3; t += 0.52) cues.push({ at: t, sound: "whirr", gain: 0.5 });
      const station = () => room.station(group.id);
      // Asked for as the camera gets there, so a machine is built only once it is looked at.
      shots.push({ at: c.start, over: g || shownFinished ? 0.9 : 0, get shot() { return { box: station().machine, turn: 24, rise: 16 }; }, drift: 3 });
      shots.push({ at: c.start + work * 0.3, over: work * 0.55, get shot() { return { box: grown(station().work, 14), turn: 10, rise: 25 }; }, drift: 3 });
      cues.push({ at: off, sound: "done", gain: 0.6 });
    }
    const down = own.length ? grown(united(...own.map(homeBox), footprint), 10) : grown(mat, 10);
    if (work && own.length) {
      // Along with the pieces while they are in the air, then on where they lie.
      const corners = own.map((i) => { const { min, max } = boxed(bodies[i]!.points); return Array.from({ length: 8 }, (_, k): V3 => [k & 1 ? max[0] : min[0], k & 2 ? max[1] : min[1], k & 4 ? max[2] : min[2]]); });
      const flying = (t: number) => united(...own.map((i, k) => boxed(corners[k]!, poseAt(tracks[i]!.spans, t))));
      shots.push({ at: off + 0.15, over: 0.6, shot: { box: down, turn: FRONT, rise: 28 }, drift: 0, follows: (t) => grown(flying(t), 14) });
      shots.push({ at: off + 0.35 + each * 0.72, over: 0.28 * each + lands - each + 0.5, shot: { box: down, turn: FRONT, rise: 34 }, drift: DRIFT, follows: (t) => united(down, flying(t)) });
    } else shoot(off + (work ? 0.15 : 0), work ? 1.3 : 0, down, FRONT, 34);
    /** A piece's way off the machine: past which side of it and how far out it is turned, and how high its middle goes over what lies there, or is still coming down there, where it passes. */
    const lay = new Map([...landed, ...own].map((i) => [i, homeBox(i)]));
    const ways = own.map((i, k): (() => { turn: V3; high: number }) => {
      let way: { turn: V3; high: number } | undefined;
      const home = homes.get(i)!, lands = moved(home, middles[i]!), half = middleSpan(bodies[i]!, home);
      return () => {
        if (way) return way;
        // All of a plate as far out as gives the last of it room to be turned, so they keep off each other as they lay.
        const { made, machine } = room.station(group.id), out = moved(compose(made, lieOf(i)!), middles[i]!);
        const start: V3 = [out[0], out[1] + machine.min[1] - moved(made, [0, back, 0])[1] - 6, 0], turn: V3 = [Math.max(out[0], Math.min(lands[0], machine.max[0] + sizeOfBox(lay.get(i)!) / 2)), start[1], 0];
        const passes = (j: number) => { const b = lay.get(j)!; return crosses(b, start, turn, half + 3) || crosses(b, turn, lands, half + 3); };
        // Over what still turns as it comes down there, clear of it however both are turned; over what lies there, close.
        const lies = [...landed, ...own.slice(0, k)].filter(passes).map((j) => lay.get(j)!.max[2] + half);
        const turns = own.slice(0, k).flatMap((j, n) => (after[k]! - after[n]! < 0.6 * each && passes(j) ? [ways[n]!().high + (sizeOfBox(lay.get(j)!) + sizeOfBox(lay.get(i)!)) / 2] : []));
        return (way = { turn, high: Math.max(half, ...lies, ...turns) + 4 });
      };
    });
    own.forEach((i, k) => {
      const track = tracks[i]!;
      const lie = work ? lieOf(i) : undefined;
      const leaves = off + (work ? 0.35 : 0) + after[k]!, home = homes.get(i)!;
      track.seen = off;
      track.whole = work ? off : off + 0.35;
      const from = lie ? () => compose(room.station(group.id).made, lie) : () => compose(slid([0, 0, 90]), home);
      const to = (t: number): Move => {
        const s = share(t, leaves, leaves + each), at = from();
        if (!lie) return flown(at, home, middles[i]!, s, 0);
        const { turn, high } = ways[k]!();
        return takenOut(at, home, middles[i]!, s, [turn[0], turn[1]], high);
      };
      track.spans.push({ at: -Infinity, pose: from }, { at: leaves, pose: to }, { at: leaves + each, pose: () => home });
      if (lie) track.leaves = leaves;
      cues.push({ at: leaves + each - 0.06, sound: "tap", gain: 0.8 / Math.sqrt(own.length) });
    });
  });

  // What is bought, set down round it one after the other: framed on the bought items, with printed parts softly muted so they stay distinct.
  const bought = free.filter((i) => !made.has(i));
  let gatherSpan: { start: number; end: number; kept: Set<number> } | undefined;
  if (bought.length) {
    const gap = clamp(0.6 / bought.length, 0.015, 0.12), drop = 0.36;
    const c = chapter("gather", "Gather the other parts", Math.max(T.least - 0.4, gap * bought.length + drop + 1.5));
    gatherSpan = { start: c.start, end: c.end, kept: new Set(bought) };
    const inFront = [...bought].sort((a, b) => homeBox(b).max[2] - homeBox(a).max[2] || homeBox(a).min[0] - homeBox(b).min[0]);
    const boughtBox = united(...bought.map(homeBox));
    shoot(c.start, chapters.length > 1 ? 0.65 : 0, grown(boughtBox, Math.max(16, 0.14 * sizeOfBox(boughtBox))), FRONT - 6, 36);
    inFront.forEach((i, k) => {
      const track = tracks[i]!, home = homes.get(i)!, start = c.start + k * gap, land = start + drop;
      track.seen = start;
      track.whole = start + 0.08;
      const high = 42 + Math.min(40, homeBox(i).max[2]);
      // It falls, and gives a little as it lands.
      track.spans.push({ at: -Infinity, pose: () => compose(slid([0, 0, high]), home) }, { at: start, pose: (t) => { const s = share(t, start, land); const fall = 1 - s * s; const give = t > land ? 0.03 * Math.exp(-(t - land) * 9) * Math.abs(Math.sin((t - land) * 16)) : 0; return compose(slid([0, 0, high * (s < 1 ? fall : give)]), home); } });
      cues.push({ at: land, sound: "tap", gain: 0.9 / Math.sqrt(Math.min(9, bought.length)) });
    });
  }

  // Putting it together, a step at a time.
  /** How the assembly stands from each moment on. */
  const frames: Span[] = [{ at: -Infinity, pose: () => first }];
  const assembled = (t: number): Move => poseAt(frames, t);
  const tools: Array<{ start: number; end: number; held(t: number, share: number): Held }> = [];
  const pales: Array<{ start: number; end: number; keep: Set<number> }> = [];
  const cuts: Array<{ start: number; end: number; body: number; z: number }> = [];
  const putSpans: Array<{ start: number; end: number; active: Set<number>; installed?: boolean }> = [];
  const placed = new Set(base);
  let turnNow = FRONT;
  plan.steps.forEach((step, k) => {
    const start = now;
    const moves = moving[k]!;
    const was = stands[k - 1] ?? first, is = stands[k]!;
    const turns = !step.installed && (Math.abs(moved(was, [0, 0, 1])[2] - moved(was, [0, 0, 0])[2] - (moved(is, [0, 0, 1])[2] - moved(is, [0, 0, 0])[2])) > 0.01 || parted(was).angleTo(parted(is)) > 0.01);
    const lifts = !step.installed && !turns && Math.abs(was[11]! - is[11]!) > 0.01;
    let from = start + 0.35;
    const on = placed.size ? boxed([...placed].flatMap((i) => bodies[i]!.points)) : whole;
    let turnedPeak = 0;
    if ((turns || lifts) && placed.size) {
      const takes = turns ? T.turn : 0.45, t0 = start + 0.05;
      const size = length(plus(on.max, scaled(on.min, -1))), points = [...placed].flatMap((i) => bodies[i]!.points);
      turnedPeak = turns ? moved(was, center)[2] + size * 0.8 : 0;
      frames.push({ at: t0, pose: (t) => overMat(points, flown(was, is, center, share(t, t0, t0 + takes), turns ? moved(was, center)[2] + size * 0.3 : 0)) }, { at: t0 + takes, pose: () => is });
      if (turns) cues.push({ at: t0 + takes - 0.05, sound: "tap", gain: 1 });
      from = t0 + takes;
    } else frames.push({ at: start, pose: () => is });
    // A piece worked on by itself is turned where it lies.
    const alone = new Map<number, Move>();
    for (const h of new Set(moves.flatMap((m) => (m.move.into === undefined ? [] : [at.get(m.move.into)!])))) {
      const home = homes.get(h)!;
      const to = upright((step.up as V3 | undefined) ?? [0, 0, 1]);
      const low = boxed([h, ...riders(h)].flatMap((i) => bodies[i]!.points), to).min[2];
      const c = moved(to, middles[h]!), here = moved(home, middles[h]!);
      const next = compose(slid([here[0] - c[0], here[1] - c[1], -low]), to);
      alone.set(h, next);
      homes.set(h, next);
      const t0 = start + 0.1, over = here[2] + 30, points = [h, ...riders(h)].flatMap((i) => bodies[i]!.points);
      tracks[h]!.spans.push({ at: t0, pose: (t) => overMat(points, flown(home, next, middles[h]!, share(t, t0, t0 + T.turn), over)) });
      from = Math.max(from, t0 + T.turn);
    }

    // Each thing's way: through the air to the mouth of its way in, then in along it.
    const n = moves.length;
    const standOf = (host: number | undefined) => (host === undefined ? is : alone.get(host)!);
    const toolFor = ({ tool }: PutMove) => (tool && tool.kind !== "glue" ? tool.kind : undefined);
    const drive = (m: PutMove) => (toolFor(m) ? DRIVES[toolFor(m)!] : m.turns ? DRIVES.screwdriver : m.round ? T.close : m.aside ? 2 * T.press : T.press);
    const all = moves.reduce((sum, { move: m }) => sum + drive(m) + (toolFor(m) ? T.reach : 0), 0);
    const pace = clamp(9 / all, 0.38);
    const timed: MoveTimed[] = [];
    // One side is done with before the next is turned to, for the hand and the view.
    const views = sides[k]!.map((side) => ({ ...side, of: [] as MoveTimed[] }));
    for (const [v, { host, moves: these }] of views.entries()) for (const m of these) {
      const before = timed.at(-1), same = views[v]!.of.length > 0;
      const tool = toolFor(m.move), driven = !!tool || !!m.move.turns, takes = (step.pause ? Math.max(drive(m.move), 0.75) : drive(m.move)) * pace;
      const [set, rests] = driven ? [(tool === "wrench" ? T.spun : m.move.aside ? 2 * T.set : T.set) * pace, tool ? 0.15 * pace : 0] : [0, 0];
      // For a captive pause insert, start approaching right away so the insert is visibly hovering over / entering the open pocket as soon as the host lays flat.
      let into = step.pause && !before ? Math.max(from + 0.05, start + 0.85) : from + T.fly;
      if (before) {
        // The next is set in its hole as the tool comes over to it; what is only pushed in comes close behind the last.
        into = driven ? before.home + (tool ? T.reach * pace : 0) - set - rests : before.home + 0.05 * pace - (before.met > before.into ? 0 : takes * 0.35);
        if (!same) into = Math.max(into, before.home + 0.1 + (before.host === host ? T.swing : T.fly));
      }
      if (m.move.tool?.kind === "glue") into += T.glue;
      const met = into + set + rests, long = spanAlong(m.bodies.flatMap((i) => bodies[i]!.points), unit(m.move.from as V3)), far = length(m.move.from as V3);
      const it: MoveTimed = {
        move: m.move,
        bodies: m.bodies,
        about: (m.move.tool?.at as V3 | undefined) ?? middles[m.bodies[0]!] ?? center,
        ...(host !== undefined ? { host } : {}),
        fly: step.pause && !before ? start + 0.05 : Math.max(start + 0.05, into - T.fly),
        into,
        set: into + set,
        met,
        home: met + takes,
        proud: !driven ? 0 : Math.min(far * 0.45, m.move.turns ? drivenTurns(m.move) * PITCH : Math.min(0.8 * long, 8)),
      };
      timed.push(it);
      views[v]!.of.push(it);
    }
    const done = timed.at(-1)?.home ?? start;
    const least = step.pause ? Math.max(T.least, 4.5) : n ? T.least : T.look;
    const c = chapter("put", step.title, Math.max(least, done - start + 0.85), { step });
    if (step.pause && at.has(step.pause.host)) cuts.push({ start: c.start, end: c.end, body: at.get(step.pause.host)!, z: step.pause.z });
    const frameOf = (m: MoveTimed) => (m.host === undefined ? assembled : (t: number) => poseAt(tracks[m.host!]!.spans, t));
    // What stands on the bench as this goes on: what is in its place, or will be by the end of it, and what still waits.
    const mine = new Set(moves.flatMap((m) => m.bodies));
    // Keep only installed parts and pieces used in this step on stage during close-ups so waiting future-step parts cannot crop half-way into the viewport edge.
    const stepActive = new Set<number>([...placed, ...mine]);
    for (const m of moves) {
      for (const r of m.riders) stepActive.add(r);
      if (m.move.into !== undefined && at.has(m.move.into)) {
        const h = at.get(m.move.into)!;
        stepActive.add(h);
        for (const r of riders(h)) stepActive.add(r);
      }
    }
    for (const s of step.about) if (at.has(s)) stepActive.add(at.get(s)!);
    if (step.pause && at.has(step.pause.host)) stepActive.add(at.get(step.pause.host)!);
    for (const [s, h] of host) if (stepActive.has(h)) stepActive.add(s);
    putSpans.push({ start: c.start, end: c.end, active: stepActive, ...(step.installed ? { installed: true } : {}) });
    const standing_ = [...placed, ...moves.filter((m) => m.move.into === undefined).flatMap((m) => m.bodies)].map((i) => ({ i, box: boxed(bodies[i]!.points, is) }));
    const still = [...standing_, ...waiting.filter((i) => !placed.has(i)).map((i) => ({ i, box: homeBox(i) }))];
    for (const m of timed) {
      const frame = frameOf(m);
      // And what goes in ahead of it while it comes, at the mouth of its way.
      const ahead = timed.filter((o) => o.into < m.into && o.home > m.fly).flatMap((o) => o.bodies.map((i) => ({ i, box: boxed(bodies[i]!.points, compose(standOf(o.host), slid(mouthOf(o.move)))) })));
      for (const i of m.bodies) {
        const home = homes.get(i) ?? IDENTITY, half = middleSpan(bodies[i]!, home);
        const mouth = (t: number) => compose(frame(t), slid(mouthOf(m.move)));
        const [a, b] = [moved(home, middles[i]!), moved(compose(standOf(m.host), slid(mouthOf(m.move))), middles[i]!)];
        const over = Math.max(step.pause ? turnedPeak : 0, ...[...still, ...ahead].filter((o) => o.i !== i && riding.get(o.i) !== i && crosses(o.box, a, b, half + 3)).map((o) => o.box.max[2]));
        const track = tracks[i]!;
        if (step.installed) {
          // On installed steps the cutting mat is gone: enter cleanly along the open approach mouth instead of swooping through the tabletop.
          const approachStart = (t: number) => compose(frame(t), slid(scaled(mouthOf(m.move), 1.35)));
          track.spans.push(
            { at: c.start, pose: approachStart },
            { at: m.fly, pose: (t) => flown(approachStart(t), mouth(t), middles[i]!, share(t, m.fly, m.into), 0) },
            { at: m.into, pose: (t) => compose(frame(t), wayIn(m, t).move) },
            { at: m.home, pose: frame },
          );
        } else {
          track.spans.push(
            { at: m.fly, pose: (t) => flown(home, mouth(t), middles[i]!, share(t, m.fly, m.into), over + half + 4) },
            { at: m.into, pose: (t) => compose(frame(t), wayIn(m, t).move) },
            { at: m.home, pose: frame },
          );
        }
        if (m.move.round) track.open = (t) => OPENS * ease(share(t, m.fly + 0.15, m.into)) * (1 - ease(share(t, lerp(m.into, m.home, CLOSES), m.home)));
        track.flashes.push(m.home + 0.08);
      }
      cues.push(m.move.turns ? { at: m.met + (m.home - m.met) * 0.2, sound: "screw", gain: 1 } : { at: m.home - 0.03, sound: "click", gain: 1 });
    }
    for (const m of timed) if (m.move.tool?.kind === "glue") tools.push({ start: m.into - T.fly - 0.5, end: m.into - 0.2, held: (t, s) => gluing(m, bodies, frameOf(m)(t), s) });
    // A use of its tool for each piece it is used on, and each side of it: it never goes through one to its other side.
    const uses: MoveTimed[][] = [];
    for (const m of timed) {
      if (!toolFor(m.move)) continue;
      const last = uses.at(-1)?.at(-1);
      if (last && last.host === m.host && dotOf(last.move.tool!.along as V3, m.move.tool!.along as V3) > 0.5) uses.at(-1)!.push(m);
      else uses.push([m]);
    }
    for (const driven of uses) {
      const about = [...placed, ...mine].map((i) => bodies[i]!.points);
      const hops = driven.map((m, j) => (j ? hopOver(driven[j - 1]!, m, about) : 0));
      const use = { start: driven[0]!.met - 0.45, end: driven.at(-1)!.home + 0.45, moves: driven, hops, frame: frameOf(driven[0]!) };
      tools.push({ ...use, held: (t) => heldAt(use, t) });
    }
    if (!n && step.about.length < bodies.flatMap((b) => b.solids).length) {
      const keep = new Set(step.about.map((s) => at.get(s)!));
      pales.push({ start: c.start, end: c.end, keep });
    }
    cues.push({ at: Math.min(c.end - 0.1, done + 0.25), sound: "done", gain: 0.7 });

    // The camera: close to where the hand is, from the side it works on, with enough round it to tell where that is.
    const about = !n ? step.about.map((s) => bodies[at.get(s)!]!).flatMap((b) => b.points) : [];
    if (!n) shoot(start, 1.2, grown(boxed(about.length ? about : [...placed].flatMap((i) => bodies[i]!.points), is), 4), turnNow, 30);
    views.forEach(({ host, turn, rise, of }, j) => {
      const work = host === undefined ? [...placed, ...mine] : [host, ...riders(host)];
      const hostBodies = host === undefined ? [...placed] : [host, ...riders(host)];
      const activeBodies = of.flatMap((m) => m.bodies);
      const boxes = closeUps(of, standOf(host), work);
      const each = of.map((m, i) => ({ from: m.met, to: m.home, box: boxes[i]! }));
      const whole_ = united(...boxes), across = Math.max(...boxes.map(sizeOfBox));
      const when = j ? views[j - 1]!.of.at(-1)!.home + 0.05 : start, over = 0.5 + Math.abs(swing(turnNow, turn)) / 180;
      turnNow = turn;
      // Along with the hand from one to the next, where they lie too far apart to be seen close at once and it does not hurry.
      const gone = each.slice(1).reduce((sum, e, i) => sum + length(plus(middleOf(e.box), scaled(middleOf(each[i]!.box), -1))), 0);
      if (of.length > 2 && sizeOfBox(whole_) > 1.25 * across && gone < 0.5 * across * (each.at(-1)!.to - each[0]!.from)) {
        // It stays on each while that goes in, glides to the next, and pulls back to frame all of them together once the last seats.
        const settleAt = each.at(-1)!.to;
        const settleEnd = Math.min(c.end - 0.1, settleAt + 0.55);
        const on = (t: number): Box => {
          if (t >= settleEnd) return whole_;
          if (t > settleAt) return between(each.at(-1)!.box, whole_, ease(share(t, settleAt, settleEnd)));
          const k = begun(each, (i) => each[i]!.from, t), now = each[k]!, next = each[k + 1];
          return next ? between(now.box, next.box, share(t, now.to, next.from)) : now.box;
        };
        shots.push({ at: when, over, shot: { box: whole_, turn, rise }, drift: DRIFT, follows: (t) => {
          const seen = Array.from({ length: 11 }, (_, i) => on(t + (i - 5) * 0.06));
          return { min: scaled(seen.reduce((sum, b) => plus(sum, b.min), [0, 0, 0] as V3), 1 / seen.length), max: scaled(seen.reduce((sum, b) => plus(sum, b.max), [0, 0, 0] as V3), 1 / seen.length) };
        } });
      } else {
        // Frame the full host, destination, and active arriving pieces from entry through mid-flight and settled with one clean margin (avoiding compounding padding).
        const workBox = boxed(work.flatMap((i) => bodies[i]!.points), standOf(host));
        const dest = united(
          workBox,
          ...of.map(({ move, bodies: own }) => {
            const here = own.flatMap((i) => bodies[i]!.points);
            return united(boxed(here, standOf(host)), boxed(here, compose(standOf(host), slid(move.from as V3))), ...(move.aside ? [boxed(here, compose(standOf(host), slid(mouthOf(move))))] : []));
          }),
        );
        const hostPose = host === undefined ? assembled : (t: number) => poseAt(tracks[host]!.spans, t);
        const hostPts = hostBodies.flatMap((i) => bodies[i]!.points);
        const maxLiveSpan = 2.6 * sizeOfBox(dest);
        // Small steps (<= 6 active bodies) keep every arriving part in frame from entry; large multi-fastener steps track the currently moving / imminent bodies so the camera stays close.
        const showAllActive = activeBodies.length <= 6;
        const liveAt = (t: number): Box => {
          const ct = clamp(t, when, c.end);
          const parts: Box[] = [dest];
          if (hostPts.length) parts.push(boxed(hostPts, hostPose(ct)));
          for (const [mi, m] of of.entries()) {
            if (!showAllActive && mi > 0 && ct < m.fly - 0.8) continue;
            for (const i of m.bodies) {
              const b = boxed(bodies[i]!.points, poseAt(tracks[i]!.spans, ct));
              if (sizeOfBox(united(dest, b)) <= maxLiveSpan) parts.push(b);
            }
          }
          const u = united(...parts);
          return grown(u, Math.max(8, 0.08 * sizeOfBox(u)));
        };
        shots.push({ at: when, over, shot: { box: grown(dest, Math.max(8, 0.08 * sizeOfBox(dest))), turn, rise }, drift: DRIFT, follows: (t) => {
          const seen = Array.from({ length: 7 }, (_, i) => liveAt(t + (i - 3) * 0.06));
          return { min: scaled(seen.reduce((sum, b) => plus(sum, b.min), [0, 0, 0] as V3), 1 / seen.length), max: scaled(seen.reduce((sum, b) => plus(sum, b.max), [0, 0, 0] as V3), 1 / seen.length) };
        } });
      }
    });
    for (const m of moves) if (m.move.into === undefined) for (const i of [...m.bodies, ...m.riders]) placed.add(i);
  });

  // The finished part, stood as it is used, the view going round it.
  const built = now;
  const last = chapters.at(-1);
  if (last) {
    const was = assembled(now);
    const turns = parted(was).angleTo(parted(finished)) > 0.01;
    const t0 = now + 0.1, takes = turns ? T.turn : 0.4;
    const size = length(plus(whole.max, scaled(whole.min, -1))), points = free.flatMap((i) => bodies[i]!.points);
    if (plan.steps.length && !plan.host) frames.push({ at: t0, pose: (t) => overMat(points, flown(was, finished, center, share(t, t0, t0 + takes), turns ? moved(was, center)[2] + size * 0.3 : 0)) });
    shootFinished(built, 1.4, plan.host ? hostHeroTurn : FRONT - 4, plan.host ? 16 : 26, 9);
    last.end = now = built + T.tail;
  }

  // What rides another goes where it goes, from the start or from when it was put into it; what stands in its place goes as the assembly does.
  for (const i of base) tracks[i]!.spans.push({ at: chapters.find((c) => c.kind === "put")?.start ?? Infinity, pose: assembled });
  for (const [i, h] of host) Object.assign(tracks[i]!, { spans: [{ at: -Infinity, pose: (t: number) => poseAt(tracks[h]!.spans, t) }], seen: tracks[h]!.seen, whole: tracks[h]!.whole });

  const intro = shownFinished ? { start: shownFinished.end - 0.7, end: shownFinished.end } : undefined;
  const pulse = (t: number, middle: number) => Math.exp(-(((t - middle) / 0.17) ** 2));
  const firstInstalledStart = plan.host ? putSpans.find((p) => p.installed)?.start : undefined;
  if (firstInstalledStart !== undefined) {
    // Paused manual stepping to the bench chapter immediately before installation lands before its 0.25 s exit fade
    // so gathered parts stay at 100% opacity on the mat while continuous playback still clears them before the host appears.
    const prevBench = chapters.find((ch) => Math.abs(ch.end - firstInstalledStart) < 1e-3);
    if (prevBench && prevBench.settled === undefined) {
      prevBench.settled = Math.max(prevBench.start + 0.1, prevBench.end - 0.35);
    }
  }

  return {
    chapters,
    built,
    end: now,
    cues: cues.sort((a, b) => a.at - b.at),
    benchScale,
    chapterAt: (t) => chapters[begun(chapters, (k) => chapters[k]!.start, t)]!,
    machineAt: (t) => machines.filter((m) => t >= m.start - COMES && t < m.end).at(-1)?.group.id,
    machineAfter: (t) => machines.find((m) => t < m.start - COMES)?.group.id,
    at(t) {
      const before = intro && t < intro.end;
      const pale = pales.find((p) => t >= p.start && t < p.end);
      const paling = pale ? ease(share(t, pale.start + 0.15, pale.start + 0.6)) * (1 - ease(share(t, pale.end - 0.35, pale.end))) : 0;
      const gatherFade =
        gatherSpan && t >= gatherSpan.start && t < Math.min(built, gatherSpan.end + 0.35)
          ? ease(share(t, gatherSpan.start, gatherSpan.start + 0.35)) * (t < gatherSpan.end ? 1 : 1 - ease(share(t, gatherSpan.end, gatherSpan.end + 0.35)))
          : 0;
      const cut = cuts.find((u) => t >= u.start && t < u.end);
      const putIdx = putSpans.findIndex((p) => t >= p.start && t < p.end);
      const putSpan = putIdx >= 0 ? putSpans[putIdx] : undefined;
      const prevPut = putIdx > 0 ? putSpans[putIdx - 1] : undefined;
      const isInstalledNow = !!(plan.host && (before || putSpan?.installed || t >= built));
      // Before switching from the cutting mat to the stationary host, fade bench-laid pieces cleanly out so none linger inside the tabletop.
      const benchExitFade =
        !isInstalledNow && firstInstalledStart !== undefined && t >= firstInstalledStart - 0.25 && t < firstInstalledStart
          ? 1 - ease(share(t, firstInstalledStart - 0.25, firstInstalledStart))
          : 1;
      const picture: Picture = {
        ...(isInstalledNow ? { installed: true } : {}),
        bodies: tracks.map((track, i) => {
          // Stationary mounted host cutaways are rendered seamlessly by the extended host visual, never as floating chunks.
          if (fixedHostBodies.has(i)) return { pose: finished, shown: 0, white: 0 };
          if (before) return { pose: finished, shown: 1 - ease(share(t, intro.start, intro.end)), white: 0 };
          // Not there yet: where it would be is not asked, as that may be on a machine nobody has looked at.
          if (t < track.seen) return { pose: finished, shown: 0, white: 0 };
          const lit = Math.max(0, ...track.flashes.map((f) => pulse(t, f)));
          const muted = gatherFade && !gatherSpan!.kept.has(i) ? 1 - 0.72 * gatherFade : 1;
          let stepVis = benchExitFade;
          if (putSpan) {
            const inNow = putSpan.active.has(i);
            const enteredInstalled = !!(putSpan.installed && !prevPut?.installed);
            const wasIn = enteredInstalled ? false : prevPut ? prevPut.active.has(i) : true;
            if (!inNow) stepVis = wasIn ? 1 - ease(share(t, putSpan.start, putSpan.start + 0.25)) : 0;
            else if (!wasIn) stepVis = ease(share(t, putSpan.start, putSpan.start + 0.25));
          }
          const cutaway = cut && cut.body === i ? cut.z : undefined;
          const baseShown = (t >= track.whole ? 1 : ease(share(t, track.seen, track.whole))) * (pale && !pale.keep.has(i) ? 1 - GHOST * paling : 1) * muted * stepVis;
          return {
            pose: poseAt(track.spans, t),
            shown: cutaway !== undefined ? baseShown * 0.76 : baseShown,
            white: lit * LIT,
            ...(track.open ? { open: track.open(t) } : {}),
            ...(track.leaves !== undefined && t < track.leaves + 1 ? { layers: 1 - ease(share(t, track.leaves, track.leaves + 1)) } : {}),
            ...(cutaway !== undefined ? { cut: cutaway } : {}),
          };
        }),
      };
      const machine = machines.find((m) => t >= m.start - COMES && t < m.gone);
      if (machine) picture.machine = { group: machine.group.id, done: share(t, machine.start + 0.35, machine.made - 0.1), shown: Math.min(ease(share(t, machine.start - COMES, machine.start + 0.2)), 1 - ease(share(t, lerp(machine.made, machine.gone, 0.5), machine.gone))), making: t < machine.made };
      const use = tools.find((u) => t >= u.start && t < u.end);
      if (use) picture.tool = { ...use.held(t, share(t, use.start, use.end)), shown: Math.min(ease(share(t, use.start, use.start + 0.25)), 1 - ease(share(t, use.end - 0.25, use.end))) };
      return picture;
    },
    shotAt(t, snap = false) {
      const k = begun(shots, (i) => shots[i]!.at, t);
      if (snap && shots[k]) {
        const s = shots[k]!;
        return { shots: [{ shot: { ...s.shot, box: s.follows?.(t) ?? s.shot.box, turn: s.shot.turn + s.drift * (t - s.at), rise: s.shot.rise }, share: 1 }], cut: s.at };
      }
      const out: Array<{ shot: Shot; share: number }> = [];
      let left = 1;
      for (let i = k; i >= 0 && left > 1e-3; i--) {
        const s = shots[i]!;
        const own = i === 0 ? 1 : ease(share(t, s.at, s.at + s.over));
        out.push({ shot: { ...s.shot, box: s.follows?.(t) ?? s.shot.box, turn: s.shot.turn + s.drift * (t - s.at), rise: s.shot.rise }, share: left * own });
        left *= 1 - own;
      }
      return { shots: out, cut: shots[k]?.at ?? 0 };
    },
  };

  /** What a view takes in of each thing as it goes in: its full approach path and enough of the `work` round it so neither the moving piece nor its target crops off-screen. */
  function closeUps(of: readonly Going[], frame: Move, work: readonly number[]): Box[] {
    const all = boxed(work.flatMap((i) => bodies[i]!.points), frame), size = sizeOfBox(all);
    return of.map(({ move, bodies: own }) => {
      const here = own.flatMap((i) => bodies[i]!.points);
      const box = united(boxed(here, frame), boxed(here, compose(frame, slid(move.from as V3))), ...(move.aside ? [boxed(here, compose(frame, slid(mouthOf(move))))] : []));
      const near = nearTo(box, Math.max(1.8 * sizeOfBox(box), 0.72 * size), all);
      return grown(near, Math.max(6, 0.08 * sizeOfBox(near)));
    });
  }

  /** How high to look from to see to the bottom of what some things go down into, a box with its lid off, past its near wall; degrees. */
  function into(of: readonly Going[], frame: Move, round: readonly number[], turn: number): number {
    const a = (turn * Math.PI) / 180, toEye = [Math.sin(a), -Math.cos(a)] as const;
    const going = new Set(of.filter((m) => opens(m.move, frame)[2] > 0.6).flatMap((m) => m.bodies)), walls = round.filter((i) => !going.has(i)).map((i) => boxed(bodies[i]!.points, frame));
    const steep = [...going].flatMap((i) => {
      const { min, max } = boxed(bodies[i]!.points, frame), c = middleOf({ min, max });
      return walls.filter((w) => w.max[2] > max[2] && [0, 1].every((k) => w.min[k]! < min[k]! && w.max[k]! > max[k]!)).map((w) => {
        const run = Math.min(...[0, 1].map((k) => (Math.abs(toEye[k]!) < 1e-6 ? Infinity : ((toEye[k]! > 0 ? w.max[k]! : w.min[k]!) - c[k]!) / toEye[k]!)));
        return (Math.atan2(w.max[2] - max[2], run) * 180) / Math.PI;
      });
    });
    return clamp(Math.max(0, ...steep) + 10, 34, 66);
  }

  /** How far below its middle a body reaches, as it waits. */
  function middleSpan(b: Body, home: Move): number {
    const box = boxed(b.points, home);
    return Math.max(box.max[0] - box.min[0], box.max[1] - box.min[1], box.max[2] - box.min[2]) / 2;
  }
}

const unit = (v: V3): V3 => scaled(v, 1 / (length(v) || 1));

/** A direction turned as a move turns it. */
const turnOnly = (m: Move, v: V3): V3 => plus(moved(m, v), scaled(moved(m, [0, 0, 0]), -1));

const dotOf = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sizeOfBox = ({ min, max }: Box): number => length(plus(max, scaled(min, -1)));

/** How long some points are along `way`. */
function spanAlong(points: readonly V3[], way: V3): number {
  const far = points.map((p) => dotOf(p, way));
  return Math.max(...far) - Math.min(...far);
}

/** What a view of `box` takes in of the whole it is part of: `size` across round its middle, and nothing where there is nothing. */
function nearTo(box: Box, size: number, whole: Box): Box {
  const middle = middleOf(box);
  return { min: middle.map((v, k) => Math.min(box.min[k]!, Math.max(whole.min[k]!, v - size / 2))) as V3, max: middle.map((v, k) => Math.max(box.max[k]!, Math.min(whole.max[k]!, v + size / 2))) as V3 };
}

/** A box on its way from one to another, `s` of it. */
const between = (a: Box, b: Box, s: number): Box => ({ min: plus(scaled(a.min, 1 - s), scaled(b.min, s)), max: plus(scaled(a.max, 1 - s), scaled(b.max, s)) });

/** Whether the straight way across the bench from one point to another comes within `by` of a box, seen from above. */
function crosses({ min, max }: Box, a: V3, b: V3, by: number): boolean {
  let [from, to] = [0, 1];
  for (const k of [0, 1]) {
    const [lo, hi, d] = [min[k]! - by, max[k]! + by, b[k]! - a[k]!];
    if (Math.abs(d) < 1e-6) {
      if (a[k]! < lo || a[k]! > hi) return false;
      continue;
    }
    const ends = [(lo - a[k]!) / d, (hi - a[k]!) / d];
    from = Math.max(from, Math.min(...ends));
    to = Math.min(to, Math.max(...ends));
  }
  return from <= to;
}

/** Puts what lies on a plate in the order it is taken off by the front and to the right: never through what is still in front of it, and what is nearest to where it goes first. */
function inTurn(of: number[], lying: (i: number) => Box): void {
  const boxes = new Map(of.map((i) => [i, lying(i)])), left = new Set(of);
  const before = (a: Box, b: Box) => a.min[0] < b.max[0] && b.min[0] < a.max[0] && middleOf(a)[1] < middleOf(b)[1];
  of.splice(0, of.length, ...of.map(() => {
    const free = [...left].filter((i) => ![...left].some((j) => j !== i && before(boxes.get(j)!, boxes.get(i)!)));
    const next = (free.length ? free : [...left]).reduce((a, b) => (boxes.get(b)!.max[0] > boxes.get(a)!.max[0] ? b : a));
    left.delete(next);
    return next;
  }));
}

/** How far a tool is lifted from one thing it drives on its way to the next, so it goes over what stands between them, mm. */
function hopOver(from: MoveTimed, to: MoveTimed, about: ReadonlyArray<readonly V3[]>): number {
  const up = upright(to.move.tool!.along as V3), [a, b] = [moved(up, from.move.tool!.at as V3), moved(up, to.move.tool!.at as V3)];
  const top = Math.max(-Infinity, ...about.map((points) => boxed(points, up)).filter((box) => crosses(box, a, b, 3)).map((box) => box.max[2]));
  return clamp(top - Math.max(a[2], b[2]) + 6, 8 + to.proud, 90);
}

/** How far a way to look is turned from another, degrees, the short way round. */
const swing = (from: number, to: number): number => ((((to - from + 180) % 360) + 360) % 360) - 180;

/** Of two ways to look, degrees, the one with less of a swing from `now` and less from the front. */
function nearestTurn(now: number, of: readonly number[]): number {
  return of.map((d) => swing(0, d)).sort((a, b) => Math.abs(swing(now, a)) + Math.abs(a) * 0.6 - Math.abs(swing(now, b)) - Math.abs(b) * 0.6)[0]!;
}

/** How white what has just been put in goes for a moment: enough to catch the eye on black, and never a thing of plaster. */
const LIT = 0.14;
/** How far everything else is seen through while a step is about one thing already in its place, which may be inside it. */
const GHOST = 0.8;
/** How many knocks drive a thing home. */
const KNOCKS = 3;
/** How far a screw goes in as it turns once, mm, as drawn. */
const PITCH = 1.3;
/** How far round a wrench goes at a swing, from one flat of a nut to the next, of a whole turn. */
export const FLAT = 1 / 6;
/** How many times it swings to pull a thing tight; the fingers have spun it on that far. */
const SWINGS = 3;
/** What is left of a thing's turns for its tool. */
const drivenTurns = (move: PutMove): number => (move.tool?.kind === "wrench" ? SWINGS * FLAT : move.turns!);

/** Where a wrench is, `swings` into its work: how far round it has pulled what it turns, and how far it is on its way back over the nut to the flat it takes next, 0 to 1. */
export function swungBy(swings: number): { turned: number; back: number } {
  const [done, s] = [Math.floor(swings), swings % 1];
  return { turned: (done + ease(s / 0.6)) * FLAT, back: ease((s - 0.6) / 0.4) };
}

/** How long an iron rests on an insert before that sinks, of the time it is on it. */
const HEATS = 0.3;
/** How far a tie is opened to go over what it holds, and how much of its way in it is on by before it closes. */
const [OPENS, CLOSES] = [0.5, 0.5];

/** Where a thing's way in begins, against its place. */
const mouthOf = ({ from, aside }: PutMove): V3 => (aside ? plus(from as V3, aside as V3) : (from as V3));

/** The way a thing's way in opens to as the work stands: along it, or to the side it comes from first where that is more from above. */
function opens({ from, aside }: PutMove, stand: Move): V3 {
  const ways = [from, ...(aside ? [aside] : [])].map((w) => turnOnly(stand, unit(w as V3)));
  return ways.reduce((a, b) => (b[2] > a[2] + 0.3 ? b : a));
}

/** Where a thing is on its way in at `t`, against its place: along its way, and turning where it is screwed. `on` is how far its tool has come with it: turns, knocks or strokes. */
function wayIn({ move, about, into, set, met, home, proud }: MoveTimed, t: number): { move: Move; on: number } {
  const from = move.from as V3, far = length(from), s = share(t, into, home);
  const out = (left: number): Move => slid(scaled(from, left / far));
  // In from beside first, then onto its place.
  const along = move.aside ? lerp(into, met === into ? home : set, 0.55) : into, beside = share(t, into, along);
  if (move.aside && beside < 1) return { move: slid(plus(from, scaled(move.aside as V3, 1 - ease(beside)))), on: 0 };
  if (move.aside && met === into) return { move: out(far * (1 - ease(share(s, 0.55, 1)))), on: 0 };
  if (move.round) return { move: out(far * (1 - ease(s / CLOSES))), on: 0 };
  if (met === into) return { move: out(far * (1 - ease(s))), on: 0 };
  const p = share(t, met, home);
  if (move.turns) {
    // It goes in as it turns, a thread's pitch each time round, by hand till its tool is on it.
    const all = drivenTurns(move), wrench = move.tool?.kind === "wrench";
    const on = wrench ? SWINGS * p : all * ease(p);
    const left = t < met ? lerp(far, proud, ease(share(t, along, set))) : proud * (1 - (wrench ? swungBy(on).turned : on) / all);
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(...unit(from)), 2 * Math.PI * Math.min(move.turns, (left / proud) * all));
    return { move: turned(q, about, plus(about, scaled(from, left / far))), on };
  }
  if (t < met) return { move: out(lerp(far, proud, ease(share(t, along, set)))), on: 0 };
  const knock = p * KNOCKS;
  switch (move.tool!.kind) {
    case "soldering-iron":
      return { move: out(proud * (1 - ease(share(p, HEATS, 1)))), on: 0 };
    case "hammer":
      // Struck home a third at a time, and lifted between.
      return { move: out(proud * (1 - Math.min(1, (Math.floor(knock) + ease((knock % 1) * 4)) / KNOCKS))), on: Math.floor(knock) + share(knock % 1, 0.3, 1) };
    default:
      return { move: out(proud * (1 - ease(p))), on: ease(p) };
  }
}

/** A tool as it is held, but for how much of it shows. */
type Held = Omit<NonNullable<Picture["tool"]>, "shown">;

/** The glue, `s` of the way through its use: down onto the joint, along it, and up out of the way of what comes to stand there. */
function gluing({ move, bodies: of }: MoveTimed, bodies: readonly Body[], frame: Move, s: number): Held {
  const { at, along: up } = move.tool!, along = up as V3;
  const { min, max } = boxed(of.flatMap((i) => bodies[i]!.points));
  // Along the joint's longer way, two thirds of it: its ends are rounded as often as not.
  const [axis] = [0, 1, 2].filter((k) => Math.abs(along[k]!) < 0.7).sort((a, b) => max[b]! - min[b]! - (max[a]! - min[a]!));
  const run = (max[axis!]! - min[axis!]!) * 0.66 * (ease(share(s, 0.2, 0.72)) - 0.5);
  const lifted = 22 * (1 - ease(share(s, 0, 0.2))) + 60 * ease(share(s, 0.72, 1));
  const tip = plus(at as V3, scaled(along, lifted + 0.5)).map((v, k) => (k === axis ? v + run : v)) as V3;
  const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), new THREE.Vector3(...along));
  return { kind: "glue", pose: compose(frame, turned(q, [0, 0, 0], tip)), turns: 3 * share(s, 0.2, 0.72) };
}

/** Where the tool is at `t`: down onto the first thing it drives, with that till it is home, over to the next, and away after the last. */
function heldAt({ start, end, moves, hops, frame }: { start: number; end: number; moves: MoveTimed[]; hops: number[]; frame(t: number): Move }, t: number): Held {
  // The one it is on, or on its way to.
  const k = Math.max(0, Math.min(moves.length - 1, moves.filter((m) => t > m.home).length));
  const now = moves[k]!, was = moves[k - 1];
  const tipOf = (m: MoveTimed, when: number): V3 => plus(m.move.tool!.at as V3, plus(moved(wayIn(m, when).move, m.about), scaled(m.about, -1)));
  const alongOf = (m: MoveTimed) => m.move.tool!.along as V3;
  const goes = was && t < now.met ? share(t, was.home, now.met) : 1;
  let tip = tipOf(now, Math.max(t, now.met)), along = alongOf(now);
  if (goes < 1) {
    const [a, over] = [tipOf(was!, was!.home), crossed(goes)];
    along = unit(plus(scaled(alongOf(was!), 1 - over + 1e-4), scaled(along, over)));
    tip = plus(plus(scaled(a, 1 - over), scaled(tip, over)), scaled(along, hops[k]! * carried(goes)));
  } else tip = plus(tip, scaled(along, 60 * (t < now.met ? 1 - ease(share(t, start, now.met)) : ease(share(t, now.home, end)))));
  const { kind, sizeMm } = now.move.tool!;
  // Its handle, the press's neck, goes up where the tool lies level, clear of the mat and what waits on it, and else out from the middle of the work.
  const up = turnOnly(inverse(frame(t)), [0, 0, 1]);
  const middle = scaled(moves.reduce((sum, m) => plus(sum, m.move.tool!.at as V3), [0, 0, 0] as V3), 1 / moves.length);
  const handleOf = (m: MoveTimed): V3 => {
    const on = m.move.tool!.along as V3;
    const across = (v: V3): V3 => plus(v, scaled(on, -(v[0] * on[0] + v[1] * on[1] + v[2] * on[2])));
    const [level, out] = [across(up), across(plus(m.move.tool!.at as V3, scaled(middle, -1)))];
    return unit(length(level) > 0.35 ? level : length(out) > 1 ? out : across(Math.abs(on[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]));
  };
  const to = crossed(goes);
  const side = new THREE.Vector3(...(goes < 1 ? plus(scaled(handleOf(was!), 1 - to + 1e-4), scaled(handleOf(now), to)) : handleOf(now)));
  const z = new THREE.Vector3(...along);
  side.addScaledVector(z, -side.dot(z)).normalize();
  const other = new THREE.Vector3().crossVectors(z, side);
  const q = new THREE.Quaternion().setFromRotationMatrix(kind === "press" ? new THREE.Matrix4().makeBasis(other.negate(), side, z) : new THREE.Matrix4().makeBasis(side, other, z));
  // What strokes, a press's lever, goes back as it is lifted off.
  const lifts = goes < 1 ? goes : ease(share(t, now.home, end));
  const turns = t >= now.met && t <= now.home ? wayIn(now, t).on : kind === "press" && (goes < 1 || t > now.home) ? 1 + lifts : 0;
  return { kind, ...(sizeMm ? { sizeMm } : {}), pose: compose(frame(t), turned(q, [0, 0, 0], tip)), turns };
}

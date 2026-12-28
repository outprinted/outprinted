import type { MountedHost } from "../host";
import { ANY_DRIVER, inferTools, type ToolNeed } from "../print/bom/tools";
import type { Bought, PartSpecs } from "../print/bom/types";
import type { Vec3 } from "../shapes";
import { isStraight, STRAIGHT_TOOLS, usualSize } from "./held";
import { kindOf, listed } from "./names";
import { asideFrom, beside, blocked, boxOf, CLEAR, dot, gapSquared, heldClear, holds, keptFromTurning, type Loop, loopOf, offAndAside, roomAlong, roomFor, scaled, setsOf, type Shade, shadeOf, shut, type Solid, spanOf, standoff, stiffOf, STRAIGHT, unit, type WayIn, wayIn, waysOf } from "./shape";
import type { DeclaredMaking, PutMove, ToolKind } from "./types";

/**
 * How a part goes together, worked out from its pieces: the one place its
 * steps come from, for the Build it tab (plan.ts) and the assembly guide
 * (print/assembly/guide.ts). What the program says (`build_step`) comes in
 * its own order and words; the rest is ordered here, and every part gets the
 * way it goes in by from the solids themselves (shape.ts).
 */

/** One thing that goes in as it is: a copy of a piece or of a bought part, or the pieces that print together in place. */
export interface Unit {
  name: string;
  kind: "printed" | "bought";
  /** The pieces it is, by `PartEntry.id`. */
  ids: string[];
  solids: number[];
  specs?: PartSpecs;
  pressFit?: boolean;
  /** It is cut, milled, molded or made by hand, and no printer leaves anything on it. */
  unprinted?: true;
}

/** A step worked out. Its units go in one after the other, a move each; one with no moves is of what is done to them where they are. */
interface Step {
  title: string;
  body: string;
  units: Unit[];
  /** What they go onto, standing from the start: said once, by the first step that adds to it. */
  onto?: Unit[];
  moves: PutMove[];
  tool?: ToolKind;
  /** The bought parts of it driven by the tool they ask for: none where the program has them driven by another, nor a nut its pocket keeps from turning. */
  driven: Unit[];
  look?: Vec3;
  up?: Vec3;
  installed?: true;
}

export interface Assembly {
  /** What stands on the bench as putting it together starts, one for each thing that stands apart from the rest; none where the first step's own part does. */
  bases: Unit[];
  steps: Step[];
  /** Every unit, in the order a list of them reads: the bases, the other printed ones, then what is bought, what goes in first first. */
  units: Unit[];
}

export interface AssemblyOf {
  units: Unit[];
  solids: readonly Solid[];
  /** How far the program pulls each solid apart (`exploded()`), by its place. */
  apart?: Record<number, Vec3>;
  declared?: DeclaredMaking["steps"];
  /** Sealed-in bought solids explicitly placed by a declared pause step: their enclosing printed host and its print-bed +Z direction in assembled coordinates. */
  captive?: ReadonlyMap<number, { host: number; up: Vec3 }>;
  /** Solids marked flexible (`gives_way = True`) that deform out of the way during insertion/removal. */
  flexible?: ReadonlySet<number>;
  /** Solids belonging to a stationary mounted host (desk/table/shelf) that never moves or flips. */
  fixedHosts?: ReadonlySet<number>;
  /** Stationary horizontal host metadata (used to prevent vertical drops through the extended tabletop and frame under-desk views). */
  host?: MountedHost;
}

/** A bought part as it goes in: ahead of the parts it is under being joined (`prep`), then by `rank`. */
interface Fitting {
  prep: boolean;
  rank: number;
  verb: string;
  note: string;
  /** Turned in along its own axis. */
  screwed?: true;
  /** Goes in along its own axis and no other way. */
  axial?: true;
  /** Holds what is there already, so it goes in right after that and ahead of what would cover it; the lower first, of those that hold one thing. */
  fastens?: number;
  /** Goes round what it holds, open, and closes there: a tie, a strap. */
  wraps?: true;
}

/** The way a unit goes in: the direction it leaves by, out of the part, and how much of it is shut; `off` its place and then `aside`, where it cannot go on that way. */
interface Way extends WayIn {
  round?: { off: Vec3; aside: Vec3 };
}

/** What closes round a thing rather than going onto it, by its name. */
const WRAPS = /\b(?:cable|zip|wire)[ -]?ties?\b|\bstraps?\b/;
/** A screw by its name, and not what is made to take one or turn one. */
const SCREW = /\b(?:screws?|bolts?|shcs|bhcs|fhcs)\b(?! ?-?(?:terminal|driver|block|cap\b))/;

/** How a bought part goes in, by what its specs say it is and then by its name, as far as that says what it is: a motor's screw "with the motor" is a screw. */
function fittingOf({ name, specs, pressFit }: Unit): Fitting {
  const kind = String(specs?.kind ?? "").trim().toLowerCase();
  const n = name.toLowerCase().split(/,|\(| with | for /)[0]!;
  if (kind.includes("heat-set") || /\bheat[- ]?set|threaded insert\b/.test(n)) return { prep: true, rank: 0, verb: "Press in", note: "Set each one on its hole, rest the hot iron on it and let it sink in until it is flush. Let it cool before you go on.", axial: true };
  if (pressFit) return { prep: true, rank: 1, verb: "Press in", note: "Press it in squarely until it is flush with its seat.", axial: true };
  if (["shcs", "bhcs", "fhcs", "hex bolt", "set screw"].includes(kind) || SCREW.test(n)) return { prep: false, rank: 2, verb: "Fasten with", note: "Start every screw by hand, then tighten them evenly, a little at a time.", screwed: true, axial: true, fastens: 1 };
  if (kind === "washer" || /\bwasher\b/.test(n)) return { prep: false, rank: 2, verb: "Fit", note: "", axial: true, fastens: 0 };
  if (["hex nut", "flange nut"].includes(kind) || /\bnut\b/.test(n)) return { prep: false, rank: 2, verb: "Fit", note: "", axial: true, fastens: 2 };
  if (WRAPS.test(n)) return { prep: false, rank: 3, verb: "Fasten with", note: /\bstraps?\b/.test(n) ? "Bring it round, pull it tight and close it." : "Close it round what it holds, pull it snug and trim the tail flush.", wraps: true, fastens: 3 };
  if (/\bbearing\b|\b608\b/.test(n)) return { prep: true, rank: 1, verb: "Press in", note: "Press it in squarely until it is flush with its seat.", axial: true };
  if (/\bwires?\b|\bcables?\b|\bcords?\b|\bharness\b|\bawg\b/.test(n)) return { prep: false, rank: 3, verb: "Fit", note: "" };
  if (/\brod\b|\bshaft\b|\baxle\b|\bmotor\b|\bmagnet\b/.test(n)) return { prep: false, rank: 1, verb: "Fit", note: "" };
  if (/\bfoot|\bfeet|\bpad|\badhesive\b/.test(n)) return { prep: false, rank: 4, verb: "Stick on", note: "Wipe the surface clean first, so it holds.", axial: true };
  if (/\bbatter(?:y|ies)\b|\blipo\b/.test(n)) return { prep: false, rank: 4, verb: "Fit", note: "" };
  if (/\bprop(?:eller)?s?\b/.test(n)) return { prep: false, rank: 5, verb: "Fit", note: "They go on last, with the battery unplugged." };
  return { prep: false, rank: 2, verb: "Fit", note: "" };
}

/** The tool in the hand for each kind of the ones listed; what makes ready ("prep") goes by its own name. */
export const KINDS: Record<ToolNeed["category"], ToolKind | undefined> = { hex: "hex-key", wrench: "wrench", heat: "soldering-iron", driver: "screwdriver", prep: undefined };

/** A tool as a step has it driven: its kind, what it is called and its size; `any` where nothing says which fits. */
interface Used {
  kind: ToolKind;
  name: string;
  sizeMm?: number;
  any?: true;
}

/** What a wrench is called, or gone by, where there is room to put a nut driver of its size on instead. */
export const asNutDriver = (called: string): string => called.replace(/wrench/, "nut driver").replace(/^Wrench/, "Nut driver");
const an = (name: string): string => `${/^(?:8|11|18)\b|^[aeiou]/i.test(name) ? "an" : "a"} ${name}`;

/** The tool a bought part is driven home with, and its size, by what its name and specs say it takes; `any` where they do not say which. */
function toolFor(unit: Pick<Unit, "name" | "specs">): Used | undefined {
  const [need] = inferTools([{ name: unit.name, count: 1, ...(unit.specs ? { specs: unit.specs } : {}) } as Bought]).filter((t) => KINDS[t.category]);
  if (!need) return undefined;
  const size = Number.parseFloat(/([\d.]+) mm/.exec(need.id)?.[1] ?? "");
  return { kind: KINDS[need.category]!, name: /^(?:Phillips|Pozidriv|Torx)/.test(need.name) ? need.name : need.name.toLowerCase(), ...(size > 0 ? { sizeMm: size } : {}), ...(need.id === ANY_DRIVER ? { any: true } : {}) };
}

const TOOL_SAID: Record<ToolKind, string> = { "hex-key": "a hex key", screwdriver: "a screwdriver", "nut-driver": "a nut driver", wrench: "a wrench", "soldering-iron": "a soldering iron", glue: "glue", press: "a clamp or a vise to press with", cutters: "flush cutters", hammer: "a small hammer" };

/** A list in groups of its members' `key`, in the order each group is first met. */
function grouped<T>(list: readonly T[], key: (t: T) => string): T[][] {
  const by = new Map<string, T[]>();
  for (const t of list) by.get(key(t))?.push(t) ?? by.set(key(t), [t]);
  return [...by.values()];
}

/** Which end of a round part is its head: the way out of the part, from its middle to its wider end; none where both are alike. */
function headOf(solids: readonly Solid[], axis: NonNullable<Solid["axis"]>): Vec3 | undefined {
  const [lo, hi] = spanOf(solids, axis.along);
  const wide = [0, 0];
  for (const { tris } of solids) {
    for (let i = 0; i < tris.length; i += 3) {
      const d = [tris[i]! - axis.at[0], tris[i + 1]! - axis.at[1], tris[i + 2]! - axis.at[2]];
      const along = dot(d, axis.along);
      const r = Math.hypot(d[0]! - along * axis.along[0], d[1]! - along * axis.along[1], d[2]! - along * axis.along[2]);
      const share = (tris[i]! * axis.along[0] + tris[i + 1]! * axis.along[1] + tris[i + 2]! * axis.along[2] - lo) / (hi - lo || 1);
      if (share < 0.1) wide[0] = Math.max(wide[0]!, r);
      if (share > 0.9) wide[1] = Math.max(wide[1]!, r);
    }
  }
  if (Math.abs(wide[1]! - wide[0]!) < 0.12 * Math.max(wide[0]!, wide[1]!)) return undefined;
  return wide[1]! > wide[0]! ? axis.along : scaled(axis.along, -1);
}

/** Which side a move comes from: from below too where it only goes along on its last bit. */
const comes = ({ from, aside }: PutMove): Vec3 => (aside && unit(aside)[2] < -0.6 ? unit(aside) : unit(from));

/** Weighing a part of many pieces takes a while, and the server has others to answer meanwhile. */
const breathe = () => new Promise<void>((next) => setImmediate(next));

/** More of its shadow blocked than this, and a part has no clear way in or out. */
const SHUT = 0.15;

/** The steps a part is put together by. */
export async function assemblyOf({ units, solids, apart = {}, declared = [], captive = new Map(), flexible = new Set(), fixedHosts = new Set(), host }: AssemblyOf): Promise<Assembly> {
  const hostOutward = host?.outward;
  const isHost = (u: Unit) => fixedHosts.size > 0 && u.solids.every((i) => fixedHosts.has(i));
  const of = (u: Unit) => u.solids.map((i) => solids[i]!);
  const rigidOf = (u: Unit) => {
    if (!flexible.size) return of(u);
    const keep = u.solids.filter((i) => !flexible.has(i));
    return (keep.length ? keep : u.solids).map((i) => solids[i]!);
  };
  const bulk = (u: Unit) => boxOf(of(u)).size.reduce((n, v) => n * Math.max(v, 0.1), 1);
  const printed = units.filter((u) => u.kind === "printed"), bought = units.filter((u) => u.kind === "bought");
  const fitting = new Map(units.map((u) => [u, u.kind === "bought" ? fittingOf(u) : undefined]));
  const prep = (u: Unit) => !!fitting.get(u)?.prep;
  const captiveOf = (u: Unit) => u.solids.map((i) => captive.get(i)).find((c) => c !== undefined);
  /** What is bought and driven home by a tool, if by any: no captive pause insert, nor a hex nut or hex head its pocket keeps from turning, which no wrench has to. */
  const driven = new Set(bought.filter((u) => !captiveOf(u) && !((/\bnut\b/i.test(`${u.name} ${u.specs?.kind ?? ""}`) || toolFor(u)?.kind === "wrench") && of(u).some((nut) => keptFromTurning(nut, printed.flatMap(of))))));
  /** What each is driven by where it goes in, once that is known; till then by what it asks for. */
  const using = new Map<Unit, Used>();
  const toolOf = (u: Unit) => (driven.has(u) ? (using.get(u) ?? toolFor(u)) : undefined);
  /** It goes on as it is turned: a screw driven by a tool (not a hex bolt pressed into a captive hex socket), and a nut nothing keeps from turning, clockwise as whoever drives it sees it. */
  const threaded = (u: Unit) => (!!fitting.get(u)?.screwed && driven.has(u)) || (fitting.get(u)?.fastens === 2 && driven.has(u));
  const gap = (u: Unit, p: Unit) => Math.min(...of(u).flatMap((a) => of(p).map((b) => gapSquared(a, b))));
  /** The units the program's steps name, each by the first of them that does. */
  const claimed = new Map<Unit, number>();
  declared.forEach((step, k) => units.forEach((u) => !claimed.has(u) && u.solids.some((i) => step.solids.includes(i)) && claimed.set(u, k)));

  /** What each unit stands together with. */
  const touches = new Map(units.map((u) => [u, units.filter((v) => v !== u && beside(of(u), of(v)))]));
  const apartSets = setsOf(units, (a, b) => touches.get(a)!.includes(b));
  // A set the program pulls apart (`exploded()`) as a whole goes onto another, however far off it is drawn, and so does one its steps name.
  const joined = apartSets.some((set) => set.every((u) => claimed.has(u) || u.solids.some((i) => Math.hypot(...(apart[i] ?? [0])) > 1)));
  const sets = joined ? [units] : apartSets;
  const setOf = (u: Unit) => sets.find((s) => s.includes(u))!;
  /** What is fitted to nothing, and nothing to it. */
  const loose = sets.flatMap((s) => (s.length === 1 && !claimed.has(s[0]!) && !isHost(s[0]!) && (s[0]!.kind === "printed" || units.length === 1) ? s : []));
  // The largest piece of a set that no step of the program's puts in is what its others go onto, one the part stands on before one held up in the air; where every one is put in, the first step's own is.
  const ground = Math.min(...printed.map((u) => boxOf(of(u)).min[2]));
  const lowest = Math.min(...units.map((u) => boxOf(of(u)).min[2]));
  const bearing = (u: Unit) => bulk(u) * (boxOf(of(u)).min[2] < ground + 1 ? 4 : 1);
  const bases = sets.flatMap((s) => s.filter((u) => u.kind === "printed" && !claimed.has(u) && !loose.includes(u) && !isHost(u)).sort((a, b) => bearing(b) - bearing(a)).slice(0, 1));
  // What sits deepest first, of those as much liked, by the lowest of each kind.
  const deep = new Map<string, number>();
  for (const u of bought) deep.set(u.name, Math.min(deep.get(u.name) ?? Infinity, Math.round(boxOf(of(u)).min[2])));
  const inOrder = [...bought].sort((a, b) => Number(prep(b)) - Number(prep(a)) || fitting.get(a)!.rank - fitting.get(b)!.rank || deep.get(a.name)! - deep.get(b.name)! || a.name.localeCompare(b.name));
  const all = [...bases, ...printed.filter((u) => !bases.includes(u)), ...inOrder];
  const rest = all.filter((u) => !bases.includes(u) && !claimed.has(u) && !loose.includes(u) && !isHost(u));

  /** How many others lead from `from` to each unit that anything leads to, each standing together with the next, by way of `by` alone. */
  const stepsFrom = (from: readonly Unit[], by: ReadonlySet<Unit> = new Set(units)): Map<Unit, number> => {
    const far = new Map(from.map((u) => [u, 0]));
    for (const [u, n] of far) for (const v of touches.get(u)!) if (!far.has(v) && by.has(v)) far.set(v, n + 1);
    return far;
  };

  /** The ways the program pulls a unit off what stands by it, the shortest first, and then off the whole: a mat under a plate goes straight down off that, however far the two are pulled aside together. */
  const pulledFrom = (u: Unit, there: readonly Unit[]): Vec3[] => {
    const own = apart[u.solids[0]!];
    if (!own) return [];
    const off = touches.get(u)!.filter((v) => there.includes(v)).map((v) => { const by = apart[v.solids[0]!] ?? [0, 0, 0]; return own.map((c, k) => c - by[k]!) as Vec3; });
    return [...off.sort((a, b) => Math.hypot(...a) - Math.hypot(...b)), own].filter((d) => Math.hypot(...d) > 1).map(unit);
  };
  const stiff = new Map(units.map((u) => [u, stiffOf(rigidOf(u))]));
  const shades = new Map<string, Shade>();
  /** What is in a unit's way out along `way`, or in the way of what of it is stiff: each way weighed once, however often it is asked. */
  const shadeOn = (u: Unit, way: Vec3, over: "foot" | "top", all: boolean): Shade => {
    const key = `${units.indexOf(u)} ${over} ${all} ${way.map((v) => (Math.abs(v) < 5e-5 ? 0 : v).toFixed(4)).join()}`;
    return shades.get(key) ?? shades.set(key, shadeOf(all ? rigidOf(u) : stiff.get(u)!, units.map((v) => (v === u ? [] : rigidOf(v))), way, over)).get(key)!;
  };
  /**
   * How much of a unit's way out is shut by what of the others is `there`:
   * the share of it that would run into them, or of any of them that would
   * be run into, whichever is more. A rod through a deck is a small share of
   * the deck, and holds all of it. For multi-solid rigid assemblies (e.g. headphones
   * with large earcups and a small engaging headband), also check each rigid sub-solid
   * so an obstructed engagement feature cannot be diluted out by large clear lobes.
   */
  const shutTo = (u: Unit, way: Vec3, there: (v: Unit) => boolean, over: "foot" | "top" = "foot", all = true): number => {
    const shade = shadeOn(u, way, over, all), those = units.flatMap((v, k) => (v !== u && there(v) ? [k] : [])), own = shut(shade, those);
    if (over === "top") return own;
    const back = scaled(way, -1), me = units.indexOf(u);
    let worst = those.reduce((most, k) => (shade.by(k) ? Math.max(most, shut(shadeOn(units[k]!, back, over, false), [me])) : most), own);
    const parts = all ? rigidOf(u) : stiff.get(u)!;
    if (parts.length > 1 && those.length > 0 && worst <= SHUT) {
      const obstacles = those.flatMap((k) => rigidOf(units[k]!));
      for (const part of parts) {
        worst = Math.max(worst, blocked([part], obstacles, way));
        if (worst > SHUT) break;
      }
    }
    return worst;
  };
  const asides = new Map<string, Way>();
  /** The way a unit goes in past `there`. What goes along its own axis alone, and has room to come off that way and none to go on, goes aside from there: a nut in a pocket. */
  const way = async (u: Unit, there: readonly Unit[], liked: readonly Vec3[] = []): Promise<Way> => {
    await breathe();
    // What nothing is there for yet is set down on the bench.
    if (!there.length) return { way: STRAIGHT[0]!, blocked: 0 };
    const own = of(u), around = there.flatMap(of), set = new Set(there), is = (v: Unit) => set.has(v);
    const pulled = pulledFrom(u, there);
    // What is stuck on is pressed flat onto it, round or not.
    const axis = own.find((s) => s.axis)?.axis ?? (own[0]!.faces[0] && { along: own[0]!.faces[0], at: boxOf(own).middle });
    if (fitting.get(u)?.axial && axis) {
      const head = fitting.get(u)!.screwed && headOf(own, axis);
      const ends: Vec3[] = [axis.along, scaled(axis.along, -1)];
      const up = (w: Vec3) => (pulled[0] ? dot(pulled[0], w) : w[2] + 0.01 * w[0]);
      // The program's own way out goes first; then a screw's head says which end is out, whatever is drawn round it.
      const known = pulled.flatMap((p) => ends.filter((w) => dot(p, w) > 0.9))[0] ?? head;
      const out = known || wayIn(ends.sort((a, b) => up(b) - up(a)), (w) => shutTo(u, w, is, "foot", false)).way;
      const straight = shutTo(u, out, is, "top");
      if (straight <= SHUT) return { way: out, blocked: straight };
      const key = `${units.indexOf(u)} ${out.join()} ${there.map((v) => units.indexOf(v)).join()}`;
      if (!asides.has(key)) {
        // Off by either end, where nothing says which: as far as it goes, or as far short of that as leaves it clearer.
        const offs = (known ? [out] : ends).flatMap((end) => {
          const room = roomAlong(own, around, end, "top") - 0.3;
          return room > 1 && room < Infinity ? [1, 0.85, 0.7, 0.55].map((share) => ({ end, off: scaled(end, share * room) })) : [];
        });
        const on = offs.map((o) => ({ ...o, ...asideFrom(own, around, o.off) })).sort((a, b) => Math.round(50 * a.blocked) - Math.round(50 * b.blocked))[0];
        asides.set(key, on && on.blocked < straight ? { way: on.end, blocked: on.blocked, round: { off: on.off, aside: on.way } } : { way: out, blocked: straight });
      }
      return asides.get(key)!;
    }
    return wayIn([...liked, ...waysOf(own, around, pulled)], (w) => shutTo(u, w, is, "foot", false));
  };
  const loops = new Map<Unit, Loop | undefined>();
  /** The loop a tie or a strap closes in round others; none where it is drawn open, or slides on. */
  const loop = (u: Unit): Loop | undefined => {
    if (!fitting.get(u)?.wraps) return undefined;
    if (!loops.has(u)) loops.set(u, loopOf(of(u), units.map((v) => (v === u ? [] : of(v)))));
    return loops.get(u);
  };
  /** The way each unit goes in where only what stands from the start is there: up out of an open box, though a lid is drawn over it. What shuts that way goes in after it. */
  const natural = new Map<Unit, Vec3 | undefined>();
  const naturalOf = async (u: Unit): Promise<Vec3 | undefined> => {
    if (!natural.has(u)) {
      const { way: own, blocked } = await way(u, bases.filter((b) => setOf(b) === setOf(u)));
      natural.set(u, fitting.get(u)?.axial || blocked <= CLEAR ? own : undefined);
    }
    return natural.get(u);
  };
  const seats = new Map<Unit, Unit | undefined>();
  /** The piece an insert, a bearing or a magnet is set into while that lies apart, where nothing covers its hole: what closes round its sides the most, then what it goes through, then the nearest and the largest. */
  const hostOf = (u: Unit): Unit | undefined => {
    if (!seats.has(u)) {
      const along = of(u).find((s) => s.axis)?.axis?.along, to = along && unit(STRAIGHT.map((w) => w.map((v, k) => v - dot(w, along) * along[k]!) as Vec3).sort((a, b) => Math.hypot(...b) - Math.hypot(...a))[0]!);
      const over = to && ([along[1] * to[2] - along[2] * to[1], along[2] * to[0] - along[0] * to[2], along[0] * to[1] - along[1] * to[0]] as Vec3);
      const closed = (v: Unit) => (over ? Math.round(5 * Math.min(...[to, scaled(to, -1), over, scaled(over, -1)].map((w) => shut(shadeOn(u, w, "foot", true), [units.indexOf(v)])))) : 0);
      const could = units.filter((v) => v !== u && (v.kind === "printed" || (touches.get(u)!.includes(v) && !prep(v) && fitting.get(v)?.fastens === undefined && closed(v) > 2)));
      seats.set(u, could.sort((a, b) => closed(b) - closed(a) || Number(fastens(u, b)) - Number(fastens(u, a)) || gap(u, a) - gap(u, b) || bulk(b) - bulk(a))[0]);
    }
    return seats.get(u);
  };
  /** Some units and what is set into them, which goes where they go. */
  const withRiders = (of: readonly Unit[]): Unit[] => [...of, ...units.filter((v) => prep(v) && !of.includes(v) && of.includes(hostOf(v)!))];
  const held = new Map<string, boolean>();
  /** Whether a screw, a nut or a tie holds a unit in its place: it goes through that, or round it. */
  const fastens = (u: Unit, v: Unit): boolean => {
    const key = `${units.indexOf(u)} ${units.indexOf(v)}`;
    return held.get(key) ?? held.set(key, loop(u)?.round.includes(units.indexOf(v)) ?? holds(of(u), of(v))).get(key)!;
  };
  // Taken apart from the whole: what comes off last of the order liked is what goes in last. So a cover never closes over a screw still to go in, and nothing is there before what it sits on.
  const families = grouped(rest.filter((u) => !prep(u)), (u) => `${u.kind}:${kindOf(u.name)}`);
  const early = grouped(rest.filter(prep), (u) => `${u.kind}:${kindOf(u.name)}`);
  const last: Unit[][] = [];
  const left = [...families];
  const placed = new Set(units);
  // A nut its pocket keeps from turning lies there before the screw comes, and holds nothing by itself.
  const fastener = (family: readonly Unit[]) => fitting.get(family[0]!)?.fastens !== undefined && (driven.has(family[0]!) || fitting.get(family[0]!)?.fastens !== 2);
  /** What holds a family in its place, and what holds that, a nut on its washer: the first to go in first. */
  const heldBy = (family: readonly Unit[]) => {
    const by = new Set<Unit[]>([left.find((f) => f === family) ?? [...family]]), [own] = by;
    for (const held of by) for (const f of left) if (fastener(f) && (!fastener(held) || fitting.get(f[0]!)!.fastens! > fitting.get(held[0]!)!.fastens!) && f.some((u) => held.some((v) => fastens(u, v)))) by.add(f);
    by.delete(own!);
    return [...by].sort((a, b) => fitting.get(a[0]!)!.fastens! - fitting.get(b[0]!)!.fastens!);
  };
  /** Whether a unit stands on the bench by itself. */
  const grounded = (u: Unit) => boxOf(of(u)).min[2] < lowest + 1;
  /** How much is in the way of a family coming off the whole, what holds it off already: each of it by the way it would go in on its own, or by `any` other; Infinity where that leaves something hanging in the air. */
  const inTheWay = async (family: readonly Unit[], any: boolean, placed: ReadonlySet<Unit>): Promise<number> => {
    const holding = heldBy(family).flat().filter((u) => placed.has(u)), off = new Set(withRiders([...family, ...holding])), others = [...placed].filter((u) => !off.has(u));
    const still = stepsFrom([...bases, ...others.filter(grounded)], new Set(others));
    if ([...stepsFrom(bases, placed).keys()].some((u) => !off.has(u) && !still.has(u))) return Infinity;
    let most = 0;
    for (const u of holding) {
      if (loop(u)) continue;
      // What it goes through has a hole for it: only the rest is in its way.
      const there = new Set([...placed].filter((v) => !holding.includes(v))), out = await way(u, [...there]);
      most = Math.max(most, out.round ? out.blocked : shutTo(u, out.way, (v) => there.has(v) && !off.has(v), fitting.get(u)?.axial ? "top" : "foot"));
    }
    for (const u of family) {
      if (loop(u)) continue;
      const own = any ? undefined : await naturalOf(u);
      most = Math.max(most, own ? shutTo(u, own, (v) => others.includes(v), fitting.get(u)?.axial ? "top" : "foot") : any ? (await way(u, others)).blocked : Infinity);
    }
    return most;
  };
  while (left.length) {
    // What fastens something comes off with it, not before.
    const free = left.filter((f) => !fastener(f) || !left.some((o) => o !== f && heldBy(o).includes(f)));
    const most = new Map<Unit[], number>();
    for (const f of free) most.set(f, await inTheWay(f, false, placed));
    const clear = free.filter((f) => most.get(f)! <= SHUT);
    /** Whether a family is to wait: it grazes something on its way that it does not keep on itself, a motor whose leads run in under a cover, and comes off clean once all the rest is off, however that goes. */
    const waits = async (f: Unit[]): Promise<boolean> => {
      if (most.get(f)! <= CLEAR) return false;
      const keeps = new Set<Unit>();
      for (const v of left.flat()) if (!f.includes(v) && placed.has(v)) {
        const own = await naturalOf(v);
        if (own && shutTo(v, own, (u) => f.includes(u)) > SHUT) keeps.add(v);
      }
      return (await inTheWay(f, false, new Set([...placed].filter((u) => !keeps.has(u))))) > CLEAR && (await inTheWay(f, false, new Set([...placed].filter((u) => f.includes(u) || !left.some((o) => o.includes(u)))))) <= CLEAR;
    };
    // The last that comes off by its own way and waits for nothing; else the last that does by any other; else the one with the least in its way, that leaves nothing hanging.
    const waiting: Unit[][] = [];
    for (const f of clear) if (await waits(f)) waiting.push(f);
    let off = clear.filter((f) => !waiting.includes(f)).at(-1);
    const others = free.filter((f) => !waiting.includes(f));
    for (let k = others.length - 1; k >= 0 && !off; k--) {
      const by = await inTheWay(others[k]!, true, placed);
      if (by <= SHUT) off = others[k];
      most.set(others[k]!, by);
    }
    off ??= others.filter((f) => most.get(f)! < Infinity).sort((x, y) => most.get(x)! - most.get(y)!)[0] ?? waiting.at(-1) ?? free.at(-1) ?? left.at(-1)!;
    const together = [off, ...heldBy(off)];
    for (const family of together) {
      left.splice(left.indexOf(family), 1);
      for (const u of withRiders(family)) placed.delete(u);
    }
    last.unshift(...together);
  }

  const steps: Step[] = [];
  /** True once a step mounts the part onto a stationary host (desk/table/shelf); subsequent steps stay upright at the host. */
  let isInstalled = false;
  /** What is in its place as a step starts, and what sits in another while that lies apart. */
  const there: Unit[] = [...bases];
  const into = new Map<Unit, Unit>();
  const carried = (u: Unit): Unit[] => [...into].filter(([, host]) => host === u).flatMap(([v]) => [v, ...carried(v)]);
  /** What a unit sits on where nothing that is there holds it, and it does not stand on the ground itself: it would hang in the air. */
  const seatOf = (u: Unit): Unit | undefined => {
    if (!there.length || grounded(u) || touches.get(u)!.some((v) => there.includes(v))) return undefined;
    // What leads on to what is there, or, in what is drawn apart from it, to the largest.
    let far = stepsFrom(there);
    if (!far.has(u)) far = stepsFrom([...stepsFrom([u]).keys()].sort((a, b) => bearing(b) - bearing(a)).slice(0, 1));
    return touches.get(u)!.filter((v) => far.get(v)! < far.get(u)!).sort((a, b) => (claimed.get(a) ?? Infinity) - (claimed.get(b) ?? Infinity))[0];
  };
  /** The piece on the mat that a unit is, or is part of. */
  const lies = (u: Unit): Unit => (into.has(u) ? lies(into.get(u)!) : u);

  /** Puts some units in as one step, in the program's words where it says it; `next` go in at the step after it. */
  const put = async (units: Unit[], next: readonly Unit[] = [], said?: DeclaredMaking["steps"][number]): Promise<void> => {
    // The program's own order; else what the others of its kind sit on ahead of them.
    if (!said) {
      const far = stepsFrom(there);
      units = [...units].sort((a, b) => (far.get(a) ?? 0) - (far.get(b) ?? 0));
    }
    const moves: PutMove[] = [];
    const isPrep = units.every(prep);
    const hosts = new Set<Unit>();
    let liked: Vec3[] = [];
    let worst = 0;
    for (const u of units) {
      const cap = captiveOf(u);
      if (cap) {
        const w = unit(cap.up);
        const own = [u, ...carried(u)].flatMap((v) => v.solids);
        const hostSolid = solids[cap.host] ? [solids[cap.host]!] : there.flatMap(of);
        const from = scaled(w, Math.max(standoff(hostSolid), spanOf(hostSolid, w)[1] - spanOf(own.map((i) => solids[i]!), w)[0] + 6));
        moves.push({ solids: own, from });
        there.push(u, ...carried(u));
        continue;
      }
      // An insert goes into the piece it sits in while that still lies apart, where nothing covers its hole.
      const mine = isPrep ? hostOf(u) : undefined;
      const seat = !mine ? seatOf(u) : there.includes(mine) ? undefined : mine;
      const lying = seat && lies(seat);
      if (mine) hosts.add(mine);
      const near = there.filter((v) => setOf(v) === setOf(u));
      const around = lying ? [lying, ...carried(lying)] : near.length ? near : there;
      const closes = loop(u), is = new Set(around);
      // A tie comes to the side of what it goes round that is open, the top where it can, and closes there.
      const straight: Way = closes ? { way: STRAIGHT.filter((w) => Math.abs(dot(w, closes.along)) < 0.75).map((w) => unit(w.map((v, k) => v - dot(w, closes.along) * closes.along[k]!))).map((way) => ({ way, shut: shutTo(u, way, (v) => is.has(v), "top") - (way[2] > 0.6 ? 2 * SHUT : 0) })).sort((a, b) => a.shut - b.shut)[0]!.way, blocked: 0 } : await way(u, around, liked);
      let round = straight.round ?? (straight.blocked > SHUT && !fitting.get(u)?.axial && !said?.tool && !toolOf(u) ? offAndAside(rigidOf(u), around.flatMap(rigidOf)) : undefined);
      let explicitAside: Vec3 | undefined;
      if (isInstalled && host && !round && !closes && !fitting.get(u)?.axial && !said?.tool && !toolOf(u) && straight.way[2] > 0.5) {
        // A piece that hangs partly under an extended desk/table (like headphone earcups extending under the bevel)
        // cannot drop straight through the tabletop: approach horizontally from outside the front edge, then lower onto the hook.
        const uBox = boxOf(of(u));
        const underEdge = host.frontSign > 0 ? uBox.min[host.dAxis]! < host.dFront + 2 : uBox.max[host.dAxis]! > host.dFront - 2;
        if (underEdge && uBox.min[2] < host.zMax - 2) {
          const nonHostSolids = around.filter((v) => !isHost(v)).flatMap(of);
          const nonHostTop = nonHostSolids.length ? Math.max(...nonHostSolids.map((s) => s.max[2])) : host.zMax;
          const lipClear = Math.max(24, Math.min(36, nonHostTop - host.zMin + 6));
          const clearOut = Math.max(85, (host.frontSign > 0 ? host.dFront - uBox.min[host.dAxis]! : uBox.max[host.dAxis]! - host.dFront) + 28);
          round = { off: [0, 0, lipClear], aside: host.outward };
          explicitAside = scaled(host.outward, clearOut);
        }
      }
      const w = round ? unit(round.off) : straight.way;
      worst = Math.max(worst, round ? 0 : straight.blocked);
      liked = [w, ...liked].slice(0, 3);
      const own = [u, ...carried(u)].flatMap((v) => v.solids);
      const clearOf = (w: Vec3) => scaled(w, Math.max(standoff(around.flatMap(of)), (around.length ? spanOf(around.flatMap(of), w)[1] - spanOf(own.map((i) => solids[i]!), w)[0] : 0) + 4));
      // Where a part stands across its way further out, as an arm does before a screw in the side it holds up, it comes down to the room before that.
      const open = clearOf(w), room = fitting.get(u)?.axial && straight.blocked > SHUT ? roomAlong(of(u), around.flatMap(of), w, "top") - 1 : Infinity;
      const from = round ? round.off : room > 6 && room < Math.hypot(...open) ? scaled(w, room) : open;
      const body = of(u), axis = body.find((s) => s.axis)?.axis;
      const [low, top] = spanOf(body, w), middle = boxOf(body).middle;
      const at = axis && Math.abs(dot(axis.along, w)) > 0.99 ? axis.at : middle;
      const tipAt = (end: number) => at.map((v, k) => v + w[k]! * (end - dot(at, w))) as Vec3;
      // A nut driver goes straight round and round where it has room to; a wrench is for where it has none.
      const asks = toolOf(u);
      if (asks?.kind === "wrench" && !said?.tool && axis && roomFor(STRAIGHT_TOOLS["nut-driver"](asks.sizeMm ?? usualSize("nut-driver")), tipAt(top), w, around.flatMap(of))) using.set(u, { ...asks, kind: "nut-driver", name: asNutDriver(asks.name) });
      const takes = toolOf(u);
      const drives = said?.tool && said.tool !== takes?.kind ? { kind: said.tool, sizeMm: undefined } : takes;
      // Glue goes where it will stand, before it does; anything else works on the end it is pushed by.
      const tip = tipAt(drives?.kind === "glue" ? low : top);
      // A nut driver has room as it is, and only a driver's end lets it lean.
      const leans = drives && drives.kind !== "nut-driver" && isStraight(drives.kind) ? STRAIGHT_TOOLS[drives.kind](drives.sizeMm ?? usualSize(drives.kind)) : undefined;
      moves.push({
        solids: own,
        from,
        ...(round ? { aside: explicitAside ?? clearOf(round.aside) } : {}),
        ...(lying ? { into: lying.solids[0]! } : {}),
        ...(closes ? { round: { at: closes.at, along: closes.along } } : {}),
        ...(threaded(u) && axis ? { turns: Math.max(3, Math.min(8, Math.round((top - low) / 2))) } : {}),
        ...(drives ? { tool: { kind: drives.kind, at: tip, along: leans ? heldClear(leans, tip, w, around.flatMap(of)) : w, ...(drives.sizeMm ? { sizeMm: drives.sizeMm } : {}) } } : {}),
      });
      if (lying) into.set(u, lying);
      else there.push(u, ...carried(u));
    }
    // From above and then from below are two steps, the part turned over between them, unless the program says they are one.
    const under = (m: PutMove) => comes(m)[2] < -0.6, over = (m: PutMove) => comes(m)[2] > 0.6;
    // So are the two sides of a piece that lies by itself: a bearing in each end of a wheel.
    const first = moves.find((m) => m.into !== undefined), behind = (m: PutMove) => m.into !== undefined && dot(unit(m.from), unit(first!.from)) < -0.6;
    const halves = said ? [() => true] : first && moves.some(behind) ? [(m: PutMove) => !behind(m), behind] : moves.some(under) && moves.some(over) ? [(m: PutMove) => !under(m), under] : [() => true];
    halves.forEach((half, k) => {
      const mine = moves.flatMap((m, i) => (half(m) ? [i] : []));
      tell(mine.map((i) => units[i]!), mine.map((i) => moves[i]!), { hosts, clear: worst <= SHUT, turned: k > 0, next: k + 1 < halves.length ? [] : next, said, installed: isInstalled });
    });
  };
  /** Says how some units go in, by the way each of them does, as the next step. */
  const tell = (units: readonly Unit[], moves: readonly PutMove[], { hosts, clear, turned, next, said, installed }: { hosts: ReadonlySet<Unit>; clear: boolean; turned: boolean; next: readonly Unit[]; said: DeclaredMaking["steps"][number] | undefined; installed?: boolean }): void => {
    const kind = fitting.get(units[0]!), isPrep = units.every(prep);
    // One side after the other, so the person, and the camera, go round the part once.
    const sides: Vec3[] = [];
    const side = (m: PutMove) => {
      const w = unit(m.from);
      const k = sides.findIndex((o) => dot(o, w) > 0.9);
      return k < 0 ? sides.push(w) - 1 : k;
    };
    // Of what the program names, only copies of one thing, which nobody can tell apart, change places for that.
    const run = units.map((_, k) => k);
    if (said) units.forEach((u, k) => k && (run[k] = u.ids.join() === units[k - 1]!.ids.join() ? run[k - 1]! : k));
    else run.fill(0);
    const order = moves.map((m, k) => ({ k, side: side(m) })).sort((a, b) => run[a.k]! - run[b.k]! || a.side - b.side).map((o) => o.k);
    const mean = unit(moves.reduce((n, m) => n.map((v, k) => v + comes(m)[k]!) as Vec3, [0, 0, 0] as Vec3));
    const apartHost = moves.some((m) => m.into !== undefined);
    const captiveUp = units.map(captiveOf).find((c) => c !== undefined)?.up;
    // Worked on from above wherever it can be; stationary installed hosts (desks/tables/shelves) are never flipped upside down.
    const up: Vec3 | undefined = !moves.length ? undefined : captiveUp ? unit(captiveUp) : installed ? undefined : mean[2] < -0.6 ? [0, 0, -1] : apartHost && mean[2] < 0.6 && Math.hypot(...mean) > 0.5 ? mean : undefined;
    // On an installed step where parts or screws rise from below, dip the camera slightly beneath the host edge looking up.
    const autoUnderLook: Vec3 | undefined =
      installed && !said?.look && mean[2] < -0.45 && hostOutward
        ? unit([hostOutward[0] * 0.86 - hostOutward[1] * 0.42, hostOutward[1] * 0.86 + hostOutward[0] * 0.42, -0.34])
        : installed && !said?.look && hostOutward
          ? unit([hostOutward[0] * 0.82 - hostOutward[1] * 0.52, hostOutward[1] * 0.82 + hostOutward[0] * 0.52, 0.24])
          : undefined;
    const met = isPrep || moves.every((m) => m.into !== undefined) ? [] : bases.filter((b) => units.some((u) => setOf(u) === setOf(b)) && !steps.some((s) => s.onto?.includes(b)));
    const onto = met.length ? met : undefined;
    const what = listed(units.map((u) => u.name));
    const where = (hosts.size || onto) && listed([...(hosts.size ? hosts : onto!)].map((u) => u.name));
    const title =
      kind ? (where ? `${kind.verb.replace(/ on$/, "")} ${what} ${kind.verb.endsWith(" on") ? "onto" : "into"} ${where}` : `${kind.verb} ${what}`)
      : onto ? `Fit ${what} onto ${listed(onto.map((u) => u.name))}`
      : `Attach ${what}`;
    const several = units.length > 1;
    const from =
      !clear || kind?.screwed || isPrep ? ""
      : mean[2] > 0.6 ? `${several ? "Each one goes" : "It goes"} in from above.`
      : !several && Math.abs(mean[2]) <= 0.6 ? "It goes in from the side."
      : "";
    const asked = units.flatMap((u) => toolOf(u) ?? []);
    const other = said?.tool && !asked.some((t) => t.kind === said.tool && !t.any) ? said.tool : undefined;
    const instead = !!other && asked.length > 0 && Object.values(KINDS).includes(other);
    // What melts an insert in is said by its note.
    const tools = [...new Set([...(other ? [TOOL_SAID[other]] : []), ...(instead ? [] : asked.flatMap((t) => (t.kind !== "soldering-iron" ? [an(t.name)] : said ? [TOOL_SAID[t.kind]] : [])))])];
    const body = [
      turned && apartHost ? `Turn ${hosts.size > 1 ? "them" : "it"} over: ${several ? "these go" : "this goes"} in from the other side.` : up && !apartHost && !said ? `Turn it over: ${several ? "these go" : "this goes"} in from below.` : "",
      ...(said ? [said.note] : [from, kind?.fastens === 2 && units.every(threaded) ? `Start ${several ? "each one" : "it"} by hand, then tighten it.` : kind ? kind.note : `Line ${several ? "them" : "it"} up and push ${several ? "them" : "it"} home.`, !kind && next[0] && fitting.get(next[0])?.screwed ? "The screws that hold it come next." : ""]),
      tools.length ? `Use ${tools.join(" and ")}.` : "",
    ];
    const resolvedLook = said?.look ?? autoUnderLook;
    steps.push({
      title: said?.title ?? title,
      body: body.filter(Boolean).join(" "),
      units: order.map((k) => units[k]!),
      ...(onto ? { onto } : {}),
      moves: order.map((k) => moves[k]!),
      ...(said?.tool ? { tool: said.tool } : {}),
      driven: instead ? [] : units.filter((u) => driven.has(u)),
      ...(resolvedLook ? { look: resolvedLook } : {}),
      // The side the program says is up, unless what goes in comes from under that (never inverted on stationary hosts).
      ...(installed ? {} : said?.up && dot(mean, unit(said.up)) > -0.5 ? { up: said.up } : up ? { up } : {}),
      ...(installed ? { installed: true as const } : {}),
    });
  };
  for (const family of early) await put(family);
  for (const [k, said] of declared.entries()) {
    const first = (u: Unit) => Math.min(...u.solids.map((i) => said.solids.indexOf(i)).filter((i) => i >= 0));
    const going = all.filter((u) => claimed.get(u) === k).sort((a, b) => first(a) - first(b));
    const hostUnits = going.filter(isHost);
    const nonHostGoing = going.filter((u) => !isHost(u));
    // A stationary mounted host never moves onto the part: either the named parts rise onto the host, or the already-built assembly slides onto it.
    if (hostUnits.length > 0) {
      isInstalled = true;
      for (const hu of hostUnits) if (!there.includes(hu)) there.push(hu);
      if (nonHostGoing.length > 0) {
        const screws = nonHostGoing.filter((u) => fitting.get(u)?.screwed);
        for (const family of last.filter((f) => f[0]!.kind === "printed" && f.some((p) => screws.some((u) => gap(u, p) === 0)))) {
          last.splice(last.indexOf(family), 1);
          await put(family, nonHostGoing);
        }
        await put(nonHostGoing, [], said);
      } else {
        // Declared step named only the stationary host (e.g. "Clamp onto the 25 mm desk edge"): bring the built assembly onto the host.
        const built = there.filter((u) => !isHost(u));
        const hostSolids = hostUnits.flatMap(of);
        const builtSolids = built.flatMap(of);
        const approach = hostOutward ?? [1, 0, 0];
        const clearDist = Math.max(standoff(hostSolids), spanOf(hostSolids, approach)[1] - spanOf(builtSolids, approach)[0] + 18);
        const from = scaled(approach, clearDist);
        const look = said.look ?? (hostOutward ? unit([hostOutward[0] * 0.82 - hostOutward[1] * 0.52, hostOutward[1] * 0.82 + hostOutward[0] * 0.52, 0.24]) : undefined);
        steps.push({
          title: said.title,
          body: [said.note ?? "", said.tool ? `Use ${TOOL_SAID[said.tool]}.` : ""].filter(Boolean).join(" "),
          units: built.length ? built : hostUnits,
          driven: [],
          moves: built.length ? [{ solids: built.flatMap((u) => u.solids), from }] : [],
          ...(said.tool ? { tool: said.tool } : {}),
          ...(look ? { look } : {}),
          installed: true,
        });
      }
      continue;
    }
    // A screw holds what it goes through, so that is there first, whether or not the program says when.
    const screws = going.filter((u) => fitting.get(u)?.screwed);
    for (const family of last.filter((f) => f[0]!.kind === "printed" && f.some((p) => screws.some((u) => gap(u, p) === 0)))) {
      last.splice(last.indexOf(family), 1);
      await put(family, going);
    }
    if (going.length) await put(going, [], said);
    // All of what it names is in place already: a step of what is done to it there.
    else steps.push({ title: said.title, body: [said.note ?? "", said.tool ? `Use ${TOOL_SAID[said.tool]}.` : ""].filter(Boolean).join(" "), units: all.filter((u) => u.solids.some((i) => said.solids.includes(i))), driven: [], moves: [], ...(said.tool ? { tool: said.tool } : {}), ...(said.look ? { look: said.look } : {}), ...(said.up && !isInstalled ? { up: said.up } : {}), ...(isInstalled ? { installed: true as const } : {}) });
  }
  for (const [k, family] of last.entries()) await put(family, last[k + 1]);
  if (loose.length) steps.push({ title: `Check ${listed(loose.map((u) => u.name))} over`, body: `${loose.every((u) => u.unprinted) ? "Smooth any sharp edges" : "Take off any supports and loose threads"}, then try ${loose.length > 1 ? "each one" : "it"} where it goes.`, units: loose, driven: [], moves: [] });
  return { bases, steps, units: all };
}

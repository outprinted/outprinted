import type { Build, BuildState } from "../engine/build/state";
import { atSetting, type Param, writtenNumber } from "../engine/params/params";
import { numberAt, placeKey } from "../shared/numberAt";
import { readPython } from "./build123d/program";
import type { Surface } from "./mesh/triangles";
import type { FaceNote } from "./pointed";
import { isPrintParam } from "./print/group";
import type { FaceHandle, SourceStep } from "./shared";
import { faceIn, readTraced, stepsOf, type Traced, traced, tracedOf } from "./source";

/**
 * The handles a face is dragged by. Which number moves it, which way and how
 * far is not read from the code but measured: the program is run again with
 * each number the face came by turned a little, and the face looked at where
 * it went. So a hole in from an edge, a plate grown from its middle and a
 * wall in a rotated part each come out right with nothing known of them.
 */

type V3 = [number, number, number];
type Face = Traced["faces"][number];

/** A build slower than this has no handles: each is a run of it. */
const SLOWEST_MS = 8_000;
/** How many numbers are tried, the nearest the face's own making first, and how many handles a face has at most. */
const TRIED = 8;
const MOST = 3;
/** A number is turned by this share of itself, within these bounds, mm: enough to measure over the trace's rounding, and too little to change the part's shape. */
const TURN = { share: 0.02, least: 0.05, most: 0.5 };
/** What the program or build123d calls a number in degrees, which is not dragged: a face goes round by it, and not along a line. */
const DEGREES = /(?<![a-z])(angle|angular|rotation|revolution|arc_size|taper)/i;
/** Less than this for each 1 of the number is no going with it. */
const LEAST_RATE = 0.02;
/** Two handles nearer in direction than this, as a cosine, are one. */
const SAME_WAY = 0.9;

const minus = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const times = (a: V3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k];
const size = (a: V3): number => Math.hypot(...a);
const unit = (a: V3): V3 => times(a, 1 / (size(a) || 1));
/** What of `a` is across `along`. */
const across = (a: V3, along: V3): V3 => minus(a, times(along, dot(a, along)));

/** One number a handle could turn: the program with it changed by so much. */
interface Candidate {
  turns: FaceHandle["turns"];
  value: number;
  turned(by: number): Promise<string | undefined>;
}

function candidates(build: Build, params: readonly Param[], steps: readonly SourceStep[]): Candidate[] {
  const out = new Map<string, Candidate>();
  const add = (key: string, c: Candidate) => void (out.has(key) || out.set(key, c));
  const set = async (name: string, value: number | number[]) => {
    const at = await atSetting(build.code, { [name]: value }, { range: false });
    return "refused" in at ? undefined : at.code;
  };
  for (const step of steps) {
    for (const name of step.settings) {
      const p = params.find((x) => x.name === name);
      if (!p || p.hidden || p.whole || p.options || p.unit === "°" || isPrintParam(p)) continue;
      const v = p.value;
      if (v.kind === "number") add(name, { turns: { name }, value: v.value, turned: (by) => set(name, v.value + by) });
      if (v.kind === "vector") v.values.forEach((value, item) => add(`${name}[${item}]`, { turns: { name, item }, value, turned: (by) => set(name, v.values.map((x, i) => (i === item ? x + by : x))) }));
    }
    for (const number of step.numbers) {
      if (number.whole || DEGREES.test(number.label)) continue;
      add(placeKey(number.at), {
        turns: { number },
        value: number.value,
        turned: async (by) => {
          const n = numberAt(build.code, number.at);
          return n ? build.code.slice(0, n.start) + writtenNumber(n.value + by) + build.code.slice(n.end) : undefined;
        },
      });
    }
  }
  return [...out.values()].slice(0, TRIED);
}

/** The axis and the middle of a round surface: a point of the axis, or a sphere's center, which has none. */
function roundOf(s: Surface): { axis?: V3; at: V3; radius?: number } | undefined {
  switch (s.kind) {
    case "cylinder":
      return { axis: s.axis as V3, at: s.at as V3, radius: s.radius };
    case "cone":
      return { axis: s.axis as V3, at: s.apex as V3 };
    case "sphere":
      return { at: s.center as V3, radius: s.radius };
    case "torus":
      return { axis: s.axis as V3, at: s.center as V3, radius: s.minor };
    default:
      return undefined;
  }
}

/** A direction across an axis, between the two a program moves things by: a hole's size is not taken hold of where its place is. */
const besides = (axis: V3): V3 => {
  const a = unit(across(Math.abs(axis[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0], axis));
  const b: V3 = [axis[1] * a[2] - axis[2] * a[1], axis[2] * a[0] - axis[0] * a[2], axis[0] * a[1] - axis[1] * a[0]];
  return unit(minus(a, times(b, -1)));
};

/** Which way a face went as a number was turned, where it is taken hold of, and how far, mm; none where it stayed, or only grew. */
function wentTo(was: Face, now: Face): { at: V3; dir: V3; by: number; radius?: true } | undefined {
  const a = was.surface;
  const b = now.surface;
  if (a.kind !== b.kind) return undefined;
  const went = minus(now.center, was.center);
  if (a.kind === "plane") {
    const normal = a.normal as V3;
    const out = dot(went, normal);
    const aside = across(went, normal);
    // A wall goes the way it faces; a pocket's floor, the same size elsewhere, goes with the pocket. A face whose edge alone moved only grew.
    if (Math.abs(out) >= size(aside) * 0.05 && Math.abs(out) > 1e-3) return { at: was.center, dir: normal, by: out };
    return size(aside) > 1e-3 && Math.abs(now.area - was.area) < 1e-3 * was.area ? { at: was.center, dir: unit(aside), by: size(aside) } : undefined;
  }
  const ra = roundOf(a);
  const rb = roundOf(b);
  if (!ra || !rb) return undefined;
  const moved = ra.axis ? across(minus(rb.at, ra.at), ra.axis) : minus(rb.at, ra.at);
  const grew = ra.radius !== undefined && rb.radius !== undefined ? rb.radius - ra.radius : 0;
  if (Math.abs(grew) > 1e-3) {
    // Taken hold of on the face itself: straight out from its axis through its middle, or, all the way round, any way out.
    const middle = minus(was.center, ra.at);
    const aside = ra.axis ? across(middle, ra.axis) : middle;
    const out = size(aside) > 0.05 * ra.radius! ? unit(aside) : ra.axis ? besides(ra.axis) : ([0, 0, 1] as V3);
    const foot = minus(was.center, aside);
    const reach = a.kind === "torus" ? size(aside) : ra.radius!;
    return { at: minus(foot, times(out, -reach)), dir: out, by: dot(moved, out) + grew, radius: true };
  }
  return size(moved) > 1e-3 ? { at: was.center, dir: unit(moved), by: size(moved) } : undefined;
}

const differs = (a: Face, b: Face): boolean => size(minus(a.center, b.center)) > 1e-3 || Math.abs(a.area - b.area) > 1e-3 * Math.max(1, a.area);

/** The handles of a face of the build on screen; none where nothing it came by moves it, or the part is too slow to try. */
export async function handlesOf(doc: BuildState, f: FaceNote): Promise<FaceHandle[]> {
  const build = doc.shown;
  if (!build || build.ms > SLOWEST_MS) return [];
  const t = await tracedOf(build);
  if ("refused" in t) return [];
  const face = faceIn(t, f);
  const source = face === undefined ? undefined : t.faces[face]!.source;
  if (face === undefined || source === undefined) return [];
  const { params } = await readPython(build.code);
  const tried = await Promise.all(
    candidates(build, params, (await stepsOf(build, t))(source)).map(async (c, order) => {
      const by = Math.min(TURN.most, Math.max(TURN.least, Math.abs(c.value) * TURN.share));
      // The other way where the program's own checks refuse this one.
      for (const turn of [by, -by]) {
        const code = await c.turned(turn);
        const ran = code === undefined ? undefined : await traced(build, code);
        if (!ran || "refused" in ran) continue;
        const now = readTraced(ran).faces;
        const went = now.length === t.faces.length ? wentTo(t.faces[face]!, now[face]!) : undefined;
        const rate = went ? went.by / turn : 0;
        if (!went || Math.abs(rate) < LEAST_RATE) return undefined;
        const { at, dir, radius } = went;
        return { handle: { turns: c.turns, value: c.value, at, dir, rate, ...(radius ? { radius } : {}) } satisfies FaceHandle, order, moves: now.filter((x, i) => differs(t.faces[i]!, x)).length };
      }
      return undefined;
    }),
  );
  // Of two that move it the same way, the one that moves the least else: the hole's place before the plate's width.
  const best = tried.flatMap((x) => x ?? []).sort((a, b) => a.moves - b.moves || a.order - b.order);
  const kept: FaceHandle[] = [];
  for (const { handle } of best) if (kept.length < MOST && !kept.some((k) => Math.abs(dot(k.dir, handle.dir)) > SAME_WAY)) kept.push(handle);
  return kept;
}

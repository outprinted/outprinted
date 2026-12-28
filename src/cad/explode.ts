import { aheadSignal } from "../engine/build/ahead";
import { type BuildState, isStale } from "../engine/build/state";
import { fail } from "../engine/checks/verify";
import { held } from "@platform/shared/process.ts";
import type { Diagnostic } from "../shared/types";
import { barePart, hardwareView, isAssembly, layoutView, pressedOf, printInPlaceOf, treeBoughtOverlaps, treeExplode, treeMoments, treeNamed, wholePart } from "./build123d/tree";
import { madeOf, printedSolids, supportsIn } from "./build123d/poses";
import { type Held, joined, output } from "./mesh/names";
import { phaseOf, sweepSeconds } from "./moves";
import type { ExplodeMap, Overlap, Piece } from "./pieces";
import type { CadReport } from "./shared";
import type { PieceFaults, Vec3 } from "./shapes";
import { cadOf, triangles } from "./state";

/**
 * Cached assembly decomposition: explode vectors alongside at-rest pieces,
 * per-piece printability faults, and at-rest overlaps.
 */
export interface ExplodeView {
  map: ExplodeMap;
  /** Exploded far-end triangles. */
  triangles: Held;
  /** At-rest pieces, largest first (each including its inserts): one where the part is a single solid beside its supports. */
  pieces: Piece[];
  /** At-rest solids in build order. */
  solids: Held[];
  /** Per-piece geometry/printability diagnostics for printed pieces. */
  faults: PieceFaults;
  /** At-rest overlaps between printed pieces exceeding the engine's shared limit. */
  overlaps: Overlap[];
}

/** The part laid out to print via `printed()`, or `s` itself when it prints as built. */
export const printLayout = (s: BuildState): BuildState => layoutView(s) ?? s;

export const describeOverlaps = (overlaps: Overlap[]) =>
  overlaps.map((o) => `${o.a} and ${o.b} share ${o.volume < 10 ? o.volume.toFixed(1) : Math.round(o.volume)} mm³ around (${o.at.join(", ")})`).join("; ");

/**
 * The pieces inside each other as the program stands, but for one marked
 * `press_fit`, which presses in by design: two printed pieces, the
 * assembly's own, and a printed piece and a bought part drawn where it goes
 * (tree.ts treeBoughtOverlaps), which the print cannot make room for once it
 * is printed. Null where there is nothing to weigh: fewer than two printed
 * pieces and no bought part.
 */
export async function piecesInside(s: BuildState): Promise<Overlap[] | null> {
  const view = await assemblyView(s);
  const bought = treeBoughtOverlaps(s, view?.pieces);
  if (!view && !bought) return null;
  const pressed = view ? pressedOf(s, view.pieces) : new Set<string>();
  return [...(view?.overlaps.filter((o) => !pressed.has(o.a) && !pressed.has(o.b)) ?? []), ...((await bought) ?? []).map((o) => ({ ...o, bought: true as const }))];
}

export const overlapFault = (overlaps: Overlap[]): Diagnostic => ({
  ...fail(
    "pieces-overlap",
    "geometry",
    `pieces inside each other as the program stands: ${describeOverlaps(overlaps)} — give each its clearance, or move the one placed wrong${overlaps.some((o) => o.bought) ? "; a bought part that bites in by design, a screw that cuts its own thread, is marked press_fit = True" : ""}`,
  ),
  ...(overlaps[0] ? { at: overlaps[0].at } : {}),
});

/** Exploded view when the build is a multi-piece assembly, sharing the viewport slider's cache. */
export async function assemblyView(s: BuildState): Promise<ExplodeView | null> {
  if (!s.report?.ok || !isAssembly(s.report as CadReport)) return null;
  const view = await explodeView(s);
  return view && view.pieces.length > 1 ? view : null;
}

/** The part pulled apart: an assembly's pieces, and where `hardware` is its view with the bought parts drawn (tree.ts hardwareView), those too, so that one printed piece comes off the gear it goes on. Null where there is nothing to pull apart. */
export async function apartView(s: BuildState, hardware: BuildState | null): Promise<ExplodeView | null> {
  if (!hardware) return assemblyView(s);
  const view = await explodeView(hardware);
  return view && view.pieces.length > 1 ? view : null;
}

/** What the files made to print are made of: a piece by its name with the supports and blanks that are for it (pieces.ts Piece), or several that print in place as one unit (`together`). */
export interface PrintMesh extends Pick<Piece, "name" | "mesh" | "supports" | "blanks"> {
  together?: true;
}

/** The part's pieces by what each prints as, in the order the files made to print have them: a `print_in_place` group's together, any other by itself. */
export function printedTogether(s: BuildState, pieces: Piece[]): Array<{ name: string; pieces: Piece[]; together?: true }> {
  const groups = printInPlaceOf(s);
  const groupOf = (p: Piece) => groups.find((g) => p.statements.some((i) => g.solids.includes(i)));
  const seen = new Set<ReturnType<typeof groupOf>>();
  return pieces.flatMap((p) => {
    const g = groupOf(p);
    if (!g) return [{ name: p.name, pieces: [p] }];
    if (seen.has(g)) return [];
    seen.add(g);
    return [{ name: g.name, pieces: pieces.filter((m) => groupOf(m) === g), together: true as const }];
  });
}

/** The pieces that are printed: all but those the program says are made another way (`panel.made_by = "laser"`), which no file made to print holds. */
export function toPrint<P extends Pick<Piece, "statements">>(s: BuildState, pieces: P[]): P[] {
  const otherwise = s.shown && madeOf(s.shown)?.madeBy;
  return otherwise ? pieces.filter((p) => !p.statements.every((i) => otherwise[i])) : pieces;
}

/** The part as the files made to print have it: each piece at rest, a `print_in_place` group of them as one, or the whole of it by its document's name where it is one. */
export async function printMeshes(s: BuildState): Promise<PrintMesh[]> {
  // A stale/broken draft exports the last good build's printed solids whole.
  const stale = isStale(s);
  const view = stale ? null : await explodeView(s);
  /** Several pieces as one thing to print, with what holds them up. */
  const printed = (pieces: Piece[]): Pick<PrintMesh, "supports" | "blanks"> => {
    const [supports, blanks] = [pieces.flatMap((p) => p.supports ?? []), pieces.flatMap((p) => p.blanks ?? [])];
    return { ...(supports.length ? { supports } : {}), ...(blanks.length ? { blanks } : {}) };
  };
  if (!view || view.pieces.length === 1) {
    const made = s.shown && madeOf(s.shown);
    const whole = view
      ? toPrint(s, view.pieces).length ? partOf(s) : null
      : made?.madeBy
        ? (() => {
            const printedIds = printedSolids(made);
            const kept = printedIds.length ? [...printedIds, ...supportsIn(made)].map((i) => output(s.shown!.output, i)) : [];
            return kept.length ? joined(kept) : null;
          })()
        : partOf(s);
    return whole ? [{ name: s.title?.trim() || "part", mesh: whole, ...(!stale && printInPlaceOf(s).length ? { together: true as const } : {}), ...printed(view?.pieces ?? []) }] : [];
  }
  return printedTogether(s, toPrint(s, view.pieces)).map(({ name, pieces, together }) => ({ name, mesh: joined(pieces.map((p) => p.mesh)), ...(together ? { together } : {}), ...printed(pieces) }));
}

/** A piece as a file that says nothing of supports has it: one mesh with those made to hold it up, and each of its blanks one of its own. */
export const standing = ({ name, mesh, supports = [], blanks = [] }: PrintMesh): Array<{ name: string; mesh: Held }> => [{ name, mesh: joined([mesh, ...supports]) }, ...blanks.map((b) => ({ name: b.name, mesh: b.mesh }))];

/** Combined mesh for the active view (print layout or hardware), falling back to the build's triangles. */
export function wholeOf(s: BuildState): Held | null {
  return s.shown ? (wholePart(s) ?? triangles(s.shown)) : null;
}

/** The part as it is used: the whole of the view (`wholeOf`) without the supports made with it, which come off. */
export function partOf(s: BuildState): Held | null {
  return s.shown ? (barePart(s) ?? wholeOf(s)) : null;
}

export async function explodeView(s: BuildState): Promise<ExplodeView | null> {
  const files = s.filesId ?? "";
  const cache = cadOf(s);
  const idle = !!aheadSignal();
  if (cache.explode?.code === s.code && cache.explode.files === files && (!cache.explode.ahead || cache.explode.done || idle)) return cache.explode.view;
  const code = s.code;
  const pulling = treeExplode(s);
  if (!pulling) return null;
  const entry: NonNullable<typeof cache.explode> = { code, files, view: Promise.resolve(null), ...(idle ? { ahead: true } : {}) };
  const view = held(
    pulling.then((v) => {
      entry.done = true;
      return v;
    }),
    (mine) => cache.explode?.view === mine && delete cache.explode,
  );
  entry.view = view;
  cache.explode = entry;
  return view;
}

export interface Assembled {
  pieces: Array<{ name: string; mesh: Held; hardware?: true; explode?: Vec3 }>;
  /** Motion keyframes: times in seconds from 0, and per-piece 3×4 transform matrices in mm (null at rest). */
  motions: Array<{ name: string; times: number[]; moves: Array<Array<number[] | null>> }>;
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/** At-rest pieces (including bought hardware tagged for web toggles), explode offsets, and eased motion keyframes for visual exports (GLB). */
export async function assembled(s: BuildState): Promise<Assembled | null> {
  if (!s.shown) return null;
  const stale = isStale(s);
  const target = stale ? s : (hardwareView(s) ?? s);
  const view = stale ? null : await explodeView(target);
  if (!view || view.pieces.length < 2) return { pieces: [{ name: view?.pieces[0]?.name || (await treeNamed(s)) || "part", mesh: partOf(s)! }], motions: [] };
  const made = madeOf(s.shown);
  const rested = made?.bought ? made.pieces.length - made.bought : Infinity;
  const span = view.map.max - view.map.rest;
  const solids = view.pieces.map((p) => p.statements[0]!);
  const motions = (treeMoments(target) ?? []).map((m) => {
    const kept = m.moments.slice(0, m.moments.includes(null) ? m.moments.indexOf(null) : m.moments.length);
    const out = kept.map((at, k) => ({ time: phaseOf(m, m.from + ((m.to - m.from) * k) / (m.moments.length - 1)) * sweepSeconds(m), moves: solids.map((i) => at![i] ?? null) }));
    const frames = m.loops ? out : [...out, ...out.slice(0, -1).reverse().map((f) => ({ ...f, time: sweepSeconds(m) - f.time }))];
    return { name: m.name, times: frames.map((f) => f.time), moves: frames.map((f) => f.moves) };
  });
  const pieces = view.pieces.map(({ name, mesh, statements }) => {
    const solid = statements[0]!;
    const hardware = solid >= rested;
    const raw = view.map.statements[solid];
    const explode: Vec3 | undefined =
      raw && span > 0 && (raw[0] || raw[1] || raw[2]) ? [round3(raw[0] * span), round3(raw[1] * span), round3(raw[2] * span)] : undefined;
    return { name, mesh, ...(hardware ? { hardware: true as const } : {}), ...(explode ? { explode } : {}) };
  });
  return { pieces, motions: motions.filter((m) => m.times.length > 1) };
}

import type { Session } from "../../document/session";
import type { Build } from "../../engine/build/state";
import { layoutOf, type Made, movesOf, posesOf, printedSolids, supportsIn } from "../build123d/poses";
import { explodeView, printedTogether, printLayout, toPrint } from "../explode";
import { readMesh } from "../mesh/meshbin";
import { compose, IDENTITY, slid } from "../moves";
import { printPlates } from "../print/file";
import type { Vec3 } from "../shapes";
import { blocked, CLEAR, dot, gapSquared, scaled, type Solid, STRAIGHT, unit } from "./shape";
import type { MakeGroup } from "./types";

/**
 * Where each piece lies while it is made: on the printer's plates, as the
 * print lays them out (`…/print/plates`), each solid's own move; and flat on
 * the machine for a piece that is cut, milled or molded.
 */

type Lies = NonNullable<MakeGroup["lies"]>;

/** A plate of the print: the pieces on it, each by its solids, how many it holds in all, and where they lie. */
export interface PlateLain {
  units: number[][];
  copies: number;
  lies: Lies;
  /** What the pieces take up, from the plate's corner, mm. */
  extent: [number, number];
}

/** The box some solids are in once each has made its move. */
function movedBox(solids: readonly Solid[], of: readonly number[], move: (i: number) => readonly number[]): { min: Vec3; max: Vec3 } {
  const min: Vec3 = [Infinity, Infinity, Infinity], max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const i of of) {
    const { tris } = solids[i]!, m = move(i);
    for (let t = 0; t < tris.length; t += 3) {
      for (let k = 0; k < 3; k++) {
        const v = m[k * 4]! * tris[t]! + m[k * 4 + 1]! * tris[t + 1]! + m[k * 4 + 2]! * tris[t + 2]! + m[k * 4 + 3]!;
        if (v < min[k]!) min[k] = v;
        if (v > max[k]!) max[k] = v;
      }
    }
  }
  return { min, max };
}

/**
 * The bought solids a printed one closes in on every side, each with it: they
 * go in at a pause of its print, and no step puts them in after. One left any
 * way out goes in once the piece is made, whatever it is marked, as the
 * print's own pauses have it (engine/print/shapes.cpp).
 */
export function sealedIn(made: Made, solids: readonly Solid[]): Map<number, number> {
  const first = made.pieces.length - made.bought, props = supportsIn(made);
  const sealed = new Map<number, number>();
  for (let i = first; i < made.pieces.length; i++) {
    if (made.after?.includes(i)) continue;
    for (let h = 0; h < first && !sealed.has(i); h++)
      if (!props.has(h) && !made.madeBy?.[h] && gapSquared(solids[i]!, solids[h]!) === 0 && STRAIGHT.every((way) => blocked([solids[i]!], [solids[h]!], way) > CLEAR)) sealed.set(i, h);
  }
  return sealed;
}

/** The plates the build on screen prints on, or why there are none; null where nothing of it is printed. */
export async function platesOf(s: Session, shown: Build, made: Made, solids: readonly Solid[]): Promise<PlateLain[] | { refused: string } | null> {
  const laid = printLayout(s);
  const [plates, view] = await Promise.all([printPlates(s), explodeView(laid)]);
  if (!plates || "refused" in plates) return plates;
  const { mesh } = readMesh(plates.mesh);
  const boxes = plates.pieces.map((): { min: Vec3; max: Vec3 } => ({ min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] }));
  for (const g of mesh.groups) {
    const box = boxes[g.body];
    if (!box) continue;
    for (let i = g.start; i < g.start + g.count; i++) {
      for (let k = 0; k < 3; k++) {
        const v = mesh.positions[mesh.index[i]! * 3 + k]!;
        if (v < box.min[k]!) box.min[k] = v;
        if (v > box.max[k]!) box.max[k] = v;
      }
    }
  }
  const whole = printedSolids(made);
  const units = view
    ? printedTogether(laid, toPrint(laid, view.pieces)).map(({ name, pieces }) => ({ name, solids: pieces.flatMap((p) => p.statements), held: pieces.flatMap((p) => (p.supports ?? []).map((h) => view.solids.indexOf(h)).filter((i) => i >= 0)) }))
    : whole.length ? [{ name: "", solids: whole, held: made.supports ?? [] }] : [];
  const pose = movesOf(made.pieces.length, layoutOf(posesOf(shown)) ?? {});
  const move = (i: number) => pose[i] ?? IDENTITY;
  const sealed = sealedIn(made, solids);
  const boxed = units.map((u) => movedBox(solids, [...u.solids, ...u.held], move));
  const alike = (a: { min: Vec3; max: Vec3 }, b: { min: Vec3; max: Vec3 }) => [0, 1, 2].every((k) => Math.abs(a.max[k]! - a.min[k]! - (b.max[k]! - b.min[k]!)) < 0.3);
  const out = plates.plates.map((): PlateLain => ({ units: [], copies: 0, lies: [], extent: [0, 0] }));
  const lain = new Set<number>();
  // Each by its own name first, so a copy the print adds never takes the place of a piece of the assembly.
  const placed = [...plates.pieces.keys()].sort((a, b) => Number(units.some((u) => u.name === plates.pieces[b]!.name)) - Number(units.some((u) => u.name === plates.pieces[a]!.name)));
  for (const k of placed) {
    const piece = plates.pieces[k]!, box = boxes[k]!, plate = out[piece.plate]!, { origin } = plates.plates[piece.plate]!;
    plate.copies++;
    plate.extent = [Math.max(plate.extent[0], box.max[0] - origin[0]), Math.max(plate.extent[1], box.max[1] - origin[1])];
    const fits = (u: number) => !lain.has(u) && alike(boxed[u]!, box);
    const u = [...units.keys()].find((i) => fits(i) && (units.length === 1 || units[i]!.name === piece.name)) ?? [...units.keys()].find(fits);
    if (u === undefined) continue;
    lain.add(u);
    const to = slid([box.min[0] - boxed[u]!.min[0] - origin[0], box.min[1] - boxed[u]!.min[1] - origin[1], box.min[2] - boxed[u]!.min[2]]);
    const { solids: own, held } = units[u]!;
    plate.units.push(own);
    for (const i of [...own, ...held]) plate.lies.push({ solid: i, move: compose(to, move(i)) });
    for (const [i, host] of sealed) if (own.includes(host)) plate.lies.push({ solid: i, move: compose(to, move(host)), with: host });
  }
  return out;
}

/** `turn` with its box's middle at 0, 0 and its lowest point at z = 0. */
function stood(solids: readonly Solid[], of: readonly number[], turn: readonly number[]): { move: number[]; size: Vec3 } {
  const { min, max } = movedBox(solids, of, () => turn);
  return { move: compose(slid([-(min[0] + max[0]) / 2, -(min[1] + max[1]) / 2, -min[2]]), turn), size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]] };
}

/** The turn that brings `up` straight up, and `side`, as far as it is square to it, across. */
function turnTo(up: Vec3, side: Vec3): number[] {
  const along = dot(side, up);
  const u = unit([side[0] - along * up[0], side[1] - along * up[1], side[2] - along * up[2]]);
  return [...u, 0, up[1] * u[2] - up[2] * u[1], up[2] * u[0] - up[0] * u[2], up[0] * u[1] - up[1] * u[0], 0, ...up, 0];
}

/** Any way square to `v`. */
const square = (v: Vec3): Vec3 => (Math.abs(v[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]);

const largestOf = (solids: readonly Solid[], of: readonly number[]): Solid => of.map((i) => solids[i]!).reduce((a, b) => (b.tris.length > a.tris.length ? b : a));

/** Flat on its largest face, that face's side nearer up as it is built still up, its longer side across. */
function flat(solids: readonly Solid[], of: readonly number[]): { move: number[]; size: Vec3 } {
  const { faces, axis } = largestOf(solids, of);
  const way = faces[0] ?? axis?.along ?? [0, 0, 1];
  const up = way[2] < -1e-6 ? scaled(way, -1) : way;
  const turn = turnTo(up, faces.find((f) => Math.abs(dot(f, up)) < 0.01) ?? square(up));
  const lying = stood(solids, of, turn);
  return lying.size[1] > lying.size[0] ? stood(solids, of, compose([0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0], turn)) : lying;
}

/** Where a piece lies to be cut, milled or molded: as the program lays it out, or else flat, its middle at 0, 0. */
export function lyingFlat(solids: readonly Solid[], of: readonly number[], pose: readonly number[] | undefined): Lies {
  const { move } = pose ? stood(solids, of, pose) : flat(solids, of);
  return of.map((solid) => ({ solid, move }));
}

/** Taller than this many times its narrower side, and a piece is laid down on the bench rather than stood. */
const TIPS = 3;

/**
 * How a thing stands by itself on the bench, its middle at 0, 0: a piece the
 * person made the way up it is in the part, or as it was made, where that
 * would not tip over; a screw or a rod on its side, a nut or an insert on
 * its end, anything else flat.
 */
export function resting(solids: readonly Solid[], of: readonly number[], { bought, made }: { bought: boolean; made?: readonly number[] }): number[] {
  const steady = ({ size }: { size: Vec3 }) => size[2] <= TIPS * Math.min(size[0], size[1]);
  const { axis } = largestOf(solids, of);
  // Only single-solid axial hardware (screws, rods, nuts, inserts) aligns to its cylinder axis; multi-solid bought assemblies rest upright or flat.
  if (bought && of.length === 1 && axis) {
    const on = stood(solids, of, turnTo(axis.along, square(axis.along)));
    // On its side it points away, so a row of them reads as a row; its head is told by which end is up in the part.
    return on.size[2] > 1.2 * Math.max(on.size[0], on.size[1]) ? stood(solids, of, compose([1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0], turnTo(axis.along[2] < -1e-6 ? scaled(axis.along, -1) : axis.along, square(axis.along)))).move : on.move;
  }
  const asBuilt = stood(solids, of, IDENTITY);
  if ((!bought || of.length > 1) && steady(asBuilt)) return asBuilt.move;
  const asMade = made && stood(solids, of, made);
  if (asMade && steady(asMade)) return asMade.move;
  const lying = flat(solids, of);
  return lying.size[2] < asBuilt.size[2] ? lying.move : asBuilt.move;
}

/** The size of a piece as it lies, mm: its longer side, the other, and how thick it is. */
export function sizeLying(solids: readonly Solid[], lies: Lies): Vec3 {
  const by = new Map(lies.map((l) => [l.solid, l.move]));
  const { min, max } = movedBox(solids, [...by.keys()], (i) => by.get(i)!);
  return [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
}

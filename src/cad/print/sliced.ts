import type { Hurried } from "./jobs";

/**
 * What came of slicing a print, plate by plate (slice.ts), and what its
 * plates come to together: types and sums alone, which the page reads too.
 */

/** A plate's toolpaths as its slice keeps them, the bytes apart: how many layers and points the preview draws, and the top of the highest, mm above the bed, where the print ends (bill.ts shortOf); or why it draws none. */
export type KeptToolpaths = { layers: number; points: number; top: number } | { refused: string };

/**
 * A plate as sliced: what names its slice, which another file's does not
 * share; how long it prints, seconds; its grams of each project filament,
 * in `T`-index order; what the slicer warned of on it; how many times it
 * changes filament, and the grams those changes waste, flushed out of the
 * nozzle and laid down as the prime tower, all filaments together
 * (engine/print/gcode.cpp); where it goes up faster than its filament sets
 * (bill.ts hurriedOf); its toolpaths; and the thinnest and thickest layer,
 * where the file varies them (agpl/layers.cpp) and the slicer slices by
 * that instead of its process's height.
 */
export interface SlicedPlate {
  key: string;
  seconds: number;
  grams: number[];
  warning?: string;
  swaps: number;
  flushed: number;
  tower: number;
  hurried: Hurried[];
  toolpaths: KeptToolpaths;
  varied?: [number, number];
}

/** What came of slicing a plate: the slice; the slicer's refusal, in its own words with ours where they say more; that it ran and did not finish, out of time or with its box gone, so that asking again may; or that it is at it. */
export type PlateSlicing = { sliced: SlicedPlate } | { refused: string } | { stopped: string } | { slicing: true };

/** What a print's plates are sliced with, and what came of each so far. */
export interface Slices {
  /** "OrcaSlicer 2.4.2". */
  slicer: string;
  /** The presets they are sliced with, by name: the printer, its process, and each filament's once. */
  printer: string;
  process: string;
  filaments: string[];
  /** The build plate they are sliced on: the one the person picked, else the printer's own, else the one OrcaSlicer's app gives a printer whose model names none: "Textured PEI Plate". */
  bed: string;
  /** The layer height they are sliced at, mm, and the first layer's, from the process (`print.slicerPresets`): where a color can start and stop. */
  layers: { height: number; first: number };
  /**
   * Project filaments in exact 0-based `T`-index order (matching `ams_mapping`
   * indices in Bambu `project_file`), without deduplication, sorting, or
   * dropping 0 g entries: each by its preset's name without the printer's
   * ("Bambu PETG HF"), its kind as the file names it, which is what a printer
   * says of a spool of it ("PETG", "TPU-AMS"), and its color, null where the
   * program set none.
   */
  projectFilaments: ProjectFilament[];
  /** Each plate, in order; null where nobody has sliced it yet. */
  plates: Array<PlateSlicing | null>;
}

interface ProjectFilament {
  index: number;
  material: string;
  type: string;
  color: string | null;
}

/** A print's slices; or why none of it is sliced, `own` where it never will be, the printer being another than the slicer's profiles have, given by its bed alone (chosen.ts). */
export type Slicing = Slices | { unavailable: string; own?: true };

/** A print's slices, of what is asked of them; none where it cannot be sliced, or nothing is known of it yet. */
export const slicesIn = (slicing: Slicing | null | undefined): Slices | null => (slicing && "plates" in slicing ? slicing : null);

/** A plate's slice, by its place from 0; none where it has none. */
export const sliceAt = (slicing: Slicing | null | undefined, at: number): SlicedPlate | undefined => {
  const plate = slicesIn(slicing)?.plates[at];
  return plate && "sliced" in plate ? plate.sliced : undefined;
};

/** The plates that are sliced, each with its place among them all, from 0. */
export const slicedPlates = (slicing: Slicing | null | undefined): Array<{ at: number; plate: SlicedPlate }> =>
  (slicesIn(slicing)?.plates ?? []).flatMap((_, at) => {
    const plate = sliceAt(slicing, at);
    return plate ? [{ at, plate }] : [];
  });

/** Whether every plate is sliced, so what they come to is the whole print's. */
export const allSliced = (slicing: Slicing | null | undefined): boolean => {
  const slices = slicesIn(slicing);
  return !!slices?.plates.length && slicedPlates(slices).length === slices.plates.length;
};

/** What is said of a plate, by its place from 0, named by its number where the print has several. */
export const ofPlate = ({ plates }: Slices, at: number, said: string): string => (plates.length > 1 ? `plate ${at + 1}: ${said}` : said);

/** The slicer's refusals, a plate each. */
export const refusalsOf = (slices: Slices): string[] => slices.plates.flatMap((p, at) => (p && "refused" in p ? [ofPlate(slices, at, p.refused)] : []));

/** Why the slicer did not finish what it ran on, a plate each: asked again, it may. */
export const stopsOf = (slices: Slices): string[] => slices.plates.flatMap((p, at) => (p && "stopped" in p ? [ofPlate(slices, at, p.stopped)] : []));

/** A filament's grams over some plates, the purge and the prime tower included. */
interface SpoolUse {
  material: string;
  type: string;
  color: string | null;
  grams: number;
}

/** What some of a print's sliced plates come to together. */
export interface Totals {
  seconds: number;
  grams: number;
  swaps: number;
  /** Grams flushed out of the nozzle between filaments, and laid down as prime towers. */
  flushed: number;
  tower: number;
  /** A row for each spool, most first. */
  filament: SpoolUse[];
}

/** What `plates` come to together: every sliced one, unless told which. */
export function totalsOf(slices: Slices, plates: readonly SlicedPlate[] = slicedPlates(slices).map((p) => p.plate)): Totals {
  const sum = (of: (p: SlicedPlate) => number) => plates.reduce((n, p) => n + of(p), 0);
  const spools = new Map<string, SpoolUse>();
  for (const { index, material, type, color } of slices.projectFilaments) {
    const grams = sum((p) => p.grams[index] ?? 0);
    const spool = spools.get(`${material} ${color}`);
    if (spool) spool.grams += grams;
    else spools.set(`${material} ${color}`, { material, type, color, grams });
  }
  const filament = [...spools.values()].filter((f) => f.grams > 0).sort((a, b) => b.grams - a.grams);
  return { seconds: sum((p) => p.seconds), grams: filament.reduce((n, f) => n + f.grams, 0), swaps: sum((p) => p.swaps), flushed: sum((p) => p.flushed), tower: sum((p) => p.tower), filament };
}

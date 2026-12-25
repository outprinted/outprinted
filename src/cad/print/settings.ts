import type { Changed } from "./options";

/**
 * What a program asks of the print, as print reads it (group.ts
 * printSettings) and the Bambu project carries it (engine/print/project.cpp): a file of
 * types and constants alone, which print's jobs are sent.
 */

/** The materials the export has a filament preset for (engine/print/project.cpp): TPU is Bambu's 95A, TPU for AMS its 68D one that feeds through an AMS. */
export const MATERIALS = ["PLA", "PETG", "TPU", "TPU for AMS", "ASA"] as const;
export type Material = (typeof MATERIALS)[number];

/** Print sequence modes supported in `# [Print]`: layer by layer (default) or sequential one object after another. */
export const PRINT_SEQUENCES = ["by layer", "by object"] as const;
type PrintSequence = (typeof PRINT_SEQUENCES)[number];

/** Per-piece slicer overrides read from `# [Print]` (`walls_<piece>`, `infill_<piece>`, `plate_<piece>`). */
export interface PieceOverride {
  /** Walls all round for this piece, as a count; unset, the print's `walls` or the slicer's. */
  walls?: number;
  /** Sparse infill for this piece, percent; unset, the print's `infill` or the slicer's. */
  infill?: number;
  /** Preferred 1-based build plate number for this piece; unset, placed automatically. */
  plate?: number;
}

export interface PrintSettings {
  /** Every filament's material but those of a part the program gives a material of its own (a mark of its language's, which print's half reads off the part); unset, a settings file's filaments, else PLA. */
  material?: Material;
  /** The material the supports print in, on a filament of its own, where it is not the part's: the whole support under TPU, the interface under PETG (PLA, which does not bond to them). Only with `supports`; group.ts leaves it out otherwise. */
  supportMaterial?: Material;
  /** Collapse every piece and painted face onto one filament of the print's material so the print goes on one plate with zero swaps while keeping CAD colors in the viewport. */
  singleColor?: boolean;
  /** Print sequence: "by layer" (default) or "by object" to finish each piece before starting the next, spacing objects for printhead clearance. */
  printSequence?: PrintSequence;
  /** Walls all round, as a count; unset, the slicer's. */
  walls?: number;
  /** Sparse infill, percent; unset, the slicer's. */
  infill?: number;
  /** A brim round the first layer, or none; unset, the slicer decides. */
  brim?: boolean;
  /** Supports under overhangs, or none; unset, the slicer's (none). */
  supports?: boolean;
  /** Top surfaces ironed flat, or not; unset, the slicer's (not). */
  ironing?: boolean;
  /** Layers thin where the surface is near flat and thick where it is steep (agpl/layers.cpp), or one height throughout; unset, the slicer's (one). */
  variableLayers?: boolean;
  /** The layer height, mm, within what the nozzle lays; unset, the process's (0.2, or a settings file's). */
  layerHeight?: number;
  /** A Bambu Studio or OrcaSlicer project among the program's files, by its path, whose print settings the print starts from. */
  slicerSettings?: string;
  /** Heights, in the program's coordinates as laid out to print, where each piece they pass through pauses before its first layer above: for what goes in that the print does not close over, an insert under a span printed on it. */
  pauses?: number[];
  /** How many of a piece to print, 0 to leave it off, by the setting that counts it (`COUNT`); unset, as many as the program makes. */
  counts?: Record<string, number>;
  /** Per-piece slicer overrides (`walls_<piece>`, `infill_<piece>`, `plate_<piece>`), keyed by the piece's slug (`pieceSlug`). */
  overrides?: Record<string, PieceOverride>;
}

/** What of its print a part is measured by: the layer its walls are held to, mm, and the material its overhangs are. */
export interface PrintedAs {
  layer: number;
  material: Material;
}

/** What print's jobs are asked for: what the program asks of the print, and over it what the person set on the Print tab (choices.ts PrintChoices), which the engine lays over it (engine/print/printing.cpp). */
export interface AskedSettings extends PrintSettings {
  process?: string;
  bed?: string;
  changed?: Changed;
  filaments?: Record<string, { preset?: string; changed?: Changed }>;
  overrides?: Record<string, PieceOverride & { changed?: Changed }>;
}

/** The build plates the slicer tells apart, by its own names of them: each filament prints at a temperature of its own on each. */
export const BEDS = ["Textured PEI Plate", "High Temp Plate", "Supertack Plate", "Cool Plate", "Textured Cool Plate", "Engineering Plate"] as const;

/** A piece's slug in `# [Print]` per-piece settings: lowercase, each run of anything but a letter or a digit one `_` (engine/print/shapes.cpp `piece_key`). */
const PIECE_SLUG = "[a-z0-9]+(?:_[a-z0-9]+)*";

/** A setting that counts a piece: `count_` and the piece's name as the bill's row has it (engine/print/shapes.cpp `count_setting`, which names it). */
export const COUNT = new RegExp(`^count_${PIECE_SLUG}$`);

/** Per-piece override settings in `# [Print]`: `walls_<piece>`, `infill_<piece>`, `plate_<piece>`. */
export const PIECE_WALLS = new RegExp(`^walls_${PIECE_SLUG}$`);
export const PIECE_INFILL = new RegExp(`^infill_${PIECE_SLUG}$`);
export const PIECE_PLATE = new RegExp(`^plate_${PIECE_SLUG}$`);

/** How many of a piece a count asks for. */
export const COUNTS = { least: 0, most: 100 } as const;

/** Valid 1-based plate numbers for `plate_<piece>`. */
export const PLATES = { least: 1, most: 99 } as const;

/** A whole piece slug. */
export const SLUG = new RegExp(`^${PIECE_SLUG}$`);

/** The piece slug from a `count_<slug>` setting name. */
export const pieceSlug = (countSetting: string): string => countSetting.slice("count_".length);

/** Which per-piece override `name` sets and its piece slug; undefined for anything else. */
export function parseOverride(name: string): { field: keyof PieceOverride; slug: string } | undefined {
  if (PIECE_WALLS.test(name)) return { field: "walls", slug: name.slice("walls_".length) };
  if (PIECE_INFILL.test(name)) return { field: "infill", slug: name.slice("infill_".length) };
  if (PIECE_PLATE.test(name)) return { field: "plate", slug: name.slice("plate_".length) };
  return undefined;
}

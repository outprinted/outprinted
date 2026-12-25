import type { ParsedMesh } from "../mesh/triangles";
import type { MeshNames } from "../mesh/names";
import { boxJobs } from "../../engine/build/box";
import type { Changed } from "./options";
import type { FilamentIdEntry, Layers, OwnPrinter, Printer } from "./printers";
import type { Region } from "./region";
import type { AskedSettings, PrintSettings } from "./settings";

/** Native engine print & slicer job RPC types (`print.*`, implemented in `engine/print/`). */

/** A piece to print, as the export has it (explode.ts PrintMesh): its mesh, the supports made to hold it up, which print with it and come off, the blanks laid into it at a pause (pieces.ts Piece), and whether it is several that print in place. */
interface PrintedMesh {
  name: string;
  mesh: ParsedMesh;
  supports?: ParsedMesh[];
  blanks?: Array<{ name: string; mesh: ParsedMesh; inside: ParsedMesh; z?: number }>;
  together?: boolean;
}

/** What a print is made of: the pieces as the export has them, the program's bought parts drawn where they go (all in one mesh, or none), the printer it is for (chosen.ts), the printers and layers the export knows (printers.ts), what the program and the person ask of the print, the settings file the program names (`slicer_settings`), by its path, with its bytes, and for a test print the box it is of, each piece cut to what of it lies inside (engine/print/printing.cpp `within`). */
export interface PrintInput {
  /** The app's name, which a file for no printer names as what wrote it (the brand's). */
  maker: string;
  meshes: PrintedMesh[];
  hardware: ParsedMesh | null;
  printer?: Printer | OwnPrinter;
  /** The printers a settings file may be for, which its print is laid out on where no printer is named. */
  printers: readonly Printer[];
  /** Material-to-filament ID table shared with Bambu spool fallback naming (`printers.ts BAMBU_FILAMENTS`). */
  filamentIds: readonly FilamentIdEntry[];
  layers: Layers;
  settings: AskedSettings;
  slicerFile?: { path: string; bytes: Uint8Array };
  region?: Region;
}

/** Where a print's settings came from, as the Print tab says it: the settings file, the printer and process it was made for, the settings it changed that the print keeps, and what of it the print does not keep. */
export interface SettingsFrom {
  path: string;
  printer: string;
  process: string;
  changed: string[];
  notes: string[];
}

/** A piece within the bed that leaves its plate's prime tower no room: by its name, and the tower's room and gap, mm. */
export interface Crowded {
  piece: string;
  room: number;
  gap: number;
}

/** A plate as a project of its own, which is how it is sliced: what that holds whatever its dates (`content`, a hash), the piece that crowds its prime tower, and the thinnest and thickest layer of the layer profiles it carries, mm, where it varies them. */
export interface PlateToSlice {
  content: string;
  crowded?: Crowded;
  varied?: [number, number];
}

/** A way out of a piece, as it stands on the plate: up, down to the bed, or along x or y of the plate. */
type Way = "up" | "down" | "+x" | "-x" | "+y" | "-y";

/** A bought part drawn where the print does not close over it, so nothing pauses for it: the piece it lies in, by its name, and the ways out of it, or no piece. */
export interface LoosePart {
  piece: string | null;
  open: Way[];
}

/** Where an object needs holding up: the layer's top above the object's bottom, its middle where the object is laid out, how much, and how far a cantilever reaches. */
interface SupportSpot {
  kind: "floating" | "cantilever";
  z: number;
  at: [number, number];
  area: number;
  reach?: number;
}

/** What the slicer will say of an object with supports off (agpl/support.cpp). */
export interface ObjectSupport {
  name: string;
  /** Its lowest z as laid out, which its spots' heights are measured from. */
  bottom: number;
  /** What it warns of; null when it slices without a word. */
  warning: "floating regions" | "floating cantilever" | null;
  /** The floating regions, and the cantilevers reaching past the warning's 6 mm, lowest first. */
  spots: SupportSpot[];
  /** The object is not a closed solid, so it cannot be cut into layers. */
  unread?: true;
}

/** A way a piece stands: its support's area and its height, mm² and mm, and how much of it lies on the bed. */
interface Stance {
  support: number;
  height: number;
  footing: number;
}

/** A piece that prints with much less support turned: as laid out, and turned. */
export interface Turn {
  name: string;
  laid: Stance;
  turned: Stance & { by: string; down: string };
}

/** A piece that may tip over as it prints, standing as laid out: its height and the narrowest width of what it stands on, mm, and how far its center of mass stands past the edge of that, where it does. */
export interface Tipping {
  name: string;
  height: number;
  base: number;
  past?: number;
}

/** The process a print is sliced by: its preset, and the layer height and first layer it comes to, mm, with what is changed of it. */
export interface PrintProcess {
  name: string;
  height: number;
  first: number;
}

/**
 * A filament the print prints in, one a color and material: what the person's
 * pick of it is kept by (choices.ts `filaments`), its color, null where the
 * program set none, its material and the preset it prints with, what the
 * program's settings file changes of that, the plates it prints on, from 0,
 * and whether it is the supports' alone.
 */
export interface PrintFilament {
  key: string;
  color: string | null;
  material: string;
  preset: string;
  asked: Changed;
  plates: number[];
  support?: true;
}

/** A piece the person sets on its own, each copy of it with it: its slug (choices.ts `pieces`), its name, what each copy is called, by the program and on its plate, what the program asks of it alone, and the plates it stands on, from 0. */
export interface PrintPiece {
  key: string;
  name: string;
  names: string[];
  asked: Changed;
  plates: number[];
}

/** A print's plates on its printer's bed, mm, and the pieces larger than that, each with its size, mm. `asked` is what each setting of the whole print is where the person does not set it and the process is not asked either: the program's, and its settings file's. */
interface PlannedPrint {
  printer: string | null;
  bed?: [number, number, number];
  from?: SettingsFrom;
  /** None for no printer, or one given by its bed alone. */
  process?: PrintProcess;
  asked: Changed;
  filaments: PrintFilament[];
  pieces: PrintPiece[];
  /** Of each mesh of the input, the plates it prints on, from 0, none where it is left off, and the thickest layer any of it is cut into, mm: the print's, one set of a piece alone, or one a settings file varies it to. */
  meshes: Array<{ plates: number[]; layer: number }>;
  plates: PlannedPlate[];
  loose: LoosePart[];
  unpaused: number[];
  oversize: Array<{ piece: string; size: [number, number, number] }>;
}

/** The plates as the viewport shows them side by side: where each stands, the corner of its prime tower on it and how wide that is, mm, where it prints one, and the mesh of its pieces (the core's mesh format), each a body of it by its place in `pieces`. */
interface PlatesMesh {
  plates: Array<{ origin: [number, number]; tower?: [number, number, number] }>;
  pieces: Array<{ name: string; key: string; plate: number }>;
  mesh: Uint8Array;
}

/** The kinds of presets the slicer's profiles have, as they name them. */
export const PRESET_KINDS = ["machine", "process", "filament"] as const;
export type PresetKind = (typeof PRESET_KINDS)[number];

/** What the person picks from for a printer, as the slicer's profiles name them: a process and a filament preset, and the build plate it prints on, none where the plates are its maker's own (settings.ts BEDS). */
export interface PresetsFor {
  processes: Array<{ name: string; height: number }>;
  filaments: Array<{ name: string; type: string; maker: string }>;
  beds: string[];
}

/** One plate of the Bambu project, as the Print tab shows it: its pieces, its pauses with what goes in at each, pictured, the plate pictured, and its pieces' warnings and better ways down. */
interface PlannedPlate {
  pieces: string[];
  pauses: Array<{ z: number; pieces: string[]; parts: number; colors: number; picture: string | null }>;
  picture: string | null;
  support: ObjectSupport[];
  /** Its pieces that would print with much less support another way down. */
  turns: Turn[];
  /** Its pieces that may tip over as they print: none tall on a narrow footing where the print has a brim, nor any whose weight stands past it where it has supports, which reach the bed under it. */
  tips: Tipping[];
}

/** One row of the pieces to print: an object of the 3MF, and how many of it there are, as the program makes them or as its count sets, 0 where it is left off. */
export interface PrintedRow {
  name: string;
  count: number;
  /** The setting in the program's `# [Print]` group that counts it (settings.ts COUNT); none where its name has no letter or digit to name one by. */
  setting?: string;
  /** Its colors, "#rrggbb", or null where the program set none; the one with most material first. */
  colors: Array<string | null>;
  /** Its bounding box, mm. */
  size: [number, number, number];
}

/** A preset of OrcaSlicer's profiles, merged with its parents. */
export type Preset = Record<string, unknown> & { name: string; inherits?: string };

/** A path in the run's folder, as a job of a run's `after` reads it, which the run named with `written` (the core's held.ts). */
type RunPath = string & { readonly inRun: true };

/** What OrcaSlicer's result.json says, each plate's warning as its log has it (slice.ts warnedOf). */
interface SlicerResult {
  return_code?: number;
  error_string?: string;
  plate_index?: number;
  sliced_plates?: Array<{ id: number; warning_message?: string }>;
}

/**
 * What OrcaSlicer wrote that a slice is read from: its result, what each
 * plate's G-code says by plate id (`Plate`), and for a slice it refused,
 * its log (`log`). Kept as it is (outputs.ts) and read by the code of the
 * day.
 */
export interface SlicerRun<Paths = Toolpaths> {
  result: SlicerResult;
  plates: Record<number, Plate<Paths>>;
  /**
   * The end of what its command line logged of a slice it refused, which
   * says more than its result: of a G-code conflict, the result's words are
   * its app's advice to move the wipe tower, there or not, and the log's
   * name the two objects whose paths cross (slice.ts refusal). Its errors and
   * warnings, a few lines, which it logs into the folder it starts in;
   * none where it logged nothing.
   */
  log?: string;
}

/**
 * What one plate's G-code says: how long it prints, seconds, as its header
 * estimates it; the grams of each filament slot (T0 first), as its closing
 * lines total them; what changing filament spends, which no line of it
 * sums: how many times it loads another filament, and the grams pushed out
 * between OrcaSlicer's `; FLUSH_START` and `; FLUSH_END` marks, or by the
 * printer's own firmware between its `; VFLUSH_START` and `; VFLUSH_END`,
 * and laid down as the prime tower, all filaments together, each weighed as
 * the slicer weighs it on the plate (engine/print/gcode.cpp); where it goes
 * up faster than its filament sets; and its toolpaths, as the Print tab's
 * preview draws them (`Toolpaths`).
 */
export interface Plate<Paths = Toolpaths> {
  seconds: number;
  grams: number[];
  swaps: number;
  flushed: number;
  tower: number;
  hurried: Hurried[];
  toolpaths: Paths;
}

/**
 * A stretch of layers each printed in a fraction of the time its filament
 * asks for to set, though the slicer has slowed it as far as the filament
 * lets it, as the last millimeters of a pin are where nothing else prints
 * at their height: its bottom and top over the bed, mm, how long a layer
 * takes and is asked to take, seconds, the filament (its `T` index), and
 * the objects printed in it.
 */
export interface Hurried {
  from: number;
  to: number;
  seconds: number;
  asked: number;
  tool: number;
  pieces: string[];
}

/**
 * A plate's toolpaths as its G-code lays them down, layer by layer
 * (engine/print/gcode.cpp): how many layers and points, the highest layer's top
 * in mm, and the bytes the preview draws (toolpaths.ts reads them), which
 * slice.ts keeps apart from the rest; or why the plate is not drawn.
 */
type Toolpaths = { layers: number; points: number; top: number; bytes: Uint8Array } | { refused: string };

/** Print's half of the engine's jobs, as they are asked (engine/print/print.cpp). */
export type PrintJobs = {
  /** The Bambu Studio project of a print, or why it cannot be written; null for a print of nothing. */
  bambuFile(input: PrintInput): { file: Uint8Array } | { refused: string } | null;
  /** The plates of a print as each is sliced, and the project settings they share, which have no printer where the print has none to slice for. */
  slicePlates(input: PrintInput): { project: Record<string, unknown>; plates: PlateToSlice[] } | { refused: string } | null;
  /** The project of one plate alone, by its place from 0; null where the print has none there. */
  plateFile(input: PrintInput, plate: number): { file: Uint8Array } | { refused: string } | null;
  /** A print laid out, pictured, with its plates' pauses, warnings and better ways down, the bought parts nothing pauses for and the heights asked to pause at that no piece passes; or why there is none. */
  printPlanOf(input: PrintInput): PlannedPrint | { refused: string } | null;
  platesMesh(input: PrintInput): PlatesMesh | { refused: string } | null;
  /** The pieces to print, from the meshes the 3MF's objects are made of, as many of each as the program counts. */
  printedOf(meshes: PrintedMesh[], counts?: PrintSettings["counts"]): PrintedRow[];
  /** The presets a slice of a Bambu project takes, by the names its project settings give them (a filament the profiles lack by its name, the one of its family they give the printer), merged, with the settings it changed from each set over them; the plate the printer ships with; and the layer height and first layer its process slices at, mm. Or the names the profiles lack. */
  slicerPresets(release: string, project: Record<string, unknown>): { machine: Preset; process: Preset; filaments: Preset[]; bed: string; layers: { height: number; first: number } } | { missing: Array<{ kind: string; name: string }> };
  /** What the person picks from for a printer, by its machine preset's name, its build plates of `beds`. */
  presetsFor(release: string, printer: string, beds: readonly string[]): PresetsFor;
  /** A preset's settings, merged with its parents'; null where the profiles have none of that name for the printer's maker. */
  presetValues(release: string, printer: string, kind: PresetKind, name: string): Record<string, unknown> | null;
  /** Filaments by the id the profiles give each, which a printer reports of a spool, named as their presets name them without the printer's. */
  filamentNamed(release: string, ids: string[]): Record<string, string>;
  /** What OrcaSlicer wrote into the folder `out`, and of a refusal its `log`, read; null where it wrote no result. */
  slicerRun(out: RunPath, log: RunPath): SlicerRun | null;
};

export const printJobs = boxJobs<PrintJobs, MeshNames>("print");

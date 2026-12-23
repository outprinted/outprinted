import type { Material } from "./settings";

/**
 * The printers the export prints for, which the person picks theirs from
 * (the Print tab, Settings), and the layers their nozzle lays: what the
 * server checks a program's printer and layer height against (file.ts,
 * group.ts), and sends with each print to print's half of the engine
 * (jobs.ts PrintInput), which lays a print out on them.
 */

/** Which filament preset family Bambu Lab printers slice with: "auto" follows the loaded spool's brand (else Bambu's preset), "generic" uses Generic presets, "bambu" uses Bambu's own presets. */
export const FILAMENT_PROFILES = ["auto", "generic", "bambu"] as const;
export type FilamentProfile = (typeof FILAMENT_PROFILES)[number];

/**
 * A printer the slicer has presets for: who makes it and what the person
 * calls it, as the picker lists it, the name of its machine preset, which
 * the project and the slicer know it by, its bed, the process it starts
 * from, per material the filament preset its maker ships for it (and for
 * Bambu Lab printers, the matching Generic filament presets in `genericFilaments`),
 * and the layers that process and its nozzle lay where they are not `LAYERS`.
 */
export interface Printer {
  make: string;
  model: string;
  name: string;
  /** Width, depth and height of what it prints, mm. */
  bed: [number, number, number];
  print: string;
  filaments: Partial<Record<Material, string>>;
  genericFilaments?: Partial<Record<Material, string>>;
  layers?: Layers;
  /** Number of physical nozzles (defaults to 1; 2 on dual-nozzle printers like H2D/X2D). */
  nozzles?: number;
}

/** The layers a process prints and a nozzle lays, mm: its layer and its first, and the thinnest and thickest. */
export type Layers = { readonly height: number; readonly first: number; readonly min: number; readonly max: number };

/** The make whose printers Bambu Studio opens a project for, and whose presets the slicer's profiles copy from it. */
export const BAMBU_LAB = "Bambu Lab";

/** What the picker calls a printer the list does not have. */
export const ANOTHER = "Another printer";

/** A printer of the person's own that the list does not have, given by its bed alone (`ANOTHER`): laid out on, and not sliced, as the slicer here has no presets for it. */
export interface OwnPrinter {
  name: typeof ANOTHER;
  bed: [number, number, number];
}

/** The least and most a typed bed may measure each way, mm: a bed smaller is a typing slip, and none larger is sold for a home. */
export const BED_MM = { least: 50, most: 1000 } as const;

/** A printer the person picked, kept for this computer (store/setup.ts): one of the list, by its preset's name, or another by its bed. */
export type PrinterPick = { name: string } | { bed: [number, number, number] };

/**
 * Bambu Lab printers (single- and dual-nozzle), by the names Bambu Studio's
 * presets carry (resources/profiles/BBL), each filament preset the one whose
 * compatible_printers names the printer. Bambu has no ASA preset for the open
 * A1 mini and A2L.
 *
 * Then other makers' printers, as OrcaSlicer's profiles name them
 * (resources/profiles/<maker>, scripts/orcaslicer/setup.sh), with a 0.4 mm
 * nozzle and one tool: each its bed as its machine preset gives it
 * (printable_area, printable_height), its maker's 0.2 mm process, the
 * machine's own default where it is one, and per material its maker's
 * generic filament for it, else the generic one of the library every
 * printer prints (OrcaFilamentLibrary, "@System"), and its nozzle's layers.
 * A Voron's filaments are the library's, as its profiles have none.
 */
export const PRINTERS: Printer[] = [
  { make: "Bambu Lab", model: "A1", name: "Bambu Lab A1 0.4 nozzle", bed: [256, 256, 256], print: "0.20mm Standard @BBL A1", filaments: { PLA: "Bambu PLA Basic @BBL A1", PETG: "Bambu PETG HF @BBL A1", TPU: "Bambu TPU 95A HF @BBL A1", "TPU for AMS": "Bambu TPU for AMS @BBL A1", ASA: "Bambu ASA @BBL A1 0.4 nozzle" }, genericFilaments: { PLA: "Generic PLA @BBL A1", PETG: "Generic PETG @BBL A1", TPU: "Generic TPU @BBL A1", "TPU for AMS": "Generic TPU for AMS @BBL A1", ASA: "Generic ASA @BBL A1" } },
  { make: "Bambu Lab", model: "A1 mini", name: "Bambu Lab A1 mini 0.4 nozzle", bed: [180, 180, 180], print: "0.20mm Standard @BBL A1M", filaments: { PLA: "Bambu PLA Basic @BBL A1M", PETG: "Bambu PETG HF @BBL A1M", TPU: "Bambu TPU 95A HF @BBL A1M", "TPU for AMS": "Bambu TPU for AMS @BBL A1M" }, genericFilaments: { PLA: "Generic PLA @BBL A1M", PETG: "Generic PETG @BBL A1M", TPU: "Generic TPU @BBL A1M", "TPU for AMS": "Generic TPU for AMS @BBL A1M" } },
  { make: "Bambu Lab", model: "A2L", name: "Bambu Lab A2L 0.4 nozzle", bed: [330, 320, 325], print: "0.20mm Standard @BBL A2L", filaments: { PLA: "Bambu PLA Basic @BBL A2L 0.4 nozzle", PETG: "Bambu PETG HF @BBL A2L", TPU: "Bambu TPU 95A HF @BBL A2L", "TPU for AMS": "Bambu TPU for AMS @BBL A2L" }, genericFilaments: { PLA: "Generic PLA", PETG: "Generic PETG", TPU: "Generic TPU", "TPU for AMS": "Generic TPU for AMS @BBL P1P" } },
  { make: "Bambu Lab", model: "H2D", name: "Bambu Lab H2D 0.4 nozzle", bed: [350, 320, 325], nozzles: 2, print: "0.20mm Standard @BBL H2D", filaments: { PLA: "Bambu PLA Basic @BBL H2D", PETG: "Bambu PETG HF @BBL H2D 0.4 nozzle", TPU: "Bambu TPU 95A HF @BBL H2D", "TPU for AMS": "Bambu TPU for AMS @BBL H2D", ASA: "Bambu ASA @BBL H2D 0.4 nozzle" }, genericFilaments: { PLA: "Generic PLA @BBL H2D", PETG: "Generic PETG @BBL H2D", TPU: "Generic TPU @BBL H2D", "TPU for AMS": "Generic TPU for AMS @BBL H2D", ASA: "Generic ASA @BBL H2D" } },
  { make: "Bambu Lab", model: "H2D Pro", name: "Bambu Lab H2D Pro 0.4 nozzle", bed: [350, 320, 325], nozzles: 2, print: "0.20mm Standard @BBL H2DP", filaments: { PLA: "Bambu PLA Basic @BBL H2DP", PETG: "Bambu PETG HF @BBL H2DP 0.4 nozzle", TPU: "Bambu TPU 95A HF @BBL H2DP", "TPU for AMS": "Bambu TPU for AMS @BBL H2DP", ASA: "Bambu ASA @BBL H2DP 0.4 nozzle" }, genericFilaments: { PLA: "Generic PLA @BBL H2DP", PETG: "Generic PETG @BBL H2DP", TPU: "Generic TPU @BBL H2DP", "TPU for AMS": "Generic TPU for AMS @BBL H2DP", ASA: "Generic ASA @BBL H2DP" } },
  { make: "Bambu Lab", model: "H2S", name: "Bambu Lab H2S 0.4 nozzle", bed: [340, 320, 340], print: "0.20mm Standard @BBL H2S", filaments: { PLA: "Bambu PLA Basic @BBL H2S", PETG: "Bambu PETG HF @BBL H2S", TPU: "Bambu TPU 95A HF @BBL H2S", "TPU for AMS": "Bambu TPU for AMS @BBL H2S", ASA: "Bambu ASA @BBL H2S" }, genericFilaments: { PLA: "Generic PLA @BBL H2S", PETG: "Generic PETG @BBL H2S", TPU: "Generic TPU @BBL H2S", "TPU for AMS": "Generic TPU for AMS @BBL H2S", ASA: "Generic ASA @BBL H2S 0.4 nozzle" } },
  { make: "Bambu Lab", model: "P1P", name: "Bambu Lab P1P 0.4 nozzle", bed: [256, 256, 250], print: "0.20mm Standard @BBL P1P", filaments: { PLA: "Bambu PLA Basic @BBL P1P", PETG: "Bambu PETG HF @BBL P1P 0.4 nozzle", TPU: "Bambu TPU 95A HF @BBL P1P", "TPU for AMS": "Bambu TPU for AMS @BBL P1P", ASA: "Bambu ASA @BBL X1C 0.4 nozzle" }, genericFilaments: { PLA: "Generic PLA", PETG: "Generic PETG", TPU: "Generic TPU", "TPU for AMS": "Generic TPU for AMS @BBL P1P", ASA: "Generic ASA" } },
  { make: "Bambu Lab", model: "P1S", name: "Bambu Lab P1S 0.4 nozzle", bed: [256, 256, 250], print: "0.20mm Standard @BBL X1C", filaments: { PLA: "Bambu PLA Basic @BBL P1S 0.4 nozzle", PETG: "Bambu PETG HF @BBL P1S 0.4 nozzle", TPU: "Bambu TPU 95A HF @BBL P1S", "TPU for AMS": "Bambu TPU for AMS @BBL X1C", ASA: "Bambu ASA @BBL X1C 0.4 nozzle" }, genericFilaments: { PLA: "Generic PLA", PETG: "Generic PETG", TPU: "Generic TPU", "TPU for AMS": "Generic TPU for AMS @BBL X1C", ASA: "Generic ASA" } },
  { make: "Bambu Lab", model: "P2S", name: "Bambu Lab P2S 0.4 nozzle", bed: [256, 256, 256], print: "0.20mm Standard @BBL P2S", filaments: { PLA: "Bambu PLA Basic @BBL P2S", PETG: "Bambu PETG HF @BBL P2S 0.4 nozzle", TPU: "Bambu TPU 95A HF @BBL P2S", "TPU for AMS": "Bambu TPU for AMS @BBL P2S", ASA: "Bambu ASA @BBL P2S 0.4 nozzle" }, genericFilaments: { PLA: "Generic PLA @BBL P2S", PETG: "Generic PETG @BBL P2S", TPU: "Generic TPU @BBL P2S", "TPU for AMS": "Generic TPU for AMS @BBL P2S", ASA: "Generic ASA @BBL P2S" } },
  { make: "Bambu Lab", model: "X1", name: "Bambu Lab X1 0.4 nozzle", bed: [256, 256, 250], print: "0.20mm Standard @BBL X1C", filaments: { PLA: "Bambu PLA Basic @BBL X1", PETG: "Bambu PETG HF @BBL X1C", TPU: "Bambu TPU 95A HF @BBL X1", "TPU for AMS": "Bambu TPU for AMS @BBL P1P", ASA: "Bambu ASA @BBL X1C 0.4 nozzle" }, genericFilaments: { PLA: "Generic PLA", PETG: "Generic PETG", TPU: "Generic TPU", "TPU for AMS": "Generic TPU for AMS @BBL P1P", ASA: "Generic ASA" } },
  { make: "Bambu Lab", model: "X1 Carbon", name: "Bambu Lab X1 Carbon 0.4 nozzle", bed: [256, 256, 250], print: "0.20mm Standard @BBL X1C", filaments: { PLA: "Bambu PLA Basic @BBL X1C", PETG: "Bambu PETG HF @BBL X1C", TPU: "Bambu TPU 95A HF @BBL X1C", "TPU for AMS": "Bambu TPU for AMS @BBL X1C", ASA: "Bambu ASA @BBL X1C 0.4 nozzle" }, genericFilaments: { PLA: "Generic PLA", PETG: "Generic PETG", TPU: "Generic TPU", "TPU for AMS": "Generic TPU for AMS @BBL X1C", ASA: "Generic ASA" } },
  { make: "Bambu Lab", model: "X1E", name: "Bambu Lab X1E 0.4 nozzle", bed: [256, 256, 250], print: "0.20mm Standard @BBL X1C", filaments: { PLA: "Bambu PLA Basic @BBL X1C", PETG: "Bambu PETG HF @BBL X1C", TPU: "Bambu TPU 95A HF @BBL X1E", "TPU for AMS": "Bambu TPU for AMS @BBL X1C", ASA: "Bambu ASA @BBL X1E 0.4 nozzle" }, genericFilaments: { PLA: "Generic PLA", PETG: "Generic PETG", TPU: "Generic TPU", "TPU for AMS": "Generic TPU for AMS @BBL X1C", ASA: "Generic ASA @BBL X1E" } },
  { make: "Bambu Lab", model: "X2D", name: "Bambu Lab X2D 0.4 nozzle", bed: [256, 256, 261], nozzles: 2, print: "0.20mm Standard @BBL X2D", filaments: { PLA: "Bambu PLA Basic @BBL X2D 0.4 nozzle", PETG: "Bambu PETG HF @BBL X2D 0.4 nozzle", TPU: "Bambu TPU 95A HF @BBL X2D 0.4 nozzle", "TPU for AMS": "Bambu TPU for AMS @BBL X2D 0.4 nozzle", ASA: "Bambu ASA @BBL X2D 0.4 nozzle" }, genericFilaments: { PLA: "Generic PLA @BBL X2D 0.4 nozzle", PETG: "Generic PETG @BBL X2D 0.4 nozzle", TPU: "Generic TPU @BBL X2D 0.4 nozzle", "TPU for AMS": "Generic TPU for AMS @BBL X2D 0.4 nozzle", ASA: "Generic ASA @BBL X2D 0.4 nozzle" } },
  { make: "Prusa", model: "MK4S", name: "Prusa MK4S 0.4 nozzle", bed: [250, 210, 220], print: "0.20mm SPEED @MK4S 0.4", filaments: { PLA: "Prusa Generic PLA @MK4S", PETG: "Prusa Generic PETG @MK4S", TPU: "Generic TPU @System", ASA: "Prusa Generic ASA @MK4S" }, layers: { height: 0.2, first: 0.2, min: 0.07, max: 0.3 } },
  { make: "Prusa", model: "MK4", name: "Prusa MK4 0.4 nozzle", bed: [250, 210, 220], print: "0.20mm Standard @MK4", filaments: { PLA: "Prusa Generic PLA @MK4", PETG: "Prusa Generic PETG @MK4", TPU: "Prusa Generic TPU @MK4", ASA: "Prusa Generic ASA @MK4" }, layers: { height: 0.2, first: 0.2, min: 0.08, max: 0.3 } },
  { make: "Prusa", model: "MK3.5", name: "Prusa MK3.5 0.4 nozzle", bed: [250, 210, 210], print: "0.20mm Standard @MK3.5", filaments: { PLA: "Prusa Generic PLA @MK3.5", PETG: "Prusa Generic PETG @MK3.5", TPU: "Generic TPU @System", ASA: "Prusa Generic ASA @MK3.5" }, layers: { height: 0.2, first: 0.2, min: 0.08, max: 0.3 } },
  { make: "Prusa", model: "MK3S", name: "Prusa MK3S 0.4 nozzle", bed: [250, 210, 210], print: "0.20mm Speed @MK3S 0.4", filaments: { PLA: "Prusa Generic PLA", PETG: "Prusa Generic PETG", TPU: "Prusa Generic TPU", ASA: "Prusa Generic ASA" }, layers: { height: 0.2, first: 0.2, min: 0.05, max: 0.3 } },
  { make: "Prusa", model: "MINI", name: "Prusa MINI 0.4 nozzle", bed: [180, 180, 180], print: "0.20mm Standard @MINI", filaments: { PLA: "Prusa Generic PLA", PETG: "Prusa Generic PETG", TPU: "Prusa Generic TPU", ASA: "Prusa Generic ASA" }, layers: { height: 0.2, first: 0.2, min: 0.08, max: 0.3 } },
  { make: "Prusa", model: "CORE One", name: "Prusa CORE One 0.4 nozzle", bed: [250, 220, 270], print: "0.20mm SPEED @CORE One 0.4", filaments: { PLA: "Prusa Generic PLA @CORE One", PETG: "Prusa Generic PETG @CORE One", TPU: "Generic TPU @System", ASA: "Prusa Generic ASA @CORE One" }, layers: { height: 0.2, first: 0.2, min: 0.07, max: 0.3 } },
  { make: "Prusa", model: "CORE One L", name: "Prusa CORE One L 0.4 nozzle", bed: [300, 300, 331], print: "0.20mm SPEED @CORE One L 0.4", filaments: { PLA: "Prusa Generic PLA @CORE One", PETG: "Generic PETG @System", TPU: "Generic TPU @System", ASA: "Generic ASA @System" }, layers: { height: 0.2, first: 0.2, min: 0.07, max: 0.3 } },
  { make: "Prusa", model: "XL", name: "Prusa XL 0.4 nozzle", bed: [360, 360, 360], print: "0.20mm Speed @Prusa XL 0.4", filaments: { PLA: "Prusa Generic PLA @XL", PETG: "Prusa Generic PETG @XL", TPU: "Generic TPU @System", ASA: "Prusament ASA @XL" }, layers: { height: 0.2, first: 0.2, min: 0.07, max: 0.3 } },
  ...[
    { model: "0.1 / 0.2", name: "Voron 0.1 0.4 nozzle", bed: [120, 120, 120] },
    { model: "Trident 250", name: "Voron Trident 250 0.4 nozzle", bed: [250, 250, 250] },
    { model: "Trident 300", name: "Voron Trident 300 0.4 nozzle", bed: [300, 300, 250] },
    { model: "Trident 350", name: "Voron Trident 350 0.4 nozzle", bed: [350, 350, 250] },
    { model: "2.4 250", name: "Voron 2.4 250 0.4 nozzle", bed: [250, 250, 225] },
    { model: "2.4 300", name: "Voron 2.4 300 0.4 nozzle", bed: [300, 300, 275] },
    { model: "2.4 350", name: "Voron 2.4 350 0.4 nozzle", bed: [350, 350, 325] },
    { model: "Switchwire", name: "Voron Switchwire 250 0.4 nozzle", bed: [250, 210, 240] },
  ].map((v): Printer => ({ make: "Voron", ...v, bed: v.bed as Printer["bed"], print: "0.20mm Standard @Voron", filaments: { PLA: "Generic PLA @System", PETG: "Generic PETG @System", TPU: "Generic TPU @System", ASA: "Generic ASA @System" }, layers: { height: 0.2, first: 0.2, min: 0.1, max: 0.32 } })),
  { make: "Creality", model: "Ender-3 V3", name: "Creality Ender-3 V3 0.4 nozzle", bed: [220, 220, 250], print: "0.20mm Standard @Creality Ender-3 V3", filaments: { PLA: "Creality Generic PLA @Ender-3V3-all", PETG: "Creality Generic PETG @Ender-3V3-all", TPU: "Creality Generic TPU @Ender-3V3-all", ASA: "Creality Generic ASA @Ender-3V3-all" }, layers: { height: 0.2, first: 0.2, min: 0.1, max: 0.35 } },
  { make: "Creality", model: "K2 Plus", name: "Creality K2 Plus 0.4 nozzle", bed: [350, 350, 350], print: "0.20mm Standard @Creality K2 Plus 0.4 nozzle", filaments: { PLA: "Creality Generic PLA @K2-all", PETG: "Creality Generic PETG @K2-all", TPU: "Creality Generic TPU @K2-all", ASA: "Creality Generic ASA @K2-all" }, layers: { height: 0.2, first: 0.2, min: 0.08, max: 0.3 } },
  { make: "Anycubic", model: "Kobra 2", name: "Anycubic Kobra 2 0.4 nozzle", bed: [220, 220, 250], print: "0.20mm Standard @Anycubic Kobra2", filaments: { PLA: "Anycubic Generic PLA", PETG: "Anycubic Generic PETG", TPU: "Anycubic Generic TPU", ASA: "Anycubic Generic ASA" }, layers: { height: 0.2, first: 0.28, min: 0.04, max: 0.32 } },
  { make: "Elegoo", model: "Centauri Carbon", name: "Elegoo Centauri Carbon 0.4 nozzle", bed: [256, 256, 256], print: "0.20mm Standard @Elegoo CC 0.4 nozzle", filaments: { PLA: "Generic PLA @Elegoo Centauri", PETG: "Generic PETG @System", TPU: "Generic TPU @System", ASA: "Generic ASA @System" } },
  { make: "Elegoo", model: "Centauri Carbon 2", name: "Elegoo Centauri Carbon 2 0.4 nozzle", bed: [256, 256, 256], print: "0.20mm Standard @Elegoo CC2 0.4 nozzle", filaments: { PLA: "Generic PLA @Elegoo Centauri", PETG: "Generic PETG @System", TPU: "Generic TPU @System", ASA: "Generic ASA @System" } },
];

/**
 * The layers a plate prints in: every Bambu printer here prints its standard
 * process in 0.2 mm layers, the first one too, and its 0.4 mm nozzle lays
 * layers from 0.08 to 0.28 mm (each printer's preset, min_layer_height and
 * max_layer_height), the layers a program may ask for (group.ts); another
 * maker's printer says its own (`Printer.layers`). A print on another process (`layer_height` in the
 * program, or a settings file's) has its own height and first layer.
 */
export const LAYERS: Layers = { height: 0.2, first: 0.2, min: 0.08, max: 0.28 };

/** Standard Bambu Lab & Generic filament metadata shared by Bambu 3MF export and LAN spool fallback naming. */
export interface FilamentIdEntry {
  readonly material: Material;
  readonly type: string;
  readonly bambu: string;
  readonly bambuPreset: string;
  readonly generic: string;
  readonly genericId: string;
}

export const BAMBU_FILAMENTS: readonly FilamentIdEntry[] = [
  { material: "PLA", type: "PLA", bambu: "GFA00", bambuPreset: "Bambu PLA Basic", generic: "Generic PLA", genericId: "GFL99" },
  { material: "PETG", type: "PETG", bambu: "GFG02", bambuPreset: "Bambu PETG HF", generic: "Generic PETG", genericId: "GFG99" },
  { material: "TPU", type: "TPU", bambu: "GFU00", bambuPreset: "Bambu TPU 95A HF", generic: "Generic TPU", genericId: "GFU99" },
  { material: "TPU for AMS", type: "TPU-AMS", bambu: "GFU02", bambuPreset: "Bambu TPU for AMS", generic: "Generic TPU for AMS", genericId: "GFU98" },
  { material: "ASA", type: "ASA", bambu: "GFB01", bambuPreset: "Bambu ASA", generic: "Generic ASA", genericId: "GFB98" },
];

/** The layers a printer's standard process and nozzle lay. */
export const layersOf = (p: Printer): Layers => p.layers ?? LAYERS;

/** Resolve each material's filament preset on `p` according to `brandOf` ("generic" vs "bambu"), returning a Printer copy for export/slicing. */
export function filamentPresetsFor(p: Printer, brandOf: (m: Material) => "generic" | "bambu"): Printer {
  if (!p.genericFilaments) return p;
  const filaments: Partial<Record<Material, string>> = {};
  for (const [key, bambuPreset] of Object.entries(p.filaments) as Array<[Material, string]>) {
    const genericPreset = p.genericFilaments[key];
    filaments[key] = brandOf(key) === "generic" && genericPreset ? genericPreset : bambuPreset;
  }
  return { ...p, filaments };
}

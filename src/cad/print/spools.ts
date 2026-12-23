import type { CameraTransport, HmsIssue, PrinterTemps } from "../../shared/printJob";
import { linearLight, rgbOf } from "../mesh/triangles";
import { MATERIALS, type Material } from "./settings";

/**
 * Browser-safe printer spool types, color matching (`spoolFor`), live printer
 * telemetry shapes, and display formatting shared by server and UI.
 */

export type AmsUnitType = "ams" | "ams_lite" | "ams_2_pro" | "ams_ht" | "ams_3h" | "ams_b";

export interface Spool {
  /** Where it is: "1".."4", "A1".."B4", "HT-A", "3H-1".."3H-9", "external", "external-left", or "external-right". */
  slot: string;
  /** The slot holds nothing. */
  empty?: true;
  /** A spool is physically seated (`tray_exist_bits`), but its RFID read missed or it has no assigned material yet. */
  unassigned?: true;
  /** The material as the printer has it: "PLA", "PETG". */
  material?: string;
  /** The filament without its maker, when the printer says which it is: "PLA Basic", "PLA High Speed". */
  name?: string;
  /** Full filament preset family reported by the printer's tray id, e.g. "Generic PETG", "Bambu PETG HF". */
  preset?: string;
  /** "#rrggbb". */
  color?: string;
  /** Percent left, when the spool tells the printer (a tagged one); otherwise not known. */
  left?: number;
  /** Estimated grams left on a tagged spool (`tray_weight * remain / 100`), when known. */
  remainGrams?: number;
  /** Bambu `ams_mapping` tray index (0..15 for 4-slot AMS, 28..36 for AMS-3H, 128+ for AMS-HT, 254/255 for external). */
  trayIndex?: number;
  /** Raw AMS unit id (0..3, 32 for AMS-3H, 128+ for AMS-HT, 254/255 for external) used for `ams_filament_setting`. */
  amsId?: number;
  /** Local tray index inside `amsId` (0..3, 0..8 for AMS-3H, 0 for AMS-HT/external). */
  localTrayId?: number;
  /** AMS unit hardware type decoded from the unit `info` bitfield. */
  unitType?: AmsUnitType;
}

/** Live printer execution state, temperatures, HMS diagnostics, and hardware capabilities. */
export interface PrinterStateInfo {
  /** Raw `gcode_state`, e.g. "IDLE", "FINISH", "FAILED", "RUNNING", "PREPARE", "PAUSE". */
  code: string;
  /** True only when the printer can accept a new print job (`IDLE`, `FINISH`, `FAILED`) and has no active error/HMS. */
  ready: boolean;
  /** True when the previous print finished or failed and the user must confirm the build plate is clear. */
  needsPlateClear?: true;
  /** Active print completion percent (0..100), when reported. */
  progress?: number;
  /** Active or last job name, when reported. */
  job?: string;
  /** Current layer number, when reported. */
  layer?: number;
  /** Total layer count, when reported. */
  totalLayers?: number;
  /** Estimated minutes remaining, when reported. */
  remainingMin?: number;
  /** Speed preset level (1=silent, 2=standard, 3=sport, 4=ludicrous), when reported. */
  speedLevel?: number;
  /** Live nozzle, bed, chamber, and dual-nozzle temperatures (°C). */
  temps?: PrinterTemps;
  /** Decoded active HMS alerts, if any. */
  hms?: HmsIssue[];
  /** True when firmware `fun` bit 29 indicates Bambu Authorization Control is enabled. */
  authControlRequired?: boolean;
  /** Installed primary nozzle diameter (mm), type, and flow when reported. */
  nozzleDiameter?: number;
  nozzleType?: string;
  nozzleFlow?: string;
  /** Chamber camera protocol for this model, when known. */
  cameraTransport?: CameraTransport;
  /** False when an H2/X1 printer explicitly reports `ipcam.rtsp_url === "disable"`. */
  rtspEnabled?: boolean;
  /** Live chamber/toolhead LED state (`lights_report`), when reported. */
  chamberLightOn?: boolean;
  /** Object IDs already skipped on the current plate (`s_obj`). */
  skippedObjects?: number[];
}

/** What the printer has loaded, or one plain sentence on why it is not known (off, not set up, refused). */
export type Loaded =
  | { spools: Spool[]; state?: PrinterStateInfo; model?: string; serial?: string; printerId?: string; printerName?: string }
  | { unavailable: string };

/** True when a slot label refers to an external spool holder (single or dual-nozzle left/right). */
export const isExternalSlot = (slot: string): boolean => slot === "external" || slot === "external-left" || slot === "external-right";

/** Where a spool is, in words: "slot 2", "the external spool", "the right external spool". */
export const slotWords = (s: Spool): string => {
  if (s.slot === "external") return "the external spool";
  if (s.slot === "external-left") return "the left external spool";
  if (s.slot === "external-right") return "the right external spool";
  return `slot ${s.slot}`;
};

/** A spool as a person names it: "black PLA Basic", "white PLA"; "empty"; "loaded spool (unassigned)". */
export function spoolWords(s: Spool): string {
  if (s.empty) return "empty";
  if (s.unassigned) return "loaded spool (unassigned)";
  return [s.color && colorName(s.color), s.name ?? s.material].filter(Boolean).join(" ") || "a spool the printer says nothing of";
}

/** Safety margin added to sliced filament grams when checking whether a tagged spool can finish a print. */
const RUNWAY_MARGIN = 0.15;

/** Warning sentence when a tagged spool's remaining grams are below `neededGrams` plus `margin`, else undefined. */
export function runwayWarning(neededGrams: number, spool: Spool, margin = RUNWAY_MARGIN): string | undefined {
  if (spool.remainGrams === undefined || neededGrams <= 0) return undefined;
  const required = neededGrams * (1 + margin);
  if (spool.remainGrams >= required) return undefined;
  const need = neededGrams < 10 ? neededGrams.toFixed(1) : String(Math.round(neededGrams));
  const withMargin = required < 10 ? required.toFixed(1) : String(Math.round(required));
  return `${slotWords(spool)} (${spoolWords(spool)}) has ~${spool.remainGrams} g left, under the ~${withMargin} g needed (${need} g + ${Math.round(margin * 100)}% margin)`;
}

/** Resolve a slot reference such as "1", "slot 1", "A1", "HT-A", "3H-1", "external", "external-left", or "external-right". */
export function findSpool(query: string, spools: readonly Spool[]): Spool | undefined {
  const clean = query.trim().replace(/^slot\s+/i, "").toLowerCase();
  if (!clean) return undefined;
  const direct = spools.find((s) => s.slot.toLowerCase() === clean);
  if (direct) return direct;
  if (clean === "ext" || clean === "holder" || clean === "external spool" || clean === "external") {
    return spools.find((s) => s.slot === "external" || s.slot === "external-left" || s.slot === "external-right");
  }
  if (clean === "left" || clean === "ext-left" || clean === "external left" || clean === "deputy" || clean === "254") {
    return spools.find((s) => s.slot === "external-left" || s.trayIndex === 254);
  }
  if (clean === "right" || clean === "ext-right" || clean === "external right" || clean === "main" || clean === "255") {
    return spools.find((s) => s.slot === "external-right" || s.trayIndex === 255);
  }
  // Allow "A1".."A4" to match "1".."4" when a single 4-slot AMS is connected, and vice versa.
  const single = /^a([1-4])$/.exec(clean);
  if (single) return spools.find((s) => s.slot === single[1]);
  if (/^[1-4]$/.test(clean)) return spools.find((s) => s.slot.toLowerCase() === `a${clean}`);
  return undefined;
}

/**
 * A color's everyday name, for a sentence: "black", "orange", "dark gray".
 * By lightness and saturation first, then by hue, so the name says what a
 * person would call the spool, not the nearest of a long list.
 */
export function colorName(hex: string): string {
  const c = rgbOf(hex);
  if (!c) return hex;
  const [r, g, b] = c.map((v) => v / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  if (l < 0.1 || (l < 0.2 && s < 0.4)) return "black";
  if (s < 0.15 || d < 0.08) return l > 0.85 ? "white" : l < 0.35 ? "dark gray" : l > 0.65 ? "light gray" : "gray";
  if (l > 0.93) return "white";
  const h = (max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4) * 60;
  if (h < 15 || h >= 345) return l > 0.75 ? "pink" : "red";
  if (h < 45) return l < 0.35 ? "brown" : "orange";
  if (h < 70) return l < 0.3 ? "olive" : "yellow";
  if (h < 165) return "green";
  if (h < 200) return "teal";
  if (h < 255) return "blue";
  if (h < 290) return "purple";
  return "pink";
}

/** A color in CIE Lab (D65), where a distance is about what the eye sees. */
function lab(hex: string): [number, number, number] | null {
  const c = rgbOf(hex);
  if (!c) return null;
  const [r, g, b] = c.map(linearLight);
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const x = f((r * 0.4124 + g * 0.3576 + b * 0.1805) / 0.95047);
  const y = f((r * 0.2126 + g * 0.7152 + b * 0.0722) / 1.0);
  const z = f((r * 0.0193 + g * 0.1192 + b * 0.9505) / 1.08883);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}

/** How far apart two colors look (CIE76): under about 2 the eye cannot tell them apart, 20 is a near shade. */
function distance(a: string, b: string): number {
  const p = lab(a);
  const q = lab(b);
  return p && q ? Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) : Infinity;
}

/** The farthest a loaded spool's color may be from a part's and still print it: a near shade, #1a1a1a on black, not navy on black. */
const NEAR = 20;

/**
 * The loaded spool that prints a color of the part: of the part's material
 * — the kind of filament the export chose for it, which is what the
 * printer says of a spool ("PLA", and "TPU-AMS" for Bambu TPU for AMS) —
 * and the nearest in color, if near enough. None when the color is unset,
 * or no spool of that material is close.
 */
export function spoolFor(part: { color: string | null; type: string }, spools: Spool[]): Spool | undefined {
  if (!part.color) return undefined;
  const same = (s: Spool) => !!s.material && s.material.toUpperCase() === part.type.toUpperCase();
  const near = spools
    .filter((s) => !s.empty && !s.unassigned && s.color && same(s))
    .map((s) => ({ s, d: distance(part.color!, s.color!) }))
    .filter(({ d }) => d <= NEAR)
    .sort((a, b) => a.d - b.d);
  return near[0]?.s;
}

/** Map a printer spool's reported material ("PLA", "PETG", "TPU-AMS", …) to an export Material, or undefined if unsupported. */
function materialOfSpool(spool: Spool): Material | undefined {
  if (spool.empty || spool.unassigned || !spool.material) return undefined;
  const upper = spool.material.trim().toUpperCase();
  if (upper === "TPU-AMS" || upper === "TPU FOR AMS") return "TPU for AMS";
  return MATERIALS.find((m) => m.toUpperCase() === upper);
}

/** Whether a loaded spool uses a Generic or Bambu filament preset, when its preset/name says so. */
function spoolBrand(spool: Spool): "generic" | "bambu" | undefined {
  if (spool.empty || spool.unassigned) return undefined;
  const preset = spool.preset?.trim();
  if (preset) {
    if (/^Generic\b/i.test(preset)) return "generic";
    if (/^Bambu\b/i.test(preset)) return "bambu";
  }
  // A plain material name without a maker sub-brand (e.g. material "PETG", name "PETG") is a generic profile.
  if (spool.name && spool.material && spool.name.trim().toUpperCase() === spool.material.trim().toUpperCase()) return "generic";
  return undefined;
}

/**
 * Default export material from what is loaded in the printer: prefers AMS
 * changer slots over external spool holders and picks the most common
 * supported material (ties broken by slot order), or undefined if none matches.
 */
export function loadedDefaultMaterial(spools: readonly Spool[], supported: readonly Material[]): Material | undefined {
  const allow = new Set(supported);
  const usable = spools.flatMap((s) => {
    const mat = materialOfSpool(s);
    return mat && allow.has(mat) ? [{ spool: s, material: mat }] : [];
  });
  if (!usable.length) return undefined;
  const ams = usable.filter((u) => !isExternalSlot(u.spool.slot));
  const pool = ams.length ? ams : usable;
  const counts = new Map<Material, number>();
  for (const { material } of pool) counts.set(material, (counts.get(material) ?? 0) + 1);
  let best = pool[0]!.material;
  let bestCount = counts.get(best) ?? 0;
  for (const { material } of pool) {
    const n = counts.get(material) ?? 0;
    if (n > bestCount) {
      best = material;
      bestCount = n;
    }
  }
  return best;
}

/**
 * Whether loaded spools of `material` use Generic or Bambu presets (prefers AMS
 * slots over external, majority wins, ties broken by slot order), or undefined
 * when no loaded spool of that material reports a brand.
 */
export function loadedProfileFor(material: Material, spools: readonly Spool[]): "generic" | "bambu" | undefined {
  const matching = spools.filter((s) => materialOfSpool(s) === material);
  if (!matching.length) return undefined;
  const ams = matching.filter((s) => !isExternalSlot(s.slot));
  const pool = ams.length ? ams : matching;
  let generic = 0;
  let bambu = 0;
  let first: "generic" | "bambu" | undefined;
  for (const s of pool) {
    const b = spoolBrand(s);
    if (!b) continue;
    first ??= b;
    if (b === "generic") generic++;
    else bambu++;
  }
  if (!first) return undefined;
  if (generic === bambu) return first;
  return generic > bambu ? "generic" : "bambu";
}

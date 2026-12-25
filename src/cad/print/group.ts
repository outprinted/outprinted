import type { Param, Reading } from "../../engine/params/params";
import { listed } from "@platform/shared/fmt.ts";
import type { Diagnostic } from "../../shared/types";
import { LAYERS } from "./printers";
import { COUNT, COUNTS, MATERIALS, parseOverride, PIECE_INFILL, PIECE_PLATE, PIECE_WALLS, PLATES, PRINT_SEQUENCES, type PrintedAs, type PrintSettings } from "./settings";

/** Recognized parameter names inside the `# [Print]` parameter group, alongside each piece's count (`COUNT`) and overrides (`walls_*`, `infill_*`, `plate_*`). */
const PRINT_KEYS = ["material", "single_color", "print_sequence", "walls", "infill", "brim", "supports", "support_material", "ironing", "variable_layers", "layer_height", "slicer_settings", "pauses"] as const;

/** True for print-only settings in the `Print` group; skipped by the parameter sweep because they do not alter geometry. */
export const isPrintParam = (p: Param) => /^print$/i.test(p.group) && ((PRINT_KEYS as readonly string[]).includes(p.name) || COUNT.test(p.name) || parseOverride(p.name) !== undefined);

/** Whether a `# [Print]` numeric parameter requires whole numbers (`walls`, `count_*`, `walls_*`, `plate_*`). */
export const isWholePrintParam = (p: Param): boolean => isPrintParam(p) && (p.name === "walls" || COUNT.test(p.name) || PIECE_WALLS.test(p.name) || PIECE_PLATE.test(p.name));

/** Built-in valid slider bounds and step for an un-annotated numeric `# [Print]` parameter, matching `printSettings()`. */
export function printSlider(p: Param): { min: number; max: number; step: number } | undefined {
  if (!isPrintParam(p) || p.value.kind !== "number") return undefined;
  const v = p.value.value;
  if (p.name === "walls" || PIECE_WALLS.test(p.name)) return { min: 1, max: Math.max(8, Math.ceil(Math.max(1, v)) * 2), step: 1 };
  if (p.name === "infill" || PIECE_INFILL.test(p.name)) return { min: 0, max: 100, step: Number.isInteger(v) && v % 5 === 0 ? 5 : 1 };
  if (PIECE_PLATE.test(p.name)) return { min: PLATES.least, max: Math.min(PLATES.most, Math.max(8, Math.ceil(Math.max(1, v)) * 2)), step: 1 };
  if (p.name === "layer_height") {
    const on = (step: number) => Math.abs(Math.round(v / step) * step - v) < 1e-9;
    return { min: LAYERS.min, max: LAYERS.max, step: on(0.04) ? 0.04 : on(0.02) ? 0.02 : 0.01 };
  }
  if (COUNT.test(p.name)) return { min: COUNTS.least, max: Math.min(COUNTS.most, Math.max(20, Math.ceil(Math.max(0, v)) * 2)), step: 1 };
  return undefined;
}

const SWITCHES = { single_color: "singleColor", brim: "brim", supports: "supports", ironing: "ironing", variable_layers: "variableLayers" } as const;

/**
 * Parse `# [Print]` parameters into slicer settings, returning validation
 * faults (which block export) and informational notes (for no-op settings,
 * and settings in the wrong group).
 * Optional `runtimePauses` carries dynamically evaluated `pauses` from the build.
 */
export function printSettings(read: Reading, runtimePauses?: readonly number[]): { settings: PrintSettings; faults: Diagnostic[]; notes: Diagnostic[] } {
  const settings: PrintSettings = {};
  const faults: Diagnostic[] = [];
  const notes: Diagnostic[] = [];
  const fault = (p: Param, message: string) => faults.push({ code: "print-setting", category: "parameters", severity: "warning", line: p.line, message });
  const materialOf = ({ value: v }: Param) => (v.kind === "string" ? MATERIALS.find((k) => k.toUpperCase() === v.value.trim().toUpperCase()) : undefined);
  let supportMaterial: Param | undefined;
  for (const p of read.params.filter(isPrintParam)) {
    const v = p.value;
    if (p.name === "material" || p.name === "support_material") {
      const m = materialOf(p);
      if (!m) fault(p, `${p.name} = ${p.raw} is not a material the export knows: ${MATERIALS.join(", ")}`);
      else if (p.name === "material") settings.material = m;
      else [settings.supportMaterial, supportMaterial] = [m, p];
    } else if (p.name === "print_sequence") {
      const seq = v.kind === "string" ? PRINT_SEQUENCES.find((s) => s === v.value.trim().toLowerCase()) : undefined;
      if (seq) settings.printSequence = seq;
      else fault(p, `print_sequence = ${p.raw} is not a print sequence the export knows: ${PRINT_SEQUENCES.join(", ")}`);
    } else if (p.name === "walls") {
      if (v.kind === "number" && Number.isInteger(v.value) && v.value >= 1) settings.walls = v.value;
      else fault(p, `walls = ${p.raw} is not a count of walls: a whole number, 1 or more`);
    } else if (p.name === "infill") {
      if (v.kind === "number" && v.value >= 0 && v.value <= 100) settings.infill = v.value;
      else fault(p, `infill = ${p.raw} is not a percentage from 0 to 100`);
    } else if (p.name === "slicer_settings") {
      if (v.kind === "string" && v.value.trim()) settings.slicerSettings = v.value.trim();
      else fault(p, `slicer_settings = ${p.raw} is not a file's path: the Bambu Studio project in the program's files, "assets/part.3mf"`);
    } else if (p.name === "layer_height") {
      if (v.kind === "number" && v.value >= LAYERS.min && v.value <= LAYERS.max) settings.layerHeight = v.value;
      else fault(p, `layer_height = ${p.raw} is not a layer height a 0.4 mm nozzle lays: ${LAYERS.min} to ${LAYERS.max} mm`);
    } else if (p.name === "pauses") {
      const heights = v.kind === "number" ? [v.value] : v.kind === "vector" ? v.values : null;
      if (heights?.length) settings.pauses = heights;
      else if (runtimePauses?.length) settings.pauses = [...runtimePauses];
      else fault(p, `pauses = ${p.raw} is not a list of heights: [3.9], in the part's coordinates as laid out to print`);
    } else if (COUNT.test(p.name)) {
      if (v.kind === "number" && Number.isInteger(v.value) && v.value >= COUNTS.least && v.value <= COUNTS.most) settings.counts = { ...settings.counts, [p.name]: v.value };
      else fault(p, `${p.name} = ${p.raw} is not how many of the piece to print: a whole number, ${COUNTS.least} to leave it off, up to ${COUNTS.most}`);
    } else if (parseOverride(p.name)) {
      const { field, slug } = parseOverride(p.name)!;
      const ok =
        field === "walls" ? v.kind === "number" && Number.isInteger(v.value) && v.value >= 1 :
        field === "infill" ? v.kind === "number" && v.value >= 0 && v.value <= 100 :
        v.kind === "number" && Number.isInteger(v.value) && v.value >= PLATES.least && v.value <= PLATES.most;
      if (ok && v.kind === "number") settings.overrides = { ...settings.overrides, [slug]: { ...settings.overrides?.[slug], [field]: v.value } };
      else {
        fault(
          p,
          field === "walls" ? `${p.name} = ${p.raw} is not a count of walls: a whole number, 1 or more` :
          field === "infill" ? `${p.name} = ${p.raw} is not a percentage from 0 to 100` :
          `${p.name} = ${p.raw} is not a plate number: a whole number, ${PLATES.least} to ${PLATES.most}`,
        );
      }
    } else if (v.kind === "bool") settings[SWITCHES[p.name as keyof typeof SWITCHES]] = v.value;
    else fault(p, `${p.name} = ${p.raw} is not True or False`);
  }
  if (runtimePauses?.length) {
    const merged = [...new Set([...(settings.pauses ?? []), ...runtimePauses])].sort((a, b) => a - b);
    if (merged.length) settings.pauses = merged;
  }
  const own = settings.material ?? (settings.slicerSettings ? undefined : "PLA");
  const unused = !settings.supports
    ? "supports = True is not set, so there are no supports to print in it"
    : settings.supportMaterial === own
      ? `the part is ${own} already, so its supports print in it`
      : undefined;
  if (supportMaterial && unused) {
    delete settings.supportMaterial;
    notes.push({ code: "print-setting", category: "parameters", severity: "info", line: supportMaterial.line, message: `support_material = ${supportMaterial.raw} changes nothing: ${unused}` });
  }
  return { settings, faults, notes: [...notes, ...misplaced(read)] };
}

/**
 * What a program's part is measured by: its own layer height and material, and
 * those of a print that names neither. Of the program alone, as a build is kept
 * by its program: what the person picks on the Print tab builds nothing, so the
 * print's plan measures the walls again by it, `print`: the height it is laid
 * out in, and the thickest layer its printer lays (file.ts faultsOf). With
 * `variable_layers` a wall may fall in that one: of fourteen 0.2 mm shelves up
 * a post, at 0.2 mm, OrcaSlicer left one out between layers grown to 0.24.
 */
export function printedAs(read: Reading, print: { height?: number; thickest: number } = { thickest: LAYERS.max }): PrintedAs {
  const { layerHeight = LAYERS.height, variableLayers, material = "PLA" } = printSettings(read).settings;
  return { layer: variableLayers ? print.thickest : (print.height ?? layerHeight), material };
}

/**
 * Settings in the wrong group, which the panel shows among the wrong ones: a
 * print setting outside `# [Print]`, which the print never reads, and names
 * under it that are none, said once together. Outside, only a value the
 * print would take there is one: a hat's `brim = 12` is a size of its own,
 * and so is a piece's count (panel.ts refuses to count a piece by it).
 */
function misplaced(read: Reading): Diagnostic[] {
  const note = (p: Param, message: string): Diagnostic => ({ code: "print-setting", category: "parameters", severity: "info", line: p.line, message });
  const inPrint = (p: Param) => /^print$/i.test(p.group);
  const taken = (p: Param) => printSettings({ ...read, params: [{ ...p, group: "Print" }] }).faults.length === 0;
  const outside = read.params.filter((p) => !inPrint(p) && (PRINT_KEYS as readonly string[]).includes(p.name) && taken(p));
  const strays = read.params.filter((p) => inPrint(p) && !isPrintParam(p));
  return [
    ...outside.map((p) => note(p, `${p.name} = ${p.raw} changes nothing in the print: the print reads its settings under # [Print] alone, and this is ${p.group ? `under # [${p.group}]` : "above every group"}; move it there, or rename it if it is the part's own`)),
    ...(strays.length
      ? [note(strays[0], `${listed(strays.map((p) => p.name), "and")} ${strays.length === 1 ? "is" : "are"} under # [Print], where the print reads its own settings by name, and ${strays.length === 1 ? "is not one" : "are none of them"}: move ${strays.length === 1 ? "it" : "them"} to a group of the part's, or to # [Hidden] where fixed`)]
      : []),
  ];
}

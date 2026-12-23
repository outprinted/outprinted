/**
 * A plate's toolpaths as print's route sends them (routes.ts LAYERS), as its
 * half of the engine read them from the plate's G-code
 * (engine/print/gcode.cpp), read here without a copy: a header of JSON, then
 * each layer's top, height and first point, then each point as four 16-bit
 * numbers — x, y and z on a grid that starts at `origin` with steps of
 * `scale` mm, and how the move that reaches it is drawn (`styles`, from 1;
 * 0 for a point a run starts at, the nozzle having travelled there). And
 * how the slicers color what they draw: each feature as OrcaSlicer's preview
 * colors it (its 2.4.2 release's libvgcode, DEFAULT_EXTRUSION_ROLES_COLORS,
 * by the names its G-code gives them, ExtrusionEntity.cpp role_to_string;
 * Bambu Studio's GCodeViewer colors them alike), and its travel.
 */

export interface PlateToolpaths {
  /** How many layers, and points. */
  layers: number;
  points: number;
  /** Where the points' grid starts, mm, and its step. */
  origin: [number, number, number];
  scale: number;
  /** The features drawn, by the names the G-code gives them: a style's `role` 1 is the first, 0 none named. */
  roles: string[];
  /** How a point is drawn, from style 1: its feature, its filament (T0 is 0), and its width and height, mm. */
  styles: Array<[role: number, tool: number, width: number, height: number]>;
  /** The plate's outline, mm, as the printer's settings give it (printable_area); empty where they do not. */
  bed: Array<[number, number]>;
  /** Each filament's color, T0 first, as the slice's settings give them. */
  colors: string[];
  /** Each layer's top and height, mm, and its first point. */
  top: Float32Array;
  height: Float32Array;
  first: Uint32Array;
  /** Four numbers a point: x, y, z, style. */
  at: Uint16Array;
}

/** The form of the bytes this reads, as the engine writes it. */
const FORM = 1;

/** A plate's toolpaths, read from the bytes the route sent; throws where they are of another form. */
export function readToolpaths(bytes: ArrayBuffer): PlateToolpaths {
  const said = new DataView(bytes).getUint32(0, true);
  const head = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 4, said))) as Omit<PlateToolpaths, "top" | "height" | "first" | "at"> & { form: number };
  if (head.form !== FORM) throw new Error(`toolpaths of form ${head.form}, where the page reads form ${FORM}`);
  const { layers, points } = head;
  let at = 4 + said;
  const next = <T>(make: (from: number) => T, size: number): T => {
    const made = make(at);
    at += size;
    return made;
  };
  return {
    layers,
    points,
    origin: head.origin,
    scale: head.scale,
    roles: head.roles,
    styles: head.styles,
    bed: head.bed,
    colors: head.colors,
    top: next((from) => new Float32Array(bytes, from, layers), 4 * layers),
    height: next((from) => new Float32Array(bytes, from, layers), 4 * layers),
    first: next((from) => new Uint32Array(bytes, from, layers), 4 * layers),
    at: next((from) => new Uint16Array(bytes, from, 4 * points), 8 * points),
  };
}

/** The moves drawn with every layer up to `layer` (from 0) shown: each from a point to the next, so one fewer than the points up to that layer's last. */
export function movesTo(paths: PlateToolpaths, layer: number): number {
  const end = layer + 1 < paths.layers ? paths.first[layer + 1] : paths.points;
  return Math.max(0, end - 1);
}

/** The first move of `layer`: the one that reaches its first point. */
export const movesFrom = (paths: PlateToolpaths, layer: number): number => Math.max(0, paths.first[layer] - 1);

/** The lowest layer drawn under `layer` where a frame draws at most `most` moves: `layer` itself at least, however many it has. */
export function lowestWithin(paths: PlateToolpaths, layer: number, most: number): number {
  const end = movesTo(paths, layer);
  let lowest = layer;
  while (lowest > 0 && end - movesFrom(paths, lowest - 1) <= most) lowest--;
  return lowest;
}

/** Each feature's color as OrcaSlicer's preview draws it, in the order its legend lists them. */
const FEATURES: ReadonlyArray<readonly [name: string, color: string]> = [
  ["Inner wall", "#ffe64d"],
  ["Outer wall", "#ff7d38"],
  ["Overhang wall", "#1f1fff"],
  ["Sparse infill", "#b03029"],
  ["Internal solid infill", "#9654cc"],
  ["Top surface", "#f04040"],
  ["Bottom surface", "#665cc7"],
  ["Ironing", "#ff8c69"],
  ["Bridge", "#4d80ba"],
  ["Internal Bridge", "#4d80ba"],
  ["Gap infill", "#ffffff"],
  ["Skirt", "#00876e"],
  ["Brim", "#003b6e"],
  ["Support", "#00ff00"],
  ["Support interface", "#008000"],
  ["Support transition", "#004000"],
  ["Prime tower", "#b3e3ab"],
  ["Custom", "#5ed194"],
  ["Multiple", "#808080"],
];

/** A move of a feature the slicer's preview has no color for, or of none named: its "None". */
export const UNDEFINED = "#e6b3b3";

/** Where the nozzle travelled, as the slicer's preview draws it once asked: it hides it at first. */
export const TRAVEL = "#38489b";

const COLOR = new Map(FEATURES);

/** A feature's color, by its name. */
export const featureColor = (name: string): string => COLOR.get(name) ?? UNDEFINED;

/** The features a plate draws, as the slicer's legend lists them: those it knows in its order, then the rest as the G-code names them. */
export function featuresOf(paths: PlateToolpaths): Array<{ name: string; color: string }> {
  const drawn = new Set(paths.styles.map(([role]) => (role ? paths.roles[role - 1] : "")));
  const known = FEATURES.filter(([name]) => drawn.has(name)).map(([name, color]) => ({ name, color }));
  const rest = [...drawn].filter((name) => !COLOR.has(name)).map((name) => ({ name: name || "Undefined", color: UNDEFINED }));
  return [...known, ...rest];
}

import { fmt } from "@platform/shared/fmt.ts";
import { perProcess } from "@platform/shared/process.ts";
import type { Build, BuildState } from "../../engine/build/state";
import { readPython } from "../build123d/program";
import { printLayout, printMeshes } from "../explode";
import { PRINT_WALL } from "../shapes";
import type { PrintDoc } from "./choices";
import { ensureLoadedForPrint, exportMemo, perExport, perExported, type PrintPlan, printPlan } from "./file";
import { printSettings } from "./group";
import { printJobs, type PrintedRow } from "./jobs";
import { type PieceOverride, pieceSlug } from "./settings";
import { slicedHere } from "./slice";
import { slicedPlates, type Slices, slicesIn, type Slicing } from "./sliced";

/**
 * Printed-parts bill of materials for the Print tab, and what a print's
 * slices (`slice.ts`) get wrong of the part (`shortOf`, `hurriedOf`).
 * Bought parts come from `BomView` directly so they never block on either.
 */
export interface Bill {
  printed: PrintedRow[];
  /** The program's per-piece settings (`count_*`, `walls_*`, `infill_*`, `plate_*`) that name no piece, a sentence each (`uncountedOf`). */
  uncounted: string[];
}

/** The bill of the build on screen, or null with nothing built. */
export async function billOf(s: BuildState): Promise<Bill | null> {
  const build = s.shown;
  if (!build) return null;
  await ensureLoadedForPrint();
  const { counts, overrides } = printSettings(await readPython(build.code)).settings;
  const printed = await printedRows(s, build, counts);
  return { printed, uncounted: await uncountedOf(build, printed, counts, overrides) };
}

/** A sentence about a plate, by its place from 0. */
export interface PlateSaid {
  at: number;
  said: string;
}

/** A print's slices as far as they are made, as the Print tab shows them: with where they stop short of the part, a sentence a plate (`shortOf`), and where they go up faster than their filament sets, a sentence each (`hurriedOf`). */
export interface SlicesSaid {
  slicing: Slicing;
  short: PlateSaid[];
  hurried: PlateSaid[];
}

export async function slicesSaid(s: PrintDoc, slicing: Slicing): Promise<SlicesSaid> {
  const slices = slicesIn(slicing);
  return { slicing, short: slices && s.shown ? await shortOf(s, slices, await printedRows(s, s.shown)) : [], hurried: slices ? hurriedOf(slices) : [] };
}

/**
 * The per-piece settings in the build's `# [Print]` group (`count_*`, `walls_*`,
 * `infill_*`, `plate_*`) that name none of its pieces to print (`printed`),
 * which nothing follows, a sentence each naming the pieces there are and their
 * settings: left behind by a rename (a one-piece part is named after the
 * document), or a name mistyped. The bill's, and check_print's.
 */
export async function uncountedOf(build: Build, printed: readonly PrintedRow[], counts?: Record<string, number>, overrides?: Record<string, PieceOverride>): Promise<string[]> {
  const parsed = counts === undefined || overrides === undefined ? printSettings(await readPython(build.code)).settings : undefined;
  const resolvedCounts = counts ?? parsed?.counts;
  const resolvedOverrides = overrides ?? parsed?.overrides;
  const counted = printed.filter((r) => r.setting);
  const thereCount = !counted.length ? "no piece has a letter or digit in its name to be counted by" : counted.length === 1 ? `the piece is ${counted[0].name}, counted by ${counted[0].setting}` : `the pieces are ${counted.map((r) => `${r.name} (${r.setting})`).join(", ")}`;
  const thereOverride = (prefix: string) => !counted.length ? "no piece has a letter or digit in its name" : counted.length === 1 ? `the piece is ${counted[0].name} (${prefix}_${pieceSlug(counted[0].setting!)})` : `the pieces are ${counted.map((r) => `${r.name} (${prefix}_${pieceSlug(r.setting!)})`).join(", ")}`;
  const missingCounts = Object.entries(resolvedCounts ?? {})
    .filter(([setting]) => !counted.some((r) => r.setting === setting))
    .map(([setting, n]) => `${setting} = ${n} counts no piece, so nothing follows it: ${thereCount}`);
  const slugs = new Set(counted.map((r) => pieceSlug(r.setting!)));
  const missingOverrides = Object.entries(resolvedOverrides ?? {})
    .filter(([slug]) => !slugs.has(slug))
    .flatMap(([slug, ov]) =>
      (["walls", "infill", "plate"] as const).flatMap((field) =>
        ov[field] !== undefined ? [`${field}_${slug} = ${ov[field]} names no piece, so nothing follows it: ${thereOverride(field)}`] : [],
      ),
    );
  return [...missingCounts, ...missingOverrides];
}

/**
 * Where the slices of the build on screen stop short of the part, of what
 * this process has already sliced and laid out for it: none where it has
 * not, and nothing is started. What the status bar lists of the print
 * (printable.ts `items`).
 */
export async function shortHere(s: PrintDoc): Promise<PlateSaid[]> {
  const slices = slicesIn(slicedHere(s));
  const printed = s.shown && perExported(rows(), s, s.shown);
  return slices && printed ? shortOf(s, slices, printed) : [];
}

/** The pieces to print of a build, worked out in the box once per build and export (file.ts perExport): the bill's, and what a slice is measured against. */
export function printedRows(s: BuildState, build: Build, counts?: Record<string, number>): Promise<PrintedRow[]> {
  return perExport(rows(), s, build, async () => {
    // Laid out as the export lays them out, so the bill lists what the file prints.
    const laid = printLayout(s);
    const resolvedCounts = counts ?? printSettings(await readPython(build.code)).settings.counts;
    return printJobs.inBox("printedOf", await printMeshes(laid), resolvedCounts);
  });
}

const rows = () => perProcess("print-bills", () => exportMemo<PrintedRow[]>());

/** What `shortOf` reads of a part's report: where it stands, and its thinnest wall and location. */
type MeasuredHeight = { bbox?: { min: [number, number, number] }; printability?: { minWall: number | null; minWallAt?: [number, number, number] } | null } | null;

/**
 * Where a plate's slice stops short of the part by more than one layer, one
 * sentence per affected plate (used by both the Print tab and `check_print`).
 */
export async function shortOf(s: PrintDoc, slices: Slices, printed: PrintedRow[], cachedPlan?: PrintPlan | { refused: string } | null): Promise<PlateSaid[]> {
  const several = slices.plates.length > 1;
  const plan = several ? (cachedPlan !== undefined ? cachedPlan : await printPlan(s)) : null;
  const laid = plan && "plates" in plan ? plan : undefined;
  // A plate calls a copy by its number, and a piece standing as a settings file's object by that one's name: each is its row's.
  const rowOf = (called: string) => printed.find((r) => r.name === (laid?.pieces.find((p) => p.names.includes(called))?.name ?? called));
  const short: PlateSaid[] = [];
  for (const { at, plate } of slicedPlates(slices)) {
    if ("refused" in plate.toolpaths) continue;
    const on = several ? (laid?.plates[at]?.pieces.map(rowOf) ?? []) : printed.filter((r) => r.count > 0);
    const part = Math.max(0, ...on.map((r) => r?.size[2] ?? 0));
    const { top } = plate.toolpaths;
    const layer = plate.varied?.[1] ?? slices.layers.height;
    if (part - top <= layer + 0.01) continue;
    const heights = several ? `Plate ${at + 1}'s slice is ${fmt(top, 1)} mm tall, its tallest piece ${fmt(part, 1)} mm` : `The slice is ${fmt(top, 1)} mm tall, the part ${fmt(part, 1)} mm`;
    const wall = several ? undefined : thinAbove(s.report as MeasuredHeight, top - layer);
    short.push({ at, said: `${heights}: ${wall !== undefined ? `a ${fmt(wall, 2)} mm wall is too thin to print and is left out` : `what stands above ${fmt(top, 1)} mm is left out`}` });
  }
  return short;
}

/**
 * Where a piece goes up faster than its filament sets (engine/print/gcode.cpp
 * `hurried`), a sentence each, for the Print tab, the status bar and
 * check_print: the slicer slows such layers as far as it may and says nothing
 * of those that are still too quick, and a clip's last 2 mm, at half a second
 * a layer, came out as a blob.
 */
export function hurriedOf(slices: Slices): PlateSaid[] {
  const { plates, projectFilaments } = slices;
  return slicedPlates(slices).flatMap(({ at, plate: { hurried, toolpaths } }) =>
    hurried.map(({ from, to, seconds, asked, tool, pieces }) => {
      const on = pieces.length ? listed(pieces) : plates.length > 1 ? `plate ${at + 1}` : "the print";
      const whole = from < 0.01;
      const last = !("refused" in toolpaths) && toolpaths.top - to < 0.01;
      const where = whole && last ? on : last ? `the top ${fmt(to - from, 1)} mm of ${on}` : whole ? `${on}, up to ${fmt(to, 1)} mm,` : `${on}, from ${fmt(from, 1)} to ${fmt(to, 1)} mm up,`;
      return { at, said: `${where} may come out soft and misshapen: a layer there prints in ${fmt(seconds, 1)} s, and ${projectFilaments[tool]?.material ?? "its filament"} wants ${fmt(asked)} s to set — make it thicker there, or print something as tall beside it` };
    }),
  );
}

/** Names as a plate lists them: each once with how many, "2 × foot", and a run of a name's numbers as its ends, "foot 1–4". */
export function listed(names: readonly string[]): string {
  const of = new Map<string, number>();
  for (const name of names) of.set(name, (of.get(name) ?? 0) + 1);
  const out: string[] = [];
  let run: { stem: string; from: number; to: number } | undefined;
  const end = () => {
    if (!run) return;
    const { stem, from, to } = run;
    out.push(...(to - from >= 2 ? [`${stem} ${from}–${to}`] : Array.from({ length: to - from + 1 }, (_, i) => `${stem} ${from + i}`)));
    run = undefined;
  };
  for (const [name, n] of of) {
    const [, stem, number] = /^(.*\S) (\d+)$/.exec(name) ?? [];
    if (n === 1 && stem !== undefined && run?.stem === stem && Number(number) === run.to + 1) run.to++;
    else {
      end();
      if (n === 1 && stem !== undefined) run = { stem, from: Number(number), to: Number(number) };
      else out.push(n > 1 ? `${n} × ${name}` : name);
    }
  }
  end();
  return out.join(", ");
}

/** The part's thinnest wall, mm, where it is under one extrusion line and stands above `z` over the bed. */
function thinAbove(report: MeasuredHeight, z: number): number | undefined {
  const wall = report?.printability;
  const floor = report?.bbox?.min[2];
  if (!wall?.minWallAt || !wall.minWall || wall.minWall >= PRINT_WALL.line || floor === undefined) return undefined;
  return wall.minWallAt[2] - floor > z ? wall.minWall : undefined;
}

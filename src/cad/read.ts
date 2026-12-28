import { listed } from "@platform/shared/fmt.ts";
import { memo, perProcess } from "@platform/shared/process.ts";
import { z } from "zod";
import type { Timed } from "../engine/build/jobs";
import { keptOnce, readMade } from "../engine/build/outputs";
import type { Build, BuildState } from "../engine/build/state";
import type { Reading } from "../engine/params/params";
import type { BuildReport, CheckItem, Diagnostic, DocumentView } from "../shared/types";
import { motionsOf, readPython } from "./build123d/program";
import { type Left, leftAsk, leftSaid } from "./build123d/behind";
import { partsOf } from "./build123d/parts";
import { madeOf } from "./build123d/poses";
import { hardwareSetting, hardwareView, isAssembly, laidPieces, saidSolids, treeViewFields } from "./build123d/tree";
import { buildChecks, buildLine } from "./checks";
import { explodeView, overlapFault, piecesInside, printLayout } from "./explode";
import { detectMountedHost, type MountedHost } from "./host";
import { after } from "./jobs";
import { readMesh } from "./mesh/meshbin";
import { objects } from "./mesh/names";
import { exactMesh, pieceNames } from "./ops";
import { BOUGHT_NOTES } from "./print/bom/declared";
import { printSettings } from "./print/group";
import type { PrintedAs } from "./print/settings";
import { SECTION_PLANE } from "./section";
import { type CadReport, type CadView, MESH_FORMAT } from "./shared";
import { type SheetOptions, viewSheet } from "./sheet";
import { cadOf, identityOf } from "./state";
import { CORNERS, VIEW_NAMES } from "./shapes";

/**
 * CAD build reading, view fields, completion checks, and look options.
 */

const PREPARE_FRAMES_MS = 3000;

/** Whether positions along a part's motions are weighed ahead of time (quick enough and has motions). */
export const framesAhead = async (doc: BuildState): Promise<boolean> => !!doc.shown && doc.shown.ms <= PREPARE_FRAMES_MS && (await motionsOf(doc.code)).length > 0;

/** Schema for optional view names passed to look and build tools. */
export const VIEWS = z.array(z.enum(VIEW_NAMES)).optional();

/** CAD-specific options for the `look` command. */
export const LOOK_OPTIONS = {
  views: VIEWS.describe("views; all 8 default, none beside an eye"),
  corner: z.enum(CORNERS).optional().describe("iso corner"),
  eye: z
    .object({
      at: z.array(z.number()),
      target: z.array(z.number()),
      up: z.array(z.number()).optional(),
    })
    .strict()
    .optional()
    .describe("camera { at, target, up? } mm"),
  section: SECTION_PLANE.strict().optional().describe("cut plane { axis, offset, keep? }"),
  box: z.object({ min: z.array(z.number()).length(3), max: z.array(z.number()).length(3) }).strict().optional().describe("crop box in mm"),
  width: z.number().int().min(160).max(1600).optional().describe("px per view"),
  apart: z.boolean().optional().describe("explode pieces"),
  hardware: z.boolean().optional().describe("show bought hardware"),
  printed: z.boolean().optional().describe("render printed() layout"),
  pieces: z.array(z.string().min(1)).optional().describe("isolate named pieces"),
  fit_map: z.boolean().optional().describe("bought-part clearance map, and each printed piece and bought part at their tightest, by name"),
  physics: z
    .object({
      trial: z.string().optional().describe("trial name"),
      at_ms: z.number().min(0).max(30000).optional().describe("sim time ms (default 1000)"),
      inputs: z.record(z.string(), z.union([z.number(), z.boolean()])).optional().describe("sim.js inputs"),
    })
    .strict()
    .optional()
    .describe("MuJoCo snapshot at at_ms with overlays"),
};

/** Blob key for a build's viewport mesh, versioned by MESH_FORMAT. */
export const meshName = (key: string): string => `${key}.${MESH_FORMAT}.mesh`;

/** The viewport's mesh of a build: kept under `meshName`, rebuilt if missing. */
export const buildMesh = (b: Build): Promise<string> => keptOnce(meshName(b.output), () => exactMesh(objects(b.output)));

/** The build's mesh including bought hardware solids (1:1 with physics solid indices), rebuilt if missing. */
export const buildAllMesh = (b: Build): Promise<string> => keptOnce(meshName(`${b.output}-all`), () => exactMesh(objects(b.output, true)));

const hostCache = perProcess("mounted-host", () => memo<string, Promise<MountedHost | null>>({ most: 16 }));

/** Cached stationary horizontal mounting host (`have=True, fixed=True` desk/table/workbench/shelf) for `shown`, if any. */
export const mountedHostOf = (shown: Build): Promise<MountedHost | null> => {
  const made = madeOf(shown);
  if (!made?.fixed?.length || !made.bought) return Promise.resolve(null);
  return hostCache.get(shown.output, async (drop) => {
    try {
      const bytes = await readMade(await buildAllMesh(shown));
      if (!bytes) {
        drop();
        return null;
      }
      return detectMountedHost(readMesh(bytes).mesh, made);
    } catch (err) {
      drop();
      throw err;
    }
  });
};

/** Box jobs run side by side after a build exits: measure, viewport mesh, and what its poses leave behind, where one may. */
export const afterBuild = (key: string, build: string, as: PrintedAs, kept?: Readonly<Record<string, unknown>>) => {
  const left = leftAsk(kept);
  return [
    after("measureBuild", objects(key), build, kept ? saidSolids(kept) : undefined, laidPieces(key, kept), as),
    after("exactMesh", objects(key)),
    ...(left ? [after("leftBehind", objects(key, true), left)] : []),
  ];
};

/** Program-level diagnostics added after box measurements (BOM, print settings, hardware setting). */
function programNotes(read: Reading, readings: Readonly<Record<string, unknown>>): Diagnostic[] {
  const { faults, notes } = printSettings(read);
  return [...BOUGHT_NOTES(read, readings), ...faults, ...notes, ...hardwareSetting(read)];
}

/** Reads measured build + mesh results from the box into report fields, diagnostics, and ms. */
export async function readBuild(key: string, code: string, made: readonly Timed<unknown>[], readings: Readonly<Record<string, unknown>>): Promise<{ fields: Record<string, unknown>; diagnostics: Diagnostic[]; ms: number }> {
  const [measured, mesh, left] = made as [Timed<CadReport>, Timed<Uint8Array>, Timed<Left[]> | undefined];
  void keptOnce(meshName(key), async () => mesh.result);
  const { ok: _ok, build: _build, ...fields } = measured.result;
  const behind = (left ? leftSaid(readings, left.result) : []).map((message): Diagnostic => ({ code: "left-behind", category: "compilation", severity: "warning", message }));
  return {
    fields,
    diagnostics: [...behind, ...measured.result.diagnostics, ...programNotes(await readPython(code), readings)],
    ms: Math.max(measured.ms, mesh.ms, left?.ms ?? 0),
  };
}

/** Whether a build has no geometry and cannot be judged by checks. */
export const emptyBuild = (project: BuildState): string | undefined => (project.report?.diagnostics.some((d) => d.code === "empty-geometry") ? "the latest build has no geometry" : undefined);

/** The completion gate's reading of the build itself: its faults (geometry, per piece in an assembly), and the measures it is missing, which say nothing of the part. */
export async function unmetOf(project: BuildState): Promise<{ faults: Diagnostic[]; unchecked: string[] }> {
  const report = project.report as CadReport;
  const geometryFaults = (diagnostics: Diagnostic[]) => diagnostics.filter((d) => d.category === "geometry" && d.severity !== "info");
  const unchecked = report.printability ? [] : ["geometry: the build has no measured geometry checks"];
  let faults = geometryFaults(report.diagnostics);
  if (isAssembly(report)) {
    const view = await explodeView(project);
    if (!view) unchecked.push("assembly: the pieces could not be checked");
    else if (view.pieces.length > 1) {
      const aggregate = new Set(["open-surface", "zero-skin", "mesh-status", "fragment-candidate"]);
      faults = [...faults.filter((d) => !aggregate.has(d.code)), ...view.faults.flatMap((p) => geometryFaults(p.diagnostics))];
    }
  }
  return { faults, unchecked };
}

/** CAD fields, summary line, and build checks added to DocumentView. */
export async function cadView(doc: BuildState, onScreen: BuildReport | undefined): Promise<{ fields: Omit<CadView, keyof DocumentView>; line?: string; checks: CheckItem[] }> {
  const explode = cadOf(doc).explode;
  const pieces = explode?.code === doc.code && explode.files === (doc.filesId ?? "") ? explode.pieces : undefined;
  const assembly = (pieces?.names.length ?? 0) > 1;
  const report = onScreen as CadReport | undefined;
  const line = buildLine(report, pieces?.names.length ?? 0);
  const made = doc.shown ? madeOf(doc.shown) : undefined;
  const fallbackNames = doc.shown && made && !made.names ? await pieceNames(objects(doc.shown.output, !!made.bought)).catch(() => undefined) : undefined;
  const parts = partsOf(made, fallbackNames);
  if (doc.shown && made?.fixed?.length && made.bought && parts.length) {
    const host = await mountedHostOf(doc.shown).catch(() => null);
    if (host?.solids.length) {
      const hostSolids = new Set(host.solids);
      for (const p of parts) {
        if (p.bodies.length > 0 && p.bodies.every((b) => hostSolids.has(b))) p.host = true;
      }
    }
  }
  const fields: Omit<CadView, keyof DocumentView> = {
    ...(doc.shown ? { motion: (await identityOf(doc, doc.shown)).motion, mesh: meshName(doc.shown.output) } : {}),
    programMotion: (await identityOf(doc)).motion,
    ...(assembly ? { pieces: pieces!.names } : {}),
    ...(parts.length ? { parts } : {}),
    ...(made?.physics?.trials?.length ? { physicsTrials: made.physics.trials.length } : {}),
    ...(made?.studies?.length ? { studies: made.studies.map(({ id, name }) => ({ id, name })) } : {}),
    ...(made?.loadCases?.length ? { loadCases: made.loadCases.length } : {}),
    ...treeViewFields(doc, report),
  };
  return { fields, ...(line ? { line } : {}), checks: buildChecks(report, pieces?.faults, pieces?.overlap, pieces?.names.length) };
}

/** Computes assembly piece names, faults, and what sits inside what in the background after a page reads a document. */
export async function cadAfterRead(doc: BuildState, announce: () => void): Promise<void> {
  const { code } = doc, files = doc.filesId ?? "";
  const cache = cadOf(doc);
  if (!doc.report?.ok || !(isAssembly(doc.report as CadReport) || hardwareView(doc)) || (cache.explode?.code === doc.code && cache.explode.files === files && cache.explode.pieces)) return;
  const pending = Promise.all([explodeView(doc), piecesInside(doc)]);
  try {
    const [view, inside] = await pending;
    // The one kept now: where Explode was pressed meanwhile, that ask put its own in place of this one's (explode.ts explodeView).
    const entry = cache.explode;
    if (entry?.code !== code || entry.files !== files || (!view && !inside)) return;
    const several = !!view && view.pieces.length > 1;
    entry.pieces = { names: view?.pieces.map((p) => p.name) ?? [], faults: several ? view.faults : [], ...(inside?.length ? { overlap: overlapFault(inside) } : {}) };
    announce();
  } catch {
    // Not kept: the next read asks again.
  }
}

/** Returns the part laid out for printing, or a refusal where nothing is built or it is empty. */
export function cadExported(doc: BuildState): BuildState | { refused: string } {
  if (!doc.shown) return { refused: `the part does not build: ${doc.report?.error?.split("\n")[0] || "the render failed"}` };
  const laid = printLayout(doc);
  const empty = laid.report?.diagnostics.find((d) => d.code === "empty-geometry");
  return empty ? { refused: `there is nothing to print: ${empty.message}` } : laid;
}

/** Renders a view sheet of `of`, defaulting the section plane to `doc`'s viewport section. */
/** The views a build's sheet shows where none are asked for after a small change (`sheetViews`), and those it then leaves out. */
const GLANCE = ["isometric", "top", "front", "section"] as const;
const LEFT_OUT = VIEW_NAMES.filter((v) => !(GLANCE as readonly string[]).includes(v));

/**
 * The views a build's sheet shows unasked, after the build `before`: all
 * eight for a first build, or one whose size, volume, bodies or pieces moved
 * (by more than a millimeter and 5 %); the four that show most after a change
 * that leaves them as they were, the rest left for the agent to ask for. Eight
 * pictures of a fillet's new radius cost the agent's context more than they
 * tell it.
 */
export function sheetViews(before: BuildReport | null | undefined, after: BuildReport): { views?: SheetOptions["views"]; leftOut?: string } {
  const [was, now] = [before as CadReport | null | undefined, after as CadReport];
  if (!was?.ok || !now.ok || !was.bbox || !now.bbox) return {};
  const moved = (a: number | undefined, b: number | undefined) => a === undefined || b === undefined || Math.abs(a - b) > Math.max(1, 0.05 * Math.max(Math.abs(a), Math.abs(b)));
  const changed = now.bbox.size.some((v, i) => moved(v, was.bbox!.size[i])) || moved(now.volume, was.volume) || now.solidCount !== was.solidCount || now.pieces !== was.pieces;
  return changed ? {} : { views: [...GLANCE], leftOut: `${listed(LEFT_OUT, "and")} left out, the part's size, volume and bodies having changed little: views asks for them` };
}

export const cadPicture = (of: BuildState, doc: BuildState, asked: SheetOptions) => viewSheet(of, { ...asked, section: asked.section ?? cadOf(doc).section });

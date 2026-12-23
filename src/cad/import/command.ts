import { z } from "zod";
import { json } from "@platform/shared/response.ts";
import { workspaceFile } from "../../commands/addfile";
import { builtDoc, type Doc, FAULTS, OK, rebuild, refused, type Result } from "../../commands/commands";
import { writerRefusal } from "../../commands/draft";
import type { Session } from "../../document/session";
import type { Build } from "../../engine/build/state";
import { claim } from "../../shared/limits";
import { pythonImports } from "../build123d/imports";
import { BUILD123D } from "../build123d/names";
import { BAMBU_PROJECT } from "../print/bambu/project";
import { triangles } from "../state";
import { formatOf, importModel, modelSource, useModel } from "./convert";
import { FORMAT_NAMES, MODEL_FORMATS } from "./formats";
import { describeComparison, describeInspection, describeVersions } from "./inspect";
import { importJobs } from "./jobs";

/**
 * import_model and compare_model, a part's commands: a model file of the
 * project made into what the document's language places and measured, and
 * the built part checked against it. Placed right after add_file in the
 * table (commands/table.ts), as a model reaches for them once it has added
 * the file.
 */

const IMPORT = z.object({
  path: z.string().min(1).describe("model path, e.g. assets/bracket.step"),
  body: z.string().optional().describe("single body name"),
  section: z.string().regex(/^\s*[xyz]\s*=\s*-?\d+(\.\d+)?\s*$/).optional().describe('outline plane, e.g. "z = 2.5"'),
});

/**
 * A model file made into what the document's language places (convert.ts),
 * and measured for a rebuild (inspect.ts says how), with a picture of it as the file
 * has it. The program is the agent's to change: to place the model as it
 * is, or to rebuild it and compare.
 */
async function importModelCommand(p: Doc, a: z.infer<typeof IMPORT>): Promise<Result> {
  const s = await p.current();
  const cut = a.section ? /([xyz])\s*=\s*(-?[\d.]+)/.exec(a.section) : null;
  const c = await importModel(s, a.path, { ...(a.body ? { only: a.body } : {}), ...(cut ? { section: { axis: cut[1] as "x" | "y" | "z", offset: Number(cut[2]) } } : {}) });
  if ("refused" in c) return refused(c.refused);
  const names = c.bodies.map((b) => b.name);
  if (a.body && !names.includes(a.body)) return refused(`${a.path} has no body named ${a.body}; its bodies are ${names.join(", ")}`);
  const inspection = c.inspection!;
  const several = c.bodies.length > 1;
  const picture = c.picture;
  const name = BUILD123D.name;
  return {
    lines: [
      `${a.path}: ${FORMAT_NAMES[c.format]}, ${several ? `${c.bodies.length} bodies` : "one body"}, in millimeters, ${c.format === "kicad" ? "centered at X=0, Y=0" : "in its own coordinates"}.`,
      `For ${name}: ${c.placing} — \`${pythonImports.uses(c.placing)}\`, then \`${pythonImports.call(c.module)}\` places the model as it is${several && c.format !== "kicad" ? `, and one function places each body alone: ${c.bodies.map((b) => `${pythonImports.called(b.module!)} (${b.name})`).join(", ")}` : ""}. Written into the workspace; build_project makes it part of a version.`,
      ...(c.read ? BAMBU_PROJECT.words(c.read, { path: a.path, painted: c.painted }) : []),
      ...(c.kicadSummary ?? []),
      ...describeInspection(inspection, name, { ...(a.body ? { only: a.body } : {}) }),
    ],
    exit: OK,
    ...(picture ? { pictures: { dataUrl: picture.dataUrl, shows: `${a.path} as the file has it, in its own colors: ${picture.view.split("+").join(", ")}, tiled, each named under it` } } : {}),
    next:
      c.format === "kicad"
        ? `to build an enclosure or mount around this PCB, import ${c.placing}, use BOARD_SIZE / MOUNTING_HOLES / COMPONENTS for exact standoffs and cutouts, and mark the placed PCB bought = "after" and have = True so it stays out of the print and toggles with Hardware${rebuild()}`
        : `to use the model as it is — to cut, drill or add to — place ${pythonImports.called(c.module)} in ${BUILD123D.main}${rebuild()}; to make it parametric, rebuild it as a program in these same coordinates from these measurements, and run compare_model with this path after each build`,
  };
}

const COMPARE = z.object({
  path: z.string().min(1).describe("reference model path"),
  tolerance: z.number().positive().max(10).optional().describe("tolerance in mm"),
  width: z.number().int().min(160).max(1200).optional().describe("px per view"),
  views: z.array(z.string()).optional().describe("diff views"),
});

/** The built part against the model file it rebuilds (`import.compare`), by the engine: the check a rebuild runs until they match. */
async function compareModelCommand(p: Doc, a: z.infer<typeof COMPARE>): Promise<Result> {
  const s = await builtDoc(p);
  if (!("id" in s)) return s;
  // A part's report counts its triangles (CAD's `faceCount`): none is no geometry.
  if (!s.shown || !(s.shown.report as { faceCount?: number }).faceCount) return refused("the part has no geometry to compare", `write it${rebuild()}`);
  const format = formatOf(a.path);
  if (typeof format === "object") return refused(format.refused);
  const bytes = await workspaceFile(s, a.path);
  if (!(bytes instanceof Uint8Array)) return refused(bytes.refused);
  const solids = await modelSource(s, a.path);
  if (solids && "refused" in solids) return refused(solids.refused);
  const compared = await importJobs.inBox("compare", triangles(s.shown), solids ?? bytes, format, {
    ...(a.tolerance ? { tolerance: a.tolerance } : {}),
    pictures: { width: a.width ?? 280, ...(a.views?.length ? { views: a.views } : {}) },
  });
  if ("error" in compared) return refused(`${a.path} could not be read: ${compared.error}`);
  const { comparison, picture } = compared;
  return {
    lines: describeComparison(comparison, a.path),
    exit: comparison.match ? OK : FAULTS,
    ...(picture ? { pictures: { dataUrl: picture.dataUrl, shows: `the part (top row) and ${a.path} (bottom row), framed alike, from the ${picture.view.split("+").join(", ")}: gray within ${comparison.tolerance} mm of the other, red where the part has material the model lacks, blue where it lacks material the model has` } } : {}),
    next: comparison.match
      ? "the rebuild matches: say so, and which of its sizes are parameters"
      : `change the program where the regions and the colors show the two differ — each missing piece is a feature to add, each extra piece one to cut — and keep each feature's size from the measurements${rebuild("compare_model again")}`,
  };
}

/**
 * Two versions' builds compared, which the core asks for Changes in History
 * and compare_versions (document/changes.ts): by the engine as
 * compare_model compares (`import.versions`), the later as the part, in the words
 * of versions (comparison.ts describeVersions), with the picture, each
 * version "#5" in both. Nothing where either has no geometry or the box
 * could not compare them: the comparison then says what changed in the
 * program alone.
 */
export async function versionsCompared(after: Build, before: Build, versions: { after: number; before: number }) {
  if (![after, before].every((b) => (b.report as { faceCount?: number }).faceCount)) return undefined;
  const names = { after: `#${versions.after}`, before: `#${versions.before}` };
  const compared = await importJobs.inBox("versions", triangles(after), triangles(before), { pictures: { width: 280, labels: [names.after, names.before] } }).catch(() => undefined);
  if (!compared) return undefined;
  const { comparison, picture } = compared;
  return {
    lines: describeVersions(comparison, names),
    ...(picture ? { picture: { dataUrl: picture.dataUrl, shows: `${names.after} (top row) and ${names.before} (bottom row), framed alike, from the ${picture.view.split("+").join(", ")}: gray within ${comparison.tolerance} mm of the other, red where ${names.after} has material ${names.before} lacks, blue where it lacks material ${names.before} has` } } : {}),
  };
}

export const IMPORT_MODEL = {
  schema: IMPORT,
  description: `Import a CAD/mesh file (${MODEL_FORMATS}) for ${BUILD123D.name} and measure its size, bodies, faces, holes, and rounds.`,
  readOnly: false,
  run: importModelCommand,
};

export const COMPARE_MODEL = {
  schema: COMPARE,
  description: "Diff the built part against a reference model (volume, missing/extra regions, surface error, visual diff).",
  readOnly: true,
  run: compareModelCommand,
};

/** `POST /api/session/$id/files/import` — import a project model file into `main.py` and build it. */
export async function useInPart({ request, open }: { request: Request; open(): Promise<Session> }): Promise<Response> {
  let path: unknown;
  try {
    ({ path } = (await request.json()) as { path?: unknown });
  } catch {
    return json({ ok: false, error: "the body is not JSON" }, 400);
  }
  if (typeof path !== "string" || !path) return json({ ok: false, error: "path is required" }, 400);
  const slot = claim("render");
  if ("response" in slot) return slot.response;
  try {
    const s = await open();
    const busy = writerRefusal(s);
    if (busy) return json({ ok: false, error: `The agent is working on this document: ${busy}.` }, 409);
    const r = await useModel(s, path);
    if ("refused" in r) return json({ ok: false, error: r.refused }, 400);
    return json({ ok: !r.error, saved: r.saved, module: r.converted.module, ...(r.error ? { error: r.error } : {}) });
  } finally {
    slot.release();
  }
}

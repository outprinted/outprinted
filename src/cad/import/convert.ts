import { createHash } from "node:crypto";
import { posix } from "node:path";
import { putFile, workspaceFile, workspaceFiles } from "../../commands/addfile";
import { changeFiles, probeWorkspace, standing, writerRefusal } from "../../commands/draft";
import type { Session } from "../../document/session";
import type { AddedParam } from "../../engine/params/params";
import { brand } from "../../shared/built";
import { projectLimits } from "../../store/files";
import { type ImportedModel, isSafePythonIdent, pythonImports } from "../build123d/imports";
import { BUILD123D } from "../build123d/names";
import { addPython, readPython } from "../build123d/program";
import { type HeldObjects, objects, stlHeader } from "../mesh/names";
import type { ParsedMesh } from "../mesh/triangles";
import { BAMBU_PROJECT, type Project } from "../print/bambu/project";
import { FORMAT_NAMES, isSolid, MEDIA_TYPES, MODEL_FORMATS, type ModelFormat, modelFormat, nativeCad } from "./formats";
import { type Imported, importJobs } from "./jobs";
import { describeKicadBoard, generateKicadModule, type KicadBoard, parseKicadPcb, resolveKicadModels } from "./kicad";

/**
 * Converts imported STEP/mesh model files into build123d Python loader modules
 * (and per-body STLs when needed), optionally adding slicer settings from 3MF
 * projects and placing the model into `main.py` (`useModel`).
 */

/**
 * A module's name from a file's: "Bracket v2.step" → "bracket_v2_step", never
 * a builtin's or a library's. A name with no letters a program takes (one in
 * Hebrew, say) is named after the file's own bytes, so two such files keep
 * two modules.
 */
export function moduleName(path: string): string {
  const file = path.split("/").pop() ?? "";
  const dot = file.lastIndexOf(".");
  const plain = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  const stem = plain(dot > 0 ? file.slice(0, dot) : file) || `model_${createHash("sha1").update(file).digest("hex").slice(0, 6)}`;
  const ext = dot > 0 ? plain(file.slice(dot + 1)) : "";
  const name = ext ? `${stem}_${ext}` : stem;
  return isSafePythonIdent(name) ? name : `m_${name}`;
}

const placingFile = (path: string) => pythonImports.file(path, moduleName(path));

function placedIn(code: string, path: string): boolean {
  return !!modelFormat(path) && pythonImports.placed(code, placingFile(path));
}

/** Each body's name as a file's and a module's, each once: "bolt", "bolt_2". */
function bodyNames(names: string[]): string[] {
  const used = new Map<string, number>();
  return names.map((n) => {
    const base = n.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "body";
    const seen = (used.get(base) ?? 0) + 1;
    used.set(base, seen);
    return seen === 1 ? base : `${base}_${seen}`;
  });
}

export interface Converted {
  path: string;
  format: ModelFormat;
  /** The file written beside the model to place it, in the document's language (`imports.file`), and the module in it that places the whole of it. */
  placing: string;
  module: string;
  /** Each body, with the module that places it alone where there are several. */
  bodies: Array<{ name: string; module?: string; color: string | null }>;
  /** The files the import writes, the placing file and any meshes, by project path. */
  files: Map<string, Uint8Array>;
  /** Its measurements and its picture, where they were asked for (convertModel `look`). */
  inspection?: Imported["inspection"];
  picture?: Imported["picture"];
  /** The bodies a slicer painted, whose paint the import does not keep. */
  painted: string[];
  /** What was read of the file besides its shape: a slicer's project's print settings (`readBeside`). */
  read?: Project;
  /** Semantic board/hole/component summary for KiCad PCBs. */
  kicadSummary?: string[];
}

/** The parameters what was read beside the shape adds to the program, and the group they go in; none where nothing was read. */
const addsOf = (c: Pick<Converted, "path" | "read">): { group: string; params: AddedParam[] } | undefined => (c.read ? BAMBU_PROJECT.adds(c.read, c.path) : undefined);

/** What a file of a slicer's project's extension says besides its shape, read by BAMBU_PROJECT; nothing where none does or the file is no project. */
async function readBeside(path: string, bytes: Uint8Array): Promise<Project | undefined> {
  if (!BAMBU_PROJECT.extensions.includes(posix.extname(path).toLowerCase())) return undefined;
  return (await BAMBU_PROJECT.read(bytes)) ?? undefined;
}

/** Why a file is not one this imports, or its format. */
export function formatOf(path: string): ModelFormat | { refused: string } {
  const format = modelFormat(path);
  if (format) return format;
  const native = nativeCad(path);
  return { refused: native ? `${path} is ${native}` : `${path} is not a model file this reads: it takes ${MODEL_FORMATS}` };
}

export function aboutModel(path: string): { is: string; next?: string; type?: string } | undefined {
  const model = modelFormat(path);
  if (model) {
    const type = MEDIA_TYPES[model];
    return { is: `a model file (${FORMAT_NAMES[model]})`, next: `import_model reads it into a function ${BUILD123D.name} places, and measures it`, ...(type ? { type } : {}) };
  }
  const native = nativeCad(path);
  return native ? { is: native } : undefined;
}

export const placedModels = (code: string, paths: readonly string[]): string[] => paths.filter((path) => placedIn(code, path));

interface PreparedKicad {
  board: KicadBoard;
  files: Map<string, Uint8Array>;
  placing: string;
  module: string;
  summary: string[];
}

function prepareKicad(
  path: string,
  bytes: Uint8Array,
  projectFiles: ReadonlyMap<string, Uint8Array>,
  opts: { skipHost?: boolean } = {},
): PreparedKicad | { refused: string } {
  const board = parseKicadPcb(bytes);
  if ("error" in board) return { refused: `${path} could not be read: ${board.error}` };
  const module = moduleName(path);
  const placing = placingFile(path);
  let usedBytes = 0;
  for (const b of projectFiles.values()) usedBytes += b.length;
  const remaining = Math.max(0, projectLimits().bytes - usedBytes);
  const maxCopyBytes = Math.min(32 * 1024 * 1024, Math.floor(remaining * 0.5));
  const resolved = resolveKicadModels(board, {
    pcbPath: path,
    moduleName: module,
    projectFiles,
    maxCopyBytes,
    ...(opts.skipHost !== undefined ? { skipHost: opts.skipHost } : {}),
  });
  const pyCode = generateKicadModule(board, resolved, { file: posix.basename(path), module });
  const files = new Map<string, Uint8Array>([[placing, new TextEncoder().encode(pyCode)], ...resolved.copiedFiles]);
  const summary = describeKicadBoard(board, resolved, { placing, module });
  return { board, files, placing, module, summary };
}

function kicadConverted(
  path: string,
  prepared: PreparedKicad,
  read?: { bodies: readonly { name?: string; color: string | null }[]; inspection?: Converted["inspection"]; picture?: Converted["picture"] },
): Converted {
  return {
    path,
    format: "kicad",
    placing: prepared.placing,
    module: prepared.module,
    bodies: read
      ? read.bodies.map((b) => ({ name: b.name || "pcb", color: b.color }))
      : [{ name: "pcb", color: prepared.board.color }, ...prepared.board.components.map((c) => ({ name: c.ref, color: c.color }))],
    files: prepared.files,
    ...(read?.inspection ? { inspection: read.inspection } : {}),
    ...(read?.picture ? { picture: read.picture } : {}),
    painted: [],
    kicadSummary: prepared.summary,
  };
}

async function probeKicadSolids(s: Session, path: string, prepared: PreparedKicad): Promise<HeldObjects | { refused: string }> {
  const probeCode = ["from build123d import *", "from ocp_vscode import show", pythonImports.uses(prepared.placing), "", `show(${prepared.module}())`, ""].join("\n");
  const { report, probe } = await probeWorkspace(s, () => probeCode, prepared.files);
  if (!report.ok || !probe.shown) return { refused: `${path} could not be read: ${BUILD123D.name} said ${report.error ?? "nothing it made"}` };
  return objects(probe.shown.output);
}

export async function modelSource(s: Session, path: string): Promise<HeldObjects | undefined | { refused: string }> {
  const format = formatOf(path);
  if (typeof format !== "string") return undefined;
  if (format === "kicad") {
    const bytes = await workspaceFile(s, path);
    if (!(bytes instanceof Uint8Array)) return bytes;
    const files = await workspaceFiles(s);
    const prepared = prepareKicad(path, bytes, files);
    if ("refused" in prepared) return prepared;
    return probeKicadSolids(s, path, prepared);
  }
  if (!isSolid(format)) return undefined;
  const program = pythonImports.read(path, format);
  const { report, probe } = await probeWorkspace(s, () => program);
  if (!report.ok || !probe.shown) return { refused: `${path} could not be read: ${BUILD123D.name} said ${report.error ?? "nothing it made"}` };
  return objects(probe.shown.output);
}

export async function convertModel(
  path: string,
  bytes: Uint8Array,
  opts: { look?: { only?: string; section?: { axis: "x" | "y" | "z"; offset: number } }; solids?: HeldObjects | ParsedMesh[]; projectFiles?: ReadonlyMap<string, Uint8Array>; skipHost?: boolean } = {},
): Promise<Converted | { refused: string }> {
  const { look, solids } = opts;
  const format = formatOf(path);
  if (typeof format === "object") return format;
  if (format === "kicad") {
    const prepared = prepareKicad(path, bytes, opts.projectFiles ?? new Map(), { skipHost: opts.skipHost ?? true });
    if ("refused" in prepared) return prepared;
    if (solids) {
      const read = await importJobs.inBox("model", solids, "step", stlHeader(brand().name, BUILD123D.name), { reads: true, ...(look ? { inspect: look, picture: { width: 360, height: 270 } } : {}) });
      if ("error" in read) return { refused: `${path} could not be read: ${read.error}` };
      return kicadConverted(path, prepared, read);
    }
    return kicadConverted(path, prepared);
  }
  const read = await importJobs.inBox("model", solids ?? bytes, format, stlHeader(brand().name, BUILD123D.name), { reads: pythonImports.reads(path, bytes), ...(look ? { inspect: look, picture: { width: 360, height: 270 } } : {}) });
  if ("error" in read) return { refused: `${path} could not be read: ${read.error}` };
  const dir = posix.dirname(path);
  const file = posix.basename(path);
  const module = moduleName(path);
  const placing = placingFile(path);
  const files = new Map<string, Uint8Array>();
  const { direct, min, max } = read;
  const names = bodyNames(read.bodies.map((b) => b.name));
  const several = read.bodies.length > 1;
  const bodies = read.bodies.map((b, i) => ({ name: b.name || names[i], ...(several ? { module: `${module}_${names[i]}` } : {}), color: b.color, mesh: direct ? file : `${module}/${names[i]}.stl`, ...(b.at === undefined ? {} : { at: b.at }) }));
  if (!direct) read.stls.forEach((stl, i) => files.set(dir === "." ? bodies[i].mesh : `${dir}/${bodies[i].mesh}`, stl));
  const size = [0, 1, 2].map((k) => round(max[k] - min[k])).join(" × ");
  const model: ImportedModel = { file, format: FORMAT_NAMES[format], solid: isSolid(format), name: module, bodies, size, min: min.map(round), max: max.map(round) };
  const text = pythonImports.text(model);
  files.set(placing, new TextEncoder().encode(text));
  const beside = await readBeside(path, bytes);
  return { path, format, placing, module, bodies: bodies.map(({ mesh: _, at: __, ...b }) => b), files, ...(read.inspection ? { inspection: read.inspection } : {}), ...(read.picture ? { picture: read.picture } : {}), painted: read.painted, ...(beside ? { read: beside } : {}) };
}

const round = (x: number) => Math.round(x * 100) / 100;

export async function importModel(s: Session, path: string, look: NonNullable<NonNullable<Parameters<typeof convertModel>[2]>["look"]>): Promise<Converted | { refused: string }> {
  const refused = writerRefusal(s);
  if (refused) return { refused };
  const format = formatOf(path);
  if (typeof format === "object") return format;
  let c: Converted | { refused: string };
  if (format === "kicad") {
    const bytes = await workspaceFile(s, path);
    if (!(bytes instanceof Uint8Array)) return bytes;
    const files = await workspaceFiles(s);
    const prepared = prepareKicad(path, bytes, files);
    if ("refused" in prepared) return prepared;
    const solids = await probeKicadSolids(s, path, prepared);
    if ("refused" in solids) return solids;
    const read = await importJobs.inBox("model", solids, "step", stlHeader(brand().name, BUILD123D.name), { reads: true, inspect: look, picture: { width: 360, height: 270 } });
    if ("error" in read) return { refused: `${path} could not be read: ${read.error}` };
    c = kicadConverted(path, prepared, read);
  } else {
    const bytes = await workspaceFile(s, path);
    if (!(bytes instanceof Uint8Array)) return bytes;
    const solids = await modelSource(s, path);
    if (solids && "refused" in solids) return solids;
    c = await convertModel(path, bytes, { look, ...(solids ? { solids } : {}) });
  }
  if ("refused" in c) return c;
  for (const [p, body] of c.files) {
    const put = await putFile(s, p, body);
    if (put) return put;
  }
  return c;
}

const PIECES = 12;

export async function useModel(s: Session, path: string): Promise<{ saved: "version" | "draft"; error?: string; converted: Converted } | { refused: string }> {
  const { code, files } = await standing(s);
  const bytes = files.get(path);
  if (!bytes) return { refused: `no file ${path} in the project` };
  if (placedIn(code, path)) return { refused: `${path} is in the part already: ${BUILD123D.main} uses ${placingFile(path)}` };
  const format = formatOf(path);
  if (typeof format === "object") return format;
  let c: Converted | { refused: string };
  if (format === "kicad") {
    const prepared = prepareKicad(path, bytes, files);
    if ("refused" in prepared) return prepared;
    c = kicadConverted(path, prepared);
  } else {
    const solids = await modelSource(s, path);
    if (solids && "refused" in solids) return solids;
    c = await convertModel(path, bytes, solids ? { solids } : {});
  }
  if ("refused" in c) return c;
  const r = await changeFiles(s, { add: c.files, edit: (code) => placeIn(code, c) }, `import ${path}`, { build: true });
  return "refused" in r ? r : { ...r, converted: c };
}

async function placeIn(code: string, c: Pick<Converted, "path" | "format" | "placing" | "module" | "bodies" | "read">): Promise<string> {
  const calls = c.format !== "kicad" && c.bodies.length > 1 && c.bodies.length <= PIECES ? c.bodies.map((b) => pythonImports.call(b.module!)) : [pythonImports.call(c.module)];
  const at = { file: c.placing, calls, model: c.path.split("/").pop() ?? c.path };
  const adds = addsOf(c);
  const add = async (src: string) => (adds?.params.length ? addPython(src, adds.group, adds.params) : src);
  if (!code.trim()) return add(await pythonImports.place("", at));
  if (adds?.params.length && !(await readPython(code)).params.some((p) => p.group.toLowerCase() === adds.group.toLowerCase() && p.name === adds.params[0].name)) code = await add(code);
  return pythonImports.place(code, at);
}

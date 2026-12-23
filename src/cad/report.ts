import type { BuildState } from "../engine/build/state";
import { checksSaid } from "../engine/checks/check";
import { exporters } from "../engine/output/exporter";
import { visibleParamNames } from "../engine/params/panel";
import { listed, plural, within } from "@platform/shared/fmt.ts";
import type { BuildReport, Diagnostic } from "../shared/types";
import { isAssembly } from "./build123d/tree";
import { explodeView, overlapFault, piecesInside } from "./explode";
import type { CadReport } from "./shared";

/** What CAD's build report returns to the core report formatter. */
export interface Told {
  fields: Record<string, unknown>;
  since?: Record<string, unknown>;
  after?: Record<string, unknown>;
  faults?: { key: string; title: string; items: Diagnostic[] };
  lines: string[];
  /** The same lines without `since`: what of them is the build's own, whichever came before it. */
  facts?: string[];
  next?: string;
}

const n2 = (x: number) => Math.round(x * 100) / 100;

/** What a build that failed leaves on screen: the last good one, where there is one. */
const failed = (doc: BuildState) => `The program did not build, so ${doc.shown ? "the previous geometry is still showing" : "there is no part to show yet"}; the program is kept for you to repair.`;

/** What a client outside the app does once the part is what was asked for: export it — the file the table suggests, where an exporter does (print's Bambu project) — the check tools the checks installed first. */
function afterClean(): string {
  const { tools } = checksSaid();
  const asked = ["check_params", "check_motion", "check_print"].filter((t) => tools.has(t));
  const matter = asked.length > 1 ? "they matter" : "it matters";
  const suggested = exporters().find((e) => e.suggested);
  const bambu = suggested ? ` (${suggested.id})` : "";
  return `when the part is what was asked for, export_model${bambu}${asked.length ? ` — ${listed(asked, "or")} first where ${matter}` : ""}`;
}

/** The numbers a model steers by, as `told` gives them: rounded to hundredths, a large volume in cm³ too, and where the thinnest wall is. */
function fieldsOf(r: CadReport) {
  return {
    volume: r.volume !== undefined ? n2(r.volume) : undefined,
    // Models divide by the wrong power of ten when they convert; a 15 000 cm³
    // balloon was reported as "15.6 cm³". Give them the converted figure.
    volumeCm3: r.volume !== undefined && r.volume >= 1000 ? Math.round((r.volume / 1000) * 10) / 10 : undefined,
    boundingBox: r.bbox && { size: r.bbox.size.map(n2), min: r.bbox.min.map(n2), max: r.bbox.max.map(n2) },
    centerOfMass: r.centerOfMass?.map(n2),
    triangles: r.faceCount,
    bodies: r.solidCount,
    // A colored insert is a body but no piece: the letters in a name plate's
    // pockets print with the plate, as its 3MF and the Print tab have them.
    bodyVolumes: (r.solidCount ?? 0) > 1 ? r.bodyVolumes?.map(n2) : undefined,
    insertVolumes: r.insertVolumes?.map(n2),
    supportVolumes: r.supportVolumes?.map(n2),
    colors: r.colors,
    watertight: r.printability ? r.printability.openEdges === 0 : undefined,
    // Where, too: a bare number sends a model looking for a wall it cannot see.
    thinnestWall: r.printability ? (r.printability.minWall === null ? ("not measured" as const) : { mm: r.printability.minWall, ...(r.printability.minWallAt ? { at: `(${r.printability.minWallAt.join(", ")})` } : {}) }) : undefined,
  };
}

/** What `linesOf` words: the fields, the parameters, what changed since the build before, and an assembly's pieces pulled apart. */
type Said = ReturnType<typeof fieldsOf> & { parameters?: string[]; volumeChange?: number; sizeChange?: [number, number, number]; bodiesChange?: number; pieces?: number; pieceNames?: string[] };

/**
 * What a model is told of a part's build, in the core's frame of the
 * report (output/report.ts `reported`): the numbers it steers by — volume,
 * box, center of mass, bodies and their volumes, colors, whether it is
 * watertight and its thinnest wall — then, after the core's faults and
 * advice, what changed since the build before (`since`) and an assembly's
 * pieces counted pulled apart, with what sits inside what and each piece's
 * faults listed after the build's own; and, for a build that failed, that
 * the last good one still shows.
 */
export async function told(doc: BuildState, built: BuildReport, before: BuildReport | null | undefined): Promise<Told> {
  if (!built.ok) return { fields: { note: failed(doc) }, lines: [failed(doc)] };
  const r = built as CadReport;
  const fields = fieldsOf(r);
  const prev = before?.ok ? (before as CadReport) : undefined;
  const [pieces, inside, params] = await Promise.all([assemblyPieces(doc), piecesInside(doc), visibleParamNames(doc.code)]);
  const parameters = params.length ? params : undefined;
  const prevSize = prev?.bbox?.size;
  const curSize = r.bbox?.size;
  const sizeDiff = prevSize && curSize ? ([0, 1, 2].map((i) => n2(curSize[i]! - prevSize[i]!)) as [number, number, number]) : undefined;
  const sizeChange = sizeDiff && sizeDiff.some((d) => Math.abs(d) >= 0.01) ? sizeDiff : undefined;
  const bodiesChange = prev?.solidCount !== undefined && r.solidCount !== undefined && r.solidCount !== prev.solidCount ? r.solidCount - prev.solidCount : undefined;
  const since = {
    ...(prev?.volume !== undefined && r.volume !== undefined ? { volumeChange: n2(r.volume - prev.volume) } : {}),
    ...(sizeChange ? { sizeChange } : {}),
    ...(bodiesChange !== undefined ? { bodiesChange } : {}),
  };
  const { faults: own, ...after } = pieces;
  const faults = [...(inside?.length ? [overlapFault(inside)] : []), ...(own ?? [])];
  const reportFields = { ...fields, ...(parameters ? { parameters } : {}) };
  return { fields: reportFields, since, after, lines: linesOf({ ...reportFields, ...since, ...after }), facts: linesOf({ ...reportFields, ...after }), ...(faults.length ? { faults: { key: "pieceFaults", title: "faults of pieces", items: faults } } : {}), next: afterClean() };
}

/**
 * An assembly's pieces, counted pulled apart. At rest pieces that touch
 * weld into one body of triangles — a lid screwed onto a jar — so the body
 * count there cannot tell an assembled part from a broken one. The view is
 * the one the viewport's explode slider uses, cached per project version;
 * each piece's own faults are named for the piece. Pieces that share space
 * are said apart (explode.ts piecesInside), as a part of one piece may sit
 * inside a bought one.
 */
async function assemblyPieces(s: BuildState): Promise<{ pieces?: number; pieceNames?: string[]; faults?: Diagnostic[] }> {
  if (!s.report?.ok || !isAssembly(s.report as CadReport)) return {};
  const view = await explodeView(s);
  if (!view) return {};
  const names = view.pieces.map((p) => p.name);
  const out: { pieces: number; pieceNames: string[]; faults?: Diagnostic[] } = { pieces: names.length, pieceNames: names };
  if (names.length > 1) {
    const faults = view.faults.flatMap((f) => f.diagnostics.filter((d) => d.severity !== "info" && d.category !== "printing"));
    if (faults.length) out.faults = faults;
  }
  return out;
}

/** How many characters of its pieces' names a build's lines give: two hundred pieces' came to 12 KB, and an agent's harness cut the report short for them. `look`, asked for a piece it does not know, names them all. */
const NAMED = 1000;

/** What the build is, as the lines a model reads: the volume, box and center; the bodies, pieces, colors, watertight and wall; the colors' note. */
function linesOf(r: Said): string[] {
  const out: string[] = [];
  const box = r.boundingBox;
  const first8 = (v: number[]) => `${v.slice(0, 8).join(", ")}${v.length > 8 ? ", …" : ""}`;
  const inserts: number[] = r.insertVolumes ?? [];
  const insertWord = `insert${inserts.length === 1 ? "" : "s"}`;
  const volumes = r.bodyVolumes ? ` (${first8(r.bodyVolumes)}${inserts.length ? `; ${insertWord} ${first8(inserts)}` : ""} mm³)` : "";
  const supports: number[] = r.supportVolumes ?? [];
  out.push(
    [
      r.volume !== undefined ? `volume ${r.volume} mm³${r.volumeCm3 ? ` (${r.volumeCm3} cm³)` : ""}${r.volumeChange !== undefined ? `, ${r.volumeChange >= 0 ? "+" : ""}${r.volumeChange} since the last build` : ""}` : "",
      box ? `bounding box ${box.size.join(" × ")} mm${r.sizeChange ? ` (Δ ${r.sizeChange.map((d) => `${d > 0 ? "+" : ""}${d}`).join(", ")})` : ""}, from (${box.min.join(", ")}) to (${box.max.join(", ")})` : "",
      r.centerOfMass ? `center of mass (${r.centerOfMass.join(", ")})` : "",
    ].filter(Boolean).join(" · "),
  );
  out.push(
    [
      r.bodies !== undefined ? `${plural(r.bodies, "body", "bodies")}${r.bodiesChange !== undefined ? ` (${r.bodiesChange >= 0 ? "+" : ""}${r.bodiesChange})` : ""}${inserts.length ? `, ${inserts.length} of them colored ${insertWord}` : ""}${volumes}` : "",
      supports.length ? `${plural(supports.length, "print support")} besides (${first8(supports)} mm³), not counted in these figures` : "",
      r.pieceNames ? `${plural(r.pieceNames.length, "piece")} pulled apart: ${within(r.pieceNames, NAMED)}` : "",
      r.colors ? `colors ${r.colors.join(", ")}` : "",
      r.watertight === false ? "not watertight" : r.watertight ? "watertight" : "",
      r.thinnestWall ? (typeof r.thinnestWall === "string" ? `thinnest wall ${r.thinnestWall}` : `thinnest wall ${r.thinnestWall.mm} mm${r.thinnestWall.at ? ` at ${r.thinnestWall.at}` : ""}`) : "",
    ].filter(Boolean).join(" · "),
  );
  if (r.parameters?.length) {
    const names = r.parameters;
    const shown = names.length > 20 ? `${names.slice(0, 20).join(", ")}, …` : names.join(", ");
    out.push(`parameters (${names.length}): ${shown}`);
  }
  return out;
}

import { brand } from "./built";

/**
 * What the server and the page agree on of an export: what names its file,
 * the address it downloads from, and the id of the core's own export, the
 * project (engine/output/project.ts; the page's, ui/workbench/exports.ts).
 */

/** What names an export's file besides the document: its exporter's id, its extension where that is not the id, and the word its name has after the version. */
export interface ExportNamed {
  readonly id: string;
  readonly file?: { readonly extension?: string; readonly tag?: string };
}

/** `s` without half of a character of two UTF-16 units (an emoji), as a cut leaves one or a title held one: no file name holds it, and the export route's encodeURIComponent throws on it. */
const whole = (s: string): string => s.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g, (c) => (c.length === 2 ? c : ""));

/** Browser-safe export format descriptors shared by server exporters and the Export menu. */
export const STEP = { id: "step", ofBuild: true, asBuilt: true } as const;
export const THREEMF = { id: "3mf", ofBuild: true } as const;
export const STL = { id: "stl", ofBuild: true } as const;
export const GLB = { id: "glb", ofBuild: true, asBuilt: true } as const;
/** 2D dimensioned orthographic blueprint SVG: exact B-Rep visible/hidden curves with mm and Ø callouts. */
export const SVG = { id: "svg", ofBuild: true, asBuilt: true } as const;
/** MuJoCo MJCF physics scene XML with exact OCCT inertia tensors and inline CoACD collision hulls. */
export const MJCF = { id: "mjcf", ofBuild: true, asBuilt: true, file: { extension: "xml", tag: "mjcf" } } as const;
/** Self-contained offline A4 printable HTML sheet: renders, sliced estimates, parts & overrides, BOM, measured sizes, warnings, and steps. */
export const PRINT_SHEET = { id: "sheet", ofBuild: true, file: { extension: "html", tag: "sheet" } } as const;
/** The project as a ZIP: the program and every file beside it. */
export const PROJECT_EXPORT = "zip";

/**
 * What an export is called: "Phone stand v3.3mf", the document's title and
 * which version of it, so a folder of exports says what each is; the
 * document id when there is no title yet. A part at a setting adds its
 * values, "Case v12 show=left half.3mf", so each half of a case says which
 * it is; what a file name cannot hold is dropped from them, and a long
 * title or setting is cut, between characters. Two exports writing one
 * kind of file tell themselves apart by a word after the version ("Case
 * v12 bambu.3mf"), or the second download would land beside the first as
 * "… (1).3mf".
 */
export function exportName(doc: { id: string; title?: string | null; versions: number }, exporter: ExportNamed, setting?: string): string {
  const base = whole((doc.title?.trim() || `${brand().id} ${doc.id.slice(0, 8)}`).replace(/[\\/:*?"<>|]+/g, "-").replace(/\s+/g, " ").trim().slice(0, 80)).trim();
  const at = whole(setting?.replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, "").replace(/\s+/g, " ").trim().slice(0, 100) ?? "").trim();
  const { extension = exporter.id, tag } = exporter.file ?? {};
  return `${base} v${Math.max(1, doc.versions)}${at ? ` ${at}` : ""}${tag ? ` ${tag}` : ""}.${extension}`;
}

/** Where an export downloads from, below the app's address: the setting, when there is one, goes along as JSON, which the export route reads. */
export function exportPath(id: string, format: string, setting?: Readonly<Record<string, unknown>>): string {
  return `/api/session/${encodeURIComponent(id)}/export?format=${format}${setting ? `&params=${encodeURIComponent(JSON.stringify(setting))}` : ""}`;
}

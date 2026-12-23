import type { BuildState } from "../engine/build/state";
import { fitOf, hardwareView, laysOut, treeHardware } from "./build123d/tree";
import type { Drawing, Eye } from "./drawings";
import { apartView, assemblyView, explodeView, type ExplodeView, printLayout, wholeOf } from "./explode";
import { fitNotes, pressedIn } from "./fits";
import { inBox } from "./jobs";
import { type Held, joined } from "./mesh/names";
import type { Piece } from "./pieces";
import { sectionNote, type SectionPlane } from "./section";
import { type Corner, type Ink, sheetColumns, type Snapshot } from "./shapes";
import { cadOf, onScreen } from "./state";

/** View width in px: eight views tiled 4×2 make one 1452×588 sheet, below 1568 px provider downscaling. */
const SHEET_VIEW_WIDTH = 360;

export interface Sheet {
  dataUrl: string;
  views: string[];
  section?: SectionPlane;
  /** Human-readable caption describing views, section plane, layout, and exploded state. */
  shows: string;
  /** Lines said with the pictures: the fit map's figures (fits.ts fitNotes). */
  notes?: string[];
}

export interface SheetOptions {
  views?: string[];
  section?: SectionPlane;
  box?: { min: number[]; max: number[] };
  width?: number;
  apart?: boolean;
  hardware?: boolean;
  printed?: boolean;
  pieces?: string[];
  fitMap?: boolean;
  corner?: Corner;
  ink?: Ink;
  eye?: Eye;
}

/** Render a tiled PNG sheet of the build on screen; returns null if unbuilt or a message if `box`/filter is empty. */
export async function viewSheet(s: BuildState, o: SheetOptions = {}): Promise<Sheet | string | null> {
  // A fit is read in use: the print layout moves a piece away from the gear fitted to it once it is printed.
  const base = o.printed && !o.fitMap ? printLayout(s) : s;
  if (o.printed && !base.shown) return "printed() layout did not build: no pictures";
  const width = o.width ?? SHEET_VIEW_WIDTH;

  if (o.fitMap) {
    const view = await assemblyView(base);
    const kept = o.pieces?.length ? isolated(view, o.pieces) : undefined;
    if (typeof kept === "string") return kept;
    const fit = fitOf(base, view?.pieces, kept && new Set(kept.pieces.map((p) => p.name)));
    if (!fit) return "no bought hardware to compare against for a fit map";
    const mapped = await inBox("fitMap", fit.pieces, fit.objects, fit.chords, {
      views: o.views,
      width,
      height: Math.round((width * 3) / 4),
      section: o.section,
      sheet: true,
      ...(o.box ? { box: o.box } : {}),
      ...(o.corner ? { corner: o.corner } : {}),
      ...(o.eye ? { eye: o.eye } : {}),
    });
    const picture = mapped?.pictures?.[0];
    if (!mapped || !picture) return o.box ? "nothing of the part lies in that box: no pictures" : "no fit map could be rendered";
    const views = picture.view.split("+");
    const plane = picture.section ? ` (${sectionNote(picture.section)})` : "";
    const layout = views.length > 1 ? `, tiled ${sheetColumns(views.length)} across, each named under it` : "";
    const which = `${kept ? ` of ${kept.names}` : ""}${o.box ? ", what lies in the box alone," : ""}`;
    return {
      dataUrl: picture.dataUrl,
      views,
      ...(picture.section ? { section: picture.section } : {}),
      shows: `${views.join(", ")}${plane}${layout}; fit map${which} against bought hardware (red = interfering, amber = touching, green = 0.05–0.5 mm clearance, blue = > 0.5 mm)`,
      notes: fitNotes(pressedIn(mapped.stats, fit.pressed), `fit map${which} against bought hardware`),
    };
  }

  // The print layout holds only the bought parts the print closes over, where printed() puts them: the rest are in no print.
  const hw = o.hardware && !o.printed ? hardwareView(base) : null;
  const sealed = o.hardware && o.printed ? treeHardware(base) : null;
  let mesh;
  let isolatedNote = "";
  let apart: ExplodeView | null = null;
  if (o.pieces?.length) {
    const kept = isolated(await (hw ? explodeView(hw) : assemblyView(base)), o.pieces);
    if (typeof kept === "string") return kept;
    mesh = kept.mesh;
    isolatedNote = `; isolated pieces: ${kept.names}`;
  } else {
    apart = o.apart && !o.printed ? await apartView(base, hw) : null;
    const whole = apart?.triangles ?? wholeOf(hw ?? base);
    mesh = whole && sealed ? joined([whole, sealed]) : whole;
  }
  const hasInk = !!o.ink && (o.ink.strokes.length > 0 || o.ink.labels.length > 0);
  if (!mesh && !hasInk) return null;
  const [picture]: Array<Snapshot | undefined> = await inBox("pictures", mesh ?? null, {
    views: o.views,
    width,
    height: Math.round((width * 3) / 4),
    section: o.section,
    sheet: true,
    ...(o.box ? { box: o.box } : {}),
    ...(o.corner ? { corner: o.corner } : {}),
    ...(o.ink ? { ink: o.ink } : {}),
    ...(o.eye ? { eye: o.eye } : {}),
  });
  if (!picture) return o.box ? "nothing of the part lies in that box: no pictures" : null;
  const views = picture.view.split("+");
  const plane = picture.section ? ` (${sectionNote(picture.section)})` : "";
  const layout = views.length > 1 ? `, tiled ${sheetColumns(views.length)} across, each named under it` : "";
  const pulled = apart
    ? "; the pieces pulled apart by the system for the pictures, the program as you wrote it"
    : o.apart
      ? `; nothing pulled apart: ${o.printed ? "the pieces lie as they print" : "the part is not an assembly of pieces"}`
      : "";
  const hardware = o.printed ? "bought hardware the print closes over" : "bought hardware";
  // Isolated in the print layout, the pieces are printed ones alone, as their names say.
  const bought = !o.hardware || (o.printed && o.pieces?.length) ? "" : hw || sealed ? `; with ${hardware} drawn` : `; no ${hardware} to draw`;
  const pose = !o.printed ? "" : laysOut(s) ? "; in printed() bed layout" : "; as built, which is how it prints: no printed() lays it out";
  return {
    dataUrl: picture.dataUrl,
    views,
    ...(picture.section ? { section: picture.section } : {}),
    shows: `${views.join(", ")}${plane}${layout}${pulled}${bought}${pose}${isolatedNote}${o.box ? `; only what lies in (${o.box.min.join(", ")})–(${o.box.max.join(", ")})` : ""}`,
  };
}

/**
 * The pieces `names` picks out of an assembly's, a piece by its own name or
 * by the name of a group it is in ("lid" for "lid/knob"), joined, and their
 * names; or, where none is, why.
 */
function isolated(view: ExplodeView | null, names: readonly string[]): { mesh: Held; names: string; pieces: Piece[] } | string {
  if (!view?.pieces.length) return "the part has no named assembly pieces to isolate";
  const wanted = names.map((n) => `/${n.toLowerCase()}/`);
  const kept = view.pieces.filter((p) => wanted.some((w) => `/${p.name.toLowerCase()}/`.includes(w)));
  if (!kept.length) return `no piece named ${names.join(", ")}; available pieces: ${view.pieces.map((p) => p.name).join(", ")}`;
  return { mesh: joined(kept.map((p) => p.mesh)), names: kept.map((p) => p.name).join(", "), pieces: kept };
}

/** Fallback static view sheet for browsers without WebGL. */
export async function stagePicture(s: BuildState, opts: Pick<SheetOptions, "views" | "hardware"> = {}): Promise<string | null> {
  const sheet = await viewSheet(onScreen(s), { section: cadOf(s).section, ...opts });
  return sheet && typeof sheet === "object" ? sheet.dataUrl : null;
}

const DRAWN_VIEWS = ["isometric", "top", "front", "left", "bottom", "back", "right"];

/** Render a view sheet overlaid with visible annotations, leading with the camera angle where drawing began. */
export async function drawnSheet(s: BuildState, drawings: readonly Drawing[]): Promise<Sheet | null> {
  const shown = drawings.filter((d) => !d.hidden);
  if (!shown.length) return null;
  const from = shown.find((d) => d.by === "person" && d.eye) ?? shown.find((d) => d.eye);
  const ink: Ink = {
    strokes: shown.flatMap((d) => d.strokes.map((st) => ({ points: st.points, color: st.color, ...(st.closed ? { closed: true } : {}), ...(st.arrow ? { arrow: true } : {}) }))),
    labels: shown.flatMap((d) => d.labels.map((l) => ({ at: l.at, text: l.text, color: l.color }))),
  };
  const screen = onScreen(s);
  const sheet = await viewSheet(screen, { views: DRAWN_VIEWS, ink, ...(from?.eye ? { eye: from.eye } : {}) });
  if (!sheet || typeof sheet === "string") return null;
  const over = screen.shown ? "over the part in their inks, faint where the part hides them" : "in their inks on the 10 mm grid (no part built yet)";
  return { ...sheet, shows: `${sheet.shows}; the drawings ${over}${from ? `, "as drawn" from where "${from.name}" was begun` : ""}` };
}

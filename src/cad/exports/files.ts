import { z } from "zod";
import { type Doc, OK, PARAM_VALUE, rebuild, refused, type Result } from "../../commands/commands";
import { boxJobs } from "../../engine/build/box";
import { isStale } from "../../engine/build/state";
import { programAt } from "../../engine/output/export";
import { type Exporter, exporterOf, exporters } from "../../engine/output/exporter";
import { brand } from "../../shared/built";
import { exportPath, GLB, MJCF, PRINT_SHEET, STL, THREEMF } from "../../shared/exports";
import { BUILD123D } from "../build123d/names";
import { madeOf } from "../build123d/poses";
import { laidPieces } from "../build123d/tree";
import { assembled, explodeView, printMeshes, standing } from "../explode";
import { inBox } from "../jobs";
import { compilePhysicsScene } from "../physics/compile";
import { BAMBU_EXPORT } from "../print/formats";
import { FINISHES, type ParsedMesh } from "../mesh/triangles";
import type { Vec3 } from "../shapes";
import { type HeldObjects, joined, type MeshNames, objects, stlHeader } from "../mesh/names";

/**
 * The files of a part the exports make, each of the part as the core's
 * frame hands it (src/engine/output/export.ts exportFile): laid out to
 * print, but for the GLB, which is of the part as it is built, or built at
 * a setting. An assembly's render at rest is one fused
 * solid, so its pieces are each rendered on their own (CAD's pulled-apart
 * view): one object per piece in the 3MF, laid out side by side along X on
 * z = 0, and one shell per piece in the STL, which
 * has no notion of parts. A support made with a piece stands by it in both.
 * Both are written in the box (box.ts), of what it holds.
 */

/** A motion as keyframes: each one's time, in seconds from 0, rising, and each piece's move there, null at rest. */
interface GlbAnimation {
  name: string;
  times: number[];
  moves: Array<Array<readonly number[] | null>>;
}

/**
 * Its half of the engine's jobs (engine/exports/exports.cpp), under its id, each a
 * file of the meshes the box holds by name: a
 * binary STL headed with what made it, an assembly's pieces as a 3MF laid
 * out on the plate, the part as a GLB to look at, and a build's 3MF,
 * written of the objects the box holds of it.
 */
type ExportsJobs = {
  stl(mesh: ParsedMesh, header: string): Uint8Array;
  threemf(pieces: Array<{ name: string; mesh: ParsedMesh }>, application: string, thumbnail?: Uint8Array, smallThumbnail?: Uint8Array): Uint8Array;
  glb(pieces: Array<{ name: string; mesh: ParsedMesh; hardware?: true; explode?: Vec3 }>, name: string, application: string, animations: GlbAnimation[], finishes: typeof FINISHES): Uint8Array;
  /** A build's 3MF, as placed, written of its objects as its run wrote them, by their name alone: the box reads them as they were written, not as a mesh is read; one object of them where they are one piece's, `onePiece`; and where its program lays them out otherwise to print, each as it is `laid`. */
  file(objects: HeldObjects, application: string, onePiece: boolean, laid?: ParsedMesh[], thumbnail?: Uint8Array, smallThumbnail?: Uint8Array): Uint8Array;
};
const box = boxJobs<ExportsJobs, MeshNames>("exports");

/** The 3MF with colors: an assembly's pieces, and any pause blank, as objects of their own; one piece, written of the objects the box holds of its build, as they lie to print, one object of them; the last good build of a program that no longer builds, whose pieces are not known, its objects each as placed (or only its printed solids when `made_by` excludes others). */
export const THREEMF_EXPORTER: Exporter = {
  id: THREEMF.id,
  ofBuild: THREEMF.ofBuild,
  async make(s) {
    if (!s.shown) return null;
    const stale = isStale(s);
    const view = stale ? null : await explodeView(s);
    const each = (await printMeshes(s)).flatMap(standing);
    if (!each.length) return null;
    // `exports/` stays decoupled from `cad/` in the native engine, so render cover thumbnails via `cad.thumbnails` first.
    const thumbs = await inBox("thumbnails", joined(each.map((m) => m.mesh)));
    if ((view?.pieces.length ?? 0) > 1 || each.length > 1 || (stale && !!madeOf(s.shown)?.madeBy)) return { body: await box.inBox("threemf", each, brand().name, ...thumbs), contentType: "model/3mf" };
    try {
      return { body: await box.inBox("file", objects(s.shown.output), brand().name, !stale, stale ? undefined : laidPieces(s.shown.output, s.shown.read), ...thumbs), contentType: "model/3mf" };
    } catch {
      return { refused: "the build is no longer kept: build the part again" };
    }
  },
};

/** The GLB: the part as it is built, to look at, each piece a node in its colors and looks, each of its motions an animation, as CAD hands it over (explode.ts assembled), named for the document. */
export const GLB_EXPORTER: Exporter = {
  id: GLB.id,
  ofBuild: GLB.ofBuild,
  asBuilt: GLB.asBuilt,
  async make(s) {
    // A build of nothing, or of bought parts alone, which it shows none of, is said as a file to print of it is (read.ts cadExported): a GLB of no triangles is no glTF.
    const empty = s.shown?.report.diagnostics.find((d) => d.code === "empty-geometry");
    if (empty) return { refused: `there is nothing to look at: ${empty.message}` };
    const part = await assembled(s);
    if (!part) return null;
    return { body: await box.inBox("glb", part.pieces, s.title || brand().name, brand().name, part.motions, FINISHES), contentType: "model/gltf-binary" };
  },
};

/** The STL: the build's triangles, an assembly's pieces as shells of one mesh, headed with what made it. */
export const STL_EXPORTER: Exporter = {
  id: STL.id,
  ofBuild: STL.ofBuild,
  async make(s) {
    if (!s.shown) return null;
    const each = (await printMeshes(s)).flatMap(standing);
    if (!each.length) return null;
    return { body: await box.inBox("stl", joined(each.map((p) => p.mesh)), stlHeader(brand().name, BUILD123D.name)), contentType: "model/stl" };
  },
};

/** The MuJoCo MJCF XML scene: exact OCCT mass/inertia, joints, props, and inline CoACD collision hulls. */
export const MJCF_EXPORTER: Exporter = {
  ...MJCF,
  async make(s) {
    const empty = s.shown?.report.diagnostics.find((d) => d.code === "empty-geometry");
    if (empty) return { refused: `there is nothing to simulate: ${empty.message}` };
    if (!s.shown) return null;
    try {
      const scene = await compilePhysicsScene(s);
      return { body: scene.mjcf, contentType: "application/xml; charset=utf-8" };
    } catch (err) {
      return { refused: err instanceof Error ? err.message : String(err) };
    }
  },
};

const exportArgs = () =>
  z.object({ format: z.enum(exporters().map((e) => e.id) as [string, ...string[]]), params: z.record(z.string(), PARAM_VALUE).optional().describe('parameters by name, e.g. { show: "left half" }') });

async function exportModel(p: Doc, a: z.infer<ReturnType<typeof exportArgs>>): Promise<Result> {
  const s = await p.current();
  const setting = a.params && Object.keys(a.params).length ? a.params : undefined;
  if (exporterOf(a.format)?.ofBuild && (!s.report?.ok || isStale(s) || !s.shown)) return refused(`there is nothing that builds to export as ${a.format}`, `repair ${BUILD123D.main}${rebuild()}`);
  const at = setting && (await programAt(s, a.format, setting));
  if (at && "refused" in at) return refused(at.refused);
  const file = exportPath(s.id, a.format, setting);
  return { lines: [`${a.format}: ${p.link(file)}`], exit: OK, next: `give the user that file, and say what it is${p.own ? `; to read it yourself, fetch ${p.own(file)}` : ""}` };
}

export const EXPORT_MODEL = {
  get schema() {
    return exportArgs();
  },
  description: `Export the part (optionally at params) without saving: '${BAMBU_EXPORT.id}', 'step': exact CAD solid, '3mf', 'stl', 'glb', 'svg', '${MJCF.id}': MuJoCo MJCF XML, '${PRINT_SHEET.id}': offline A4 print sheet HTML, or 'zip'. Returns a download link.`,
  readOnly: true,
  run: exportModel,
};

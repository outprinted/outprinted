import { listed } from "@platform/shared/fmt.ts";

/**
 * The model formats an import reads (engine/import/models.cpp, convert.ts), shared by the
 * server and the page's Files tab (ui/cad/workbench.tsx), which must agree on
 * them and must not drag the server's imports into the page's bundle,
 * which is why they live on their own; and what other CAD tools' own files
 * are.
 */

export type ModelFormat = "step" | "iges" | "brep" | "kicad" | "stl" | "obj" | "off" | "3mf";

/** The model files an import reads (engine/import/models.cpp, convert.ts, kicad.ts), by extension. */
const EXTENSIONS: Record<string, ModelFormat> = {
  ".step": "step",
  ".stp": "step",
  ".iges": "iges",
  ".igs": "iges",
  ".brep": "brep",
  ".brp": "brep",
  ".kicad_pcb": "kicad",
  ".stl": "stl",
  ".obj": "obj",
  ".off": "off",
  ".3mf": "3mf",
};

/** The media type a model file of a format is sent with, where it has one, so the page shows or downloads it as such (the core's file route). */
export const MEDIA_TYPES: Partial<Record<ModelFormat, string>> = { step: "model/step", kicad: "text/plain; charset=utf-8", stl: "model/stl", "3mf": "model/3mf" };

/** What each model format is, in the words a person uses for it, and all of them in a sentence. */
export const FORMAT_NAMES: Record<ModelFormat, string> = { step: "STEP", iges: "IGES", brep: "OpenCascade BREP", kicad: "KiCad PCB", stl: "STL", obj: "OBJ", off: "OFF", "3mf": "3MF" };
export const MODEL_FORMATS = listed(Object.values(FORMAT_NAMES), "or");

/** The formats that are solids with faces, not triangles, which the document's language reads itself (build123d/imports.ts `read`). */
export type SolidFormat = "step" | "iges" | "brep";

/** Whether a format is one of solids. */
export const isSolid = (format: ModelFormat): format is SolidFormat => format === "step" || format === "iges" || format === "brep";

const FROM_FUSION = "a Fusion design; in Fusion, File → Export, type STEP (.step), and add that";
/**
 * Other CAD tools' own files. Their solids are in formats no open library
 * reads (a Fusion design keeps Autodesk's ShapeManager solids), so the one
 * route is the tool's own STEP export.
 */
const NATIVE: Record<string, string> = {
  ".f3d": FROM_FUSION,
  ".f3z": FROM_FUSION,
  ".sldprt": "a SolidWorks part; in SolidWorks, File → Save As, type STEP AP214 (.step), and add that",
  ".sldasm": "a SolidWorks assembly; in SolidWorks, File → Save As, type STEP AP214 (.step), and add that",
  ".ipt": "an Inventor part; in Inventor, File → Export → CAD Format, type STEP (.stp), and add that",
  ".iam": "an Inventor assembly; in Inventor, File → Export → CAD Format, type STEP (.stp), and add that",
  ".catpart": "a CATIA part; in CATIA, File → Save As, type stp, and add that",
  ".catproduct": "a CATIA product; in CATIA, File → Save As, type stp, and add that",
  ".prt": "a Creo or NX part; export it as STEP from the tool that made it, and add that",
  ".x_t": "a Parasolid file; export it as STEP from the tool that made it, and add that",
  ".x_b": "a Parasolid file; export it as STEP from the tool that made it, and add that",
  ".sat": "an ACIS file; export it as STEP from the tool that made it, and add that",
  ".smt": "a ShapeManager file; export it as STEP from the tool that made it, and add that",
  ".fcstd": "a FreeCAD document; in FreeCAD, select the bodies, File → Export, type STEP with colors (.step), and add that",
  ".skp": "a SketchUp model; in SketchUp, File → Export → 3D Model, type STL, and add that",
  ".blend": "a Blender file; in Blender, File → Export, type STL or OBJ, and add that",
};

const extension = (path: string) => /\.[^./]+$/.exec(path.toLowerCase())?.[0] ?? "";

/** The model format a file's name says it is, if it is one this reads. */
export function modelFormat(path: string): ModelFormat | undefined {
  return EXTENSIONS[extension(path)];
}

/** For another tool's own file, what it is and what to export from it instead. */
export function nativeCad(path: string): string | undefined {
  return NATIVE[extension(path)];
}

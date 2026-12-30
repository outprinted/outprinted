import { ArchiveIcon, BoxIcon, EyeIcon, FileCodeIcon, FileTextIcon, LayersIcon, type LucideIcon, PaletteIcon, RulerIcon, TriangleIcon } from "lucide-react";
import { BAMBU_EXPORT } from "../../cad/print/formats";
import { type ExportNamed, GLB, MJCF, PRINT_SHEET, PROJECT_EXPORT, STEP, STL, SVG, THREEMF } from "../../shared/exports";
import { OPEN_IN_ORCASLICER } from "../cad/bambu/orca";
import { OPEN_IN_BAMBU_STUDIO } from "../cad/bambu/studio";
import { BUILD123D } from "../cad/build123d";

/** An entry of the export menu and its optional message-box download command. */
export interface PageExport {
  id: string;
  name: string;
  icon: LucideIcon;
  summary: string;
  explain: string;
  /** True for exports of the current build; false for project-level exports. */
  ofBuild: boolean;
  /** True for as-built CAD/viewing exports (STEP, GLB), grouped apart from print exports. */
  asBuilt?: true;
  command?: { name: string; description: string };
  file?: ExportNamed["file"];
}

/** A menu entry that opens an export in an external desktop app. */
export interface PageOpener {
  name: string;
  icon: LucideIcon;
  explain: string;
  export: string;
  link(address: string, name: string): string;
  needs(): { app: string; from: string; unless?: string };
  command: { name: string; description: string };
  /** Whether it is the app a print for a printer of this make goes to (printers.ts make), or for another printer, given by its bed (null). */
  opens(make: string | null): boolean;
}

/** Export menu entries in canonical order: CAD/print exports followed by project ZIP. */
export const CAD_EXPORTS: readonly PageExport[] = [
  {
    id: STEP.id,
    ofBuild: STEP.ofBuild,
    asBuilt: STEP.asBuilt,
    name: "STEP",
    icon: BoxIcon,
    summary: "Exact solid for Fusion, Onshape, FreeCAD",
    explain: "The exact solid, for CAD tools: every piece with its name and color, its faces as they were built.",
    command: { name: "step", description: "Download the STEP" },
  },
  {
    id: THREEMF.id,
    ofBuild: THREEMF.ofBuild,
    name: "3MF",
    icon: PaletteIcon,
    summary: "Colors and pieces, for any slicer",
    explain: "Keeps every color, and each piece of an assembly as its own object.",
    command: { name: "3mf", description: "Download the 3MF with colors" },
  },
  {
    ...BAMBU_EXPORT,
    name: "3MF for Bambu / Orca",
    icon: LayersIcon,
    summary: "Colors on filaments, ready for AMS",
    explain: "A Bambu Studio or OrcaSlicer project for your printer: each color already its own part on its own filament, ready to map to AMS slots. PrusaSlicer opens it as its shapes and colors, with its own settings.",
    ofBuild: true,
  },
  {
    ...PRINT_SHEET,
    name: "Print sheet (A4)",
    icon: FileTextIcon,
    summary: "Self-contained HTML for a shop or client",
    explain: "An offline A4 printable sheet with renders, plates, sliced time and cost estimates, per-part overrides, bought parts, measured sizes, warnings, and print steps.",
    command: { name: "sheet", description: "Download the offline A4 print sheet (.html)" },
  },
  {
    id: STL.id,
    ofBuild: STL.ofBuild,
    name: "STL",
    icon: TriangleIcon,
    summary: "Shape only, no colors",
    explain: "Opens in anything; an assembly's pieces come as separate shells.",
    command: { name: "stl", description: "Download the STL" },
  },
  {
    id: GLB.id,
    ofBuild: GLB.ofBuild,
    asBuilt: GLB.asBuilt,
    name: "GLB",
    icon: EyeIcon,
    summary: "Animated, for Blender or the web",
    explain: "To look at, not to print: a web page, Blender, a slide. The part put together, each piece named and in its colors, its motions as animations.",
    command: { name: "glb", description: "Download the GLB" },
  },
  {
    id: SVG.id,
    ofBuild: SVG.ofBuild,
    asBuilt: SVG.asBuilt,
    name: "Blueprint SVG",
    icon: RulerIcon,
    summary: "2D dimensioned orthographic drawing",
    explain: "Third-angle engineering drawing: top, front, right and isometric views with visible and hidden edges, overall mm dimensions and exact Ø hole callouts.",
    command: { name: "svg", description: "Download the dimensioned SVG blueprint" },
  },
  {
    ...MJCF,
    name: "MuJoCo MJCF",
    icon: FileCodeIcon,
    summary: "Physics XML with OCCT inertia & CoACD hulls",
    explain: "Self-contained MuJoCo MJCF XML compiled from the CAD solids, with exact mass and principal-axis inertia tensors, declared joints, and inline convex-hull collision assets.",
    command: { name: "mjcf", description: "Download the MuJoCo MJCF scene (.xml)" },
  },
  {
    id: PROJECT_EXPORT,
    name: "Project files",
    icon: ArchiveIcon,
    summary: `${BUILD123D.main} and every file beside it`,
    explain: "A copy of the project as built: the program, the libraries it includes with their licenses, its assets and notes.",
    ofBuild: false,
    command: { name: "zip", description: "Download the project files (.zip)" },
  },
];

export const CAD_OPENERS: readonly PageOpener[] = [OPEN_IN_BAMBU_STUDIO, OPEN_IN_ORCASLICER];

import { BUILD123D } from "../../cad/build123d/names";
import { figure, withArticle } from "@platform/shared/fmt.ts";

interface Measured {
  volume?: number;
  volumeCm3?: number;
  boundingBox?: { size?: number[] };
  bodies?: number;
  triangles?: number;
  watertight?: boolean;
}

/** UI copy describing parts across the workbench frame, Settings, and conversation. */
export const CAD_PAGE_WORDS = {
  status: {
    line: "Size · volume · bodies of the build on screen",
    items: "Surface",
    advice: "Printing advice",
    caveat: "A render cannot show whether parts fit together or are strong enough. Print a test piece for anything that has to fit.",
  },
  exports: "Download this part for a slicer or a CAD tool, or its project's files",
  exportGroups: { exported: "Print", asBuilt: "CAD & viewing" },
  conversation: {
    welcome: `The model writes ${withArticle(BUILD123D.name)} program for what you ask, colors included, and checks what it built. Add a photo or a short video and it models what it sees.`,
    suggestions: [
      "An 80 × 40 × 10 mm plate with four M3 clearance holes inset 8 mm from the corners, and 5 mm rounds on the vertical edges",
      "A 60 mm tall cup with a 3 mm wall, a rounded base and a handle",
      "A wall bracket that holds a 32 mm broom handle, with two countersunk screw holes",
      "A threaded jar with a matching screw-on lid: 60 mm body, M60 × 3 trapezoidal thread, 2 mm walls, and a knurled grip ring on the lid",
    ],
    add: "Add a reference photo, a video, a file for the project (a STEP, an STL, a PDF) or the viewport — you can also paste or drop one",
    facts: (out: Record<string, unknown>): string[] => {
      const { volume, volumeCm3, boundingBox, bodies, triangles } = out as Measured;
      const bits: string[] = [];
      if (volumeCm3 !== undefined) bits.push(`${figure(volumeCm3)} cm³`);
      else if (volume !== undefined) bits.push(`${figure(volume)} mm³`);
      const size = boundingBox?.size;
      if (size?.length === 3) bits.push(`${size.map(figure).join(" × ")} mm`);
      if (bodies !== undefined && bodies > 1) bits.push(`${bodies} bodies`);
      if (triangles !== undefined) bits.push(`${figure(triangles)} tris`);
      return bits;
    },
    flags: (out: Record<string, unknown>): string[] => ((out as Measured).watertight === false ? ["not watertight"] : []),
  },
  pictures: {
    capture: "Capture viewport",
    picture: "Save a picture of the model alone (PNG)",
    clip: "Save a six-second orbit clip of the model (MP4)",
  },
};

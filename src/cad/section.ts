/**
 * The section plane: which axis it is normal to and where along that axis it
 * sits. Shared by the viewport (which cuts with it), the engine's pictures
 * (engine/cad/pictures.cpp) and the chat route (which names it to the model), so
 * "the section" means the same plane everywhere.
 */
import { z } from "zod";
import { fmt } from "@platform/shared/fmt.ts";

export const SECTION_AXES = ["x", "y", "z"] as const;
type SectionAxis = (typeof SECTION_AXES)[number];

/**
 * A plane: the axis it is normal to, its world coordinate on that axis in mm (finite, as zod's numbers are),
 * and which half stays, "above" (>= offset) or "below" (<= offset), by default X/Y above and Z below.
 * What every side takes from a client.
 */
export const SECTION_PLANE = z.object({ axis: z.enum(SECTION_AXES), offset: z.number(), keep: z.enum(["above", "below"]).optional() });
export type SectionPlane = z.infer<typeof SECTION_PLANE>;

/** A rendered view for the agent; the section one says which plane cut it. */
export interface Frame {
  view: string;
  dataUrl: string;
  section?: SectionPlane;
}

export const DEFAULT_SECTION: SectionPlane = { axis: "y", offset: 0 };

/** The half each axis's section keeps: X and Y the far one, seen from the left and the front; Z the lower one, seen from above. */
const CUT: Record<SectionAxis, { keep: 1 | -1 }> = {
  x: { keep: 1 },
  y: { keep: 1 },
  z: { keep: -1 },
};

const keepSign = (plane: SectionPlane): 1 | -1 => (plane.keep === "above" ? 1 : plane.keep === "below" ? -1 : CUT[plane.axis].keep);

/**
 * The plane as three.js wants it: points with `normal · p + constant < 0` are
 * clipped, so `keep * (p[axis] - offset) ≥ 0` survives.
 */
export function sectionClip(plane: SectionPlane): { normal: [number, number, number]; constant: number } {
  const keep = keepSign(plane);
  const normal: [number, number, number] = [0, 0, 0];
  normal[SECTION_AXES.indexOf(plane.axis)] = keep;
  return { normal, constant: -keep * plane.offset };
}

/** Which half stays, as a person would say it: "y ≥ 12.5". */
function sectionKept(plane: SectionPlane): string {
  return `${plane.axis} ${keepSign(plane) > 0 ? "≥" : "≤"} ${fmt(plane.offset)}`;
}

/** Short label for the overlay and the render note: "section: Y = 12.5 mm". */
export function sectionLabel(plane: SectionPlane): string {
  return `section: ${plane.axis.toUpperCase()} = ${fmt(plane.offset)} mm`;
}

/**
 * What the model is told about the section render: the plane, the half it is
 * seeing and from where, so "the section" is one specific cut.
 */
export function sectionNote(plane: SectionPlane): string {
  return `${sectionLabel(plane)}, the half ${sectionKept(plane)} kept, seen face-on`;
}

/** Whether a value a client sent is a plane (`SECTION_PLANE`), where a malformed one is left out rather than refused. */
export const isSectionPlane = (v: unknown): v is SectionPlane => SECTION_PLANE.safeParse(v).success;


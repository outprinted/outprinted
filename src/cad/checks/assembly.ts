import type { Check } from "../../engine/checks/check";
import { fail } from "../../engine/checks/verify";
import { describeOverlaps, piecesInside } from "../explode";

/**
 * An assembly's pieces sitting inside each other as the program stands,
 * or a printed piece inside a bought part drawn where it goes: printed, they
 * do not come apart, a mechanism of them cannot turn, and the bought part
 * does not go in. Its fault is the completion gate's sentence, "assembly:
 * …", naming the pieces and how much they share (explode.ts piecesInside,
 * which a part's own build report says too). Pieces marked `press_fit =
 * True` are exempt so intentional press fits and engaged threads pass
 * cleanly.
 */
export const assembly: Check = {
  name: "assembly",
  label: "Checking assembly…",
  async run(doc) {
    const overlaps = await piecesInside(doc);
    if (!overlaps) return { check: "assembly", state: "not-run", diagnostics: [], detail: "not an assembly of more than one piece, and no bought part drawn" };
    if (!overlaps.length) return { check: "assembly", state: "passed", diagnostics: [] };
    return { check: "assembly", state: "failed", diagnostics: [fail("pieces-overlap", "geometry", `${describeOverlaps(overlaps)} — give the pieces clearance (or mark intentional interference with press_fit = True)`)] };
  },
};

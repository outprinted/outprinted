import { describe, expect, it } from "vitest";
import type { Diagnostic } from "../../shared/types";
import { faultOf, markOf } from "./intended";

/** A loose body of `volume` mm³, as CAD's measure reports one (engine/cad/measure.cpp), where `where` says. */
const loose = (volume: number, where = "at (40, 0, 0)"): Diagnostic => ({ code: "fragment-candidate", category: "geometry", severity: "warning", message: `a small disconnected body of ${volume} mm³ ${where}`, where, measurements: { volume }, size: { of: "volume", worse: "more" } });

describe("a fault marked intended", () => {
  it("covers its kind measured no worse than marked, wherever its words place it, and not one grown past it or of another kind", () => {
    const marks = [{ ...faultOf(loose(1)), said: "a small disconnected body", at: 1 }];
    expect([markOf(marks, faultOf(loose(1))), markOf(marks, faultOf(loose(0.5, "at (0, 40, 0)")))]).toEqual([marks[0], marks[0]]);
    expect(markOf(marks, faultOf(loose(3.4)))).toBeUndefined();
    expect(markOf(marks, faultOf({ ...loose(1), code: "open-surface" }))).toBeUndefined();
  });
});

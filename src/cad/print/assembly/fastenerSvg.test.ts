import { describe, expect, it } from "vitest";
import { parseFastenerProfile, renderFastener1to1Svg } from "./fastenerSvg";

describe("fastenerSvg 1:1 true-size silhouettes", () => {
  it("parses metric screws and heat-set inserts from specs or names", () => {
    const shcs = parseFastenerProfile({ name: "M4x16 SHCS", specs: { thread: "M4", length_mm: 16, kind: "SHCS" } });
    expect(shcs).toMatchObject({ kind: "shcs", thread: "M4", d: 4, lengthMm: 16, headDia: 7, headHeight: 4, label: "M4 × 16 mm" });

    const fhcs = parseFastenerProfile({ name: "M3×10 countersunk screw" });
    expect(fhcs).toMatchObject({ kind: "fhcs", thread: "M3", d: 3, lengthMm: 10 });

    const insert = parseFastenerProfile({ name: "M3 Heat-Set Insert" });
    expect(insert).toMatchObject({ kind: "insert", thread: "M3", lengthMm: 5.7 });

    expect(parseFastenerProfile({ name: "608 Bearing" })).toBeNull();
  });

  it("renders physical millimeter width/height SVG matching true nominal length", () => {
    const profile = parseFastenerProfile({ name: "M4x16 SHCS" })!;
    const out = renderFastener1to1Svg(profile);
    // Head (4mm) + shank (16mm) + 2×2.5mm padding = 25mm exact physical width.
    expect(out.widthMm).toBe(25);
    expect(out.svg).toContain('width="25mm"');
    expect(out.svg).toContain("M4 × 16 mm");
  });
});

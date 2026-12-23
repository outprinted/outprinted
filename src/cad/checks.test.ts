import { describe, expect, it } from "vitest";
import { buildChecks } from "./checks";
import type { CadReport } from "./shared";

const report = (minWall: number, diagnostics: NonNullable<CadReport["printability"]>["diagnostics"]): CadReport => ({
  ok: true,
  volume: 1000,
  bbox: { min: [0, 0, 0], max: [20, 20, 10], size: [20, 20, 10] },
  solidCount: 1,
  bodyVolumes: [1000],
  diagnostics,
  printability: { manifold: true, openEdges: 0, nonManifoldEdges: 0, overhangArea: 0, overhangFraction: 0, base: { area: 400, z: 0 }, minWall, minWallAt: [1, 2, 3], diagnostics },
});

describe("status bar wall wording", () => {
  it("describes an info-level tapered narrow-wall as printing rounded off instead of saying it may not print", () => {
    const items = buildChecks(
      report(0.24, [
        {
          code: "narrow-wall",
          category: "printing",
          severity: "info",
          message: "thinnest wall is about 0.24 mm at (1, 2, 3), where two faces meet at a tip or an edge that tapers — it prints rounded off",
          measurements: { minWall: 0.24 },
        },
      ]),
    );
    const wall = items.find((i) => i.id === "wall")!;
    expect(wall.advice).toBe(true);
    expect(wall.detail).toContain("tapered tip or edge, which prints rounded off");
    expect(wall.detail).not.toContain("may not print");
  });

  it("describes a parallel narrow-wall under 0.8 mm as printing poorly rather than failing to print", () => {
    const items = buildChecks(
      report(0.6, [
        {
          code: "narrow-wall",
          category: "printing",
          severity: "info",
          message: "thinnest wall is about 0.6 mm at (1, 2, 3); under 0.8 mm prints poorly",
          measurements: { minWall: 0.6 },
        },
      ]),
    );
    const wall = items.find((i) => i.id === "wall")!;
    expect(wall.detail).toContain("Under 0.8 mm prints poorly.");
    expect(wall.detail).not.toContain("may not print");
  });

  it("reserves 'Under 0.8 mm may not print' for actual thin-wall warnings", () => {
    const items = buildChecks(
      report(0.25, [
        {
          code: "thin-wall",
          category: "printing",
          severity: "warning",
          message: "a wall only 0.25 mm thick at (1, 2, 3), thinner than one 0.4 mm extrusion line: a slicer leaves it out — make it at least 0.4 mm",
          measurements: { minWall: 0.25 },
        },
      ]),
    );
    const wall = items.find((i) => i.id === "wall")!;
    expect(wall.detail).toContain("Under 0.8 mm may not print.");
  });
});

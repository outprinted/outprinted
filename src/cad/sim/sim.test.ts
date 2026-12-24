import { describe, expect, it } from "vitest";
import { OK } from "../../commands/commands";
import { getSession, mutateCode } from "../../document/session";
import { cannotRender } from "../../engine/build/runner";
import { CHECK_LOAD } from "../checks/load";
import { SIM_ROUTE } from "./routes";
import { simInit, solveLoadSimulation } from "./worker";

/**
 * End-to-end structural load simulation tests: build-time `clamp()` / `load()`
 * declarations, `section_info()` cross-section moments, warm P2 FEA worker
 * accuracy against analytical beam theory, printed walls+infill stiffness
 * reduction, LU factorization caching, HTTP route, and MCP `check_load`.
 */

const BEAM_WITH_LOADS = `from build123d import *
from ocp_vscode import show

# [Beam]
length = 60  # [30:1:120]
width = 10  # [6:1:30]
thickness = 5  # [3:0.5:12]

beam = Pos(length / 2, 0, thickness / 2) * Box(length, width, thickness)
sec = section_info(beam, Plane.YZ.offset(length / 2))
assert abs(sec.i1 - width ** 3 * thickness / 12.0) < 0.5, f"unexpected i1={sec.i1}"
assert abs(sec.i2 - width * thickness ** 3 / 12.0) < 0.5, f"unexpected i2={sec.i2}"
beam.label = "beam"
clamp(beam.faces().sort_by(Axis.X)[0], label="Wall root", case="Tip load")
load(beam.faces().sort_by(Axis.X)[-1], (0, 0, -50), label="50 N downward", case="Tip load", max_deflection=15.0, safety_factor=0.5)
show(beam)
`;

const THICK_BAR = `from build123d import *
from ocp_vscode import show

bar = Pos(40, 0, 10) * Box(80, 20, 20)
bar.label = "thick bar"
clamp(bar.faces().sort_by(Axis.X)[0], label="Mount", case="Bending")
load(bar.faces().sort_by(Axis.X)[-1], (0, 0, -100), label="Tip", case="Bending")
show(bar)
`;

describe.skipIf(!!cannotRender())("load simulation (FEA)", () => {
  it("extracts declared clamp()/load() cases, verifies section_info moments, solves P2 FEA accurately, caches LU factors, and runs check_load", { timeout: 120_000 }, async () => {
    const doc = await getSession(`sim-beam-${Date.now()}`);
    const built = await mutateCode(doc, () => BEAM_WITH_LOADS, "build cantilever beam");
    expect(built.ok, built.ok ? "" : built.error).toBe(true);

    const init = await simInit(doc);
    expect(init.scenarios).toHaveLength(1);
    expect(init.scenarios[0]!.name).toBe("Tip load");
    expect(init.scenarios[0]!.clamps).toHaveLength(1);
    expect(init.scenarios[0]!.forces).toHaveLength(1);

    const sc = init.scenarios[0]!;
    const res = await solveLoadSimulation(doc, {
      body: sc.body,
      clamps: sc.clamps,
      forces: sc.forces,
      material: "PLA",
      printSettings: { mode: "solid" },
      limits: sc.limits,
      quality: "standard",
      includeFields: true,
    });
    expect(res.ok).toBe(true);
    // Analytical Timoshenko cantilever deflection for 60x10x5 mm, 50 N, E=3300 MPa is ~10.45 mm.
    expect(res.metrics.maxDeflectionMm).toBeGreaterThan(9.5);
    expect(res.metrics.maxDeflectionMm).toBeLessThan(11.6);
    expect(res.metrics.p995StressMpa).toBeGreaterThan(50);
    expect(res.fields?.vertexCount).toBeGreaterThan(20);
    expect(res.fields?.triangleCount).toBeGreaterThan(20);
    expect(res.fields?.forceCount).toBe(1);
    expect(res.orientations.length).toBeGreaterThanOrEqual(3);
    // X-up places layer planes perpendicular to bending tension along X, so Z-up/Y-up must beat X-up.
    const xUp = res.orientations.find((o) => o.label.startsWith("X-up"))!;
    expect(res.bestOrientation!.safetyFactor).toBeGreaterThan(xUp.safetyFactor * 2);

    // Moving the force onto the middle of the beam should reuse both the P2 mesh and LU factorization.
    const moved = await solveLoadSimulation(doc, {
      body: sc.body,
      clamps: sc.clamps,
      forces: [{ id: "f1", label: "Mid 50 N", point: [35, 0, 5], vector: [0, 0, -50] }],
      material: "PLA",
      printSettings: { mode: "solid" },
      quality: "standard",
      includeFields: true,
    });
    expect(moved.meshStats.meshHit).toBe(true);
    expect(moved.meshStats.factorHit).toBe(true);
    expect(moved.metrics.maxDeflectionMm).toBeLessThan(res.metrics.maxDeflectionMm * 0.7);

    // HTTP GET and POST /api/session/:id/sim routes work end to end.
    const getRes = await SIM_ROUTE.GET!({
      request: new Request(`http://localhost/api/session/${doc.id}/sim`),
      params: { id: doc.id },
      open: async () => doc,
    });
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as { ok: boolean; scenarios: unknown[] };
    expect(getJson.ok).toBe(true);
    expect(getJson.scenarios).toHaveLength(1);

    const postRes = await SIM_ROUTE.POST!({
      request: new Request(`http://localhost/api/session/${doc.id}/sim`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          body: sc.body,
          clamps: sc.clamps,
          forces: sc.forces,
          material: "PLA",
          printSettings: { mode: "solid" },
          quality: "fast",
          includeFields: false,
        }),
      }),
      params: { id: doc.id },
      open: async () => doc,
    });
    expect(postRes.status).toBe(200);
    const postJson = (await postRes.json()) as { ok: boolean; result: { metrics: { maxDeflectionMm: number } } };
    expect(postJson.ok).toBe(true);
    expect(postJson.result.metrics.maxDeflectionMm).toBeGreaterThan(8.5);

    // MCP check_load runs cleanly and stays advisory (exit OK).
    const cmd = await CHECK_LOAD.run(
      {
        current: async () => doc,
        id: () => doc.id,
        link: (p) => p,
        asked: new Set(),
        reader: () => ({}),
        bring: async () => ({ error: "unused" }),
      },
      { quality: "fast" },
    );
    expect(cmd.exit).toBe(OK);
    expect(cmd.lines.join("\n")).toContain("[Tip load]");
    expect(cmd.lines.join("\n")).toContain("Print orientation interlayer ranking");
  });

  it("models printed walls + infill stiffness reduction compared to solid mode", { timeout: 120_000 }, async () => {
    const doc = await getSession(`sim-printed-${Date.now()}`);
    const built = await mutateCode(doc, () => THICK_BAR, "build thick bar");
    expect(built.ok, built.ok ? "" : built.error).toBe(true);

    const init = await simInit(doc);
    const sc = init.scenarios[0]!;
    const solid = await solveLoadSimulation(doc, {
      body: sc.body,
      clamps: sc.clamps,
      forces: sc.forces,
      material: "PLA",
      printSettings: { mode: "solid" },
      quality: "fast",
      includeFields: false,
    });
    const printed = await solveLoadSimulation(doc, {
      body: sc.body,
      clamps: sc.clamps,
      forces: sc.forces,
      material: "PLA",
      printSettings: { mode: "printed", walls: 2, infill: 15 },
      quality: "fast",
      includeFields: false,
    });
    // A 20 mm thick bar with 2 walls (~0.84 mm skin) + 15% cellular infill must bend >2x as much as solid.
    expect(printed.metrics.maxDeflectionMm).toBeGreaterThan(solid.metrics.maxDeflectionMm * 2.0);
    expect(printed.printModel.mode).toBe("printed");
    expect(printed.printModel.note).toContain("2 walls");
  });
});

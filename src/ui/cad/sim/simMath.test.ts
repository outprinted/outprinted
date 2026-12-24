import { describe, expect, it } from "vitest";
import type { SimResult, SimScenario } from "../../../cad/sim/types";
import {
  decodeSimFields,
  defaultForceVector,
  effectiveStress,
  evaluateLiveMetrics,
  formatSimPrompt,
  scaleVec,
  vecLength,
  writeStressColor,
} from "./simMath";

/**
 * Unit tests for client-side simulation field decoding, stress invariants,
 * 60 fps superposition math, colormap LUT, and chat prompt formatting.
 */

function toB64(arr: Float32Array | Uint32Array): string {
  const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

function makeMockResult(overrides: Partial<SimResult> = {}): SimResult {
  const orient = {
    label: "Z-up (as built)",
    normal: [0, 0, 1] as [number, number, number],
    interlayerTensionMpa: 5,
    interlayerShearMpa: 2,
    safetyFactor: 5.2,
    recommended: true,
  };
  return {
    ok: true,
    build: "v1",
    body: 0,
    quality: "standard",
    material: {
      id: "PC-ABS",
      name: "PC-ABS",
      E_mpa: 2400,
      nu: 0.36,
      yieldXyMpa: 45,
      yieldZMpa: 27,
      limitMpa: 45,
      brittle: false,
      printed: true,
      sustained: false,
      notes: "Tough engineering blend.",
    },
    printModel: {
      mode: "solid",
      note: "Solid (100% infill)",
      coreRatio: 1,
    },
    metrics: {
      maxDeflectionMm: 0.4,
      maxDeflectionAt: [0, 0, -25],
      maxDeflectionLimitMm: 1.0,
      p995StressMpa: 15,
      p95StressMpa: 11,
      peakStressMpa: 18,
      designStressMpa: 15,
      peakAt: [60, 0, 10],
      peakDisp: [0, 0, -0.2],
      singularitySuspected: false,
      safetyFactor: 3.0,
      safetyFactorXy: 3.0,
      limitingMode: "von Mises yield",
      overloadedPct: 0,
      yieldsAtScale: 3.0,
      requiredSafetyFactor: 3.0,
      deflectionPass: true,
      strengthPass: true,
      autoExaggerate: 10,
    },
    orientations: [orient],
    bestOrientation: orient,
    clamps: [{ id: "c1", label: "Left pivot", matchedNodes: 42 }],
    forces: [{ id: "f1", label: "Jerked weight", matchedNodes: 24, magnitudeN: 50 }],
    warnings: [],
    meshStats: {
      tets: 1200,
      nodes: 2400,
      dofs: 7200,
      hMm: 4.0,
      diagMm: 180,
      displayVertices: 1500,
      meshHit: false,
      factorHit: false,
      meshMs: 80,
      assembleMs: 90,
      factorMs: 210,
      solveMs: 40,
      totalMs: 420,
    },
    ...overrides,
  };
}

describe("simMath", () => {
  it("computes von Mises and brittle max principal effective stress accurately", () => {
    // Pure uniaxial tension sxx = 30 MPa -> both ductile von Mises and brittle max principal equal 30 MPa.
    expect(effectiveStress(30, 0, 0, 0, 0, 0, false)).toBeCloseTo(30, 4);
    expect(effectiveStress(30, 0, 0, 0, 0, 0, true)).toBeCloseTo(30, 4);

    // Pure uniaxial compression sxx = -30 MPa -> ductile VM is 30 MPa, brittle tension floor is 0.35 * 30 = 10.5 MPa.
    expect(effectiveStress(-30, 0, 0, 0, 0, 0, false)).toBeCloseTo(30, 4);
    expect(effectiveStress(-30, 0, 0, 0, 0, 0, true)).toBeCloseTo(10.5, 4);

    // Pure shear sxy = 10 MPa -> von Mises is sqrt(3)*10 ≈ 17.32 MPa, max principal is 10 MPa.
    expect(effectiveStress(0, 0, 0, 10, 0, 0, false)).toBeCloseTo(Math.sqrt(3) * 10, 4);
    expect(effectiveStress(0, 0, 0, 10, 0, 0, true)).toBeCloseTo(10, 4);
  });

  it("scales single-force metrics live and detects overload and yield load", () => {
    const res = makeMockResult();
    const at5x = evaluateLiveMetrics(res, [5], null);
    expect(at5x.maxDeflectionMm).toBeCloseTo(2.0, 5);
    expect(at5x.p995StressMpa).toBeCloseTo(75, 5);
    expect(at5x.safetyFactor).toBeCloseTo(0.6, 5);
    expect(at5x.overloadedPct).toBeCloseTo(66.7, 1);
    expect(at5x.yieldsAtLoadN).toBe(150);
    expect(at5x.deflectionPass).toBe(false);
    expect(at5x.strengthPass).toBe(false);
  });

  it("decodes binary surface fields and superposes multiple forces non-uniformly", () => {
    const positions = new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0]);
    const normals = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]);
    const indices = new Uint32Array([0, 1, 2]);
    // 2 forces x 3 vertices
    const displacements = new Float32Array([
      // Force 0: +1 mm in Z on vertex 2
      0, 0, 0, 0, 0, 0, 0, 0, 1,
      // Force 1: +2 mm in Z on vertex 2
      0, 0, 0, 0, 0, 0, 0, 0, 2,
    ]);
    const stresses = new Float32Array([
      // Force 0: sxx = 10 MPa on vertex 2
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 10, 0, 0, 0, 0, 0,
      // Force 1: sxx = 5 MPa on vertex 2
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 5, 0, 0, 0, 0, 0,
    ]);
    const decoded = decodeSimFields({
      vertexCount: 3,
      triangleCount: 1,
      forceCount: 2,
      positionsB64: toB64(positions),
      normalsB64: toB64(normals),
      indicesB64: toB64(indices),
      displacementsB64: toB64(displacements),
      stressesB64: toB64(stresses),
    });
    expect(decoded.vertexCount).toBe(3);
    expect(decoded.triangleCount).toBe(1);

    const res = makeMockResult({
      forces: [
        { id: "f1", label: "F1", matchedNodes: 10, magnitudeN: 10 },
        { id: "f2", label: "F2", matchedNodes: 10, magnitudeN: 10 },
      ],
    });
    // Non-uniform scales [2, 3]: disp_z = 2*1 + 3*2 = 8 mm; sxx = 2*10 + 3*5 = 35 MPa.
    const live = evaluateLiveMetrics(res, [2, 3], decoded);
    expect(live.maxDeflectionMm).toBeCloseTo(8, 4);
    expect(live.peakStressMpa).toBeCloseTo(35, 4);
  });

  it("maps stress ratio to cobalt-blue -> crimson linear RGB and handles vector helpers", () => {
    const rgb = new Float32Array(6);
    writeStressColor(0, rgb, 0);
    writeStressColor(1, rgb, 3);
    // Low stress is blue-dominant; high stress is red-dominant.
    expect(rgb[2]!).toBeGreaterThan(rgb[0]!);
    expect(rgb[3]!).toBeGreaterThan(rgb[5]!);

    expect(defaultForceVector([0, 0, 1], 40)).toEqual([0, 0, -40]);
    expect(vecLength([3, 4, 0])).toBeCloseTo(5, 6);
    expect(scaleVec([0, 0, -50], 125)).toEqual([0, 0, -125]);
  });

  it("formats explain and strengthen handoff prompts with key metrics", () => {
    const res = makeMockResult();
    const sc: SimScenario = {
      id: "s1",
      name: "Carry by handle",
      body: 0,
      clamps: [{ id: "c1", label: "Left pivot", point: [-70, 0, 10] }],
      forces: [{ id: "f1", label: "Jerked weight", point: [0, 0, -25], vector: [0, 0, -50] }],
      material: "PC-ABS",
      printSettings: { mode: "solid" },
      limits: { maxDeflectionMm: 1, requiredSafetyFactor: 3 },
      declared: true,
    };
    const live = evaluateLiveMetrics(res, [5], null);
    const explain = formatSimPrompt("explain", sc, res, live);
    const strengthen = formatSimPrompt("strengthen", sc, res, live);
    expect(explain).toContain("Carry by handle");
    expect(explain).toContain("overloaded by ~66.7%");
    expect(strengthen).toContain("check_load");
  });
});

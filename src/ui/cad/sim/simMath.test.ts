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
  weightedQuantile,
  writeStressColor,
} from "./simMath";

/**
 * Unit tests for exact volume-weighted Gauss-point Cauchy tensor superposition,
 * multi-force cancellation & sign reversal, hotspot switching, live orientation
 * re-ranking, weighted quickselect vs brute-force sort, and honest prompt text.
 */

function toB64(arr: Float32Array | Uint32Array): string {
  const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

function bruteForceWeightedQuantile(values: Float32Array, weights: Float32Array, q: number): number {
  const pairs: Array<{ v: number; w: number }> = [];
  let total = 0;
  for (let i = 0; i < values.length; i++) {
    const w = weights[i]!;
    if (w > 0) {
      pairs.push({ v: values[i]!, w });
      total += w;
    }
  }
  if (!pairs.length || total <= 0) return 0;
  pairs.sort((a, b) => a.v - b.v);
  if (q <= 0) return pairs[0]!.v;
  if (q >= 1) return pairs[pairs.length - 1]!.v;
  const target = q * total;
  let acc = 0;
  for (const p of pairs) {
    acc += p.w;
    if (acc >= target) return p.v;
  }
  return pairs[pairs.length - 1]!.v;
}

function makeMockResult(overrides: Partial<SimResult> = {}): SimResult {
  const zUp = {
    label: "Z-up (as built)",
    normal: [0, 0, 1] as [number, number, number],
    interlayerTensionMpa: 5,
    interlayerShearMpa: 2,
    interactionIndex: 0.22,
    referenceRatio: 4.55,
    recommended: true,
  };
  const xUp = {
    label: "X-up",
    normal: [1, 0, 0] as [number, number, number],
    interlayerTensionMpa: 18,
    interlayerShearMpa: 1,
    interactionIndex: 0.69,
    referenceRatio: 1.45,
    recommended: false,
  };
  const yUp = {
    label: "Y-up",
    normal: [0, 1, 0] as [number, number, number],
    interlayerTensionMpa: 4,
    interlayerShearMpa: 3,
    interactionIndex: 0.25,
    referenceRatio: 4.0,
    recommended: false,
  };
  return {
    ok: true,
    build: "v1",
    body: 0,
    quality: "standard",
    modelAssumption: {
      mode: "homogeneous_solid",
      validated: false,
      note: "Homogeneous solid linear-elastic P2 FEA — does not model printed walls or infill.",
    },
    reactionBalance: {
      appliedForceN: [0, 0, -50],
      reactionForceN: [0, 0, 50],
      forceErrorPct: 0.002,
      momentErrorPct: 0.005,
      balanced: true,
    },
    material: {
      id: "PLA",
      name: "PLA",
      E_mpa: 3300,
      nu: 0.35,
      yieldXyMpa: 50,
      yieldZMpa: 26,
      shearZMpa: 18,
      limitMpa: 50,
      brittle: false,
      printed: true,
      sustained: false,
      notes: "Stiff reference polymer.",
    },
    metrics: {
      maxDeflectionMm: 0.4,
      maxDeflectionAt: [99, 99, 99],
      maxDeflectionLimitMm: 1.0,
      p995StressMpa: 15,
      p95StressMpa: 11,
      peakStressMpa: 18,
      designStressMpa: 15,
      peakAt: [99, 99, 99],
      peakDisp: [9, 9, 9],
      singularitySuspected: false,
      refinementChecked: false,
      referenceRatio: 3.33,
      referenceRatioXy: 3.33,
      limitingMode: "von Mises",
      overloadedPct: 0,
      yieldsAtScale: 3.33,
      deflectionWithinTarget: true,
      autoExaggerate: 10,
    },
    orientations: [zUp, yUp, xUp],
    bestOrientation: zUp,
    clamps: [{ id: "c1", label: "Left root", matchedFaces: 1, matchedAreaMm2: 100, matchedDofs: 90 }],
    forces: [{ id: "f1", label: "Tip load", matchedFaces: 1, matchedAreaMm2: 50, magnitudeN: 50 }],
    warnings: [],
    meshStats: {
      engine: "Netgen + NGSolve P2",
      tets: 1200,
      nodes: 2400,
      dofs: 7200,
      gpCount: 4800,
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
  it("computes von Mises and brittle Rankine+VM effective stress accurately", () => {
    expect(effectiveStress(30, 0, 0, 0, 0, 0, false)).toBeCloseTo(30, 4);
    expect(effectiveStress(30, 0, 0, 0, 0, 0, true)).toBeCloseTo(30, 4);
    expect(effectiveStress(-30, 0, 0, 0, 0, 0, false)).toBeCloseTo(30, 4);
    expect(effectiveStress(-30, 0, 0, 0, 0, 0, true)).toBeCloseTo(10.5, 4);
    expect(effectiveStress(0, 0, 0, 10, 0, 0, false)).toBeCloseTo(Math.sqrt(3) * 10, 4);
    expect(effectiveStress(0, 0, 0, 10, 0, 0, true)).toBeCloseTo(10, 4);
  });

  it("matches brute-force sorted weighted quantile across edge cases and heavy duplicates", () => {
    const cases = [
      { vals: [0, 0, 0, 0, 10, 10, 50], weights: [100, 100, 100, 100, 5, 5, 1] },
      { vals: [5, 1, 9, 2, 8, 3, 7, 4, 6], weights: [1, 2, 3, 4, 5, 6, 7, 8, 9] },
      { vals: [1, 2, 3, 4, 5, 6, 7, 8], weights: [0, 10, 0, 20, 30, 40, 0, 5] },
      { vals: [42, 42, 42, 42], weights: [1, 2, 3, 4] },
    ];
    for (const c of cases) {
      const v = new Float32Array(c.vals);
      const w = new Float32Array(c.weights);
      for (const q of [0, 0.05, 0.5, 0.95, 0.995, 1]) {
        expect(weightedQuantile(v, w, q)).toBeCloseTo(bruteForceWeightedQuantile(v, w, q), 6);
      }
    }
    expect(weightedQuantile(new Float32Array(0), new Float32Array(0), 0.995)).toBe(0);
  });

  it("computes volume-weighted p99.5 instead of unweighted display-vertex percentiles", () => {
    // 100 tiny corner GPs (weight 0.001 each, total 0.1 mm^3) at 90 MPa vs 10 bulk GPs (weight 100 each, total 1000 mm^3) at 12 MPa.
    // Unweighted p99.5 over 110 points would return 90 MPa; volume-weighted p99.5 must return 12 MPa (bulk is 99.99% of volume!).
    const G = 110;
    const gpCoords = new Float32Array(G * 3);
    const gpWeights = new Float32Array(G);
    const gpStresses = new Float32Array(G * 6);
    const gpDisplacements = new Float32Array(G * 3);
    for (let i = 0; i < 100; i++) {
      gpCoords.set([1, 2, 3], i * 3);
      gpWeights[i] = 0.001;
      gpStresses[i * 6] = 90;
      gpDisplacements.set([0, 0, -0.5], i * 3);
    }
    for (let i = 100; i < 110; i++) {
      gpCoords.set([20, 0, 0], i * 3);
      gpWeights[i] = 100;
      gpStresses[i * 6] = 12;
      gpDisplacements.set([0, 0, -0.2], i * 3);
    }

    const decoded = decodeSimFields({
      vertexCount: 0,
      triangleCount: 0,
      forceCount: 1,
      positionsB64: "",
      normalsB64: "",
      indicesB64: "",
      displacementsB64: "",
      stressesB64: "",
      gpCount: G,
      gpCoordsB64: toB64(gpCoords),
      gpWeightsB64: toB64(gpWeights),
      gpStressesB64: toB64(gpStresses),
      gpDisplacementsB64: toB64(gpDisplacements),
      gpElementH: 2.0,
    });

    const live = evaluateLiveMetrics(makeMockResult(), [1], decoded);
    expect(live.p995StressMpa).toBeCloseTo(12, 4);
    expect(live.peakStressMpa).toBeCloseTo(90, 4);
    expect(live.singularitySuspected).toBe(true);
    expect(live.peakAt).toEqual([1, 2, 3]);
    expect(live.peakDisp).toEqual([0, 0, -0.5]);
  });

  it("handles exact multi-force cancellation without NaN, Infinity, or stale coordinates", () => {
    const G = 3;
    const gpCoords = new Float32Array([0, 0, 0, 10, 0, 0, 20, 0, 0]);
    const gpWeights = new Float32Array([10, 10, 10]);
    // Two identical load vectors -> scales [1, -1] cancel identically to zero everywhere.
    const gpStresses = new Float32Array([
      // Force 0
      20, 0, 0, 0, 0, 0, 30, 0, 0, 0, 0, 0, 10, 0, 0, 0, 0, 0,
      // Force 1 (identical)
      20, 0, 0, 0, 0, 0, 30, 0, 0, 0, 0, 0, 10, 0, 0, 0, 0, 0,
    ]);
    const gpDisplacements = new Float32Array([
      0, 0, -1, 0, 0, -2, 0, 0, -3,
      0, 0, -1, 0, 0, -2, 0, 0, -3,
    ]);
    const decoded = decodeSimFields({
      vertexCount: 2,
      triangleCount: 0,
      forceCount: 2,
      positionsB64: toB64(new Float32Array([0, 0, 0, 20, 0, 0])),
      normalsB64: toB64(new Float32Array([0, 0, 1, 0, 0, 1])),
      indicesB64: "",
      displacementsB64: toB64(new Float32Array([0, 0, -1, 0, 0, -4, 0, 0, -1, 0, 0, -4])),
      stressesB64: toB64(new Float32Array(2 * 2 * 6)),
      gpCount: G,
      gpCoordsB64: toB64(gpCoords),
      gpWeightsB64: toB64(gpWeights),
      gpStressesB64: toB64(gpStresses),
      gpDisplacementsB64: toB64(gpDisplacements),
      gpElementH: 2.0,
    });

    const res = makeMockResult({
      forces: [
        { id: "f1", label: "F1", matchedFaces: 1, matchedAreaMm2: 10, magnitudeN: 50 },
        { id: "f2", label: "F2", matchedFaces: 1, matchedAreaMm2: 10, magnitudeN: 50 },
      ],
    });

    const canceled = evaluateLiveMetrics(res, [1, -1], decoded);
    expect(canceled.maxDeflectionMm).toBe(0);
    expect(canceled.p995StressMpa).toBe(0);
    expect(canceled.peakStressMpa).toBe(0);
    expect(canceled.referenceRatio).toBe(99);
    expect(canceled.overloadedPct).toBe(0);
    expect(canceled.peakDisp).toEqual([0, 0, 0]);
    expect(Number.isFinite(canceled.referenceRatio)).toBe(true);
    expect(canceled.orientations.every((o) => o.interlayerTensionMpa === 0 && o.referenceRatio === 99)).toBe(true);
  });

  it("switches live hotspot, displacement, and orientation ranking dynamically under multi-force & sign reversal", () => {
    // GP 0 at (10, 0, 0) carries sxx = +40 MPa under Force 0 (hurts X-up interlayer tension!)
    // GP 1 at (0, 50, 0) carries szz = +40 MPa under Force 1 (hurts Z-up interlayer tension!)
    const G = 2;
    const gpCoords = new Float32Array([10, 0, 0, 0, 50, 0]);
    const gpWeights = new Float32Array([10, 10]);
    const gpStresses = new Float32Array([
      // Force 0: GP0 sxx=+40, GP1 zero
      40, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      // Force 1: GP0 zero, GP1 szz=+40
      0, 0, 0, 0, 0, 0, 0, 0, 40, 0, 0, 0,
    ]);
    const gpDisplacements = new Float32Array([
      // Force 0
      0.5, 0, 0, 0, 0, 0,
      // Force 1
      0, 0, 0, 0, 0, 1.2,
    ]);

    const decoded = decodeSimFields({
      vertexCount: 0,
      triangleCount: 0,
      forceCount: 2,
      positionsB64: "",
      normalsB64: "",
      indicesB64: "",
      displacementsB64: "",
      stressesB64: "",
      gpCount: G,
      gpCoordsB64: toB64(gpCoords),
      gpWeightsB64: toB64(gpWeights),
      gpStressesB64: toB64(gpStresses),
      gpDisplacementsB64: toB64(gpDisplacements),
      gpElementH: 2.0,
    });

    const res = makeMockResult({
      material: { ...makeMockResult().material, brittle: true },
      forces: [
        { id: "f1", label: "Axial X", matchedFaces: 1, matchedAreaMm2: 10, magnitudeN: 50 },
        { id: "f2", label: "Axial Z", matchedFaces: 1, matchedAreaMm2: 10, magnitudeN: 50 },
      ],
    });

    // Case A: Force 0 dominant [1, 0] -> peak at GP0 (10,0,0), X-up is worst (tension 40 MPa), Z-up & Y-up have 0 tension.
    const caseA = evaluateLiveMetrics(res, [1, 0], decoded);
    expect(caseA.peakAt).toEqual([10, 0, 0]);
    expect(caseA.peakDisp).toEqual([0.5, 0, 0]);
    expect(caseA.maxDeflectionAt).toEqual([10, 0, 0]);
    expect(caseA.maxDeflectionMm).toBeCloseTo(0.5, 5);
    expect(caseA.orientations.at(-1)!.label).toBe("X-up");
    expect(caseA.orientations.at(-1)!.interlayerTensionMpa).toBeCloseTo(40, 4);
    expect(caseA.bestOrientation!.label).not.toBe("X-up");

    // Case B: Force 1 dominant [0, 1] -> peak jumps to GP1 (0,50,0), Z-up becomes worst (tension 40 MPa), X-up/Y-up move to top!
    const caseB = evaluateLiveMetrics(res, [0, 1], decoded);
    expect(caseB.peakAt).toEqual([0, 50, 0]);
    expect(caseB.peakDisp[0]).toBeCloseTo(0, 5);
    expect(caseB.peakDisp[1]).toBeCloseTo(0, 5);
    expect(caseB.peakDisp[2]).toBeCloseTo(1.2, 5);
    expect(caseB.maxDeflectionAt).toEqual([0, 50, 0]);
    expect(caseB.maxDeflectionMm).toBeCloseTo(1.2, 5);
    expect(caseB.orientations.at(-1)!.label).toBe("Z-up (as built)");
    expect(caseB.orientations.at(-1)!.interlayerTensionMpa).toBeCloseTo(40, 4);
    expect(caseB.orientations[0]!.recommended).toBe(true);
    expect(caseB.orientations[0]!.label).not.toBe("Z-up (as built)");

    // Case C: Sign reversal [0, -1] turns GP1 szz into compression (-40 MPa) -> tension-only interlayer stress drops to 0, brittle effective stress drops to 0.35 * 40 = 14 MPa, peakDisp flips to -1.2!
    const caseC = evaluateLiveMetrics(res, [0, -1], decoded);
    expect(caseC.peakStressMpa).toBeCloseTo(14, 4);
    expect(caseC.peakDisp[0]).toBeCloseTo(0, 5);
    expect(caseC.peakDisp[1]).toBeCloseTo(0, 5);
    expect(caseC.peakDisp[2]).toBeCloseTo(-1.2, 5);
    const zUpC = caseC.orientations.find((o) => o.label === "Z-up (as built)")!;
    expect(zUpC.interlayerTensionMpa).toBe(0);
    expect(zUpC.interactionIndex).toBe(0);
    expect(zUpC.referenceRatio).toBeCloseTo(50 / 14, 1);
  });

  it("maps stress ratio to cobalt-blue -> crimson linear RGB and handles vector helpers", () => {
    const rgb = new Float32Array(6);
    writeStressColor(0, rgb, 0);
    writeStressColor(1, rgb, 3);
    expect(rgb[2]!).toBeGreaterThan(rgb[0]!);
    expect(rgb[3]!).toBeGreaterThan(rgb[5]!);

    expect(defaultForceVector([0, 0, 1], 40)).toEqual([0, 0, -40]);
    expect(vecLength([3, 4, 0])).toBeCloseTo(5, 6);
    expect(scaleVec([0, 0, -50], 125)).toEqual([0, 0, -125]);
  });

  it("formats honest explain and strengthen prompts without unverified pass claims", () => {
    const res = makeMockResult();
    const sc: SimScenario = {
      id: "s1",
      name: "Carry by handle",
      body: 0,
      clamps: [{ id: "c1", label: "Left pivot", point: [-70, 0, 10] }],
      forces: [{ id: "f1", label: "Jerked weight", point: [0, 0, -25], vector: [0, 0, -50] }],
      material: "PLA",
      printSettings: { mode: "solid" },
      limits: { maxDeflectionMm: 1 },
      declared: true,
    };
    const live = evaluateLiveMetrics(res, [5], null);
    const explain = formatSimPrompt("explain", sc, res, live);
    const strengthen = formatSimPrompt("strengthen", sc, res, live);
    expect(explain).toContain("Carry by handle");
    expect(explain).toContain("overloaded vs solid reference by ~");
    expect(explain).toContain("Solver reaction equilibrium: ΔF 0.00%");
    expect(explain.toLowerCase()).not.toContain("estimated pass");
    expect(strengthen).toContain("check_load");
  });
});

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import type { SimForce, SimResult, SimScenario } from "../../../cad/sim/types";
import type { State } from "../viewportState";
import { SimResultsPanel } from "./SimHud";
import {
  commitForceScale,
  decodeSimFields,
  defaultForceVector,
  describeForceFootprint,
  effectiveStress,
  evaluateLiveMetrics,
  formatSimPrompt,
  moveForceAnchor,
  scaleVec,
  solvedForceMagnitude,
  vecLength,
  writeStressColor,
} from "./simMath";
import { syncSimRender } from "./simView";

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
      const G = c.vals.length;
      const v = new Float32Array(c.vals);
      const w = new Float32Array(c.weights);
      const gpStresses = new Float32Array(G * 6);
      for (let i = 0; i < G; i++) gpStresses[i * 6] = v[i]!;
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
        gpCoordsB64: toB64(new Float32Array(G * 3)),
        gpWeightsB64: toB64(w),
        gpStressesB64: toB64(gpStresses),
        gpDisplacementsB64: toB64(new Float32Array(G * 3)),
        gpElementH: 2.0,
      });
      const live = evaluateLiveMetrics(makeMockResult(), [1], decoded);
      expect(live.p95StressMpa).toBeCloseTo(bruteForceWeightedQuantile(v, w, 0.95), 5);
      expect(live.p995StressMpa).toBeCloseTo(bruteForceWeightedQuantile(v, w, 0.995), 5);
    }
    const zeroLive = evaluateLiveMetrics(makeMockResult(), [0], null);
    expect(zeroLive.p995StressMpa).toBe(0);
    expect(zeroLive.hotRegionStressMpa).toBe(0);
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
    expect(live.hotRegionStressMpa).toBeCloseTo(12, 4);
    expect(live.peakStressMpa).toBeCloseTo(90, 4);
    expect(live.singularitySuspected).toBe(true);
    expect(live.peakAt).toEqual([1, 2, 3]);
    expect(live.peakDisp).toEqual([0, 0, -0.5]);
  });

  it("uses physical 0.15 mm³ hot-region cutoff so small pegs on large plates are not diluted by p99.5 or flagged as singularities", () => {
    // Large base plate (5000 mm³ at 2 MPa) + small peg root (1.2 mm³ at 35 MPa) + local peak (0.05 mm³ at 45 MPa).
    // 0.5% of 5001.25 mm³ is ~25 mm³ -> p99.5 lands in the 2 MPa base plate.
    // Physical 0.15 mm³ hot-region lands in the 1.2 mm³ peg root (35 MPa), governing designStressMpa and avoiding a false singularity flag (45/35 = 1.29 <= 2.2).
    const G = 12;
    const gpCoords = new Float32Array(G * 3);
    const gpWeights = new Float32Array(G);
    const gpStresses = new Float32Array(G * 6);
    const gpDisplacements = new Float32Array(G * 3);

    // 5 bulk plate GPs (1000 mm³ each) at sxx = 2 MPa
    for (let i = 0; i < 5; i++) {
      gpCoords.set([0, i * 10, 0], i * 3);
      gpWeights[i] = 1000;
      gpStresses[i * 6] = 2;
      gpDisplacements.set([0, 0, -0.01], i * 3);
    }
    // 6 peg-root GPs (total 1.2 mm³) at sxx = 35 MPa
    for (let i = 5; i < 11; i++) {
      gpCoords.set([20, 0, 5], i * 3);
      gpWeights[i] = 0.2;
      gpStresses[i * 6] = 35;
      gpDisplacements.set([0, 0, -0.4], i * 3);
    }
    // 1 local peg peak GP (0.05 mm³ < 0.8 * 0.15) at sxx = 45 MPa
    gpCoords.set([20, 0, 6], 11 * 3);
    gpWeights[11] = 0.05;
    gpStresses[11 * 6] = 45;
    gpDisplacements.set([0, 0, -0.45], 11 * 3);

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
      gpElementH: 1.5,
    });

    const live = evaluateLiveMetrics(makeMockResult(), [1], decoded);
    expect(live.p995StressMpa).toBeCloseTo(2, 4);
    expect(live.hotRegionStressMpa).toBeCloseTo(35, 4);
    expect(live.designStressMpa).toBeCloseTo(35, 4);
    expect(live.referenceRatioXy).toBeCloseTo(50 / 35, 3);
    expect(live.singularitySuspected).toBe(false);
    // Orientation ranking also uses qDesign so X-up captures the 35 MPa peg interlayer tension instead of 2 MPa bulk.
    const xUp = live.orientations.find((o) => o.label === "X-up")!;
    expect(xUp.interlayerTensionMpa).toBeCloseTo(35, 4);
  });

  it("matches worker.py single-pass singularity formula (coarse peak GP fallback, noise floor, and refinementChecked override)", () => {
    // 1 coarse peak GP (weight 0.25 >= 0.8 * 0.15) at 40 MPa over 10 bulk GPs (100 mm³ each) at 5 MPa:
    // hotRegion lands on the 40 MPa peak GP itself, so spikeBase must fall back to p99.5 (5 MPa) -> 40/5 = 8 > 2.2.
    const G = 11;
    const gpCoords = new Float32Array(G * 3);
    const gpWeights = new Float32Array(G);
    const gpStresses = new Float32Array(G * 6);
    const gpDisplacements = new Float32Array(G * 3);
    for (let i = 0; i < 10; i++) {
      gpWeights[i] = 100;
      gpStresses[i * 6] = 5;
    }
    gpWeights[10] = 0.25;
    gpStresses[10 * 6] = 40;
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

    const singlePass = evaluateLiveMetrics(makeMockResult(), [1], decoded);
    expect(singlePass.hotRegionStressMpa).toBeCloseTo(40, 4);
    expect(singlePass.p995StressMpa).toBeCloseTo(5, 4);
    expect(singlePass.singularitySuspected).toBe(true);

    // Below noise floor (0.12 * 50 = 6 MPa): scaling by 0.1 gives peak 4 MPa -> must NOT flag singularity.
    const lowStress = evaluateLiveMetrics(makeMockResult(), [0.1], decoded);
    expect(lowStress.peakStressMpa).toBeCloseTo(4, 4);
    expect(lowStress.singularitySuspected).toBe(false);

    // When mesh refinement already checked the unit-scale load and cleared the singularity, respect it at scale ~1.
    const checkedClear = makeMockResult({
      metrics: { ...makeMockResult().metrics, refinementChecked: true, singularitySuspected: false },
    });
    expect(evaluateLiveMetrics(checkedClear, [1], decoded).singularitySuspected).toBe(false);
    // Scaling away from unit load falls back to the single-pass heuristic.
    expect(evaluateLiveMetrics(checkedClear, [1.5], decoded).singularitySuspected).toBe(true);
  });

  it("preserves reversed force sign in commitForceScale during mid-solve Flip ± clicks and formats force footprints", () => {
    expect(commitForceScale(1, [0, 0, -100], 50)).toBeCloseTo(2, 6);
    expect(commitForceScale(-1, [0, 0, 50], 50)).toBeCloseTo(-1, 6);
    expect(commitForceScale(-1.5, [0, 0, 80], 40)).toBeCloseTo(-2, 6);

    const localForce: SimForce = { id: "f1", label: "Click", point: [12, 0, 5], normal: [0, 0, 1], vector: [0, 0, -50] };
    const faceForce: SimForce = { id: "f2", label: "Face", faceIds: ["m0@0,0,0"], vector: [0, 0, -50] };
    const declaredFace: SimForce = {
      id: "f3",
      label: "Declared",
      regions: [{ kind: "face", center: [0, 0, 0] }],
      point: [0, 0, 0],
      vector: [0, 0, -50],
    };
    const contactForce: SimForce = {
      id: "f4",
      label: "Contact",
      regions: [{ kind: "contact", center: [0, 0, 0] }],
      vector: [0, 0, -50],
    };
    expect(describeForceFootprint(localForce, { id: "f1", label: "Click", matchedFaces: 1, matchedAreaMm2: 75.2, magnitudeN: 50 })).toBe(
      "75 mm² (localized patch)",
    );
    expect(describeForceFootprint(faceForce, { id: "f2", label: "Face", matchedFaces: 1, matchedAreaMm2: 1000, magnitudeN: 50 })).toBe(
      "1000 mm² (whole face)",
    );
    expect(describeForceFootprint(declaredFace, { id: "f3", label: "Declared", matchedFaces: 1, matchedAreaMm2: 50, magnitudeN: 50 })).toBe(
      "50 mm² (whole face)",
    );
    expect(describeForceFootprint(contactForce, { id: "f4", label: "Contact", matchedFaces: 1, matchedAreaMm2: 4.5, magnitudeN: 50 })).toBe(
      "4.5 mm² (contact patch)",
    );
  });

  it("resolves solved force magnitude from current result to prevent mid-solve handle load doubling", () => {
    const res = makeMockResult({
      forces: [{ id: "f1", label: "Tip load", matchedFaces: 1, matchedAreaMm2: 50, magnitudeN: 40 }],
    });
    // Scenario force vector has already been mutated to pending 80 N while result still reflects 40 N and scale is 2x.
    const pendingForce: SimForce = { id: "f1", label: "Tip load", point: [60, 0, 5], vector: [0, 0, -80] };
    const solvedMag = solvedForceMagnitude(pendingForce, 0, res);
    expect(solvedMag).toBe(40);
    expect(Math.round(solvedMag * 2)).toBe(80);
    // When no result is available yet, falls back to the scenario force vector magnitude.
    expect(solvedForceMagnitude(pendingForce, 0, null)).toBeCloseTo(80, 6);
  });

  it("preserves force vector when nudging anchor on the same face and reorients only across different faces", () => {
    const initial: SimForce = {
      id: "f1",
      label: "Shear pull",
      faceIds: ["face-top"],
      regions: [{ kind: "face", center: [40, 0, 10], normal: [0, 0, 1] }],
      point: [40, 0, 10],
      normal: [0, 0, 1],
      vector: [15, 0, 40],
    };

    // Nudged on the same +Z face (dot > 0.99): keeps exact angled/pull vector and strips faceIds/regions.
    const nudged = moveForceAnchor(initial, [55, 2, 10], [0.01, 0, 0.9999]);
    expect(nudged.vector).toEqual([15, 0, 40]);
    expect(nudged.point).toEqual([55, 2, 10]);
    expect(nudged.faceIds).toBeUndefined();
    expect(nudged.regions).toBeUndefined();

    // Dragged onto a perpendicular +X face (dot <= 0.99): reorients inward along -X while preserving magnitude.
    const movedFace = moveForceAnchor(initial, [80, 0, 5], [1, 0, 0]);
    expect(movedFace.vector).toEqual(defaultForceVector([1, 0, 0], vecLength([15, 0, 40])));
    expect(movedFace.point).toEqual([80, 0, 5]);
    expect(movedFace.faceIds).toBeUndefined();
    expect(movedFace.regions).toBeUndefined();
  });

  it("redraws deformed mesh when a new Flip ± solve has identical scalar magnitudes and clips clamp outlines by active section plane", () => {
    const mainGeom = new THREE.BufferGeometry();
    mainGeom.setAttribute("position", new THREE.BufferAttribute(new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0]), 3));
    mainGeom.setAttribute("normal", new THREE.BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]), 3));
    mainGeom.setIndex([0, 1, 2]);
    const mainMesh = new THREE.Mesh(mainGeom, new THREE.MeshStandardMaterial());
    const mainEdges = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial());
    const clip = new THREE.Plane(new THREE.Vector3(0, 0, -1), 5);
    const view = {
      mesh: mainMesh,
      edges: mainEdges,
      groups: [{ faceId: "f0", body: 0, start: 0, count: 3, center: [3, 3, 0] as [number, number, number], area: 50 }],
      restCenters: [[3, 3, 0] as [number, number, number]],
      build: "v1",
      chains: { lines: new Uint32Array([0, 1]) },
    };
    const state = {
      scene: new THREE.Scene(),
      main: view,
      shown: view,
      views: new Set([view]),
      finishes: false,
      section: { on: true, plane: { axis: "z" as const, at: 5, flip: false }, clip },
      redraw: vi.fn(),
      sim: null,
    } as unknown as State;

    const makeDecoded = (dz: number) =>
      decodeSimFields({
        vertexCount: 3,
        triangleCount: 1,
        forceCount: 1,
        positionsB64: toB64(new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0])),
        normalsB64: toB64(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1])),
        indicesB64: toB64(new Uint32Array([0, 1, 2])),
        displacementsB64: toB64(new Float32Array([0, 0, 0, 0, 0, dz, 0, 0, 0])),
        stressesB64: toB64(new Float32Array(3 * 6).fill(10)),
        gpCount: 0,
        gpCoordsB64: "",
        gpWeightsB64: "",
        gpStressesB64: "",
        gpDisplacementsB64: "",
        gpElementH: 2,
      });

    // Initial downward solve (dz = -2 mm).
    const resDown = makeMockResult();
    syncSimRender(state, {
      active: true,
      body: 0,
      clampedFaceIds: ["f0"],
      result: resDown,
      decoded: makeDecoded(-2),
      forceScales: [1],
      liveDesignStressMpa: 15,
      exaggerate: 5,
      showGhost: true,
    });
    const posAttr = state.sim!.targetMesh.geometry.getAttribute("position") as THREE.BufferAttribute;
    expect(posAttr.getZ(1)).toBeCloseTo(-10, 4);
    // Clamp highlight respects the active section clipping plane.
    expect((state.sim!.clampLines!.material as THREE.LineBasicMaterial).clippingPlanes).toEqual([clip]);

    // Flip ± produces a brand-new SimResult with identical scalar metrics & scales, but reversed displacement (+2 mm).
    const resUp = makeMockResult();
    syncSimRender(state, {
      active: true,
      body: 0,
      clampedFaceIds: ["f0"],
      result: resUp,
      decoded: makeDecoded(2),
      forceScales: [1],
      liveDesignStressMpa: 15,
      exaggerate: 5,
      showGhost: true,
    });
    expect(posAttr.getZ(1)).toBeCloseTo(10, 4);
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
    const res = makeMockResult({
      metrics: { ...makeMockResult().metrics, hotRegionStressMpa: 28, designStressMpa: 28 },
    });
    const sc: SimScenario = {
      id: "s1",
      name: "Carry by handle",
      body: 0,
      clamps: [{ id: "c1", label: "Left pivot", point: [-70, 0, 10] }],
      forces: [{ id: "f1", label: "Jerked weight", point: [0, 0, -25], vector: [0, 0, -50] }],
      material: "PLA",
      printSettings: { mode: "solid" },
      limits: { maxDeflectionMm: 1, requiredSafetyFactor: 20 },
      declared: true,
    };
    const live = evaluateLiveMetrics(res, [5], null);
    const explain = formatSimPrompt("explain", sc, res, live);
    const strengthen = formatSimPrompt("strengthen", sc, res, live);
    expect(explain).toContain("Carry by handle");
    expect(explain).toContain("Hot-region (0.15 mm³)");
    expect(explain).toContain("below advisory target ratio 20x");
    expect(explain).toContain("overloaded vs solid reference by ~");
    expect(explain).toContain("Solver reaction equilibrium: ΔF 0.00%");
    expect(explain.toLowerCase()).not.toContain("estimated pass");
    expect(strengthen).toContain("check_load");
  });

  it("says in sight, and to the agent, that the mesh was made coarser: not in the fold with the solver's other notes", () => {
    const sc: SimScenario = {
      id: "s1",
      name: "Press the tip",
      body: 0,
      clamps: [{ id: "c1", label: "Root", point: [0, 0, 0] }],
      forces: [{ id: "f1", label: "Tip", point: [70, 5, 10], radius: 0.5, vector: [0, 0, -20] }],
      material: "PETG",
      printSettings: { mode: "solid" },
      limits: {},
      declared: true,
    };
    const coarsened = "Mesh made coarser to fit the solver's budget. Stress may read low right beside small loads.";
    const panel = (result: SimResult) =>
      renderToStaticMarkup(
        createElement(SimResultsPanel, {
          scenario: sc,
          onUpdateScenario: () => {},
          feaAvailable: true,
          feaHint: null,
          result,
          live: evaluateLiveMetrics(result, [1], null),
          solving: false,
          roughPreview: false,
          error: null,
          exaggerateOn: false,
          exaggerateFactor: 1,
          onToggleExaggerate: () => {},
          onExaggerateFactor: () => {},
          onFindWeakPoint: () => {},
          onExplain: () => {},
          phone: false,
        }),
      );
    // Solver details are shut as this is drawn: only what is out of the fold is here.
    const said = panel(makeMockResult({ warnings: ["Another note.", coarsened], coarsened }));
    expect(said).toContain('data-testid="sim-coarsened"');
    expect(said).toContain("Stress may read low right beside small loads.");
    expect(said).not.toContain("Another note.");
    expect(panel(makeMockResult({ warnings: ["Another note."], coarsened: null }))).not.toContain("sim-coarsened");
    const res = makeMockResult({ coarsened });
    expect(formatSimPrompt("explain", sc, res, evaluateLiveMetrics(res, [1], null))).toContain(coarsened);
  });
});

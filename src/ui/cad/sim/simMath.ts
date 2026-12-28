import type { SimForce, SimOrientationRank, SimResult, SimResultFields, SimScenario, Vec3 } from "../../../cad/sim/types";

/**
 * Client-side binary field decoding, perceptual FEA stress colormap LUT, and
 * 60 fps exact volume-weighted Gauss-point Cauchy tensor superposition for
 * live multi-force dragging, reversal, cancellation, and print-axis ranking.
 */

export interface DecodedSimFields {
  vertexCount: number;
  triangleCount: number;
  forceCount: number;
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
  /** Shape (forceCount, vertexCount, 3) in mm. */
  displacements: Float32Array;
  /** Shape (forceCount, vertexCount, 6) in MPa: (sxx, syy, szz, sxy, syz, szx). */
  stresses: Float32Array;
  /** Volume integration Gauss points for exact volume-weighted percentiles and orientation re-ranking. */
  gpCount: number;
  /** Shape (gpCount, 3) in mm. */
  gpCoords: Float32Array;
  /** Shape (gpCount) integration volume weights in mm^3. */
  gpWeights: Float32Array;
  /** Shape (forceCount, gpCount, 6) in MPa: (sxx, syy, szz, sxy, syz, szx). */
  gpStresses: Float32Array;
  /** Shape (forceCount, gpCount, 3) in mm. */
  gpDisplacements: Float32Array;
  /** Characteristic tet mesh size h in mm. */
  gpElementH: number;
}

export interface LiveMetrics {
  maxDeflectionMm: number;
  maxDeflectionAt: Vec3;
  p995StressMpa: number;
  hotRegionStressMpa: number;
  p95StressMpa: number;
  peakStressMpa: number;
  designStressMpa: number;
  peakAt: Vec3;
  peakDisp: Vec3;
  referenceRatio: number;
  referenceRatioXy: number;
  limitingMode: string;
  /** Volume-weighted percentage of Gauss-point volume exceeding solid reference limit. */
  overloadedPct: number;
  /** Load excess above solid reference when referenceRatio < 1: (1 / referenceRatio - 1) * 100. */
  overloadLoadPct: number;
  yieldsAtScale: number;
  yieldsAtLoadN: number | null;
  deflectionWithinTarget: boolean;
  singularitySuspected: boolean;
  orientations: SimOrientationRank[];
  bestOrientation: SimOrientationRank | null;
}

function decodeB64(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function floatView(b64: string, expectedLen: number): Float32Array {
  if (expectedLen <= 0 || !b64) return new Float32Array(0);
  const bytes = decodeB64(b64);
  const count = Math.min(expectedLen, Math.floor(bytes.byteLength / 4));
  return new Float32Array(bytes.buffer, bytes.byteOffset, count);
}

function uintView(b64: string, expectedLen: number): Uint32Array {
  if (expectedLen <= 0 || !b64) return new Uint32Array(0);
  const bytes = decodeB64(b64);
  const count = Math.min(expectedLen, Math.floor(bytes.byteLength / 4));
  return new Uint32Array(bytes.buffer, bytes.byteOffset, count);
}

/** Decode base64 surface display fields and volume Gauss-point tensors once per solve. */
export function decodeSimFields(fields: SimResultFields): DecodedSimFields {
  const V = fields.vertexCount;
  const T = fields.triangleCount;
  const F = fields.forceCount;
  const G = fields.gpCount;
  return {
    vertexCount: V,
    triangleCount: T,
    forceCount: F,
    positions: floatView(fields.positionsB64, V * 3),
    normals: floatView(fields.normalsB64, V * 3),
    indices: uintView(fields.indicesB64, T * 3),
    displacements: floatView(fields.displacementsB64, F * V * 3),
    stresses: floatView(fields.stressesB64, F * V * 6),
    gpCount: G,
    gpCoords: floatView(fields.gpCoordsB64, G * 3),
    gpWeights: floatView(fields.gpWeightsB64, G),
    gpStresses: floatView(fields.gpStressesB64, F * G * 6),
    gpDisplacements: floatView(fields.gpDisplacementsB64, F * G * 3),
    gpElementH: fields.gpElementH,
  };
}

/** Physical hot-region integration volume cutoff (mm³); matches `build123d/fea/worker.py`. */
const HOT_REGION_VOL_MM3 = 0.15;

/**
 * 256-entry RGB colormap (linear [0..1] for Three.js vertex colors) designed
 * for dark studio viewports: cobalt blue -> cyan -> emerald -> gold -> crimson.
 */
const STOPS: ReadonlyArray<readonly [number, number, number, number]> = [
  [0.0, 0.11, 0.28, 0.68],
  [0.2, 0.1, 0.56, 0.84],
  [0.42, 0.16, 0.78, 0.58],
  [0.64, 0.88, 0.8, 0.16],
  [0.82, 0.96, 0.44, 0.12],
  [0.96, 0.92, 0.14, 0.16],
  [1.0, 1.0, 0.36, 0.24],
];

const LUT = new Float32Array(256 * 3);
for (let i = 0; i < 256; i++) {
  const t = i / 255;
  let k = 0;
  while (k < STOPS.length - 2 && t > STOPS[k + 1]![0]) k++;
  const a = STOPS[k]!;
  const b = STOPS[k + 1]!;
  const u = Math.max(0, Math.min(1, (t - a[0]) / Math.max(1e-6, b[0] - a[0])));
  // Convert sRGB stops to linear space for Three.js MeshStandardMaterial vertexColors.
  const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  LUT[i * 3] = toLinear(a[1] + (b[1] - a[1]) * u);
  LUT[i * 3 + 1] = toLinear(a[2] + (b[2] - a[2]) * u);
  LUT[i * 3 + 2] = toLinear(a[3] + (b[3] - a[3]) * u);
}

/** Write linear RGB color for stress ratio `ratio = stress / limit` into `out[offset..offset+2]`. */
export function writeStressColor(ratio: number, out: Float32Array, offset: number): void {
  const clamped = ratio <= 0 ? 0 : ratio >= 1 ? 1 : ratio;
  const idx = Math.min(255, Math.max(0, Math.round(clamped * 255))) * 3;
  out[offset] = LUT[idx]!;
  out[offset + 1] = LUT[idx + 1]!;
  out[offset + 2] = LUT[idx + 2]!;
}

/** Effective scalar stress (MPa) from a 6-component Cauchy tensor: von Mises or brittle Rankine+VM. */
export function effectiveStress(sxx: number, syy: number, szz: number, sxy: number, syz: number, szx: number, brittle: boolean): number {
  const d1 = sxx - syy;
  const d2 = syy - szz;
  const d3 = szz - sxx;
  const vm = Math.sqrt(Math.max(0, 0.5 * (d1 * d1 + d2 * d2 + d3 * d3) + 3 * (sxy * sxy + syz * syz + szx * szx)));
  if (!brittle) return vm;
  const p1 = sxy * sxy + szx * szx + syz * syz;
  const q = (sxx + syy + szz) / 3;
  const p2 = (sxx - q) * (sxx - q) + (syy - q) * (syy - q) + (szz - q) * (szz - q) + 2 * p1;
  const p = Math.sqrt(Math.max(p2 / 6, 1e-24));
  const invP = 1 / p;
  const b00 = (sxx - q) * invP;
  const b11 = (syy - q) * invP;
  const b22 = (szz - q) * invP;
  const b01 = sxy * invP;
  const b02 = szx * invP;
  const b12 = syz * invP;
  const detB = b00 * (b11 * b22 - b12 * b12) - b01 * (b01 * b22 - b12 * b02) + b02 * (b01 * b12 - b11 * b02);
  const r = Math.max(-1, Math.min(1, 0.5 * detB));
  const s1 = q + 2 * p * Math.cos(Math.acos(r) / 3);
  return Math.max(Math.max(0, s1), 0.35 * vm);
}

/**
 * Exact O(N) volume-weighted quantile over Gauss points using 3-way partition
 * quickselect (zero quadratic slowdown on duplicate-heavy tension-only fields).
 */
function weightedQuantile(values: Float32Array, weights: Float32Array, q: number): number {
  const n = Math.min(values.length, weights.length);
  if (n === 0) return 0;
  const idx = new Uint32Array(n);
  let count = 0;
  let totalW = 0;
  for (let i = 0; i < n; i++) {
    const w = weights[i]!;
    if (w > 0) {
      idx[count++] = i;
      totalW += w;
    }
  }
  if (count === 0 || totalW <= 0) return 0;
  if (q <= 0) {
    let mn = values[idx[0]!]!;
    for (let i = 1; i < count; i++) {
      const v = values[idx[i]!]!;
      if (v < mn) mn = v;
    }
    return mn;
  }
  if (q >= 1) {
    let mx = values[idx[0]!]!;
    for (let i = 1; i < count; i++) {
      const v = values[idx[i]!]!;
      if (v > mx) mx = v;
    }
    return mx;
  }

  const target = q * totalW;
  let lo = 0;
  let hi = count - 1;
  let acc = 0;
  while (lo <= hi) {
    if (lo === hi) return values[idx[lo]!]!;
    const mid = (lo + hi) >>> 1;
    const vLo = values[idx[lo]!]!;
    const vMid = values[idx[mid]!]!;
    const vHi = values[idx[hi]!]!;
    let pivot = vMid;
    if ((vLo <= vMid && vMid <= vHi) || (vHi <= vMid && vMid <= vLo)) pivot = vMid;
    else if ((vMid <= vLo && vLo <= vHi) || (vHi <= vLo && vLo <= vMid)) pivot = vLo;
    else pivot = vHi;

    let lt = lo;
    let i = lo;
    let gt = hi;
    let wLess = 0;
    let wEq = 0;
    while (i <= gt) {
      const id = idx[i]!;
      const v = values[id]!;
      if (v < pivot) {
        wLess += weights[id]!;
        const tmp = idx[lt]!;
        idx[lt] = id;
        idx[i] = tmp;
        lt++;
        i++;
      } else if (v > pivot) {
        const tmp = idx[gt]!;
        idx[gt] = id;
        idx[i] = tmp;
        gt--;
      } else {
        wEq += weights[id]!;
        i++;
      }
    }

    if (acc + wLess >= target) {
      hi = lt - 1;
    } else if (acc + wLess + wEq >= target) {
      return pivot;
    } else {
      acc += wLess + wEq;
      lo = gt + 1;
    }
  }
  return values[idx[Math.min(count - 1, Math.max(0, lo))]!]!;
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function isCurrentOrientationLabel(label: string): boolean {
  const low = label.toLowerCase();
  return low.includes("current") || low.includes("as built") || low.includes("printed()") || low.includes("flat (z layers)");
}

/**
 * Evaluate exact live deflection, volume-weighted p99.5/p95/peak stress,
 * live hotspot location & displacement, and live print-orientation interlayer
 * re-ranking for arbitrary per-force scales (positive, zero, negative reversal,
 * or multi-force cancellation) without round-tripping to the server.
 */
export function evaluateLiveMetrics(result: SimResult, forceScales: readonly number[], decoded: DecodedSimFields | null): LiveMetrics {
  const m = result.metrics;
  const mat = result.material;
  const singleForce = result.forces.length === 1;
  const firstMag = result.forces[0]?.magnitudeN ?? null;

  // Exact Gauss-point tensor superposition whenever integration fields are available.
  if (decoded && decoded.gpCount > 0 && decoded.forceCount === forceScales.length && decoded.gpStresses.length >= decoded.forceCount * decoded.gpCount * 6) {
    const G = decoded.gpCount;
    const F = decoded.forceCount;
    const { gpCoords, gpWeights, gpStresses, gpDisplacements, vertexCount: V, positions, displacements } = decoded;
    const brittle = mat.brittle;

    // 1. Superpose Cauchy stress tensors at every Gauss point and track live peak & displacement.
    const sup = new Float32Array(G * 6);
    const gpEff = new Float32Array(G);
    let peakStressMpa = 0;
    let peakIdx = -1;
    let maxU2 = 0;
    let maxDeflectionAt: Vec3 = [0, 0, 0];

    const hasGpDisp = gpDisplacements.length >= F * G * 3;
    for (let q = 0; q < G; q++) {
      let sxx = 0;
      let syy = 0;
      let szz = 0;
      let sxy = 0;
      let syz = 0;
      let szx = 0;
      let ux = 0;
      let uy = 0;
      let uz = 0;
      for (let f = 0; f < F; f++) {
        const sc = forceScales[f] ?? 0;
        if (sc === 0) continue;
        const sOff = (f * G + q) * 6;
        sxx += sc * gpStresses[sOff]!;
        syy += sc * gpStresses[sOff + 1]!;
        szz += sc * gpStresses[sOff + 2]!;
        sxy += sc * gpStresses[sOff + 3]!;
        syz += sc * gpStresses[sOff + 4]!;
        szx += sc * gpStresses[sOff + 5]!;
        if (hasGpDisp) {
          const dOff = (f * G + q) * 3;
          ux += sc * gpDisplacements[dOff]!;
          uy += sc * gpDisplacements[dOff + 1]!;
          uz += sc * gpDisplacements[dOff + 2]!;
        }
      }
      const o6 = q * 6;
      sup[o6] = sxx;
      sup[o6 + 1] = syy;
      sup[o6 + 2] = szz;
      sup[o6 + 3] = sxy;
      sup[o6 + 4] = syz;
      sup[o6 + 5] = szx;

      const eff = effectiveStress(sxx, syy, szz, sxy, syz, szx, brittle);
      gpEff[q] = eff;
      if (eff > peakStressMpa) {
        peakStressMpa = eff;
        peakIdx = q;
      }
      if (hasGpDisp) {
        const u2 = ux * ux + uy * uy + uz * uz;
        if (u2 > maxU2) {
          maxU2 = u2;
          maxDeflectionAt = [gpCoords[q * 3]!, gpCoords[q * 3 + 1]!, gpCoords[q * 3 + 2]!];
        }
      }
    }

    // 2. Superpose surface vertex displacements to capture exact outer-boundary max deflection.
    if (V > 0 && positions.length >= V * 3 && displacements.length >= F * V * 3) {
      for (let v = 0; v < V; v++) {
        let ux = 0;
        let uy = 0;
        let uz = 0;
        for (let f = 0; f < F; f++) {
          const sc = forceScales[f] ?? 0;
          if (sc === 0) continue;
          const dOff = (f * V + v) * 3;
          ux += sc * displacements[dOff]!;
          uy += sc * displacements[dOff + 1]!;
          uz += sc * displacements[dOff + 2]!;
        }
        const u2 = ux * ux + uy * uy + uz * uz;
        if (u2 > maxU2) {
          maxU2 = u2;
          maxDeflectionAt = [positions[v * 3]!, positions[v * 3 + 1]!, positions[v * 3 + 2]!];
        }
      }
    }

    const maxDeflectionMm = maxU2 > 1e-24 ? Math.sqrt(maxU2) : 0;
    if (maxDeflectionMm === 0) maxDeflectionAt = [0, 0, 0];

    let peakAt: Vec3 = m.peakAt;
    let peakDisp: Vec3 = [0, 0, 0];
    if (peakIdx >= 0 && peakStressMpa > 1e-12) {
      peakAt = [gpCoords[peakIdx * 3]!, gpCoords[peakIdx * 3 + 1]!, gpCoords[peakIdx * 3 + 2]!];
      if (hasGpDisp) {
        let px = 0;
        let py = 0;
        let pz = 0;
        for (let f = 0; f < F; f++) {
          const sc = forceScales[f] ?? 0;
          if (sc === 0) continue;
          const dOff = (f * G + peakIdx) * 3;
          px += sc * gpDisplacements[dOff]!;
          py += sc * gpDisplacements[dOff + 1]!;
          pz += sc * gpDisplacements[dOff + 2]!;
        }
        peakDisp = [px, py, pz];
      }
    } else {
      peakStressMpa = 0;
    }

    // 3. Volume-weighted p99.5, physical 0.15 mm³ hot-region stress, and p95 across integration points.
    let totalVol = 0;
    for (let q = 0; q < G; q++) {
      const w = gpWeights[q]!;
      if (w > 0) totalVol += w;
    }
    const qDesign = 1 - Math.min(0.005, HOT_REGION_VOL_MM3 / Math.max(totalVol, 1e-6));
    const p995StressMpa = peakStressMpa > 0 ? weightedQuantile(gpEff, gpWeights, 0.995) : 0;
    const hotRegionStressMpa = peakStressMpa > 0 ? weightedQuantile(gpEff, gpWeights, qDesign) : 0;
    const p95StressMpa = peakStressMpa > 0 ? weightedQuantile(gpEff, gpWeights, 0.95) : 0;
    const designStressMpa = Math.max(p995StressMpa, hotRegionStressMpa);
    const referenceRatioXy = designStressMpa > 1e-9 ? Math.min(99, mat.limitMpa / designStressMpa) : 99;

    // 4. Re-evaluate every candidate print orientation directly from superposed Gauss-point tensors.
    // Note: worker.py already applies sustained creep derating to yieldZMpa and shearZMpa.
    const effSz = Math.max(1e-6, mat.yieldZMpa ?? mat.limitMpa);
    const effSshear = Math.max(1e-6, mat.shearZMpa ?? effSz * 0.7);

    const tensArr = new Float32Array(G);
    const shearArr = new Float32Array(G);
    const interArr = new Float32Array(G);

    let activeInterIdx: Float32Array | null = null;
    const activeTargetIdx = (() => {
      const flagged = result.orientations.findIndex((o) => o.current);
      if (flagged >= 0) return flagged;
      const explicit = result.orientations.findIndex((o) => o.label.toLowerCase().includes("current"));
      if (explicit >= 0) return explicit;
      const flat = result.orientations.findIndex((o) => isCurrentOrientationLabel(o.label));
      return flat >= 0 ? flat : 0;
    })();

    const evaluated = result.orientations.map((orig, origIdx) => {
      const nLen = Math.hypot(orig.normal[0], orig.normal[1], orig.normal[2]) || 1;
      const nx = orig.normal[0] / nLen;
      const ny = orig.normal[1] / nLen;
      const nz = orig.normal[2] / nLen;

      if (peakStressMpa === 0) {
        return {
          origIdx,
          refRatioZ: 99,
          rank: {
            label: orig.label,
            normal: orig.normal,
            interlayerTensionMpa: 0,
            interlayerShearMpa: 0,
            interactionIndex: 0,
            referenceRatio: 99,
            recommended: false,
            ...(orig.current ? { current: true } : {}),
          } satisfies SimOrientationRank,
        };
      }

      for (let q = 0; q < G; q++) {
        const o6 = q * 6;
        const sxx = sup[o6]!;
        const syy = sup[o6 + 1]!;
        const szz = sup[o6 + 2]!;
        const sxy = sup[o6 + 3]!;
        const syz = sup[o6 + 4]!;
        const szx = sup[o6 + 5]!;

        const tx = sxx * nx + sxy * ny + szx * nz;
        const ty = sxy * nx + syy * ny + syz * nz;
        const tz = szx * nx + syz * ny + szz * nz;
        const sn = nx * tx + ny * ty + nz * tz;
        const snPos = sn > 0 ? sn : 0;
        const sx = tx - sn * nx;
        const sy = ty - sn * ny;
        const sz = tz - sn * nz;
        const tau = Math.sqrt(Math.max(0, sx * sx + sy * sy + sz * sz));

        tensArr[q] = snPos;
        shearArr[q] = tau;
        const tn = snPos / effSz;
        const ts = tau / effSshear;
        interArr[q] = Math.sqrt(tn * tn + ts * ts);
      }

      if (origIdx === activeTargetIdx) activeInterIdx = Float32Array.from(interArr);

      const interlayerTensionMpa = weightedQuantile(tensArr, gpWeights, qDesign);
      const interlayerShearMpa = weightedQuantile(shearArr, gpWeights, qDesign);
      const interactionIndex = weightedQuantile(interArr, gpWeights, qDesign);
      const refRatioZ = interactionIndex > 1e-9 ? Math.min(99, 1 / interactionIndex) : 99;
      const referenceRatio = round2(Math.min(referenceRatioXy, refRatioZ));
      return {
        origIdx,
        refRatioZ,
        rank: {
          label: orig.label,
          normal: orig.normal,
          interlayerTensionMpa,
          interlayerShearMpa,
          interactionIndex,
          referenceRatio,
          recommended: false,
          ...(orig.current ? { current: true } : {}),
        } satisfies SimOrientationRank,
      };
    });

    const currentOrientEntry = evaluated[activeTargetIdx] ?? null;

    evaluated.sort((a, b) => {
      if (a.rank.interactionIndex !== b.rank.interactionIndex) return a.rank.interactionIndex - b.rank.interactionIndex;
      if (b.rank.referenceRatio !== a.rank.referenceRatio) return b.rank.referenceRatio - a.rank.referenceRatio;
      if (a.rank.interlayerTensionMpa !== b.rank.interlayerTensionMpa) return a.rank.interlayerTensionMpa - b.rank.interlayerTensionMpa;
      return a.origIdx - b.origIdx;
    });

    const orientations: SimOrientationRank[] = evaluated.map((e, i) => ({
      ...e.rank,
      recommended: i === 0,
    }));
    const bestOrientation = orientations[0] ?? null;

    let referenceRatio = referenceRatioXy;
    let limitingMode = brittle ? "in_plane_tension" : "von_mises";
    if (mat.printed && mat.yieldZMpa !== null && currentOrientEntry && currentOrientEntry.refRatioZ < referenceRatioXy) {
      referenceRatio = currentOrientEntry.refRatioZ;
      limitingMode =
        currentOrientEntry.rank.interlayerTensionMpa / effSz >= currentOrientEntry.rank.interlayerShearMpa / effSshear
          ? "interlayer_tension"
          : "interlayer_shear";
    }

    // Volume-weighted fraction of Gauss points exceeding in-plane or active interlayer limit.
    let totalW = 0;
    let overW = 0;
    for (let q = 0; q < G; q++) {
      const w = gpWeights[q]!;
      if (w <= 0) continue;
      totalW += w;
      const overXy = gpEff[q]! > mat.limitMpa;
      const overZ = mat.printed && activeInterIdx !== null && activeInterIdx[q]! > 1.0;
      if (overXy || overZ) overW += w;
    }
    const overloadedPct = totalW > 0 ? Math.round((100 * overW) / totalW * 1000) / 1000 : 0;
    const overloadLoadPct = referenceRatio < 1 ? Math.round((1 / Math.max(referenceRatio, 1e-6) - 1) * 1000) / 10 : 0;
    const curScale0 = Math.abs(forceScales[0] ?? 0);
    const yieldsAtLoadN =
      singleForce && firstMag !== null && firstMag > 0 && curScale0 > 1e-9 && referenceRatio < 99
        ? Math.round(firstMag * curScale0 * referenceRatio)
        : null;

    const peakGpWeight = peakIdx >= 0 ? (gpWeights[peakIdx] ?? 0) : 0;
    const spikeBase = peakGpWeight >= 0.8 * HOT_REGION_VOL_MM3 ? p995StressMpa : hotRegionStressMpa;
    const yieldXy = result.material.yieldXyMpa ?? result.material.limitMpa;
    const singlePassSingularity =
      peakStressMpa > Math.max(3.0, 0.12 * yieldXy) && peakStressMpa / Math.max(spikeBase, 1e-6) > 2.2;
    const scalesUnit = forceScales.every((s) => Math.abs(s - 1) < 1e-4);
    const singularitySuspected = m.refinementChecked && scalesUnit ? m.singularitySuspected : singlePassSingularity;

    return {
      maxDeflectionMm,
      maxDeflectionAt,
      p995StressMpa,
      hotRegionStressMpa,
      p95StressMpa,
      peakStressMpa,
      designStressMpa,
      peakAt,
      peakDisp,
      referenceRatio,
      referenceRatioXy,
      limitingMode,
      overloadedPct,
      overloadLoadPct,
      yieldsAtScale: referenceRatio,
      yieldsAtLoadN,
      deflectionWithinTarget: maxDeflectionMm <= m.maxDeflectionLimitMm,
      singularitySuspected,
      orientations,
      bestOrientation,
    };
  }

  // Fallback when integration fields were not requested (e.g. includeFields: false): exact for uniform non-negative scaling.
  const firstScale = forceScales[0] ?? 1;
  const uniform = forceScales.every((s) => Math.abs(s - firstScale) < 1e-5);
  const absS = uniform ? Math.abs(firstScale) : forceScales.reduce((a, b) => a + Math.abs(b), 0) / Math.max(1, forceScales.length);
  const sign = uniform && firstScale < 0 ? -1 : 1;

  if (absS <= 1e-9) {
    const orientations = result.orientations.map((o, i) => ({
      ...o,
      interlayerTensionMpa: 0,
      interlayerShearMpa: 0,
      interactionIndex: 0,
      referenceRatio: 99,
      recommended: i === 0,
    }));
    return {
      maxDeflectionMm: 0,
      maxDeflectionAt: [0, 0, 0],
      p995StressMpa: 0,
      hotRegionStressMpa: 0,
      p95StressMpa: 0,
      peakStressMpa: 0,
      designStressMpa: 0,
      peakAt: m.peakAt,
      peakDisp: [0, 0, 0],
      referenceRatio: 99,
      referenceRatioXy: 99,
      limitingMode: m.limitingMode,
      overloadedPct: 0,
      overloadLoadPct: 0,
      yieldsAtScale: 99,
      yieldsAtLoadN: null,
      deflectionWithinTarget: true,
      singularitySuspected: false,
      orientations,
      bestOrientation: orientations[0] ?? null,
    };
  }

  const maxDeflectionMm = m.maxDeflectionMm * absS;
  const p995StressMpa = m.p995StressMpa * absS;
  const hotRegionStressMpa = (m.hotRegionStressMpa ?? m.designStressMpa) * absS;
  const p95StressMpa = m.p95StressMpa * absS;
  const peakStressMpa = m.peakStressMpa * absS;
  const designStressMpa = m.designStressMpa * absS;
  const referenceRatio = Math.min(99, m.referenceRatio / absS);
  const referenceRatioXy = Math.min(99, m.referenceRatioXy / absS);
  const yieldsAtScale = m.yieldsAtScale / absS;
  const overloadLoadPct = referenceRatio < 1 ? Math.round((1 / Math.max(referenceRatio, 1e-6) - 1) * 1000) / 10 : 0;
  const overloadedPct = absS === 1 ? m.overloadedPct : overloadLoadPct;
  const yieldsAtLoadN = singleForce && firstMag ? Math.round(firstMag * m.yieldsAtScale) : null;
  const peakDisp: Vec3 = [m.peakDisp[0] * absS * sign, m.peakDisp[1] * absS * sign, m.peakDisp[2] * absS * sign];
  const orientations = result.orientations.map((o) => ({
    ...o,
    interlayerTensionMpa: o.interlayerTensionMpa * absS,
    interlayerShearMpa: o.interlayerShearMpa * absS,
    interactionIndex: o.interactionIndex * absS,
    referenceRatio: Math.min(99, round2(o.referenceRatio / absS)),
  }));
  return {
    maxDeflectionMm,
    maxDeflectionAt: m.maxDeflectionAt,
    p995StressMpa,
    hotRegionStressMpa,
    p95StressMpa,
    peakStressMpa,
    designStressMpa,
    peakAt: m.peakAt,
    peakDisp,
    referenceRatio,
    referenceRatioXy,
    limitingMode: m.limitingMode,
    overloadedPct,
    overloadLoadPct,
    yieldsAtScale,
    yieldsAtLoadN,
    deflectionWithinTarget: maxDeflectionMm <= m.maxDeflectionLimitMm,
    singularitySuspected: m.singularitySuspected,
    orientations,
    bestOrientation: orientations[0] ?? null,
  };
}

/** Default inward force vector (N) on a clicked face normal. */
export function defaultForceVector(normal: Vec3, magnitudeN = 50): Vec3 {
  const len = Math.hypot(normal[0], normal[1], normal[2]) || 1;
  return [
    Math.round((-normal[0] / len) * magnitudeN * 10) / 10 + 0,
    Math.round((-normal[1] / len) * magnitudeN * 10) / 10 + 0,
    Math.round((-normal[2] / len) * magnitudeN * 10) / 10 + 0,
  ];
}

export function vecLength(v: Vec3): number {
  return Math.hypot(v[0], v[1], v[2]);
}

export function scaleVec(v: Vec3, newMag: number): Vec3 {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len < 1e-9) return [0, 0, -newMag];
  const k = newMag / len;
  return [
    Math.round(v[0] * k * 10) / 10 + 0,
    Math.round(v[1] * k * 10) / 10 + 0,
    Math.round(v[2] * k * 10) / 10 + 0,
  ];
}

/** Magnitude (N) of `force` in the currently solved `result`, avoiding double-scaling while a new solve is in flight. */
export function solvedForceMagnitude(force: SimForce, idx: number, result: SimResult | null): number {
  const matched = result?.forces.find((rf) => rf.id === force.id) ?? result?.forces[idx];
  return matched && matched.magnitudeN > 0 ? matched.magnitudeN : vecLength(force.vector);
}

/** Signed live scale for `newVector` against `solvedMag`, preserving sign across mid-solve reversals (e.g. Flip ±). */
export function commitForceScale(currentScale: number, newVector: Vec3, solvedMag: number): number {
  const curSign = currentScale < 0 ? -1 : 1;
  return curSign * (vecLength(newVector) / solvedMag);
}

/** Format a solved force's actual loaded footprint area and distribution mode for HUD and popover transparency. */
export function describeForceFootprint(
  force: SimForce | undefined,
  solved: SimResult["forces"][number] | undefined,
): string | null {
  if (!solved || !Number.isFinite(solved.matchedAreaMm2) || solved.matchedAreaMm2 <= 0) return null;
  const area = solved.matchedAreaMm2;
  const areaStr = area >= 10 ? `${Math.round(area)} mm²` : `${area.toFixed(1)} mm²`;
  let mode: string;
  if (force?.faceIds?.length) {
    mode = solved.matchedFaces > 1 ? `${solved.matchedFaces} whole faces` : "whole face";
  } else if (force?.regions?.length) {
    if (force.regions.every((r) => r.kind === "face")) {
      mode = solved.matchedFaces > 1 ? `${solved.matchedFaces} whole faces` : "whole face";
    } else if (force.regions.some((r) => r.kind === "contact")) {
      mode = "contact patch";
    } else if (force.regions.some((r) => r.kind === "face")) {
      mode = "face + patch";
    } else {
      mode = "localized patch";
    }
  } else {
    mode = "localized patch";
  }
  return `${areaStr} (${mode})`;
}

/** Move a force anchor onto `(point, normal)`, preserving its existing vector while nudged on the same/parallel face. */
export function moveForceAnchor(force: SimForce, point: Vec3, normal: Vec3): SimForce {
  const mag = vecLength(force.vector) || 50;
  const prevNormal = force.normal ?? force.regions?.[0]?.normal;
  let sameFace = false;
  if (prevNormal) {
    const pLen = Math.hypot(prevNormal[0], prevNormal[1], prevNormal[2]);
    const hLen = Math.hypot(normal[0], normal[1], normal[2]);
    if (pLen > 1e-6 && hLen > 1e-6) {
      const dot = (prevNormal[0] * normal[0] + prevNormal[1] * normal[1] + prevNormal[2] * normal[2]) / (pLen * hLen);
      sameFace = dot > 0.99;
    }
  }
  const { faceIds: _faceIds, regions: _regions, ...rest } = force;
  return {
    ...rest,
    point,
    normal,
    vector: sameFace ? force.vector : defaultForceVector(normal, mag),
  };
}

/** Structured handoff prompt for the chat agent when the user clicks Explain or Change. */
export function formatSimPrompt(kind: "explain" | "strengthen", scenario: SimScenario, result: SimResult, live: LiveMetrics): string {
  const best = live.bestOrientation ?? result.bestOrientation;
  const clamps = scenario.clamps.map((c) => c.label).join(", ");
  const forces = scenario.forces.map((f) => `${f.label} (${Math.round(vecLength(f.vector))} N)`).join(", ");
  const pt = live.peakAt.map((x) => x.toFixed(1)).join(", ");
  const rb = result.reactionBalance;
  const showHotRegion = live.hotRegionStressMpa > live.p995StressMpa * 1.15;
  const targetRatio = scenario.limits.requiredSafetyFactor ?? result.metrics.requiredSafetyFactor;
  const targetSuffix =
    targetRatio !== undefined
      ? live.referenceRatio < targetRatio
        ? ` (below advisory target ratio ${targetRatio}x)`
        : ` (meets advisory target ratio ${targetRatio}x, unverified)`
      : "";
  const summary = [
    `Stress estimate "${scenario.name}" (${result.material.name}, ${result.modelAssumption.note}):`,
    `- Clamps: ${clamps || "none"} · Forces: ${forces || "none"}`,
    `- Max deflection: ${live.maxDeflectionMm.toFixed(3)} mm (advisory target ${result.metrics.maxDeflectionLimitMm} mm)`,
    `- Volume-weighted p99.5 stress: ${live.p995StressMpa.toFixed(2)} MPa${showHotRegion ? ` · Hot-region (0.15 mm³): ${live.hotRegionStressMpa.toFixed(2)} MPa` : ""} · Peak: ${live.peakStressMpa.toFixed(2)} MPa at (${pt}) mm (solid reference ${result.material.limitMpa} MPa, ${live.limitingMode})`,
    `- Solid reference ratio: ${live.referenceRatio.toFixed(2)}x${live.referenceRatio < 1 ? ` (overloaded vs solid reference by ~${live.overloadLoadPct}%)` : ""}${targetSuffix}`,
    `- Solver reaction equilibrium: ΔF ${rb.forceErrorPct.toFixed(2)}%, ΔM ${rb.momentErrorPct.toFixed(2)}%`,
    ...(best ? [`- Strongest print axis: ${best.label} (interlayer ref ratio ${best.referenceRatio.toFixed(2)}x, tension ${best.interlayerTensionMpa.toFixed(1)} MPa, shear ${best.interlayerShearMpa.toFixed(1)} MPa)`] : []),
    ...(result.coarsened ? [`- Note: ${result.coarsened}`] : []),
    ...(live.singularitySuspected ? ["- Note: raw peak looks like a sharp-corner stress concentration (fillet candidate)."] : []),
  ].join("\n");

  if (kind === "explain") {
    return `Explain this unverified solid linear-elastic FEA estimate clearly in plain language — what bends, where the real weak spot is, whether the sharp corner or print orientation matters most, and what geometry changes would add margin:\n\n${summary}`;
  }
  return `Improve the part geometry to reduce stress and deflection for this load case (advisory deflection target <= ${result.metrics.maxDeflectionLimitMm} mm). Add fillets at sharp stress concentrations, thicken walls/ribs where needed, or orient printed() along the strongest layer axis, then run check_load again:\n\n${summary}`;
}

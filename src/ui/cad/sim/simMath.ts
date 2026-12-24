import type { SimResult, SimResultFields, SimScenario, Vec3 } from "../../../cad/sim/types";

/**
 * Client-side binary field decoding, perceptual FEA stress colormap LUT, and
 * 60 fps linear superposition math for live force-magnitude dragging.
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
}

export interface LiveMetrics {
  maxDeflectionMm: number;
  maxDeflectionAt: Vec3;
  p995StressMpa: number;
  peakStressMpa: number;
  designStressMpa: number;
  peakAt: Vec3;
  safetyFactor: number;
  overloadedPct: number;
  yieldsAtScale: number;
  yieldsAtLoadN: number | null;
  deflectionPass: boolean;
  strengthPass: boolean;
  singularitySuspected: boolean;
  orientations: SimResult["orientations"];
}

function decodeB64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Decode base64 Float32/Uint32 subdivided surface mesh and FEA fields once per solve. */
export function decodeSimFields(fields: SimResultFields): DecodedSimFields {
  const pBytes = decodeB64(fields.positionsB64);
  const nBytes = decodeB64(fields.normalsB64);
  const iBytes = decodeB64(fields.indicesB64);
  const dBytes = decodeB64(fields.displacementsB64);
  const sBytes = decodeB64(fields.stressesB64);
  return {
    vertexCount: fields.vertexCount,
    triangleCount: fields.triangleCount,
    forceCount: fields.forceCount,
    positions: new Float32Array(pBytes.buffer, pBytes.byteOffset, fields.vertexCount * 3),
    normals: new Float32Array(nBytes.buffer, nBytes.byteOffset, fields.vertexCount * 3),
    indices: new Uint32Array(iBytes.buffer, iBytes.byteOffset, fields.triangleCount * 3),
    displacements: new Float32Array(dBytes.buffer, dBytes.byteOffset, fields.forceCount * fields.vertexCount * 3),
    stresses: new Float32Array(sBytes.buffer, sBytes.byteOffset, fields.forceCount * fields.vertexCount * 6),
  };
}

/**
 * 256-entry RGB colormap (linear [0..1] for Three.js vertex colors) designed
 * for dark studio viewports: cobalt blue -> cyan -> emerald -> gold -> crimson.
 */
const STOPS: ReadonlyArray<readonly [number, number, number, number]> = [
  [0.0, 0.11, 0.28, 0.68],
  [0.2, 0.10, 0.56, 0.84],
  [0.42, 0.16, 0.78, 0.58],
  [0.64, 0.88, 0.80, 0.16],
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

/** Effective scalar stress (MPa) from a 6-component Cauchy tensor: von Mises or brittle max principal tension. */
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
 * Evaluate live deflection, stress, safety factor, and orientation margins at
 * arbitrary per-force magnitude scales without round-tripping to the server.
 */
export function evaluateLiveMetrics(result: SimResult, forceScales: readonly number[], decoded: DecodedSimFields | null): LiveMetrics {
  const m = result.metrics;
  const singleForce = result.forces.length === 1;
  const firstMag = result.forces[0]?.magnitudeN ?? null;

  // Fast exact linear scaling when there is one force (or all scales match uniformly).
  const firstScale = forceScales[0] ?? 1;
  const uniform = forceScales.every((s) => Math.abs(s - firstScale) < 1e-5);
  if (uniform) {
    const absS = Math.abs(firstScale);
    const maxDeflectionMm = m.maxDeflectionMm * absS;
    const p995StressMpa = m.p995StressMpa * absS;
    const peakStressMpa = m.peakStressMpa * absS;
    const designStressMpa = m.designStressMpa * absS;
    const safetyFactor = absS > 1e-6 ? Math.min(99, m.safetyFactor / absS) : 99;
    const yieldsAtScale = absS > 1e-6 ? m.yieldsAtScale / absS : 99;
    const overloadedPct = safetyFactor < 1 ? Math.round((1 / Math.max(safetyFactor, 1e-6) - 1) * 1000) / 10 : 0;
    const yieldsAtLoadN = singleForce && firstMag ? Math.round(firstMag * m.yieldsAtScale) : null;
    const orientations = result.orientations.map((o) => ({
      ...o,
      interlayerTensionMpa: o.interlayerTensionMpa * absS,
      interlayerShearMpa: o.interlayerShearMpa * absS,
      safetyFactor: absS > 1e-6 ? Math.min(99, Math.round((o.safetyFactor / absS) * 100) / 100) : 99,
    }));
    return {
      maxDeflectionMm,
      maxDeflectionAt: m.maxDeflectionAt,
      p995StressMpa,
      peakStressMpa,
      designStressMpa,
      peakAt: m.peakAt,
      safetyFactor,
      overloadedPct,
      yieldsAtScale,
      yieldsAtLoadN,
      deflectionPass: maxDeflectionMm <= m.maxDeflectionLimitMm,
      strengthPass: safetyFactor >= m.requiredSafetyFactor,
      singularitySuspected: m.singularitySuspected,
      orientations,
    };
  }

  // Multi-force non-uniform live superposition over decoded display fields.
  if (!decoded || decoded.forceCount !== forceScales.length) {
    const avg = forceScales.reduce((a, b) => a + Math.abs(b), 0) / Math.max(1, forceScales.length);
    return evaluateLiveMetrics(result, [avg], null);
  }

  const { vertexCount: V, forceCount: F, displacements, stresses } = decoded;
  const brittle = result.material.brittle;
  let maxU2 = 0;
  let maxS = 0;
  const vals = new Float32Array(V);
  for (let v = 0; v < V; v++) {
    let ux = 0;
    let uy = 0;
    let uz = 0;
    let sxx = 0;
    let syy = 0;
    let szz = 0;
    let sxy = 0;
    let syz = 0;
    let szx = 0;
    for (let f = 0; f < F; f++) {
      const sc = forceScales[f] ?? 1;
      const dOff = (f * V + v) * 3;
      ux += sc * displacements[dOff]!;
      uy += sc * displacements[dOff + 1]!;
      uz += sc * displacements[dOff + 2]!;
      const sOff = (f * V + v) * 6;
      sxx += sc * stresses[sOff]!;
      syy += sc * stresses[sOff + 1]!;
      szz += sc * stresses[sOff + 2]!;
      sxy += sc * stresses[sOff + 3]!;
      syz += sc * stresses[sOff + 4]!;
      szx += sc * stresses[sOff + 5]!;
    }
    const u2 = ux * ux + uy * uy + uz * uz;
    if (u2 > maxU2) maxU2 = u2;
    const eff = effectiveStress(sxx, syy, szz, sxy, syz, szx, brittle);
    vals[v] = eff;
    if (eff > maxS) maxS = eff;
  }
  const sorted = Float32Array.from(vals).sort();
  const p995 = sorted[Math.min(V - 1, Math.floor(V * 0.995))] ?? maxS;
  const designStressMpa = Math.max(p995, 1e-6);
  const maxDeflectionMm = Math.sqrt(maxU2);
  const safetyFactor = Math.min(99, result.material.limitMpa / designStressMpa);
  const overloadedPct = safetyFactor < 1 ? Math.round((1 / Math.max(safetyFactor, 1e-6) - 1) * 1000) / 10 : 0;
  return {
    maxDeflectionMm,
    maxDeflectionAt: m.maxDeflectionAt,
    p995StressMpa: p995,
    peakStressMpa: maxS,
    designStressMpa,
    peakAt: m.peakAt,
    safetyFactor,
    overloadedPct,
    yieldsAtScale: safetyFactor,
    yieldsAtLoadN: null,
    deflectionPass: maxDeflectionMm <= m.maxDeflectionLimitMm,
    strengthPass: safetyFactor >= m.requiredSafetyFactor,
    singularitySuspected: maxS / Math.max(p995, 1e-6) > 2.2,
    orientations: result.orientations,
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

/** Structured handoff prompt for the chat agent when the user clicks Explain or Strengthen. */
export function formatSimPrompt(kind: "explain" | "strengthen", scenario: SimScenario, result: SimResult, live: LiveMetrics): string {
  const best = result.bestOrientation;
  const clamps = scenario.clamps.map((c) => c.label).join(", ");
  const forces = scenario.forces.map((f) => `${f.label} (${Math.round(vecLength(f.vector))} N)`).join(", ");
  const pt = live.peakAt.map((x) => x.toFixed(1)).join(", ");
  const summary = [
    `Simulation "${scenario.name}" (${result.material.name}, ${result.printModel.note}):`,
    `- Clamps: ${clamps || "none"} · Forces: ${forces || "none"}`,
    `- Max deflection: ${live.maxDeflectionMm.toFixed(3)} mm (limit ${result.metrics.maxDeflectionLimitMm} mm)`,
    `- Stress (99.5th pct): ${live.p995StressMpa.toFixed(2)} MPa · Peak: ${live.peakStressMpa.toFixed(2)} MPa at (${pt}) mm (limit ${result.material.limitMpa} MPa, ${result.metrics.limitingMode})`,
    `- Safety factor: ${live.safetyFactor.toFixed(2)} (required ${result.metrics.requiredSafetyFactor.toFixed(1)})${live.safetyFactor < 1 ? `, overloaded by ~${live.overloadedPct}%` : ""}`,
    ...(best ? [`- Strongest print orientation: ${best.label} (interlayer SF ${best.safetyFactor.toFixed(2)})`] : []),
    ...(live.singularitySuspected ? ["- Note: raw peak looks like a sharp-corner stress concentration (fillet candidate)."] : []),
  ].join("\n");

  if (kind === "explain") {
    return `Explain this structural simulation result clearly in plain language — what bends, where the real weak spot is, whether the sharp corner or print orientation is what matters, and what I should change if I want more margin:\n\n${summary}`;
  }
  return `Strengthen this part to comfortably pass the load simulation (target safety factor >= ${result.metrics.requiredSafetyFactor.toFixed(1)} and deflection <= ${result.metrics.maxDeflectionLimitMm} mm). Add fillets at sharp stress concentrations, thicken walls/ribs where needed, or recommend the strongest printed() orientation, then verify with check_load:\n\n${summary}`;
}

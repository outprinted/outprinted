import type { Vec3 } from "./physics/types";

/**
 * Shared pinned-end elastic band deformation math used identically by Try it
 * (driven by MuJoCo slide-joint contact deflection) and Build it (yielding
 * around obstacles during assembly moves).
 */

export interface FlexBandSpec {
  /** Solid index of the flexible band in the build mesh. */
  solid: number;
  /** Parent rigid body id the band's outer ends stay pinned to. */
  parentBodyId: string;
  /** Child rigid body id whose MuJoCo slide joint measures real contact deflection. */
  bodyId: string;
  /** MuJoCo slide joint id driving live crown deflection. */
  jointId: string;
  /** Unit slide axis in CAD rest coordinates (mm direction per +1 mm joint travel). */
  slideAxis: Vec3;
  /** Unit span axis along the band between its two pinned anchor ends. */
  spanAxis: Vec3;
  /** Geometric center of the band at rest (CAD mm). */
  center: Vec3;
  /** Half-length along `spanAxis` from center to each pinned anchor end (mm). */
  halfSpan: number;
  /** Fraction of `halfSpan` across the center contact zone that moves 1:1 with the collision crown (0..0.9). */
  plateauFrac: number;
}

/**
 * Smooth C1 plateau-cosine weight `w(u) in [0, 1]` for normalized span
 * coordinate `u in [-1, 1]`: `1.0` across the central contact plateau
 * (`|u| <= plateauFrac`) so visual contact matches MuJoCo 1:1, tapering
 * smoothly with zero slope to `0.0` at both pinned ends (`|u| >= 1`).
 */
function flexWeight(u: number, plateauFrac = 0.72): number {
  const a = Math.abs(u);
  if (a <= plateauFrac) return 1;
  if (a >= 1) return 0;
  const t = (a - plateauFrac) / Math.max(1e-6, 1 - plateauFrac);
  return 0.5 * (1 + Math.cos(Math.PI * t));
}

/** Precompute per-vertex pinned-end weights for a flat XYZ rest-position buffer. */
export function computeFlexWeights(
  restPositions: ArrayLike<number>,
  center: Vec3,
  spanAxis: Vec3,
  halfSpan: number,
  plateauFrac = 0.72,
): Float32Array {
  const n = Math.floor(restPositions.length / 3);
  const weights = new Float32Array(n);
  const invHalf = 1 / Math.max(1e-4, halfSpan);
  for (let i = 0; i < n; i++) {
    const dx = restPositions[i * 3]! - center[0];
    const dy = restPositions[i * 3 + 1]! - center[1];
    const dz = restPositions[i * 3 + 2]! - center[2];
    const u = (dx * spanAxis[0] + dy * spanAxis[1] + dz * spanAxis[2]) * invHalf;
    weights[i] = flexWeight(u, plateauFrac);
  }
  return weights;
}

/** Apply local-space crown deflection `deltaLocal` (mm) to rest vertex positions using pinned-end weights. */
export function deformFlexPositions(
  restPositions: ArrayLike<number>,
  weights: ArrayLike<number>,
  deltaLocal: Vec3,
  outPositions: Float32Array,
): void {
  const n = weights.length;
  const dx = deltaLocal[0];
  const dy = deltaLocal[1];
  const dz = deltaLocal[2];
  for (let i = 0; i < n; i++) {
    const w = weights[i]!;
    const o = i * 3;
    outPositions[o] = restPositions[o]! + dx * w;
    outPositions[o + 1] = restPositions[o + 1]! + dy * w;
    outPositions[o + 2] = restPositions[o + 2]! + dz * w;
  }
}

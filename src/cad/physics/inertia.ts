import type { Quat4, Vec3 } from "./types";

/**
 * Pure TypeScript 3D rigid-body inertia aggregation (parallel-axis theorem +
 * symmetric 3x3 Jacobi eigendecomposition) and unit-quaternion math shared by
 * zero-config compound compilation, spawn poses, and 6-DOF hand grabbing.
 */

type Inertia6 = [number, number, number, number, number, number];

export function quatNormalize(q: readonly [number, number, number, number]): Quat4 {
  const n = Math.hypot(q[0], q[1], q[2], q[3]);
  if (n < 1e-12) return [1, 0, 0, 0];
  return [q[0] / n, q[1] / n, q[2] / n, q[3] / n];
}

function quatConj(q: readonly [number, number, number, number]): Quat4 {
  return [q[0], -q[1], -q[2], -q[3]];
}

export function quatMul(a: readonly [number, number, number, number], b: readonly [number, number, number, number]): Quat4 {
  return [
    a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3],
    a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2],
    a[0] * b[2] - a[1] * b[3] + a[2] * b[0] + a[3] * b[1],
    a[0] * b[3] + a[1] * b[2] - a[2] * b[1] + a[3] * b[0],
  ];
}

/** Rotate vector `v` by unit quaternion `q = [w, x, y, z]`. */
export function rotateVecByQuat(q: Quat4, v: Vec3): Vec3 {
  const [w, x, y, z] = q;
  const tx = 2 * (y * v[2] - z * v[1]);
  const ty = 2 * (z * v[0] - x * v[2]);
  const tz = 2 * (x * v[1] - y * v[0]);
  return [
    v[0] + w * tx + (y * tz - z * ty),
    v[1] + w * ty + (z * tx - x * tz),
    v[2] + w * tz + (x * ty - y * tx),
  ];
}

export function axisAngleToQuat(axis: Vec3, angleRad: number): Quat4 {
  const L = Math.hypot(axis[0], axis[1], axis[2]);
  if (L < 1e-12 || Math.abs(angleRad) < 1e-12) return [1, 0, 0, 0];
  const half = angleRad * 0.5;
  const s = Math.sin(half) / L;
  return quatNormalize([Math.cos(half), axis[0] * s, axis[1] * s, axis[2] * s]);
}

/** Intrinsic XYZ Euler angles in degrees to unit quaternion [w, x, y, z] (matches MuJoCo `euler` default). */
export function eulerDegToQuat(deg: Vec3): Quat4 {
  const d2r = Math.PI / 180;
  const qx = axisAngleToQuat([1, 0, 0], deg[0] * d2r);
  const qy = axisAngleToQuat([0, 1, 0], deg[1] * d2r);
  const qz = axisAngleToQuat([0, 0, 1], deg[2] * d2r);
  return quatNormalize(quatMul(quatMul(qx, qy), qz));
}

/**
 * Shortest-arc world rotation vector (radians) rotating `current` onto `target`.
 * Small-angle exact (`2 * sgn(w) * v`), smoothly bounded to `<= pi` for large errors.
 */
export function quatErrorVec(target: readonly [number, number, number, number], current: readonly [number, number, number, number]): Vec3 {
  const qErr = quatNormalize(quatMul(target, quatConj(current)));
  const sign = qErr[0] < 0 ? -1 : 1;
  const w = Math.min(1, Math.max(-1, qErr[0] * sign));
  const vx = qErr[1] * sign;
  const vy = qErr[2] * sign;
  const vz = qErr[3] * sign;
  const vNorm = Math.hypot(vx, vy, vz);
  if (vNorm < 1e-9) return [0, 0, 0];
  const angle = 2 * Math.atan2(vNorm, w);
  const s = angle / vNorm;
  return [vx * s, vy * s, vz * s];
}

function rotMatrixToQuat(R: readonly number[]): Quat4 {
  const r00 = R[0]!;
  const r01 = R[1]!;
  const r02 = R[2]!;
  const r10 = R[3]!;
  const r11 = R[4]!;
  const r12 = R[5]!;
  const r20 = R[6]!;
  const r21 = R[7]!;
  const r22 = R[8]!;
  const tr = r00 + r11 + r22;
  let w: number;
  let x: number;
  let y: number;
  let z: number;
  if (tr > 0) {
    const s = 2 * Math.sqrt(tr + 1);
    w = 0.25 * s;
    x = (r21 - r12) / s;
    y = (r02 - r20) / s;
    z = (r10 - r01) / s;
  } else if (r00 > r11 && r00 > r22) {
    const s = 2 * Math.sqrt(Math.max(1e-12, 1 + r00 - r11 - r22));
    w = (r21 - r12) / s;
    x = 0.25 * s;
    y = (r01 + r10) / s;
    z = (r02 + r20) / s;
  } else if (r11 > r22) {
    const s = 2 * Math.sqrt(Math.max(1e-12, 1 + r11 - r00 - r22));
    w = (r02 - r20) / s;
    x = (r01 + r10) / s;
    y = 0.25 * s;
    z = (r12 + r21) / s;
  } else {
    const s = 2 * Math.sqrt(Math.max(1e-12, 1 + r22 - r00 - r11));
    w = (r10 - r01) / s;
    x = (r02 + r20) / s;
    y = (r12 + r21) / s;
    z = 0.25 * s;
  }
  const q = quatNormalize([w, x, y, z]);
  return [
    Math.round(q[0] * 1e6) / 1e6,
    Math.round(q[1] * 1e6) / 1e6,
    Math.round(q[2] * 1e6) / 1e6,
    Math.round(q[3] * 1e6) / 1e6,
  ];
}

/** Reconstruct world-frame 3x3 inertia tensor from principal moments + right-handed quaternion. */
function tensorFromPrincipal(diag: Vec3, q: Quat4): number[] {
  const [w, x, y, z] = quatNormalize(q);
  const R = [
    1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y),
    2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x),
    2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y),
  ];
  const out = new Array<number>(9).fill(0);
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      out[i * 3 + j] =
        R[i * 3]! * diag[0] * R[j * 3]! +
        R[i * 3 + 1]! * diag[1] * R[j * 3 + 1]! +
        R[i * 3 + 2]! * diag[2] * R[j * 3 + 2]!;
    }
  }
  return out;
}

/** Cyclic Jacobi eigendecomposition for a symmetric 3x3 matrix (row-major 9-array). */
export function eigenSymmetric3x3(mat: readonly number[]): { values: Vec3; vectors: number[] } {
  const A = [...mat];
  const V = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const pairs: ReadonlyArray<[number, number]> = [
    [0, 1],
    [0, 2],
    [1, 2],
  ];

  for (let iter = 0; iter < 24; iter++) {
    let maxOff = 0;
    for (const [p, q] of pairs) {
      const apq = A[p * 3 + q]!;
      if (Math.abs(apq) > maxOff) maxOff = Math.abs(apq);
      if (Math.abs(apq) < 1e-14) continue;
      const app = A[p * 3 + p]!;
      const aqq = A[q * 3 + q]!;
      const tau = (aqq - app) / (2 * apq);
      const t = tau >= 0 ? 1 / (tau + Math.sqrt(1 + tau * tau)) : -1 / (-tau + Math.sqrt(1 + tau * tau));
      const c = 1 / Math.sqrt(1 + t * t);
      const s = t * c;

      A[p * 3 + p] = app - t * apq;
      A[q * 3 + q] = aqq + t * apq;
      A[p * 3 + q] = 0;
      A[q * 3 + p] = 0;

      const r = 3 - p - q;
      const arp = A[r * 3 + p]!;
      const arq = A[r * 3 + q]!;
      A[r * 3 + p] = A[p * 3 + r] = c * arp - s * arq;
      A[r * 3 + q] = A[q * 3 + r] = s * arp + c * arq;

      for (let k = 0; k < 3; k++) {
        const vkp = V[k * 3 + p]!;
        const vkq = V[k * 3 + q]!;
        V[k * 3 + p] = c * vkp - s * vkq;
        V[k * 3 + q] = s * vkp + c * vkq;
      }
    }
    if (maxOff < 1e-12) break;
  }

  // Sort eigenvalues ascending and guarantee right-handed eigenvector basis (det = +1).
  const idx = [0, 1, 2].sort((a, b) => A[a * 3 + a]! - A[b * 3 + b]!);
  const values: Vec3 = [A[idx[0]! * 3 + idx[0]!]!, A[idx[1]! * 3 + idx[1]!]!, A[idx[2]! * 3 + idx[2]!]!];
  const R = new Array<number>(9);
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 3; col++) {
      R[row * 3 + col] = V[row * 3 + idx[col]!]!;
    }
  }
  const det =
    R[0]! * (R[4]! * R[8]! - R[5]! * R[7]!) -
    R[1]! * (R[3]! * R[8]! - R[5]! * R[6]!) +
    R[2]! * (R[3]! * R[7]! - R[4]! * R[6]!);
  if (det < 0) {
    R[2] = -R[2]!;
    R[5] = -R[5]!;
    R[8] = -R[8]!;
  }
  return { values, vectors: R };
}

export interface SolidInertiaInput {
  massG: number;
  com: Vec3;
  diagInertiaGmm2: Vec3;
  inertiaQuat: Quat4;
  inertiaWorldGmm2?: Inertia6;
}

/**
 * Aggregate exact mass, center of mass, and principal inertia (parallel-axis theorem)
 * across any set of solids moving rigidly together (fixes zero-config compound inertia).
 */
export function aggregateSolidInertia(solids: readonly SolidInertiaInput[]): {
  massG: number;
  com: Vec3;
  diagInertiaGmm2: Vec3;
  inertiaQuat: Quat4;
} {
  if (solids.length === 0) {
    return { massG: 1, com: [0, 0, 0], diagInertiaGmm2: [10, 10, 10], inertiaQuat: [1, 0, 0, 0] };
  }
  if (solids.length === 1) {
    const s = solids[0]!;
    const rawMass = Math.max(1e-6, s.massG);
    const massG = Math.max(0.5, Math.round(rawMass * 100) / 100);
    const scale = massG / rawMass;
    return {
      massG,
      com: [...s.com],
      diagInertiaGmm2: [
        Math.round(s.diagInertiaGmm2[0] * scale * 1e4) / 1e4,
        Math.round(s.diagInertiaGmm2[1] * scale * 1e4) / 1e4,
        Math.round(s.diagInertiaGmm2[2] * scale * 1e4) / 1e4,
      ],
      inertiaQuat: [...s.inertiaQuat],
    };
  }

  let totalMass = 0;
  const com: Vec3 = [0, 0, 0];
  for (const s of solids) {
    const m = Math.max(1e-6, s.massG);
    totalMass += m;
    com[0] += m * s.com[0];
    com[1] += m * s.com[1];
    com[2] += m * s.com[2];
  }
  com[0] /= totalMass;
  com[1] /= totalMass;
  com[2] /= totalMass;

  const I = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (const s of solids) {
    const m = Math.max(1e-6, s.massG);
    const Ic = s.inertiaWorldGmm2
      ? [
          s.inertiaWorldGmm2[0], s.inertiaWorldGmm2[3], s.inertiaWorldGmm2[4],
          s.inertiaWorldGmm2[3], s.inertiaWorldGmm2[1], s.inertiaWorldGmm2[5],
          s.inertiaWorldGmm2[4], s.inertiaWorldGmm2[5], s.inertiaWorldGmm2[2],
        ]
      : tensorFromPrincipal(s.diagInertiaGmm2, s.inertiaQuat);
    const dx = s.com[0] - com[0];
    const dy = s.com[1] - com[1];
    const dz = s.com[2] - com[2];
    const d2 = dx * dx + dy * dy + dz * dz;
    I[0]! += Ic[0]! + m * (d2 - dx * dx);
    I[1]! += Ic[1]! - m * dx * dy;
    I[2]! += Ic[2]! - m * dx * dz;
    I[3]! += Ic[3]! - m * dy * dx;
    I[4]! += Ic[4]! + m * (d2 - dy * dy);
    I[5]! += Ic[5]! - m * dy * dz;
    I[6]! += Ic[6]! - m * dz * dx;
    I[7]! += Ic[7]! - m * dz * dy;
    I[8]! += Ic[8]! + m * (d2 - dz * dz);
  }

  // Symmetrize cleanly against floating-point drift.
  I[1] = I[3] = 0.5 * (I[1]! + I[3]!);
  I[2] = I[6] = 0.5 * (I[2]! + I[6]!);
  I[5] = I[7] = 0.5 * (I[5]! + I[7]!);

  const massG = Math.max(0.5, Math.round(totalMass * 100) / 100);
  const massScale = massG / Math.max(1e-6, totalMass);
  const { values, vectors } = eigenSymmetric3x3(I);
  const scaledVals: Vec3 = [values[0] * massScale, values[1] * massScale, values[2] * massScale];
  const maxI = Math.max(scaledVals[0], scaledVals[1], scaledVals[2], 1e-4);
  const minI = Math.max(1e-4, maxI * 1e-4);
  const diagInertiaGmm2: Vec3 = [
    Math.round(Math.max(minI, scaledVals[0]) * 1e4) / 1e4,
    Math.round(Math.max(minI, scaledVals[1]) * 1e4) / 1e4,
    Math.round(Math.max(minI, scaledVals[2]) * 1e4) / 1e4,
  ];
  return {
    massG,
    com: [Math.round(com[0] * 1e4) / 1e4, Math.round(com[1] * 1e4) / 1e4, Math.round(com[2] * 1e4) / 1e4],
    diagInertiaGmm2,
    inertiaQuat: rotMatrixToQuat(vectors),
  };
}

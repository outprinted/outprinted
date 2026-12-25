import { describe, expect, it } from "vitest";
import { aggregateSolidInertia, axisAngleToQuat, eulerDegToQuat, quatErrorVec, quatMul, quatNormalize } from "./inertia";

/**
 * Unit tests for exact parallel-axis compound inertia aggregation (3x3 Jacobi
 * eigendecomposition) and shortest-arc quaternion math used by 6-DOF hand grab.
 */

function boxInertiaGmm2(m: number, sx: number, sy: number, sz: number): [number, number, number] {
  return [(m * (sy * sy + sz * sz)) / 12, (m * (sx * sx + sz * sz)) / 12, (m * (sx * sx + sy * sy)) / 12];
}

describe("physics inertia and quaternion math", () => {
  it("computes exact parallel-axis principal moments and frame for an asymmetric two-box L-compound", () => {
    // Box A: 100 g, 40 x 20 x 10 mm centered at (0, 0, 5)
    // Box B: 50 g, 10 x 20 x 50 mm centered at (15, 0, 35)
    const mA = 100;
    const mB = 50;
    const cA: [number, number, number] = [0, 0, 5];
    const cB: [number, number, number] = [15, 0, 35];
    const iA = boxInertiaGmm2(mA, 40, 20, 10);
    const iB = boxInertiaGmm2(mB, 10, 20, 50);

    const agg = aggregateSolidInertia([
      { massG: mA, com: cA, diagInertiaGmm2: iA, inertiaQuat: [1, 0, 0, 0], inertiaWorldGmm2: [iA[0], iA[1], iA[2], 0, 0, 0] },
      { massG: mB, com: cB, diagInertiaGmm2: iB, inertiaQuat: [1, 0, 0, 0], inertiaWorldGmm2: [iB[0], iB[1], iB[2], 0, 0, 0] },
    ]);

    const totalM = mA + mB;
    const comX = (mA * cA[0] + mB * cB[0]) / totalM; // 5
    const comY = 0;
    const comZ = (mA * cA[2] + mB * cB[2]) / totalM; // 15

    expect(agg.massG).toBeCloseTo(totalM, 6);
    expect(agg.com[0]).toBeCloseTo(comX, 6);
    expect(agg.com[1]).toBeCloseTo(comY, 6);
    expect(agg.com[2]).toBeCloseTo(comZ, 6);

    // Analytical combined world inertia tensor about combined COM (5, 0, 15):
    const dAx = cA[0] - comX;
    const dAz = cA[2] - comZ;
    const dBx = cB[0] - comX;
    const dBz = cB[2] - comZ;
    const Ixx = iA[0] + mA * dAz * dAz + iB[0] + mB * dBz * dBz;
    const Iyy = iA[1] + mA * (dAx * dAx + dAz * dAz) + iB[1] + mB * (dBx * dBx + dBz * dBz);
    const Izz = iA[2] + mA * dAx * dAx + iB[2] + mB * dBx * dBx;
    const Ixz = -(mA * dAx * dAz + mB * dBx * dBz); // non-zero off-diagonal coupling!

    // Eigenvalues of the 2x2 (X,Z) block + pure Y eigenvalue:
    const mid = 0.5 * (Ixx + Izz);
    const half = Math.hypot(0.5 * (Ixx - Izz), Ixz);
    const expectedSorted = [mid - half, mid + half, Iyy].sort((a, b) => a - b);
    const gotSorted = [...agg.diagInertiaGmm2].sort((a, b) => a - b);

    expect(gotSorted[0]).toBeCloseTo(expectedSorted[0]!, 3);
    expect(gotSorted[1]).toBeCloseTo(expectedSorted[1]!, 3);
    expect(gotSorted[2]).toBeCloseTo(expectedSorted[2]!, 3);

    // Principal rotation quaternion must be unit-length and non-identity (because Ixz != 0).
    const q = agg.inertiaQuat;
    expect(Math.hypot(q[0], q[1], q[2], q[3])).toBeCloseTo(1, 6);
    expect(Math.abs(q[0])).toBeLessThan(0.99);
    // Sanity check: trace is strictly greater than single-box A inertia (fixes the old first-solid bug).
    const traceA = iA[0] + iA[1] + iA[2];
    const traceGot = agg.diagInertiaGmm2[0] + agg.diagInertiaGmm2[1] + agg.diagInertiaGmm2[2];
    expect(traceGot).toBeGreaterThan(traceA * 2.5);
  });

  it("computes shortest-arc quaternion rotation error even across negated/double-cover representations", () => {
    const qCur = eulerDegToQuat([15, -30, 45]);
    const axis: [number, number, number] = [0, 1, 0];
    const angle = 0.42;
    const dq = axisAngleToQuat(axis, angle);
    const qTgt = quatNormalize(quatMul(dq, qCur));

    const err = quatErrorVec(qTgt, qCur);
    expect(err[0]).toBeCloseTo(0, 5);
    expect(err[1]).toBeCloseTo(angle, 5);
    expect(err[2]).toBeCloseTo(0, 5);

    // Negated quaternion (-qTgt) represents the identical 3D orientation and must yield the exact same shortest arc!
    const errNeg = quatErrorVec([-qTgt[0], -qTgt[1], -qTgt[2], -qTgt[3]], qCur);
    expect(errNeg[0]).toBeCloseTo(0, 5);
    expect(errNeg[1]).toBeCloseTo(angle, 5);
    expect(errNeg[2]).toBeCloseTo(0, 5);
  });

  it("scales inertia proportionally when the 0.5 g zero-config mass floor activates", () => {
    const rawMass = 0.1;
    const rawDiag: [number, number, number] = [2, 3, 4];
    const single = aggregateSolidInertia([
      { massG: rawMass, com: [0, 0, 0], diagInertiaGmm2: rawDiag, inertiaQuat: [1, 0, 0, 0] },
    ]);
    expect(single.massG).toBe(0.5);
    expect(single.diagInertiaGmm2[0]).toBeCloseTo(10, 4);
    expect(single.diagInertiaGmm2[1]).toBeCloseTo(15, 4);
    expect(single.diagInertiaGmm2[2]).toBeCloseTo(20, 4);

    const multi = aggregateSolidInertia([
      { massG: 0.05, com: [0, 0, 0], diagInertiaGmm2: [1, 1, 1], inertiaQuat: [1, 0, 0, 0] },
      { massG: 0.05, com: [0, 0, 0], diagInertiaGmm2: [1, 1, 1], inertiaQuat: [1, 0, 0, 0] },
    ]);
    expect(multi.massG).toBe(0.5);
    expect(multi.diagInertiaGmm2[0]).toBeCloseTo(10, 4);
  });
});

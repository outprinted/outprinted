import { describe, expect, it } from "vitest";
import { computeFlexWeights, deformFlexPositions } from "./flex";

describe("pinned-end elastic band deformation", () => {
  it("holds 1.0 across the central contact plateau, tapers smoothly to 0.0 at pinned ends, and deforms vertices cleanly", () => {
    // 7 sample points along Y from -50 to +50 mm (halfSpan = 50, plateauFrac = 0.28 -> plateau within ±14 mm).
    const rest = new Float32Array([
      10, -50, 20, // u = -1.0 (pinned end)
      10, -32, 20, // u = -0.64 (taper midpoint)
      10, -14, 20, // u = -0.28 (plateau edge)
      10, 0, 20, // u = 0.0 (center)
      10, 14, 20, // u = +0.28 (plateau edge)
      10, 32, 20, // u = +0.64 (taper midpoint)
      10, 50, 20, // u = +1.0 (pinned end)
    ]);
    const w = computeFlexWeights(rest, [10, 0, 20], [0, 1, 0], 50, 0.28);
    expect(w[0]).toBe(0);
    expect(w[6]).toBe(0);
    expect(w[2]).toBe(1);
    expect(w[3]).toBe(1);
    expect(w[4]).toBe(1);
    expect(w[1]).toBeCloseTo(0.5, 5);
    expect(w[5]).toBeCloseTo(0.5, 5);

    const out = new Float32Array(rest.length);
    deformFlexPositions(rest, w, [16, 0, -12], out);
    // Pinned ends do not move at all.
    expect([out[0], out[1], out[2]]).toEqual([10, -50, 20]);
    expect([out[18], out[19], out[20]]).toEqual([10, 50, 20]);
    // Center plateau moves 1:1 with the MuJoCo collision crown.
    expect([out[9], out[10], out[11]]).toEqual([26, 0, 8]);
    // Mid-taper deflects smoothly halfway.
    expect(out[3]).toBeCloseTo(18, 4);
    expect(out[5]).toBeCloseTo(14, 4);
  });
});

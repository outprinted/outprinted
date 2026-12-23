import { describe, expect, it } from "vitest";
import { between, type Moments, movesAt, slid } from "./moves";

/**
 * The blend the page moves an exact build's pieces with, and the box weighs
 * them at, between two moments the build kept (moves.ts): where a piece
 * turns about a fixed axis or slides along a fixed line, it is where the
 * program would have put it at that moment, so what the page plays and what
 * the motion check measured agree. The expected moves are worked out here
 * with trigonometry, not with moves.ts.
 */

/** A turn of `degrees` about the axis along `axis` through `p`, as a move, row by row. */
function turned(axis: [number, number, number], degrees: number, p: [number, number, number]): number[] {
  const n = Math.hypot(...axis);
  const [x, y, z] = axis.map((v) => v / n);
  const a = (degrees * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a), C = 1 - c;
  const R = [x * x * C + c, x * y * C - z * s, x * z * C + y * s, y * x * C + z * s, y * y * C + c, y * z * C - x * s, z * x * C - y * s, z * y * C + x * s, z * z * C + c];
  const t = [0, 1, 2].map((r) => p[r] - (R[r * 3] * p[0] + R[r * 3 + 1] * p[1] + R[r * 3 + 2] * p[2]));
  return [R[0], R[1], R[2], t[0], R[3], R[4], R[5], t[1], R[6], R[7], R[8], t[2]];
}

const close = (a: readonly number[], b: readonly number[]) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i], 9));

describe("between two kept moments", () => {
  it("puts a door on a hinge off the origin where the hinge has it, at any share of the way", () => {
    const hinge: [number, number, number] = [1150, 0, 700];
    for (const s of [0.1, 0.5, 0.83]) close(between(turned([0, -1, 0], 30, hinge), turned([0, -1, 0], 33.5, hinge), s), turned([0, -1, 0], 30 + 3.5 * s, hinge));
  });

  it("slides a wing along its line, and turns a gear and a nut on a lead screw as they turn", () => {
    close(between([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, -40], [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, -50], 0.3), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, -43]);
    close(between(turned([0, 0, 1], 0, [30, 0, 0]), turned([0, 0, 1], 45, [30, 0, 0]), 0.5), turned([0, 0, 1], 22.5, [30, 0, 0]));
    // A turn and a slide along the same axis at once: 4 mm a turn.
    const nut = (deg: number) => turned([0, 0, 1], deg, [10, 0, 0]).map((v, i) => (i === 11 ? v + (deg / 360) * 4 : v));
    close(between(nut(90), nut(150), 0.25), nut(105));
  });
});

describe("a motion's pieces along its range", () => {
  // Three kept positions of two pieces: the first at rest throughout, the second sliding 10 mm a position.
  const moments: Moments = [[null, null], [null, slid([10, 0, 0])], [null, slid([20, 0, 0])]];

  it("moves each piece between the positions around it, both ends among them, and leaves a piece at rest that never moves", () => {
    expect(movesAt(moments, 0.25)).toEqual([null, slid([5, 0, 0])]);
    expect(movesAt(moments, 1)).toEqual([null, slid([20, 0, 0])]);
    expect(movesAt(moments, 0)).toEqual([null, null]);
  });

  it("holds the position before one its program failed at, and has nothing from it on", () => {
    const failed: Moments = [moments[0], moments[1], null];
    expect(movesAt(failed, 0.75)).toEqual([null, slid([10, 0, 0])]);
    expect(movesAt(failed, 1)).toBeNull();
  });
});

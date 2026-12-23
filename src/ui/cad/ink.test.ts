import { describe, expect, it } from "vitest";
import { DRAWING_LIMITS, STROKE } from "../../cad/drawings";
import { fitted, loopOf, smoothInk } from "./ink";

type V3 = [number, number, number];

/** A hand's line across the screen: `n` points, each a pixel or so off the straight. */
const shaky = (n: number): Array<[number, number]> => Array.from({ length: n }, (_, i) => [i * 2, 100 + Math.sin(i * 1.7) * 1.2]);

describe("laying ink", () => {
  it("keeps a long scribble within what a stroke may hold, its ends where they were, as the server takes it", () => {
    // A spiral of 5000 points, each a new turn: nothing of it is straight enough to drop for free.
    const spiral: V3[] = Array.from({ length: 5000 }, (_, i) => [Math.cos(i / 8) * (10 + i / 50), Math.sin(i / 8) * (10 + i / 50), i / 100]);
    const kept = fitted(spiral, 0.001);
    expect(kept.length).toBeLessThanOrEqual(DRAWING_LIMITS.points);
    expect(kept[0]).toEqual(spiral[0]);
    expect(kept[kept.length - 1]).toEqual(spiral[spiral.length - 1].map((x) => Math.round(x * 1000) / 1000));
    expect(STROKE.safeParse({ id: "s1", points: kept, color: "#22c55e", width: 4 }).success).toBe(true);
  });

  it("rounds a shaky line and keeps its ends", () => {
    const line = shaky(120);
    const smooth = smoothInk(line, false);
    expect(smooth[0]).toEqual(line[0]);
    expect(smooth[smooth.length - 1]).toEqual(line[line.length - 1]);
    // Off the straight less than the hand was.
    expect(Math.max(...smooth.map(([, y]) => Math.abs(y - 100)))).toBeLessThan(Math.max(...line.map(([, y]) => Math.abs(y - 100))));
  });

  it("takes a stroke whose ends meet after going round for a loop, and neither a short one nor a line", () => {
    const round = Array.from({ length: 64 }, (_, i): [number, number] => [100 + 50 * Math.cos((i / 63) * Math.PI * 2), 100 + 50 * Math.sin((i / 63) * Math.PI * 2)]);
    expect(loopOf(round)).toEqual(round);
    expect(loopOf([[0, 0], [5, 0], [5, 5], [0, 1]])).toBeUndefined();
    expect(loopOf(shaky(120))).toBeUndefined();
  });

  it("takes a loop the hand ran on past where it began for a loop, without what ran on", () => {
    // Along the bottom from the left, round anticlockwise, and down across where it began, every 2 px.
    const corners: Array<[number, number]> = [[0, 100], [100, 100], [150, 50], [100, 0], [50, 50], [60, 150]];
    const stroke = corners.slice(1).flatMap((b, k): Array<[number, number]> => {
      const a = corners[k];
      const n = Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 2);
      return Array.from({ length: n }, (_, i) => [a[0] + ((b[0] - a[0]) * i) / n, a[1] + ((b[1] - a[1]) * i) / n]);
    });
    stroke.push(corners[corners.length - 1]);
    const loop = loopOf(stroke)!;
    expect(loop[0][0]).toBeCloseTo(55, 0);
    expect(loop[0][1]).toBeCloseTo(100, 5);
    const [first, last] = [loop[0], loop[loop.length - 1]];
    expect(Math.hypot(first[0] - last[0], first[1] - last[1])).toBeLessThan(3);
    // Neither the way in from the left nor the way on below is any of it.
    expect(Math.min(...loop.map(([x]) => x))).toBeGreaterThanOrEqual(50);
    expect(Math.max(...loop.map(([, y]) => y))).toBeLessThanOrEqual(100);
    // An arc whose ends neither meet nor cross is a line.
    expect(loopOf(Array.from({ length: 60 }, (_, i): [number, number] => [100 + 50 * Math.cos((i / 59) * 5), 100 + 50 * Math.sin((i / 59) * 5)]))).toBeUndefined();
  });
});

import { describe, expect, it } from "vitest";
import { drawnOn } from "./cut";
import { fillLevel, filling, type Row } from "./filling";
import { facesOf, type Point } from "./outline";

/** What fills a piece in its cut: from wall to wall however they lean and past a hole in one, from its floor up, and on past its end where there is more than it holds. */

const on = drawnOn({ axis: "y", offset: 0 });
const tall = (to: Array<number | null>, from: "low" | "high" = "low") => ({ solids: [0], axis: "z" as const, from, to });
const across = (rows: readonly Row[], at: number) => {
  const i = rows.findIndex((r) => r.at >= at);
  const [a, b] = [rows[Math.max(0, i - 1)]!, rows[i]!];
  const t = b.at > a.at ? (at - a.at) / (b.at - a.at) : 0;
  return [a.lo + t * (b.lo - a.lo), a.hi + t * (b.hi - a.hi)].map((v) => Math.round(10 * v) / 10);
};

/** A cup on two feet, its floor from 5 to 8 and its walls 3 thick, leaning out from 20 at the foot to 30 at the rim, 50 up. */
const cup: Point[] = [[-20, 0], [-14, 0], [-14, 5], [14, 5], [14, 0], [20, 0], [30, 50], [27, 50], [18, 8], [-18, 8], [-27, 50], [-30, 50]];

describe("what fills a piece", () => {
  it("reaches into both walls all the way up, and stands on the floor and not under it", () => {
    const rows = filling(facesOf([cup]), tall([8, 40]), on);
    expect(rows[0]!.at).toBeCloseTo(8, 0);
    expect(across(rows, 30)).toEqual([-26, 26]);
    expect(rows.at(-1)!.at).toBeCloseTo(50, 0);
  });

  it("goes on past a hole in a wall", () => {
    const [left, right]: Point[][] = [
      [[-20, 0], [20, 0], [20, 50], [17, 50], [17, 3], [-17, 3], [-17, 20], [-20, 20]],
      [[-20, 25], [-17, 25], [-17, 50], [-20, 50]],
    ];
    const rows = filling(facesOf([left!, right!]), tall([3, 40]), on);
    expect([10, 22, 30].map((at) => across(rows, at))).toEqual([[-20, 20], [-20, 20], [-20, 20]]);
  });

  it("goes past the piece's end as wide, and comes from the other end where it is said to", () => {
    const rows = filling(facesOf([cup]), tall([8, 70]), on);
    expect([rows.at(-1)!.at, across(rows, 65)]).toEqual([70, [-30, 30]]);
    const lid = cup.map(([x, z]): Point => [x, 50 - z]);
    const down = filling(facesOf([lid]), tall([42, 10], "high"), on);
    expect(down.at(-1)!.at).toBeCloseTo(42, 0);
  });

  it("is nothing where the cut is across its way or misses the piece", () => {
    expect(filling(facesOf([cup]), tall([8, 40]), drawnOn({ axis: "z", offset: 20 }))).toEqual([]);
    expect(filling([], tall([8, 40]), on)).toEqual([]);
  });

  it("drops to the empty end at a missing value, whichever end it fills from", () => {
    const rows: Row[] = [{ at: 8, lo: -18, hi: 18 }, { at: 42, lo: -27, hi: 27 }];
    expect(fillLevel(rows, "low", 30)).toBe(30);
    expect(fillLevel(rows, "low", null)).toBe(8);
    expect(fillLevel(rows, "high", 30)).toBe(-30);
    // From high, `uLevel - (-r.at) <= 0` for every row only when uLevel sits at -42, not -8 (which would draw it 100% full).
    expect(fillLevel(rows, "high", null)).toBe(-42);
  });
});

import { expect, it } from "vitest";
import { clearest, stepOf, ticksOf, upOf } from "./scale";

/** A chart's axes: round numbers with no float noise, from nothing where that is near, and to a limit that does not flatten what is drawn. */

it("steps by round numbers", () => {
  expect([stepOf(0, 12, 6), stepOf(0, 1, 5), stepOf(20, 300, 5), stepOf(0, 0.003, 4)]).toEqual([2, 0.2, 100, 0.001]);
  expect(ticksOf(0, 0.6, 0.1)).toEqual([0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6]);
  expect(ticksOf(-1, 1, 0.5)).toEqual([-1, -0.5, 0, 0.5, 1]);
});

it("holds what it draws between its ends, its limit too where that is near", () => {
  expect(upOf([0, 21, 55], { value: 25 }, 4)).toEqual({ lo: 0, hi: 60, ticks: [0, 20, 40, 60] });
  // A whole step more over the most would leave a third of it empty.
  const tight = upOf([0, 21, 67], { value: 39 }, 3);
  expect(tight.ticks).toEqual([0, 50]);
  expect(tight.hi).toBeGreaterThan(70);
  expect(tight.hi).toBeLessThan(80);
  expect(upOf([2, 21, null], { value: 40 }, 4).hi).toBeGreaterThan(40);
  expect(upOf([0, 12, 29], { value: 250 }, 4)).toMatchObject({ off: "up", hi: 30 });
  expect(upOf([300, 310], { value: 0 }, 4)).toMatchObject({ off: "down", lo: 300 });
});

it("draws a value that never moves, and one that is all below nothing", () => {
  expect(upOf([4, 4], undefined, 4)).toMatchObject({ lo: 0, hi: 5.6 });
  expect(upOf([0, 0], undefined, 4)).toMatchObject({ lo: 0, hi: 1 });
  expect(upOf([-20, -5], undefined, 4)).toMatchObject({ lo: -20, hi: 0 });
});

it("puts words where the line and other words are not, the first such place", () => {
  const at = (left: number, top: number) => ({ left, right: left + 50, top, bottom: top + 12 });
  const line = Array.from({ length: 20 }, (_, i) => [10 * i, 200 - 10 * i] as const);
  const places = [at(100, 90), at(0, 90), at(100, 150)];
  expect(clearest(places, [], [line])).toBe(1);
  expect(clearest(places, [at(20, 95)], [line])).toBe(2);
  expect(clearest(places, [], [line, [[0, 96], [190, 96]]])).toBe(2);
});

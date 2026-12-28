import { expect, it } from "vitest";
import { clearest, scrubStep, snapToStep, upOf, xTicksOf } from "./scale";

/** A chart's axes: round numbers with no float noise, from nothing where that is near, and to a limit that does not flatten what is drawn. */

it("steps by round numbers without float noise", () => {
  expect([scrubStep(0, 120), scrubStep(0, 240), scrubStep(0, 500), scrubStep(0, 0.3)]).toEqual([1, 2, 5, 0.005]);
  expect(upOf([0, 0.6], undefined, 6).ticks).toEqual([0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6]);
  expect(upOf([-1, 1], undefined, 4).ticks).toEqual([-1, -0.5, 0, 0.5, 1]);
  expect(upOf([0, 0.003], undefined, 4).ticks).toEqual([0, 0.001, 0.002, 0.003]);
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

it("snaps chart scrubbing to the exact slider step grid and keeps both ends reachable", () => {
  expect(scrubStep(450, 950)).toBe(5);
  expect(snapToStep(511.2, 450, 950)).toBe(510);
  expect(snapToStep(513.1, 450, 950)).toBe(515);
  expect(scrubStep(0.5, 10)).toBe(0.1);
  expect(snapToStep(8.79, 0.5, 10)).toBe(8.8);
  expect(snapToStep(0.4, 0.5, 10)).toBe(0.5);
  expect(snapToStep(10.2, 0.5, 10)).toBe(10);
  // Non-whole multiple of step still reaches hi cleanly.
  expect(snapToStep(12.48, 0, 12.5)).toBe(12.5);
  // Quest 3 study (min=1, max=25, start=3.5): step refines from 0.2 to 0.1 so start lands cleanly on the step grid.
  expect(scrubStep(1, 25)).toBe(0.2);
  expect(scrubStep(1, 25, 3.5)).toBe(0.1);
  expect(snapToStep(3.5, 1, 25, 3.5)).toBe(3.5);
  // Drone study (min=500, max=1300, start=620): already on 10 g step grid.
  expect(scrubStep(500, 1300, 620)).toBe(10);
  // Quarter-step start aligns to 0.05.
  expect(scrubStep(0, 20, 2.25)).toBe(0.05);
  expect(snapToStep(2.25, 0, 20, 2.25)).toBe(2.25);
});

it("includes both ends on the X-axis and drops crowded interior ticks", () => {
  expect(xTicksOf(450, 950, 237)).toEqual([450, 600, 800, 950]);
  expect(xTicksOf(0.5, 10, 237)).toEqual([0.5, 5, 10]);
  // 1,000 would collide with 1,200 at 237 px wide and is dropped cleanly.
  expect(xTicksOf(150, 1200, 237)).toEqual([150, 500, 1200]);
  // Wider modal chart keeps full resolution including ends.
  const wide = xTicksOf(0.5, 10, 760);
  expect(wide[0]).toBe(0.5);
  expect(wide.at(-1)).toBe(10);
  expect(wide.length).toBeGreaterThanOrEqual(9);
});

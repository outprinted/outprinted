import * as THREE from "three";
import { expect, it } from "vitest";
import { whole } from "../spread";
import { drawnOn } from "./cut";
import { type Drawing, seenAt, widest } from "./seen";

/** Where a name's line ends on a piece the cut misses: on the piece as it is seen, not in the middle of its box and not where something is in front of it. */

const on = drawnOn({ axis: "y", offset: 0 });
const drawing = (of: number, g: THREE.BufferGeometry): Drawing => ({ of, points: g.toNonIndexed().getAttribute("position").array });
/** The front is y below nothing: what stays is behind it. */
const box = (of: number, [w, d, h]: [number, number, number], [x, y, z]: [number, number, number], turn = 0) => drawing(of, new THREE.BoxGeometry(w, d, h).rotateY(turn).translate(x, y, z));
const seen = (under: Drawing[], over: Drawing[], ...of: number[]) => whole(seenAt(under, over, on, new Set(of)));

it("ends on an angled piece, which the middle of its box is not on", () => {
  // Two bars as an L: the middle of the box round them is air.
  const l: Drawing = { of: 1, points: [...Array.from(box(1, [60, 4, 8], [0, 10, -26]).points), ...Array.from(box(1, [8, 4, 60], [-26, 10, 0]).points)] };
  const { at } = seen([box(0, [100, 4, 100], [0, 30, 0]), l], [], 1).get(1)!;
  expect(at[0] < -21 || at[2] < -21).toBe(true);
  // On its face to the eye.
  expect(at[1]).toBeCloseTo(8, 1);
});

it("keeps to what is seen of a piece behind another, and has none for one that is hidden", () => {
  const behind = box(1, [60, 4, 20], [0, 20, 0]);
  const before = box(2, [40, 4, 40], [-10, 10, 0]);
  expect(seen([behind, before], [], 1).get(1)!.at[0]).toBeGreaterThan(10);
  expect(seen([box(1, [10, 4, 10], [0, 20, 0]), before], [], 1).size).toBe(0);
});

it("finds a ghost over all that is behind it", () => {
  const { at } = seen([box(0, [100, 4, 100], [0, 5, 0])], [box(1, [10, 4, 40], [20, -10, 0])], 1).get(1)!;
  expect(at[0]).toBeCloseTo(20, -0.5);
  expect(at[1]).toBeCloseTo(-12, 1);
});

it("leaves out a place much narrower than the widest", () => {
  expect(widest([{ at: [0, 0, 0], wide: 2 }, { at: [1, 0, 0], wide: 10 }, { at: [2, 0, 0], wide: 5 }])).toEqual([[1, 0, 0], [2, 0, 0]]);
});

import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { hidesOf } from "./hides";
import { holding } from "./inside";
import { block, built, joined } from "./solids.testing";
import { whole } from "./spread";

/** Which of `solids` go to glass, those of them printed that can. */
function glassOf(solids: THREE.BufferGeometry[], printed = solids.map((_, i) => i)): number[] {
  const { geometry, bodies } = built(solids);
  return [...holding(whole(hidesOf(geometry.getAttribute("position").array, geometry.getIndex()!.array, bodies, solids.length)), new Set(printed))].sort();
}

const [floor, left, right, front, back, top] = [block(0, 0, 0, 100, 60, 3), block(0, 0, 0, 3, 60, 40), block(97, 0, 0, 3, 60, 40), block(0, 0, 0, 100, 3, 40), block(0, 57, 0, 100, 3, 40), block(0, 0, 40, 100, 60, 3)] as const;
const ball = (x: number, y: number, z: number, r = 8) => new THREE.SphereGeometry(r, 16, 12).translate(x, y, z);

describe("which pieces go to glass", () => {
  it("a housing round what is in it, not the pin that stands out of it nor a wheel beside it", () => {
    const housing = joined(floor, left, right, front, back, top);
    const pin = new THREE.CylinderGeometry(4, 4, 76).translate(50, 30, 20), wheel = new THREE.CylinderGeometry(15, 15, 12).translate(20, -8, 15);
    expect(glassOf([housing, ball(30, 30, 20), pin, wheel])).toEqual([0]);
  });

  it("not an open frame about a thing in plain sight, though its box holds all of it", () => {
    const post = (x: number, y: number) => block(x, y, 0, 4, 4, 60);
    const frame = joined(block(0, 0, 0, 80, 80, 3), post(0, 0), post(76, 0), post(0, 76), post(76, 76), block(0, 0, 57, 80, 4, 3), block(0, 76, 57, 80, 4, 3));
    const lid = block(200, 0, 0, 60, 60, 20), coin = ball(230, 30, 10, 5);
    expect(glassOf([frame, ball(40, 40, 25, 18), lid, coin])).toEqual([2]);
  });

  it("not a stand with a cup in it to half its height", () => {
    const stand = joined(floor, block(0, 0, 0, 3, 60, 20), block(97, 0, 0, 3, 60, 20), block(0, 0, 0, 100, 3, 20), block(0, 57, 0, 100, 3, 20));
    const cup = new THREE.CylinderGeometry(20, 20, 60).rotateX(Math.PI / 2).translate(50, 30, 34);
    const other = joined(floor, left, right, front, back, top).translate(200, 0, 0);
    expect(glassOf([stand, cup, other, ball(250, 30, 20)])).toEqual([2]);
  });

  it("every wall round one thing: the box and its lid, each of which hides a side of it", () => {
    expect(glassOf([joined(floor, left, right, front, back), top, ball(50, 30, 20)])).toEqual([0, 1]);
  });

  it("all the blocks a rod runs through, none of which hides more than its own stretch of it", () => {
    const blocks = [0, 50, 100, 150].map((x) => joined(block(x, 0, 0, 50, 30, 10), block(x, 0, 14, 50, 30, 10), block(x, 0, 10, 50, 13, 4), block(x, 17, 10, 50, 13, 4)));
    expect(glassOf([...blocks, block(0, 13.5, 10.5, 200, 3, 3)], [0, 1, 2, 3])).toEqual([0, 1, 2, 3]);
  });

  it("a cover with a bought part under it, which stays as it is", () => {
    const cover = joined(left, right, front, back, top), board = block(10, 8, 2, 80, 44, 3);
    expect(glassOf([cover, board], [0])).toEqual([0]);
  });

  it("all that is printed where nothing is hidden, plates on each other among them, and never what is bought", () => {
    const plates = [block(0, 0, 0, 50, 50, 4), block(0, 0, 4, 50, 50, 4), block(0, 0, 8, 50, 50, 4)];
    expect(glassOf(plates)).toEqual([0, 1, 2]);
    expect(glassOf(plates, [0, 2])).toEqual([0, 2]);
    expect(glassOf(plates, [])).toEqual([]);
  });
});

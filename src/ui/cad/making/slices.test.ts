import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { whole } from "../spread";
import { along, around, both, Cutter, Hatch, type Loop, without } from "./slices";

/** A 40 by 20 plate, 10 high, with a 10 by 10 hole through it at its middle, its corner at 0, 0. */
function plateWithHole(): THREE.BufferGeometry {
  const shape = new THREE.Shape().moveTo(0, 0).lineTo(40, 0).lineTo(40, 20).lineTo(0, 20).closePath() as THREE.Shape;
  shape.holes.push(new THREE.Path().moveTo(15, 5).lineTo(15, 15).lineTo(25, 15).lineTo(25, 5).closePath() as THREE.Path);
  return new THREE.ExtrudeGeometry(shape, { depth: 10, bevelEnabled: false });
}

/** The outlines of a mesh at a height, white where it has no color of its own. */
const cutAt = (geometry: THREE.BufferGeometry, z: number): Loop[] => whole(Cutter.of(geometry, [1, 1, 1])).loops(z, 0.02);

describe("a mesh cut at a height", () => {
  it("gives the outside and the hole, what is inside on the left of both", () => {
    const loops = cutAt(plateWithHole(), 5);
    expect(loops.map((l) => Math.round(l.area)).sort((a, b) => a - b)).toEqual([-100, 800]);
    // The sides' own diagonals leave no point behind.
    expect(loops.map((l) => l.points.length / 2)).toEqual([4, 4]);
  });

  it("takes each piece's color from the piece", () => {
    const [a, b] = [new THREE.BoxGeometry(4, 4, 4).translate(0, 0, 2), new THREE.BoxGeometry(4, 4, 4).translate(10, 0, 2)].map((g) => g.toNonIndexed());
    const both = new THREE.BufferGeometry();
    both.setAttribute("position", new THREE.Float32BufferAttribute([...a!.getAttribute("position").array, ...b!.getAttribute("position").array], 3));
    both.setAttribute("color", new THREE.Float32BufferAttribute(Array.from({ length: 72 }, (_, i) => (i < 36 ? [1, 0, 0] : [0, 0, 1])).flat(), 3));
    const seen = cutAt(both, 1).map((l) => ({ left: l.points[0]! < 5, color: l.color }));
    expect(seen.sort((p, q) => Number(q.left) - Number(p.left))).toEqual([{ left: true, color: [1, 0, 0] }, { left: false, color: [0, 0, 1] }]);
  });

  it("goes all round two walls that meet along one edge", () => {
    const [a, b] = [new THREE.BoxGeometry(4, 4, 4).translate(0, 0, 2), new THREE.BoxGeometry(4, 4, 4).translate(4, 4, 2)].map((g) => g.toNonIndexed());
    const touching = new THREE.BufferGeometry();
    touching.setAttribute("position", new THREE.Float32BufferAttribute([...a!.getAttribute("position").array, ...b!.getAttribute("position").array], 3));
    expect(cutAt(touching, 1).reduce((sum, l) => sum + l.area, 0)).toBeCloseTo(32);
  });

  it("leaves out a line that a gap in the mesh keeps open", () => {
    const open = new THREE.BoxGeometry(4, 4, 4).translate(0, 0, 2).toNonIndexed();
    open.setAttribute("position", new THREE.Float32BufferAttribute(open.getAttribute("position").array.slice(9), 3));
    expect(cutAt(open, 1)).toEqual([]);
  });
});

describe("a walk round outlines", () => {
  const loops = cutAt(plateWithHole(), 5);

  it("is as long as they are", () => {
    expect(loops.map(around).reduce((a, b) => a + b)).toBeCloseTo(120 + 40);
  });

  it("goes on from one to the next, and stops at the end", () => {
    const [first, second] = loops as [(typeof loops)[0], (typeof loops)[0]];
    const start = (l: (typeof loops)[0]) => [l.points[0], l.points[1]];
    expect(along(loops, 0)).toEqual(start(first));
    expect(along(loops, around(first) + 1e-9).map((v) => Math.round(v * 1e6) / 1e6)).toEqual(start(second));
    expect(along(loops, 1e6)).toEqual(start(second));
  });
});

describe("lines across what is filled", () => {
  it("stop at the hole and go on past it", () => {
    const loops = cutAt(plateWithHole(), 5);
    const hatch = new Hatch(loops, 0, 2);
    const ends = (line: number) => hatch.spans(line).map(({ a, b }) => [Math.round(a), Math.round(b)]);
    expect(ends(1)).toEqual([[0, 40]]);
    expect(ends(5)).toEqual([[0, 15], [25, 40]]);
    expect(hatch.point(5, 7).map(Math.round)).toEqual([7, 10]);
  });

  it("are kept or cut by what is over and under them", () => {
    const span = (a: number, b: number) => ({ a, b, loop: 0 });
    expect(both([span(0, 10), span(20, 30)], [span(5, 25)])).toEqual([span(5, 10), span(20, 25)]);
    expect(without([span(0, 10), span(20, 30)], [span(2, 4), span(8, 22)])).toEqual([span(0, 2), span(4, 8), span(22, 30)]);
  });
});

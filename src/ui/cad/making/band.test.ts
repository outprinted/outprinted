import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { Band } from "./band";

/** A square strap 2 mm thick round a block 40 wide and 20 high, 10 long, its middle 5 over the ground; its sides drawn with no more points than their corners. */
function strap(): THREE.BufferGeometry {
  const shape = new THREE.Shape([[-22, -12], [22, -12], [22, 12], [-22, 12]].map(([x, y]) => new THREE.Vector2(x, y)));
  shape.holes.push(new THREE.Path([[-20, -10], [-20, 10], [20, 10], [20, -10]].map(([x, y]) => new THREE.Vector2(x, y))));
  // Along y, its opening seen from the front.
  const made = new THREE.ExtrudeGeometry(shape, { depth: 10, bevelEnabled: false }).rotateX(Math.PI / 2).translate(0, 5, 5);
  return made.setIndex(Array.from({ length: made.getAttribute("position").count }, (_, i) => i));
}

const points = (of: THREE.BufferGeometry) => {
  const at = of.getAttribute("position");
  return Array.from({ length: at.count }, (_, i) => [at.getX(i), at.getY(i), at.getZ(i)] as const);
};

describe("a strap opened to go round what it holds", () => {
  const band = new Band(strap(), { at: [0, 0, 5], along: [0, 1, 0] }, [0, 0, 30]);

  it("is as it was drawn once closed", () => {
    band.open(0.5);
    band.open(0);
    const box = new THREE.Box3().setFromBufferAttribute(band.geometry.getAttribute("position") as THREE.BufferAttribute);
    expect(box.min.toArray().map((v) => +v.toFixed(3))).toEqual([-22, -5, -7]);
    expect(box.max.toArray().map((v) => +v.toFixed(3))).toEqual([22, 5, 17]);
    expect(band.long).toBeCloseTo(2 * (44 + 24), 3);
  });

  it("lets what it holds through its mouth, the side it came by still on that", () => {
    band.open(0.5);
    const of = points(band.geometry);
    // Nothing of it is over the block's own width under the block's top, so it comes straight down over it.
    for (const [x, , z] of of) if (z < 14) expect(Math.abs(x)).toBeGreaterThan(20);
    expect(Math.max(...of.map((p) => p[2]))).toBeCloseTo(17, 3);
  });

  it("neither stretches nor shrinks as it opens", () => {
    band.open(1);
    const of = points(band.geometry);
    expect(Math.max(...of.map((p) => p[0])) - Math.min(...of.map((p) => p[0]))).toBeCloseTo(band.long, 1);
    expect(Math.max(...of.map((p) => p[2])) - Math.min(...of.map((p) => p[2]))).toBeLessThan(6);
  });
});

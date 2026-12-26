import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { apart, type Length, lengthsOf } from "./apart";
import type { V3 } from "./measure";
import { block, built, joined } from "./solids.testing";

const MAP = { rest: 0, max: 100 };

function lengths(solids: THREE.BufferGeometry[]): Array<Length | null> {
  const { geometry, bodies } = built(solids);
  return lengthsOf(geometry.getAttribute("position").array, geometry.getIndex()!.array, bodies, solids.length);
}

/** A frame, a bed on it and the pin through both that the bed turns on, 70 mm long, as they stand. */
const hinge = () => [block(0, 0, 0, 100, 60, 40), block(0, 5, 20, 90, 50, 50), new THREE.CylinderGeometry(4, 4, 70, 24).translate(14, 30, 32)];
/** The same standing askew to all three axes. */
const ASKEW = new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(0.5, 0.7, 0.4));
const askew = (v: V3): V3 => new THREE.Vector3(...v).applyMatrix4(ASKEW).toArray();
const flat = (v: V3): V3 => new THREE.Vector3(...v).applyMatrix4(ASKEW.clone().invert()).toArray();

describe("an assembly coming apart", () => {
  const vectors: V3[] = [
    [0, 0, 0],
    [0, 0, 0.75],
    [0, -0.95, 0],
  ];

  it.each([
    ["square to the part's axes", hinge(), vectors, (v: V3) => v],
    ["askew", hinge().map((g) => g.applyMatrix4(ASKEW)), vectors.map(askew), flat],
  ])("has the pin out of what it holds before that has moved the width of the pin's hole, %s", (_, solids, ways, back) => {
    const all = lengths(solids);
    const at = (value: number) => apart(MAP, ways, () => all, value)?.map(back) ?? vectors.map((): V3 => [0, 0, 0]);
    for (let v = 0; v <= 100; v++) {
      const [, bed, pin] = at(v);
      // Of the pin's 70 mm, 5 stand out of each side: 60 to go before it is clear of the bed.
      if (-pin![1] < 60) expect(bed![2], `at ${v}`).toBeLessThan(1);
      if (v) {
        expect(bed![2]).toBeGreaterThanOrEqual(at(v - 1)[1]![2] - 1e-6);
        expect(-pin![1]).toBeGreaterThanOrEqual(-at(v - 1)[2]![1] - 1e-6);
      }
    }
    const [, bed, pin] = at(100);
    [0, 0, 75].forEach((c, i) => expect(bed![i]).toBeCloseTo(c, 3));
    [0, -95, 0].forEach((c, i) => expect(pin![i]).toBeCloseTo(c, 3));
  });

  it("slides a pin out of a piece that itself moves, and has it go along with that piece after", () => {
    const along: V3[] = [
      [0, 0, 0],
      [0, 0, 0.75],
      [0, -1, 0.75],
    ];
    const all = lengths(hinge());
    for (const v of [10, 30, 50, 80]) {
      const [, bed, pin] = apart(MAP, along, () => all, v)!;
      expect(pin![2]).toBeCloseTo(bed![2], 4);
    }
  });

  it.each([
    ["square to the part's axes", new THREE.Matrix4()],
    ["askew", ASKEW],
  ])("has an arm wait for the pin across it, though it is as long and most of it is in its fork, %s", (_, stands) => {
    const fork = joined(block(-30, -22, -20, 60, 14, 40), block(-30, 8, -20, 60, 14, 40), block(-30, -22, -20, 6, 44, 40));
    const all = lengths([fork, block(-20, -7.7, -8, 80, 15.4, 16), new THREE.CylinderGeometry(4, 4, 56, 24)].map((g) => g.applyMatrix4(stands)));
    const ways = ([[0, 0, 0], [0.7, 0, 0], [0, -0.9, 0]] as V3[]).map((v) => new THREE.Vector3(...v).applyMatrix4(stands).toArray() as V3);
    for (let v = 1; v <= 100; v++) {
      const [, arm, pin] = apart(MAP, ways, () => all, v)!.map((m) => Math.hypot(...m));
      if (pin! < 50) expect(arm, `at ${v}`).toBeLessThan(1.5);
    }
  });

  it("has a barrel not overtake the shroud on its end, which goes the same way and farther", () => {
    const tube = (r: number, long: number, at: number) => new THREE.LatheGeometry([[r, 0], [r + 3, 0], [r + 3, long], [r, long], [r, 0]].map(([x, y]) => new THREE.Vector2(x, y)), 24).translate(0, at, 0);
    // A sleeve that stays, the barrel most of which is in it, and the shroud on the barrel's other end.
    const all = lengths([tube(10.2, 70, 0), tube(7, 100, 0), tube(10.2, 30, 70)]);
    for (let v = 1; v <= 100; v++) {
      const [, barrel, shroud] = apart(MAP, [[0, 0, 0], [0, 1, 0], [0, 1.4, 0]], () => all, v)!;
      expect(shroud![1], `at ${v}`).toBeGreaterThanOrEqual(barrel![1]);
    }
  });

  it("moves all at once, as far as the slider says, where nothing slides out of another", () => {
    const lid = lengths([block(0, 0, 0, 40, 30, 20), block(0, 0, 20, 40, 30, 3)]);
    expect(apart(MAP, [[0, 0, 0], [0, 0, 0.5]], () => lid, 50)).toEqual([[0, 0, 0], [0, 0, 25]]);
    expect(apart(MAP, [[0, 0, 0], [0, 0, 0.5]], () => lid, 0)).toBeNull();
    // A bar lifted off sideways out of a channel is no pin: nothing goes first.
    const bar = lengths([block(0, 0, 0, 100, 30, 20), block(5, 10, 5, 90, 10, 10)]);
    expect(apart(MAP, [[0, 0, 0], [0, 0, 0.5]], () => bar, 50)![1]![2]).toBeCloseTo(25, 6);
  });
});

describe("a piece's own length", () => {
  const turned = (g: THREE.BufferGeometry) => g.applyMatrix4(ASKEW);
  const far = (l: Length, i: 0 | 1) => l.reach[i].to - l.reach[i].from;
  const along = (l: Length | null, axis: V3) => Math.abs(l!.reach[0].axis.reduce((sum, a, i) => sum + a * askew(axis)[i]!, 0));

  it("runs the way its sides do, though a handle on one side of its end pulls its bulk aslant", () => {
    const pin = turned(joined(new THREE.CylinderGeometry(3, 3, 60, 24), block(0, 27, -3, 25, 6, 6)));
    const [l] = lengths([pin]);
    expect(along(l!, [0, 1, 0])).toBeGreaterThan(0.99999);
    expect(far(l!, 0)).toBeCloseTo(63, 3);
  });

  it("is a screw's with its head, and nothing to speak of in a wheel", () => {
    const screw = turned(joined(new THREE.CylinderGeometry(1.5, 1.5, 20, 16), new THREE.CylinderGeometry(3, 3, 3, 6).translate(0, 11.5, 0)));
    const [l, wheel] = lengths([screw, turned(new THREE.CylinderGeometry(15, 15, 12, 48))]);
    expect(along(l!, [0, 1, 0])).toBeGreaterThan(0.99999);
    expect(far(l!, 0) / far(l!, 1)).toBeGreaterThan(3);
    expect(far(wheel!, 0) / far(wheel!, 1)).toBeLessThan(1.1);
  });
});

import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { compose, moved } from "../../../cad/moves";
import type { Studies } from "../../../cad/study/types";
import type { BuildMesh } from "../mesh";
import { whole } from "../spread";
import { posed } from "./posed";

/** The part in the state a study is of: what its motions move stands there, its faces turned with it, the rest and the build's own mesh as they were; and it comes there from rest by the motion itself. */

/** Two bars along x, 10 long, one over the other: a frame and the lever that turns on it. */
function mesh(): BuildMesh {
  const shapes = [new THREE.BoxGeometry(10, 2, 2), new THREE.BoxGeometry(10, 2, 2).translate(5, 0, 3)];
  const geometry = new THREE.BufferGeometry();
  for (const name of ["position", "normal"]) geometry.setAttribute(name, new THREE.Float32BufferAttribute(shapes.flatMap((s) => [...s.getAttribute(name).array]), 3));
  geometry.setIndex(shapes.flatMap((s, i) => Array.from(s.getIndex()!.array, (v) => v + 24 * i)));
  const groups = shapes.map((_, body) => ({ body, faceId: "", start: 36 * body, count: 36, kind: "other" as const, area: 0, center: [0, 0, 0] as [number, number, number] }));
  return { geometry, groups, edges: { lines: new Uint32Array(), starts: new Uint32Array(1), closed: new Uint8Array(), hidden: new Uint8Array() } as unknown as BuildMesh["edges"] };
}

/** About y, `a` degrees. */
const turn = (a: number) => {
  const [c, s] = [Math.cos((a * Math.PI) / 180), Math.sin((a * Math.PI) / 180)];
  return [c, 0, s, 0, 0, 1, 0, 0, -s, 0, c, 0];
};
const lever: Studies["motions"] = [{ name: "pull", from: 0, to: 100, about: "", loops: false, moments: [0, 30, 60, 90].map((a) => [null, a ? turn(a) : null]) }];
const boxOf = (m: BuildMesh, body: number) => {
  const at = m.geometry.getAttribute("position").array;
  const box = new THREE.Box3().setFromArray(at.slice(72 * body, 72 * (body + 1)));
  return [...box.min.toArray(), ...box.max.toArray()].map((v) => +v.toFixed(3) + 0);
};

describe("a part in the state it is studied in", () => {
  it("has what the motion moves there, and nothing else moved", () => {
    const built = mesh();
    const { mesh: stands } = whole(posed(built, { motions: { pull: 100 } }, lever));
    expect(boxOf(stands, 0)).toEqual(boxOf(built, 0));
    // Turned a quarter about y, what was along x is along z.
    expect(boxOf(built, 1)).toEqual([0, -1, 2, 10, 1, 4]);
    expect(boxOf(stands, 1)).toEqual([2, -1, -10, 4, 1, 0]);
    const normal = stands.geometry.getAttribute("normal").array.slice(72, 75);
    expect([...normal].map((v) => +v.toFixed(3) + 0)).toEqual([0, 0, -1]);
  });

  it("comes there along the motion, from where it is built", () => {
    const { coming } = whole(posed(mesh(), { motions: { pull: 100 } }, lever));
    const tip = moved(turn(90), [10, 0, 3]);
    const at = (share: number) => moved(coming!(share)[1]!, tip);
    expect(coming!(0.5)[0]).toBeUndefined();
    [at(0), at(0.5), at(1)].forEach((p, i) => p.forEach((v, c) => expect(v).toBeCloseTo(moved(turn(45 * i), [10, 0, 3])[c]!, 6)));
    expect(compose(coming!(1)[1]!, turn(20))).toEqual(turn(20).map((v) => expect.closeTo(v, 9)));
  });

  it("is the build's own mesh where the study is of it at rest", () => {
    const built = mesh();
    expect(whole(posed(built, {}, lever))).toEqual({ mesh: built });
    expect(whole(posed(built, { motions: { gone: 5 } }, lever)).mesh).toBe(built);
  });
});

import * as THREE from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cut, Kit, rounded } from "./kit";
import { mug, THINGS } from "./things";

/** What is written on the block called `id`, side by side. */
const written = (id: string): string => {
  const letters: string[] = [];
  const pen = new Proxy({}, { get: (_, does) => (does === "fillText" ? (letter: string) => letters.push(letter) : () => {}), set: () => true });
  vi.stubGlobal("document", { createElement: () => ({ getContext: () => pen }) });
  THINGS.block(new Kit(), [20, 20, 20], "#c8363a", id);
  return letters.join("");
};
afterEach(() => vi.unstubAllGlobals());

describe("what the places are made of", () => {
  it("rounds what it cuts without a facet, and leaves its faces flat and its sharp corners sharp", () => {
    const slab = cut(rounded(80, 50, 12), 10, 2);
    const [at, normal] = [slab.getAttribute("position"), slab.getAttribute("normal")];
    let flat = 0;
    for (let i = 0; i < at.count; i++) {
      const [p, n] = [new THREE.Vector3().fromBufferAttribute(at, i), new THREE.Vector3().fromBufferAttribute(normal, i)];
      expect(n.length()).toBeCloseTo(1, 4);
      if (p.z > 9.99 && n.z > 0.9999) flat++;
      // A point on a round corner is lit by where it is on that, not by which strip it is in.
      const [dx, dy] = [Math.abs(p.x) - 28, Math.abs(p.y) - 13];
      if (dx > 0.5 && dy > 0.5 && Math.abs(Math.hypot(dx, dy) - 12) < 0.01) {
        const out = new THREE.Vector2(dx * Math.sign(p.x), dy * Math.sign(p.y)).normalize();
        expect(new THREE.Vector2(n.x, n.y).normalize().dot(out)).toBeGreaterThan(0.9998);
      }
    }
    expect(flat).toBeGreaterThan(60);
    const square = cut(new THREE.Shape().moveTo(0, 0).lineTo(20, 0).lineTo(20, 20).lineTo(0, 20), 10, 0);
    for (let i = 0; i < square.getAttribute("normal").count; i++) {
      const n = new THREE.Vector3().fromBufferAttribute(square.getAttribute("normal"), i);
      expect(Math.max(Math.abs(n.x), Math.abs(n.y), Math.abs(n.z))).toBeCloseTo(1, 4);
    }
  });

  it("puts another letter on the front of each block of a heap", () => {
    for (const name of ["block", "prop", "brick"]) {
      const heap = Array.from({ length: 12 }, (_, i) => written(`${name}_${i + 1}`));
      for (const side of [0, 1, 2]) expect(new Set(heap.slice(0, 9).map((l) => l[side])).size).toBe(9);
      for (const l of heap) expect(l).toMatch(/^[A-Z]{3}$/);
    }
  });

  it("ends a mug's handle in its wall, and not inside of it", () => {
    for (const [r, h] of [[41, 47.5], [30, 40]] as const) {
      const kit = new Kit();
      mug(kit, [r, h], "#2f6ea5");
      let nearest = Infinity;
      for (const { geometry } of kit.build().children as THREE.Mesh[]) {
        const at = geometry.getAttribute("position");
        // Above the round of the floor within.
        for (let i = 0; i < at.count; i++) if (at.getZ(i) > -h + 24) nearest = Math.min(nearest, Math.hypot(at.getX(i), at.getY(i)));
      }
      expect(nearest).toBeCloseTo(r - Math.min(3.4, r * 0.09), 1);
    }
  });
});

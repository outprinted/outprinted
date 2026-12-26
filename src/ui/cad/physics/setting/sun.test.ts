import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { Sun } from "./sun";

const made = (turn = 0, at: [number, number, number] = [0, 0, 0]) => new Sun({ from: [-0.6, -0.6, 1.2], color: "#ffffff", strength: 1 }, at, turn);
const box = (x: number, y: number, z: number, half = 20) => new THREE.Box3(new THREE.Vector3(x - half, y - half, z - half), new THREE.Vector3(x + half, y + half, z + half));

/** Where a point of the scene lies on the picture the shadows are drawn from, -1 to 1 each way, as three.js itself puts it there. */
function onPicture(sun: Sun, [x, y, z]: [number, number, number]): number[] {
  const light = sun.object.children[0] as THREE.DirectionalLight;
  sun.object.updateMatrixWorld(true);
  light.shadow.updateMatrices(light);
  const v = new THREE.Vector3(x, y, z).applyMatrix4(light.shadow.camera.matrixWorldInverse).applyMatrix4(light.shadow.camera.projectionMatrix);
  return v.toArray();
}
const drawn = (sun: Sun, at: [number, number, number]) => onPicture(sun, at).every((v) => v >= -1 && v <= 1);

describe("what throws a shadow", () => {
  it("is everything it was told of, wherever its place is and whichever way that is turned", () => {
    for (const [turn, at] of [[0, [0, 0, 0]], [90, [400, -300, 50]], [-137, [0, 900, 0]]] as const) {
      const sun = made(turn, [...at]);
      sun.cover(box(at[0], at[1], at[2]));
      sun.coverShape(new THREE.BoxGeometry(10, 10, 700), new THREE.Matrix4().makeTranslation(at[0] + 900, at[1] - 500, at[2]));
      for (const x of [-1, 1]) for (const z of [-1, 1]) {
        expect(drawn(sun, [at[0] + 20 * x, at[1], at[2] + 20 * z]), `${turn}`).toBe(true);
        expect(drawn(sun, [at[0] + 900 + 5 * x, at[1] - 500, at[2] + 350 * z]), `${turn}`).toBe(true);
      }
      // The floor a good way under and behind it still takes its shadow.
      expect(onPicture(sun, [at[0] + 300, at[1] + 300, at[2] - 1200])[2]).toBeLessThan(1);
    }
  });

  it("goes on being what a part that is sent off has left behind, till that is put back", () => {
    const sun = made();
    sun.cover(box(0, 0, 0, 200));
    sun.settle();
    const near = sun.holds.clone();
    for (let x = 0; x <= 3000; x += 40) sun.cover(box(x, 0, 0));
    expect(drawn(sun, [-190, 190, 0])).toBe(true);
    expect(drawn(sun, [3000, 0, 0])).toBe(true);
    sun.home();
    expect(sun.holds.equals(near)).toBe(true);
    expect(drawn(sun, [3000, 0, 0])).toBe(false);
  });

  it("is drawn anew only now and then as that goes", () => {
    const sun = made();
    sun.cover(box(0, 0, 0, 200));
    let [was, times] = [sun.holds.clone(), 0];
    for (let x = 0; x <= 3000; x += 10) {
      sun.cover(box(x, 0, 0));
      if (!was.equals(sun.holds)) times++;
      was = sun.holds.clone();
    }
    expect(times).toBeGreaterThan(3);
    expect(times).toBeLessThan(20);
  });

  it("has points as fine one way as the other, or a shadow's edge would be wider one way", () => {
    const sun = made();
    sun.cover(new THREE.Box3(new THREE.Vector3(-1300, -100, 0), new THREE.Vector3(1300, 100, 400)));
    const { shadow } = sun.object.children[0] as THREE.DirectionalLight;
    const { left, right, top, bottom } = shadow.camera;
    expect((right - left) / shadow.mapSize.x).toBeCloseTo((top - bottom) / shadow.mapSize.y, 2);
    expect(Math.max(shadow.mapSize.x, shadow.mapSize.y)).toBeLessThanOrEqual(4096);
  });

  it("is never striped by its own shadow, however flat the light falls on it", () => {
    for (const half of [20, 300, 3000]) {
      const sun = made();
      sun.cover(box(0, 0, 0, half));
      const { shadow } = sun.object.children[0] as THREE.DirectionalLight;
      const point = (shadow.camera.right - shadow.camera.left) / shadow.mapSize.x;
      // three.js reads five places on a disk of `radius` points, each between the four points round it.
      const aside = point * (shadow.radius * Math.sqrt(4.5 / 5) + Math.SQRT2);
      const depth = shadow.camera.far - shadow.camera.near;
      for (let lean = 0; lean < 89; lean++) {
        const a = (lean * Math.PI) / 180;
        // How much nearer the light the surface is there, against how far in front of itself it is looked up.
        expect(aside * Math.tan(a), `${half} mm, ${lean} degrees`).toBeLessThanOrEqual(shadow.normalBias / Math.cos(a) - shadow.bias * depth);
      }
    }
  });
});

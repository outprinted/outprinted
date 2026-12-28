import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { whole } from "../spread";
import { layBeads } from "./beads";
import { PRINTED, Printing, PURGED } from "./printing";
import type { PlateLoad } from "./workshop";

/** Two pieces on one plate, a red one 12 high and a blue one 6 high. */
function plate(): PlateLoad {
  const pieces = [
    { shape: new THREE.CylinderGeometry(10, 10, 12, 48).rotateX(Math.PI / 2).translate(30, 40, 6), color: [1, 0, 0] },
    { shape: new THREE.BoxGeometry(20, 20, 6).translate(80, 40, 3), color: [0, 0, 1] },
  ];
  const parts = pieces.map(({ shape, color }) => ({ at: [...shape.toNonIndexed().getAttribute("position").array], color }));
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(parts.flatMap((p) => p.at), 3));
  geometry.setAttribute("color", new THREE.Float32BufferAttribute(parts.flatMap((p) => Array.from({ length: p.at.length / 3 }, () => p.color).flat()), 3));
  return { geometry, bed: [120, 120], layerMm: 0.2, color: "#ffffff" };
}

describe("a print's beads", () => {
  const load = plate();
  const print = whole(layBeads(load));
  const at = print.geometry.getAttribute("position");

  it("come layer after layer, all of them once", () => {
    let next = 0;
    print.layers.forEach(({ from, to }, k) => {
      expect(from).toBe(next);
      expect(to).toBeGreaterThan(from);
      next = to;
      for (let i = from; i < to; i++) {
        const z = at.getZ(print.geometry.index!.getX(i));
        expect(z).toBeGreaterThan(k * print.high - 1e-3);
        expect(z).toBeLessThan((k + 1) * print.high + 1e-3);
      }
    });
    expect(next).toBe(print.geometry.index!.count);
    expect(print.layers.length * print.high).toBeCloseTo(12);
  });

  it("are whole where an outline goes out and comes back along one line, as at a seam between two colors", () => {
    // 5 across to 3 up: the two directions, multiplied out, come to a hair under -1.
    const outline = [[0, 0], [40, 0], [40, 20], [15, 20], [25, 26], [16.25, 20.75], [0, 20]] as const;
    const walls = outline.flatMap(([x0, y0], i) => {
      const [x1, y1] = outline[(i + 1) % outline.length]!;
      return [x0, y0, 0, x1, y1, 0, x1, y1, 4, x0, y0, 0, x1, y1, 4, x0, y0, 4];
    });
    const geometry = new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute(walls, 3));
    const { geometry: beads } = whole(layBeads({ geometry, bed: [120, 120], layerMm: 0.2, color: "#ffffff" }));
    const spots = beads.getAttribute("position").array;
    expect(spots.length).toBeGreaterThan(0);
    expect([...spots].findIndex(Number.isNaN)).toBe(-1);
  });

  it("stay within their pieces, in their colors", () => {
    const color = print.geometry.getAttribute("color");
    for (let i = 0; i < at.count; i++) {
      const [x, y] = [at.getX(i), at.getY(i)];
      const red = x < 55;
      expect(red ? Math.hypot(x - 30, y - 40) : Math.max(Math.abs(x - 80), Math.abs(y - 40))).toBeLessThan(10.05);
      expect([color.getX(i), color.getY(i), color.getZ(i)]).toEqual(red ? [1, 0, 0] : [0, 0, 1]);
    }
  });

  it("follow the outlines, then fill them", () => {
    const outlines = print.first.filter((s) => s.far <= print.outlined + 1e-6);
    expect(print.outlined).toBeCloseTo(print.layers[0]!.long, 3);
    expect(outlines.length).toBeLessThan(print.first.length);
  });
});

describe("a print at a moment of it", () => {
  /** All that is seen of it: how much is down of each part that shows, and where. */
  const shown = (printing: Printing, p: number) => {
    const high = printing.pose(p);
    const drawn = printing.object.children.map((mesh) => {
      if (!mesh.visible) return null;
      const { drawRange } = (mesh as THREE.Mesh).geometry;
      return [drawRange.start, drawRange.count, ...mesh.position.toArray(), ...mesh.scale.toArray()];
    });
    return { high, drawn, nozzle: printing.nozzle(p) };
  };
  const moments = [0, PURGED, 0.1, 0.2, 0.27, 0.5, 0.73, PRINTED, 1];

  it("is the same however one comes to it", () => {
    const printing = new Printing(whole(layBeads(plate())));
    const forward = moments.map((p) => shown(printing, p));
    const back = [...moments].reverse().map((p) => shown(printing, p)).reverse();
    expect(back).toEqual(forward);
  });

  it("starts with nothing and ends with all of it, only ever rising", () => {
    const printing = new Printing(whole(layBeads(plate())));
    const down = (p: number) => {
      printing.pose(p);
      return printing.object.children.slice(0, 2).reduce((n, mesh) => n + (mesh as THREE.Mesh).geometry.drawRange.count, 0);
    };
    const all = Array.from({ length: 101 }, (_, i) => down(i / 100));
    expect(all[0]).toBe(0);
    expect(all.at(-1)).toBe((printing.object.children[0] as THREE.Mesh).geometry.index!.count);
    expect(all).toEqual([...all].sort((a, b) => a - b));
    expect(printing.pose(1)).toBeCloseTo(printing.tall);
  });

  it("has the nozzle on the layer that goes down, and never over a piece that is done", () => {
    const print = whole(layBeads(plate())), printing = new Printing(print);
    for (let p = PURGED; p <= PRINTED; p += 0.003) {
      const high = printing.pose(p), [down, now] = printing.object.children.map((mesh) => (mesh as THREE.Mesh).geometry.drawRange);
      const laid = print.layers.filter(({ to }) => to <= down!.start + down!.count).length;
      if (now!.count) expect(now!.start).toBe(print.layers[laid]!.from);
      expect(high).toBeGreaterThan(laid * print.high - 1e-6);
      expect(high).toBeLessThan((laid + 1) * print.high + 1e-6);
      if (high > 6 + 3 * print.high) expect(printing.nozzle(p)[0], `at ${high.toFixed(1)} mm`).toBeLessThan(40.1);
    }
  });

  it("has the nozzle over what is printed", () => {
    const printing = new Printing(whole(layBeads(plate())));
    for (let p = PURGED; p <= PRINTED; p += 0.005) {
      const [x, y] = printing.nozzle(p);
      expect(x).toBeGreaterThan(19.9);
      expect(x).toBeLessThan(90.1);
      expect(y).toBeGreaterThan(29.9);
      expect(y).toBeLessThan(50.1);
    }
  });
});

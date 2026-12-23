import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { readMesh } from "../../cad/mesh/meshbin";
import { cadJob } from "../../cad/jobs.testing";
import { featureLines, reading, type Pick } from "./measure";

/** A three.js shape as the page gets it: meshed on the server, its feature lines chained there, sent as the page is sent a mesh, each chain made an edge here. */
async function edgesOf(shape: THREE.BufferGeometry) {
  const tris = shape.toNonIndexed().getAttribute("position").array as Float32Array;
  const m = readMesh(await cadJob("meshBytes", { tris, count: tris.length / 9, colors: new Array(tris.length / 9).fill(null) })).mesh;
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(m.positions, 3));
  const lines = featureLines(geometry, m.edges);
  return Array.from({ length: m.edges.closed.length }, (_, i) => lines.edge(i));
}

const box = await edgesOf(new THREE.BoxGeometry(80, 40, 10));
const cyl = await edgesOf(new THREE.CylinderGeometry(20, 20, 50, 96, 1, false));
const lengths = (edges: typeof box) => edges.map((e) => Math.round(e.length)).sort((a, b) => a - b);

describe("edge chaining", () => {
  it("makes twelve lines of a box, with the three lengths", () => {
    expect(box).toHaveLength(12);
    expect(box.every((e) => e.kind === "line")).toBe(true);
    expect(lengths(box)).toEqual([10, 10, 10, 10, 40, 40, 40, 40, 80, 80, 80, 80]);
  });
  it("chains a side cut into pieces into one line, and stops at the corners", async () => {
    const cut = await edgesOf(new THREE.BoxGeometry(80, 40, 10, 4, 3, 2));
    expect(cut.every((e) => e.kind === "line")).toBe(true);
    expect(lengths(cut)).toEqual(lengths(box));
  });
  it("makes two rim circles of a cylinder; the smooth side draws no lines", () => {
    expect(cyl).toHaveLength(2);
    for (const e of cyl) {
      expect(e.kind).toBe("circle");
      expect(e.radius).toBeCloseTo(20, 1);
    }
  });
});

describe("readings", () => {
  const e80 = box.filter((e) => Math.round(e.length) === 80);
  it("point to point", () => {
    const pts: Pick[] = [{ kind: "point", at: [0, 0, 0] }, { kind: "point", at: [3, 4, 0] }];
    expect(reading(pts)!.title).toBe("distance 5 mm");
  });
  it("parallel edges: their spacing", () => {
    const other = e80.find((e) => Math.abs(e.points[0][1] - e80[0].points[0][1]) > 1 && Math.abs(e.points[0][2] - e80[0].points[0][2]) < 1e-6)!;
    expect(reading([{ kind: "edge", edge: e80[0], index: 0 }, { kind: "edge", edge: other, index: 1 }])!.title).toBe("parallel · 40 mm apart");
  });
  it("meeting edges: angle and zero gap", () => {
    const e40 = box.find((e) => Math.round(e.length) === 40 && e.points.some((p) => Math.abs(p[0] - e80[0].points[0][0]) < 1e-6 && Math.abs(p[2] - e80[0].points[0][2]) < 1e-6))!;
    const perp = reading([{ kind: "edge", edge: e80[0], index: 0 }, { kind: "edge", edge: e40, index: 2 }])!;
    expect(perp.title).toMatch(/^angle 90°/);
    expect(perp.title).toMatch(/gap 0 mm$/);
  });
  it("two circles: center distance", () => {
    expect(reading([{ kind: "edge", edge: cyl[0], index: 0 }, { kind: "edge", edge: cyl[1], index: 1 }])!.title).toBe("centers 50 mm apart");
  });
  it("point to circle", () => {
    expect(reading([{ kind: "point", at: [0, 25, 0] }, { kind: "edge", edge: cyl[0], index: 0 }])!.title).toBe("point to edge 20 mm");
  });
  it("a point on a face the build knows exactly: a hole's diameter, a fillet's radius", () => {
    const hole: Pick = { kind: "point", at: [12.5, 0, 1], surface: { kind: "cylinder", radius: 2.5, axis: [0, 0, 1], at: [10, 0, -5] } };
    const fillet: Pick = { kind: "point", at: [0, 0, 3], surface: { kind: "torus", major: 3, minor: 0.5, axis: [0, 0, 1], center: [10, 0, 2.5] } };
    expect([reading([hole])!.title, reading([fillet])!.title]).toEqual(["Ø 5 mm · radius 2.5 mm", "radius 0.5 mm"]);
  });
});

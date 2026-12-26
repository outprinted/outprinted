import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import type { DeclaredStudy, Studies } from "../../../cad/study/types";
import type { BuildMesh } from "../mesh";
import { whole } from "../spread";
import { bestCut, boxesOf, cutSolid, drawnOn, middlesOf, type Solids } from "./cut";
import { CutScene } from "./cutScene";
import { areaOf, facesOf, inside, outlines, type Point } from "./outline";

globalThis.devicePixelRatio ??= 1;

const cutNow = (...of: Parameters<typeof cutSolid>) => whole(cutSolid(...of));

/**
 * A part cut open: the cut face of a shape has the area its section has, a
 * tube's with its hole, where the plane goes through the mesh's own points
 * as much as where it goes between them; what is kept is on the far side of
 * the plane and closed by its cut; and the plane chosen crosses the most
 * pieces.
 */

/** Shapes as one mesh, a solid each. */
function solids(...shapes: THREE.BufferGeometry[]): Solids {
  const [positions, normals, index]: number[][] = [[], [], []];
  const runs = shapes.map((g) => {
    const [first, start] = [positions!.length / 3, index!.length];
    positions!.push(...g.getAttribute("position").array);
    normals!.push(...g.getAttribute("normal").array);
    index!.push(...Array.from(g.getIndex()!.array, (v) => v + first));
    return [{ start, count: index!.length - start }];
  });
  return { positions: Float32Array.from(positions!), normals: normals!, index: index!, runs };
}

/** A tube standing on z = 0 with 64 sides. */
function tube(inner: number, outer: number, height: number): THREE.BufferGeometry {
  const profile = [[inner, 0], [outer, 0], [outer, height], [inner, height], [inner, 0]].map(([x, y]) => new THREE.Vector2(x, y));
  return new THREE.LatheGeometry(profile, 64).rotateX(Math.PI / 2);
}

const face = (f: { outline: Point[]; holes: Point[][] }) => Math.abs(areaOf(f.outline)) - f.holes.reduce((sum, h) => sum + Math.abs(areaOf(h)), 0);
const filled = (f: { outline: Point[]; holes: Point[][]; triangles: number[][] }) => {
  const points = [...f.outline, ...f.holes.flat()];
  return f.triangles.reduce((sum, t) => sum + Math.abs(areaOf(t.map((i) => points[i]!))), 0);
};

describe("a cut", () => {
  it.each([["between its points", 1.3], ["through its points", 0]])("across a box %s is its section, filled", (_, at) => {
    const cut = cutNow(solids(new THREE.BoxGeometry(20, 10, 6, 2, 2, 2)), 0, drawnOn({ axis: "y", offset: at }));
    expect(cut.faces).toHaveLength(1);
    expect(face(cut.faces[0]!)).toBeCloseTo(120, 3);
    expect(filled(cut.faces[0]!)).toBeCloseTo(120, 3);
  });
  it("down the middle of a tube is its two walls, and across it a ring with its hole", () => {
    const mesh = solids(tube(8, 10, 30));
    const down = cutNow(mesh, 0, drawnOn({ axis: "y", offset: 0 }));
    expect(down.faces.map((f) => Math.round(face(f)))).toEqual([60, 60]);
    const across = cutNow(mesh, 0, drawnOn({ axis: "z", offset: 12 }));
    expect(across.faces.map((f) => f.holes.length)).toEqual([1]);
    // 64 sides of a circle hold sin(2π/64)·32/π of its area.
    expect(face(across.faces[0]!)).toBeCloseTo((100 - 64) * 32 * Math.sin((2 * Math.PI) / 64), 2);
    expect(filled(across.faces[0]!)).toBeCloseTo(face(across.faces[0]!), 6);
  });
  it("keeps what is behind the plane as it is looked at, and nothing before it", () => {
    for (const plane of [{ axis: "x", offset: 2 }, { axis: "y", offset: -1.5 }, { axis: "z", offset: 1 }] as const) {
      const on = drawnOn(plane);
      const { points } = cutNow(solids(new THREE.SphereGeometry(8, 24, 16)), 0, on);
      const behind = Array.from({ length: points.length / 3 }, (_, i) => on.behind(points[3 * i]!, points[3 * i + 1]!, points[3 * i + 2]!));
      expect(Math.min(...behind)).toBeGreaterThan(-1e-4);
      // The front is seen from the front, the left from the left, the top from above.
      expect(on.toward).toEqual({ x: [-1, 0, 0], y: [0, -1, 0], z: [0, 0, 1] }[plane.axis]);
    }
  });
  it("leaves whole what only touches the plane from behind, and takes what only touches it from before", () => {
    const box = (y: number) => solids(new THREE.BoxGeometry(4, 4, 4).translate(0, y, 0));
    const on = drawnOn({ axis: "y", offset: 0 });
    expect(cutNow(box(2), 0, on)).toMatchObject({ faces: [], went: false, stayed: true });
    expect(cutNow(box(2), 0, on).points).toHaveLength(12 * 9);
    expect(cutNow(box(-2), 0, on)).toMatchObject({ faces: [], points: [], stayed: false });
  });
});

it("nests outlines: a face in the hole of a face is one again", () => {
  const square = (half: number): Point[] => [[-half, -half], [half, -half], [half, half], [-half, half]];
  const faces = facesOf([square(2), square(10), square(6)]);
  expect(faces.map((f) => [face(f), filled(f)])).toEqual([[400 - 144, 400 - 144], [16, 16]]);
});

it("joins an outline's pieces in any order and either way round, and leaves out one that does not close", () => {
  const [a, b, c, d]: Point[] = [[0, 0], [4, 0], [4, 3], [0, 3]];
  const loops = outlines([[c!, d!], [a!, b!], [a!, d!], [c!, b!], [[9, 9], [10, 9]]]);
  expect(loops).toHaveLength(1);
  expect(Math.abs(areaOf(loops[0]!))).toBe(12);
});

it("finds a place inside a face for its name's line to end, off its hole", () => {
  const [ring] = cutNow(solids(tube(8, 10, 30)), 0, drawnOn({ axis: "z", offset: 12 })).faces;
  const [at] = middlesOf([ring!]);
  expect([inside(at!, ring!.outline), inside(at!, ring!.holes[0]!)]).toEqual([true, false]);
  // A tube cut down its middle has a place in either wall, and none in a sliver beside them.
  const walls = cutNow(solids(tube(8, 10, 30)), 0, drawnOn({ axis: "y", offset: 0 })).faces;
  const sliver = facesOf([[[40, 0], [40.1, 0], [40.1, 30], [40, 30]]]);
  expect(middlesOf([...sliver, ...walls]).map((at) => at.map((v) => Math.round(1000 * v) / 1000)).sort((a, b) => a[0]! - b[0]!)).toEqual([[-9, 15], [9, 15]]);
});

describe("the plane a study is cut on", () => {
  const at = (x: number, y: number, z: number) => new THREE.BoxGeometry(4, 4, 4).translate(x, y, z);
  const boxes = boxesOf(solids(at(20, -10, 5), at(20, 0, 10), at(20, 10, -9), at(0, 0, 0)));
  const input = { label: "", unit: "", start: 0 };
  const about = (...solidsNamed: number[]) => ({ input, values: [{ key: "v1", label: "", unit: "", values: [], solids: solidsNamed }] });
  it("is the study's own where it says one", () => {
    expect(bestCut({ ...about(0), section: { axis: "z", at: 3 } }, boxes)).toEqual({ axis: "z", offset: 3 });
  });
  it("crosses the most pieces, those its values are about first", () => {
    expect(bestCut(about(0), boxes)).toEqual({ axis: "x", offset: 20 });
    expect(bestCut(about(3), boxes)).toEqual({ axis: "y", offset: 0 });
  });
  it("is not across the way its input fills a piece or pushes on it, which would show neither", () => {
    expect(bestCut({ ...about(0), input: { ...input, fill: { solids: [0], axis: "x", from: "low", to: [0, 1] } } }, boxes).axis).not.toBe("x");
    expect(bestCut({ ...about(3), input: { ...input, push: { at: [0, 0, 0], way: [0, 1, 0] } } }, boxes).axis).not.toBe("y");
  });
});

describe("CutScene lifecycle and fill", () => {
  const buildMesh = (...shapes: THREE.BufferGeometry[]): BuildMesh => {
    const geometry = new THREE.BufferGeometry();
    for (const name of ["position", "normal"]) geometry.setAttribute(name, new THREE.Float32BufferAttribute(shapes.flatMap((s) => [...s.getAttribute(name).array]), 3));
    let offset = 0;
    const index: number[] = [];
    const groups = shapes.map((s, body) => {
      const start = index.length;
      const idx = s.getIndex()!.array;
      for (const v of idx) index.push(v + offset);
      offset += s.getAttribute("position").count;
      return { body, faceId: "", start, count: idx.length, kind: "other" as const, area: 0, center: [0, 0, 0] as [number, number, number] };
    });
    geometry.setIndex(index);
    return { geometry, groups, edges: { lines: new Uint32Array(), starts: new Uint32Array(1), closed: new Uint8Array(), hidden: new Uint8Array() } as unknown as BuildMesh["edges"] };
  };

  const posedStudy: DeclaredStudy = {
    id: "study_1",
    name: "Moved",
    about: "",
    input: { label: "x", unit: "", start: 0 },
    at: [0, 1],
    values: [{ key: "v1", label: "a", unit: "", part: "arm", solids: [1], values: [0, 1], headline: true }],
    assumes: [],
    sources: [],
    section: { axis: "y", at: 0 },
    motions: { slide: 10 },
  };
  const motions: Studies["motions"] = [{ name: "slide", from: 0, to: 10, about: "", loops: false, moments: [[null, null], [null, [1, 0, 0, 10, 0, 1, 0, 0, 0, 0, 1, 0]]] }];

  it("disposes every created geometry, texture and material when aborted at any yield, including after meshes are built", () => {
    // Arm sits behind y = 0 so the cut misses it and seenAt() yields after cut() builds all meshes.
    const built = buildMesh(new THREE.BoxGeometry(10, 10, 10), new THREE.BoxGeometry(6, 6, 6).translate(0, 8, 8));
    let totalYields = 0;
    const probe = CutScene.of(built, posedStudy, { parts: [], motions }, true);
    let step = probe.next();
    while (!step.done) {
      totalYields++;
      step = probe.next();
    }
    step.value.dispose();

    const materialId = () => (new THREE.Material() as THREE.Material & { id: number }).id;
    const texDispose = vi.spyOn(THREE.Texture.prototype, "dispose");
    const geoDispose = vi.spyOn(THREE.BufferGeometry.prototype, "dispose");
    const matDispose = vi.spyOn(THREE.Material.prototype, "dispose");
    let peakGeometries = 0;
    let peakMaterials = 0;
    let peakTextures = 0;
    try {
      for (let stopAt = 1; stopAt <= totalYields; stopAt++) {
        texDispose.mockClear();
        geoDispose.mockClear();
        matDispose.mockClear();
        const g0 = new THREE.BufferGeometry().id;
        const m0 = materialId();
        const t0 = new THREE.Texture().id;
        const gen = CutScene.of(built, posedStudy, { parts: [], motions }, true);
        for (let i = 0; i < stopAt; i++) expect(gen.next().done).toBe(false);
        gen.return(undefined as unknown as CutScene);
        const createdGeos = new THREE.BufferGeometry().id - g0 - 1;
        const createdMats = materialId() - m0 - 1;
        const createdTexs = new THREE.Texture().id - t0 - 1;
        peakGeometries = Math.max(peakGeometries, createdGeos);
        peakMaterials = Math.max(peakMaterials, createdMats);
        peakTextures = Math.max(peakTextures, createdTexs);
        const disposedGeos = new Set(geoDispose.mock.instances);
        const disposedMats = new Set(matDispose.mock.instances);
        const disposedTexs = new Set(texDispose.mock.instances);
        expect(disposedGeos.has(built.geometry)).toBe(false);
        expect(disposedGeos.size).toBe(createdGeos);
        expect(disposedMats.size).toBe(createdMats);
        expect(disposedTexs.size).toBe(createdTexs);
      }
      expect(peakGeometries).toBeGreaterThan(2);
      expect(peakMaterials).toBeGreaterThan(0);
      expect(peakTextures).toBe(1);
    } finally {
      texDispose.mockRestore();
      geoDispose.mockRestore();
      matDispose.mockRestore();
    }
  });

  it("disposes posed geometry immediately without opening and on dispose when opening", () => {
    const built = buildMesh(new THREE.BoxGeometry(10, 10, 10), new THREE.BoxGeometry(6, 6, 6).translate(0, 0, 8));
    const geoDispose = vi.spyOn(THREE.BufferGeometry.prototype, "dispose");
    try {
      const steady = whole(CutScene.of(built, posedStudy, { parts: [], motions }, false));
      expect(geoDispose).toHaveBeenCalledTimes(1);
      expect(geoDispose.mock.instances).not.toContain(built.geometry);
      steady.dispose();

      geoDispose.mockClear();
      const opened = whole(CutScene.of(built, posedStudy, { parts: [], motions }, true));
      expect(geoDispose).not.toHaveBeenCalled();
      opened.dispose();
      expect(geoDispose.mock.instances).not.toContain(built.geometry);
      expect(geoDispose.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      geoDispose.mockRestore();
    }
  });

  it("sets a high-end fill to empty rather than full when the fill height is null", () => {
    // Inverted hollow cylinder (open bottom, closed top from z=42..50): walls from z=0..50, inner void z=0..42.
    const cup = buildMesh(tube(8, 10, 42), new THREE.BoxGeometry(20, 20, 8).translate(0, 0, 46));
    const study: DeclaredStudy = {
      id: "study_1",
      name: "Inverted",
      about: "",
      input: { label: "x", unit: "", start: 1, fill: { solids: [0, 1], axis: "z", from: "high", to: [null, 20] } },
      at: [0, 1],
      values: [{ key: "v1", label: "a", unit: "", part: "cup", solids: [0, 1], values: [0, 1], headline: true }],
      assumes: [],
      sources: [],
      section: { axis: "y", at: 0 },
    };
    const cut = whole(CutScene.of(cup, study, { parts: [], motions: [] }, false));
    try {
      const fillMesh = cut.scene.children.find((o): o is THREE.Mesh => o instanceof THREE.Mesh && o.renderOrder === 1.5);
      expect(fillMesh).toBeDefined();
      const level = (fillMesh!.material as THREE.ShaderMaterial).uniforms.uLevel as { value: number };
      expect(level.value).toBe(-20);
      cut.set(0);
      expect(level.value).toBeCloseTo(-42, 0);
    } finally {
      cut.dispose();
    }
  });
});

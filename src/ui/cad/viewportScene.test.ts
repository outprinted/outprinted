import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_SECTION } from "../../cad/section";
import type { FaceGroup, Lines } from "./mesh";
import { seen, showCurrent } from "./viewportPose";
import { applySection, buildView, dress, floorGrid, frame, frameBox, placeGrid, refit, studioBackdrop, untouched } from "./viewportScene";
import { aimSectionPlane, CAMERA_FOV, GRID_CELL, GRID_MIN, STANDARD, type State } from "./viewportState";

/** Minimal `State` double for exercising pure Three.js scene helpers without WebGL. */
function sceneState(): State {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(CAMERA_FOV, 1.5, 0.1, 10000);
  camera.up.set(0, 0, 1);
  const grid = floorGrid(GRID_MIN);
  scene.add(grid);
  const controls = {
    target: new THREE.Vector3(),
    enableDamping: true,
    update: () => {
      camera.lookAt(controls.target);
    },
  };
  return {
    scene,
    camera,
    controls: controls as unknown as State["controls"],
    views: new Set(),
    section: { on: false, plane: { ...DEFAULT_SECTION }, clip: aimSectionPlane(new THREE.Plane(), DEFAULT_SECTION) },
    grid,
    finishes: false,
    fitted: null,
    flight: null,
    redraw: vi.fn(),
  } as unknown as State;
}

const EMPTY_LINES: Lines = { lines: new Uint32Array(0), starts: new Uint32Array([0]), closed: new Uint8Array(0) };

function twoBodyGeometry(): { geometry: THREE.BufferGeometry; groups: FaceGroup[] } {
  const geometry = new THREE.BufferGeometry();
  const positions = new Float32Array([
    0, 0, 0, 10, 0, 0, 0, 10, 0,
    0, 0, 10, 10, 0, 10, 0, 10, 10,
  ]);
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute("normal", new THREE.BufferAttribute(new Float32Array(positions.length), 3));
  geometry.setAttribute("color", new THREE.BufferAttribute(new Float32Array(positions.length).fill(0.5), 3));
  geometry.setIndex(new THREE.BufferAttribute(new Uint32Array([0, 1, 2, 3, 4, 5]), 1));
  const groups: FaceGroup[] = [
    { faceId: "f0", body: 0, start: 0, count: 3, kind: "planar", area: 50, center: [3, 3, 0] },
    { faceId: "f1", body: 1, start: 3, count: 3, kind: "planar", area: 50, center: [3, 3, 10] },
  ];
  return { geometry, groups };
}

describe("shader floor grid and studio backdrop", () => {
  it("builds a transparent XY ShaderMaterial mesh and snaps/resizes/disposes cleanly on placement", () => {
    const s = sceneState();
    const first = s.grid;
    const mat = first.material as THREE.ShaderMaterial;
    expect(first).toBeInstanceOf(THREE.Mesh);
    expect(first.geometry).toBeInstanceOf(THREE.PlaneGeometry);
    expect(mat).toBeInstanceOf(THREE.ShaderMaterial);
    expect(mat.transparent).toBe(true);
    expect(mat.depthWrite).toBe(false);
    expect(mat.side).toBe(THREE.DoubleSide);
    expect(mat.toneMapped).toBe(false);
    expect(mat.uniforms.uStep.value).toBe(GRID_CELL);
    expect(first.renderOrder).toBe(-1);
    expect(first.userData.size).toBe(GRID_MIN);

    // Small part: stays on GRID_MIN, snapped to GRID_CELL at min.z.
    const small = new THREE.BoxGeometry(40, 30, 10);
    small.translate(14, -7, 3);
    placeGrid(s, small);
    expect(s.grid).toBe(first);
    expect(s.grid.position.toArray()).toEqual([10, -10, -2]);

    // Huge part: disposes previous grid geometry and material and replaces with a larger plane.
    const geoDispose = vi.spyOn(first.geometry, "dispose");
    const matDispose = vi.spyOn(mat, "dispose");
    const large = new THREE.BoxGeometry(500, 200, 10);
    large.translate(100, 0, 5);
    placeGrid(s, large);
    expect(s.grid).not.toBe(first);
    expect(geoDispose).toHaveBeenCalledTimes(1);
    expect(matDispose).toHaveBeenCalledTimes(1);
    expect(s.grid.userData.size).toBeGreaterThan(GRID_MIN);
    expect(s.grid.position.z).toBe(0);
    expect(studioBackdrop()).toBeInstanceOf(THREE.Color);
  });
});

describe("translucent culling and studio shading", () => {
  it("uses FrontSide on translucent parts until section clipping turns on, and applies finish crease glint only to opaque solids", () => {
    const s = sceneState();
    const { geometry, groups } = twoBodyGeometry();
    const view = buildView(s, geometry, groups, EMPTY_LINES, "b1", [{ finish: "matte" }, { alpha: 0.35, finish: "glass" }]);

    const mats = () => [view.mesh.material].flat();
    const opaque = () => mats().find((m) => !m.transparent)!;
    const clear = () => mats().find((m) => m.transparent)!;

    // Default mode: opaque is DoubleSide, clear cover is FrontSide, both use default shader hook.
    expect(opaque().side).toBe(THREE.DoubleSide);
    expect(clear().side).toBe(THREE.FrontSide);
    expect(opaque().customProgramCacheKey()).toBe("cad-default");

    // Section ON: clear cover switches to DoubleSide so interior cut walls show; Section OFF restores FrontSide.
    applySection(s, true);
    expect(clear().side).toBe(THREE.DoubleSide);
    expect(clear().clippingPlanes).toHaveLength(1);
    applySection(s, false);
    expect(clear().side).toBe(THREE.FrontSide);
    expect(clear().clippingPlanes).toHaveLength(0);

    // Finishes mode: opaque gets crease glint, clear glass cover never gets crease glint and keeps FrontSide.
    s.finishes = true;
    dress(s, view);
    expect(opaque()).toBeInstanceOf(THREE.MeshPhysicalMaterial);
    expect(clear()).toBeInstanceOf(THREE.MeshPhysicalMaterial);
    expect(opaque().customProgramCacheKey()).toBe("cad-finish-crease");
    expect(clear().customProgramCacheKey()).not.toBe("cad-finish-crease");
    expect(clear().side).toBe(THREE.FrontSide);
  });

  it("applies Parts Tree hiding, hover highlight, Readiness tinting/ghosting, and X-Ray translucency", () => {
    const s = sceneState();
    const { geometry, groups } = twoBodyGeometry();
    const view = buildView(s, geometry, groups, EMPTY_LINES, "b1");
    const parts = [
      { id: "printed:housing", name: "Housing", kind: "printed" as const, count: 1, bodies: [0], solidNames: ["Housing"] },
      { id: "bought:magnet", name: "Magnet", kind: "bought" as const, count: 1, bodies: [1], solidNames: ["Magnet"] },
    ];

    // Hide body 0: only body 1 remains in draw groups.
    s.display = { parts, hiddenIds: new Set(["printed:housing"]), highlight: null };
    dress(s, view);
    expect(view.mesh.geometry.groups).toHaveLength(1);
    expect(view.mesh.geometry.groups[0]).toMatchObject({ start: 3, count: 3 });

    // Hide all bodies: drawRange collapses to 0.
    s.display = { parts, hiddenIds: new Set(["printed:housing", "bought:magnet"]), highlight: null };
    dress(s, view);
    expect(view.mesh.geometry.drawRange.count).toBe(0);

    // Readiness tint + ghosting: body 0 tinted green opaque, body 1 ghosted translucent.
    s.display = {
      parts,
      hiddenIds: new Set(),
      highlight: null,
      readinessColors: new Map([
        ["printed:housing", "#4fc98a"],
        ["bought:magnet", "#ff6b6b"],
      ]),
      ghostIds: new Set(["bought:magnet"]),
    };
    dress(s, view);
    const mats = [view.mesh.material].flat() as THREE.MeshStandardMaterial[];
    expect(mats).toHaveLength(2);
    expect(mats[0]!.vertexColors).toBe(false);
    expect(mats[0]!.transparent).toBe(false);
    expect(mats[1]!.transparent).toBe(true);
    expect(mats[1]!.opacity).toBeLessThan(0.2);

    // Highlight overrides ghosting so hovering a filtered-out part lights it up visibly with its readiness tint.
    s.display = {
      parts,
      hiddenIds: new Set(),
      highlight: { kind: "bought", name: "Magnet" },
      readinessColors: new Map([
        ["printed:housing", "#4fc98a"],
        ["bought:magnet", "#ff6b6b"],
      ]),
      ghostIds: new Set(["bought:magnet"]),
    };
    dress(s, view);
    const hgMats = [view.mesh.material].flat() as THREE.MeshStandardMaterial[];
    expect(hgMats[1]!.transparent).toBe(false);
    expect(hgMats[1]!.opacity).toBe(1);
    expect(hgMats[1]!.emissive.getHex()).not.toBe(0);
    expect(hgMats[1]!.color.getHex()).toBe(0xff6b6b);

    // X-Ray: printed body becomes translucent (~0.28) with crisp feature edges (~0.72) while bought hardware stays opaque.
    s.display = { parts, hiddenIds: new Set(), highlight: null, xray: true };
    dress(s, view);
    const xMats = [view.mesh.material].flat() as THREE.MeshStandardMaterial[];
    expect(xMats[0]!.transparent).toBe(true);
    expect(xMats[0]!.opacity).toBeCloseTo(0.28, 2);
    expect(xMats[1]!.transparent).toBe(false);
    expect((view.edges.material as THREE.LineBasicMaterial).opacity).toBeCloseTo(0.72, 2);

    // Highlight: hovered body gets violet emissive tint, non-hovered stays black emissive, edges restore default opacity.
    s.display = { parts, hiddenIds: new Set(), highlight: { kind: "bought", name: "Magnet" } };
    dress(s, view);
    const hMats = [view.mesh.material].flat() as THREE.MeshStandardMaterial[];
    expect(hMats[1]!.emissive.getHex()).not.toBe(0);
    expect(hMats[0]!.emissive.getHex()).toBe(0);
    expect((view.edges.material as THREE.LineBasicMaterial).opacity).toBeCloseTo(0.6, 2);
  });
});

describe("tall-stack framing and untouched detection", () => {
  it("backs the camera farther out for a tall stack than a wide flat plate of equal sphere radius and preserves halfH on refit", () => {
    const s = sceneState();
    const flatMesh = new THREE.Mesh(new THREE.BoxGeometry(100, 20, 20));
    const tallMesh = new THREE.Mesh(new THREE.BoxGeometry(20, 20, 100));

    frame(s, flatMesh, STANDARD.iso);
    const flatDist = s.camera.position.distanceTo(s.controls.target);
    expect(untouched(s)).toBe(true);

    frame(s, tallMesh, STANDARD.iso);
    const tallDist = s.camera.position.distanceTo(s.controls.target);
    expect(tallDist).toBeGreaterThan(flatDist);
    expect(s.fitted?.halfH).toBeCloseTo(50, 4);
    expect(untouched(s)).toBe(true);

    // Resize while untouched refits using the stored halfH; manual move stops refit.
    s.camera.aspect = 0.8;
    refit(s);
    expect(s.fitted?.halfH).toBeCloseTo(50, 4);
    expect(untouched(s)).toBe(true);

    s.camera.position.x += 40;
    expect(untouched(s)).toBe(false);
    const manual = s.camera.position.clone();
    s.camera.aspect = 1.6;
    refit(s);
    expect(s.camera.position.distanceTo(manual)).toBe(0);
  });
});

describe("a scene framed by its corners", () => {
  it("fills the view with a wide, flat row of plates from any side, all of it in sight, and again at another size", () => {
    const s = sceneState();
    const box = new THREE.Box3(new THREE.Vector3(-400, -128, 0), new THREE.Vector3(400, 128, 40));
    /** How far from the middle of the view its farthest corner is, of half the view: 1 is at its edge. */
    const reach = () => {
      s.camera.updateMatrixWorld();
      s.camera.updateProjectionMatrix();
      const corners = [box.min.x, box.max.x].flatMap((x) => [box.min.y, box.max.y].flatMap((y) => [box.min.z, box.max.z].map((z) => new THREE.Vector3(x, y, z).project(s.camera))));
      return Math.max(...corners.flatMap((c) => [Math.abs(c.x), Math.abs(c.y)]));
    };
    for (const dir of [[0, -1, 0.62], [1, 1, 1], [0, 0.001, 1], [-1, 0, 0.1]] as Array<[number, number, number]>) {
      for (const aspect of [1.5, 0.5, 3]) {
        s.camera.aspect = aspect;
        frameBox(s, box, dir);
        expect([dir, aspect, reach()]).toEqual([dir, aspect, expect.closeTo(0.86, 5)]);
      }
    }
    s.camera.aspect = 0.7;
    refit(s);
    expect(reach()).toBeCloseTo(0.86, 5);
    // A view the person turned is left as they have it.
    s.camera.position.x += 40;
    const at = s.camera.position.clone();
    refit(s);
    expect(s.camera.position.distanceTo(at)).toBe(0);
  });
});

describe("GPU rigid-body transform table and transformed raycasting", () => {
  it("packs per-body 3x4 transforms into DataTexture, updates analytical bounds without mutating vertex buffers, and raycasts moved bodies accurately", () => {
    const s = sceneState();
    s.ink = { strokes: new Map(), labels: [], place: vi.fn() } as unknown as State["ink"];
    const { geometry, groups } = twoBodyGeometry();
    const restPos = new Float32Array((geometry.getAttribute("position") as THREE.BufferAttribute).array as Float32Array);
    const view = buildView(s, geometry, groups, EMPTY_LINES, "b1");
    s.main = view;
    s.shown = view;

    // Rest state: GPU transform flag is off and local/world boxes match rest geometry.
    expect(view.xform.active).toBe(false);
    expect(view.xform.uniforms.uBodyXformOn.value).toBe(0);
    expect(view.xform.worldBoxes[1]).toEqual([0, 0, 10, 10, 10, 10]);

    // Shift body 1 by +50 in X via explode vector k=1: GPU DataTexture and world bounds update without touching vertex positions.
    s.explode = {
      map: { rest: 0, value: 0, min: 0, max: 100, names: ["a", "b"], vectors: [[0, 0, 0], [50, 0, 0]], statements: [[0, 0, 0], [50, 0, 0]] },
      value: 1,
      of: 0,
    };
    showCurrent(s);
    expect(view.xform.active).toBe(true);
    expect(view.xform.uniforms.uBodyXformOn.value).toBe(1);
    expect(view.xform.data[12 + 3]).toBeCloseTo(50, 5);
    expect(view.xform.worldBoxes[1]).toEqual([50, 0, 10, 60, 10, 10]);
    expect(view.mesh.geometry.boundingBox!.max.x).toBeCloseTo(60, 5);
    view.mesh.geometry.computeBoundingBox();
    view.edges.geometry.computeBoundingBox();
    expect(view.mesh.geometry.boundingBox!.max.x).toBeCloseTo(60, 5);
    expect(view.edges.geometry.boundingBox!.max.x).toBeCloseTo(60, 5);
    expect(Array.from((geometry.getAttribute("position") as THREE.BufferAttribute).array as Float32Array)).toEqual(Array.from(restPos));

    // Raycast straight down onto body 1's transformed position (52, 2, 10) hits body 1 at world X=52, while (2, 2, 10) hits body 0 at Z=0.
    const rayMoved = new THREE.Raycaster(new THREE.Vector3(52, 2, 50), new THREE.Vector3(0, 0, -1));
    const hitMoved = seen(s, rayMoved, view.mesh);
    expect(hitMoved).toHaveLength(1);
    expect(hitMoved[0]!.faceIndex).toBe(1);
    expect(hitMoved[0]!.point.x).toBeCloseTo(52, 4);
    expect(hitMoved[0]!.point.z).toBeCloseTo(10, 4);

    const rayRest = new THREE.Raycaster(new THREE.Vector3(2, 2, 50), new THREE.Vector3(0, 0, -1));
    const hitRest = seen(s, rayRest, view.mesh);
    expect(hitRest).toHaveLength(1);
    expect(hitRest[0]!.faceIndex).toBe(0);
    expect(hitRest[0]!.point.z).toBeCloseTo(0, 4);
  });
});

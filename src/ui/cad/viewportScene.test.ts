import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_SECTION } from "../../cad/section";
import { outside } from "./inside";
import type { DerivedMesh, FaceGroup, Lines } from "./mesh";
import { seen, showCurrent } from "./viewportPose";
import { applySection, buildView, disposeEditorHost, dress, floorGrid, frame, frameBox, placeGrid, refit, showView, studioBackdrop, syncEditorHost, tickInside, untouched } from "./viewportScene";
import { createDerivedController } from "./viewportDerived";
import { nonHostBought } from "./print/BoughtParts";
import type { MountedHost } from "../../cad/host";
import { buildHostVisual } from "./hostMesh";
import { built } from "./solids.testing";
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
    covered: [0, 0],
    renderer: { domElement: { clientHeight: 600 } },
    flight: null,
    inside: outside(),
    redraw: vi.fn(),
    main: null,
    hardware: false,
    withHardware: null,
    editorHost: null,
    fitMapOn: false,
    fitMap: null,
    bedPose: false,
    printedPose: null,
    physics: null,
    sim: null,
    simActive: false,
    onStage: null,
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

  it("applies Parts Tree hiding, hover highlight, and Readiness tinting/ghosting", () => {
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

    // Highlight: hovered body gets violet emissive tint, non-hovered stays black emissive.
    s.display = { parts, hiddenIds: new Set(), highlight: { kind: "bought", name: "Magnet" } };
    dress(s, view);
    const hMats = [view.mesh.material].flat() as THREE.MeshStandardMaterial[];
    expect(hMats[1]!.emissive.getHex()).not.toBe(0);
    expect(hMats[0]!.emissive.getHex()).toBe(0);
  });
});

describe("seeing inside", () => {
  /** A printed box with a printed ball in it and a bought screw beside them, in one mesh as a build has them. */
  function boxed() {
    const part = () => built([new THREE.BoxGeometry(40, 40, 40), new THREE.SphereGeometry(6), new THREE.BoxGeometry(4, 4, 30).translate(40, 0, 0)]);
    const { geometry, groups } = part();
    // An edge of the box and one of the ball.
    const chains: Lines = { lines: new Uint32Array([0, 1, 24, 25]), starts: new Uint32Array([0, 2, 4]), closed: new Uint8Array(2) };
    const s = sceneState();
    const view = buildView(s, geometry, groups, chains, "b1");
    showView(s, view);
    const entry = (name: string, body: number, kind: "printed" | "bought") => ({ id: `${kind}:${name}`, name, kind, count: 1, bodies: [body], solidNames: [name] });
    const parts = [entry("box", 0, "printed"), entry("ball", 1, "printed"), entry("screw", 2, "bought")];
    const look = (xray: boolean) => {
      s.display = { parts, hiddenIds: new Set(), highlight: null, ...(xray ? { xray } : {}) };
      s.inside.to = xray ? 1 : 0;
      dress(s, view);
    };
    /** Seen into, once it is known what its pieces hide. */
    const into = async () => {
      look(true);
      await vi.waitFor(() => expect(view.mesh.geometry.userData.hides).toBeDefined());
    };
    return { s, view, look, into, again: () => buildView(s, part().geometry, groups, chains, "b2") };
  }
  const drawnAs = (v: { mesh: THREE.Mesh }) => v.mesh.geometry.groups.map((g) => ({ start: g.start, m: (v.mesh.material as THREE.Material[])[g.materialIndex!]! }));

  it("draws what is held as solid as it is, then of what holds it the nearest surface alone", async () => {
    const { view, into } = boxed();
    await into();
    const drawn = drawnAs(view);
    // The ball and the screw; the box's depth; the box's color.
    expect(drawn.map(({ m }) => [m.transparent, m.colorWrite, m.depthWrite])).toEqual([
      [false, true, true],
      [true, false, true],
      [true, true, false],
    ]);
    expect(drawn[1]!.start).toBe(0);
    expect(drawn[2]!.start).toBe(0);
    expect(Array.from(view.xform.glass.image.data as Uint8Array)).toEqual([255, 0, 0]);
  });

  it("waits, as it was, till it is known what hides what, and has a part that takes its place as glass at once", async () => {
    const { s, view, into, again } = boxed();
    const known = into();
    expect(drawnAs(view)).toHaveLength(0);
    expect(tickInside(s, 0)).toBe(false);
    await known;
    expect(s.redraw).toHaveBeenCalled();
    expect(tickInside(s, 0)).toBe(true);
    for (let t = 50; tickInside(s, t); t += 50);
    expect(drawnAs(again())).toHaveLength(3);
  });

  it("goes and comes back over a moment, however long it was there", async () => {
    const { s, view, look, into } = boxed();
    await into();
    const over = (from: number) => {
      const seen = [];
      for (let t = from; t < from + 1000; t += 50) if (tickInside(s, t)) seen.push(s.inside.uniform.value);
      return seen;
    };
    const came = over(0);
    expect(came.length).toBeGreaterThan(5);
    expect(came.at(-1)).toBe(1);
    look(false);
    // Glass still, on its way.
    expect(drawnAs(view)).toHaveLength(3);
    const went = over(60_000);
    expect(went.length).toBe(came.length);
    expect(Math.max(...went.slice(1).map((v, i) => went[i]! - v))).toBeLessThan(0.2);
    expect([view.mesh.material].flat().every((m) => !m.transparent)).toBe(true);
  });

  it("inks the glass's edges alone in a place, where a part has none", async () => {
    const { s, view, look, into } = boxed();
    await into();
    expect(view.edges.geometry.getIndex()!.count).toBe(4);
    s.finishes = true;
    look(true);
    expect(Array.from(view.edges.geometry.getIndex()!.array)).toEqual([0, 1]);
    expect(view.edges.visible).toBe(true);
    look(false);
    expect(view.edges.visible).toBe(false);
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
    const corners = () => {
      s.camera.updateMatrixWorld();
      s.camera.updateProjectionMatrix();
      return [box.min.x, box.max.x].flatMap((x) => [box.min.y, box.max.y].flatMap((y) => [box.min.z, box.max.z].map((z) => new THREE.Vector3(x, y, z).project(s.camera))));
    };
    /** How far from the middle of the view its farthest corner is, of half the view: 1 is at its edge. */
    const reach = () => Math.max(...corners().flatMap((c) => [Math.abs(c.x), Math.abs(c.y)]));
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
    // What lies over the stage is kept clear of: 60 px of its top and 120 of its foot, of 600.
    s.covered = [60, 120];
    s.camera.aspect = 3;
    frameBox(s, box, [0, 0.001, 1]);
    const heights = corners().map((c) => c.y);
    expect(Math.max(...heights)).toBeLessThan(1 - 0.2);
    expect(Math.min(...heights)).toBeGreaterThan(-1 + 0.4);
    // And no more than that is.
    expect(Math.max(...heights) - Math.min(...heights)).toBeCloseTo(0.86 * 1.4, 1);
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

describe("Editor extended mounting host lifecycle, styling, and raycast occlusion", () => {
  const sampleHost: MountedHost = {
    kind: "desk",
    solids: [1],
    dAxis: 0,
    sAxis: 1,
    frontSign: 1,
    outward: [1, 0, 0],
    sMin: -35,
    sMax: 35,
    dBack: -70,
    dFront: 0,
    dFar: -680,
    zMin: 2,
    zMax: 28,
    widthMm: 1400,
    depthMm: 680,
    floorDropMm: 740,
    profile: [[-680, 2], [0, 2], [0, 28], [-680, 28]],
    cutProfile: [[-70, 2], [0, 2], [0, 28], [-70, 28]],
    color: "#c8924a",
  };

  it("hides cutaway solids, occludes rays behind opaque wood, hides in Stress test and PartsTree, and follows highlight/readiness styles", () => {
    const s = sceneState();
    s.hardware = true;
    s.simActive = false;
    const { geometry, groups } = twoBodyGeometry();
    const view = buildView(s, geometry, groups, EMPTY_LINES, "b1");
    s.withHardware = view;
    s.shown = view;
    const visual = buildHostVisual(sampleHost, { includeLegs: false, widthMm: 320, depthMm: 180, map: new THREE.Texture() });
    s.scene.add(visual.group);
    s.editorHost = { host: sampleHost, solids: new Set([1]), visual, replaces: false, replacesFit: false };

    // Solid opaque desk replaces cutaway body 1 in Editor and is rendered opaque at renderOrder 0.
    syncEditorHost(s);
    expect(visual.group.visible).toBe(true);
    const mat = visual.slabMesh.material as THREE.MeshStandardMaterial;
    expect(mat.transparent).toBe(false);
    expect(mat.depthWrite).toBe(true);
    expect(visual.slabMesh.renderOrder).toBe(0);
    expect(view.mesh.geometry.groups.map((g) => g.start)).toEqual([0]);

    // Ray straight down through the solid wood (at x=-10, y=2 -> inside slab z=2..28, above body 0 at z=0) is occluded; ray outside wood (x=5, y=2) still hits body 0.
    const blockedRay = new THREE.Raycaster(new THREE.Vector3(-10, 2, 80), new THREE.Vector3(0, 0, -1));
    expect(seen(s, blockedRay, view.mesh)).toHaveLength(0);
    const clearRay = new THREE.Raycaster(new THREE.Vector3(2, 2, 80), new THREE.Vector3(0, 0, -1));
    expect(seen(s, clearRay, view.mesh)).toHaveLength(1);

    // Entering Stress test setup (`simActive = true`) hides the extended desk immediately; leaving it re-hides the CAD cutaway block (no double desk).
    s.simActive = true;
    syncEditorHost(s);
    expect(visual.group.visible).toBe(false);
    expect(view.mesh.geometry.groups.map((g) => g.start)).toEqual([]);
    s.simActive = false;
    syncEditorHost(s);
    expect(visual.group.visible).toBe(true);
    expect(view.mesh.geometry.groups.map((g) => g.start)).toEqual([0]);

    // Same invariant across Print bed / Fit map / Explode transitions.
    s.bedPose = true;
    dress(s, view);
    syncEditorHost(s);
    expect(visual.group.visible).toBe(false);
    s.bedPose = false;
    syncEditorHost(s);
    expect(visual.group.visible).toBe(true);
    expect(view.mesh.geometry.groups.map((g) => g.start)).toEqual([0]);

    // Explode keeps the extended desk replacing the cutaway and translates with the host solid's GPU matrix.
    s.explode = { map: { value: 50, rest: 0, min: 0, max: 100, vectors: [[0, 0, 0], [0, 0, 0]], names: ["mount", "desk"], statements: [[0, 0, 0], [0, 0, 0]] }, value: 50, of: 1 };
    view.xform.matrices[1] = [1, 0, 0, -25, 0, 1, 0, 0, 0, 0, 1, 14];
    syncEditorHost(s);
    expect(visual.group.visible).toBe(true);
    expect(visual.group.position.toArray()).toEqual([-25, 0, 14]);
    expect(view.mesh.geometry.groups.map((g) => g.start)).toEqual([0]);
    view.xform.matrices[1] = null;
    s.explode = null;
    syncEditorHost(s);
    expect(visual.group.position.toArray()).toEqual([0, 0, 0]);

    // Fit map replaces the compact desk on `fitMap.view` with a translucent ghosted extended desk.
    const fitGeom = twoBodyGeometry();
    const fitView = buildView(s, fitGeom.geometry, fitGeom.groups, EMPTY_LINES, "b1");
    s.fitMap = { view: fitView, stats: { pairs: [], interferingAreaMm2: 0, touchingAreaMm2: 0, closeFitAreaMm2: 0, clearAreaMm2: 0 } };
    s.fitMapOn = true;
    s.shown = fitView;
    syncEditorHost(s);
    expect(visual.group.visible).toBe(true);
    expect(mat.transparent).toBe(true);
    expect(mat.opacity).toBeCloseTo(0.22, 2);
    expect(fitView.mesh.geometry.groups.map((g) => g.start)).toEqual([0]);
    s.fitMapOn = false;
    s.shown = view;
    syncEditorHost(s);
    expect(mat.transparent).toBe(false);
    expect(mat.opacity).toBe(1);

    // PartsTree hide, Readiness color tint, ghosting, and highlight all sync cleanly onto the slab material.
    const parts = [
      { id: "printed:mount", name: "mount", kind: "printed" as const, count: 1, bodies: [0], solidNames: ["mount"] },
      { id: "bought:desk", name: "Bamboo desk edge", kind: "bought" as const, count: 1, bodies: [1], solidNames: ["Bamboo desk edge"] },
    ];
    s.display = { parts, hiddenIds: new Set(["bought:desk"]), highlight: null };
    syncEditorHost(s);
    expect(visual.group.visible).toBe(false);

    s.display = { parts, hiddenIds: new Set(), highlight: { kind: "bought", name: "Bamboo desk edge" }, readinessColors: new Map([["bought:desk", "#4fc98a"]]) };
    syncEditorHost(s);
    expect(visual.group.visible).toBe(true);
    expect(mat.color.getHex()).toBe(0x4fc98a);
    expect(mat.emissive.getHex()).not.toBe(0);
    expect(mat.map).toBeNull();

    // Ghosted desk stays translucent and lets clicks pass through onto body 0 behind it.
    s.display = { parts, hiddenIds: new Set(), highlight: null, ghostIds: new Set(["bought:desk"]) };
    syncEditorHost(s);
    expect(mat.transparent).toBe(true);
    expect(mat.opacity).toBeLessThan(0.2);
    // Verify click-through onto a body directly underneath the wood (x = -10, y = 2) when ghosted, and occlusion again once restored opaque.
    const underGeom = new THREE.BufferGeometry();
    underGeom.setAttribute("position", new THREE.BufferAttribute(new Float32Array([-20, 0, 0, -2, 0, 0, -20, 10, 0, 0, 0, 10, 10, 0, 10, 0, 10, 10]), 3));
    underGeom.setAttribute("normal", new THREE.BufferAttribute(new Float32Array(18), 3));
    underGeom.setAttribute("color", new THREE.BufferAttribute(new Float32Array(18).fill(0.5), 3));
    underGeom.setIndex(new THREE.BufferAttribute(new Uint32Array([0, 1, 2, 3, 4, 5]), 1));
    const underView = buildView(s, underGeom, groups, EMPTY_LINES, "b2");
    s.withHardware = underView;
    s.shown = underView;
    syncEditorHost(s);
    expect(seen(s, blockedRay, underView.mesh)).toHaveLength(1);
    s.display = { parts, hiddenIds: new Set(), highlight: null };
    syncEditorHost(s);
    expect(seen(s, blockedRay, underView.mesh)).toHaveLength(0);

    disposeEditorHost(s);
    expect(s.editorHost).toBeNull();
  });

  it("cancels delayed Print bed responses when disabled or when Try it physics becomes active", async () => {
    const s = sceneState();
    s.hardware = true;
    s.build = "b1";
    s.motion = "m1";
    s.derived = 1;
    s.ink = { strokes: new Map(), labels: [], place: () => {} } as unknown as State["ink"];
    const mainGeom = twoBodyGeometry();
    const hwGeom = twoBodyGeometry();
    s.main = buildView(s, mainGeom.geometry, mainGeom.groups, EMPTY_LINES, "b1");
    s.withHardware = buildView(s, hwGeom.geometry, hwGeom.groups, EMPTY_LINES, "b1");
    s.shown = s.withHardware;

    let resolvePoses!: (v: { build: string; motion: string; hardware: boolean; motions: []; printed: Array<number[] | null> }) => void;
    const controller = createDerivedController({
      getState: () => s,
      getSessionId: () => "sess",
      getSource: () => ({
        fetchPoses: () =>
          new Promise((resolve) => {
            resolvePoses = resolve;
          }),
      }),
      onEpoch: () => {},
      onPosed: () => {},
      onHardware: () => {},
    });

    // Race 1: toggle Print bed on, then off before /mesh?poses=1 resolves.
    const pending1 = controller.setPrintBed(true);
    await controller.setPrintBed(false);
    resolvePoses({ build: "b1", motion: "m1", hardware: false, motions: [], printed: [null, null] });
    expect(await pending1).toBe(false);
    expect(s.bedPose).toBe(false);
    expect(s.shown).toBe(s.withHardware);

    // Race 2: toggle Print bed on, then enter Try it physics before /mesh?poses=1 resolves.
    s.printedPose = null;
    const pending2 = controller.setPrintBed(true);
    s.physics = { active: true, floorZ: 0, moves: [null, null] } as unknown as State["physics"];
    resolvePoses({ build: "b1", motion: "m1", hardware: false, motions: [], printed: [null, null] });
    expect(await pending2).toBe(false);
    expect(s.bedPose).toBe(false);
    showCurrent(s);
    expect(s.shown).toBe(s.withHardware);

    // Round trip from Stress test / Study / Build it: `setPrintBed(true)` and `setFitMap(true)` still restore cleanly even while `simActive` or `onStage` is clearing.
    s.physics = null;
    s.printedPose = [null, null];
    s.simActive = true;
    expect(await controller.setPrintBed(true)).toBe(true);
    expect(s.bedPose).toBe(true);
    expect(s.shown).toBe(s.main);
    await controller.setPrintBed(false);

    const fitGeom = twoBodyGeometry();
    const fitView = buildView(s, fitGeom.geometry, fitGeom.groups, EMPTY_LINES, "b1");
    s.fitMap = { view: fitView, stats: { pairs: [], interferingAreaMm2: 0, touchingAreaMm2: 0, closeFitAreaMm2: 0, clearAreaMm2: 0 } };
    s.onStage = {} as unknown as State["onStage"];
    await controller.setFitMap(true);
    expect(s.shown).toBe(fitView);
  });

  it("builds missing flex-band meshes and hides rigid hammock triangles when hardware arrives after Try it mounts", async () => {
    const s = sceneState();
    s.hardware = false;
    s.build = "b1";
    s.motion = "m1";
    s.derived = 1;
    s.ink = { strokes: new Map(), labels: [], place: () => {} } as unknown as State["ink"];
    const mainOnly = twoBodyGeometry();
    // Main view only contains body 0 (printed mount), not body 1 (bought flex hammock).
    s.main = buildView(s, mainOnly.geometry, [mainOnly.groups[0]!], EMPTY_LINES, "b1");
    s.shown = s.main;

    const rootGroup = new THREE.Group();
    s.physics = {
      active: true,
      floorZ: 0,
      moves: [null, null],
      rootGroup,
      replacedSolids: new Set<number>(),
      flexMeshes: [],
      lastJointValues: new Map([["j_flex", 5]]),
      propMeshes: new Map(),
      sun: { cover: () => {}, settle: () => {} },
      laid: { on: "studio", margin: 0 },
      scene: {
        bodies: [
          { id: "mount", label: "mount", solids: [0], fixed: true, massKg: 0.1, com: [0, 0, 0], inertia: [1, 1, 1], hulls: [] },
          { id: "hammock", label: "hammock", solids: [1], fixed: false, massKg: 0.01, com: [5, 5, 10], inertia: [1, 1, 1], hulls: [] },
        ],
        props: [],
        spawnPoses: [],
        flexBands: [
          { bodyId: "hammock", solid: 1, parentBodyId: "mount", jointId: "j_flex", center: [5, 5, 10], spanAxis: [1, 0, 0], slideAxis: [0, 0, -1], halfSpan: 10, plateauFrac: 0.72 },
        ],
        solidCount: 2,
        floorZ: 0,
        setting: "studio",
      },
    } as unknown as State["physics"];

    let resolveHw!: (v: DerivedMesh | null) => void;
    const controller = createDerivedController({
      getState: () => s,
      getSessionId: () => "sess",
      getSource: () => ({
        fetchDerived: () =>
          new Promise<DerivedMesh | null>((resolve) => {
            resolveHw = resolve;
          }),
      }),
      onEpoch: () => {},
      onPosed: () => {},
      onHardware: () => {},
    });

    controller.applyHardware(true);
    const hw = twoBodyGeometry();
    resolveHw({ build: "b1", motion: "m1", hardware: true, geometry: hw.geometry, groups: hw.groups, edges: EMPTY_LINES });
    await vi.waitFor(() => expect(s.withHardware).not.toBeNull());

    expect(s.physics!.flexMeshes).toHaveLength(1);
    expect(s.physics!.replacedSolids.has(1)).toBe(true);
    // Rigid hammock triangles (body 1, start 3) are excluded from the shared withHardware mesh; only body 0 (start 0) stays.
    expect(s.withHardware!.mesh.geometry.groups.map((g) => g.start)).toEqual([0]);
  });

  it("filters stationary horizontal mounting hosts out of Print tab bought parts", () => {
    const bought = [
      { name: "3.5 × 16 mm wood screw", count: 2 },
      { name: "Bamboo desk edge", count: 1, have: true as const },
      { name: "Philips Fidelio X2HR", count: 1, have: true as const },
    ];
    const parts = [
      { id: "printed:mount", name: "mount", kind: "printed" as const, count: 1, bodies: [0], solidNames: ["mount"] },
      { id: "bought:desk", name: "Bamboo desk edge", kind: "bought" as const, count: 1, bodies: [1], solidNames: ["Bamboo desk edge"], host: true as const },
      { id: "bought:x2hr", name: "Philips Fidelio X2HR", kind: "bought" as const, count: 1, bodies: [2], solidNames: ["Philips Fidelio X2HR"] },
    ];
    expect(nonHostBought(bought, parts).map((b) => b.name)).toEqual(["3.5 × 16 mm wood screw", "Philips Fidelio X2HR"]);
  });

  it("reframes on hardware load only when Editor asked for hardware, preserving Editor camera across Try it and restoring mount framing on Hardware OFF", async () => {
    // Radius ratio ~2.45x (strictly < 3x dwarfed threshold), matching Fidelio X2HR mount vs mount+headphones.
    const makeMount = () => built([new THREE.BoxGeometry(115, 42, 30)]);
    const makeWithHw = () =>
      built([
        new THREE.BoxGeometry(115, 42, 30),
        new THREE.BoxGeometry(150, 140, 170).translate(0, 0, -90),
      ]);
    const setup = (initialEditing: boolean) => {
      const s = sceneState();
      s.hardware = false;
      s.build = "b1";
      s.motion = "m1";
      s.derived = 1;
      s.framed = "sess";
      s.ink = { strokes: new Map(), labels: [], place: () => {} } as unknown as State["ink"];
      const mount = makeMount();
      s.main = buildView(s, mount.geometry, mount.groups, EMPTY_LINES, "b1");
      showView(s, s.main);
      frame(s, s.main.mesh, STANDARD.iso);
      let editing = initialEditing;
      const controller = createDerivedController({
        getState: () => s,
        getSessionId: () => "sess",
        getSource: () => ({
          fetchDerived: async () => {
            const hw = makeWithHw();
            return {
              build: s.build ?? "b1",
              motion: s.motion ?? "m1",
              hardware: true,
              geometry: hw.geometry,
              groups: hw.groups,
              edges: EMPTY_LINES,
            };
          },
        }),
        onEpoch: () => {},
        onPosed: () => {},
        onHardware: () => {},
        shouldFrameHardware: () => editing,
      });
      return { s, controller, setEditing: (v: boolean) => { editing = v; }, editorDist: s.camera.position.distanceTo(s.controls.target) };
    };

    // 1. Fresh Editor Hardware ON -> OFF (exercises loadHardware reframe + s.fitted.hardware restore at < 3x ratio).
    {
      const { s, controller, setEditing, editorDist } = setup(true);
      controller.applyHardware(true);
      await vi.waitFor(() => expect(s.withHardware).not.toBeNull());
      const hwDist = s.camera.position.distanceTo(s.controls.target);
      expect(hwDist).toBeGreaterThan(editorDist * 1.8);
      expect(s.fitted?.hardware).toBe(true);
      // Resize (`refit`) preserves `s.fitted.hardware`.
      refit(s);
      expect(s.fitted?.hardware).toBe(true);
      controller.applyHardware(false);
      expect(s.camera.position.distanceTo(s.controls.target)).toBeCloseTo(editorDist, 4);

      // 2. ON -> Stress test / Build it (`editing = false`, hardware off) -> Editor (`editing = true`, ON) -> OFF restores mount framing.
      controller.applyHardware(true);
      expect(s.camera.position.distanceTo(s.controls.target)).toBeCloseTo(hwDist, 4);
      setEditing(false);
      controller.applyHardware(false);
      expect(s.fitted?.hardware).toBe(true);
      setEditing(true);
      controller.applyHardware(true);
      expect(s.fitted?.hardware).toBe(true);
      controller.applyHardware(false);
      expect(s.camera.position.distanceTo(s.controls.target)).toBeCloseTo(editorDist, 4);

      // 3. ON -> manual orbit -> OFF (keeps manual camera) -> ON -> Reset view (`frame`) -> OFF (restores mount framing).
      controller.applyHardware(true);
      s.camera.position.x += 50;
      const manualDist = s.camera.position.distanceTo(s.controls.target);
      controller.applyHardware(false);
      expect(s.camera.position.distanceTo(s.controls.target)).toBeCloseTo(manualDist, 4);
      controller.applyHardware(true);
      frame(s, s.withHardware!.mesh, STANDARD.iso);
      expect(s.fitted?.hardware).toBe(true);
      controller.applyHardware(false);
      expect(s.camera.position.distanceTo(s.controls.target)).toBeCloseTo(editorDist, 4);

      // 4. ON -> part rebuild (`applyMesh`) -> OFF restores mount framing.
      controller.applyHardware(true);
      const rebuilt = makeMount();
      controller.applyMesh({ build: "b2", motion: "m2", geometry: rebuilt.geometry, groups: rebuilt.groups, edges: EMPTY_LINES }, "sess", [], () => {});
      await vi.waitFor(() => expect(s.withHardware).not.toBeNull());
      expect(s.fitted?.hardware).toBe(true);
      controller.applyHardware(false);
      expect(s.camera.position.distanceTo(s.controls.target)).toBeCloseTo(editorDist, 4);

      // 5. Fit map paths (Fit map also draws bought hardware):
      const fitHw = makeWithHw();
      const fitView = buildView(s, fitHw.geometry, fitHw.groups, EMPTY_LINES, s.build!);
      s.fitMap = { view: fitView, stats: { pairs: [], interferingAreaMm2: 0, touchingAreaMm2: 0, closeFitAreaMm2: 0, clearAreaMm2: 0 } };
      // 5a. ON -> Fit map -> Hardware OFF -> Fit map off restores mount framing.
      controller.applyHardware(true);
      await controller.setFitMap(true);
      controller.applyHardware(false);
      await controller.setFitMap(false);
      expect(s.camera.position.distanceTo(s.controls.target)).toBeCloseTo(editorDist, 4);

      // 5b. ON -> Fit map -> Reset view -> Fit map off (stays wide while Hardware is ON) -> Hardware OFF restores mount framing.
      controller.applyHardware(true);
      await controller.setFitMap(true);
      frame(s, fitView.mesh, STANDARD.iso);
      expect(s.fitted?.hardware).toBe(true);
      await controller.setFitMap(false);
      expect(s.camera.position.distanceTo(s.controls.target)).toBeCloseTo(hwDist, 4);
      controller.applyHardware(false);
      expect(s.camera.position.distanceTo(s.controls.target)).toBeCloseTo(editorDist, 4);

      // 5c. Fit map -> Reset view -> Fit map off (Hardware never on) restores mount framing, unless manually orbited.
      await controller.setFitMap(true);
      frame(s, fitView.mesh, STANDARD.iso);
      expect(s.fitted?.hardware).toBe(true);
      await controller.setFitMap(false);
      expect(s.camera.position.distanceTo(s.controls.target)).toBeCloseTo(editorDist, 4);

      await controller.setFitMap(true);
      frame(s, fitView.mesh, STANDARD.iso);
      s.camera.position.x += 40;
      const orbitedFitDist = s.camera.position.distanceTo(s.controls.target);
      await controller.setFitMap(false);
      expect(s.camera.position.distanceTo(s.controls.target)).toBeCloseTo(orbitedFitDist, 4);
    }

    // 6. Try it enables hardware while `editing` is false: Editor's camera must not zoom out before physics saves it.
    {
      const { s, controller, editorDist } = setup(false);
      controller.applyHardware(true);
      await vi.waitFor(() => expect(s.withHardware).not.toBeNull());
      expect(s.camera.position.distanceTo(s.controls.target)).toBeCloseTo(editorDist, 4);
      expect(s.fitted?.hardware).toBeFalsy();
      controller.applyHardware(false);
      expect(s.camera.position.distanceTo(s.controls.target)).toBeCloseTo(editorDist, 4);
    }
  });
});

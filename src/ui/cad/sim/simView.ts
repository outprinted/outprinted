import * as THREE from "three";
import type { SimResult } from "../../../cad/sim/types";
import type { FaceGroup } from "../mesh";
import type { V3 } from "../measure";
import { disposeObject, vertexBodiesOf } from "../viewportScene";
import { activeCamera, type State, type ViewportHandle } from "../viewportState";
import { effectiveStress, writeStressColor, type DecodedSimFields } from "./simMath";

/**
 * Three.js WebGL renderer for interactive 3D FEA stress visualization: smooth
 * deformed stress-mapped target mesh, ghosted assembly peer bodies, translucent
 * undeformed ghost outline, and clean boundary-only clamp face outlines.
 */

export interface SimRenderInput {
  active: boolean;
  body: number;
  clampedFaceIds: readonly string[];
  result: SimResult | null;
  decoded: DecodedSimFields | null;
  /** Per-force magnitude scale multipliers (1.0 = solved magnitude) for 60 fps dragging. */
  forceScales: readonly number[];
  /** Live volume-weighted p99.5 stress (MPa) from Gauss-point superposition for colorbar normalization. */
  liveDesignStressMpa?: number;
  /** Visual bending exaggeration multiplier (0 = undeformed, 1 = true scale, >1 = exaggerated). */
  exaggerate: number;
  /** Show translucent ghost wireframe of undeformed geometry when exaggerated. */
  showGhost: boolean;
}

export interface SurfaceHit {
  face: FaceGroup;
  point: V3;
  normal: V3;
}

export interface SimVisualState {
  group: THREE.Group;
  build: string;
  body: number;
  fieldVertexCount: number;
  targetMesh: THREE.Mesh;
  ghostPeers: THREE.Mesh | null;
  ghostEdges: THREE.LineSegments;
  clampLines: THREE.LineSegments | null;
  lastClampKey: string;
  lastDeformKey: string;
  lastResult: SimResult | null;
  lastDecoded: DecodedSimFields | null;
}

/** Viewport handle shape with optional FEA methods wired by the stage coordinator. */
export type SimViewportHandle = ViewportHandle & {
  setSimRender?: (input: SimRenderInput | null) => void;
  pickSurface?: (clientX: number, clientY: number, bodyFilter?: number) => SurfaceHit | null;
};

type SimState = State & { sim?: SimVisualState | null };

function buildSimVisual(s: SimState, body: number, decoded: DecodedSimFields): SimVisualState | null {
  const main = s.main;
  if (!main) return null;
  const clip = s.section.on ? [s.section.clip] : [];

  // 1. Subdivided smooth deformed target mesh for continuous bending and stress gradients.
  const geom = new THREE.BufferGeometry();
  geom.setAttribute("position", new THREE.BufferAttribute(decoded.positions.slice(), 3));
  geom.setAttribute("normal", new THREE.BufferAttribute(decoded.normals.slice(), 3));
  geom.setAttribute("color", new THREE.BufferAttribute(new Float32Array(decoded.vertexCount * 3).fill(0.25), 3));
  geom.setIndex(new THREE.BufferAttribute(decoded.indices.slice(), 1));

  const targetMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    metalness: 0.04,
    roughness: 0.45,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 1,
    clippingPlanes: clip,
  });
  // Subtle crease highlights on the deformed surface without exposing interior triangle soup.
  targetMat.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      "#include <opaque_fragment>",
      `\tfloat simCrease = smoothstep(0.22, 0.68, length(fwidth(geometryNormal)));\n\toutgoingLight += vec3(0.06) * simCrease;\n#include <opaque_fragment>`,
    );
  };
  targetMat.customProgramCacheKey = () => "cad-sim-stress";
  const targetMesh = new THREE.Mesh(geom, targetMat);

  // 2. Ghosted non-simulated assembly peer bodies.
  const srcGeom = main.mesh.geometry;
  const srcPos = srcGeom.getAttribute("position") as THREE.BufferAttribute;
  const srcNorm = srcGeom.getAttribute("normal") as THREE.BufferAttribute;
  const srcIdx = srcGeom.getIndex()!;
  let ghostPeers: THREE.Mesh | null = null;
  const otherGroups = main.groups.filter((g) => g.body !== body);
  if (otherGroups.length > 0) {
    const pg = new THREE.BufferGeometry();
    pg.setAttribute("position", new THREE.BufferAttribute(new Float32Array(srcPos.array as Float32Array), 3));
    pg.setAttribute("normal", new THREE.BufferAttribute(new Float32Array(srcNorm.array as Float32Array), 3));
    pg.setIndex(new THREE.BufferAttribute(new Uint32Array(srcIdx.array as Uint32Array), 1));
    for (const g of otherGroups) pg.addGroup(g.start, g.count, 0);
    const peerMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(0x94a3b8),
      metalness: 0.0,
      roughness: 0.85,
      transparent: true,
      opacity: 0.1,
      depthWrite: false,
      side: THREE.FrontSide,
      clippingPlanes: clip,
    });
    ghostPeers = new THREE.Mesh(pg, peerMat);
  }

  // 3. Undeformed feature edge ghost wireframe of the target body.
  const restPos = srcPos.array as Float32Array;
  const vb = vertexBodiesOf(main);
  const rawLines = main.chains.lines;
  const keptVerts: number[] = [];
  for (let i = 0; i < rawLines.length; i += 2) {
    const a = rawLines[i]!;
    const b = rawLines[i + 1]!;
    if (vb[a] === body || vb[b] === body) {
      keptVerts.push(
        restPos[a * 3]!,
        restPos[a * 3 + 1]!,
        restPos[a * 3 + 2]!,
        restPos[b * 3]!,
        restPos[b * 3 + 1]!,
        restPos[b * 3 + 2]!,
      );
    }
  }
  const ghostGeom = new THREE.BufferGeometry();
  ghostGeom.setAttribute("position", new THREE.BufferAttribute(new Float32Array(keptVerts), 3));
  const ghostMat = new THREE.LineBasicMaterial({
    color: 0xbae6fd,
    transparent: true,
    opacity: 0.34,
    depthWrite: false,
    clippingPlanes: clip,
  });
  const ghostEdges = new THREE.LineSegments(ghostGeom, ghostMat);
  ghostEdges.visible = false;

  const group = new THREE.Group();
  group.name = "cad-sim-group";
  group.add(targetMesh, ghostEdges);
  if (ghostPeers) group.add(ghostPeers);
  s.scene.add(group);

  return {
    group,
    build: main.build,
    body,
    fieldVertexCount: decoded.vertexCount,
    targetMesh,
    ghostPeers,
    ghostEdges,
    clampLines: null,
    lastClampKey: "",
    lastDeformKey: "",
    lastResult: null,
    lastDecoded: null,
  };
}

/** Extract only boundary edges (belonging to one triangle of the clamped face) so no interior diagonal soup appears. */
function updateClampHighlight(s: SimState, sim: SimVisualState, faceIds: readonly string[]) {
  const key = faceIds.join("|");
  if (key === sim.lastClampKey) return;
  sim.lastClampKey = key;
  if (sim.clampLines) {
    sim.group.remove(sim.clampLines);
    disposeObject(sim.clampLines);
    sim.clampLines = null;
  }
  const main = s.main;
  if (!main || !faceIds.length) return;
  const fset = new Set(faceIds);
  const idx = main.mesh.geometry.getIndex()!.array;
  const pos = (main.mesh.geometry.getAttribute("position") as THREE.BufferAttribute).array as Float32Array;

  const edgeCounts = new Map<string, { a: number; b: number; count: number }>();
  const addEdge = (u: number, v: number) => {
    const ka = `${Math.round(pos[u * 3]! * 100)},${Math.round(pos[u * 3 + 1]! * 100)},${Math.round(pos[u * 3 + 2]! * 100)}`;
    const kb = `${Math.round(pos[v * 3]! * 100)},${Math.round(pos[v * 3 + 1]! * 100)},${Math.round(pos[v * 3 + 2]! * 100)}`;
    const ek = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
    const entry = edgeCounts.get(ek);
    if (entry) entry.count++;
    else edgeCounts.set(ek, { a: u, b: v, count: 1 });
  };

  for (const g of main.groups) {
    if (!fset.has(g.faceId)) continue;
    for (let i = g.start; i < g.start + g.count; i += 3) {
      const a = idx[i]!;
      const b = idx[i + 1]!;
      const c = idx[i + 2]!;
      addEdge(a, b);
      addEdge(b, c);
      addEdge(c, a);
    }
  }
  const segs: number[] = [];
  for (const { a, b, count } of edgeCounts.values()) {
    if (count !== 1) continue;
    segs.push(pos[a * 3]!, pos[a * 3 + 1]!, pos[a * 3 + 2]!, pos[b * 3]!, pos[b * 3 + 1]!, pos[b * 3 + 2]!);
  }
  if (!segs.length) return;
  const cg = new THREE.BufferGeometry();
  cg.setAttribute("position", new THREE.BufferAttribute(new Float32Array(segs), 3));
  const cm = new THREE.LineBasicMaterial({
    color: 0xe0f2fe,
    transparent: true,
    opacity: 0.72,
    depthTest: true,
    toneMapped: false,
    clippingPlanes: s.section.on ? [s.section.clip] : [],
  });
  sim.clampLines = new THREE.LineSegments(cg, cm);
  sim.clampLines.renderOrder = 4;
  sim.group.add(sim.clampLines);
}

/** Dispose simulation Three.js objects and restore the main viewport mesh. */
export function disposeSimRender(s: SimState) {
  const sim = s.sim;
  if (!sim) return;
  s.scene.remove(sim.group);
  disposeObject(sim.targetMesh);
  if (sim.ghostPeers) disposeObject(sim.ghostPeers);
  disposeObject(sim.ghostEdges);
  if (sim.clampLines) disposeObject(sim.clampLines);
  s.sim = null;
  if (s.shown) {
    s.shown.mesh.visible = true;
    s.shown.edges.visible = !s.finishes;
  }
  s.redraw();
}

/** Update the 3D deformed stress heatmap mesh, ghost reference, and boundary clamp highlight. */
export function syncSimRender(s: SimState, input: SimRenderInput | null) {
  if (!input?.active || !s.main) {
    if (s.sim) disposeSimRender(s);
    return;
  }

  if (!input.result || !input.decoded || input.decoded.vertexCount === 0) {
    if (s.sim) disposeSimRender(s);
    if (s.shown) {
      s.shown.mesh.visible = true;
      s.shown.edges.visible = !s.finishes;
    }
    s.redraw();
    return;
  }

  const { decoded, result, forceScales, exaggerate, showGhost } = input;
  if (!s.sim || s.sim.build !== s.main.build || s.sim.body !== input.body || s.sim.fieldVertexCount !== decoded.vertexCount) {
    if (s.sim) disposeSimRender(s);
    s.sim = buildSimVisual(s, input.body, decoded);
  }
  const sim = s.sim;
  if (!sim) return;

  for (const v of s.views) {
    v.mesh.visible = false;
    v.edges.visible = false;
  }
  sim.group.visible = true;

  updateClampHighlight(s, sim, input.clampedFaceIds);

  const liveDesign = input.liveDesignStressMpa ?? result.metrics.designStressMpa;
  const forceSig = result.forces.map((f) => `${f.id}:${f.magnitudeN}`).join("|");
  const deformKey = `${result.build}:${result.body}:${result.material.limitMpa}:${liveDesign.toFixed(3)}:${exaggerate.toFixed(3)}:${forceSig}:${forceScales.map((x) => x.toFixed(4)).join(",")}`;
  if (sim.lastResult !== result || sim.lastDecoded !== decoded || deformKey !== sim.lastDeformKey) {
    sim.lastResult = result;
    sim.lastDecoded = decoded;
    sim.lastDeformKey = deformKey;
    const posAttr = sim.targetMesh.geometry.getAttribute("position") as THREE.BufferAttribute;
    const colAttr = sim.targetMesh.geometry.getAttribute("color") as THREE.BufferAttribute;
    const posArr = posAttr.array as Float32Array;
    const colArr = colAttr.array as Float32Array;

    const { vertexCount: V, forceCount: F, positions, displacements, stresses } = decoded;
    const limit = Math.max(1e-3, result.material.limitMpa);
    const brittle = result.material.brittle;

    const effVals = new Float32Array(V);
    let maxEff = 0;
    for (let v = 0; v < V; v++) {
      const o = v * 3;
      let ux = 0;
      let uy = 0;
      let uz = 0;
      let sxx = 0;
      let syy = 0;
      let szz = 0;
      let sxy = 0;
      let syz = 0;
      let szx = 0;
      for (let f = 0; f < F; f++) {
        const sc = forceScales[f] ?? 1;
        const dOff = (f * V + v) * 3;
        ux += sc * displacements[dOff]!;
        uy += sc * displacements[dOff + 1]!;
        uz += sc * displacements[dOff + 2]!;
        const sOff = (f * V + v) * 6;
        sxx += sc * stresses[sOff]!;
        syy += sc * stresses[sOff + 1]!;
        szz += sc * stresses[sOff + 2]!;
        sxy += sc * stresses[sOff + 3]!;
        syz += sc * stresses[sOff + 4]!;
        szx += sc * stresses[sOff + 5]!;
      }
      posArr[o] = positions[o]! + ux * exaggerate;
      posArr[o + 1] = positions[o + 1]! + uy * exaggerate;
      posArr[o + 2] = positions[o + 2]! + uz * exaggerate;
      const eff = effectiveStress(sxx, syy, szz, sxy, syz, szx, brittle);
      effVals[v] = eff;
      if (eff > maxEff) maxEff = eff;
    }

    const colorCeil = Math.min(limit, Math.max(maxEff * 0.92, liveDesign, 1e-3));
    for (let v = 0; v < V; v++) {
      writeStressColor(maxEff <= 1e-9 ? 0 : effVals[v]! / colorCeil, colArr, v * 3);
    }

    posAttr.needsUpdate = true;
    colAttr.needsUpdate = true;
  }

  sim.ghostEdges.visible = showGhost && exaggerate > 0.01;
  s.redraw();
}

/** Sync section clipping planes onto active simulation materials when the user toggles Section cut. */
export function syncSimSection(s: SimState) {
  const sim = s.sim;
  if (!sim) return;
  const clip = s.section.on ? [s.section.clip] : [];
  for (const m of [sim.targetMesh.material].flat()) m.clippingPlanes = clip;
  if (sim.ghostPeers) for (const m of [sim.ghostPeers.material].flat()) m.clippingPlanes = clip;
  (sim.ghostEdges.material as THREE.LineBasicMaterial).clippingPlanes = clip;
  if (sim.clampLines) (sim.clampLines.material as THREE.LineBasicMaterial).clippingPlanes = clip;
}

/** Raycast against the undeformed main mesh (even while the deformed simulation mesh is displayed). */
export function pickMainSurface(s: SimState, clientX: number, clientY: number, bodyFilter?: number): SurfaceHit | null {
  const main = s.main;
  if (!main) return null;
  const rect = s.renderer.domElement.getBoundingClientRect();
  const ndc = new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
  const ray = new THREE.Raycaster();
  ray.setFromCamera(ndc, activeCamera(s));
  const wasVisible = main.mesh.visible;
  main.mesh.visible = true;
  let hits = ray.intersectObject(main.mesh, false);
  main.mesh.visible = wasVisible;
  if (s.section.on) hits = hits.filter((h) => s.section.clip.distanceToPoint(h.point) >= 0);
  for (const h of hits) {
    if (h.faceIndex === undefined || h.faceIndex === null) continue;
    const triI = h.faceIndex * 3;
    const face = main.groups.find((g) => triI >= g.start && triI < g.start + g.count);
    if (!face) continue;
    if (bodyFilter !== undefined && face.body !== bodyFilter) continue;
    const n = h.face?.normal ?? new THREE.Vector3(0, 0, 1);
    return {
      face,
      point: [Math.round(h.point.x * 100) / 100, Math.round(h.point.y * 100) / 100, Math.round(h.point.z * 100) / 100],
      normal: [Math.round(n.x * 10000) / 10000, Math.round(n.y * 10000) / 10000, Math.round(n.z * 10000) / 10000],
    };
  }
  return null;
}

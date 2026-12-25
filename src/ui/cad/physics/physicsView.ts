import * as THREE from "three";
import { IDENTITY } from "../../../cad/moves";
import { eulerDegToQuat } from "../../../cad/physics/inertia";
import type {
  CollisionHull,
  CollisionPrimitive,
  CompiledBody,
  CompiledPhysicsScene,
  DeclaredProp,
  InitialPenetration,
  Vec3,
} from "../../../cad/physics/types";
import type { GrabLine, PhysicsSnapshot } from "../../../cad/physics/sim";
import { faceForTriangle } from "../mesh";
import { rayAt } from "../viewportDraw";
import { seen, showPart } from "../viewportPose";
import { frameBox, lookedFrom } from "../viewportScene";
import { activeCamera, type State } from "../viewportState";
import {
  createPhysicsGizmoRig,
  gizmoViewDir,
  hideDropPlumbGuide,
  pickGizmoHandle,
  scalePhysicsGizmo,
  setGizmoHighlight,
  startGizmoDrag,
  updateDropPlumbGuide,
  updateGizmoDrag,
  type GizmoDragSession,
  type GizmoHandleId,
  type PhysicsGizmoRig,
} from "./physicsGizmo";

export type { GizmoDragSession, GizmoHandleId };

/**
 * Three.js viewport integration for MuJoCo `Try it` physics:
 * - Drives the viewport's existing `applyBodyTransforms` as a mutually exclusive
 *   pose source while pinning the floor grid in world space at `floorZ`.
 * - Adds real-time soft directional shadows onto CAD solids, props, and floor.
 * - Renders functional test props, translucent `Collision shapes` debug hulls
 *   (with crimson highlight on initial penetrations), 3D spring grab tether,
 *   Click-to-Hold 3D Move/Rotate Gizmo, vertical drop-plumb alignment guide,
 *   and subtle CAD rest-pose ghost silhouettes during free-body dragging.
 */

export interface PhysicsVisualState {
  active: boolean;
  scene: CompiledPhysicsScene;
  floorZ: number;
  moves: Array<number[] | null>;
  showCollisions: boolean;
  rootGroup: THREE.Group;
  shadowLight: THREE.DirectionalLight;
  shadowTarget: THREE.Object3D;
  prevLampIntensities: Array<{ light: THREE.Light; intensity: number }>;
  floorPlane: THREE.Mesh;
  floorShadow: THREE.Mesh;
  propsGroup: THREE.Group;
  propMeshes: Map<string, THREE.Mesh>;
  collisionGroup: THREE.Group;
  collisionNodes: Map<string, THREE.Object3D>;
  collisionMaterials: {
    okFill: THREE.MeshBasicMaterial;
    okWire: THREE.LineBasicMaterial;
    fixedFill: THREE.MeshBasicMaterial;
    fixedWire: THREE.LineBasicMaterial;
    badFill: THREE.MeshBasicMaterial;
    badWire: THREE.LineBasicMaterial;
  };
  restGhostGroup: THREE.Group;
  restGhostBodyId: string | null;
  restGhostCache: Map<string, THREE.Group>;
  restGhostSourceGeom: THREE.BufferGeometry | null;
  restGhostMaterials: {
    fill: THREE.MeshBasicMaterial;
    wire: THREE.LineBasicMaterial;
  };
  grabGroup: THREE.Group;
  grabLine: THREE.Line;
  grabAnchorDot: THREE.Mesh;
  grabTargetDot: THREE.Mesh;
  gizmoRig: PhysicsGizmoRig;
  lastGrabLine: GrabLine | null;
  solidToBody: Map<number, CompiledBody>;
  meshToProp: Map<THREE.Object3D, DeclaredProp>;
}

function decodeB64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function applyRowMajor3x4(obj: THREE.Object3D, m: readonly number[]) {
  obj.matrixAutoUpdate = false;
  obj.matrix.set(
    m[0]!, m[1]!, m[2]!, m[3]!,
    m[4]!, m[5]!, m[6]!, m[7]!,
    m[8]!, m[9]!, m[10]!, m[11]!,
    0, 0, 0, 1,
  );
  obj.matrixWorldNeedsUpdate = true;
}

function buildPrimitiveGeometry(prim: CollisionPrimitive): THREE.BufferGeometry {
  if (prim.kind === "box") {
    return new THREE.BoxGeometry(prim.size[0] * 2, prim.size[1] * 2, prim.size[2] * 2);
  }
  if (prim.kind === "cylinder") {
    const g = new THREE.CylinderGeometry(prim.radius, prim.radius, prim.halfHeight * 2, 24);
    g.rotateX(Math.PI / 2); // Align Three.js Y-axis cylinder with MuJoCo Z-axis cylinder.
    return g;
  }
  if (prim.kind === "capsule") {
    const g = new THREE.CapsuleGeometry(prim.radius, prim.halfHeight * 2, 8, 20);
    g.rotateX(Math.PI / 2); // Align Three.js Y-axis capsule with MuJoCo Z-axis capsule.
    return g;
  }
  return new THREE.SphereGeometry(prim.radius, 20, 16);
}

function buildPropGeometry(p: DeclaredProp): THREE.BufferGeometry {
  if (p.kind === "box") {
    return new THREE.BoxGeometry((p.size[0] ?? 10) * 2, (p.size[1] ?? 10) * 2, (p.size[2] ?? 10) * 2);
  }
  if (p.kind === "cylinder") {
    const g = new THREE.CylinderGeometry(p.size[0] ?? 5, p.size[0] ?? 5, (p.size[1] ?? 20) * 2, 28);
    g.rotateX(Math.PI / 2);
    return g;
  }
  if (p.kind === "capsule") {
    const g = new THREE.CapsuleGeometry(p.size[0] ?? 4, (p.size[1] ?? 40) * 2, 10, 24);
    g.rotateX(Math.PI / 2);
    return g;
  }
  return new THREE.SphereGeometry(p.size[0] ?? 8, 24, 18);
}

function buildHullGeometry(hull: CollisionHull): THREE.BufferGeometry {
  const vb = decodeB64(hull.vertsB64);
  const fb = decodeB64(hull.facesB64);
  const verts = new Float32Array(vb.buffer, vb.byteOffset, hull.vertCount * 3);
  const faces = new Uint32Array(fb.buffer, fb.byteOffset, hull.triCount * 3);
  const geom = new THREE.BufferGeometry();
  geom.setAttribute("position", new THREE.BufferAttribute(verts, 3));
  geom.setIndex(new THREE.BufferAttribute(faces, 1));
  geom.computeVertexNormals();
  return geom;
}

function disposeGroup(group: THREE.Object3D) {
  const geoms = new Set<THREE.BufferGeometry>();
  const mats = new Set<THREE.Material>();
  group.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (mesh.geometry) geoms.add(mesh.geometry);
    const mat = mesh.material;
    if (Array.isArray(mat)) {
      for (const m of mat) mats.add(m);
    } else if (mat) {
      mats.add(mat);
    }
  });
  for (const g of geoms) g.dispose();
  for (const m of mats) m.dispose();
}

function addPrimitiveMesh(
  parent: THREE.Object3D,
  prim: CollisionPrimitive,
  fillMat: THREE.Material,
  wireMat: THREE.LineBasicMaterial,
) {
  const geom = buildPrimitiveGeometry(prim);
  const holder = new THREE.Group();
  holder.position.set(prim.pos[0], prim.pos[1], prim.pos[2]);
  if ("quat" in prim && prim.quat) {
    holder.quaternion.set(prim.quat[1], prim.quat[2], prim.quat[3], prim.quat[0]);
  } else if ("eulerDeg" in prim && prim.eulerDeg) {
    const d2r = Math.PI / 180;
    holder.rotation.set(prim.eulerDeg[0] * d2r, prim.eulerDeg[1] * d2r, prim.eulerDeg[2] * d2r, "XYZ");
  }
  const mesh = new THREE.Mesh(geom, fillMat);
  mesh.renderOrder = 4;
  const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geom, 24), wireMat);
  edges.renderOrder = 5;
  holder.add(mesh, edges);
  parent.add(holder);
}

function computePhysicsBounds(s: State, scene: CompiledPhysicsScene, moves: ReadonlyArray<number[] | null>, propMeshes?: Map<string, THREE.Mesh>): THREE.Box3 {
  const box = new THREE.Box3();
  const base = (s.hardware && s.withHardware) || s.main;
  const solidBoxes = new Map<number, THREE.Box3>();
  if (base) {
    const pos = base.mesh.geometry.getAttribute("position") as THREE.BufferAttribute | undefined;
    const idx = base.mesh.geometry.getIndex();
    if (pos && idx && base.groups.length > 0) {
      const v = new THREE.Vector3();
      for (const g of base.groups) {
        let sb = solidBoxes.get(g.body);
        if (!sb) {
          sb = new THREE.Box3();
          solidBoxes.set(g.body, sb);
        }
        for (let i = g.start, end = g.start + g.count; i < end; i++) {
          const vi = idx.getX(i);
          v.fromBufferAttribute(pos, vi);
          sb.expandByPoint(v);
        }
      }
    }
    base.mesh.geometry.computeBoundingBox();
    if (base.mesh.geometry.boundingBox) box.union(base.mesh.geometry.boundingBox);
  }

  const bodyBoxes = new Map<string, THREE.Box3>();
  for (const b of scene.bodies) {
    const bb = new THREE.Box3();
    for (const sIdx of b.solids) {
      const sb = solidBoxes.get(sIdx);
      if (sb) bb.union(sb);
    }
    if (!bb.isEmpty()) {
      bodyBoxes.set(b.id, bb);
      const liveM = b.solids.length > 0 ? moves[b.solids[0]!] : null;
      if (liveM) {
        expandBoxByCorners(box, bb, (pt) => {
          const x = pt.x;
          const y = pt.y;
          const z = pt.z;
          pt.set(
            liveM[0]! * x + liveM[1]! * y + liveM[2]! * z + liveM[3]!,
            liveM[4]! * x + liveM[5]! * y + liveM[6]! * z + liveM[7]!,
            liveM[8]! * x + liveM[9]! * y + liveM[10]! * z + liveM[11]!,
          );
        });
      }
    }
  }

  const bodyById = new Map(scene.bodies.map((b) => [b.id, b]));
  for (const sp of scene.spawnPoses) {
    for (const [bid, spec] of Object.entries(sp.poses)) {
      const b = bodyById.get(bid);
      if (!b) continue;
      const bb = bodyBoxes.get(bid);
      const qArr = eulerDegToQuat(spec.rotDeg);
      const q = new THREE.Quaternion(qArr[1], qArr[2], qArr[3], qArr[0]);
      const com = new THREE.Vector3(b.com[0], b.com[1], b.com[2]);
      const off = new THREE.Vector3(spec.offsetMm[0], spec.offsetMm[1], spec.offsetMm[2]);
      if (bb) {
        expandBoxByCorners(box, bb, (pt) => {
          pt.sub(com).applyQuaternion(q).add(com).add(off);
        });
      } else {
        box.expandByPoint(com.clone().add(off));
      }
    }
  }

  for (const prop of scene.props) {
    const r =
      prop.kind === "box"
        ? Math.hypot(prop.size[0] ?? 10, prop.size[1] ?? 10, prop.size[2] ?? 10)
        : Math.hypot(prop.size[0] ?? 5, prop.size[1] ?? 0);
    const liveMesh = propMeshes?.get(prop.id);
    const px = liveMesh ? liveMesh.matrix.elements[12]! : prop.pos[0];
    const py = liveMesh ? liveMesh.matrix.elements[13]! : prop.pos[1];
    const pz = liveMesh ? liveMesh.matrix.elements[14]! : prop.pos[2];
    box.expandByPoint(new THREE.Vector3(px - r, py - r, Math.max(scene.floorZ, pz - r)));
    box.expandByPoint(new THREE.Vector3(px + r, py + r, pz + r));
  }
  return box;
}

export function mountPhysicsScene(
  s: State,
  scene: CompiledPhysicsScene,
  penetrations: readonly InitialPenetration[],
  showCollisions: boolean,
  preserveCamera = false,
) {
  disposePhysicsScene(s);

  const rootGroup = new THREE.Group();
  rootGroup.name = "physics-root";

  const initialBounds = computePhysicsBounds(s, scene, []);
  const center = initialBounds.isEmpty() ? new THREE.Vector3(0, 0, scene.floorZ) : initialBounds.getCenter(new THREE.Vector3());
  const extent = initialBounds.isEmpty() ? new THREE.Vector3(160, 160, 160) : initialBounds.getSize(new THREE.Vector3());
  const shadowSpan = Math.max(160, Math.max(extent.x, extent.y, extent.z) * 0.95);

  // Studio shadow-casting overhead key light framed tightly to the scene so moving bodies cast crisp soft shadows onto desks, stands, and floor.
  const prevLampIntensities = s.lamps.map((l) => ({ light: l.light, intensity: l.light.intensity }));
  // Rebalance default studio lamps while our shadow-casting key light takes over so dark parts stay legible and contact shadows stay crisp.
  const hemiLamp = s.lamps[0]?.light;
  const unshadowedKey = s.lamps[1]?.light;
  const rimLamp = s.lamps[2]?.light;
  if (hemiLamp) hemiLamp.intensity *= 1.18;
  if (unshadowedKey) unshadowedKey.intensity *= 0.48;
  if (rimLamp) rimLamp.intensity *= 1.25;

  const shadowTarget = new THREE.Object3D();
  shadowTarget.position.copy(center);
  const shadowLight = new THREE.DirectionalLight(0xfffaf3, 1.85);
  shadowLight.position.set(center.x + shadowSpan * 0.48, center.y - shadowSpan * 0.56, center.z + shadowSpan * 1.65);
  shadowLight.target = shadowTarget;
  shadowLight.castShadow = true;
  shadowLight.shadow.mapSize.set(2048, 2048);
  shadowLight.shadow.camera.left = -shadowSpan;
  shadowLight.shadow.camera.right = shadowSpan;
  shadowLight.shadow.camera.top = shadowSpan;
  shadowLight.shadow.camera.bottom = -shadowSpan;
  shadowLight.shadow.camera.near = Math.max(10, shadowSpan * 0.25);
  shadowLight.shadow.camera.far = shadowSpan * 4.5;
  shadowLight.shadow.bias = -0.0005;
  shadowLight.shadow.normalBias = 0.4;
  shadowLight.shadow.radius = 2.6;
  rootGroup.add(shadowLight, shadowTarget);

  // Subtle matte studio table disk + real shadow catcher pinned cleanly at z = floorZ so parts feel grounded.
  const floorRadius = Math.max(460, shadowSpan * 2.2);
  const floorGeom = new THREE.CircleGeometry(floorRadius, 64);
  const floorMat = new THREE.MeshStandardMaterial({
    color: 0x1c2129,
    roughness: 0.94,
    metalness: 0.02,
    transparent: true,
    opacity: 0.78,
    depthWrite: false,
  });
  const floorPlane = new THREE.Mesh(floorGeom, floorMat);
  floorPlane.position.set(center.x, center.y, scene.floorZ - 0.12);
  floorPlane.receiveShadow = true;
  floorPlane.renderOrder = -3;

  const floorShadow = new THREE.Mesh(
    new THREE.CircleGeometry(floorRadius, 64),
    new THREE.ShadowMaterial({ opacity: 0.42, depthWrite: false }),
  );
  floorShadow.position.set(center.x, center.y, scene.floorZ - 0.04);
  floorShadow.receiveShadow = true;
  floorShadow.renderOrder = -2;
  rootGroup.add(floorPlane, floorShadow);

  const propsGroup = new THREE.Group();
  const propMeshes = new Map<string, THREE.Mesh>();
  const meshToProp = new Map<THREE.Object3D, DeclaredProp>();
  for (const p of scene.props) {
    const geom = buildPropGeometry(p);
    const mat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(p.color),
      roughness: 0.42,
      metalness: 0.06,
    });
    const mesh = new THREE.Mesh(geom, mat);
    mesh.name = p.id;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    const d2r = Math.PI / 180;
    const q = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(p.eulerDeg[0] * d2r, p.eulerDeg[1] * d2r, p.eulerDeg[2] * d2r, "XYZ"),
    );
    const m4 = new THREE.Matrix4().compose(new THREE.Vector3(p.pos[0], p.pos[1], p.pos[2]), q, new THREE.Vector3(1, 1, 1));
    const e = m4.elements;
    applyRowMajor3x4(mesh, [e[0]!, e[4]!, e[8]!, e[12]!, e[1]!, e[5]!, e[9]!, e[13]!, e[2]!, e[6]!, e[10]!, e[14]!]);
    propsGroup.add(mesh);
    propMeshes.set(p.id, mesh);
    meshToProp.set(mesh, p);
  }
  rootGroup.add(propsGroup);

  // Build collision-shape debug overlay for every CAD body + prop (crimson highlight on overlapping bodies).
  const badLabels = new Set<string>();
  for (const pen of penetrations) {
    badLabels.add(pen.bodyA);
    badLabels.add(pen.bodyB);
  }
  const collisionGroup = new THREE.Group();
  collisionGroup.visible = showCollisions || penetrations.length > 0;
  const collisionNodes = new Map<string, THREE.Object3D>();

  const okFill = new THREE.MeshBasicMaterial({
    color: 0x10b981,
    transparent: true,
    opacity: 0.14,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const okWire = new THREE.LineBasicMaterial({ color: 0x34d399, transparent: true, opacity: 0.72, toneMapped: false });
  const fixedFill = new THREE.MeshBasicMaterial({
    color: 0x38bdf8,
    transparent: true,
    opacity: 0.1,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const fixedWire = new THREE.LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.55, toneMapped: false });
  const badFill = new THREE.MeshBasicMaterial({
    color: 0xef4444,
    transparent: true,
    opacity: 0.24,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const badWire = new THREE.LineBasicMaterial({ color: 0xf87171, transparent: true, opacity: 0.92, toneMapped: false });

  for (const b of scene.bodies) {
    const node = new THREE.Group();
    const isBad = badLabels.has(b.label);
    const fill = isBad ? badFill : b.fixed ? fixedFill : okFill;
    const wire = isBad ? badWire : b.fixed ? fixedWire : okWire;
    for (const prim of b.primitives) {
      addPrimitiveMesh(node, prim, fill, wire);
    }
    for (const hull of b.hulls) {
      const geom = buildHullGeometry(hull);
      const mesh = new THREE.Mesh(geom, fill);
      mesh.renderOrder = 4;
      const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geom, 20), wire);
      edges.renderOrder = 5;
      node.add(mesh, edges);
    }
    collisionGroup.add(node);
    collisionNodes.set(b.id, node);
  }
  for (const p of scene.props) {
    const node = new THREE.Group();
    const isBad = badLabels.has(p.label);
    const geom = buildPropGeometry(p);
    const mesh = new THREE.Mesh(geom, isBad ? badFill : okFill);
    mesh.renderOrder = 4;
    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geom, 20), isBad ? badWire : okWire);
    edges.renderOrder = 5;
    node.add(mesh, edges);
    collisionGroup.add(node);
    collisionNodes.set(p.id, node);
  }
  rootGroup.add(collisionGroup);

  // Subtle CAD rest-pose ghost silhouette shown as a visual depth reference while grabbing displaced free bodies.
  const restGhostGroup = new THREE.Group();
  restGhostGroup.name = "physics-rest-ghost";
  restGhostGroup.visible = false;
  const restGhostMaterials = {
    fill: new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.13,
      depthWrite: false,
      side: THREE.DoubleSide,
    }),
    wire: new THREE.LineBasicMaterial({
      color: 0x7dd3fc,
      transparent: true,
      opacity: 0.35,
      depthWrite: false,
      toneMapped: false,
    }),
  };
  rootGroup.add(restGhostGroup);

  // 3D spring grab tether + anchor/target indicators.
  const grabGroup = new THREE.Group();
  grabGroup.visible = false;
  const lineGeom = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]);
  const grabLine = new THREE.Line(
    lineGeom,
    new THREE.LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.95, depthTest: false, toneMapped: false }),
  );
  grabLine.renderOrder = 10;
  const dotGeom = new THREE.SphereGeometry(2.6, 14, 12);
  const grabAnchorDot = new THREE.Mesh(dotGeom, new THREE.MeshBasicMaterial({ color: 0xf59e0b, depthTest: false, toneMapped: false }));
  const grabTargetDot = new THREE.Mesh(dotGeom, new THREE.MeshBasicMaterial({ color: 0x38bdf8, depthTest: false, toneMapped: false }));
  grabAnchorDot.renderOrder = 11;
  grabTargetDot.renderOrder = 11;
  grabGroup.add(grabLine, grabAnchorDot, grabTargetDot);
  rootGroup.add(grabGroup);

  // 3D Click-to-Hold Move+Rotate Gizmo & Vertical Drop-Plumb Guide.
  const gizmoRig = createPhysicsGizmoRig();
  rootGroup.add(gizmoRig.root);

  const solidToBody = new Map<number, CompiledBody>();
  for (const b of scene.bodies) {
    for (const sIdx of b.solids) solidToBody.set(sIdx, b);
  }

  s.scene.add(rootGroup);
  s.physics = {
    active: true,
    scene,
    floorZ: scene.floorZ,
    moves: new Array<number[] | null>(scene.solidCount).fill(null),
    showCollisions: showCollisions || penetrations.length > 0,
    rootGroup,
    shadowLight,
    shadowTarget,
    prevLampIntensities,
    floorPlane,
    floorShadow,
    propsGroup,
    propMeshes,
    collisionGroup,
    collisionNodes,
    collisionMaterials: { okFill, okWire, fixedFill, fixedWire, badFill, badWire },
    restGhostGroup,
    restGhostBodyId: null,
    restGhostCache: new Map(),
    restGhostSourceGeom: null,
    restGhostMaterials,
    grabGroup,
    grabLine,
    grabAnchorDot,
    grabTargetDot,
    gizmoRig,
    lastGrabLine: null,
    solidToBody,
    meshToProp,
  };
  showPart(s);
  if (!preserveCamera) framePhysicsScene(s);
  s.redraw();
}

function expandBoxByCorners(target: THREE.Box3, src: THREE.Box3, mapCorner: (v: THREE.Vector3) => void) {
  const xs = [src.min.x, src.max.x];
  const ys = [src.min.y, src.max.y];
  const zs = [src.min.z, src.max.z];
  const pt = new THREE.Vector3();
  for (const x of xs) {
    for (const y of ys) {
      for (const z of zs) {
        pt.set(x, y, z);
        mapCorner(pt);
        target.expandByPoint(pt);
      }
    }
  }
}

/** Frame all visible CAD bodies (live poses + exact rotated spawn poses) and live props cleanly. */
export function framePhysicsScene(s: State, from?: [number, number, number]) {
  const p = s.physics;
  if (!p?.active) return;
  const box = computePhysicsBounds(s, p.scene, p.moves, p.propMeshes);
  if (box.isEmpty()) return;
  const size = box.getSize(new THREE.Vector3());
  const pad = Math.max(12, Math.max(size.x, size.y, size.z) * 0.14);
  box.expandByScalar(pad);
  frameBox(s, box, from ?? lookedFrom(s));
}

/** Update collision-overlay highlighting dynamically when switching poses or checking overlaps. */
export function updatePhysicsPenetrations(s: State, penetrations: readonly InitialPenetration[]) {
  const p = s.physics;
  if (!p?.active) return;
  const badLabels = new Set<string>();
  for (const pen of penetrations) {
    badLabels.add(pen.bodyA);
    badLabels.add(pen.bodyB);
  }
  const { okFill, okWire, fixedFill, fixedWire, badFill, badWire } = p.collisionMaterials;
  const recolor = (node: THREE.Object3D, fill: THREE.Material, wire: THREE.LineBasicMaterial) => {
    node.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        (obj as THREE.Mesh).material = fill;
      } else if ((obj as THREE.LineSegments).isLineSegments) {
        (obj as THREE.LineSegments).material = wire;
      }
    });
  };
  for (const b of p.scene.bodies) {
    const node = p.collisionNodes.get(b.id);
    if (!node) continue;
    const isBad = badLabels.has(b.label);
    recolor(node, isBad ? badFill : b.fixed ? fixedFill : okFill, isBad ? badWire : b.fixed ? fixedWire : okWire);
  }
  for (const prop of p.scene.props) {
    const node = p.collisionNodes.get(prop.id);
    if (!node) continue;
    const isBad = badLabels.has(prop.label);
    recolor(node, isBad ? badFill : okFill, isBad ? badWire : okWire);
  }
  s.redraw();
}

const _downRay = new THREE.Raycaster();
const _downDir = new THREE.Vector3(0, 0, -1);

/** Cast a vertical plumb ray downward from the held/dragged body onto fixed CAD surfaces (cradle pocket, desk top) or floor. */
function updatePhysicsDropGuide(s: State, p: PhysicsVisualState, line: GrabLine | null) {
  if (!line || line.mode !== "free6dof") {
    hideDropPlumbGuide(p.gizmoRig);
    return;
  }
  const heldBody = p.scene.bodies.find((b) => b.id === line.bodyId);
  const heldSolids = new Set<number>(heldBody?.solids ?? []);
  const refX = line.bodyComMm[0];
  const refY = line.bodyComMm[1];

  // Start the vertical probe slightly above the top of the held body so overhanging geometry (e.g. headphone headband over a cradle
  // whose earcups hang below the cradle) still cleanly detects the cradle pocket directly beneath its crown!
  let probeTopZ = Math.max(line.anchorMm[2], line.bodyComMm[2]);
  if (heldBody && s.shown) {
    for (const sIdx of heldBody.solids) {
      const wb = s.shown.xform.worldBoxes[sIdx];
      if (wb && wb[5] > probeTopZ) probeTopZ = wb[5];
    }
  } else {
    const prop = p.scene.props.find((pr) => pr.id === line.bodyId);
    if (prop) probeTopZ += Math.max(prop.size[0] ?? 8, prop.size[1] ?? 8);
  }

  let hitSurface: Vec3 | null = null;
  let hitFixed = false;
  if (s.shown) {
    _downRay.set(new THREE.Vector3(refX, refY, probeTopZ + 3), _downDir);
    _downRay.near = 0;
    _downRay.far = Math.max(50, probeTopZ - p.floorZ + 40);
    const hits = seen(s, _downRay, s.shown.mesh);
    for (const h of hits) {
      if (h.faceIndex === undefined || h.faceIndex === null) continue;
      const grp = faceForTriangle(s.shown.groups, h.faceIndex);
      if (!grp || heldSolids.has(grp.body)) continue;
      hitSurface = [h.point.x, h.point.y, h.point.z];
      hitFixed = true;
      break;
    }
  }

  // Anchor the plumb line cleanly at the held point if above the surface, otherwise at the top crown above the surface.
  const targetZ = hitSurface ? hitSurface[2] : p.floorZ;
  const lineStartZ = line.anchorMm[2] > targetZ + 2 ? line.anchorMm[2] : probeTopZ;
  updateDropPlumbGuide(p.gizmoRig, [refX, refY, lineStartZ], hitSurface, p.floorZ, hitFixed);
}

export function applyPhysicsFrame(s: State, snap: PhysicsSnapshot) {
  const p = s.physics;
  if (!p?.active) return;
  p.moves = snap.solidMoves;
  p.lastGrabLine = snap.grabLine;

  // Update CAD collision debug hulls using each body's relative transform from build frame.
  for (const b of p.scene.bodies) {
    const node = p.collisionNodes.get(b.id);
    if (!node) continue;
    const rel = b.solids.length > 0 ? (snap.solidMoves[b.solids[0]!] ?? IDENTITY) : IDENTITY;
    applyRowMajor3x4(node, rel);
  }

  // Update prop visual + collision meshes.
  p.scene.props.forEach((prop, i) => {
    const m = snap.propMatrices[i];
    if (!m) return;
    const mesh = p.propMeshes.get(prop.id);
    if (mesh) applyRowMajor3x4(mesh, m);
    const cNode = p.collisionNodes.get(prop.id);
    if (cNode) applyRowMajor3x4(cNode, m);
  });

  showPart(s);
  updateGrabLineAndGizmo(s, p, snap.grabLine);
  updatePhysicsDropGuide(s, p, snap.grabLine);
  updateRestPoseGhost(s, p, snap.grabLine);
  s.redraw();
}

function restGhostSolidSet(body: CompiledBody): Set<number> {
  const excluded = body.collisionExcludedSolids?.length ? new Set(body.collisionExcludedSolids) : null;
  const solids = excluded ? body.solids.filter((id) => !excluded.has(id)) : body.solids;
  return new Set(solids.length > 0 ? solids : body.solids);
}

function clearRestGhostCache(p: PhysicsVisualState) {
  const geoms = new Set<THREE.BufferGeometry>();
  for (const node of p.restGhostCache.values()) {
    node.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (mesh.geometry) geoms.add(mesh.geometry);
    });
    p.restGhostGroup.remove(node);
  }
  for (const g of geoms) g.dispose();
  p.restGhostCache.clear();
  p.restGhostSourceGeom = null;
  p.restGhostBodyId = null;
  p.restGhostGroup.visible = false;
}

function buildRestGhostNode(
  s: State,
  body: CompiledBody,
  fillMat: THREE.MeshBasicMaterial,
  wireMat: THREE.LineBasicMaterial,
): THREE.Group | null {
  const view = s.shown;
  if (!view) return null;
  const pos = view.mesh.geometry.getAttribute("position") as THREE.BufferAttribute | undefined;
  const idx = view.mesh.geometry.getIndex();
  if (!pos || !idx) return null;

  const targetSolids = restGhostSolidSet(body);
  let totalIndices = 0;
  const matchedGroups = [];
  for (const g of view.groups) {
    if (targetSolids.has(g.body) && g.count >= 3) {
      matchedGroups.push(g);
      totalIndices += g.count;
    }
  }
  if (totalIndices < 3) return null;

  const posArr = pos.array as Float32Array;
  const idxArr = idx.array;
  const remap = new Int32Array(pos.count);
  remap.fill(-1);
  const outIdx = new Uint32Array(totalIndices);
  const uniqueVerts: number[] = [];
  let writeIdx = 0;
  for (const g of matchedGroups) {
    for (let i = g.start, end = g.start + g.count; i < end; i++) {
      const oldV = idxArr[i]!;
      let newV = remap[oldV]!;
      if (newV < 0) {
        newV = uniqueVerts.length;
        remap[oldV] = newV;
        uniqueVerts.push(oldV);
      }
      outIdx[writeIdx++] = newV;
    }
  }

  const outPos = new Float32Array(uniqueVerts.length * 3);
  for (let i = 0; i < uniqueVerts.length; i++) {
    const oldV = uniqueVerts[i]!;
    outPos[i * 3] = posArr[oldV * 3]!;
    outPos[i * 3 + 1] = posArr[oldV * 3 + 1]!;
    outPos[i * 3 + 2] = posArr[oldV * 3 + 2]!;
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute("position", new THREE.BufferAttribute(outPos, 3));
  geom.setIndex(new THREE.BufferAttribute(outIdx, 1));

  const node = new THREE.Group();
  node.name = `physics-rest-ghost-${body.id}`;
  applyRowMajor3x4(node, IDENTITY);
  const mesh = new THREE.Mesh(geom, fillMat);
  mesh.renderOrder = 3;
  const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geom, 28), wireMat);
  edges.renderOrder = 4;
  node.add(mesh, edges);
  return node;
}

/** Show a subtle translucent sky-blue CAD rest-pose silhouette while grabbing a displaced free dynamic body (pure visual depth cue). */
function updateRestPoseGhost(s: State, p: PhysicsVisualState, line: GrabLine | null) {
  if (!line || line.mode !== "free6dof" || !s.shown) {
    p.restGhostGroup.visible = false;
    p.restGhostBodyId = null;
    return;
  }
  const body = p.scene.bodies.find((b) => b.id === line.bodyId);
  if (!body || body.fixed || body.solids.length === 0) {
    p.restGhostGroup.visible = false;
    p.restGhostBodyId = null;
    return;
  }

  const distMm = Math.hypot(
    line.bodyComMm[0] - body.com[0],
    line.bodyComMm[1] - body.com[1],
    line.bodyComMm[2] - body.com[2],
  );
  const wasVisibleForBody = p.restGhostGroup.visible && p.restGhostBodyId === body.id;
  if (wasVisibleForBody ? distMm <= 12 : distMm <= 15) {
    p.restGhostGroup.visible = false;
    p.restGhostBodyId = null;
    return;
  }

  const srcGeom = s.shown.mesh.geometry;
  if (p.restGhostSourceGeom !== srcGeom) {
    clearRestGhostCache(p);
    p.restGhostSourceGeom = srcGeom;
  }

  let node = p.restGhostCache.get(body.id);
  if (!node) {
    const built = buildRestGhostNode(s, body, p.restGhostMaterials.fill, p.restGhostMaterials.wire);
    if (!built) {
      p.restGhostGroup.visible = false;
      p.restGhostBodyId = null;
      return;
    }
    node = built;
    p.restGhostCache.set(body.id, node);
    p.restGhostGroup.add(node);
  }

  for (const [id, child] of p.restGhostCache) {
    child.visible = id === body.id;
  }
  p.restGhostGroup.visible = true;
  p.restGhostBodyId = body.id;
}

function updateGrabLineAndGizmo(s: State, p: PhysicsVisualState, line: GrabLine | null) {
  if (!line) {
    p.grabGroup.visible = false;
    p.gizmoRig.gizmoGroup.visible = false;
    p.gizmoRig.guideLine.visible = false;
    return;
  }

  // Position 3D Move+Rotate Gizmo cleanly at the held body's live COM when in Click-to-Hold mode.
  if (line.held && line.mode === "free6dof") {
    p.gizmoRig.gizmoGroup.visible = true;
    p.gizmoRig.gizmoGroup.position.set(line.bodyComMm[0], line.bodyComMm[1], line.bodyComMm[2]);
    const h = s.renderer.domElement.clientHeight;
    if (h > 0) scalePhysicsGizmo(p.gizmoRig, s, h);
    if (p.gizmoRig.hovered || p.gizmoRig.active) {
      setGizmoHighlight(p.gizmoRig, p.gizmoRig.hovered, p.gizmoRig.active);
    }
  } else {
    p.gizmoRig.gizmoGroup.visible = false;
    p.gizmoRig.guideLine.visible = false;
  }

  // In Click-to-Hold mode, only reveal the blue spring tether when visibly stretched against a physical contact/stop (> 4.5 mm);
  // in direct drag mode, always show the anchor/target indicator cleanly.
  const stretch = Math.hypot(
    line.targetMm[0] - line.anchorMm[0],
    line.targetMm[1] - line.anchorMm[1],
    line.targetMm[2] - line.anchorMm[2],
  );
  const showTether = !line.held || stretch > 4.5;
  p.grabGroup.visible = showTether;
  if (!showTether) return;

  const pos = p.grabLine.geometry.getAttribute("position") as THREE.BufferAttribute;
  pos.setXYZ(0, line.anchorMm[0], line.anchorMm[1], line.anchorMm[2]);
  pos.setXYZ(1, line.targetMm[0], line.targetMm[1], line.targetMm[2]);
  pos.needsUpdate = true;
  p.grabAnchorDot.position.set(line.anchorMm[0], line.anchorMm[1], line.anchorMm[2]);
  p.grabTargetDot.position.set(line.targetMm[0], line.targetMm[1], line.targetMm[2]);
}

/** Keep screen-space gizmo scale accurate on every camera orbit/zoom render frame. */
export function syncPhysicsOverlayScale(s: State, viewportHeightPx: number) {
  const p = s.physics;
  if (!p?.active || !p.gizmoRig.gizmoGroup.visible) return;
  scalePhysicsGizmo(p.gizmoRig, s, viewportHeightPx);
}

export function setPhysicsCollisionsVisible(s: State, visible: boolean) {
  if (!s.physics) return;
  s.physics.showCollisions = visible;
  s.physics.collisionGroup.visible = visible;
  s.redraw();
}

export function disposePhysicsScene(s: State) {
  const p = s.physics;
  if (!p) return;
  for (const prev of p.prevLampIntensities) {
    prev.light.intensity = prev.intensity;
  }
  p.shadowLight.shadow.map?.dispose();
  s.scene.remove(p.rootGroup);
  disposeGroup(p.rootGroup);
  const { okFill, okWire, fixedFill, fixedWire, badFill, badWire } = p.collisionMaterials;
  okFill.dispose();
  okWire.dispose();
  fixedFill.dispose();
  fixedWire.dispose();
  badFill.dispose();
  badWire.dispose();
  p.restGhostMaterials.fill.dispose();
  p.restGhostMaterials.wire.dispose();
  p.restGhostCache.clear();
  s.physics = null;
  showPart(s);
  s.redraw();
}

export interface SideViewDragGuide {
  restAnchorMm: Vec3;
  planeNormal: Vec3;
  /** Unit XY vector from start position toward CAD rest pose (used to clear overhangs during high approach). */
  travelXY: [number, number];
}

export interface PhysicsPickHit {
  bodyId: string;
  label: string;
  pointMm: Vec3;
  dragPlane: THREE.Plane;
  /** True when the hit body is a free 6-DOF rigid body (eligible for Click-to-Hold 3D gizmo). */
  isFreeBody: boolean;
  /** Set in dead-on side views looking down the body's travel vector toward its CAD rest pose. */
  sideViewGuide?: SideViewDragGuide;
}

function liveBodyCom(p: PhysicsVisualState, body: CompiledBody): Vec3 {
  const rel = body.solids.length > 0 ? p.moves[body.solids[0]!] : null;
  if (!rel) return [body.com[0], body.com[1], body.com[2]];
  const [cx, cy, cz] = body.com;
  return [
    rel[0]! * cx + rel[1]! * cy + rel[2]! * cz + rel[3]!,
    rel[4]! * cx + rel[5]! * cy + rel[6]! * cz + rel[7]!,
    rel[8]! * cx + rel[9]! * cy + rel[10]! * cz + rel[11]!,
  ];
}

/**
 * Build a smart drag plane for free-body dragging:
 * - Horizontal XY plane whenever `Shift` is held or camera looks top-down (`|camDir.z| > 0.82`).
 * - Travel-aligned vertical plane parallel to `liveCom -> body.com` (in XY) when the free CAD body is horizontally
 *   displaced > 30 mm from its CAD rest pose and the view is >= ~20° off dead-on side view (`perpSin >= 0.35`).
 * - Facing vertical plane + `sideViewGuide` when looking dead-on down the travel axis (`perpSin < 0.35`).
 * - Nearest cardinal vertical plane (XZ or YZ) otherwise.
 */
export function buildSmartDragPlane(
  s: State,
  worldPoint: THREE.Vector3,
  forceHorizontal: boolean,
  bodyId?: string,
): { plane: THREE.Plane; sideViewGuide?: SideViewDragGuide } {
  const camDir = new THREE.Vector3();
  activeCamera(s).getWorldDirection(camDir);
  // Looking mostly top-down (> 55° elevation) or Shift-held -> glide cleanly on the horizontal XY plane!
  if (forceHorizontal || Math.abs(camDir.z) > 0.82) {
    return {
      plane: new THREE.Plane().setFromNormalAndCoplanarPoint(new THREE.Vector3(0, 0, 1), worldPoint),
    };
  }

  const p = s.physics;
  if (bodyId && p?.active) {
    const isJointed = p.scene.joints.some((j) => j.child === bodyId);
    const body = !isJointed ? p.scene.bodies.find((b) => b.id === bodyId && !b.fixed) : undefined;
    if (body) {
      const liveCom = liveBodyCom(p, body);
      const dx = body.com[0] - liveCom[0];
      const dy = body.com[1] - liveCom[1];
      const horizDist = Math.hypot(dx, dy);
      if (horizDist > 30) {
        const tx = dx / horizDist;
        const ty = dy / horizDist;
        const camH = Math.hypot(camDir.x, camDir.y);
        const camHx = camH > 1e-6 ? camDir.x / camH : 0;
        const camHy = camH > 1e-6 ? camDir.y / camH : 1;
        const perpSin = Math.abs(camHx * ty - camHy * tx);
        if (perpSin >= 0.35) {
          // Vertical plane parallel to travelXY (`normal = [-ty, tx, 0]`, oriented facing camera).
          const nx = -ty;
          const ny = tx;
          const flip = nx * camDir.x + ny * camDir.y > 0 ? -1 : 1;
          const normal = new THREE.Vector3(nx * flip, ny * flip, 0);
          return {
            plane: new THREE.Plane().setFromNormalAndCoplanarPoint(normal, worldPoint),
          };
        }
        // Dead-on side view looking straight down the travel vector: face camera perpendicular to travelXY
        // and return `sideViewGuide` so aiming at the CAD rest-pose AABB smoothly aligns depth.
        const flip = tx * camDir.x + ty * camDir.y > 0 ? -1 : 1;
        const normal = new THREE.Vector3(tx * flip, ty * flip, 0);
        return {
          plane: new THREE.Plane().setFromNormalAndCoplanarPoint(normal, worldPoint),
          sideViewGuide: {
            restAnchorMm: [body.com[0], body.com[1], body.com[2]],
            planeNormal: [normal.x, normal.y, normal.z],
            travelXY: [tx, ty],
          },
        };
      }
    }
  }

  // Lock to the nearest cardinal vertical plane (XZ when facing ±Y, YZ when facing ±X) so dragging in
  // Isometric view moves cleanly along X/Z (constant Y!) or Y/Z (constant X!) instead of drifting diagonally in depth!
  const normal =
    Math.abs(camDir.y) >= Math.abs(camDir.x)
      ? new THREE.Vector3(0, camDir.y >= 0 ? -1 : 1, 0)
      : new THREE.Vector3(camDir.x >= 0 ? -1 : 1, 0, 0);
  return {
    plane: new THREE.Plane().setFromNormalAndCoplanarPoint(normal, worldPoint),
  };
}

const _sideRestBox = new THREE.Box3();
const _sideRestPt = new THREE.Vector3();

/**
 * In dead-on side views (`sideViewGuide`), when the pointer ray passes through the CAD rest-pose AABB
 * (padded 18 mm), smoothly shift `plane.constant` toward the rest-pose plane depth by at most 10 mm per
 * pointer move event. Never teleports or autopilots — MuJoCo's bounded pinch spring and real contacts still govern motion.
 */
export function alignSideViewDragDepth(
  s: State,
  clientX: number,
  clientY: number,
  bodyId: string,
  plane: THREE.Plane,
  guide: SideViewDragGuide,
): boolean {
  const p = s.physics;
  if (!p?.active) return false;
  const guideDot =
    plane.normal.x * guide.planeNormal[0] +
    plane.normal.y * guide.planeNormal[1] +
    plane.normal.z * guide.planeNormal[2];
  if (guideDot < 0.9) return false;

  const body = p.scene.bodies.find((b) => b.id === bodyId);
  if (!body || body.fixed) return false;

  _sideRestBox.makeEmpty();
  if (s.shown) {
    const targetSolids = restGhostSolidSet(body);
    for (const sIdx of targetSolids) {
      const lb = s.shown.xform.localBoxes[sIdx];
      if (lb) {
        _sideRestBox.expandByPoint(_sideRestPt.set(lb[0], lb[1], lb[2]));
        _sideRestBox.expandByPoint(_sideRestPt.set(lb[3], lb[4], lb[5]));
      }
    }
  }
  if (_sideRestBox.isEmpty()) {
    _sideRestBox.expandByPoint(_sideRestPt.set(body.com[0], body.com[1], body.com[2]));
  }
  _sideRestBox.expandByScalar(18);
  const restSeatTopZ = _sideRestBox.max.z;
  // Extend the vertical approach corridor above the CAD rest pose so lifting & hovering above a mount
  // in side view aligns depth BEFORE lowering into the seat.
  const bodySpanZ = Math.max(80, _sideRestBox.max.z - _sideRestBox.min.z);
  _sideRestBox.max.z += bodySpanZ;

  const { ray } = rayAt(s, { clientX, clientY });
  if (!ray.ray.intersectsBox(_sideRestBox)) return false;

  // Estimate pointer height on the seat plane: while still high in the approach corridor above the seat,
  // bias depth slightly outward along `travelXY` so dangling parts (e.g. headphone earcups) clear the desk edge
  // before gliding straight into the exact CAD seat depth when lowering onto the mount!
  _sideRestPt.set(guide.restAnchorMm[0], guide.restAnchorMm[1], guide.restAnchorMm[2]);
  const seatPlaneConst = -plane.normal.dot(_sideRestPt);
  const seatPlane = new THREE.Plane(plane.normal.clone(), seatPlaneConst);
  const seatHit = new THREE.Vector3();
  let approachLeadMm = 0;
  if (ray.ray.intersectPlane(seatPlane, seatHit) && seatHit.z > restSeatTopZ) {
    const tAbove = Math.min(1, (seatHit.z - restSeatTopZ) / 60);
    approachLeadMm = 45 * tAbove;
    // Clamp outward approach lead if a fixed wall/obstacle sits behind the rest pose along `travelXY`
    // so side-view hover never pushes the target into a wall behind a wall-mounted holder.
    if (approachLeadMm > 0 && s.shown) {
      const [tx, ty] = guide.travelXY;
      const [rx, ry] = guide.restAnchorMm;
      const hoverMinZ = Math.min(seatHit.z, restSeatTopZ) - 20;
      const hoverMaxZ = Math.max(seatHit.z, restSeatTopZ) + 40;
      const perpX = -ty;
      const perpY = tx;
      const bodyHalfPerp =
        Math.abs(perpX) * 0.5 * (_sideRestBox.max.x - _sideRestBox.min.x) +
        Math.abs(perpY) * 0.5 * (_sideRestBox.max.y - _sideRestBox.min.y);
      const bodyHalfAlong =
        Math.abs(tx) * 0.5 * (_sideRestBox.max.x - _sideRestBox.min.x) +
        Math.abs(ty) * 0.5 * (_sideRestBox.max.y - _sideRestBox.min.y);
      for (const fb of p.scene.bodies) {
        if (!fb.fixed) continue;
        for (const sIdx of fb.solids) {
          const lb = s.shown.xform.localBoxes[sIdx];
          if (!lb) continue;
          if (lb[5]! < hoverMinZ || lb[2]! > hoverMaxZ) continue;
          const cx = 0.5 * (lb[0]! + lb[3]!);
          const cy = 0.5 * (lb[1]! + lb[4]!);
          const hx = 0.5 * (lb[3]! - lb[0]!);
          const hy = 0.5 * (lb[4]! - lb[1]!);
          const dPerp = Math.abs((cx - rx) * perpX + (cy - ry) * perpY);
          const fHalfPerp = Math.abs(perpX) * hx + Math.abs(perpY) * hy;
          if (dPerp > fHalfPerp + bodyHalfPerp) continue;
          const dAlong = (cx - rx) * tx + (cy - ry) * ty;
          const fHalfAlong = Math.abs(tx) * hx + Math.abs(ty) * hy;
          const frontFace = dAlong - fHalfAlong;
          if (frontFace > 0 && frontFace < approachLeadMm + bodyHalfAlong) {
            approachLeadMm = Math.max(0, Math.min(approachLeadMm, frontFace - bodyHalfAlong));
          }
        }
      }
    }
  }
  _sideRestPt.set(
    guide.restAnchorMm[0] + guide.travelXY[0] * approachLeadMm,
    guide.restAnchorMm[1] + guide.travelXY[1] * approachLeadMm,
    guide.restAnchorMm[2],
  );
  const targetConst = -plane.normal.dot(_sideRestPt);
  const delta = targetConst - plane.constant;
  if (Math.abs(delta) < 1e-4) return false;
  const step = Math.max(-18, Math.min(18, delta));
  plane.constant += step;
  return true;
}

/** Raycast the 3D Hold Gizmo handles at screen coordinates. */
export function pickPhysicsGizmo(s: State, clientX: number, clientY: number): GizmoHandleId | null {
  const p = s.physics;
  if (!p?.active || !p.gizmoRig.gizmoGroup.visible) return null;
  const { ray } = rayAt(s, { clientX, clientY });
  const viewDir = gizmoViewDir(s, p.gizmoRig.gizmoGroup.position);
  return pickGizmoHandle(p.gizmoRig, ray, viewDir);
}

/** Highlight hovered or active gizmo handle and trigger viewport redraw when changed. */
export function highlightPhysicsGizmo(s: State, hovered: GizmoHandleId | null, active: GizmoHandleId | null) {
  const p = s.physics;
  if (!p?.active) return;
  if (p.gizmoRig.hovered === hovered && p.gizmoRig.active === active) return;
  setGizmoHighlight(p.gizmoRig, hovered, active);
  s.redraw();
}

/** Start dragging a 3D Hold Gizmo arrow, plane square, or rotation ring. */
export function beginPhysicsGizmoDrag(
  s: State,
  handleId: GizmoHandleId,
  clientX: number,
  clientY: number,
): GizmoDragSession | null {
  const p = s.physics;
  if (!p?.active || !p.lastGrabLine) return null;
  const { ray } = rayAt(s, { clientX, clientY });
  setGizmoHighlight(p.gizmoRig, handleId, handleId);
  s.redraw();
  return startGizmoDrag(p.gizmoRig, handleId, s, ray, p.lastGrabLine.bodyComMm);
}

/** Evaluate pointer motion during a 3D Hold Gizmo handle drag. */
export function stepPhysicsGizmoDrag(
  s: State,
  session: GizmoDragSession,
  clientX: number,
  clientY: number,
  shiftSnap: boolean,
): { targetMm?: Vec3; rotate?: { axis: Vec3; deltaRad: number } } | null {
  const p = s.physics;
  if (!p?.active) return null;
  const { ray } = rayAt(s, { clientX, clientY });
  return updateGizmoDrag(session, ray, p.floorZ, shiftSnap);
}

/** Raycast dynamic MuJoCo CAD bodies and functional props under screen coordinates for 3D spring grabbing. */
export function pickPhysicsTarget(s: State, clientX: number, clientY: number, forceHorizontal = false): PhysicsPickHit | null {
  const p = s.physics;
  if (!p?.active) return null;
  const { ray } = rayAt(s, { clientX, clientY });

  let bestDist = Infinity;
  let bestId: string | null = null;
  let bestLabel = "";
  let bestPoint: THREE.Vector3 | null = null;

  // 1. Check transformed CAD mesh bodies: prefer opaque dynamic faces over translucent foreground shells
  // (e.g. clicking the solid headband visible through a translucent reference earcup picks the headband, not the shell!).
  if (s.shown) {
    const hits = seen(s, ray, s.shown.mesh);
    let translucentFallback: { rb: CompiledBody; point: THREE.Vector3; distance: number } | null = null;
    for (const h of hits) {
      if (h.faceIndex === undefined || h.faceIndex === null) continue;
      const grp = faceForTriangle(s.shown.groups, h.faceIndex);
      if (!grp) continue;
      const alpha = s.shown.looks?.[grp.body]?.alpha ?? 1;
      const rb = p.solidToBody.get(grp.body);
      if (!rb || rb.fixed) {
        // An opaque fixed obstacle (like a solid desk or wall) blocks picking anything behind it.
        if (alpha >= 0.7) break;
        continue;
      }
      if (alpha >= 0.7) {
        bestDist = h.distance;
        bestId = rb.id;
        bestLabel = rb.label;
        bestPoint = h.point.clone();
        break;
      }
      if (!translucentFallback) {
        translucentFallback = { rb, point: h.point.clone(), distance: h.distance };
      }
    }
    if (!bestId && translucentFallback) {
      bestDist = translucentFallback.distance;
      bestId = translucentFallback.rb.id;
      bestLabel = translucentFallback.rb.label;
      bestPoint = translucentFallback.point;
    }
  }

  // 2. Check dynamic prop meshes.
  const propHits = ray.intersectObjects([...p.propMeshes.values()], false);
  for (const h of propHits) {
    if (h.distance >= bestDist) break;
    const prop = p.meshToProp.get(h.object);
    if (prop && !prop.fixed) {
      bestDist = h.distance;
      bestId = prop.id;
      bestLabel = prop.label;
      bestPoint = h.point.clone();
      break;
    }
  }

  if (!bestId || !bestPoint) return null;
  const hitJoint = p.scene.joints.find((j) => j.child === bestId);
  const isFreeBody = !hitJoint;

  const camDir = new THREE.Vector3();
  activeCamera(s).getWorldDirection(camDir);
  let dragPlane: THREE.Plane;
  let sideViewGuide: SideViewDragGuide | undefined;

  if (hitJoint?.kind === "hinge") {
    let planeNormal = camDir.clone().negate();
    const rb = p.scene.bodies.find((b) => b.id === bestId);
    const parentBody = hitJoint.parent ? p.scene.bodies.find((b) => b.id === hitJoint.parent) : null;
    let axisWorld = new THREE.Vector3(hitJoint.axis[0], hitJoint.axis[1], hitJoint.axis[2]).normalize();
    if (parentBody && parentBody.solids.length > 0) {
      const pm = p.moves[parentBody.solids[0]!];
      if (pm) {
        axisWorld
          .set(
            pm[0]! * hitJoint.axis[0] + pm[1]! * hitJoint.axis[1] + pm[2]! * hitJoint.axis[2],
            pm[4]! * hitJoint.axis[0] + pm[5]! * hitJoint.axis[1] + pm[6]! * hitJoint.axis[2],
            pm[8]! * hitJoint.axis[0] + pm[9]! * hitJoint.axis[1] + pm[10]! * hitJoint.axis[2],
          )
          .normalize();
      }
    }
    const rel = rb
      ? new THREE.Vector3(rb.com[0] - hitJoint.anchor[0], rb.com[1] - hitJoint.anchor[1], rb.com[2] - hitJoint.anchor[2])
      : new THREE.Vector3();
    const axLocal = new THREE.Vector3(hitJoint.axis[0], hitJoint.axis[1], hitJoint.axis[2]).normalize();
    const perpDist = rel.clone().addScaledVector(axLocal, -rel.dot(axLocal)).length();
    const isRotaryControl = !parentBody || parentBody.fixed || perpDist < 10;
    if (isRotaryControl && Math.abs(camDir.dot(axisWorld)) > 0.3) {
      planeNormal = axisWorld;
    }
    dragPlane = new THREE.Plane().setFromNormalAndCoplanarPoint(planeNormal, bestPoint);
  } else if (hitJoint?.kind === "slide") {
    dragPlane = new THREE.Plane().setFromNormalAndCoplanarPoint(camDir.clone().negate(), bestPoint);
  } else {
    const smart = buildSmartDragPlane(s, bestPoint, forceHorizontal, bestId);
    dragPlane = smart.plane;
    sideViewGuide = smart.sideViewGuide;
  }

  return {
    bodyId: bestId,
    label: bestLabel,
    pointMm: [bestPoint.x, bestPoint.y, bestPoint.z],
    dragPlane,
    isFreeBody,
    ...(sideViewGuide ? { sideViewGuide } : {}),
  };
}

/** Shift an active drag plane cleanly along its normal (depth in/out on vertical planes, up/down on XY) via scroll wheel. */
export function shiftDragPlaneDepth(_s: State, plane: THREE.Plane, deltaMm: number): void {
  // On horizontal XY plane (normal = +Z), scroll up lifts (+Z); on vertical planes (normal faces camera), scroll up pushes away (-normal).
  const stepDir =
    Math.abs(plane.normal.z) > 0.85
      ? new THREE.Vector3(0, 0, 1)
      : plane.normal.clone().negate();
  plane.constant -= plane.normal.dot(stepDir) * deltaMm;
}

/** Return clean world-aligned cardinal axes closest to camera view (so Q/E tilts cleanly in XZ/YZ instead of 45° isometric corkscrew!). */
export function cameraWorldAxes(s: State): { forward: Vec3; cardinalRoll: Vec3; right: Vec3; up: Vec3 } {
  const cam = activeCamera(s);
  const forward = new THREE.Vector3();
  cam.getWorldDirection(forward).normalize();
  const up = cam.up.clone().normalize();
  const right = new THREE.Vector3().crossVectors(forward, up).normalize();
  const camUp = new THREE.Vector3().crossVectors(right, forward).normalize();
  // Nearest horizontal world cardinal axis aligned with view direction (so Q/E tilts cleanly upright in Iso/Front/Side!).
  const cardinalRoll: Vec3 =
    Math.abs(forward.y) >= Math.abs(forward.x)
      ? [0, forward.y >= 0 ? 1 : -1, 0]
      : [forward.x >= 0 ? 1 : -1, 0, 0];
  return {
    forward: [forward.x, forward.y, forward.z],
    cardinalRoll,
    right: [right.x, right.y, right.z],
    up: [camUp.x, camUp.y, camUp.z],
  };
}

/** Project pointer coordinates onto an active 3D drag plane in world mm. */
export function projectOnDragPlane(s: State, clientX: number, clientY: number, plane: THREE.Plane): Vec3 | null {
  const { ray } = rayAt(s, { clientX, clientY });
  const hit = new THREE.Vector3();
  if (!ray.ray.intersectPlane(plane, hit)) return null;
  // Prevent dragging below the world-fixed studio floor.
  const minZ = (s.physics?.floorZ ?? 0) + 1;
  return [hit.x, hit.y, Math.max(minZ, hit.z)];
}

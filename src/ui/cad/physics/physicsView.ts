import * as THREE from "three";
import { IDENTITY } from "../../../cad/moves";
import { eulerDegToQuat } from "../../../cad/physics/inertia";
import type { Laid } from "../../../cad/physics/layout";
import type {
  CollisionHull,
  CollisionPrimitive,
  CompiledBody,
  CompiledPhysicsScene,
  DeclaredProp,
  InitialPenetration,
  SimDrawCmd,
  Vec3,
} from "../../../cad/physics/types";
import type { GrabLine, PhysicsSnapshot } from "../../../cad/physics/sim";
import { matrixOf } from "../matrix";
import { faceForTriangle } from "../mesh";
import { spread, type Work } from "../spread";
import { rayAt } from "../viewportDraw";
import { seen, showPart } from "../viewportPose";
import { frameBox, injectBodyXform, lookedFrom, syncOrthoCamera } from "../viewportScene";
import { activeCamera, CAMERA_FOV, type State, type View, worldPerPixel } from "../viewportState";
import { warm } from "../warm";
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
import { comeBack, follow, type Moving, showMoving } from "./moving";
import { Contact } from "./setting/contact";
import { disposeAll } from "./setting/kit";
import { Outline } from "./setting/outline";
import type { SettingView } from "./setting/setting";
import { Sun } from "./setting/sun";

/**
 * Three.js viewport integration for MuJoCo `Try it` physics:
 * - Drives the viewport's existing `applyBodyTransforms` as a mutually exclusive
 *   pose source while pinning the floor grid in world space at `floorZ`.
 * - Draws the place the part is tried in (`setting/`), its light and its shadows, or the plain studio floor.
 * - Renders functional test props as the things they are, translucent `Collision shapes` debug hulls
 *   (with crimson highlight on initial penetrations), 3D spring grab tether,
 *   Click-to-Hold 3D Move/Rotate Gizmo, vertical drop-plumb alignment guide,
 *   and subtle CAD rest-pose ghost silhouettes during free-body dragging.
 */

/** The places and the things in them. Loaded as a scene is first drawn: they are a quarter of the stage's code, and the editor needs none of it. */
type Drawing = typeof import("./setting/setting");

export interface PhysicsVisualState {
  active: boolean;
  /** Not yet ready to draw: the view stays as it was till its programs are, which would hold the page for as long as they take. */
  coming: boolean;
  scene: CompiledPhysicsScene;
  floorZ: number;
  moves: Array<number[] | null>;
  /** Told as the moment the view was last given is drawn: what is said of it changes with the picture, and not a frame ahead of it. */
  drawn: (() => void) | null;
  showCollisions: boolean;
  rootGroup: THREE.Group;
  /** The view as it was before, to be put back. */
  was: Before;
  /** The dark under the part and the props, looked at again when `stale`. */
  contact: Contact;
  stale: boolean;
  /** The view of the part that darkens it, which is another once its hardware is drawn. */
  under: { view: View; out: () => void } | null;
  outline: Outline;
  outlined: string | null;
  /** Each body's own shape, for a line round it, made when it is first asked for. */
  bodyShapes: Map<string, THREE.BufferGeometry>;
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
    face: THREE.MeshBasicMaterial;
    fill: THREE.MeshBasicMaterial;
    wire: THREE.LineBasicMaterial;
  };
  grabGroup: THREE.Group;
  grabLine: THREE.Line;
  grabAnchorDot: THREE.Mesh;
  grabTargetDot: THREE.Mesh;
  gizmoRig: PhysicsGizmoRig;
  overlayGroup: THREE.Group;
  overlayAssets: OverlayAssets;
  overlayLabels: THREE.Sprite[];
  overlayLabelCache: Map<string, OverlayLabelCacheEntry>;
  lastGrabLine: GrabLine | null;
  solidToBody: Map<number, CompiledBody>;
  meshToProp: Map<THREE.Object3D, DeclaredProp>;
  /** The solver's own time, s. */
  clock: number;
  /** Where a surface that leans or shakes is now; null where none does. */
  leans: readonly number[] | null;
  drawing: Drawing;
  setting: SettingView | null;
  /** What throws the shadows: the place's own, or the studio's. */
  sun: Sun;
  /** Where in its place the part stands, and how much room is left round it. */
  laid: Laid;
  /** What goes along with the view as it follows a part: the studio's floor, which ends nowhere. A place stays where it is. */
  along: THREE.Object3D[];
  moving?: Moving;
  /** The view as it was before something was put elsewhere, over it. */
  fading?: Fading | null;
}

interface OverlayMatEntry<M> {
  mat: M;
  used: boolean;
}

interface OverlayAssets {
  unitCyl: THREE.BufferGeometry;
  unitCone: THREE.BufferGeometry;
  unitSphere: THREE.BufferGeometry;
  unitRing: THREE.BufferGeometry;
  meshMats: Map<string, OverlayMatEntry<THREE.MeshBasicMaterial>>;
  lineMats: Map<string, OverlayMatEntry<THREE.LineBasicMaterial>>;
  /** Reusable sprite materials kept alive across frames so a lone live-updating label never drops WebGL's sprite shader refcount to zero. */
  spriteMats: THREE.SpriteMaterial[];
}

interface OverlayLabelCacheEntry {
  tex: THREE.CanvasTexture;
  aspect: number;
  used: boolean;
}

interface Fading {
  picture: HTMLCanvasElement;
  since: number | null;
}

/** What Try it changes of the view, as it was. */
interface Before {
  lamps: Array<{ light: THREE.Light; intensity: number; visible: boolean }>;
  environment: THREE.Texture | null;
  environmentIntensity: number;
  grid: boolean;
  eye: { at: THREE.Vector3; target: THREE.Vector3; fov: number; near: number; far: number; fitted: State["fitted"]; farthest: number; lowest: number };
}

function decodeB64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function applyRowMajor3x4(obj: THREE.Object3D, m: readonly number[]) {
  obj.matrixAutoUpdate = false;
  matrixOf(m, obj.matrix);
  obj.matrixWorldNeedsUpdate = true;
}

/** The other way round: a matrix as the physics gives it. */
const rowsOf = ({ elements: e }: THREE.Matrix4) => [e[0]!, e[4]!, e[8]!, e[12]!, e[1]!, e[5]!, e[9]!, e[13]!, e[2]!, e[6]!, e[10]!, e[14]!];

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

function buildIndexedMeshGeometry(m: { vertsB64: string; facesB64: string; vertCount: number; triCount: number }): THREE.BufferGeometry {
  const vb = decodeB64(m.vertsB64);
  const fb = decodeB64(m.facesB64);
  const verts = new Float32Array(vb.buffer, vb.byteOffset, m.vertCount * 3);
  const faces = new Uint32Array(fb.buffer, fb.byteOffset, m.triCount * 3);
  const geom = new THREE.BufferGeometry();
  geom.setAttribute("position", new THREE.BufferAttribute(verts, 3));
  geom.setIndex(new THREE.BufferAttribute(faces, 1));
  geom.computeVertexNormals();
  return geom;
}

function buildPropGeometry(p: DeclaredProp): THREE.BufferGeometry {
  if (p.kind === "mesh" && p.mesh) {
    return buildIndexedMeshGeometry(p.mesh);
  }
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
  return buildIndexedMeshGeometry(hull);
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
    const liveMesh = propMeshes?.get(prop.id);
    if (prop.kind === "mesh" && prop.boxMm) {
      const localBox = new THREE.Box3(
        new THREE.Vector3(prop.boxMm[0], prop.boxMm[1], prop.boxMm[2]),
        new THREE.Vector3(prop.boxMm[3], prop.boxMm[4], prop.boxMm[5]),
      );
      let m4: THREE.Matrix4;
      if (liveMesh) {
        m4 = liveMesh.matrix;
      } else {
        const d2r = Math.PI / 180;
        const q = new THREE.Quaternion().setFromEuler(
          new THREE.Euler(prop.eulerDeg[0] * d2r, prop.eulerDeg[1] * d2r, prop.eulerDeg[2] * d2r, "XYZ"),
        );
        m4 = new THREE.Matrix4().compose(new THREE.Vector3(prop.pos[0], prop.pos[1], prop.pos[2]), q, new THREE.Vector3(1, 1, 1));
      }
      expandBoxByCorners(box, localBox, (pt) => pt.applyMatrix4(m4));
      continue;
    }
    const r =
      prop.kind === "box" || prop.kind === "mesh"
        ? Math.hypot(prop.size[0] ?? 10, prop.size[1] ?? 10, prop.size[2] ?? 10)
        : Math.hypot(prop.size[0] ?? 5, prop.size[1] ?? 0);
    const px = liveMesh ? liveMesh.matrix.elements[12]! : prop.pos[0];
    const py = liveMesh ? liveMesh.matrix.elements[13]! : prop.pos[1];
    const pz = liveMesh ? liveMesh.matrix.elements[14]! : prop.pos[2];
    box.expandByPoint(new THREE.Vector3(px - r, py - r, Math.max(scene.floorZ, pz - r)));
    box.expandByPoint(new THREE.Vector3(px + r, py + r, pz + r));
  }
  return box;
}

/** Longest a scene is held back for its programs, ms: past it the page waits for them, as it would have. */
const LATE = 4000;

/** Draw `scene` in its place once that is made, a little at a time, unless `signal` stops it first. One only `weighed` anew keeps its place and the view. */
export async function mountPhysicsScene(s: State, scene: CompiledPhysicsScene, penetrations: readonly InitialPenetration[], showCollisions: boolean, weighed: boolean, signal: AbortSignal) {
  const drawing = await import("./setting/setting");
  const p = await spread(making(s, drawing, scene, penetrations, showCollisions, weighed), () => true, signal);
  showPart(s);
  if (!weighed) framePhysicsScene(s, p.setting ? standingIn(p.setting, p.laid.room) : undefined);
  standOn(s, p);
  const ready = p.contact.warm(s.renderer, signal).then(() => warm(s.renderer, s.scene, activeCamera(s), undefined, signal));
  // Not ready is no reason not to draw it: the view would stand still for good.
  await Promise.race([ready.catch(() => {}), new Promise((late) => setTimeout(late, LATE))]);
  if (s.physics !== p) return;
  p.coming = false;
  s.redraw();
}

function* making(s: State, drawing: Drawing, scene: CompiledPhysicsScene, penetrations: readonly InitialPenetration[], showCollisions: boolean, weighed: boolean): Work<PhysicsVisualState> {
  const initialBounds = computePhysicsBounds(s, scene, []);
  if (initialBounds.isEmpty()) initialBounds.set(new THREE.Vector3(-40, -40, scene.floorZ), new THREE.Vector3(40, 40, scene.floorZ + 80));
  // A part weighed anew stays where it was tried: what is drawn of it may have come finer since, which would lay its place out a little otherwise.
  const before = weighed ? s.physics : null;
  const laid = before?.laid ?? scene.laid;
  const kept = before?.setting ?? null;

  const rootGroup = new THREE.Group();
  rootGroup.name = "physics-root";
  const { room } = laid;
  // Room for what is pushed or let fall to land and roll, a tower of blocks as far as it is high.
  const about = 260 + room.tall * 1.2;
  const contact = new Contact({
    at: new THREE.Vector3(...laid.at),
    w: 2 * room.hx + about,
    d: 2 * room.hy + about,
    far: room.size * 0.8 + 40,
    high: Math.min(48, Math.max(16, room.size * 0.24)),
    soft: Math.min(16, Math.max(7, room.size * 0.09)),
    dark: scene.setting === "studio" ? 0.72 : 0.62,
  });
  rootGroup.add(contact.object);
  const outline = new Outline();
  rootGroup.add(outline.object);

  const propsGroup = new THREE.Group();
  const propMeshes = new Map<string, THREE.Mesh>();
  const meshToProp = new Map<THREE.Object3D, DeclaredProp>();
  for (const p of scene.props) {
    yield;
    const isCustomMesh = p.kind === "mesh" && !!p.mesh;
    const geom = buildPropGeometry(p);
    const mat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(p.color),
      roughness: isCustomMesh ? 0.45 : 0.42,
      metalness: isCustomMesh ? 0.1 : 0.06,
    });
    const mesh = new THREE.Mesh(geom, mat);
    mesh.name = p.id;
    const picture = isCustomMesh ? null : drawing.makeProp(p);
    if (picture) {
      // The plain shape stays what is pointed at and moved, and the thing is drawn in its stead.
      mat.visible = false;
      mesh.add(picture);
    } else mesh.castShadow = mesh.receiveShadow = true;
    contact.add(mesh);
    const d2r = Math.PI / 180;
    const q = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(p.eulerDeg[0] * d2r, p.eulerDeg[1] * d2r, p.eulerDeg[2] * d2r, "XYZ"),
    );
    const m4 = new THREE.Matrix4().compose(new THREE.Vector3(p.pos[0], p.pos[1], p.pos[2]), q, new THREE.Vector3(1, 1, 1));
    applyRowMajor3x4(mesh, rowsOf(m4));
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
      yield;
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
    applyRowMajor3x4(node, rowsOf(propMeshes.get(p.id)!.matrix));
    const isBad = badLabels.has(p.label);
    const fill = isBad ? badFill : okFill;
    const wire = isBad ? badWire : okWire;
    if (p.kind === "mesh" && p.hulls?.length) {
      for (const hull of p.hulls) {
        yield;
        const geom = buildHullGeometry(hull);
        const mesh = new THREE.Mesh(geom, fill);
        mesh.renderOrder = 4;
        const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geom, 20), wire);
        edges.renderOrder = 5;
        node.add(mesh, edges);
      }
    } else {
      const geom = buildPropGeometry(p);
      const mesh = new THREE.Mesh(geom, fill);
      mesh.renderOrder = 4;
      const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geom, 20), wire);
      edges.renderOrder = 5;
      node.add(mesh, edges);
    }
    for (const prim of p.more ?? []) addPrimitiveMesh(node, prim, fill, wire);
    collisionGroup.add(node);
    collisionNodes.set(p.id, node);
  }
  rootGroup.add(collisionGroup);

  // Subtle CAD rest-pose ghost silhouette shown as a visual depth reference while grabbing displaced free bodies.
  const restGhostGroup = new THREE.Group();
  restGhostGroup.name = "physics-rest-ghost";
  restGhostGroup.visible = false;
  const restGhostMaterials = {
    // Drawn before the others and seen by nobody: what is behind the ghost's own face is then not shown through it.
    face: new THREE.MeshBasicMaterial({ transparent: true, colorWrite: false, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 }),
    fill: new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.16,
      depthWrite: false,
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

  // Script-driven telemetry overlay (`w.draw.*`).
  const overlayGroup = new THREE.Group();
  overlayGroup.name = "physics-overlay";
  rootGroup.add(overlayGroup);
  const overlayAssets = createOverlayAssets();

  const solidToBody = new Map<number, CompiledBody>();
  for (const b of scene.bodies) {
    for (const sIdx of b.solids) solidToBody.set(sIdx, b);
  }

  // The last of what takes long, and with what only the graphics card holds: nothing stops the rest of the way.
  const setting = kept ?? (yield* drawing.makeSetting(s.renderer, scene.setting, laid));
  const was = s.physics?.was ?? seenBefore(s);
  if (setting) rootGroup.add(setting.object);
  if (s.physics) clearPhysicsScene(s, s.physics, !!kept);
  const sun = setting?.sun ?? new Sun({ from: [0.48, -0.56, 1.65], color: "#fff4e4", strength: 1.9 }, initialBounds.getCenter(new THREE.Vector3()).toArray());
  // The arm that comes in to it throws its shadow too, and what is lifted or let fall.
  sun.cover(initialBounds.clone().expandByScalar(Math.min(700, 200 + room.size * 1.5)));
  sun.settle();
  const studio = setting ? [] : studioFloor(s, scene.floorZ, initialBounds);
  if (setting) {
    for (const { light } of s.lamps) light.visible = false;
    s.grid.visible = false;
    s.scene.environment = setting.around;
    s.scene.environmentIntensity = setting.fill;
  } else rootGroup.add(sun.object, ...studio);

  s.scene.add(rootGroup);
  return (s.physics = {
    active: true,
    coming: true,
    scene,
    floorZ: scene.floorZ,
    moves: new Array<number[] | null>(scene.solidCount).fill(null),
    drawn: null,
    showCollisions: showCollisions || penetrations.length > 0,
    rootGroup,
    was,
    contact,
    stale: true,
    under: null,
    outline,
    outlined: null,
    bodyShapes: new Map(),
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
    overlayGroup,
    overlayAssets,
    overlayLabels: [],
    overlayLabelCache: new Map(),
    lastGrabLine: null,
    solidToBody,
    meshToProp,
    leans: null,
    clock: 0,
    drawing,
    setting,
    sun,
    laid,
    along: studio,
  });
}

const seenBefore = (s: State): Before => ({
  lamps: s.lamps.map(({ light }) => ({ light, intensity: light.intensity, visible: light.visible })),
  environment: s.scene.environment,
  environmentIntensity: s.scene.environmentIntensity,
  grid: s.grid.visible,
  eye: {
    at: activeCamera(s).position.clone(),
    target: s.controls.target.clone(),
    fov: s.camera.fov,
    near: s.camera.near,
    far: s.camera.far,
    fitted: s.fitted,
    farthest: s.controls.maxDistance,
    lowest: s.controls.maxPolarAngle,
  },
});

/** The studio's floor: a matte disk under the view's own grid, and the lamps turned down for the light that throws shadows on it. */
function studioFloor(s: State, floorZ: number, bounds: THREE.Box3): THREE.Object3D[] {
  const center = bounds.getCenter(new THREE.Vector3());
  const extent = bounds.getSize(new THREE.Vector3());
  const span = Math.max(160, Math.max(extent.x, extent.y, extent.z) * 0.95);
  const [hemi, key, rim] = s.lamps.map(({ light }) => light);
  if (hemi) hemi.intensity *= 1.18;
  if (key) key.intensity *= 0.48;
  if (rim) rim.intensity *= 1.25;
  const radius = Math.max(460, span * 2.2);
  const disk = new THREE.RingGeometry(0, radius, 64, 12);
  // It fades out before it ends, or its rim is a horizon.
  const out = disk.getAttribute("position");
  const shade = Array.from({ length: out.count }, (_, i) => [1, 1, 1, 1 - THREE.MathUtils.smoothstep(Math.hypot(out.getX(i), out.getY(i)) / radius, 0.45, 1)]);
  disk.setAttribute("color", new THREE.Float32BufferAttribute(shade.flat(), 4));
  const floor = new THREE.Mesh(disk, new THREE.MeshStandardMaterial({ color: 0x1c2129, vertexColors: true, roughness: 0.94, metalness: 0.02, transparent: true, opacity: 0.78, depthWrite: false }));
  floor.position.set(center.x, center.y, floorZ - 0.12);
  floor.renderOrder = -3;
  const shadow = new THREE.Mesh(new THREE.CircleGeometry(radius, 64), new THREE.ShadowMaterial({ opacity: 0.42, depthWrite: false }));
  shadow.position.set(center.x, center.y, floorZ - 0.04);
  shadow.renderOrder = -2;
  floor.receiveShadow = shadow.receiveShadow = true;
  return [floor, shadow];
}

/** How wide the view opens in a place, degrees: wider than on the part alone, so that the room round it is seen too. */
const PLACE_FOV = 38;
/** Nothing in a place is nearer to the eye than this share of the way to what it looks at, nor farther than its backdrop, mm. */
const NEAREST = 0.02;
const FARTHEST = 30000;
/** How far off a place can be looked at from, mm: from inside the room. */
const BACK_OFF = 2600;

/** From where a place is first looked at: standing before it a little to the right, and higher over what is flat. */
function standingIn({ turn }: SettingView, { hx, hy, tall }: { hx: number; hy: number; tall: number }): [number, number, number] {
  const flat = Math.min(1, Math.max(0, 1 - tall / Math.max(hx, hy)));
  const from = new THREE.Vector3(0.42, -1, 0.3 + flat * 0.2).applyAxisAngle(new THREE.Vector3(0, 0, 1), (turn * Math.PI) / 180);
  return [from.x, from.y, from.z];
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
  const most = Math.max(size.x, size.y, size.z);
  s.camera.fov = p.setting ? PLACE_FOV : CAMERA_FOV;
  if (p.setting) {
    // Room about it for the place to be seen, more of it over the part than under; and a small part is seen among things of their own size, not alone.
    box.expandByScalar(Math.max(most * 0.24, (130 - most) * 0.38));
    box.max.z += most * 0.16 + 14;
  } else box.expandByScalar(Math.max(8, most * 0.09));
  frameBox(s, box, from ?? lookedFrom(s));
}

/** Keep the eye in the place: over the surface, inside the room, and its view as deep as the backdrop is far. */
function keepIn(s: State, p: PhysicsVisualState) {
  const { controls, camera } = s;
  const away = camera.position.distanceTo(controls.target);
  controls.maxDistance = BACK_OFF;
  controls.maxPolarAngle = Math.acos(Math.max(-1, Math.min(0.99, (p.floorZ + 6 - controls.target.z) / Math.max(1, away))));
  const near = Math.max(0.1, away * NEAREST);
  if (s.ortho || (Math.abs(camera.near / near - 1) < 0.1 && camera.far === FARTHEST)) return;
  camera.near = near;
  camera.far = FARTHEST;
  camera.updateProjectionMatrix();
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
    if (prop) {
      probeTopZ += prop.kind === "mesh" && prop.boxMm ? Math.max(8, prop.boxMm[5]) : Math.max(prop.size[0] ?? 8, prop.size[1] ?? 8);
    }
  }

  _downRay.set(new THREE.Vector3(refX, refY, probeTopZ + 3), _downDir);
  _downRay.near = 0;
  _downRay.far = Math.max(50, probeTopZ - p.floorZ + 40);
  // What it would come down on is the part, or a thing that stands by it, whichever is met first.
  const onPart = s.shown
    ? seen(s, _downRay, s.shown.mesh).find(({ faceIndex }) => {
        const grp = faceIndex == null ? null : faceForTriangle(s.shown!.groups, faceIndex);
        return grp && !heldSolids.has(grp.body);
      })
    : undefined;
  const others = [...p.propMeshes].filter(([id]) => id !== line.bodyId).map(([, mesh]) => mesh);
  const onThing = _downRay.intersectObjects(others, false)[0];
  const met = onThing && (!onPart || onThing.distance < onPart.distance) ? onThing : onPart;
  const hitSurface: Vec3 | null = met ? met.point.toArray() : null;

  // Anchor the plumb line cleanly at the held point if above the surface, otherwise at the top crown above the surface.
  const targetZ = hitSurface ? hitSurface[2] : p.floorZ;
  const lineStartZ = line.anchorMm[2] > targetZ + 2 ? line.anchorMm[2] : probeTopZ;
  updateDropPlumbGuide(p.gizmoRig, [refX, refY, lineStartZ], hitSurface, p.floorZ);
}

export function applyPhysicsFrame(s: State, snap: PhysicsSnapshot, drawn: () => void) {
  const p = s.physics;
  if (!p?.active) return;
  if (snap.placed) {
    p.fading = asItWas(s, p);
  }
  p.moves = snap.solidMoves;
  p.clock = snap.simTimeS;
  p.leans = snap.surface?.move ?? null;
  p.drawn = drawn;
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

  p.stale = true;
  showPart(s);
  updateGrabLineAndGizmo(s, p, snap.grabLine);
  updatePhysicsDropGuide(s, p, snap.grabLine);
  updateRestPoseGhost(s, p, snap.grabLine);
  updatePhysicsOverlay(s, p, snap.overlay);
  showMoving(s, snap);
  s.redraw();
}

const OVERLAY_UP_Y = new THREE.Vector3(0, 1, 0);
const OVERLAY_UP_Z = new THREE.Vector3(0, 0, 1);

function createOverlayAssets(): OverlayAssets {
  const unitCyl = new THREE.CylinderGeometry(1, 1, 1, 12);
  unitCyl.translate(0, 0.5, 0);
  const unitCone = new THREE.ConeGeometry(1, 1, 12);
  unitCone.translate(0, 0.5, 0);
  const unitSphere = new THREE.SphereGeometry(1, 16, 12);
  const ringPts: THREE.Vector3[] = [];
  const segs = 32;
  for (let i = 0; i < segs; i++) {
    const a = (i / segs) * Math.PI * 2;
    ringPts.push(new THREE.Vector3(Math.cos(a), Math.sin(a), 0));
  }
  const unitRing = new THREE.BufferGeometry().setFromPoints(ringPts);
  return { unitCyl, unitCone, unitSphere, unitRing, meshMats: new Map(), lineMats: new Map(), spriteMats: [] };
}

const OVERLAY_MAT_EVICT_THRESHOLD = 32;

function getOverlayMeshMat(assets: OverlayAssets, color: string, alpha: number): THREE.MeshBasicMaterial {
  const key = `${color}|${alpha}`;
  let entry = assets.meshMats.get(key);
  if (!entry) {
    entry = {
      mat: new THREE.MeshBasicMaterial({
        color,
        transparent: alpha < 0.99,
        opacity: alpha,
        depthWrite: alpha >= 0.99,
        toneMapped: false,
      }),
      used: true,
    };
    assets.meshMats.set(key, entry);
  } else {
    entry.used = true;
  }
  return entry.mat;
}

function getOverlayLineMat(assets: OverlayAssets, color: string): THREE.LineBasicMaterial {
  let entry = assets.lineMats.get(color);
  if (!entry) {
    entry = { mat: new THREE.LineBasicMaterial({ color, toneMapped: false }), used: true };
    assets.lineMats.set(color, entry);
  } else {
    entry.used = true;
  }
  return entry.mat;
}

function getOverlaySpriteMat(assets: OverlayAssets, slot: number, tex: THREE.CanvasTexture): THREE.SpriteMaterial {
  let mat = assets.spriteMats[slot];
  if (!mat) {
    mat = new THREE.SpriteMaterial({
      map: tex,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    assets.spriteMats[slot] = mat;
  } else if (mat.map !== tex) {
    mat.map = tex;
  }
  return mat;
}

function getOverlayLabelEntry(
  cache: Map<string, OverlayLabelCacheEntry>,
  text: string,
  color: string,
): OverlayLabelCacheEntry | null {
  const key = `${text}\0${color}`;
  const existing = cache.get(key);
  if (existing) {
    existing.used = true;
    return existing;
  }
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const font = "600 28px system-ui, -apple-system, sans-serif";
  ctx.font = font;
  const padX = 16;
  const h = 44;
  const w = Math.max(44, Math.ceil(ctx.measureText(text).width) + padX * 2);
  canvas.width = w;
  canvas.height = h;
  ctx.font = font;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const r = 12;
  ctx.beginPath();
  ctx.moveTo(1 + r, 1);
  ctx.lineTo(w - 1 - r, 1);
  ctx.arcTo(w - 1, 1, w - 1, 1 + r, r);
  ctx.lineTo(w - 1, h - 1 - r);
  ctx.arcTo(w - 1, h - 1, w - 1 - r, h - 1, r);
  ctx.lineTo(1 + r, h - 1);
  ctx.arcTo(1, h - 1, 1, h - 1 - r, r);
  ctx.lineTo(1, 1 + r);
  ctx.arcTo(1, 1, 1 + r, 1, r);
  ctx.closePath();
  ctx.fillStyle = "rgba(15, 23, 42, 0.86)";
  ctx.fill();
  ctx.strokeStyle = color;
  ctx.lineWidth = 2.5;
  ctx.stroke();
  ctx.fillStyle = color;
  ctx.fillText(text, w / 2, h / 2 + 1);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  const entry: OverlayLabelCacheEntry = { tex, aspect: w / h, used: true };
  cache.set(key, entry);
  return entry;
}

/** Detach per-frame overlay nodes and dispose only per-frame geometries (lines), keeping pooled geometries and materials alive across frames to avoid WebGL shader churn. */
function clearOverlayGroup(p: PhysicsVisualState) {
  for (const child of [...p.overlayGroup.children]) {
    child.traverse((obj) => {
      const renderable = obj as THREE.Mesh | THREE.Line | THREE.LineLoop;
      if (renderable.userData.ownedGeom && renderable.geometry) {
        renderable.geometry.dispose();
      }
    });
    p.overlayGroup.remove(child);
  }
  p.overlayLabels.length = 0;
}

function disposeOverlay(p: PhysicsVisualState) {
  clearOverlayGroup(p);
  p.overlayAssets.unitCyl.dispose();
  p.overlayAssets.unitCone.dispose();
  p.overlayAssets.unitSphere.dispose();
  p.overlayAssets.unitRing.dispose();
  for (const entry of p.overlayAssets.meshMats.values()) entry.mat.dispose();
  p.overlayAssets.meshMats.clear();
  for (const entry of p.overlayAssets.lineMats.values()) entry.mat.dispose();
  p.overlayAssets.lineMats.clear();
  for (const mat of p.overlayAssets.spriteMats) mat.dispose();
  p.overlayAssets.spriteMats.length = 0;
  for (const entry of p.overlayLabelCache.values()) {
    entry.tex.dispose();
  }
  p.overlayLabelCache.clear();
}

function scaleOverlayLabels(s: State, p: PhysicsVisualState, viewportHeightPx: number) {
  if (!p.overlayLabels.length || viewportHeightPx <= 0) return;
  const heightPx = 22;
  for (const sprite of p.overlayLabels) {
    const wpp = worldPerPixel(s, sprite.position, viewportHeightPx);
    const hWorld = Math.max(2, heightPx * wpp);
    const aspect = (sprite.userData.aspect as number) || 2;
    sprite.scale.set(hWorld * aspect, hWorld, 1);
  }
}

function addOverlayLabelSprite(p: PhysicsVisualState, posMm: THREE.Vector3, text: string, color: string) {
  if (!text.trim()) return;
  const entry = getOverlayLabelEntry(p.overlayLabelCache, text, color);
  if (!entry) return;
  const mat = getOverlaySpriteMat(p.overlayAssets, p.overlayLabels.length, entry.tex);
  const sprite = new THREE.Sprite(mat);
  sprite.position.copy(posMm);
  sprite.renderOrder = 12;
  sprite.userData.aspect = entry.aspect;
  p.overlayGroup.add(sprite);
  p.overlayLabels.push(sprite);
}

function finiteVec3(v: Vec3): boolean {
  return Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]);
}

/** Render pure-data `w.draw.*` overlay telemetry commands (SI meters converted to mm). */
function updatePhysicsOverlay(s: State, p: PhysicsVisualState, cmds?: readonly SimDrawCmd[]) {
  if (!cmds?.length) {
    if (p.overlayGroup.children.length > 0) clearOverlayGroup(p);
    if (p.overlayLabelCache.size > 0) {
      for (const mat of p.overlayAssets.spriteMats) mat.map = null;
      for (const entry of p.overlayLabelCache.values()) {
        entry.tex.dispose();
      }
      p.overlayLabelCache.clear();
    }
    return;
  }

  for (const entry of p.overlayLabelCache.values()) entry.used = false;
  for (const entry of p.overlayAssets.meshMats.values()) entry.used = false;
  for (const entry of p.overlayAssets.lineMats.values()) entry.used = false;
  clearOverlayGroup(p);

  for (const cmd of cmds) {
    switch (cmd.kind) {
      case "arrow": {
        if (!finiteVec3(cmd.fromM) || !finiteVec3(cmd.toM)) continue;
        const from = new THREE.Vector3(cmd.fromM[0] * 1000, cmd.fromM[1] * 1000, cmd.fromM[2] * 1000);
        const to = new THREE.Vector3(cmd.toM[0] * 1000, cmd.toM[1] * 1000, cmd.toM[2] * 1000);
        const delta = to.clone().sub(from);
        const len = delta.length();
        if (!Number.isFinite(len) || len < 1e-3) continue;
        const dir = delta.divideScalar(len);
        const r = Math.max(0.2, cmd.radiusMm ?? 1.5);
        const headLen = Math.min(len * 0.45, Math.max(r * 4, len * 0.22));
        const shaftLen = Math.max(0, len - headLen);
        const headRadius = r * 2.4;
        const q = new THREE.Quaternion().setFromUnitVectors(OVERLAY_UP_Y, dir);
        const mat = getOverlayMeshMat(p.overlayAssets, cmd.color, 1);
        const group = new THREE.Group();
        if (shaftLen > 1e-3) {
          const shaft = new THREE.Mesh(p.overlayAssets.unitCyl, mat);
          shaft.position.copy(from);
          shaft.quaternion.copy(q);
          shaft.scale.set(r, shaftLen, r);
          shaft.renderOrder = 8;
          group.add(shaft);
        }
        const head = new THREE.Mesh(p.overlayAssets.unitCone, mat);
        head.position.copy(from).addScaledVector(dir, shaftLen);
        head.quaternion.copy(q);
        head.scale.set(headRadius, headLen, headRadius);
        head.renderOrder = 8;
        group.add(head);
        p.overlayGroup.add(group);
        if (cmd.label) {
          addOverlayLabelSprite(p, to.clone().addScaledVector(dir, r * 3), cmd.label, cmd.color);
        }
        break;
      }
      case "line": {
        const pts: THREE.Vector3[] = [];
        for (const pt of cmd.pointsM) {
          if (finiteVec3(pt)) pts.push(new THREE.Vector3(pt[0] * 1000, pt[1] * 1000, pt[2] * 1000));
        }
        if (pts.length < 2) continue;
        const geom = new THREE.BufferGeometry().setFromPoints(pts);
        const mat = getOverlayLineMat(p.overlayAssets, cmd.color);
        const line = new THREE.Line(geom, mat);
        line.userData.ownedGeom = true;
        line.renderOrder = 8;
        p.overlayGroup.add(line);
        break;
      }
      case "ring": {
        if (!finiteVec3(cmd.centerM) || !Number.isFinite(cmd.radiusMm) || cmd.radiusMm <= 0) continue;
        const n = finiteVec3(cmd.normal) ? new THREE.Vector3(...cmd.normal) : new THREE.Vector3(0, 0, 1);
        if (n.lengthSq() < 1e-12) n.set(0, 0, 1);
        else n.normalize();
        const mat = getOverlayLineMat(p.overlayAssets, cmd.color);
        const ring = new THREE.LineLoop(p.overlayAssets.unitRing, mat);
        ring.position.set(cmd.centerM[0] * 1000, cmd.centerM[1] * 1000, cmd.centerM[2] * 1000);
        ring.quaternion.setFromUnitVectors(OVERLAY_UP_Z, n);
        ring.scale.setScalar(cmd.radiusMm);
        ring.renderOrder = 8;
        p.overlayGroup.add(ring);
        break;
      }
      case "sphere": {
        if (!finiteVec3(cmd.centerM) || !Number.isFinite(cmd.radiusMm) || cmd.radiusMm <= 0) continue;
        // Quantize alpha to 1% buckets so animated opacities reuse pooled materials instead of growing the map without bound.
        const alpha = Math.round(Math.min(1, Math.max(0.05, cmd.alpha ?? 0.7)) * 100) / 100;
        const mat = getOverlayMeshMat(p.overlayAssets, cmd.color, alpha);
        const mesh = new THREE.Mesh(p.overlayAssets.unitSphere, mat);
        mesh.position.set(cmd.centerM[0] * 1000, cmd.centerM[1] * 1000, cmd.centerM[2] * 1000);
        mesh.scale.setScalar(cmd.radiusMm);
        mesh.renderOrder = 7;
        p.overlayGroup.add(mesh);
        break;
      }
      case "label": {
        if (!finiteVec3(cmd.posM)) continue;
        addOverlayLabelSprite(p, new THREE.Vector3(cmd.posM[0] * 1000, cmd.posM[1] * 1000, cmd.posM[2] * 1000), cmd.text, cmd.color);
        break;
      }
    }
  }

  for (let i = p.overlayLabels.length; i < p.overlayAssets.spriteMats.length; i++) {
    p.overlayAssets.spriteMats[i]!.map = null;
  }
  for (const [key, entry] of p.overlayLabelCache) {
    if (!entry.used) {
      entry.tex.dispose();
      p.overlayLabelCache.delete(key);
    }
  }
  // Evict stale color materials once the pool grows large, sparing one previously-rendered material per kind so WebGL's program refcount never drops to zero across a sweep frame.
  if (p.overlayAssets.meshMats.size > OVERLAY_MAT_EVICT_THRESHOLD) {
    let spared = false;
    for (const [key, entry] of p.overlayAssets.meshMats) {
      if (!entry.used) {
        if (!spared) {
          spared = true;
          continue;
        }
        entry.mat.dispose();
        p.overlayAssets.meshMats.delete(key);
      }
    }
  }
  if (p.overlayAssets.lineMats.size > OVERLAY_MAT_EVICT_THRESHOLD) {
    let spared = false;
    for (const [key, entry] of p.overlayAssets.lineMats) {
      if (!entry.used) {
        if (!spared) {
          spared = true;
          continue;
        }
        entry.mat.dispose();
        p.overlayAssets.lineMats.delete(key);
      }
    }
  }
  scaleOverlayLabels(s, p, s.renderer.domElement.clientHeight);
}

/** How long what was put elsewhere takes to be gone from where it was and there where it is, ms. */
const FADES = 260;

/** A picture over the view of all as it is drawn now, which goes away once the view has another: what is put elsewhere fades from the one place into the other, and what stays where it is shows none of it. */
function asItWas(s: State, p: PhysicsVisualState): Fading | null {
  const { domElement } = s.renderer;
  if (p.coming || !domElement.parentElement) return null;
  p.fading?.picture.remove();
  const picture = document.createElement("canvas");
  [picture.width, picture.height] = [domElement.width, domElement.height];
  // What the view was drawn with last is not kept for anyone to read.
  s.renderer.render(s.scene, activeCamera(s));
  picture.getContext("2d")!.drawImage(domElement, 0, 0);
  picture.setAttribute("aria-hidden", "true");
  picture.style.cssText = "position:absolute;inset:0;width:100%;height:100%;pointer-events:none";
  domElement.after(picture);
  return { picture, since: null };
}

/** Takes that a little farther; true while there is some of it left. */
function fade(p: PhysicsVisualState, now: number): boolean {
  if (!p.fading) return false;
  p.fading.since ??= now;
  const left = 1 - (now - p.fading.since) / FADES;
  p.fading.picture.style.opacity = `${left * left * (3 - 2 * left)}`;
  if (left > 0) return true;
  p.fading.picture.remove();
  p.fading = null;
  return false;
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

/** The part of the shown mesh that is these solids, at rest, as a shape of its own. */
function shapeOf(s: State, targetSolids: ReadonlySet<number>): THREE.BufferGeometry | null {
  const view = s.shown;
  if (!view) return null;
  const pos = view.mesh.geometry.getAttribute("position") as THREE.BufferAttribute | undefined;
  const idx = view.mesh.geometry.getIndex();
  if (!pos || !idx) return null;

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
  return geom;
}

function buildRestGhostNode(
  s: State,
  body: CompiledBody,
  { face, fill, wire }: PhysicsVisualState["restGhostMaterials"],
): THREE.Group | null {
  const geom = shapeOf(s, restGhostSolidSet(body));
  if (!geom) return null;
  const node = new THREE.Group();
  node.name = `physics-rest-ghost-${body.id}`;
  applyRowMajor3x4(node, IDENTITY);
  const layers = [new THREE.Mesh(geom, face), new THREE.Mesh(geom, fill), new THREE.LineSegments(new THREE.EdgesGeometry(geom, 28), wire)];
  layers.forEach((o, i) => (o.renderOrder = 3 + i));
  node.add(...layers);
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
    const built = buildRestGhostNode(s, body, p.restGhostMaterials);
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

/** Have the part darken what it stands on, as it is drawn now. */
function standOn({ shown }: State, p: PhysicsVisualState) {
  if (!shown || shown === p.under?.view) return;
  if (p.under) {
    // Drawn finer than it was, or anew: what was worked out by its shapes is a little beside them now.
    forgetShapes(p);
  }
  p.under?.out();
  p.under = { view: shown, out: p.contact.add(shown.mesh, { inject: (shader) => injectBodyXform(shader, shown.xform, false) }) };
  p.stale = true;
}

/** Before each frame is drawn: what goes by the camera, and what moves of itself. True asks for another frame. */
export function tickPhysics(s: State, viewportHeightPx: number, now: number): boolean {
  const p = s.physics;
  if (!p?.active) return false;
  if (p.gizmoRig.gizmoGroup.visible) scalePhysicsGizmo(p.gizmoRig, s, viewportHeightPx);
  if (p.overlayLabels.length > 0) scaleOverlayLabels(s, p, viewportHeightPx);
  const goes = !!p.moving && follow(s, p.moving);
  if (p.setting) keepIn(s, p);
  activeCamera(s).updateMatrixWorld();
  standOn(s, p);
  if (p.stale) {
    p.propsGroup.updateMatrixWorld();
    p.contact.draw(s.renderer);
    p.stale = false;
  }
  p.outline.draw(s.renderer, activeCamera(s));
  p.drawn?.();
  p.drawn = null;
  return fade(p, now) || goes;
}

/** A body's own shape as it is drawn, at rest. */
function bodyShape(s: State, p: PhysicsVisualState, { id, solids }: CompiledBody): THREE.BufferGeometry | null {
  const shape = p.bodyShapes.get(id) ?? shapeOf(s, new Set(solids));
  if (shape) p.bodyShapes.set(id, shape);
  return shape;
}

function forgetShapes(p: PhysicsVisualState) {
  for (const shape of p.bodyShapes.values()) shape.dispose();
  p.bodyShapes.clear();
}

/** What a prop is drawn with. */
function drawnOfProp(prop: THREE.Mesh): THREE.Mesh[] {
  return [...((prop.material as THREE.Material).visible ? [prop] : []), ...prop.children.flatMap(meshesOf)];
}

/** What `object` is made of, but for the soft dark under it, which is a drawing on the floor. */
function meshesOf(object: THREE.Object3D): THREE.Mesh[] {
  const out: THREE.Mesh[] = [];
  object.traverse((o) => o instanceof THREE.Mesh && !(o.material instanceof THREE.ShaderMaterial) && out.push(o));
  return out;
}

/** Draw a line round a body or a prop that can be moved, by its id; null takes it away. */
export function outlinePhysicsTarget(s: State, id: string | null) {
  const p = s.physics;
  if (!p?.active || p.outlined === id) return;
  p.outlined = id;
  const prop = id === null ? undefined : p.propMeshes.get(id);
  const body = p.scene.bodies.find((b) => b.id === id);
  if (prop) p.outline.show(drawnOfProp(prop).map((m) => ({ shape: m.geometry, at: () => m.matrixWorld })));
  else if (body?.solids.length) {
    const shape = bodyShape(s, p, body);
    const at = new THREE.Matrix4();
    const placed = () => {
      const m = p.moves[body.solids[0]!];
      return m ? matrixOf(m, at) : at.identity();
    };
    p.outline.show(shape ? [{ shape, at: placed }] : []);
  } else p.outline.show([]);
  s.redraw();
}

export function setPhysicsCollisionsVisible(s: State, visible: boolean) {
  if (!s.physics) return;
  s.physics.showCollisions = visible;
  s.physics.collisionGroup.visible = visible;
  s.redraw();
}

/** Take what Try it drew out of the scene, but for the place where that is `kept` for what is mounted next. */
function clearPhysicsScene(s: State, p: PhysicsVisualState, kept = false) {
  comeBack(s);
  if (!p.setting) p.sun.dispose();
  else if (!kept) p.setting.dispose();
  p.contact.dispose();
  p.outline.dispose();
  p.fading?.picture.remove();
  forgetShapes(p);
  disposeOverlay(p);
  s.scene.remove(p.rootGroup);
  disposeAll(p.rootGroup);
  for (const m of [...Object.values(p.collisionMaterials), ...Object.values(p.restGhostMaterials)]) m.dispose();
  p.restGhostCache.clear();
  s.physics = null;
  for (const { light, intensity, visible } of p.was.lamps) Object.assign(light, { intensity, visible });
  s.scene.environment = p.was.environment;
  s.scene.environmentIntensity = p.was.environmentIntensity;
  s.grid.visible = p.was.grid;
}

/** Leave Try it, and look at the part again as it was looked at before. */
export function disposePhysicsScene(s: State) {
  const p = s.physics;
  if (!p) return;
  clearPhysicsScene(s, p);
  const { at, target, fov, near, far, fitted, farthest, lowest } = p.was.eye;
  s.controls.maxDistance = farthest;
  s.controls.maxPolarAngle = lowest;
  s.flight = null;
  for (const cam of [s.camera, activeCamera(s)]) cam.position.copy(at);
  s.controls.target.copy(target);
  Object.assign(s.camera, { fov, near, far });
  s.camera.updateProjectionMatrix();
  syncOrthoCamera(s);
  s.controls.update();
  s.fitted = fitted;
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

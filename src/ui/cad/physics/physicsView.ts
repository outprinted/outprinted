import * as THREE from "three";
import { computeFlexWeights, deformFlexPositions, type FlexBandSpec } from "../../../cad/flex";
import { FINISHES } from "../../../cad/mesh/triangles";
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
import { dress, frameBox, injectBodyXform, lookedFrom, syncOrthoCamera } from "../viewportScene";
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
  /** CAD solid indices hidden in the shared CAD mesh while replaced by extended host or live flexing meshes. */
  replacedSolids: Set<number>;
  /** Dynamic pinned-end flexing band meshes updated every frame from live MuJoCo slide joints. */
  flexMeshes: FlexMeshEntry[];
  /** Latest joint values by joint id so late-loaded hardware flex meshes immediately adopt live deflection. */
  lastJointValues: Map<string, number>;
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
  /** Set once the user manually orbits, pans, or zooms; cleared on Reset view or Restart. */
  userMovedCamera?: boolean;
  /** Listener cleanup for `controls` "start" events. */
  unwatchControls?: (() => void) | null;
  /** Smooth auto-framing state when dynamic bodies or telemetry labels move near viewport edges. */
  autoFrame?: PhysicsAutoFrame | null;
}

interface FlexMeshEntry {
  spec: FlexBandSpec;
  parentSolid: number;
  mesh: THREE.Mesh;
  restPositions: Float32Array;
  weights: Float32Array;
  lastJVal: number;
}

function buildFlexMesh(baseView: View, scene: CompiledPhysicsScene, spec: FlexBandSpec): FlexMeshEntry | null {
  const srcGeom = baseView.mesh.geometry;
  const posAttr = srcGeom.getAttribute("position") as THREE.BufferAttribute | undefined;
  const colAttr = srcGeom.getAttribute("color") as THREE.BufferAttribute | undefined;
  const idxAttr = srcGeom.getIndex();
  if (!posAttr || !idxAttr) return null;
  const parentBody = scene.bodies.find((b) => b.id === spec.parentBodyId);
  const parentSolid = parentBody?.solids[0];
  if (parentSolid === undefined) return null;
  const matched = baseView.groups.filter((g) => g.body === spec.solid);
  const total = matched.reduce((n, g) => n + g.count, 0);
  if (total < 3) return null;
  const srcPos = posAttr.array as Float32Array;
  const srcCol = colAttr ? (colAttr.array as Float32Array) : null;
  const srcIdx = idxAttr.array;
  const remap = new Int32Array(posAttr.count).fill(-1);
  const unique: number[] = [];
  const outIdx = new Uint32Array(total);
  let write = 0;
  for (const g of matched) {
    for (let i = g.start, end = g.start + g.count; i < end; i++) {
      const oldV = srcIdx[i]!;
      let nv = remap[oldV]!;
      if (nv < 0) {
        nv = unique.length;
        remap[oldV] = nv;
        unique.push(oldV);
      }
      outIdx[write++] = nv;
    }
  }
  const restPositions = new Float32Array(unique.length * 3);
  const livePositions = new Float32Array(unique.length * 3);
  const colors = srcCol ? new Float32Array(unique.length * 3) : null;
  for (let i = 0; i < unique.length; i++) {
    const ov = unique[i]!;
    restPositions[i * 3] = livePositions[i * 3] = srcPos[ov * 3]!;
    restPositions[i * 3 + 1] = livePositions[i * 3 + 1] = srcPos[ov * 3 + 1]!;
    restPositions[i * 3 + 2] = livePositions[i * 3 + 2] = srcPos[ov * 3 + 2]!;
    if (colors && srcCol) {
      colors[i * 3] = srcCol[ov * 3]!;
      colors[i * 3 + 1] = srcCol[ov * 3 + 1]!;
      colors[i * 3 + 2] = srcCol[ov * 3 + 2]!;
    }
  }
  const geom = new THREE.BufferGeometry();
  geom.setAttribute("position", new THREE.BufferAttribute(livePositions, 3));
  if (colors) geom.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  geom.setIndex(new THREE.BufferAttribute(outIdx, 1));
  geom.computeVertexNormals();
  const look = baseView.looks?.[spec.solid];
  const fin = look?.finish ? FINISHES[look.finish] : undefined;
  const mat = new THREE.MeshStandardMaterial({
    vertexColors: !!colors,
    color: colors ? 0xffffff : 0x3a404a,
    roughness: fin?.roughness ?? 0.72,
    metalness: fin?.metalness ?? 0.04,
  });
  const mesh = new THREE.Mesh(geom, mat);
  mesh.name = `physics-flex-${spec.bodyId}`;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.matrixAutoUpdate = false;
  mesh.frustumCulled = false;
  const weights = computeFlexWeights(restPositions, spec.center, spec.spanAxis, spec.halfSpan, spec.plateauFrac);
  return { spec, parentSolid, mesh, restPositions, weights, lastJVal: NaN };
}

function applyFlexMeshPose(flex: FlexMeshEntry, jVal: number, parentM: readonly number[]) {
  if (!(Math.abs(jVal - flex.lastJVal) < 0.02)) {
    flex.lastJVal = jVal;
    const ax = flex.spec.slideAxis;
    const posAttr = flex.mesh.geometry.getAttribute("position") as THREE.BufferAttribute;
    deformFlexPositions(flex.restPositions, flex.weights, [ax[0] * jVal, ax[1] * jVal, ax[2] * jVal], posAttr.array as Float32Array);
    posAttr.needsUpdate = true;
    flex.mesh.geometry.computeVertexNormals();
    flex.mesh.geometry.computeBoundingSphere();
  }
  applyRowMajor3x4(flex.mesh, parentM);
}

/** Build any declared flex-band meshes missing from the active physics scene (e.g. when `/mesh?hardware=1` arrives after Try it mounts). */
export function syncPhysicsFlexMeshes(s: State): boolean {
  const p = s.physics;
  if (!p?.active || !p.scene.flexBands?.length) return false;
  const baseView = (s.hardware && s.withHardware) || s.main;
  if (!baseView) return false;
  let added = false;
  for (const spec of p.scene.flexBands) {
    if (p.flexMeshes.some((f) => f.spec.bodyId === spec.bodyId && f.spec.solid === spec.solid)) continue;
    const entry = buildFlexMesh(baseView, p.scene, spec);
    if (!entry) continue;
    p.rootGroup.add(entry.mesh);
    p.flexMeshes.push(entry);
    p.replacedSolids.add(spec.solid);
    applyFlexMeshPose(entry, p.lastJointValues?.get(spec.jointId) ?? 0, p.moves[entry.parentSolid] ?? IDENTITY);
    added = true;
  }
  return added;
}

interface PhysicsAutoFrame {
  /** Initial padded static scene bounds at rest. */
  baseBox: THREE.Box3;
  /** Monotonically grown envelope of moved dynamic bodies and their overlay telemetry. */
  liveEnvelope: THREE.Box3;
  /** Union of `baseBox` and `liveEnvelope` currently targeted by the camera. */
  framedBox: THREE.Box3;
  goalTarget: THREE.Vector3;
  goalPosition: THREE.Vector3;
  active: boolean;
  lastAt: number;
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
    if (bb.isEmpty() && b.boxMm) {
      bb.set(new THREE.Vector3(b.boxMm[0], b.boxMm[1], b.boxMm[2]), new THREE.Vector3(b.boxMm[3], b.boxMm[4], b.boxMm[5]));
      box.union(bb);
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
  // Pick up hardware that arrived while `making()` was still yielding before `s.physics` became active.
  syncPhysicsFlexMeshes(s);
  if (p.replacedSolids.size > 0 || s.editorHost) for (const v of s.views) dress(s, v);
  showPart(s);
  if (!weighed) framePhysicsScene(s, p.setting ? standingIn(p.setting, p.laid.room, !!scene.host) : undefined);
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

  const replacedSolids = new Set<number>();
  if (scene.host && scene.setting !== "studio") {
    for (const sIdx of scene.host.solids) replacedSolids.add(sIdx);
  }

  // Build dedicated dynamic CPU-deformed meshes for pinned-end flexing bands (`gives_way = True` + slide joint).
  const flexMeshes: FlexMeshEntry[] = [];
  const baseView = (s.hardware && s.withHardware) || s.main;
  if (baseView && scene.flexBands?.length) {
    for (const spec of scene.flexBands) {
      const entry = buildFlexMesh(baseView, scene, spec);
      if (!entry) continue;
      rootGroup.add(entry.mesh);
      flexMeshes.push(entry);
      replacedSolids.add(spec.solid);
    }
  }

  // The last of what takes long, and with what only the graphics card holds: nothing stops the rest of the way.
  const setting = kept ?? (yield* drawing.makeSetting(s.renderer, scene.setting, laid, scene.host));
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
  const state: PhysicsVisualState = {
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
    replacedSolids,
    flexMeshes,
    lastJointValues: new Map(),
    leans: null,
    clock: 0,
    drawing,
    setting,
    sun,
    laid,
    along: studio,
    userMovedCamera: false,
    unwatchControls: null,
    autoFrame: null,
  };
  const onUserCameraMove = () => {
    if (s.physics === state) state.userMovedCamera = true;
  };
  s.controls?.addEventListener("start", onUserCameraMove);
  state.unwatchControls = () => s.controls?.removeEventListener("start", onUserCameraMove);
  return (s.physics = state);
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

/** From where a place is first looked at: standing before it a little to the right, or a close 3/4 side view across an under-desk mounted host's extraction path. */
function standingIn({ turn }: SettingView, { hx, hy, tall }: { hx: number; hy: number; tall: number }, hasHost = false): [number, number, number] {
  const flat = Math.min(1, Math.max(0, 1 - tall / Math.max(hx, hy)));
  const from = (hasHost ? new THREE.Vector3(-1.18, -0.82, 0.18) : new THREE.Vector3(0.42, -1, 0.3 + flat * 0.2)).applyAxisAngle(
    new THREE.Vector3(0, 0, 1),
    (turn * Math.PI) / 180,
  );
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

/** NDC edge threshold past which moving dynamic bodies or telemetry labels trigger smooth auto-framing. */
const AUTO_FRAME_NDC = 0.72;
/** Target viewport fill when auto-expanding so moved bodies and pills stay comfortably inside the trigger margin. */
const AUTO_FRAME_FILLED = 0.68;
/** Ignore dynamic bodies or overlays far outside the scene (mm), matching shadow bounds. */
const AUTO_FRAME_MAX_RANGE_MM = 6000;
/** Smooth exponential lerp time constant for auto-framing camera adjustments, ms. */
const AUTO_FRAME_TAU_MS = 180;

function padPhysicsBounds(box: THREE.Box3, inSetting: boolean): THREE.Box3 {
  const size = box.getSize(new THREE.Vector3());
  const most = Math.max(size.x, size.y, size.z);
  if (inSetting) {
    // Room about it for the place to be seen, more of it over the part than under; and a small part is seen among things of their own size, not alone.
    box.expandByScalar(Math.max(most * 0.24, (130 - most) * 0.38));
    box.max.z += most * 0.16 + 14;
  } else {
    box.expandByScalar(Math.max(8, most * 0.09));
  }
  return box;
}

function createAutoFrame(baseBox: THREE.Box3, now: number): PhysicsAutoFrame {
  return {
    baseBox: baseBox.clone(),
    liveEnvelope: new THREE.Box3(),
    framedBox: baseBox.clone(),
    goalTarget: new THREE.Vector3(),
    goalPosition: new THREE.Vector3(),
    active: false,
    lastAt: now,
  };
}

/** Frame all visible CAD bodies (live poses + exact rotated spawn poses) and live props cleanly. */
export function framePhysicsScene(s: State, from?: [number, number, number]) {
  const p = s.physics;
  if (!p?.active) return;
  p.userMovedCamera = false;
  const box = computePhysicsBounds(s, p.scene, p.moves, p.propMeshes);
  if (box.isEmpty()) return;
  s.camera.fov = p.setting ? PLACE_FOV : CAMERA_FOV;
  padPhysicsBounds(box, !!p.setting);
  frameBox(s, box, from ?? lookedFrom(s));
  p.autoFrame = createAutoFrame(box, performance.now());
}

const _afRight = new THREE.Vector3();
const _afUp = new THREE.Vector3();
const _afToward = new THREE.Vector3();
const _afCorner = new THREE.Vector3();
const _afNdc = new THREE.Vector3();
const _afSphere = new THREE.Sphere();
const _afEye = new THREE.Matrix4();
const _afArrowBox = new THREE.Box3();

/** Compute target & camera position along the current view ray that frames `box` with `AUTO_FRAME_FILLED` and HUD clearance. */
function autoFrameGoal(s: State, p: PhysicsVisualState, box: THREE.Box3, outTarget: THREE.Vector3, outPosition: THREE.Vector3) {
  const cam = s.camera;
  _afToward.copy(cam.position).sub(s.controls.target);
  const curDist = _afToward.length();
  if (curDist < 1e-6) _afToward.set(0.6, -0.75, 0.55);
  _afToward.normalize();
  _afEye.lookAt(_afToward, new THREE.Vector3(), cam.up);
  _afEye.extractBasis(_afRight, _afUp, new THREE.Vector3());
  const upRad = (cam.fov * Math.PI) / 180;
  const aspect = Number.isFinite(cam.aspect) && cam.aspect > 0 ? cam.aspect : 1.5;
  const acrossRad = 2 * Math.atan(Math.tan(upRad / 2) * aspect);
  const heightPx = Math.max(1, s.renderer.domElement.clientHeight);
  const covered = s.covered ?? [0, 0];
  const over = Math.min(0.3, covered[0] / heightPx);
  const under = Math.min(0.3, covered[1] / heightPx);
  box.getBoundingSphere(_afSphere);
  let distance = curDist;
  for (const x of [box.min.x, box.max.x]) {
    for (const y of [box.min.y, box.max.y]) {
      for (const z of [box.min.z, box.max.z]) {
        _afCorner.set(x, y, z).sub(_afSphere.center);
        const need =
          _afCorner.dot(_afToward) +
          Math.max(
            Math.abs(_afCorner.dot(_afRight)) / Math.tan(acrossRad / 2),
            Math.abs(_afCorner.dot(_afUp)) / Math.tan(upRad / 2) / Math.max(0.25, 1 - over - under),
          ) /
            AUTO_FRAME_FILLED;
        if (need > distance) distance = need;
      }
    }
  }
  if (p.setting) distance = Math.min(distance, BACK_OFF * 0.95);
  outTarget.copy(_afSphere.center).addScaledVector(_afUp, (over - under) * distance * Math.tan(upRad / 2));
  outPosition.copy(outTarget).addScaledVector(_afToward, distance);
}

/** Minimum dynamic body displacement from rest (mm) before overlay labels/edges can trigger auto-framing. */
const AUTO_FRAME_MOVE_MM = 80;

/**
 * Gently expand and pan the camera when moving dynamic bodies or telemetry labels approach the viewport edge,
 * keeping stationary scenes completely untouched and yielding immediately if the user manually orbits.
 */
function updatePhysicsAutoFrame(s: State, p: PhysicsVisualState, viewportHeightPx: number, now: number): boolean {
  if (p.userMovedCamera || p.moving?.sent || p.lastGrabLine || s.flight || s.ortho) return false;
  if (!s.camera || !s.controls || !s.renderer?.domElement) return false;
  const widthPx = s.renderer.domElement.clientWidth;
  const heightPx = viewportHeightPx || s.renderer.domElement.clientHeight;
  if (widthPx <= 0 || heightPx <= 0) return false;

  if (!p.autoFrame) {
    const restBox = computePhysicsBounds(s, p.scene, [], p.propMeshes);
    if (restBox.isEmpty()) return false;
    padPhysicsBounds(restBox, !!p.setting);
    p.autoFrame = createAutoFrame(restBox, now);
  }
  const af = p.autoFrame;
  const cam = s.camera;
  cam.updateMatrixWorld();

  const baseCenter = af.baseBox.getCenter(new THREE.Vector3());
  const inRange = (x: number, y: number, z: number) =>
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    Number.isFinite(z) &&
    Math.hypot(x - baseCenter.x, y - baseCenter.y) < AUTO_FRAME_MAX_RANGE_MM &&
    z > p.floorZ - 1000 &&
    z < baseCenter.z + AUTO_FRAME_MAX_RANGE_MM;

  const liveBox = new THREE.Box3();
  const checkPoints: THREE.Vector3[] = [];
  let hasMovedBody = false;

  const addBodyBox = (box: THREE.Box3, movedEnough: boolean) => {
    if (box.isEmpty()) return;
    const c = box.getCenter(new THREE.Vector3());
    if (!inRange(c.x, c.y, c.z)) return;
    if (movedEnough || !af.baseBox.containsBox(box)) hasMovedBody = true;
    liveBox.union(box);
    for (const x of [box.min.x, box.max.x]) {
      for (const y of [box.min.y, box.max.y]) {
        for (const z of [box.min.z, box.max.z]) {
          checkPoints.push(new THREE.Vector3(x, y, z));
        }
      }
    }
  };

  for (const b of p.scene.bodies) {
    if (b.fixed) continue;
    const bb = new THREE.Box3();
    const m = b.solids.length > 0 ? p.moves[b.solids[0]!] : null;
    if (b.boxMm) {
      const local = new THREE.Box3(
        new THREE.Vector3(b.boxMm[0], b.boxMm[1], b.boxMm[2]),
        new THREE.Vector3(b.boxMm[3], b.boxMm[4], b.boxMm[5]),
      );
      if (m) {
        expandBoxByCorners(bb, local, (pt) => {
          const { x, y, z } = pt;
          pt.set(
            m[0]! * x + m[1]! * y + m[2]! * z + m[3]!,
            m[4]! * x + m[5]! * y + m[6]! * z + m[7]!,
            m[8]! * x + m[9]! * y + m[10]! * z + m[11]!,
          );
        });
      } else {
        bb.copy(local);
      }
    } else if (s.shown) {
      for (const sIdx of b.solids) {
        const wb = s.shown.xform.worldBoxes[sIdx];
        if (wb) {
          bb.expandByPoint(new THREE.Vector3(wb[0], wb[1], wb[2]));
          bb.expandByPoint(new THREE.Vector3(wb[3], wb[4], wb[5]));
        }
      }
    }
    const com = liveBodyCom(p, b);
    if (bb.isEmpty()) {
      bb.setFromCenterAndSize(new THREE.Vector3(com[0], com[1], com[2]), new THREE.Vector3(40, 40, 40));
    }
    const displaced = Math.hypot(com[0] - b.com[0], com[1] - b.com[1], com[2] - b.com[2]);
    addBodyBox(bb, displaced > AUTO_FRAME_MOVE_MM);
  }

  for (const prop of p.scene.props) {
    if (prop.fixed) continue;
    const liveMesh = p.propMeshes.get(prop.id);
    const pb = new THREE.Box3();
    let displaced = 0;
    if (liveMesh) {
      const px = liveMesh.matrix.elements[12]!;
      const py = liveMesh.matrix.elements[13]!;
      const pz = liveMesh.matrix.elements[14]!;
      displaced = Math.hypot(px - prop.pos[0], py - prop.pos[1], pz - prop.pos[2]);
      if (prop.kind === "mesh" && prop.boxMm) {
        const local = new THREE.Box3(
          new THREE.Vector3(prop.boxMm[0], prop.boxMm[1], prop.boxMm[2]),
          new THREE.Vector3(prop.boxMm[3], prop.boxMm[4], prop.boxMm[5]),
        );
        expandBoxByCorners(pb, local, (pt) => pt.applyMatrix4(liveMesh.matrix));
      } else {
        const r =
          prop.kind === "box" || prop.kind === "mesh"
            ? Math.hypot(prop.size[0] ?? 10, prop.size[1] ?? 10, prop.size[2] ?? 10)
            : Math.hypot(prop.size[0] ?? 5, prop.size[1] ?? 0);
        pb.set(new THREE.Vector3(px - r, py - r, pz - r), new THREE.Vector3(px + r, py + r, pz + r));
      }
    }
    addBodyBox(pb, displaced > AUTO_FRAME_MOVE_MM);
  }

  if (hasMovedBody && p.overlayLabels.length > 0) {
    _afRight.setFromMatrixColumn(cam.matrixWorld, 0).normalize();
    _afUp.setFromMatrixColumn(cam.matrixWorld, 1).normalize();
    for (const sprite of p.overlayLabels) {
      const pos = sprite.position;
      if (!inRange(pos.x, pos.y, pos.z)) continue;
      // Include the full frosted pill width/height in camera space so wide pills like `ALT 0.65m | 6.9N` never clip at edges.
      const halfW = Math.max(20, sprite.scale.x * 0.58);
      const halfH = Math.max(12, sprite.scale.y * 0.65);
      for (const sx of [-1, 1]) {
        for (const sy of [-1, 1]) {
          const corner = pos.clone().addScaledVector(_afRight, sx * halfW).addScaledVector(_afUp, sy * halfH);
          liveBox.expandByPoint(corner);
          checkPoints.push(corner);
        }
      }
    }
  }

  if (hasMovedBody && p.overlayGroup.children.length > 0) {
    for (const child of p.overlayGroup.children) {
      if (!(child instanceof THREE.Group)) continue;
      _afArrowBox.setFromObject(child);
      if (_afArrowBox.isEmpty()) continue;
      const c = _afArrowBox.getCenter(new THREE.Vector3());
      if (inRange(c.x, c.y, c.z)) liveBox.union(_afArrowBox);
    }
  }

  if (hasMovedBody && !liveBox.isEmpty()) {
    const covered = s.covered ?? [0, 0];
    const topLimit = Math.min(AUTO_FRAME_NDC, 1 - (2 * covered[0]) / heightPx - 0.12);
    const botLimit = Math.max(-AUTO_FRAME_NDC, -1 + (2 * covered[1]) / heightPx + 0.12);
    let clipped = false;
    for (const pt of checkPoints) {
      _afNdc.copy(pt).project(cam);
      if (Math.abs(_afNdc.x) > AUTO_FRAME_NDC || _afNdc.y > topLimit || _afNdc.y < botLimit || _afNdc.z > 1 || _afNdc.z < -1) {
        clipped = true;
        break;
      }
    }
    if (clipped || (af.active && !af.liveEnvelope.containsBox(liveBox))) {
      af.liveEnvelope.union(liveBox);
      af.framedBox.copy(af.baseBox).union(af.liveEnvelope);
      autoFrameGoal(s, p, af.framedBox, af.goalTarget, af.goalPosition);
      af.active = true;
    }
  }

  const dt = Math.min(250, Math.max(0, now - af.lastAt));
  af.lastAt = now;
  if (!af.active) return false;

  const remT = s.controls.target.distanceTo(af.goalTarget);
  const remP = cam.position.distanceTo(af.goalPosition);
  if (remT < 0.5 && remP < 0.5) {
    s.controls.target.copy(af.goalTarget);
    cam.position.copy(af.goalPosition);
    cam.lookAt(s.controls.target);
    return false;
  }

  const alpha = dt > 0 ? 1 - Math.exp(-dt / AUTO_FRAME_TAU_MS) : 0.15;
  s.controls.target.lerp(af.goalTarget, alpha);
  cam.position.lerp(af.goalPosition, alpha);
  cam.lookAt(s.controls.target);
  const dist = cam.position.distanceTo(s.controls.target);
  if (!p.setting && cam.far < dist * 20) {
    cam.far = dist * 20;
    cam.updateProjectionMatrix();
  }
  if (s.fitted) {
    s.fitted.at.copy(cam.position);
    s.fitted.target.copy(s.controls.target);
    s.fitted.box?.copy(af.framedBox);
  }
  return true;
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
  const others = [
    ...[...p.propMeshes].filter(([id]) => id !== line.bodyId).map(([, mesh]) => mesh),
    ...(p.setting?.hostMesh ? [p.setting.hostMesh] : []),
  ];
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

  // Update pinned-end flexing band meshes to match live MuJoCo slide deflection while staying anchored to their parent.
  const joints = (p.lastJointValues ??= new Map());
  joints.clear();
  for (const j of snap.joints) joints.set(j.id, j.value);
  for (const flex of p.flexMeshes ?? []) {
    applyFlexMeshPose(flex, joints.get(flex.spec.jointId) ?? 0, snap.solidMoves[flex.parentSolid] ?? IDENTITY);
  }

  p.stale = true;
  showPart(s);
  updateGrabLineAndGizmo(s, p, snap.grabLine);
  updatePhysicsDropGuide(s, p, snap.grabLine);
  updateRestPoseGhost(s, p, snap.grabLine);
  updatePhysicsOverlay(s, p, snap.overlay);
  showMoving(s, snap);
  if (snap.placed) {
    const shouldReframe = !!p.autoFrame?.active && !p.userMovedCamera;
    p.userMovedCamera = false;
    if (shouldReframe) framePhysicsScene(s);
    else p.autoFrame = null;
  }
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

/** Parse `#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`, or `rgb(...)` / `rgba(...)` into sRGB 0..255 channels. */
function parseRgbChannels(raw: string): [number, number, number] | null {
  const s = raw.trim().toLowerCase();
  const hex3 = /^#([0-9a-f])([0-9a-f])([0-9a-f])[0-9a-f]?$/.exec(s);
  if (hex3) {
    return [Number.parseInt(hex3[1]! + hex3[1]!, 16), Number.parseInt(hex3[2]! + hex3[2]!, 16), Number.parseInt(hex3[3]! + hex3[3]!, 16)];
  }
  const hex6 = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})(?:[0-9a-f]{2})?$/.exec(s);
  if (hex6) {
    return [Number.parseInt(hex6[1]!, 16), Number.parseInt(hex6[2]!, 16), Number.parseInt(hex6[3]!, 16)];
  }
  const rgb = /^rgba?\(\s*([\d.]+)(%?)\s*[,\s]\s*([\d.]+)(%?)\s*[,\s]\s*([\d.]+)(%?)(?:\s*[,/]\s*[\d.]+%?)?\s*\)$/.exec(s);
  if (rgb) {
    const ch = (v: string, pct: string) => Math.max(0, Math.min(255, pct ? (Number(v) / 100) * 255 : Number(v)));
    const out: [number, number, number] = [ch(rgb[1]!, rgb[2]!), ch(rgb[3]!, rgb[4]!), ch(rgb[5]!, rgb[6]!)];
    if (out.every(Number.isFinite)) return out;
  }
  return null;
}

/** Auto-contrast frosted pill colors for a 3D overlay text sprite so dark colors like `#0f172a` stay legible over any backdrop. */
function overlayLabelPillStyle(rawColor: string, ctx: CanvasRenderingContext2D): { fill: string; border: string; text: string } {
  const darkPill = (text: string) => ({
    fill: "rgba(15, 23, 42, 0.88)",
    border: "rgba(248, 250, 252, 0.22)",
    text,
  });
  const lightPill = (text: string) => ({
    fill: "rgba(248, 250, 252, 0.94)",
    border: "rgba(15, 23, 42, 0.22)",
    text,
  });
  const trimmed = rawColor.trim();
  if (!trimmed) return darkPill("#f8fafc");
  let rgb = parseRgbChannels(trimmed);
  let resolved = trimmed;
  if (!rgb) {
    // Probe CSS named/hsl colors via the 2D canvas parser without logging WebGL/Three warnings on invalid strings.
    const sentinel = trimmed.toLowerCase() === "#010203" ? "#040506" : "#010203";
    ctx.fillStyle = sentinel;
    ctx.fillStyle = trimmed;
    const normalized = typeof ctx.fillStyle === "string" ? ctx.fillStyle : "";
    if (normalized.toLowerCase() === sentinel) return darkPill("#f8fafc");
    rgb = parseRgbChannels(normalized);
    if (!rgb) return darkPill("#f8fafc");
    resolved = normalized;
  }
  const linear = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const lum = 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2]);
  return lum < 0.19 ? lightPill(resolved) : darkPill(resolved);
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
  const pill = overlayLabelPillStyle(color, ctx);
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
  ctx.fillStyle = pill.fill;
  ctx.fill();
  ctx.strokeStyle = pill.border;
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.fillStyle = pill.text;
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
  // Render above the full-screen selection Outline pass (renderOrder 30) so hover strokes never slice across label pills.
  sprite.renderOrder = 40;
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
  const framed = updatePhysicsAutoFrame(s, p, viewportHeightPx, now);
  if (framed && p.overlayLabels.length > 0) scaleOverlayLabels(s, p, viewportHeightPx);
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
  return fade(p, now) || goes || framed;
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
  p.unwatchControls?.();
  p.unwatchControls = null;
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
  if (p.replacedSolids.size > 0 || s.editorHost) for (const v of s.views) dress(s, v);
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

  // For parts mounted on a horizontal host (desk/table/workbench/shelf), lock direct left-drag to the host's vertical
  // extraction plane (containing `host.outward` and +Z) whenever the view is not head-on to the edge, so dragging up and
  // outward moves naturally off and back onto the mount instead of sliding sideways along the desk edge.
  if (p?.scene.host) {
    const sAxis = p.scene.host.sAxis;
    const camSpan = sAxis === 1 ? camDir.y : camDir.x;
    if (Math.abs(camSpan) >= 0.35) {
      const sign = camSpan >= 0 ? -1 : 1;
      const normal = sAxis === 1 ? new THREE.Vector3(0, sign, 0) : new THREE.Vector3(sign, 0, 0);
      return {
        plane: new THREE.Plane().setFromNormalAndCoplanarPoint(normal, worldPoint),
      };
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

  // 0. Check extended stationary host occlusion so clicking on the bamboo desk never picks a part hidden behind it.
  let hostBlockDist = Infinity;
  if (p.setting?.hostMesh) {
    const hostHit = ray.intersectObject(p.setting.hostMesh, false)[0];
    if (hostHit) hostBlockDist = hostHit.distance;
  }

  // 1. Check transformed CAD mesh bodies: prefer opaque dynamic faces over translucent foreground shells
  // (e.g. clicking the solid headband visible through a translucent reference earcup picks the headband, not the shell!).
  if (s.shown) {
    const hits = seen(s, ray, s.shown.mesh);
    let translucentFallback: { rb: CompiledBody; point: THREE.Vector3; distance: number } | null = null;
    for (const h of hits) {
      if (h.distance >= hostBlockDist) break;
      if (h.faceIndex === undefined || h.faceIndex === null) continue;
      const grp = faceForTriangle(s.shown.groups, h.faceIndex);
      if (!grp || p.replacedSolids?.has(grp.body)) continue;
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

  // 1b. Check dynamic flexing band meshes: clicking a flexing strap picks its parent free rigid body.
  if (p.flexMeshes?.length) {
    const flexHits = ray.intersectObjects(p.flexMeshes.map((f) => f.mesh), false);
    for (const h of flexHits) {
      if (h.distance >= Math.min(bestDist, hostBlockDist)) break;
      const entry = p.flexMeshes.find((f) => f.mesh === h.object);
      const parentRb = entry && p.scene.bodies.find((b) => b.id === entry.spec.parentBodyId);
      if (parentRb && !parentRb.fixed) {
        bestDist = h.distance;
        bestId = parentRb.id;
        bestLabel = parentRb.label;
        bestPoint = h.point.clone();
        break;
      }
    }
  }

  // 2. Check dynamic prop meshes.
  const propHits = ray.intersectObjects([...p.propMeshes.values()], false);
  for (const h of propHits) {
    if (h.distance >= Math.min(bestDist, hostBlockDist)) break;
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

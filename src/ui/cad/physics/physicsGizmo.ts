import * as THREE from "three";
import type { Vec3 } from "../../../cad/physics/types";
import { activeCamera, worldPerPixel, type State } from "../viewportState";

/**
 * CAD-native 3D Physics Transform Gizmo and Vertical Drop-Plumb Guide:
 * - Move arrows (X, Y, Z), planar drag pads (XY, XZ, YZ), and rotation rings
 *   (Roll X, Pitch Y, Yaw Z) rendered at the held body's live position,
 *   auto-scaled in screen space so handles stay effortless to click at any zoom.
 * - All drags feed MuJoCo's bounded spring/torque controller (never teleporting).
 * - Vertical drop-plumb line + surface landing ring projects straight down onto
 *   fixed CAD geometry (cradle pocket, desk top) or floor so 3D depth alignment
 *   is immediate from Isometric Perspective without orbiting.
 */

export type GizmoHandleId =
  | "move-x"
  | "move-y"
  | "move-z"
  | "plane-xy"
  | "plane-xz"
  | "plane-yz"
  | "rot-x"
  | "rot-y"
  | "rot-z";

interface GizmoHandleSpec {
  id: GizmoHandleId;
  kind: "axis" | "plane" | "rotate";
  axis: THREE.Vector3;
  color: number;
  hoverColor: number;
}

const AXIS_X = new THREE.Vector3(1, 0, 0);
const AXIS_Y = new THREE.Vector3(0, 1, 0);
const AXIS_Z = new THREE.Vector3(0, 0, 1);

const COLORS = {
  x: { base: 0xf87171, hover: 0xfecaca },
  y: { base: 0x34d399, hover: 0xa7f3d0 },
  z: { base: 0x38bdf8, hover: 0xbae6fd },
};

const HANDLE_SPECS: Record<GizmoHandleId, GizmoHandleSpec> = {
  "move-x": { id: "move-x", kind: "axis", axis: AXIS_X, color: COLORS.x.base, hoverColor: COLORS.x.hover },
  "move-y": { id: "move-y", kind: "axis", axis: AXIS_Y, color: COLORS.y.base, hoverColor: COLORS.y.hover },
  "move-z": { id: "move-z", kind: "axis", axis: AXIS_Z, color: COLORS.z.base, hoverColor: COLORS.z.hover },
  "plane-xy": { id: "plane-xy", kind: "plane", axis: AXIS_Z, color: COLORS.z.base, hoverColor: COLORS.z.hover },
  "plane-xz": { id: "plane-xz", kind: "plane", axis: AXIS_Y, color: COLORS.y.base, hoverColor: COLORS.y.hover },
  "plane-yz": { id: "plane-yz", kind: "plane", axis: AXIS_X, color: COLORS.x.base, hoverColor: COLORS.x.hover },
  "rot-x": { id: "rot-x", kind: "rotate", axis: AXIS_X, color: COLORS.x.base, hoverColor: COLORS.x.hover },
  "rot-y": { id: "rot-y", kind: "rotate", axis: AXIS_Y, color: COLORS.y.base, hoverColor: COLORS.y.hover },
  "rot-z": { id: "rot-z", kind: "rotate", axis: AXIS_Z, color: COLORS.z.base, hoverColor: COLORS.z.hover },
};

export interface PhysicsGizmoRig {
  root: THREE.Group;
  gizmoGroup: THREE.Group;
  guideLine: THREE.Line;
  hitMeshes: THREE.Mesh[];
  axisHolders: Map<GizmoHandleId, THREE.Object3D>;
  planeHolders: Map<GizmoHandleId, THREE.Object3D>;
  rotHolders: Map<GizmoHandleId, THREE.Object3D>;
  visualMats: Map<GizmoHandleId, Array<THREE.MeshBasicMaterial | THREE.LineBasicMaterial>>;
  hovered: GizmoHandleId | null;
  active: GizmoHandleId | null;
  /** Vertical drop-plumb guide shown while holding or dragging any free body. */
  dropGroup: THREE.Group;
  dropLine: THREE.Line;
  dropLineMat: THREE.LineDashedMaterial;
  dropRing: THREE.Mesh;
  dropRingMat: THREE.MeshBasicMaterial;
  dropDot: THREE.Mesh;
  dropDotMat: THREE.MeshBasicMaterial;
}

export interface GizmoDragSession {
  handle: GizmoHandleSpec;
  startTargetMm: THREE.Vector3;
  /** Axis drag: line origin + initial ray parameter `t0`. */
  axisOrigin: THREE.Vector3;
  axisT0: number;
  /** Plane / rotation drag: drag plane + initial intersection point / radial direction. */
  dragPlane: THREE.Plane;
  planeHit0: THREE.Vector3;
  rotRadialPrev: THREE.Vector3 | null;
  rotAccumRad: number;
}

function makeAlwaysOnTopMat(color: number, opacity = 0.94): THREE.MeshBasicMaterial {
  return new THREE.MeshBasicMaterial({
    color,
    transparent: true,
    opacity,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
    side: THREE.DoubleSide,
  });
}

function makeHitMat(): THREE.MeshBasicMaterial {
  return new THREE.MeshBasicMaterial({
    visible: false,
    depthTest: false,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
}

function orientZToAxis(obj: THREE.Object3D, axis: THREE.Vector3) {
  obj.quaternion.setFromUnitVectors(AXIS_Z, axis);
}

/** Build the complete 3D Move+Rotate Gizmo and Vertical Drop-Plumb Guide. */
export function createPhysicsGizmoRig(): PhysicsGizmoRig {
  const root = new THREE.Group();
  root.name = "physics-gizmo-root";

  const gizmoGroup = new THREE.Group();
  gizmoGroup.visible = false;
  const hitMeshes: THREE.Mesh[] = [];
  const axisHolders = new Map<GizmoHandleId, THREE.Object3D>();
  const planeHolders = new Map<GizmoHandleId, THREE.Object3D>();
  const rotHolders = new Map<GizmoHandleId, THREE.Object3D>();
  const visualMats = new Map<GizmoHandleId, Array<THREE.MeshBasicMaterial | THREE.LineBasicMaterial>>();
  const hitMat = makeHitMat();

  const registerMat = (id: GizmoHandleId, mat: THREE.MeshBasicMaterial | THREE.LineBasicMaterial) => {
    const list = visualMats.get(id) ?? [];
    list.push(mat);
    visualMats.set(id, list);
  };

  // Subtle center pivot sphere.
  const centerMat = makeAlwaysOnTopMat(0xf8fafc, 0.9);
  const centerDot = new THREE.Mesh(new THREE.SphereGeometry(0.055, 16, 12), centerMat);
  centerDot.renderOrder = 14;
  gizmoGroup.add(centerDot);

  // 1. Axis Move Arrows (X, Y, Z) extending cleanly OUTSIDE the rotation rings (r = 0.68) with generous hit cylinders.
  const shaftGeom = new THREE.CylinderGeometry(0.02, 0.02, 1.06, 12);
  shaftGeom.rotateX(Math.PI / 2);
  shaftGeom.translate(0, 0, 0.53);
  const coneGeom = new THREE.ConeGeometry(0.072, 0.24, 16);
  coneGeom.rotateX(Math.PI / 2);
  coneGeom.translate(0, 0, 1.16);
  const hitAxisGeom = new THREE.CylinderGeometry(0.095, 0.095, 1.08, 10);
  hitAxisGeom.rotateX(Math.PI / 2);
  hitAxisGeom.translate(0, 0, 0.78);

  for (const id of ["move-x", "move-y", "move-z"] as const) {
    const spec = HANDLE_SPECS[id];
    const holder = new THREE.Group();
    orientZToAxis(holder, spec.axis);
    const mat = makeAlwaysOnTopMat(spec.color, 0.92);
    registerMat(id, mat);
    const shaft = new THREE.Mesh(shaftGeom, mat);
    const cone = new THREE.Mesh(coneGeom, mat);
    shaft.renderOrder = 13;
    cone.renderOrder = 14;
    const hit = new THREE.Mesh(hitAxisGeom, hitMat);
    hit.userData.gizmoHandle = id;
    hit.renderOrder = 15;
    holder.add(shaft, cone, hit);
    gizmoGroup.add(holder);
    axisHolders.set(id, holder);
    hitMeshes.push(hit);
  }

  // 2. Planar Drag Squares (XY, XZ, YZ) between axis pairs.
  const planeConfigs: Array<{ id: GizmoHandleId; u: THREE.Vector3; v: THREE.Vector3 }> = [
    { id: "plane-xy", u: AXIS_X, v: AXIS_Y },
    { id: "plane-xz", u: AXIS_X, v: AXIS_Z },
    { id: "plane-yz", u: AXIS_Y, v: AXIS_Z },
  ];
  const p0 = 0.26;
  const p1 = 0.48;
  for (const cfg of planeConfigs) {
    const spec = HANDLE_SPECS[cfg.id];
    const quadGeom = new THREE.BufferGeometry();
    const a = cfg.u.clone().multiplyScalar(p0).addScaledVector(cfg.v, p0);
    const b = cfg.u.clone().multiplyScalar(p1).addScaledVector(cfg.v, p0);
    const c = cfg.u.clone().multiplyScalar(p1).addScaledVector(cfg.v, p1);
    const d = cfg.u.clone().multiplyScalar(p0).addScaledVector(cfg.v, p1);
    quadGeom.setAttribute(
      "position",
      new THREE.Float32BufferAttribute(
        [a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z, a.x, a.y, a.z, c.x, c.y, c.z, d.x, d.y, d.z],
        3,
      ),
    );
    const fillMat = makeAlwaysOnTopMat(spec.color, 0.2);
    const borderMat = new THREE.LineBasicMaterial({
      color: spec.color,
      transparent: true,
      opacity: 0.78,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    registerMat(cfg.id, fillMat);
    registerMat(cfg.id, borderMat);
    const quad = new THREE.Mesh(quadGeom, fillMat);
    quad.renderOrder = 12;
    const borderGeom = new THREE.BufferGeometry().setFromPoints([a, b, c, d, a]);
    const border = new THREE.Line(borderGeom, borderMat);
    border.renderOrder = 13;
    const hit = new THREE.Mesh(quadGeom, hitMat);
    hit.userData.gizmoHandle = cfg.id;
    hit.renderOrder = 14;
    const planeHolder = new THREE.Group();
    planeHolder.add(quad, border, hit);
    gizmoGroup.add(planeHolder);
    planeHolders.set(cfg.id, planeHolder);
    hitMeshes.push(hit);
  }

  // 3. Rotation Rings (Roll X, Pitch Y, Yaw Z) — sleek rings at r = 0.68 cleanly inside the arrow tips.
  const ringGeom = new THREE.TorusGeometry(0.68, 0.014, 10, 64);
  const hitRingGeom = new THREE.TorusGeometry(0.68, 0.075, 8, 36);
  for (const id of ["rot-x", "rot-y", "rot-z"] as const) {
    const spec = HANDLE_SPECS[id];
    const holder = new THREE.Group();
    orientZToAxis(holder, spec.axis);
    const mat = makeAlwaysOnTopMat(spec.color, 0.6);
    registerMat(id, mat);
    const ring = new THREE.Mesh(ringGeom, mat);
    ring.renderOrder = 12;
    const hit = new THREE.Mesh(hitRingGeom, hitMat);
    hit.userData.gizmoHandle = id;
    hit.renderOrder = 14;
    holder.add(ring, hit);
    gizmoGroup.add(holder);
    rotHolders.set(id, holder);
    hitMeshes.push(hit);
  }

  // Extended world-axis guideline shown while hovering/dragging a Move arrow.
  const guideGeom = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]);
  const guideLine = new THREE.Line(
    guideGeom,
    new THREE.LineBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.45,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    }),
  );
  guideLine.visible = false;
  guideLine.renderOrder = 11;

  // Vertical drop-plumb guide + surface landing target ring.
  const dropGroup = new THREE.Group();
  dropGroup.visible = false;
  const dropLineGeom = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]);
  const dropLineMat = new THREE.LineDashedMaterial({
    color: 0x34d399,
    dashSize: 5,
    gapSize: 3.5,
    transparent: true,
    opacity: 0.85,
    depthTest: true,
    toneMapped: false,
  });
  const dropLine = new THREE.Line(dropLineGeom, dropLineMat);
  dropLine.renderOrder = 7;

  const dropRingGeom = new THREE.RingGeometry(5.5, 8.6, 32);
  const dropRingMat = new THREE.MeshBasicMaterial({
    color: 0x34d399,
    transparent: true,
    opacity: 0.92,
    side: THREE.DoubleSide,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
  const dropRing = new THREE.Mesh(dropRingGeom, dropRingMat);
  dropRing.renderOrder = 11;

  const dropDotGeom = new THREE.CircleGeometry(2.8, 20);
  const dropDotMat = new THREE.MeshBasicMaterial({
    color: 0x34d399,
    transparent: true,
    opacity: 0.95,
    side: THREE.DoubleSide,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
  const dropDot = new THREE.Mesh(dropDotGeom, dropDotMat);
  dropDot.renderOrder = 11;

  dropGroup.add(dropLine, dropRing, dropDot);
  root.add(gizmoGroup, guideLine, dropGroup);

  return {
    root,
    gizmoGroup,
    guideLine,
    hitMeshes,
    axisHolders,
    planeHolders,
    rotHolders,
    visualMats,
    hovered: null,
    active: null,
    dropGroup,
    dropLine,
    dropLineMat,
    dropRing,
    dropRingMat,
    dropDot,
    dropDotMat,
  };
}

/** Unit view direction toward the gizmo: camera-to-gizmo ray in perspective (accurate for off-center parts), camera forward in ortho. */
export function gizmoViewDir(s: State, gizmoPos: THREE.Vector3): THREE.Vector3 {
  const cam = activeCamera(s);
  if (cam instanceof THREE.PerspectiveCamera) {
    const dir = gizmoPos.clone().sub(cam.position);
    if (dir.lengthSq() > 1e-9) return dir.normalize();
  }
  const dir = new THREE.Vector3();
  cam.getWorldDirection(dir);
  return dir;
}

/** Keep the 3D gizmo at a crisp, comfortable screen size (~88 px radius) across all camera zoom distances, hiding end-on arrows and edge-on planes/rings. */
export function scalePhysicsGizmo(rig: PhysicsGizmoRig, s: State, viewportHeightPx: number) {
  if (!rig.gizmoGroup.visible || viewportHeightPx <= 0) return;
  const wpp = worldPerPixel(s, rig.gizmoGroup.position, viewportHeightPx);
  const radiusMm = Math.max(22, Math.min(240, 88 * wpp));
  rig.gizmoGroup.scale.setScalar(radiusMm);
  const viewDir = gizmoViewDir(s, rig.gizmoGroup.position);
  for (const [id, holder] of rig.axisHolders.entries()) {
    holder.visible = Math.abs(viewDir.dot(HANDLE_SPECS[id].axis)) <= 0.94;
  }
  for (const [id, holder] of rig.planeHolders.entries()) {
    holder.visible = Math.abs(viewDir.dot(HANDLE_SPECS[id].axis)) >= 0.22;
  }
  for (const [id, holder] of rig.rotHolders.entries()) {
    holder.visible = Math.abs(viewDir.dot(HANDLE_SPECS[id].axis)) >= 0.22;
  }
}

/** Update highlight colors and extended axis guide line for hovered/active gizmo handles. */
export function setGizmoHighlight(rig: PhysicsGizmoRig, hovered: GizmoHandleId | null, active: GizmoHandleId | null) {
  rig.hovered = hovered;
  rig.active = active;
  const focus = active ?? hovered;
  for (const [id, mats] of rig.visualMats.entries()) {
    const spec = HANDLE_SPECS[id];
    const isFocus = focus === id;
    const isDimmed = active !== null && active !== id;
    for (const m of mats) {
      m.color.setHex(isFocus ? spec.hoverColor : spec.color);
      if (spec.kind === "plane" && m instanceof THREE.MeshBasicMaterial) {
        m.opacity = isFocus ? 0.52 : isDimmed ? 0.07 : 0.2;
      } else if (spec.kind === "rotate") {
        m.opacity = isFocus ? 1.0 : isDimmed ? 0.18 : 0.6;
      } else {
        m.opacity = isFocus ? 1.0 : isDimmed ? 0.28 : 0.92;
      }
    }
  }

  const focusSpec = focus ? HANDLE_SPECS[focus] : null;
  if (focusSpec && focusSpec.kind === "axis" && rig.gizmoGroup.visible) {
    const c = rig.gizmoGroup.position;
    const p = rig.guideLine.geometry.getAttribute("position") as THREE.BufferAttribute;
    const span = 500;
    p.setXYZ(0, c.x - focusSpec.axis.x * span, c.y - focusSpec.axis.y * span, c.z - focusSpec.axis.z * span);
    p.setXYZ(1, c.x + focusSpec.axis.x * span, c.y + focusSpec.axis.y * span, c.z + focusSpec.axis.z * span);
    p.needsUpdate = true;
    (rig.guideLine.material as THREE.LineBasicMaterial).color.setHex(focusSpec.color);
    rig.guideLine.visible = true;
  } else {
    rig.guideLine.visible = false;
  }
}

/** Raycast the 3D gizmo handles under screen pointer coordinates (skips end-on axis arrows and edge-on plane pads so they never highlight or misfire). */
export function pickGizmoHandle(
  rig: PhysicsGizmoRig,
  ray: THREE.Raycaster,
  camDir?: THREE.Vector3,
): GizmoHandleId | null {
  if (!rig.gizmoGroup.visible) return null;
  rig.gizmoGroup.updateMatrixWorld(true);
  const hits = ray.intersectObjects(rig.hitMeshes, false);
  if (hits.length === 0) return null;
  const priority = (id: GizmoHandleId) => (HANDLE_SPECS[id].kind === "rotate" ? 1 : 0);
  let bestPrio = 99;
  let bestDist = Infinity;
  let bestId: GizmoHandleId | null = null;
  for (const h of hits) {
    const id = h.object.userData.gizmoHandle as GizmoHandleId | undefined;
    if (!id) continue;
    const spec = HANDLE_SPECS[id];
    if (camDir) {
      const align = Math.abs(camDir.dot(spec.axis));
      if (spec.kind === "axis" && align > 0.94) continue;
      if ((spec.kind === "plane" || spec.kind === "rotate") && align < 0.22) continue;
    }
    const p = priority(id);
    if (p < bestPrio || (p === bestPrio && h.distance < bestDist)) {
      bestPrio = p;
      bestDist = h.distance;
      bestId = id;
    }
  }
  return bestId;
}

/** Closest parameter `t` along world line `(origin, unitDir)` to `ray`, or `null` when viewed nearly end-on. */
function closestAxisT(ray: THREE.Ray, origin: THREE.Vector3, unitDir: THREE.Vector3): number | null {
  const w0 = ray.origin.clone().sub(origin);
  const b = unitDir.dot(ray.direction);
  const d = unitDir.dot(w0);
  const e = ray.direction.dot(w0);
  const denom = 1 - b * b;
  // Require >= ~11.5 deg off-parallel (`denom >= 0.04`) so perspective Top-view Z-arrow clicks never leap thousands of mm.
  if (denom < 0.04) return null;
  return (d - b * e) / denom;
}

/** Begin dragging a specific gizmo arrow, plane pad, or rotation ring. */
export function startGizmoDrag(
  rig: PhysicsGizmoRig,
  handleId: GizmoHandleId,
  s: State,
  ray: THREE.Raycaster,
  currentTargetMm: Vec3,
): GizmoDragSession | null {
  const handle = HANDLE_SPECS[handleId];
  const origin = rig.gizmoGroup.position.clone();
  const startTargetMm = new THREE.Vector3(currentTargetMm[0], currentTargetMm[1], currentTargetMm[2]);

  if (handle.kind === "axis") {
    const viewDir = gizmoViewDir(s, origin);
    // Reject dragging an axis viewed nearly end-on (within ~20 deg of view ray, e.g. Z arrow in Top view).
    if (Math.abs(viewDir.dot(handle.axis)) > 0.94) return null;
    const axisT0 = closestAxisT(ray.ray, origin, handle.axis);
    if (axisT0 === null) return null;
    return {
      handle,
      startTargetMm,
      axisOrigin: origin,
      axisT0,
      dragPlane: new THREE.Plane(),
      planeHit0: origin.clone(),
      rotRadialPrev: null,
      rotAccumRad: 0,
    };
  }

  if (handle.kind === "plane") {
    const viewDir = gizmoViewDir(s, origin);
    if (Math.abs(viewDir.dot(handle.axis)) < 0.22) return null;
    const dragPlane = new THREE.Plane().setFromNormalAndCoplanarPoint(handle.axis, origin);
    const hit0 = new THREE.Vector3();
    if (!ray.ray.intersectPlane(dragPlane, hit0)) return null;
    return {
      handle,
      startTargetMm,
      axisOrigin: origin,
      axisT0: 0,
      dragPlane,
      planeHit0: hit0,
      rotRadialPrev: null,
      rotAccumRad: 0,
    };
  }

  // Rotation ring: intersect cursor ray with the ring's own plane; reject edge-on rings so dragging across the
  // center in Top/Front or off-center perspective views never flips a held part ~180 deg.
  const viewDir = gizmoViewDir(s, origin);
  if (Math.abs(viewDir.dot(handle.axis)) < 0.22) return null;
  const dragPlane = new THREE.Plane().setFromNormalAndCoplanarPoint(handle.axis, origin);
  const hit0 = new THREE.Vector3();
  if (!ray.ray.intersectPlane(dragPlane, hit0)) return null;
  const rel = hit0.clone().sub(origin);
  rel.addScaledVector(handle.axis, -rel.dot(handle.axis));
  const radial0 = rel.length() > 1e-3 ? rel.normalize() : null;
  return {
    handle,
    startTargetMm,
    axisOrigin: origin,
    axisT0: 0,
    dragPlane,
    planeHit0: hit0,
    rotRadialPrev: radial0,
    rotAccumRad: 0,
  };
}

/** Evaluate pointer movement during an active gizmo drag -> returns either new target mm or incremental rotation delta. */
export function updateGizmoDrag(
  session: GizmoDragSession,
  ray: THREE.Raycaster,
  floorZ: number,
  shiftSnap: boolean,
): { targetMm?: Vec3; rotate?: { axis: Vec3; deltaRad: number } } | null {
  const { handle } = session;
  if (handle.kind === "axis") {
    const t = closestAxisT(ray.ray, session.axisOrigin, handle.axis);
    if (t === null) return null;
    const delta = Math.max(-2000, Math.min(2000, t - session.axisT0));
    const next = session.startTargetMm.clone().addScaledVector(handle.axis, delta);
    next.z = Math.max(floorZ + 1, next.z);
    return { targetMm: [next.x, next.y, next.z] };
  }

  if (handle.kind === "plane") {
    const hit = new THREE.Vector3();
    if (!ray.ray.intersectPlane(session.dragPlane, hit)) return null;
    const delta = hit.sub(session.planeHit0);
    const next = session.startTargetMm.clone().add(delta);
    next.z = Math.max(floorZ + 1, next.z);
    return { targetMm: [next.x, next.y, next.z] };
  }

  // Rotation ring: compute signed angular increment around `handle.axis`.
  const hit = new THREE.Vector3();
  if (!ray.ray.intersectPlane(session.dragPlane, hit)) return null;
  const rel = hit.sub(session.axisOrigin);
  rel.addScaledVector(handle.axis, -rel.dot(handle.axis));
  if (rel.length() < 1.5) return null;
  const radial = rel.normalize();
  if (!session.rotRadialPrev) {
    session.rotRadialPrev = radial;
    return null;
  }
  const cross = new THREE.Vector3().crossVectors(session.rotRadialPrev, radial);
  const sinA = cross.dot(handle.axis);
  const cosA = THREE.MathUtils.clamp(session.rotRadialPrev.dot(radial), -1, 1);
  const rawDelta = Math.atan2(sinA, cosA);
  session.rotRadialPrev = radial;
  if (Math.abs(rawDelta) < 1e-5) return null;

  if (shiftSnap) {
    const step = (15 * Math.PI) / 180;
    const prevSnapped = Math.round(session.rotAccumRad / step) * step;
    session.rotAccumRad += rawDelta;
    const nextSnapped = Math.round(session.rotAccumRad / step) * step;
    const snappedDelta = nextSnapped - prevSnapped;
    if (Math.abs(snappedDelta) < 1e-5) return null;
    return { rotate: { axis: [handle.axis.x, handle.axis.y, handle.axis.z], deltaRad: snappedDelta } };
  }

  session.rotAccumRad += rawDelta;
  return { rotate: { axis: [handle.axis.x, handle.axis.y, handle.axis.z], deltaRad: rawDelta } };
}

/** Update the vertical drop-plumb line + surface landing ring directly below a held/dragged object. */
export function updateDropPlumbGuide(
  rig: PhysicsGizmoRig,
  topPointMm: Vec3,
  surfacePointMm: Vec3 | null,
  floorZ: number,
  hitFixedSurface: boolean,
) {
  const hitZ = surfacePointMm ? surfacePointMm[2] : floorZ;
  const landX = surfacePointMm ? surfacePointMm[0] : topPointMm[0];
  const landY = surfacePointMm ? surfacePointMm[1] : topPointMm[1];
  if (topPointMm[2] - hitZ < 1.5) {
    rig.dropGroup.visible = false;
    return;
  }
  rig.dropGroup.visible = true;
  const color = hitFixedSurface ? 0x34d399 : 0x38bdf8;
  rig.dropLineMat.color.setHex(color);
  rig.dropRingMat.color.setHex(color);
  rig.dropDotMat.color.setHex(color);

  const pos = rig.dropLine.geometry.getAttribute("position") as THREE.BufferAttribute;
  pos.setXYZ(0, topPointMm[0], topPointMm[1], topPointMm[2]);
  pos.setXYZ(1, landX, landY, hitZ + 0.35);
  pos.needsUpdate = true;
  rig.dropLine.computeLineDistances();

  rig.dropRing.position.set(landX, landY, hitZ + 0.45);
  rig.dropDot.position.set(landX, landY, hitZ + 0.5);
}

/** Hide the drop-plumb guide cleanly when no part is grabbed/held. */
export function hideDropPlumbGuide(rig: PhysicsGizmoRig) {
  rig.dropGroup.visible = false;
}

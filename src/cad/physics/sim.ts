import type { MainModule, MjData, MjModel } from "@mujoco/mujoco";
import { compose, inverse } from "../moves";
import { axisAngleToQuat, eulerDegToQuat, quatErrorVec, quatMul, quatNormalize } from "./inertia";
import type {
  BodyTelemetry,
  CompiledBody,
  CompiledPhysicsScene,
  DeclaredJoint,
  DeclaredProp,
  DeclaredSpawnPose,
  DeclaredTrial,
  InitialPenetration,
  JointTelemetry,
  PhysicsTrialReport,
  Quat4,
  Vec3,
} from "./types";

/**
 * Shared MuJoCo 4.2 WASM simulation runtime used identically in the browser
 * Web Worker (`Try it` viewport) and headless Node.js (`check_physics` MCP).
 * Implements name-based body/joint binding, independent spawn-pose overlap
 * auditing, directional principal-axis 6-DOF hand grabbing with velocity-aware
 * adaptive substepping, Jacobian articulated handle lifting, strict-stop
 * joint-space knob/button dragging, and honest trial verification.
 */

const MM = 1e-3;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const ALLOWED_EXPECT_KEYS = new Set([
  "max_tilt_deg",
  "min_tilt_deg",
  "max_drop_mm",
  "min_displacement_mm",
  "min_travel",
  "returns_within",
  "retained_count",
  "joint_final_min",
  "joint_final_max",
  "observed_final_min",
  "observed_final_max",
  "max_contact_force_n",
  "stalled",
]);

export type GrabMode = "free6dof" | "articulated" | "jointSlide" | "jointHinge";

export interface GrabLine {
  bodyId: string;
  anchorMm: Vec3;
  targetMm: Vec3;
  bodyComMm: Vec3;
  bodyQuat: Quat4;
  mode: GrabMode;
  held: boolean;
}

export interface PhysicsSnapshot {
  simTimeS: number;
  activePoseId: string;
  /** Row-major 3x4 relative transforms in mm, indexed by CAD solid index (`0..solidCount-1`). */
  solidMoves: Array<number[] | null>;
  /** Row-major 3x4 world transforms in mm, indexed by `scene.props` order. */
  propMatrices: number[][];
  bodies: BodyTelemetry[];
  joints: JointTelemetry[];
  contactCount: number;
  peakContactForceN: number;
  grabLine: GrabLine | null;
}

interface JointBinding {
  decl: DeclaredJoint;
  mjJnt: number;
  qposAdr: number;
  dofAdr: number;
}

interface ActiveGrab {
  mode: GrabMode;
  mjBody: number;
  bodyId: string;
  /** True when suspended in Click-to-Hold 3D gizmo mode (camera orbits freely). */
  held: boolean;
  /**
   * False for natural human-hand pinch-and-dangle (force + weight support applied at pinch point,
   * real gravity swings COM straight down underneath the grip with calm pendulum damping + steady yaw).
   * True when orientation is explicitly locked (Click-to-Hold 3D gizmo, levelGrab, or non-yaw pitch/roll).
   */
  orientLocked: boolean;
  /** Body-local horizontal axis tracked for calm vertical-axis (World Z) wrist heading in pinch mode. */
  yawRefLocal: Vec3;
  /** Desired horizontal XY direction of `yawRefLocal` in pinch mode (pure World Z yaw; never fights gravity!). */
  yawTargetXY: [number, number];
  /** Grab point in body local frame (mm). */
  localMm: Vec3;
  /** Offset from body COM (`body_ipos`) to grab point in body local frame (mm). */
  localFromComMm: Vec3;
  /** Desired raw cursor/gizmo target in world frame (mm). */
  targetMm: Vec3;
  /** Velocity-limited chase target in world frame (mm) to prevent thin-wall tunneling. */
  smoothTargetMm: Vec3;
  /** True supported mass (kg): subtree mass for free roots, body mass otherwise. */
  actualMassKg: number;
  /** Whether the root of this kinematic chain is free-floating (gets gravity compensation). */
  freeRoot: boolean;
  /** Desired world orientation quaternion [w,x,y,z] when `orientLocked` is true. */
  targetQuat: Quat4;
  /** Joint-space tracking state (`jointSlide` / `jointHinge`). */
  joint: JointBinding | null;
  jointStartPointMm: Vec3;
  jointStartQ: number;
  jointTargetQ: number;
  jointSmoothQ: number;
  hingePrevRadial: Vec3 | null;
}

interface ActivePulse {
  mjBody: number;
  forceN: Vec3;
  /** Optional local lever arm relative to body origin (mm); null applies at COM. */
  localPointMm: Vec3 | null;
  ticksLeft: number;
}

interface ActiveJointDrive {
  dofAdr: number;
  /** Generalized force (Nm for hinge, N for slide). */
  force: number;
  ticksLeft: number;
}

interface ActiveMotorDrive {
  jb: JointBinding;
  targetQ: number;
  cmdQ: number;
  speedSi: number;
  maxEffort: number;
  intEffort: number;
  ticksLeft: number;
  saturatedTicks: number;
  stallAnchorQ: number;
  startedOutsideTol: boolean;
  reachedTargetOnce: boolean;
  stalled: boolean;
}

function readMjName(model: MjModel, adr: number): string {
  if (adr < 0 || !model.names) return "";
  const bytes = new Uint8Array(model.names.buffer, model.names.byteOffset, model.names.byteLength);
  let end = adr;
  while (end < bytes.length && bytes[end] !== 0) end++;
  let out = "";
  for (let i = adr; i < end; i++) out += String.fromCharCode(bytes[i]!);
  return out;
}

function bodyWorldMatrixMm(d: MjData, b: number): number[] {
  const r = d.xmat;
  const p = d.xpos;
  const ri = b * 9;
  const pi = b * 3;
  return [
    r[ri]!,
    r[ri + 1]!,
    r[ri + 2]!,
    p[pi]! * 1000,
    r[ri + 3]!,
    r[ri + 4]!,
    r[ri + 5]!,
    p[pi + 1]! * 1000,
    r[ri + 6]!,
    r[ri + 7]!,
    r[ri + 8]!,
    p[pi + 2]! * 1000,
  ];
}

function bodyQuat(d: MjData, b: number): Quat4 {
  const o = b * 4;
  return quatNormalize([d.xquat[o]!, d.xquat[o + 1]!, d.xquat[o + 2]!, d.xquat[o + 3]!]);
}

function toLocalMm(worldM: readonly number[], worldPtMm: Vec3): Vec3 {
  const dx = worldPtMm[0] - worldM[3]!;
  const dy = worldPtMm[1] - worldM[7]!;
  const dz = worldPtMm[2] - worldM[11]!;
  return [
    dx * worldM[0]! + dy * worldM[4]! + dz * worldM[8]!,
    dx * worldM[1]! + dy * worldM[5]! + dz * worldM[9]!,
    dx * worldM[2]! + dy * worldM[6]! + dz * worldM[10]!,
  ];
}

function toWorldM(d: MjData, b: number, localMm: Vec3): Vec3 {
  const r = d.xmat;
  const p = d.xpos;
  const ri = b * 9;
  const pi = b * 3;
  const lx = localMm[0] * MM;
  const ly = localMm[1] * MM;
  const lz = localMm[2] * MM;
  return [
    p[pi]! + r[ri]! * lx + r[ri + 1]! * ly + r[ri + 2]! * lz,
    p[pi + 1]! + r[ri + 3]! * lx + r[ri + 4]! * ly + r[ri + 5]! * lz,
    p[pi + 2]! + r[ri + 6]! * lx + r[ri + 7]! * ly + r[ri + 8]! * lz,
  ];
}

function rotateByBody(d: MjData, b: number, v: Vec3): Vec3 {
  const r = d.xmat;
  const ri = b * 9;
  return [
    r[ri]! * v[0] + r[ri + 1]! * v[1] + r[ri + 2]! * v[2],
    r[ri + 3]! * v[0] + r[ri + 4]! * v[1] + r[ri + 5]! * v[2],
    r[ri + 6]! * v[0] + r[ri + 7]! * v[1] + r[ri + 8]! * v[2],
  ];
}

function worldToInertialFrame(d: MjData, b: number, v: Vec3): Vec3 {
  const r = d.ximat;
  const ri = b * 9;
  return [
    r[ri]! * v[0] + r[ri + 3]! * v[1] + r[ri + 6]! * v[2],
    r[ri + 1]! * v[0] + r[ri + 4]! * v[1] + r[ri + 7]! * v[2],
    r[ri + 2]! * v[0] + r[ri + 5]! * v[1] + r[ri + 8]! * v[2],
  ];
}

function inertialFrameToWorld(d: MjData, b: number, v: Vec3): Vec3 {
  const r = d.ximat;
  const ri = b * 9;
  return [
    r[ri]! * v[0] + r[ri + 1]! * v[1] + r[ri + 2]! * v[2],
    r[ri + 3]! * v[0] + r[ri + 4]! * v[1] + r[ri + 5]! * v[2],
    r[ri + 6]! * v[0] + r[ri + 7]! * v[1] + r[ri + 8]! * v[2],
  ];
}

/** Rotate vector `v` by unit quaternion `q = [w, x, y, z]`. */
function rotateVecByQuat(q: Quat4, v: Vec3): Vec3 {
  const [w, x, y, z] = q;
  const tx = 2 * (y * v[2] - z * v[1]);
  const ty = 2 * (z * v[0] - x * v[2]);
  const tz = 2 * (x * v[1] - y * v[0]);
  return [
    v[0] + w * tx + (y * tz - z * ty),
    v[1] + w * ty + (z * tx - x * tz),
    v[2] + w * tz + (x * ty - y * tx),
  ];
}

/** Rotate vector `v` by the inverse (conjugate) of unit quaternion `q = [w, x, y, z]`. */
function rotateVecByQuatConj(q: Quat4, v: Vec3): Vec3 {
  const w = q[0];
  const x = -q[1];
  const y = -q[2];
  const z = -q[3];
  const tx = 2 * (y * v[2] - z * v[1]);
  const ty = 2 * (z * v[0] - x * v[2]);
  const tz = 2 * (x * v[1] - y * v[0]);
  return [
    v[0] + w * tx + (y * tz - z * ty),
    v[1] + w * ty + (z * tx - x * tz),
    v[2] + w * tz + (x * ty - y * tx),
  ];
}

function dot3(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross3(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function norm3(v: Vec3): Vec3 | null {
  const L = Math.hypot(v[0], v[1], v[2]);
  return L > 1e-9 ? [v[0] / L, v[1] / L, v[2] / L] : null;
}

function tiltDegOf(d: MjData, b: number): number {
  const cosUp = Math.max(-1, Math.min(1, d.xmat[b * 9 + 8]!));
  return Math.acos(cosUp) * RAD_TO_DEG;
}

/** Perpendicular distance in mm from point `pt` to the line `(origin, unitAxis)`. */
function distPointToLineMm(pt: Vec3, origin: Vec3, unitAxis: Vec3): number {
  const rel: Vec3 = [pt[0] - origin[0], pt[1] - origin[1], pt[2] - origin[2]];
  const proj = dot3(rel, unitAxis);
  const px = rel[0] - proj * unitAxis[0];
  const py = rel[1] - proj * unitAxis[1];
  const pz = rel[2] - proj * unitAxis[2];
  return Math.hypot(px, py, pz);
}

/** Estimate thinnest solid/wall feature in the model (meters) to bound per-substep motion against tunneling. */
function computeMinSceneThicknessM(model: MjModel): number {
  let minT = 0.008;
  for (let gi = 0; gi < model.ngeom; gi++) {
    const gt = model.geom_type[gi]!;
    if (gt === 0) continue; // plane
    const sx = model.geom_size[gi * 3] ?? 0;
    const sy = model.geom_size[gi * 3 + 1] ?? 0;
    const sz = model.geom_size[gi * 3 + 2] ?? 0;
    let t = Infinity;
    if (gt === 6) {
      // box
      t = 2 * Math.min(sx, sy, sz);
    } else if (gt === 2) {
      // sphere
      t = 2 * sx;
    } else if (gt === 3 || gt === 5) {
      // capsule / cylinder
      t = 2 * Math.min(sx, sy);
    } else if (gt === 7) {
      // mesh hull: check exact vertex span of the mesh asset
      const dataId = model.geom_dataid[gi] ?? -1;
      if (dataId >= 0 && model.mesh_vert && model.mesh_vertadr && model.mesh_vertnum) {
        const vAdr = model.mesh_vertadr[dataId] ?? 0;
        const vNum = model.mesh_vertnum[dataId] ?? 0;
        if (vNum >= 4) {
          let x0 = Infinity;
          let x1 = -Infinity;
          let y0 = Infinity;
          let y1 = -Infinity;
          let z0 = Infinity;
          let z1 = -Infinity;
          for (let k = 0; k < vNum; k++) {
            const vx = model.mesh_vert[(vAdr + k) * 3]!;
            const vy = model.mesh_vert[(vAdr + k) * 3 + 1]!;
            const vz = model.mesh_vert[(vAdr + k) * 3 + 2]!;
            if (vx < x0) x0 = vx;
            if (vx > x1) x1 = vx;
            if (vy < y0) y0 = vy;
            if (vy > y1) y1 = vy;
            if (vz < z0) z0 = vz;
            if (vz > z1) z1 = vz;
          }
          t = Math.min(x1 - x0, y1 - y0, z1 - z0);
        }
      }
    }
    if (t > 1e-5 && t < minT) minT = t;
  }
  return Math.max(0.0001, minT);
}

type LocalBoundsMm = { minX: number; maxX: number; minY: number; maxY: number; minZ: number; maxZ: number };

/** Exact oriented local 3D bounding box of a single MuJoCo collision geom in its parent body frame (mm). */
function computeGeomLocalBoundsMm(model: MjModel, gi: number): LocalBoundsMm | null {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  const expand = (x: number, y: number, z: number) => {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  };
  const gt = model.geom_type[gi]!;
  const px = (model.geom_pos[gi * 3] ?? 0) * 1000;
  const py = (model.geom_pos[gi * 3 + 1] ?? 0) * 1000;
  const pz = (model.geom_pos[gi * 3 + 2] ?? 0) * 1000;
  if (gt === 7) {
    const dataId = model.geom_dataid[gi] ?? -1;
    if (dataId >= 0 && model.mesh_vert && model.mesh_vertadr && model.mesh_vertnum) {
      const gq: Quat4 = quatNormalize([
        model.geom_quat[gi * 4] ?? 1,
        model.geom_quat[gi * 4 + 1] ?? 0,
        model.geom_quat[gi * 4 + 2] ?? 0,
        model.geom_quat[gi * 4 + 3] ?? 0,
      ]);
      const vAdr = model.mesh_vertadr[dataId] ?? 0;
      const vNum = model.mesh_vertnum[dataId] ?? 0;
      for (let v = 0; v < vNum; v++) {
        const r = rotateVecByQuat(gq, [
          model.mesh_vert[(vAdr + v) * 3]! * 1000,
          model.mesh_vert[(vAdr + v) * 3 + 1]! * 1000,
          model.mesh_vert[(vAdr + v) * 3 + 2]! * 1000,
        ]);
        expand(r[0] + px, r[1] + py, r[2] + pz);
      }
    }
  } else if (gt === 6) {
    const sx = (model.geom_size[gi * 3] ?? 0) * 1000;
    const sy = (model.geom_size[gi * 3 + 1] ?? 0) * 1000;
    const sz = (model.geom_size[gi * 3 + 2] ?? 0) * 1000;
    const gq: Quat4 = quatNormalize([
      model.geom_quat[gi * 4] ?? 1,
      model.geom_quat[gi * 4 + 1] ?? 0,
      model.geom_quat[gi * 4 + 2] ?? 0,
      model.geom_quat[gi * 4 + 3] ?? 0,
    ]);
    const [w, x, y, z] = gq;
    const r00 = Math.abs(1 - 2 * (y * y + z * z));
    const r01 = Math.abs(2 * (x * y - w * z));
    const r02 = Math.abs(2 * (x * z + w * y));
    const r10 = Math.abs(2 * (x * y + w * z));
    const r11 = Math.abs(1 - 2 * (x * x + z * z));
    const r12 = Math.abs(2 * (y * z - w * x));
    const r20 = Math.abs(2 * (x * z - w * y));
    const r21 = Math.abs(2 * (y * z + w * x));
    const r22 = Math.abs(1 - 2 * (x * x + y * y));
    const hx = r00 * sx + r01 * sy + r02 * sz;
    const hy = r10 * sx + r11 * sy + r12 * sz;
    const hz = r20 * sx + r21 * sy + r22 * sz;
    expand(px - hx, py - hy, pz - hz);
    expand(px + hx, py + hy, pz + hz);
  } else if (gt === 3 || gt === 5) {
    const r = (model.geom_size[gi * 3] ?? 0.012) * 1000;
    const hh = (model.geom_size[gi * 3 + 1] ?? 0.012) * 1000;
    const gq: Quat4 = quatNormalize([
      model.geom_quat[gi * 4] ?? 1,
      model.geom_quat[gi * 4 + 1] ?? 0,
      model.geom_quat[gi * 4 + 2] ?? 0,
      model.geom_quat[gi * 4 + 3] ?? 0,
    ]);
    const a = rotateVecByQuat(gq, [0, 0, 1]);
    const hx = Math.abs(a[0]) * hh + r;
    const hy = Math.abs(a[1]) * hh + r;
    const hz = Math.abs(a[2]) * hh + r;
    expand(px - hx, py - hy, pz - hz);
    expand(px + hx, py + hy, pz + hz);
  } else {
    const r = (model.geom_size[gi * 3] ?? 0.012) * 1000;
    expand(px - r, py - r, pz - r);
    expand(px + r, py + r, pz + r);
  }
  return Number.isFinite(minX) ? { minX, maxX, minY, maxY, minZ, maxZ } : null;
}

/** Exact oriented local 3D bounding box of a MuJoCo body's collision geoms (mm). */
function computeBodyLocalBoundsMm(model: MjModel, mjBody: number): LocalBoundsMm {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  const gStart = model.body_geomadr[mjBody] ?? 0;
  const gNum = model.body_geomnum[mjBody] ?? 0;
  for (let k = 0; k < gNum; k++) {
    const gb = computeGeomLocalBoundsMm(model, gStart + k);
    if (!gb) continue;
    if (gb.minX < minX) minX = gb.minX;
    if (gb.maxX > maxX) maxX = gb.maxX;
    if (gb.minY < minY) minY = gb.minY;
    if (gb.maxY > maxY) maxY = gb.maxY;
    if (gb.minZ < minZ) minZ = gb.minZ;
    if (gb.maxZ > maxZ) maxZ = gb.maxZ;
  }
  if (!Number.isFinite(minX)) return { minX: -12, maxX: 12, minY: -12, maxY: 12, minZ: -12, maxZ: 12 };
  return { minX, maxX, minY, maxY, minZ, maxZ };
}

/** Closest vertical gap (mm) between a prop's local bottom point and any supporting geom top on `mjBody`. */
function closestHolderSurfaceGapMm(model: MjModel, mjBody: number, locBot: Vec3, bodyBounds: LocalBoundsMm): number {
  const gStart = model.body_geomadr[mjBody] ?? 0;
  const gNum = model.body_geomnum[mjBody] ?? 0;
  const xyMargin = 6;
  let best = Infinity;
  for (let k = 0; k < gNum; k++) {
    const gb = computeGeomLocalBoundsMm(model, gStart + k);
    if (!gb) continue;
    if (
      locBot[0] >= gb.minX - xyMargin &&
      locBot[0] <= gb.maxX + xyMargin &&
      locBot[1] >= gb.minY - xyMargin &&
      locBot[1] <= gb.maxY + xyMargin &&
      locBot[2] >= gb.minZ - 2
    ) {
      const gap = Math.abs(locBot[2] - gb.maxZ);
      if (gap < best) best = gap;
    }
  }
  if (Number.isFinite(best)) return best;
  return Math.abs(bodyBounds.maxZ - locBot[2]);
}

/** Exact lowest world Z point (mm) of a prop primitive from its live orientation matrix. */
function propBottomZMm(d: MjData, mjIdx: number, p: DeclaredProp): number {
  const zNow = d.xpos[mjIdx * 3 + 2]! * 1000;
  const ri = mjIdx * 9;
  const r20 = Math.abs(d.xmat[ri + 6]!);
  const r21 = Math.abs(d.xmat[ri + 7]!);
  const r22 = Math.abs(d.xmat[ri + 8]!);
  if (p.kind === "sphere") {
    return zNow - (p.size[0] ?? 5);
  }
  if (p.kind === "box") {
    const halfZ = r20 * (p.size[0] ?? 10) + r21 * (p.size[1] ?? 10) + r22 * (p.size[2] ?? 10);
    return zNow - halfZ;
  }
  const rad = p.size[0] ?? 5;
  const hh = p.size[1] ?? 20;
  if (p.kind === "capsule") {
    return zNow - (r22 * hh + rad);
  }
  // Cylinder: vertical half-extent = |u_z| * hh + sqrt(1 - u_z^2) * r.
  const sinT = Math.sqrt(Math.max(0, 1 - r22 * r22));
  return zNow - (r22 * hh + sinT * rad);
}

export interface PhysicsSim {
  readonly model: MjModel;
  readonly data: MjData;
  readonly initialPenetrations: InitialPenetration[];
  /** Independent frame-0 penetration audit for `"cad"` and every declared `spawn_pose()`. */
  readonly posePenetrations: Readonly<Record<string, InitialPenetration[]>>;
  reset(settleMs?: number, poseId?: string | null): PhysicsSnapshot;
  step(ticks: number): PhysicsSnapshot;
  snapshot(): PhysicsSnapshot;
  grab(bodyId: string, worldPointMm: Vec3): boolean;
  holdBody(bodyId: string, liftMm?: number): boolean;
  grabMode(): GrabMode | null;
  moveGrab(worldTargetMm: Vec3): void;
  rotateGrab(axisWorld: Vec3, angleRad: number): void;
  levelGrab(): void;
  syncGrabTarget(): void;
  releaseGrab(): void;
  applyPulse(bodyId: string, forceN: number, dir: Vec3, durationMs: number, worldPointMm?: Vec3 | null): void;
  applyJointDrive(jointId: string, force: number, durationMs: number): void;
  applyJointMotorDrive(
    jointId: string,
    targetUser: number,
    maxEffort: number,
    speedUser: number,
    durationMs: number,
  ): void;
  runTrial(trial: DeclaredTrial): PhysicsTrialReport;
  close(): void;
}

export function createPhysicsSim(mj: MainModule, scene: CompiledPhysicsScene): PhysicsSim {
  const model = mj.MjModel.from_xml_string(scene.mjcf);
  const d = new mj.MjData(model);
  const baseDt = scene.timestep;
  const minSceneThickM = computeMinSceneThicknessM(model);

  // Pre-allocate reusable MuJoCo DoubleBuffers (must be freed in close() to prevent WASM heap leaks).
  const jacpBuf = new mj.DoubleBuffer(Math.max(3, 3 * model.nv));
  const jacrBuf = new mj.DoubleBuffer(Math.max(3, 3 * model.nv));
  const force6Buf = new mj.DoubleBuffer(6);

  const idToMj = new Map<string, number>();
  const mjToId = new Map<number, string>();
  const bodyMeta = new Map<string, CompiledBody>();
  const propMeta = new Map<string, DeclaredProp>();
  const restInv = new Map<string, number[]>();

  for (const b of scene.bodies) {
    bodyMeta.set(b.id, b);
    restInv.set(b.id, inverse([1, 0, 0, b.restPos[0], 0, 1, 0, b.restPos[1], 0, 0, 1, b.restPos[2]]));
  }
  for (const p of scene.props) propMeta.set(p.id, p);

  // Resolve bodies by exact MJCF name (independent of XML emission order).
  for (let bi = 1; bi < model.nbody; bi++) {
    const name = readMjName(model, model.name_bodyadr[bi] ?? -1);
    if (name) {
      idToMj.set(name, bi);
      mjToId.set(bi, name);
    }
  }
  // Fallback only if a legacy body lacked a name attribute.
  scene.mjBodyIds.forEach((id, i) => {
    const mjIdx = i + 1;
    if (!idToMj.has(id) && mjIdx < model.nbody) {
      idToMj.set(id, mjIdx);
      mjToId.set(mjIdx, id);
    }
  });

  // Resolve joint addresses by exact MJCF name (order-independent even if tree traversal differs from declaration order!).
  const mjJointByName = new Map<string, number>();
  for (let ji = 0; ji < model.njnt; ji++) {
    const name = readMjName(model, model.name_jntadr[ji] ?? -1);
    if (name) mjJointByName.set(name, ji);
  }

  const jointBindings: JointBinding[] = [];
  const jointById = new Map<string, JointBinding>();
  const jointByChild = new Map<string, JointBinding>();
  const mjFreeType = 0; // mjtJoint.mjJNT_FREE

  for (const decl of scene.joints) {
    const ji = mjJointByName.get(decl.id);
    if (ji === undefined || model.jnt_type[ji] === mjFreeType) continue;
    const binding: JointBinding = {
      decl,
      mjJnt: ji,
      qposAdr: model.jnt_qposadr[ji]!,
      dofAdr: model.jnt_dofadr[ji]!,
    };
    jointBindings.push(binding);
    jointById.set(decl.id, binding);
    jointByChild.set(decl.child, binding);
  }

  let grabState: ActiveGrab | null = null;
  let pulseState: ActivePulse | null = null;
  let jointDriveState: ActiveJointDrive | null = null;
  let motorDriveState: ActiveMotorDrive | null = null;
  let lastMotorStalled = false;
  let peakContactForceN = 0;
  let resetCount = 0;
  let substepJointTrack: { jb: JointBinding; min: number; max: number } | null = null;

  const defaultPoseId = scene.spawnPoses.find((p) => p.default)?.id ?? "cad";
  let activePoseId = defaultPoseId;

  const mjMeshType = Number(mj.mjtGeom?.mjGEOM_MESH?.value ?? 7);

  /** Resolve a pose reference unambiguously: `"cad"` -> CAD rest, exact `id` match first, case-insensitive name second. */
  function resolvePose(ref: string | null | undefined): { id: string; pose: DeclaredSpawnPose | null; found: boolean } {
    if (!ref || ref === "cad") return { id: "cad", pose: null, found: true };
    const byId = scene.spawnPoses.find((p) => p.id === ref);
    if (byId) return { id: byId.id, pose: byId, found: true };
    const low = ref.toLowerCase();
    const byName = scene.spawnPoses.find((p) => p.name.toLowerCase() === low);
    if (byName) return { id: byName.id, pose: byName, found: true };
    return { id: "cad", pose: null, found: false };
  }

  /**
   * Zero-leak contact iterator: `@mujoco/mujoco` Embind allocates a native wrapper for both
   * `d.contact` AND every `contacts.get(i)` call, which V8 GC never frees unless `.delete()` is invoked.
   */
  function forEachContact(
    fn: (c: { geom1: number; geom2: number; dist: number; frame: Float64Array | number[] }, index: number) => void,
  ): void {
    const n = d.ncon;
    if (n <= 0) return;
    const contacts = d.contact as unknown as {
      get(i: number): {
        geom1: number;
        geom2: number;
        dist: number;
        frame: Float64Array | number[];
        delete?: () => void;
      } | null;
      delete?: () => void;
    };
    try {
      for (let i = 0; i < n; i++) {
        const c = contacts.get(i);
        if (!c) continue;
        try {
          fn(c, i);
        } finally {
          c.delete?.();
        }
      }
    } finally {
      contacts.delete?.();
    }
  }

  function detectInitialPenetrations(tolMm = 0.35, meshChordTolMm = 0.85): InitialPenetration[] {
    const worst = new Map<string, InitialPenetration>();
    forEachContact((c) => {
      // Convex-hull decompositions of curved arches have sub-mm chordal sagitta; keep strict 0.35 mm on primitives/floor.
      const bothMesh = model.geom_type[c.geom1] === mjMeshType && model.geom_type[c.geom2] === mjMeshType;
      const limitM = (bothMesh ? meshChordTolMm : tolMm) * MM;
      if (c.dist >= -limitM) return;
      const b1 = model.geom_bodyid[c.geom1]!;
      const b2 = model.geom_bodyid[c.geom2]!;
      const idA = b1 === 0 ? "world_floor" : (mjToId.get(b1) ?? `body_${b1}`);
      const idB = b2 === 0 ? "world_floor" : (mjToId.get(b2) ?? `body_${b2}`);
      const labelA = idA === "world_floor" ? "Floor" : (bodyMeta.get(idA)?.label ?? propMeta.get(idA)?.label ?? idA);
      const labelB = idB === "world_floor" ? "Floor" : (bodyMeta.get(idB)?.label ?? propMeta.get(idB)?.label ?? idB);
      const key = idA < idB ? `${idA}|${idB}` : `${idB}|${idA}`;
      const penMm = Math.round(-c.dist * 1000 * 100) / 100;
      const cur = worst.get(key);
      if (!cur || penMm > cur.penetrationMm) {
        worst.set(key, {
          bodyA: labelA,
          bodyB: labelB,
          geomA: `g${c.geom1}`,
          geomB: `g${c.geom2}`,
          penetrationMm: penMm,
        });
      }
    });
    return [...worst.values()].sort((a, b) => b.penetrationMm - a.penetrationMm);
  }

  function applyWrench(mjBody: number, fN: Vec3, worldPointM: Vec3) {
    const xip = d.xipos;
    const r: Vec3 = [
      worldPointM[0] - xip[mjBody * 3]!,
      worldPointM[1] - xip[mjBody * 3 + 1]!,
      worldPointM[2] - xip[mjBody * 3 + 2]!,
    ];
    const tau = cross3(r, fN);
    const xfrc = d.xfrc_applied;
    const o = mjBody * 6;
    xfrc[o] = (xfrc[o] ?? 0) + fN[0];
    xfrc[o + 1] = (xfrc[o + 1] ?? 0) + fN[1];
    xfrc[o + 2] = (xfrc[o + 2] ?? 0) + fN[2];
    xfrc[o + 3] = (xfrc[o + 3] ?? 0) + tau[0];
    xfrc[o + 4] = (xfrc[o + 4] ?? 0) + tau[1];
    xfrc[o + 5] = (xfrc[o + 5] ?? 0) + tau[2];
  }

  function addBodyForceAtCom(mjBody: number, fN: Vec3) {
    const xfrc = d.xfrc_applied;
    const o = mjBody * 6;
    xfrc[o] = (xfrc[o] ?? 0) + fN[0];
    xfrc[o + 1] = (xfrc[o + 1] ?? 0) + fN[1];
    xfrc[o + 2] = (xfrc[o + 2] ?? 0) + fN[2];
  }

  function addBodyTorque(mjBody: number, tauNm: Vec3) {
    const xfrc = d.xfrc_applied;
    const o = mjBody * 6;
    xfrc[o + 3] = (xfrc[o + 3] ?? 0) + tauNm[0];
    xfrc[o + 4] = (xfrc[o + 4] ?? 0) + tauNm[1];
    xfrc[o + 5] = (xfrc[o + 5] ?? 0) + tauNm[2];
  }

  function pointAndAngularVelocity(mjBody: number, worldPointM: Vec3): { v: Vec3; omega: Vec3 } {
    const nv = model.nv;
    if (nv === 0) return { v: [0, 0, 0], omega: [0, 0, 0] };
    mj.mj_jac(model, d, jacpBuf, jacrBuf, worldPointM, mjBody);
    const Jp = jacpBuf.GetView();
    const Jr = jacrBuf.GetView();
    const qv = d.qvel;
    let vx = 0;
    let vy = 0;
    let vz = 0;
    let wx = 0;
    let wy = 0;
    let wz = 0;
    for (let k = 0; k < nv; k++) {
      const qvk = qv[k]!;
      vx += Jp[k]! * qvk;
      vy += Jp[nv + k]! * qvk;
      vz += Jp[2 * nv + k]! * qvk;
      wx += Jr[k]! * qvk;
      wy += Jr[nv + k]! * qvk;
      wz += Jr[2 * nv + k]! * qvk;
    }
    return { v: [vx, vy, vz], omega: [wx, wy, wz] };
  }

  function rootBodyOf(mjBody: number): { root: number; freeRoot: boolean } {
    let cur = mjBody;
    while (cur > 0 && model.body_parentid[cur]! > 0) {
      cur = model.body_parentid[cur]!;
    }
    const jNum = model.body_jntnum[cur] ?? 0;
    const jAdr = model.body_jntadr[cur] ?? -1;
    const freeRoot = jNum > 0 && jAdr >= 0 && model.jnt_type[jAdr] === mjFreeType;
    return { root: cur, freeRoot };
  }

  /** True scalar moment of inertia of `mjBody` about its hinge joint axis (kg·m²), including parallel-axis offset. */
  function hingeAxisInertiaKgM2(mjBody: number, mjJnt: number): number {
    const aRaw: Vec3 = [
      model.jnt_axis[mjJnt * 3] ?? 0,
      model.jnt_axis[mjJnt * 3 + 1] ?? 0,
      model.jnt_axis[mjJnt * 3 + 2] ?? 1,
    ];
    const axisBody = norm3(aRaw) ?? [0, 0, 1];
    const iq: Quat4 = quatNormalize([
      model.body_iquat[mjBody * 4] ?? 1,
      model.body_iquat[mjBody * 4 + 1] ?? 0,
      model.body_iquat[mjBody * 4 + 2] ?? 0,
      model.body_iquat[mjBody * 4 + 3] ?? 0,
    ]);
    const aPrin = rotateVecByQuatConj(iq, axisBody);
    const i0 = Math.max(1e-11, model.body_inertia[mjBody * 3] ?? 1e-9);
    const i1 = Math.max(1e-11, model.body_inertia[mjBody * 3 + 1] ?? 1e-9);
    const i2 = Math.max(1e-11, model.body_inertia[mjBody * 3 + 2] ?? 1e-9);
    const iCom = i0 * aPrin[0] * aPrin[0] + i1 * aPrin[1] * aPrin[1] + i2 * aPrin[2] * aPrin[2];
    const rx = (model.body_ipos[mjBody * 3] ?? 0) - (model.jnt_pos[mjJnt * 3] ?? 0);
    const ry = (model.body_ipos[mjBody * 3 + 1] ?? 0) - (model.jnt_pos[mjJnt * 3 + 1] ?? 0);
    const rz = (model.body_ipos[mjBody * 3 + 2] ?? 0) - (model.jnt_pos[mjJnt * 3 + 2] ?? 0);
    const perp = cross3([rx, ry, rz], axisBody);
    const m = Math.max(1e-6, model.body_mass[mjBody] ?? 1e-3);
    const iPar = m * (perp[0] * perp[0] + perp[1] * perp[1] + perp[2] * perp[2]);
    return Math.max(1e-10, iCom + iPar);
  }

  /** Generalized inertia (kg·m² for hinge, kg for slide) and damping reflected through all chained coupled joints. */
  function effectiveJointInertia(jb: JointBinding): { inertia: number; damping: number } {
    const baseOf = (b: JointBinding): { inertia: number; damping: number } => {
      const mjB = idToMj.get(b.decl.child);
      if (mjB === undefined) return { inertia: 1e-6, damping: Math.max(0, b.decl.damping) };
      const arm = Math.max(0, model.dof_armature?.[b.dofAdr] ?? 0);
      const inertia =
        (b.decl.kind === "hinge"
          ? hingeAxisInertiaKgM2(mjB, b.mjJnt)
          : Math.max(1e-5, model.body_mass[mjB] ?? 1e-3)) + arm;
      return { inertia, damping: Math.max(0, b.decl.damping) };
    };
    const own = baseOf(jb);
    let totalI = own.inertia;
    let totalD = own.damping;
    const seen = new Set<string>([jb.decl.id]);
    const queue: Array<{ id: string; gain: number }> = [{ id: jb.decl.id, gain: 1 }];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const c of scene.couplings ?? []) {
        if (c.error) continue;
        const jDrv = jointById.get(c.driver);
        const jFlw = jointById.get(c.follower);
        if (!jDrv || !jFlw) continue;
        const drvScale = jDrv.decl.kind === "hinge" ? DEG_TO_RAD : MM;
        const flwScale = jFlw.decl.kind === "hinge" ? DEG_TO_RAD : MM;
        const c1 = (c.ratio * flwScale) / drvScale;
        if (!Number.isFinite(c1) || Math.abs(c1) < 1e-9) continue;
        let nextJb: JointBinding | null = null;
        let nextGain = 0;
        if (jDrv.decl.id === cur.id && !seen.has(jFlw.decl.id)) {
          nextJb = jFlw;
          nextGain = cur.gain * c1;
        } else if (jFlw.decl.id === cur.id && !seen.has(jDrv.decl.id)) {
          nextJb = jDrv;
          nextGain = cur.gain / c1;
        }
        if (nextJb && Number.isFinite(nextGain)) {
          seen.add(nextJb.decl.id);
          const other = baseOf(nextJb);
          const g2 = nextGain * nextGain;
          totalI += g2 * other.inertia;
          totalD += g2 * other.damping;
          queue.push({ id: nextJb.decl.id, gain: nextGain });
        }
      }
    }
    return { inertia: Math.max(1e-10, totalI), damping: totalD };
  }

  /**
   * Inspect contacts around `mjBody`'s kinematic root without leaking Embind wrappers:
   * - `supportedFromBelow`: true when a surface underneath pushes upward (`normal into ownRoot Z > 0.35`).
   * - `carriedMassKg`: effective mass of loose dynamic payloads resting atop `ownRoot` (including stacked items
   *   in a caddy held by a hinged handle). Payloads shared with external supports (e.g. a laptop resting on two
   *   independent risers) are capped to this support's fair share and actual measured vertical contact force so
   *   holding one riser never launches a shared load.
   */
  function bodyContactSummary(mjBody: number): { supportedFromBelow: boolean; carriedMassKg: number } {
    if (d.ncon <= 0) return { supportedFromBelow: false, carriedMassKg: 0 };
    const ownRoot = rootBodyOf(mjBody).root;
    let supportedFromBelow = false;
    const aboveBySupport = new Map<number, number[]>();
    const supportersOf = new Map<number, Set<number>>();
    const contactUpForceN = new Map<string, number>();

    const recordSupport = (supportRoot: number, carriedRoot: number, upForceN: number) => {
      if (supportRoot === carriedRoot) return;
      let sups = supportersOf.get(carriedRoot);
      if (!sups) {
        sups = new Set<number>();
        supportersOf.set(carriedRoot, sups);
      }
      sups.add(supportRoot);
      if (supportRoot > 0) {
        let list = aboveBySupport.get(supportRoot);
        if (!list) {
          list = [];
          aboveBySupport.set(supportRoot, list);
        }
        if (!list.includes(carriedRoot)) list.push(carriedRoot);
        const key = `${supportRoot}|${carriedRoot}`;
        contactUpForceN.set(key, (contactUpForceN.get(key) ?? 0) + upForceN);
      }
    };

    forEachContact((c, idx) => {
      const b1 = model.geom_bodyid[c.geom1]!;
      const b2 = model.geom_bodyid[c.geom2]!;
      if (b1 === b2) return;
      // MuJoCo contact frame[0..2] is the unit normal pointing from geom1 toward geom2.
      const nz = c.frame[2] ?? 0;
      const r1 = b1 > 0 ? rootBodyOf(b1) : { root: 0, freeRoot: false };
      const r2 = b2 > 0 ? rootBodyOf(b2) : { root: 0, freeRoot: false };
      if (r1.root === r2.root) return;
      if (r1.root === ownRoot && -nz > 0.35) supportedFromBelow = true;
      if (r2.root === ownRoot && nz > 0.35) supportedFromBelow = true;

      if (nz > 0.35 && r2.freeRoot) {
        let upN = 0;
        if (b1 > 0) {
          mj.mj_contactForce(model, d, idx, force6Buf);
          upN = Math.max(0, force6Buf.GetView()[0]! * nz);
        }
        recordSupport(r1.root, r2.root, upN);
      } else if (-nz > 0.35 && r1.freeRoot) {
        let upN = 0;
        if (b2 > 0) {
          mj.mj_contactForce(model, d, idx, force6Buf);
          upN = Math.max(0, force6Buf.GetView()[0]! * -nz);
        }
        recordSupport(r2.root, r1.root, upN);
      }
    });

    const gravMag = Math.max(1e-3, Math.hypot(scene.gravity[0], scene.gravity[1], scene.gravity[2]));
    let carriedMassKg = 0;
    const ownedStack = new Set<number>([ownRoot]);
    const visited = new Set<number>([ownRoot]);
    const queue: number[] = [ownRoot];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      const nextList = aboveBySupport.get(cur);
      if (!nextList) continue;
      for (const nxt of nextList) {
        if (visited.has(nxt)) continue;
        visited.add(nxt);
        const nxtMass = Math.max(0, model.body_subtreemass[nxt] ?? model.body_mass[nxt] ?? 0);
        const sups = supportersOf.get(nxt);
        if (!sups || sups.has(0)) continue; // Resting directly on the world floor -> not carried by this body.
        let hasExternalSupport = false;
        for (const sr of sups) {
          if (!ownedStack.has(sr)) {
            hasExternalSupport = true;
            break;
          }
        }
        if (!hasExternalSupport) {
          // Exclusively supported by `ownRoot` (and items already stacked on it) -> carry full weight and continue BFS.
          carriedMassKg += nxtMass;
          ownedStack.add(nxt);
          queue.push(nxt);
        } else {
          // Shared across multiple supports (e.g. two risers under one laptop): credit only this support's fair share
          // bounded by the actual measured upward normal contact force so one riser never launches a shared load.
          let stackForceN = 0;
          for (const sr of ownedStack) {
            stackForceN += contactUpForceN.get(`${sr}|${nxt}`) ?? 0;
          }
          const fairShareKg = nxtMass / Math.max(2, sups.size);
          const measuredKg = stackForceN / gravMag;
          carriedMassKg += Math.min(fairShareKg, measuredKg);
        }
      }
    }
    return { supportedFromBelow, carriedMassKg: Math.min(20, carriedMassKg) };
  }

  function jointWorldFrameMm(jb: JointBinding): { originMm: Vec3; axis: Vec3 } {
    const childMj = idToMj.get(jb.decl.child);
    if (childMj === undefined) return { originMm: [...jb.decl.anchor], axis: [...jb.decl.axis] };
    const parentMj = model.body_parentid[childMj] ?? 0;
    const originMm: Vec3 = [d.xpos[childMj * 3]! * 1000, d.xpos[childMj * 3 + 1]! * 1000, d.xpos[childMj * 3 + 2]! * 1000];
    const axis = parentMj > 0 ? (norm3(rotateByBody(d, parentMj, jb.decl.axis)) ?? jb.decl.axis) : jb.decl.axis;
    return { originMm, axis };
  }

  /** Strictly clamp joint-space drag target inside declared physical stops (zero stop overshoot!). */
  function clampJointTarget(jb: JointBinding, q: number): number {
    if (!jb.decl.range) return q;
    const scale = jb.decl.kind === "hinge" ? DEG_TO_RAD : MM;
    const lo = jb.decl.range[0] * scale;
    const hi = jb.decl.range[1] * scale;
    return Math.max(lo, Math.min(hi, q));
  }

  function maxContactNormalN(): number {
    let best = 0;
    for (let i = 0; i < d.ncon; i++) {
      mj.mj_contactForce(model, d, i, force6Buf);
      const fn = Math.abs(force6Buf.GetView()[0]!);
      if (fn > best) best = fn;
    }
    return best;
  }

  function readJointValue(jb: JointBinding): number {
    const raw = d.qpos[jb.qposAdr] ?? 0;
    if (jb.decl.kind === "hinge") return Math.round(raw * RAD_TO_DEG * 100) / 100;
    if (jb.decl.kind === "slide") return Math.round(raw * 1000 * 100) / 100;
    return Math.round(raw * 100) / 100;
  }

  function snapshot(): PhysicsSnapshot {
    const solidMoves = new Array<number[] | null>(scene.solidCount).fill(null);
    const bodies: BodyTelemetry[] = [];

    for (const b of scene.bodies) {
      const mjIdx = idToMj.get(b.id);
      if (mjIdx === undefined) continue;
      const worldM = bodyWorldMatrixMm(d, mjIdx);
      const rel = b.fixed ? null : compose(worldM, restInv.get(b.id)!);
      for (const sIdx of b.solids) {
        if (sIdx >= 0 && sIdx < scene.solidCount) solidMoves[sIdx] = rel;
      }
      const dx = worldM[3]! - b.restPos[0];
      const dy = worldM[7]! - b.restPos[1];
      const dz = worldM[11]! - b.restPos[2];
      bodies.push({
        id: b.id,
        label: b.label,
        tiltDeg: Math.round(tiltDegOf(d, mjIdx) * 10) / 10,
        displacementMm: Math.round(Math.hypot(dx, dy, dz) * 10) / 10,
        posMm: [Math.round(worldM[3]! * 10) / 10, Math.round(worldM[7]! * 10) / 10, Math.round(worldM[11]! * 10) / 10],
      });
    }

    const propMatrices = scene.props.map((p) => {
      const mjIdx = idToMj.get(p.id);
      return mjIdx !== undefined ? bodyWorldMatrixMm(d, mjIdx) : [1, 0, 0, p.pos[0], 0, 1, 0, p.pos[1], 0, 0, 1, p.pos[2]];
    });

    const joints: JointTelemetry[] = jointBindings.map((jb) => ({
      id: jb.decl.id,
      label: jb.decl.label,
      kind: jb.decl.kind,
      value: readJointValue(jb),
      range: jb.decl.range,
    }));

    let grabLine: GrabLine | null = null;
    if (grabState) {
      const anchorM = toWorldM(d, grabState.mjBody, grabState.localMm);
      const bi = grabState.mjBody;
      grabLine = {
        bodyId: grabState.bodyId,
        anchorMm: [anchorM[0] * 1000, anchorM[1] * 1000, anchorM[2] * 1000],
        targetMm: [...grabState.targetMm],
        bodyComMm: [d.xipos[bi * 3]! * 1000, d.xipos[bi * 3 + 1]! * 1000, d.xipos[bi * 3 + 2]! * 1000],
        bodyQuat: bodyQuat(d, bi),
        mode: grabState.mode,
        held: grabState.held,
      };
    }

    return {
      simTimeS: Math.round(d.time * 1000) / 1000,
      activePoseId,
      solidMoves,
      propMatrices,
      bodies,
      joints,
      contactCount: d.ncon,
      peakContactForceN: Math.round(peakContactForceN * 100) / 100,
      grabLine,
    };
  }

  /** Apply active grab forces/torques for a single substep of length `subDt`. */
  function applyActiveGrabForces(subDt: number) {
    if (!grabState) return;
    const g = grabState;
    if (g.mode === "jointSlide" && g.joint) {
      // Slew-rate limit slide target (120 mm/s) so sudden mouse drags approach physical stops smoothly without impulse overshoot.
      const maxDq = 0.12 * subDt;
      const dq = g.jointTargetQ - g.jointSmoothQ;
      g.jointSmoothQ += Math.abs(dq) > maxDq ? Math.sign(dq) * maxDq : dq;
      const q = d.qpos[g.joint.qposAdr] ?? 0;
      const qd = d.qvel[g.joint.dofAdr] ?? 0;
      // Include coupled reflected inertia and damping (e.g. dragging a rack coupled to a damped pinion).
      const { inertia: mEff, damping: jDamp } = effectiveJointInertia(g.joint);
      const jStiff = Math.max(0, g.joint.decl.stiffness);
      const jFric = Math.max(0, g.joint.decl.frictionloss);
      const springRefM = g.joint.decl.springref * MM;
      const kpStable = (0.15 * (mEff + jDamp * subDt)) / (subDt * subDt);
      const kp = Math.min(kpStable, Math.max(mEff * 1400, jStiff * 4, jDamp * 25, jFric * 200));
      const kdNeed = Math.max(0, 1.9 * Math.sqrt((kp + jStiff) * mEff) - jDamp);
      const kd = Math.min((0.25 * mEff) / subDt, kdNeed);
      const ff = jStiff * (g.jointSmoothQ - springRefM);
      const rawF = kp * (g.jointSmoothQ - q) - kd * qd + ff;
      const fCap = Math.min(120, Math.max(25, jDamp * 0.25 + jStiff * 0.05 + jFric * 4));
      d.qfrc_applied[g.joint.dofAdr] = Math.max(-fCap, Math.min(fCap, rawF));
      return;
    }

    if (g.mode === "jointHinge" && g.joint) {
      // Slew-rate limit rotary target (14 rad/s) so sudden knob twists respect physical stops cleanly.
      const maxDq = 14.0 * subDt;
      const dq = g.jointTargetQ - g.jointSmoothQ;
      g.jointSmoothQ += Math.abs(dq) > maxDq ? Math.sign(dq) * maxDq : dq;
      const q = d.qpos[g.joint.qposAdr] ?? 0;
      const qd = d.qvel[g.joint.dofAdr] ?? 0;
      const { inertia: iAxis, damping: jDamp } = effectiveJointInertia(g.joint);
      const jStiff = Math.max(0, g.joint.decl.stiffness);
      const jFric = Math.max(0, g.joint.decl.frictionloss);
      const springRefRad = g.joint.decl.springref * DEG_TO_RAD;
      const kpStable = (0.15 * (iAxis + jDamp * subDt)) / (subDt * subDt);
      const kp = Math.min(kpStable, Math.max(iAxis * 900, jDamp * 25, jStiff * 4, jFric * 12));
      const kdNeed = Math.max(0, 1.9 * Math.sqrt((kp + jStiff) * iAxis) - jDamp);
      const kd = Math.min((0.25 * iAxis) / subDt, kdNeed);
      const ff = jStiff * (g.jointSmoothQ - springRefRad);
      const tauCap = Math.min(0.25, Math.max(0.004, iAxis * 2500 + jDamp * 8 + jFric * 4 + 0.02));
      const rawTau = kp * (g.jointSmoothQ - q) - kd * qd + ff;
      d.qfrc_applied[g.joint.dofAdr] = Math.max(-tauCap, Math.min(tauCap, rawTau));
      return;
    }

    // Slew-rate limit chase target relative to thinnest scene feature (backed by up to 16x adaptive substeps) so dragging stays crisp without thin-wall tunneling.
    const vChaseMaxMps = Math.min(1.6, Math.max(0.28, (0.25 * minSceneThickM * 12) / baseDt));
    const maxStepMm = vChaseMaxMps * 1000 * subDt;
    const sdx = g.targetMm[0] - g.smoothTargetMm[0];
    const sdy = g.targetMm[1] - g.smoothTargetMm[1];
    const sdz = g.targetMm[2] - g.smoothTargetMm[2];
    const sDist = Math.hypot(sdx, sdy, sdz);
    if (sDist > maxStepMm && sDist > 1e-9) {
      const frac = maxStepMm / sDist;
      g.smoothTargetMm[0] += sdx * frac;
      g.smoothTargetMm[1] += sdy * frac;
      g.smoothTargetMm[2] += sdz * frac;
    } else {
      g.smoothTargetMm[0] = g.targetMm[0];
      g.smoothTargetMm[1] = g.targetMm[1];
      g.smoothTargetMm[2] = g.targetMm[2];
    }

    const ptM = toWorldM(d, g.mjBody, g.localMm);
    const { v, omega } = pointAndAngularVelocity(g.mjBody, ptM);

    if (g.mode === "free6dof") {
      const mBody = Math.max(1e-5, model.body_mass[g.mjBody] ?? g.actualMassKg);
      const i0 = Math.max(1e-11, model.body_inertia[g.mjBody * 3] ?? 1e-8);
      const i1 = Math.max(1e-11, model.body_inertia[g.mjBody * 3 + 1] ?? 1e-8);
      const i2 = Math.max(1e-11, model.body_inertia[g.mjBody * 3 + 2] ?? 1e-8);
      const comM: Vec3 = [d.xipos[g.mjBody * 3]!, d.xipos[g.mjBody * 3 + 1]!, d.xipos[g.mjBody * 3 + 2]!];
      const rWorldM: Vec3 = [ptM[0] - comM[0], ptM[1] - comM[1], ptM[2] - comM[2]];

      const contactSummary = g.freeRoot ? bodyContactSummary(g.mjBody) : { supportedFromBelow: false, carriedMassKg: 0 };
      // Instantaneous fair-share + measured-force carried mass: avoids both post-unload upward launch (F1) and
      // single-tick contact-zero starvation during loaded drags (G3) while keeping shared loads calm (N4).
      const supportedMassKg = g.actualMassKg + contactSummary.carriedMassKg;

      if (!g.orientLocked) {
        // NATURAL HUMAN-HAND PINCH-AND-DANGLE:
        // Fingers pull & support the weight ONLY at the pinched spot (`ptM`) while real gravity pulls COM straight down!
        // Lifting headphones by the top of the headband naturally swings the heavy earcups straight down upright.
        const rP = worldToInertialFrame(d, g.mjBody, rWorldM);
        const errWorldM: Vec3 = [
          g.smoothTargetMm[0] * MM - ptM[0],
          g.smoothTargetMm[1] * MM - ptM[1],
          g.smoothTargetMm[2] * MM - ptM[2],
        ];
        const errP = worldToInertialFrame(d, g.mjBody, errWorldM);
        const vP = worldToInertialFrame(d, g.mjBody, v);

        // Exact diagonal point effective mass at the pinch point keeps slender/light bodies (e.g. 6 g pencil tips) 100% stable.
        const invM0 = 1 / mBody + (rP[1] * rP[1]) / i2 + (rP[2] * rP[2]) / i1;
        const invM1 = 1 / mBody + (rP[2] * rP[2]) / i0 + (rP[0] * rP[0]) / i2;
        const invM2 = 1 / mBody + (rP[0] * rP[0]) / i1 + (rP[1] * rP[1]) / i0;
        const mEff: Vec3 = [1 / invM0, 1 / invM1, 1 / invM2];

        const kpLin = Math.min(1800, 0.14 / (subDt * subDt));
        const kdLin = Math.min(82, 0.24 / subDt);
        const fP: Vec3 = [
          mEff[0] * (kpLin * errP[0] - kdLin * vP[0]),
          mEff[1] * (kpLin * errP[1] - kdLin * vP[1]),
          mEff[2] * (kpLin * errP[2] - kdLin * vP[2]),
        ];
        let fW = inertialFrameToWorld(d, g.mjBody, fP);

        // Apply weight support AT THE PINCH POINT (NOT at COM!) so the pinched spot tracks the cursor with zero sag
        // while generating the exact real physical pendulum gravity torque `r x (-m*g)` that swings the earcups straight down!
        // While still resting on a support surface underneath with no upward pull yet, ramp support smoothly from 0->1 over 6 mm
        // of lift so touching a part on a desk never causes an artificial upward hop.
        if (g.freeRoot) {
          const pullUpMm = g.smoothTargetMm[2] - ptM[2] * 1000;
          const gravScale = contactSummary.supportedFromBelow ? Math.max(0, Math.min(1, pullUpMm / 6.0)) : 1.0;
          fW = [
            fW[0] - gravScale * supportedMassKg * scene.gravity[0],
            fW[1] - gravScale * supportedMassKg * scene.gravity[1],
            fW[2] - gravScale * supportedMassKg * scene.gravity[2],
          ];
        }

        // Bounded hand force scales with the grabbed part + carried payloads while staying capped against fixed walls.
        const fCap = Math.max(0.02, supportedMassKg * 45);
        const fMag = Math.hypot(fW[0], fW[1], fW[2]);
        if (fMag > fCap) {
          const s = fCap / fMag;
          fW = [fW[0] * s, fW[1] * s, fW[2] * s];
        }
        applyWrench(g.mjBody, fW, ptM);

        // Natural pendulum damping (~0.7 critical damping): earcups swing briskly straight down upright in ~0.35 s without sluggishness or wild wobbling!
        const omegaP = worldToInertialFrame(d, g.mjBody, omega);
        const rLen = Math.hypot(rWorldM[0], rWorldM[1], rWorldM[2]);
        const gravMag = Math.hypot(scene.gravity[0], scene.gravity[1], scene.gravity[2]);
        const dampCap = 0.22 / subDt;
        const dampFor = (inertiaK: number) => {
          const omegaPend = Math.sqrt((mBody * gravMag * rLen) / Math.max(1e-11, inertiaK));
          return Math.min(dampCap, Math.max(8, Math.min(18, 1.35 * omegaPend)));
        };
        const tauP: Vec3 = [
          -i0 * dampFor(i0) * omegaP[0],
          -i1 * dampFor(i1) * omegaP[1],
          -i2 * dampFor(i2) * omegaP[2],
        ];
        let tauW = inertialFrameToWorld(d, g.mjBody, tauP);

        // Gentle pure World-Z wrist heading hold: prevents random spinning like a weathervane while keeping pitch & roll
        // 100% free for gravity! Twisting with Q/E or A/D smoothly turns around World Z without fighting gravity.
        const curRefW = rotateByBody(d, g.mjBody, g.yawRefLocal);
        const lenXY = Math.hypot(curRefW[0], curRefW[1]);
        if (lenXY > 0.35) {
          const cx = curRefW[0] / lenXY;
          const cy = curRefW[1] / lenXY;
          const yawErr = Math.atan2(
            cx * g.yawTargetXY[1] - cy * g.yawTargetXY[0],
            cx * g.yawTargetXY[0] + cy * g.yawTargetXY[1],
          );
          const zP = worldToInertialFrame(d, g.mjBody, [0, 0, 1]);
          const iWorldZ = Math.max(1e-11, i0 * zP[0] * zP[0] + i1 * zP[1] * zP[1] + i2 * zP[2] * zP[2]);
          const kpYaw = Math.min(180, 0.08 / (subDt * subDt));
          tauW = [tauW[0], tauW[1], tauW[2] + iWorldZ * kpYaw * yawErr];
        }

        const tauCap = Math.max(0.005, supportedMassKg * 4.0);
        const tMag = Math.hypot(tauW[0], tauW[1], tauW[2]);
        if (tMag > tauCap) {
          const s = tauCap / tMag;
          tauW = [tauW[0] * s, tauW[1] * s, tauW[2] * s];
        }
        addBodyTorque(g.mjBody, tauW);
        return;
      }

      // PRECISION 6-DOF POSE HOLD (Click-to-Hold 3D gizmo or explicit Upright / tilt lock):
      // Decoupled linear COM spring + exact per-axis quaternion orientation control; real contacts still block & deflect!
      const omegaCrossR = cross3(omega, rWorldM);
      const vCom: Vec3 = [v[0] - omegaCrossR[0], v[1] - omegaCrossR[1], v[2] - omegaCrossR[2]];

      const offTargetM = rotateVecByQuat(g.targetQuat, [
        g.localFromComMm[0] * MM,
        g.localFromComMm[1] * MM,
        g.localFromComMm[2] * MM,
      ]);
      const errComM: Vec3 = [
        g.smoothTargetMm[0] * MM - offTargetM[0] - comM[0],
        g.smoothTargetMm[1] * MM - offTargetM[1] - comM[1],
        g.smoothTargetMm[2] * MM - offTargetM[2] - comM[2],
      ];

      const kpLin = Math.min(1800, 0.14 / (subDt * subDt));
      const kdLin = Math.min(82, 0.24 / subDt);
      let fW: Vec3 = [
        mBody * (kpLin * errComM[0] - kdLin * vCom[0]),
        mBody * (kpLin * errComM[1] - kdLin * vCom[1]),
        mBody * (kpLin * errComM[2] - kdLin * vCom[2]),
      ];

      const fCap = Math.max(0.02, supportedMassKg * 45);
      const fMag = Math.hypot(fW[0], fW[1], fW[2]);
      if (fMag > fCap) {
        const s = fCap / fMag;
        fW = [fW[0] * s, fW[1] * s, fW[2] * s];
      }
      addBodyForceAtCom(g.mjBody, fW);

      if (g.freeRoot) {
        addBodyForceAtCom(g.mjBody, [
          -supportedMassKg * scene.gravity[0],
          -supportedMassKg * scene.gravity[1],
          -supportedMassKg * scene.gravity[2],
        ]);
      }

      const errRotW = quatErrorVec(g.targetQuat, bodyQuat(d, g.mjBody));
      const errRotP = worldToInertialFrame(d, g.mjBody, errRotW);
      const omegaP = worldToInertialFrame(d, g.mjBody, omega);
      const omegaN = Math.min(34, 0.22 / subDt);
      const kpRotRate = omegaN * omegaN;
      const kdRotRate = Math.min(0.22 / subDt, 1.9 * omegaN);
      const tauP: Vec3 = [
        i0 * (kpRotRate * errRotP[0] - kdRotRate * omegaP[0]),
        i1 * (kpRotRate * errRotP[1] - kdRotRate * omegaP[1]),
        i2 * (kpRotRate * errRotP[2] - kdRotRate * omegaP[2]),
      ];
      let tauW = inertialFrameToWorld(d, g.mjBody, tauP);
      const tauCap = Math.max(0.005, supportedMassKg * 4.5);
      const tMag = Math.hypot(tauW[0], tauW[1], tauW[2]);
      if (tMag > tauCap) {
        const s = tauCap / tMag;
        tauW = [tauW[0] * s, tauW[1] * s, tauW[2] * s];
      }
      addBodyTorque(g.mjBody, tauW);
      return;
    }

    // Articulated handle/lever lift: Jacobian `mj_jac * qvel` + true subtree mass + carried payloads inside the container.
    const artSummary = g.freeRoot ? bodyContactSummary(g.mjBody) : { supportedFromBelow: false, carriedMassKg: 0 };
    const artSupportedMassKg = g.actualMassKg + artSummary.carriedMassKg;
    const errM: Vec3 = [
      g.smoothTargetMm[0] * MM - ptM[0],
      g.smoothTargetMm[1] * MM - ptM[1],
      g.smoothTargetMm[2] * MM - ptM[2],
    ];
    const kp = Math.min(g.freeRoot ? 1800 : 900, 0.12 / (subDt * subDt));
    const kd = Math.min(g.freeRoot ? 55 : 35, 0.22 / subDt);
    let fx = g.actualMassKg * (kp * errM[0] - kd * v[0]);
    let fy = g.actualMassKg * (kp * errM[1] - kd * v[1]);
    let fz = g.actualMassKg * (kp * errM[2] - kd * v[2]);
    if (g.freeRoot) {
      fx -= artSupportedMassKg * scene.gravity[0];
      fy -= artSupportedMassKg * scene.gravity[1];
      fz -= artSupportedMassKg * scene.gravity[2];
    }
    const fMag = Math.hypot(fx, fy, fz);
    const fCap = Math.max(0.15, artSupportedMassKg * 55);
    if (fMag > fCap) {
      const s = fCap / fMag;
      fx *= s;
      fy *= s;
      fz *= s;
    }
    applyWrench(g.mjBody, [fx, fy, fz], ptM);
  }

  /** Compute adaptive substep count for ALL dynamic free bodies (grabbed OR released/falling) AND limited 1-DOF joints. */
  function neededSubsteps(): number {
    const gravStepSpeed = Math.hypot(scene.gravity[0], scene.gravity[1], scene.gravity[2]) * baseDt;
    let maxLinSpeed = 0;
    if (grabState && (grabState.mode === "free6dof" || grabState.mode === "articulated")) {
      const ptM = toWorldM(d, grabState.mjBody, grabState.localMm);
      const { v } = pointAndAngularVelocity(grabState.mjBody, ptM);
      maxLinSpeed = Math.hypot(v[0], v[1], v[2]);
      const errDistM = Math.hypot(
        grabState.smoothTargetMm[0] * MM - ptM[0],
        grabState.smoothTargetMm[1] * MM - ptM[1],
        grabState.smoothTargetMm[2] * MM - ptM[2],
      );
      maxLinSpeed = Math.max(maxLinSpeed, errDistM * 25);
    }
    for (let ji = 0; ji < model.njnt; ji++) {
      if (model.jnt_type[ji] !== mjFreeType) continue;
      const da = model.jnt_dofadr[ji]!;
      const spd = Math.hypot(d.qvel[da]!, d.qvel[da + 1]!, d.qvel[da + 2]!) + gravStepSpeed;
      if (spd > maxLinSpeed) maxLinSpeed = spd;
    }
    let sub = 1;
    const safeDist = 0.25 * minSceneThickM;
    if (maxLinSpeed * baseDt > safeDist) {
      sub = Math.min(16, Math.max(sub, Math.ceil((maxLinSpeed * baseDt) / safeDist)));
    }

    // Subdivide active motor drives on light joints so the servo reaches full declared effort stably.
    if (motorDriveState && motorDriveState.ticksLeft > 0) {
      const md = motorDriveState;
      const isHinge = md.jb.decl.kind === "hinge";
      const maxLead = isHinge ? 12 * DEG_TO_RAD : 4 * MM;
      const { inertia: effI, damping: effDamp } = effectiveJointInertia(md.jb);
      const jStiff = Math.max(0, md.jb.decl.stiffness);
      const kpWant = Math.max(effI * 1200, jStiff * 4, effDamp * 30, (2.5 * md.maxEffort) / maxLead);
      const kpBaseStable = (0.08 * (effI + effDamp * baseDt)) / (baseDt * baseDt);
      if (kpWant > kpBaseStable) {
        sub = Math.min(32, Math.max(sub, Math.ceil(Math.sqrt(kpWant / Math.max(1e-12, kpBaseStable)))));
      }
    }

    // Subdivide stiff-sprung or high-speed limited hinge/slide joints so spring resonance and stops stay accurate.
    for (const jb of jointBindings) {
      if (jb.decl.kind === "ball") continue;
      const childMj = idToMj.get(jb.decl.child);
      if (childMj === undefined) continue;
      const isHinge = jb.decl.kind === "hinge";
      const scale = isHinge ? DEG_TO_RAD : MM;
      const arm = Math.max(0, model.dof_armature?.[jb.dofAdr] ?? 0);
      const effI =
        (isHinge ? hingeAxisInertiaKgM2(childMj, jb.mjJnt) : Math.max(1e-5, model.body_mass[childMj] ?? 1e-3)) + arm;
      const q = d.qpos[jb.qposAdr] ?? 0;
      const qd = d.qvel[jb.dofAdr] ?? 0;
      const springRefSi = jb.decl.springref * scale;
      if (jb.decl.stiffness > 0) {
        const omegaN = Math.sqrt(jb.decl.stiffness / Math.max(1e-10, effI));
        if (omegaN * baseDt > 0.25) {
          sub = Math.min(32, Math.max(sub, Math.ceil((omegaN * baseDt) / 0.25)));
        }
      }
      if (!jb.decl.range) continue;
      const lo = jb.decl.range[0] * scale;
      const hi = jb.decl.range[1] * scale;
      let accelPred = jb.decl.stiffness > 0 ? Math.abs(jb.decl.stiffness * (q - springRefSi)) / effI : 0;
      if (jointDriveState && jointDriveState.ticksLeft > 0 && jointDriveState.dofAdr === jb.dofAdr) {
        accelPred += Math.abs(jointDriveState.force) / effI;
      }
      const qdPred = Math.abs(qd) + accelPred * baseDt;
      const stepQ = qdPred * baseDt;
      const tolQ = isHinge ? 0.01 : 0.00015;
      const distNearest = Math.max(0, Math.min(q - lo, hi - q));
      if (stepQ > Math.max(tolQ, distNearest * 0.4)) {
        sub = Math.min(32, Math.max(sub, Math.ceil(stepQ / tolQ)));
      }
    }
    return sub;
  }

  function step(ticks: number): PhysicsSnapshot {
    for (let i = 0; i < ticks; i++) {
      const sub = neededSubsteps();
      const subDt = baseDt / sub;
      if (sub > 1) model.opt.timestep = subDt;

      for (let s = 0; s < sub; s++) {
        d.xfrc_applied.fill(0);
        d.qfrc_applied.fill(0);

        if (pulseState && pulseState.ticksLeft > 0) {
          const b = pulseState.mjBody;
          const ptM: Vec3 = pulseState.localPointMm
            ? toWorldM(d, b, pulseState.localPointMm)
            : [d.xipos[b * 3]!, d.xipos[b * 3 + 1]!, d.xipos[b * 3 + 2]!];
          applyWrench(b, pulseState.forceN, ptM);
        }

        if (jointDriveState && jointDriveState.ticksLeft > 0) {
          d.qfrc_applied[jointDriveState.dofAdr] = jointDriveState.force;
        }

        if (motorDriveState && motorDriveState.ticksLeft > 0) {
          const md = motorDriveState;
          const jb = md.jb;
          const q = d.qpos[jb.qposAdr] ?? 0;
          const qd = d.qvel[jb.dofAdr] ?? 0;
          const isHinge = jb.decl.kind === "hinge";
          const maxStep = md.speedSi * subDt;
          const rem = md.targetQ - md.cmdQ;
          if (Math.abs(rem) > maxStep) md.cmdQ += Math.sign(rem) * maxStep;
          else md.cmdQ = md.targetQ;
          // Anti-windup lead cap keeps obstructed motors at steady bounded stall torque without constraint runaway.
          const maxLead = isHinge ? 12 * DEG_TO_RAD : 4 * MM;
          if (md.cmdQ - q > maxLead) md.cmdQ = q + maxLead;
          else if (md.cmdQ - q < -maxLead) md.cmdQ = q - maxLead;

          const err = md.cmdQ - q;
          const { inertia: effI, damping: effDamp } = effectiveJointInertia(jb);
          const jStiff = Math.max(0, jb.decl.stiffness);
          const springRefSi = jb.decl.springref * (isHinge ? DEG_TO_RAD : MM);
          const kpStable = (0.08 * (effI + effDamp * subDt)) / (subDt * subDt);
          const kpWant = Math.max(effI * 1200, jStiff * 4, effDamp * 30, (2.5 * md.maxEffort) / maxLead);
          const kp = Math.min(kpStable, kpWant);
          const kdNeed = Math.max(0, 1.9 * Math.sqrt((kp + jStiff) * effI) - effDamp);
          const kd = Math.min((0.4 * effI) / subDt, kdNeed);

          // Conditional-integration anti-windup PI-D servo overcomes static gravity/friction up to full declared `maxEffort`.
          const wn = Math.sqrt((kp + jStiff) / Math.max(1e-10, effI));
          const ki = Math.min(0.18 * kp * wn, Math.max(kp * 4, (md.maxEffort * 10) / maxLead));
          const pAndD = kp * err - kd * qd + jStiff * (md.cmdQ - springRefSi);
          const rawBeforeI = pAndD + md.intEffort;
          const saturatedSameDir =
            (rawBeforeI >= md.maxEffort && err > 0) || (rawBeforeI <= -md.maxEffort && err < 0);
          if (!saturatedSameDir) {
            md.intEffort = Math.max(-md.maxEffort, Math.min(md.maxEffort, md.intEffort + ki * err * subDt));
          }
          const rawEffort = pAndD + md.intEffort;
          const applied = Math.max(-md.maxEffort, Math.min(md.maxEffort, rawEffort));
          d.qfrc_applied[jb.dofAdr] = applied;

          // Chatter-tolerant windowed stall detector: a joint is stalled iff it remains under >= 90% effort saturation
          // for `stallWindowMs` without making `stallMoveTol` progress TOWARD `targetQ`. Counting only toward-target
          // progress ensures weak motors sagging backward under gravity stall honestly, while resetting during
          // post-crossing inertial braking avoids false stalls as heavy turntables reverse after an overshoot.
          const stallErrTol = isHinge ? 4 * DEG_TO_RAD : 1.0 * MM;
          const stallMoveTol = isHinge ? 1.5 * DEG_TO_RAD : 0.4 * MM;
          const stallWindowMs = Math.max(300, Math.min(1000, (stallMoveTol / Math.max(1e-4, 0.25 * md.speedSi)) * 1000));
          const toTarget = md.targetQ - q;
          if (Math.abs(toTarget) <= stallErrTol) {
            if (md.startedOutsideTol) md.reachedTargetOnce = true;
            md.saturatedTicks = 0;
            md.stallAnchorQ = q;
            md.stalled = false;
          } else {
            const dirToTarget = Math.sign(toTarget);
            const brakingOvershoot = md.reachedTargetOnce && qd * dirToTarget < -(isHinge ? 0.05 : 0.002);
            if (brakingOvershoot) {
              md.stallAnchorQ = q;
              md.saturatedTicks = 0;
              md.stalled = false;
            } else if (Math.abs(applied) >= 0.9 * md.maxEffort) {
              const progressToward = (q - md.stallAnchorQ) * dirToTarget;
              if (md.saturatedTicks <= 0 || progressToward > stallMoveTol) {
                md.stallAnchorQ = q;
                md.saturatedTicks = 1 / sub;
                md.stalled = false;
              } else {
                md.saturatedTicks += 1 / sub;
                if (md.saturatedTicks >= stallWindowMs) md.stalled = true;
              }
            } else {
              md.saturatedTicks = Math.max(0, md.saturatedTicks - 2 / sub);
              if ((q - md.stallAnchorQ) * dirToTarget > stallMoveTol) md.stalled = false;
            }
          }
        }

        applyActiveGrabForces(subDt);

        const prevTime = d.time;
        mj.mj_step2(model, d);
        const cf = maxContactNormalN();
        if (cf > peakContactForceN) peakContactForceN = cf;
        mj.mj_step1(model, d);
        if (d.time < prevTime + subDt * 0.25) {
          resetCount++;
        }
        if (substepJointTrack) {
          const jv = readJointValue(substepJointTrack.jb);
          if (jv < substepJointTrack.min) substepJointTrack.min = jv;
          if (jv > substepJointTrack.max) substepJointTrack.max = jv;
        }
      }

      if (sub > 1) model.opt.timestep = baseDt;

      if (pulseState && pulseState.ticksLeft > 0) {
        pulseState.ticksLeft--;
        if (pulseState.ticksLeft <= 0) pulseState = null;
      }
      if (jointDriveState && jointDriveState.ticksLeft > 0) {
        jointDriveState.ticksLeft--;
        if (jointDriveState.ticksLeft <= 0) jointDriveState = null;
      }
      if (motorDriveState && motorDriveState.ticksLeft > 0) {
        motorDriveState.ticksLeft--;
        lastMotorStalled = motorDriveState.stalled;
        if (motorDriveState.ticksLeft <= 0) motorDriveState = null;
      }
    }
    return snapshot();
  }

  function applySpawnPoseToQpos(pose: DeclaredSpawnPose | null) {
    if (!pose) return;
    for (const [bid, spec] of Object.entries(pose.poses)) {
      const mjBody = idToMj.get(bid);
      if (mjBody === undefined) continue;
      const jNum = model.body_jntnum[mjBody] ?? 0;
      const jAdr = model.body_jntadr[mjBody] ?? -1;
      if (jNum <= 0 || jAdr < 0 || model.jnt_type[jAdr] !== mjFreeType) continue;
      const qa = model.jnt_qposadr[jAdr]!;
      d.qpos[qa] = (d.qpos[qa] ?? 0) + spec.offsetMm[0] * MM;
      d.qpos[qa + 1] = (d.qpos[qa + 1] ?? 0) + spec.offsetMm[1] * MM;
      d.qpos[qa + 2] = (d.qpos[qa + 2] ?? 0) + spec.offsetMm[2] * MM;
      const baseQuat: Quat4 = quatNormalize([
        d.qpos[qa + 3] ?? 1,
        d.qpos[qa + 4] ?? 0,
        d.qpos[qa + 5] ?? 0,
        d.qpos[qa + 6] ?? 0,
      ]);
      const q = quatNormalize(quatMul(eulerDegToQuat(spec.rotDeg), baseQuat));
      d.qpos[qa + 3] = q[0];
      d.qpos[qa + 4] = q[1];
      d.qpos[qa + 5] = q[2];
      d.qpos[qa + 6] = q[3];
    }
  }

  function reset(settleMs = 0, poseId?: string | null): PhysicsSnapshot {
    grabState = null;
    pulseState = null;
    jointDriveState = null;
    motorDriveState = null;
    lastMotorStalled = false;
    peakContactForceN = 0;
    resetCount = 0;
    model.opt.timestep = baseDt;
    const resolved = poseId === undefined ? resolvePose(activePoseId) : resolvePose(poseId);
    activePoseId = resolved.found ? resolved.id : "cad";
    mj.mj_resetData(model, d);
    applySpawnPoseToQpos(resolved.pose);
    mj.mj_step1(model, d);
    if (settleMs > 0) {
      const ticks = Math.round(settleMs / (baseDt * 1000));
      return step(ticks);
    }
    return snapshot();
  }

  // Independently validate CAD rest pose AND every declared spawn pose for frame-0 overlaps.
  const posePenetrations: Record<string, InitialPenetration[]> = {};
  reset(0, "cad");
  posePenetrations.cad = detectInitialPenetrations();
  for (const sp of scene.spawnPoses) {
    reset(0, sp.id);
    posePenetrations[sp.id] = detectInitialPenetrations();
  }
  reset(0, defaultPoseId);
  const initialPenetrations = posePenetrations[activePoseId] ?? posePenetrations.cad ?? [];

  function classifyGrab(bodyId: string, mjBody: number): { mode: GrabMode; joint: JointBinding | null } {
    const jb = jointByChild.get(bodyId) ?? null;
    if (!jb) return { mode: "free6dof", joint: null };
    if (jb.decl.kind === "slide") return { mode: "jointSlide", joint: jb };
    if (jb.decl.kind === "hinge") {
      const bMeta = bodyMeta.get(bodyId);
      const { freeRoot } = rootBodyOf(mjBody);
      // Fixed parent (e.g. wall/desk knob) OR concentric rotary body (COM within 10 mm of hinge axis) -> joint-space rotary twist.
      // Off-axis handle/lever on a free body (e.g. carrying handle) -> Jacobian articulated lift!
      const comOffAxis = bMeta ? distPointToLineMm(bMeta.com, jb.decl.anchor, jb.decl.axis) : 0;
      if (!freeRoot || comOffAxis < 10) {
        return { mode: "jointHinge", joint: jb };
      }
      return { mode: "articulated", joint: jb };
    }
    return { mode: "articulated", joint: jb };
  }

  function grab(bodyId: string, worldPointMm: Vec3): boolean {
    const mjBody = idToMj.get(bodyId);
    if (mjBody === undefined) return false;
    const bMeta = bodyMeta.get(bodyId);
    const pMeta = propMeta.get(bodyId);
    if (bMeta?.fixed || pMeta?.fixed) return false;
    const { root, freeRoot } = rootBodyOf(mjBody);
    const bodyMass = Math.max(1e-5, model.body_mass[mjBody] ?? 0.01);
    const subMass = freeRoot ? Math.max(bodyMass, model.body_subtreemass[root] ?? bodyMass) : bodyMass;
    const worldM = bodyWorldMatrixMm(d, mjBody);
    const { mode, joint } = classifyGrab(bodyId, mjBody);

    let jointStartQ = 0;
    let hingePrevRadial: Vec3 | null = null;
    if (joint) {
      jointStartQ = d.qpos[joint.qposAdr] ?? 0;
      if (mode === "jointHinge") {
        const { originMm, axis } = jointWorldFrameMm(joint);
        const rel: Vec3 = [worldPointMm[0] - originMm[0], worldPointMm[1] - originMm[1], worldPointMm[2] - originMm[2]];
        const axial = dot3(rel, axis);
        const perp: Vec3 = [rel[0] - axial * axis[0], rel[1] - axial * axis[1], rel[2] - axial * axis[2]];
        hingePrevRadial = Math.hypot(perp[0], perp[1], perp[2]) > 3 ? norm3(perp) : null;
      }
    }

    // Choose the body-local axis most horizontal right now as the yaw reference so pinch-and-dangle holds calm
    // heading around World Z while leaving pitch & roll 100% free to swing straight down under gravity!
    const localAxes: Vec3[] = [
      [0, 1, 0],
      [1, 0, 0],
      [0, 0, 1],
    ];
    let yawRefLocal: Vec3 = [0, 1, 0];
    let yawTargetXY: [number, number] = [0, 1];
    let bestAbsZ = Infinity;
    for (const ax of localAxes) {
      const wAx = rotateByBody(d, mjBody, ax);
      const absZ = Math.abs(wAx[2]);
      const hLen = Math.hypot(wAx[0], wAx[1]);
      if (hLen > 0.25 && absZ < bestAbsZ) {
        bestAbsZ = absZ;
        yawRefLocal = ax;
        yawTargetXY = [wAx[0] / hLen, wAx[1] / hLen];
      }
    }

    const localMm = toLocalMm(worldM, worldPointMm);
    const iposMm: Vec3 = [
      (model.body_ipos[mjBody * 3] ?? 0) * 1000,
      (model.body_ipos[mjBody * 3 + 1] ?? 0) * 1000,
      (model.body_ipos[mjBody * 3 + 2] ?? 0) * 1000,
    ];
    grabState = {
      mode,
      mjBody,
      bodyId,
      held: false,
      orientLocked: false,
      yawRefLocal,
      yawTargetXY,
      localMm,
      localFromComMm: [localMm[0] - iposMm[0], localMm[1] - iposMm[1], localMm[2] - iposMm[2]],
      targetMm: [...worldPointMm],
      smoothTargetMm: [...worldPointMm],
      actualMassKg: subMass,
      freeRoot,
      targetQuat: bodyQuat(d, mjBody),
      joint,
      jointStartPointMm: [...worldPointMm],
      jointStartQ,
      jointTargetQ: jointStartQ,
      jointSmoothQ: jointStartQ,
      hingePrevRadial,
    };
    return true;
  }

  /** Suspend a free dynamic body at its live COM in Click-to-Hold 3D gizmo mode (live MuJoCo physics, camera orbits freely). */
  function holdBody(bodyId: string, liftMm = 3): boolean {
    const mjBody = idToMj.get(bodyId);
    if (mjBody === undefined) return false;
    const bMeta = bodyMeta.get(bodyId);
    const pMeta = propMeta.get(bodyId);
    if (bMeta?.fixed || pMeta?.fixed) return false;
    const { mode } = classifyGrab(bodyId, mjBody);
    if (mode !== "free6dof") return false;
    const comWorldMm: Vec3 = [
      d.xipos[mjBody * 3]! * 1000,
      d.xipos[mjBody * 3 + 1]! * 1000,
      d.xipos[mjBody * 3 + 2]! * 1000,
    ];
    const ok = grab(bodyId, comWorldMm);
    if (!ok || !grabState) return false;
    grabState.held = true;
    grabState.orientLocked = true;
    grabState.localFromComMm = [0, 0, 0];
    if (liftMm > 0) {
      grabState.targetMm = [comWorldMm[0], comWorldMm[1], comWorldMm[2] + liftMm];
      grabState.smoothTargetMm = [...comWorldMm];
    }
    return true;
  }

  /** Reconcile spring target with live body pose after releasing a gizmo handle so blocked contacts don't keep spring tension wound up. */
  function syncGrabTarget() {
    if (!grabState || grabState.mode !== "free6dof") return;
    const anchorM = toWorldM(d, grabState.mjBody, grabState.localMm);
    const liveMm: Vec3 = [anchorM[0] * 1000, anchorM[1] * 1000, anchorM[2] * 1000];
    const dist = Math.hypot(
      grabState.targetMm[0] - liveMm[0],
      grabState.targetMm[1] - liveMm[1],
      grabState.targetMm[2] - liveMm[2],
    );
    if (dist > 3.5) {
      grabState.targetMm = [...liveMm];
      grabState.smoothTargetMm = [...liveMm];
    }
    const qNow = bodyQuat(d, grabState.mjBody);
    const rotErr = quatErrorVec(grabState.targetQuat, qNow);
    if (Math.hypot(rotErr[0], rotErr[1], rotErr[2]) > 0.22) {
      grabState.targetQuat = qNow;
    }
  }

  function grabMode(): GrabMode | null {
    return grabState?.mode ?? null;
  }

  function moveGrab(worldTargetMm: Vec3) {
    if (!grabState) return;
    grabState.targetMm = [...worldTargetMm];
    if (grabState.mode === "jointSlide" && grabState.joint) {
      const { axis } = jointWorldFrameMm(grabState.joint);
      const deltaMm: Vec3 = [
        worldTargetMm[0] - grabState.jointStartPointMm[0],
        worldTargetMm[1] - grabState.jointStartPointMm[1],
        worldTargetMm[2] - grabState.jointStartPointMm[2],
      ];
      const dsM = dot3(deltaMm, axis) * MM;
      grabState.jointTargetQ = clampJointTarget(grabState.joint, grabState.jointStartQ + dsM);
    } else if (grabState.mode === "jointHinge" && grabState.joint) {
      const { originMm, axis } = jointWorldFrameMm(grabState.joint);
      const rel: Vec3 = [worldTargetMm[0] - originMm[0], worldTargetMm[1] - originMm[1], worldTargetMm[2] - originMm[2]];
      const axial = dot3(rel, axis);
      const perp: Vec3 = [rel[0] - axial * axis[0], rel[1] - axial * axis[1], rel[2] - axial * axis[2]];
      if (Math.hypot(perp[0], perp[1], perp[2]) > 4) {
        const curRadial = norm3(perp);
        if (curRadial && grabState.hingePrevRadial) {
          const sinA = dot3(axis, cross3(grabState.hingePrevRadial, curRadial));
          const cosA = dot3(grabState.hingePrevRadial, curRadial);
          const dTheta = Math.atan2(sinA, cosA);
          grabState.jointTargetQ = clampJointTarget(grabState.joint, grabState.jointTargetQ + dTheta);
        }
        if (curRadial) grabState.hingePrevRadial = curRadial;
      }
    }
  }

  function rotateGrab(axisWorld: Vec3, angleRad: number) {
    if (!grabState || Math.abs(angleRad) < 1e-6) return;
    if (grabState.mode === "free6dof") {
      // Pure World-Z wrist twist while in natural pinch-and-dangle keeps gravity free to swing pitch/roll naturally!
      const isPureYaw = !grabState.orientLocked && Math.abs(axisWorld[0]) < 1e-4 && Math.abs(axisWorld[1]) < 1e-4 && Math.abs(axisWorld[2]) > 0.9;
      if (isPureYaw) {
        const sgn = axisWorld[2] >= 0 ? 1 : -1;
        const a = angleRad * sgn;
        const ca = Math.cos(a);
        const sa = Math.sin(a);
        const [tx, ty] = grabState.yawTargetXY;
        grabState.yawTargetXY = [tx * ca - ty * sa, tx * sa + ty * ca];
        return;
      }
      if (!grabState.orientLocked) {
        grabState.orientLocked = true;
        grabState.targetQuat = bodyQuat(d, grabState.mjBody);
      }
      const dq = axisAngleToQuat(axisWorld, angleRad);
      grabState.targetQuat = quatNormalize(quatMul(dq, grabState.targetQuat));
    } else if (grabState.mode === "jointHinge" && grabState.joint) {
      grabState.jointTargetQ = clampJointTarget(grabState.joint, grabState.jointTargetQ + angleRad);
    }
  }

  /** Exact upright downward reach (mm) from body COM (`body_ipos`) to the lowest collision geom vertex/surface at identity orientation. */
  function uprightDropBelowComMm(mjBody: number): number {
    const comZ = (model.body_ipos[mjBody * 3 + 2] ?? 0) * 1000;
    let minZ = comZ;
    const gStart = model.body_geomadr[mjBody] ?? 0;
    const gNum = model.body_geomnum[mjBody] ?? 0;
    for (let k = 0; k < gNum; k++) {
      const gi = gStart + k;
      const gt = model.geom_type[gi]!;
      const pz = (model.geom_pos[gi * 3 + 2] ?? 0) * 1000;
      if (gt === 7) {
        const dataId = model.geom_dataid[gi] ?? -1;
        if (dataId >= 0 && model.mesh_vert && model.mesh_vertadr && model.mesh_vertnum) {
          const gq: Quat4 = quatNormalize([
            model.geom_quat[gi * 4] ?? 1,
            model.geom_quat[gi * 4 + 1] ?? 0,
            model.geom_quat[gi * 4 + 2] ?? 0,
            model.geom_quat[gi * 4 + 3] ?? 0,
          ]);
          const vAdr = model.mesh_vertadr[dataId] ?? 0;
          const vNum = model.mesh_vertnum[dataId] ?? 0;
          for (let v = 0; v < vNum; v++) {
            const r = rotateVecByQuat(gq, [
              model.mesh_vert[(vAdr + v) * 3]! * 1000,
              model.mesh_vert[(vAdr + v) * 3 + 1]! * 1000,
              model.mesh_vert[(vAdr + v) * 3 + 2]! * 1000,
            ]);
            if (r[2] + pz < minZ) minZ = r[2] + pz;
          }
        }
      } else if (gt === 6) {
        const sx = (model.geom_size[gi * 3] ?? 0) * 1000;
        const sy = (model.geom_size[gi * 3 + 1] ?? 0) * 1000;
        const sz = (model.geom_size[gi * 3 + 2] ?? 0) * 1000;
        const gq: Quat4 = quatNormalize([
          model.geom_quat[gi * 4] ?? 1,
          model.geom_quat[gi * 4 + 1] ?? 0,
          model.geom_quat[gi * 4 + 2] ?? 0,
          model.geom_quat[gi * 4 + 3] ?? 0,
        ]);
        const [w, x, y, z] = gq;
        const r20 = Math.abs(2 * (x * z - w * y));
        const r21 = Math.abs(2 * (y * z + w * x));
        const r22 = Math.abs(1 - 2 * (x * x + y * y));
        const hz = r20 * sx + r21 * sy + r22 * sz;
        if (pz - hz < minZ) minZ = pz - hz;
      } else if (gt === 3 || gt === 5) {
        const rad = (model.geom_size[gi * 3] ?? 0) * 1000;
        const hh = (model.geom_size[gi * 3 + 1] ?? 0) * 1000;
        const gq: Quat4 = quatNormalize([
          model.geom_quat[gi * 4] ?? 1,
          model.geom_quat[gi * 4 + 1] ?? 0,
          model.geom_quat[gi * 4 + 2] ?? 0,
          model.geom_quat[gi * 4 + 3] ?? 0,
        ]);
        const r22 = Math.abs(1 - 2 * (gq[1] * gq[1] + gq[2] * gq[2]));
        const sinT = Math.sqrt(Math.max(0, 1 - r22 * r22));
        const hz = gt === 3 ? r22 * hh + rad : r22 * hh + sinT * rad;
        if (pz - hz < minZ) minZ = pz - hz;
      } else {
        const rad = (model.geom_size[gi * 3] ?? 0) * 1000;
        if (pz - rad < minZ) minZ = pz - rad;
      }
    }
    return Math.max(0, comZ - minZ);
  }

  /** Lowest live world Z (mm) across all collision geoms of `mjBody`. */
  function liveBodyLowestZMm(mjBody: number): number {
    const comZ = d.xipos[mjBody * 3 + 2]! * 1000;
    let minZ = comZ;
    const gStart = model.body_geomadr[mjBody] ?? 0;
    const gNum = model.body_geomnum[mjBody] ?? 0;
    for (let k = 0; k < gNum; k++) {
      const gi = gStart + k;
      const gt = model.geom_type[gi]!;
      const gz = d.geom_xpos[gi * 3 + 2]! * 1000;
      const ri = gi * 9;
      const r20 = d.geom_xmat[ri + 6]!;
      const r21 = d.geom_xmat[ri + 7]!;
      const r22 = d.geom_xmat[ri + 8]!;
      if (gt === 7) {
        const dataId = model.geom_dataid[gi] ?? -1;
        if (dataId >= 0 && model.mesh_vert && model.mesh_vertadr && model.mesh_vertnum) {
          const vAdr = model.mesh_vertadr[dataId] ?? 0;
          const vNum = model.mesh_vertnum[dataId] ?? 0;
          for (let v = 0; v < vNum; v++) {
            const vx = model.mesh_vert[(vAdr + v) * 3]! * 1000;
            const vy = model.mesh_vert[(vAdr + v) * 3 + 1]! * 1000;
            const vz = model.mesh_vert[(vAdr + v) * 3 + 2]! * 1000;
            const wz = gz + r20 * vx + r21 * vy + r22 * vz;
            if (wz < minZ) minZ = wz;
          }
        }
      } else if (gt === 6) {
        const sx = (model.geom_size[gi * 3] ?? 0) * 1000;
        const sy = (model.geom_size[gi * 3 + 1] ?? 0) * 1000;
        const sz = (model.geom_size[gi * 3 + 2] ?? 0) * 1000;
        const hz = Math.abs(r20) * sx + Math.abs(r21) * sy + Math.abs(r22) * sz;
        if (gz - hz < minZ) minZ = gz - hz;
      } else if (gt === 3 || gt === 5) {
        const rad = (model.geom_size[gi * 3] ?? 0) * 1000;
        const hh = (model.geom_size[gi * 3 + 1] ?? 0) * 1000;
        const a22 = Math.abs(r22);
        const sinT = Math.sqrt(Math.max(0, 1 - a22 * a22));
        const hz = gt === 3 ? a22 * hh + rad : a22 * hh + sinT * rad;
        if (gz - hz < minZ) minZ = gz - hz;
      } else {
        const rad = (model.geom_size[gi * 3] ?? 0) * 1000;
        if (gz - rad < minZ) minZ = gz - rad;
      }
    }
    return minZ;
  }

  function levelGrab() {
    if (!grabState || grabState.mode !== "free6dof") return;
    grabState.orientLocked = true;
    // When clicking Upright in Click-to-Hold mode on a tilted/flat object resting on a desk or floor,
    // naturally lift the spring target enough so the bottom clears its current resting surface as it stands up!
    if (grabState.held && tiltDegOf(d, grabState.mjBody) > 25) {
      const dropBelowCom = uprightDropBelowComMm(grabState.mjBody);
      const curLowestZ = liveBodyLowestZMm(grabState.mjBody);
      const safeComZ = curLowestZ + dropBelowCom + 8;
      if (safeComZ > grabState.targetMm[2]) {
        grabState.targetMm = [grabState.targetMm[0], grabState.targetMm[1], safeComZ];
      }
    }
    grabState.targetQuat = [1, 0, 0, 0];
  }

  function releaseGrab() {
    grabState = null;
  }

  function applyPulse(bodyId: string, forceN: number, dir: Vec3, durationMs: number, cadPointMm: Vec3 | null = null) {
    const mjBody = idToMj.get(bodyId);
    if (mjBody === undefined) return;
    const len = Math.hypot(dir[0], dir[1], dir[2]) || 1;
    const ticks = Math.max(1, Math.round(durationMs / (baseDt * 1000)));
    // Trial `point` coordinates are declared in CAD rest coordinates, so map through the body/prop's CAD rest
    // pose (position + prop initial orientation) so pulses track `spawn_pose` offsets and rotations identically.
    let localPointMm: Vec3 | null = null;
    if (cadPointMm) {
      const bMeta = bodyMeta.get(bodyId);
      const pMeta = propMeta.get(bodyId);
      if (bMeta) {
        localPointMm = [
          cadPointMm[0] - bMeta.restPos[0],
          cadPointMm[1] - bMeta.restPos[1],
          cadPointMm[2] - bMeta.restPos[2],
        ];
      } else if (pMeta) {
        const delta: Vec3 = [
          cadPointMm[0] - pMeta.pos[0],
          cadPointMm[1] - pMeta.pos[1],
          cadPointMm[2] - pMeta.pos[2],
        ];
        localPointMm = rotateVecByQuatConj(eulerDegToQuat(pMeta.eulerDeg), delta);
      } else {
        localPointMm = toLocalMm(bodyWorldMatrixMm(d, mjBody), cadPointMm);
      }
    }
    pulseState = {
      mjBody,
      forceN: [(dir[0] / len) * forceN, (dir[1] / len) * forceN, (dir[2] / len) * forceN],
      localPointMm,
      ticksLeft: ticks,
    };
  }

  function applyJointDrive(jointId: string, force: number, durationMs: number) {
    const jb = jointById.get(jointId);
    if (!jb) return;
    motorDriveState = null;
    const ticks = Math.max(1, Math.round(durationMs / (baseDt * 1000)));
    jointDriveState = { dofAdr: jb.dofAdr, force, ticksLeft: ticks };
  }

  function applyJointMotorDrive(
    jointId: string,
    targetUser: number,
    maxEffort: number,
    speedUser: number,
    durationMs: number,
  ) {
    const jb = jointById.get(jointId);
    if (!jb || jb.decl.kind === "ball") return;
    jointDriveState = null;
    lastMotorStalled = false;
    const scale = jb.decl.kind === "hinge" ? DEG_TO_RAD : MM;
    const q0 = d.qpos[jb.qposAdr] ?? 0;
    const targetQ = clampJointTarget(jb, targetUser * scale);
    const speedSi = Math.max(1e-4, Math.abs(speedUser) * scale);
    const ticks = Math.max(1, Math.round(durationMs / (baseDt * 1000)));
    const stallErrTol = jb.decl.kind === "hinge" ? 4 * DEG_TO_RAD : 1.0 * MM;
    motorDriveState = {
      jb,
      targetQ,
      cmdQ: q0,
      speedSi,
      maxEffort: Math.max(1e-4, Math.abs(maxEffort)),
      intEffort: 0,
      ticksLeft: ticks,
      saturatedTicks: 0,
      stallAnchorQ: q0,
      startedOutsideTol: Math.abs(targetQ - q0) > stallErrTol,
      reachedTargetOnce: false,
      stalled: false,
    };
  }

  function hasNonFiniteState(): boolean {
    if (!Number.isFinite(peakContactForceN)) return true;
    for (let k = 0; k < model.nq; k++) if (!Number.isFinite(d.qpos[k]!)) return true;
    for (let k = 0; k < model.nv; k++) if (!Number.isFinite(d.qvel[k]!)) return true;
    return false;
  }

  function runTrial(tr: DeclaredTrial): PhysicsTrialReport {
    const notes: string[] = [];
    let invalidReason = false;

    if (scene.validationErrors && scene.validationErrors.length > 0) {
      invalidReason = true;
      for (const err of scene.validationErrors) notes.push(err);
    }

    const poseResolved = resolvePose(tr.spawnPose ?? "cad");
    if (!poseResolved.found) {
      invalidReason = true;
      notes.push(`Unknown spawn pose "${tr.spawnPose}"`);
    } else if (poseResolved.pose?.invalidTargets?.length) {
      invalidReason = true;
      notes.push(`Spawn pose "${poseResolved.pose.name}" has invalid targets: ${poseResolved.pose.invalidTargets.join(", ")}`);
    }
    reset(0, poseResolved.found ? poseResolved.id : "cad");
    const initPens = detectInitialPenetrations();
    if (initPens.length > 0) {
      invalidReason = true;
      notes.push(
        `Initial overlap detected (${initPens.map((p) => `${p.bodyA} vs ${p.bodyB}: ${p.penetrationMm} mm`).join(", ")})`,
      );
    }

    // Resolve explicit target honestly without silently falling back on unregistered CAD objects or bogus names.
    const findExplicitBody = (t: string) =>
      bodyMeta.get(t) ?? scene.bodies.find((b) => b.label.toLowerCase() === t.toLowerCase()) ?? null;
    const findExplicitProp = (t: string) =>
      propMeta.get(t) ?? scene.props.find((p) => p.label.toLowerCase() === t.toLowerCase()) ?? null;
    const findExplicitJoint = (t: string) =>
      jointById.get(t) ??
      jointByChild.get(t) ??
      [...jointById.values()].find((j) => j.decl.label.toLowerCase() === t.toLowerCase()) ??
      null;

    let targetBody: CompiledBody | null = null;
    let targetProp: DeclaredProp | null = null;
    let targetJoint: JointBinding | null = null;

    if (tr.targetError) {
      invalidReason = true;
      notes.push(tr.targetError);
    } else if (tr.target !== null && tr.target !== undefined) {
      if (tr.target.trim().length === 0) {
        invalidReason = true;
        notes.push('Target "" not found in physics scene');
      } else {
        targetJoint = findExplicitJoint(tr.target);
        targetBody = findExplicitBody(tr.target) ?? (targetJoint ? (bodyMeta.get(targetJoint.decl.child) ?? null) : null);
        if (!targetBody && !targetJoint) {
          targetProp = findExplicitProp(tr.target);
        }
        if (!targetBody && !targetProp && !targetJoint) {
          invalidReason = true;
          notes.push(`Target "${tr.target}" not found in physics scene`);
        }
      }
    } else {
      targetBody = scene.bodies.find((b) => !b.fixed) ?? scene.bodies[0] ?? null;
      if (targetBody) targetJoint = jointByChild.get(targetBody.id) ?? null;
    }

    // Reject trials honestly when any declared coupling in the scene failed validation.
    for (const c of scene.couplings ?? []) {
      if (c.error) {
        invalidReason = true;
        notes.push(`Invalid coupling "${c.label}": ${c.error}`);
      }
    }

    const targetId = targetBody?.id ?? targetProp?.id ?? null;
    const targetMj = targetId ? idToMj.get(targetId) : undefined;

    let observedJoint: JointBinding | null = null;
    if (tr.observeError) {
      invalidReason = true;
      notes.push(tr.observeError);
    } else if (tr.observe !== null && tr.observe !== undefined) {
      if (tr.observe.trim().length === 0) {
        invalidReason = true;
        notes.push('Observed target "" not found in physics scene');
      } else {
        observedJoint = findExplicitJoint(tr.observe);
        if (!observedJoint) {
          const ob = findExplicitBody(tr.observe);
          if (ob) observedJoint = jointByChild.get(ob.id) ?? null;
        }
        if (!observedJoint) {
          invalidReason = true;
          notes.push(`Observed joint "${tr.observe}" not found in physics scene`);
        }
      }
    }

    if (tr.action === "turn" || tr.action === "press") {
      if (!targetJoint) {
        invalidReason = true;
        notes.push(`Action "${tr.action}" requires a joint target`);
      } else if (tr.action === "turn" && targetJoint.decl.kind !== "hinge") {
        invalidReason = true;
        notes.push(`Action "turn" is incompatible with ${targetJoint.decl.kind} joint "${targetJoint.decl.label}"`);
      } else if (tr.action === "press" && targetJoint.decl.kind !== "slide") {
        invalidReason = true;
        notes.push(`Action "press" is incompatible with ${targetJoint.decl.kind} joint "${targetJoint.decl.label}"`);
      }
    } else if (tr.action === "drive") {
      if (!targetJoint) {
        invalidReason = true;
        notes.push('Action "drive" requires a 1-DOF hinge or slide joint target');
      } else if (targetJoint.decl.kind === "ball") {
        invalidReason = true;
        notes.push(`Action "drive" does not support ball joint "${targetJoint.decl.label}"`);
      } else if (targetJoint.decl.kind === "hinge" && (tr.targetDeg === null || tr.targetDeg === undefined || !Number.isFinite(tr.targetDeg))) {
        invalidReason = true;
        notes.push('Action "drive" on a hinge requires finite target_deg');
      } else if (targetJoint.decl.kind === "slide" && (tr.targetMm === null || tr.targetMm === undefined || !Number.isFinite(tr.targetMm))) {
        invalidReason = true;
        notes.push('Action "drive" on a slide requires finite target_mm');
      }
    } else if (tr.action === "push" || tr.action === "pull" || tr.action === "drop") {
      if (targetMj === undefined) {
        invalidReason = true;
        notes.push(`Action "${tr.action}" requires a target body`);
      } else if (targetBody?.fixed || targetProp?.fixed) {
        invalidReason = true;
        notes.push(`Action "${tr.action}" cannot drive fixed body "${targetBody?.label ?? targetProp?.label}"`);
      }
    }

    // Settle phase before applying external action (for drop, start from t=0 so drop height is measured accurately).
    const settleTicks = tr.action === "drop" ? 0 : Math.round(tr.settleMs / (baseDt * 1000));
    let diverged = false;
    if (settleTicks > 0) {
      step(settleTicks);
      if (resetCount > 0 || hasNonFiniteState() || peakContactForceN > 1e6) {
        diverged = true;
        invalidReason = true;
        notes.push(
          resetCount > 0
            ? `Simulation diverged during settle (${resetCount} MuJoCo auto-reset${resetCount === 1 ? "" : "s"})`
            : `Simulation diverged during settle (peak contact force ${Number.isFinite(peakContactForceN) ? `${peakContactForceN.toFixed(1)} N` : "non-finite"})`,
        );
      }
    }
    if (!diverged) peakContactForceN = 0;

    const startPos: Vec3 =
      targetMj !== undefined
        ? [d.xpos[targetMj * 3]! * 1000, d.xpos[targetMj * 3 + 1]! * 1000, d.xpos[targetMj * 3 + 2]! * 1000]
        : [0, 0, 0];

    const isPointInHolder = (
      pt: Vec3,
      worldM: readonly number[],
      bounds: ReturnType<typeof computeBodyLocalBoundsMm>,
    ) => {
      const loc = toLocalMm(worldM, pt);
      return (
        loc[0] >= bounds.minX - 6 &&
        loc[0] <= bounds.maxX + 6 &&
        loc[1] >= bounds.minY - 6 &&
        loc[1] <= bounds.maxY + 6 &&
        loc[2] >= bounds.minZ - 4 &&
        loc[2] <= bounds.maxZ + 120
      );
    };

    const allCadHolders: Array<{ mjIdx: number; bounds: ReturnType<typeof computeBodyLocalBoundsMm> }> = [];
    if (targetBody) {
      const mIdx = idToMj.get(targetBody.id);
      if (mIdx !== undefined) allCadHolders.push({ mjIdx: mIdx, bounds: computeBodyLocalBoundsMm(model, mIdx) });
    } else {
      for (const b of scene.bodies) {
        const mIdx = idToMj.get(b.id);
        if (mIdx !== undefined) allCadHolders.push({ mjIdx: mIdx, bounds: computeBodyLocalBoundsMm(model, mIdx) });
      }
    }

    // For prop-targeted push/pull trials, identify each prop's exact starting support CAD body from live downward
    // contacts at t=0 (falling back to the closest enclosing holder surface) so knocking a cup off a shelf onto a
    // separate lower desk scores 0/1, while `action="drop"` (e.g. marble rolling off a chute into a catch tray) still
    // accepts any CAD holder body.
    const propStartHolders = new Map<string, Array<{ mjIdx: number; bounds: ReturnType<typeof computeBodyLocalBoundsMm> }>>();
    if (!targetBody && tr.action !== "drop" && scene.props.length > 0 && allCadHolders.length > 0) {
      const holderByMj = new Map(allCadHolders.map((h) => [h.mjIdx, h]));
      const contactSupportByPropMj = new Map<number, Set<number>>();
      forEachContact((c) => {
        const b1 = model.geom_bodyid[c.geom1]!;
        const b2 = model.geom_bodyid[c.geom2]!;
        if (b1 === b2 || b1 <= 0 || b2 <= 0) return;
        const nz = c.frame[2] ?? 0;
        if (nz > 0.35 && holderByMj.has(b1)) {
          let s = contactSupportByPropMj.get(b2);
          if (!s) contactSupportByPropMj.set(b2, (s = new Set()));
          s.add(b1);
        } else if (-nz > 0.35 && holderByMj.has(b2)) {
          let s = contactSupportByPropMj.get(b1);
          if (!s) contactSupportByPropMj.set(b1, (s = new Set()));
          s.add(b2);
        }
      });
      const initFrames = allCadHolders.map((h) => ({ h, worldM: bodyWorldMatrixMm(d, h.mjIdx) }));
      for (const p of scene.props) {
        const mjIdx = idToMj.get(p.id);
        if (mjIdx === undefined) continue;
        const directContacts = contactSupportByPropMj.get(mjIdx);
        if (directContacts && directContacts.size > 0) {
          propStartHolders.set(
            p.id,
            [...directContacts].map((m) => holderByMj.get(m)!).filter(Boolean),
          );
          continue;
        }
        const pt: Vec3 = [d.xpos[mjIdx * 3]! * 1000, d.xpos[mjIdx * 3 + 1]! * 1000, d.xpos[mjIdx * 3 + 2]! * 1000];
        const zBottom = propBottomZMm(d, mjIdx, p);
        let bestH: (typeof allCadHolders)[number] | null = null;
        let bestGap = Infinity;
        for (const { h, worldM } of initFrames) {
          if (!isPointInHolder(pt, worldM, h.bounds)) continue;
          const locBot = toLocalMm(worldM, [pt[0], pt[1], zBottom]);
          const gap = closestHolderSurfaceGapMm(model, h.mjIdx, locBot, h.bounds);
          if (gap < bestGap) {
            bestGap = gap;
            bestH = h;
          }
        }
        if (bestH) propStartHolders.set(p.id, [bestH]);
      }
    }

    if (!diverged && (tr.action === "push" || tr.action === "pull") && targetId && !targetBody?.fixed && !targetProp?.fixed) {
      const f = tr.forceN ?? 1.0;
      const dir: Vec3 = tr.dir ?? (tr.action === "pull" ? [0, 0, 1] : [1, 0, 0]);
      applyPulse(targetId, f, dir, tr.durationMs, tr.point);
    } else if (!diverged && (tr.action === "turn" || tr.action === "press") && targetJoint) {
      const effort = tr.torqueNm ?? tr.forceN ?? (tr.action === "turn" ? 0.08 : 5.0);
      applyJointDrive(targetJoint.decl.id, effort, tr.durationMs);
    } else if (!diverged && tr.action === "drive" && targetJoint && targetJoint.decl.kind !== "ball") {
      const isHinge = targetJoint.decl.kind === "hinge";
      const targetUser = isHinge ? (tr.targetDeg ?? 0) : (tr.targetMm ?? 0);
      const maxEffort = isHinge
        ? (tr.maxTorqueNm ?? tr.torqueNm ?? 0.06)
        : (tr.maxForceN ?? tr.forceN ?? 6.0);
      const speedUser = tr.speed ?? (isHinge ? 180 : 60);
      const driveMs = tr.durationMs > 70 ? tr.durationMs : tr.runMs;
      applyJointMotorDrive(targetJoint.decl.id, targetUser, maxEffort, speedUser, driveMs);
    }

    const obsTicks = Math.max(100, Math.round(tr.runMs / (baseDt * 1000)));
    let peakTiltDeg = targetMj !== undefined ? tiltDegOf(d, targetMj) : 0;
    let maxDispMm = 0;
    let motorStalled = false;
    const jInit = targetJoint ? readJointValue(targetJoint) : null;
    substepJointTrack = targetJoint && jInit !== null ? { jb: targetJoint, min: jInit, max: jInit } : null;

    // Sample joint extrema inside EVERY MuJoCo substep so sub-millisecond transient stop peaks never hide!
    const chunk = 10;
    try {
      for (let t = 0; !diverged && t < obsTicks; t += chunk) {
        step(Math.min(chunk, obsTicks - t));
        if (resetCount > 0 || hasNonFiniteState() || peakContactForceN > 1e6) {
          diverged = true;
          invalidReason = true;
          notes.push(
            resetCount > 0
              ? `Simulation diverged (${resetCount} MuJoCo auto-reset${resetCount === 1 ? "" : "s"})`
              : `Simulation diverged (peak contact force ${Number.isFinite(peakContactForceN) ? `${peakContactForceN.toFixed(1)} N` : "non-finite"})`,
          );
          break;
        }
        motorStalled = motorDriveState ? motorDriveState.stalled : lastMotorStalled;
        if (targetMj !== undefined) {
          const tilt = tiltDegOf(d, targetMj);
          if (tilt > peakTiltDeg) peakTiltDeg = tilt;
          const dx = d.xpos[targetMj * 3]! * 1000 - startPos[0];
          const dy = d.xpos[targetMj * 3 + 1]! * 1000 - startPos[1];
          const dz = d.xpos[targetMj * 3 + 2]! * 1000 - startPos[2];
          const disp = Math.hypot(dx, dy, dz);
          if (disp > maxDispMm) maxDispMm = disp;
        }
      }
    } finally {
      // Captured before clearing tracker below.
    }
    const jMin = substepJointTrack ? substepJointTrack.min : null;
    const jMax = substepJointTrack ? substepJointTrack.max : null;
    substepJointTrack = null;

    // Unconditionally verify physical stop integrity on any limited observed joint (even without min_travel!).
    if (targetJoint?.decl.range && jMin !== null && jMax !== null) {
      const [rLo, rHi] = targetJoint.decl.range;
      const stopTol = targetJoint.decl.kind === "hinge" ? 3.5 : 0.4;
      if (jMax > rHi + stopTol || jMin < rLo - stopTol) {
        invalidReason = true;
        notes.push(
          `Joint breached declared stop [${rLo}, ${rHi}] (substep peak [${jMin.toFixed(2)}, ${jMax.toFixed(2)}])`,
        );
      }
    }

    const finalTiltDeg = targetMj !== undefined ? tiltDegOf(d, targetMj) : 0;
    const finalPos: Vec3 =
      targetMj !== undefined
        ? [d.xpos[targetMj * 3]! * 1000, d.xpos[targetMj * 3 + 1]! * 1000, d.xpos[targetMj * 3 + 2]! * 1000]
        : [0, 0, 0];
    const finalDropMm = targetMj !== undefined ? Math.max(0, startPos[2] - finalPos[2]) : 0;
    const jointFinal = targetJoint ? readJointValue(targetJoint) : null;
    const observedJointFinal = observedJoint ? readJointValue(observedJoint) : null;
    const tippedOver = finalTiltDeg > 45;

    let retainedProps: number | null = null;
    if (scene.props.length > 0) {
      let kept = 0;
      const frameByMj = new Map<number, number[]>();
      for (const h of allCadHolders) frameByMj.set(h.mjIdx, bodyWorldMatrixMm(d, h.mjIdx));
      scene.props.forEach((p) => {
        const mjIdx = idToMj.get(p.id);
        if (mjIdx === undefined) return;
        const pt: Vec3 = [d.xpos[mjIdx * 3]! * 1000, d.xpos[mjIdx * 3 + 1]! * 1000, d.xpos[mjIdx * 3 + 2]! * 1000];
        const zBottom = propBottomZMm(d, mjIdx, p);
        // Must stay elevated off the world floor (0.4 mm handles thin 1-2 mm printed tray floors cleanly)
        // AND remain inside its holder CAD body's oriented local 3D footprint.
        let inHolder = zBottom > scene.floorZ + 0.4;
        const holders = targetBody ? allCadHolders : (propStartHolders.get(p.id) ?? allCadHolders);
        if (inHolder && holders.length > 0) {
          inHolder = holders.some((h) => isPointInHolder(pt, frameByMj.get(h.mjIdx)!, h.bounds));
        }
        if (inHolder) kept++;
      });
      retainedProps = kept;
    }

    let passed: boolean | null = invalidReason ? false : null;
    if (tr.expect) {
      if (passed === null) passed = true;
      const ex = tr.expect;
      let badExpectValue = false;
      for (const [k, v] of Object.entries(ex)) {
        if (!ALLOWED_EXPECT_KEYS.has(k)) {
          passed = false;
          notes.push(`Unsupported expectation key "${k}"`);
        } else if (k === "stalled") {
          if (v !== undefined && typeof v !== "boolean") {
            passed = false;
            badExpectValue = true;
            notes.push(`Expectation "stalled" must be a boolean (got ${JSON.stringify(v)})`);
          }
        } else if (v !== undefined && (typeof v !== "number" || !Number.isFinite(v))) {
          passed = false;
          badExpectValue = true;
          notes.push(`Expectation "${k}" must be a finite number (got ${JSON.stringify(v)})`);
        }
      }
      if (!badExpectValue) {
      const needBody =
        ex.max_tilt_deg !== undefined ||
        ex.min_tilt_deg !== undefined ||
        ex.max_drop_mm !== undefined ||
        ex.min_displacement_mm !== undefined;
      if (needBody && targetMj === undefined) {
        passed = false;
        notes.push("Expected body telemetry, but no valid target body was resolved");
      }
      if (ex.max_tilt_deg !== undefined && targetMj !== undefined && peakTiltDeg > ex.max_tilt_deg) {
        passed = false;
        notes.push(`Peak tilt ${peakTiltDeg.toFixed(1)}° exceeded max ${ex.max_tilt_deg}°`);
      }
      if (ex.min_tilt_deg !== undefined && targetMj !== undefined && peakTiltDeg < ex.min_tilt_deg) {
        passed = false;
        notes.push(`Peak tilt ${peakTiltDeg.toFixed(1)}° below expected ${ex.min_tilt_deg}°`);
      }
      if (ex.max_drop_mm !== undefined && targetMj !== undefined && finalDropMm > ex.max_drop_mm) {
        passed = false;
        notes.push(`Dropped ${finalDropMm.toFixed(1)} mm (limit ${ex.max_drop_mm} mm)`);
      }
      if (ex.min_displacement_mm !== undefined && targetMj !== undefined && maxDispMm < ex.min_displacement_mm) {
        passed = false;
        notes.push(`Max displacement ${maxDispMm.toFixed(1)} mm below min ${ex.min_displacement_mm} mm`);
      }
      if (ex.min_travel !== undefined) {
        if (jMin === null || jMax === null || !targetJoint) {
          passed = false;
          notes.push(`Expected joint travel >= ${ex.min_travel}, but no joint measurement was available`);
        } else {
          const range = targetJoint.decl.range;
          if (range) {
            const span = range[1] - range[0];
            if (ex.min_travel > span + 1e-6) {
              passed = false;
              notes.push(`Expected travel ${ex.min_travel} exceeds declared joint stop span ${span.toFixed(1)}`);
            }
            const effTravel = Math.max(0, Math.min(range[1], jMax) - Math.max(range[0], jMin));
            if (effTravel < ex.min_travel) {
              passed = false;
              notes.push(`Joint travel ${effTravel.toFixed(1)} below min ${ex.min_travel}`);
            }
          } else if (jMax - jMin < ex.min_travel) {
            passed = false;
            notes.push(`Joint travel ${(jMax - jMin).toFixed(1)} below min ${ex.min_travel}`);
          }
        }
      }
      if (ex.returns_within !== undefined) {
        if (jointFinal === null) {
          passed = false;
          notes.push(`Expected joint return within ±${ex.returns_within}, but no joint measurement was available`);
        } else if (Math.abs(jointFinal) > ex.returns_within) {
          passed = false;
          notes.push(`Joint rested at ${jointFinal.toFixed(2)} (expected return within ±${ex.returns_within})`);
        }
      }
      if (ex.joint_final_min !== undefined) {
        if (jointFinal === null) {
          passed = false;
          notes.push(`Expected joint final >= ${ex.joint_final_min}, but no joint measurement was available`);
        } else if (jointFinal < ex.joint_final_min) {
          passed = false;
          notes.push(`Joint ended at ${jointFinal.toFixed(2)} (expected >= ${ex.joint_final_min})`);
        }
      }
      if (ex.joint_final_max !== undefined) {
        if (jointFinal === null) {
          passed = false;
          notes.push(`Expected joint final <= ${ex.joint_final_max}, but no joint measurement was available`);
        } else if (jointFinal > ex.joint_final_max) {
          passed = false;
          notes.push(`Joint ended at ${jointFinal.toFixed(2)} (expected <= ${ex.joint_final_max})`);
        }
      }
      if (ex.observed_final_min !== undefined) {
        if (observedJointFinal === null) {
          passed = false;
          notes.push(`Expected observed joint final >= ${ex.observed_final_min}, but no observed joint was configured`);
        } else if (observedJointFinal < ex.observed_final_min) {
          passed = false;
          notes.push(`Observed joint ended at ${observedJointFinal.toFixed(2)} (expected >= ${ex.observed_final_min})`);
        }
      }
      if (ex.observed_final_max !== undefined) {
        if (observedJointFinal === null) {
          passed = false;
          notes.push(`Expected observed joint final <= ${ex.observed_final_max}, but no observed joint was configured`);
        } else if (observedJointFinal > ex.observed_final_max) {
          passed = false;
          notes.push(`Observed joint ended at ${observedJointFinal.toFixed(2)} (expected <= ${ex.observed_final_max})`);
        }
      }
      if (ex.max_contact_force_n !== undefined && peakContactForceN > ex.max_contact_force_n) {
        passed = false;
        notes.push(`Peak contact force ${peakContactForceN.toFixed(2)} N exceeded max ${ex.max_contact_force_n} N`);
      }
      if (ex.stalled !== undefined && motorStalled !== ex.stalled) {
        passed = false;
        notes.push(ex.stalled ? "Expected bounded motor stall, but motor did not stall" : "Motor stalled unexpectedly");
      }
      if (ex.retained_count !== undefined) {
        if (retainedProps === null) {
          passed = false;
          notes.push(`Expected ${ex.retained_count} retained props, but scene has 0 props`);
        } else if (retainedProps < ex.retained_count) {
          passed = false;
          notes.push(`Retained ${retainedProps}/${scene.props.length} props (expected >= ${ex.retained_count})`);
        }
      }
      }
    }

    const safeRound = (v: number, scale: number) => (Number.isFinite(v) ? Math.round(v * scale) / scale : 0);
    return {
      id: tr.id,
      name: tr.name,
      action: tr.action,
      target: targetId,
      initialPenetrations: initPens,
      peakTiltDeg: safeRound(peakTiltDeg, 10),
      finalTiltDeg: safeRound(finalTiltDeg, 10),
      maxDisplacementMm: safeRound(maxDispMm, 10),
      finalDropMm: safeRound(finalDropMm, 10),
      tippedOver,
      peakContactForceN: Number.isFinite(peakContactForceN) ? Math.round(peakContactForceN * 100) / 100 : 1e9,
      jointMin: jMin,
      jointMax: jMax,
      jointFinal,
      ...(observedJoint
        ? {
            observedJointId: observedJoint.decl.id,
            observedJointLabel: observedJoint.decl.label,
            observedJointFinal,
          }
        : {}),
      ...(tr.action === "drive" ? { stalled: motorStalled } : {}),
      retainedProps,
      totalProps: scene.props.length,
      passed,
      notes,
    };
  }

  function close() {
    jacpBuf.delete();
    jacrBuf.delete();
    force6Buf.delete();
    d.delete();
    model.delete();
  }

  return {
    model,
    data: d,
    initialPenetrations,
    posePenetrations,
    reset,
    step,
    snapshot,
    grab,
    holdBody,
    grabMode,
    moveGrab,
    rotateGrab,
    levelGrab,
    syncGrabTarget,
    releaseGrab,
    applyPulse,
    applyJointDrive,
    applyJointMotorDrive,
    runTrial,
    close,
  };
}

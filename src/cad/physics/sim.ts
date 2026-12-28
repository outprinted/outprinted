import type { MainModule, MjData, MjModel } from "@mujoco/mujoco";
import type { QuickJSWASMModule } from "quickjs-emscripten-core";
import { compose, IDENTITY, inverse } from "../moves";
import { amountOf, givenToHold, jointNamed, jointSaid, type Reading, readoutsFor, sayResult, targetOf, type Unit } from "./actions";
import { furnish } from "./furniture";
import { axisAngleToQuat, eulerDegToQuat, quatErrorVec, quatMul, quatNormalize, rotateVecByQuat } from "./inertia";
import { carrySpeed, onItsWay, softly, softlyTakes, type Way, wayMs } from "./pace";
import { MEETS, RIM_HALF, ROOM_TABLE, SURFACE_BOARD, SURFACE_RIM, WORLD_FLOOR, WORLD_ROOM } from "./mjcf";
import {
  type BufferedBodyWrench,
  type BufferedJointTorque,
  createScriptRuntime,
  type ScriptRuntime,
  type ScriptRuntimeOptions,
  type SimBodyData,
  type SimJointView,
  type SimSiteView,
  type SimTendonView,
} from "./script";
import { baseOf, type Board, boardUnder, pullOn, roomFrom, shakeAt, shakePull } from "./surface";
import type {
  BodyTelemetry,
  CompiledBody,
  CompiledPhysicsScene,
  DeclaredJoint,
  DeclaredProp,
  DeclaredReadout,
  DeclaredSpawnPose,
  DeclaredTrial,
  InitialPenetration,
  JointTelemetry,
  PhysicsTrialReport,
  Quat4,
  ScriptCheckReport,
  SimControl,
  SimDrawCmd,
  Vec3,
} from "./types";
import { SURFACE } from "./types";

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
  "max_displacement_mm",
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
  /** The move that put the body where this pose has it begin, before anything moved it. */
  startMove: readonly number[];
  mode: GrabMode;
  held: boolean;
}

/** The action under way, till what it set going has played out. */
interface Doing {
  trial: string;
}

/** All of a snapshot's places are in the room, where the camera is, whichever way the surface leans. */
export interface PhysicsSnapshot {
  simTimeS: number;
  activePoseId: string;
  /** What is being done to the part, until all of it is still again. */
  doing: Doing | null;
  /** The board under a part whose surface leans or shakes, and where it is now (3x4, mm). */
  surface: { board: Board; move: number[]; leanDeg: number } | null;
  /** The live numbers, in the order they are shown. */
  readings: Reading[];
  /** Where each trial's mark stands now, by its id, and the one a part is dragged by (`DRAG`). */
  marks: Record<string, Vec3>;
  /** The middle of what the last action was done to, for the camera to keep in sight, and where that was as it began: where it left the top of the place, once it is over the edge. */
  follow: { at: Vec3; from: Vec3 } | null;
  /** Something was put where an action begins, or all does again, that was seen elsewhere, by nobody: it is not to be seen to jump there. */
  placed: boolean;
  /** The hardest new hit since the last snapshot, N, for its sound. */
  hitN: number;
  /** Row-major 3x4 relative transforms in mm, indexed by CAD solid index (`0..solidCount-1`). */
  solidMoves: Array<number[] | null>;
  /** Row-major 3x4 world transforms in mm, indexed by `scene.props` order. */
  propMatrices: number[][];
  bodies: BodyTelemetry[];
  joints: JointTelemetry[];
  contactCount: number;
  peakContactForceN: number;
  grabLine: GrabLine | null;
  /** Nothing is done to it and nothing has moved for a while: a step more would show the same. */
  still: boolean;
  /** Interactive controls registered by `sim.js`, when the scene has a script. */
  scriptControls?: SimControl[];
  /** Pure-data 3D debug/telemetry overlays emitted by `sim.js` (`w.draw.*`). */
  overlay?: SimDrawCmd[];
  /** Compile or runtime error from `sim.js`, or null when healthy. */
  scriptError?: string | null;
  /** True if `qpos` or `qvel` was mutated directly outside MuJoCo physics. */
  teleported?: boolean;
}

/** Half the breadth of a flat push contact, m: how far beside its push it still keeps a thing from turning. */
const PALM_M = 0.04;

/** The most a steadied body is held against, N. */
const STEADIES_N = 40;

/** How near the axis it turns about a knob is held for pure twist rather than off-axis pull, m. */
const BETWEEN_FINGERS_M = 0.01;

/** Over how long the load on a pin is evened out, s: what stands on wheels rattles on them. */
const LOAD_S = 0.02;

/** How fast two things come at each other to hit, m/s, where they were apart for so long, ms; and where they were not, as when what leans falls flat: what is slid along rattles on what it stands on, and hits nothing. */
const [HITS_MPS, APART_MS, FALLS_MPS] = [0.05, 45, 0.2];

/** How long a thing slid along has beyond the time that takes, to be there, ms. */
const LATE_MS = 400;

/** How long a scene has to come to rest before it is first seen, ms, and how far anything goes at the most that only settles, mm. What still rocks after `rocks` ms is steadied: it loses this share of its speed every 50 ms, which holds up nothing that rolls away or falls. */
const SETTLES = { ms: 5000, mm: 10, rocks: 1000, loses: 0.5 };

/** How many places to each side of the one that was worked out are looked at for where a part is met, and how far apart those are, mm. */
const BESIDE = { steps: 6, each: 15 };

/** All that moves slower than this, m/s and rad/s, for so long, ms, is at rest: longer than a force that was felt is still read out (countForce). */
const REST = { speed: 0.002, ms: 700 };

/** Two bodies whose pieces are deeper than this in each other as they start press on each other with nothing done to them, m. */
const DRAWN_IN = 1e-5;

/** What stands for a flat thing that has edges: a plane, which has none, for as long as all of a shape is over it and inside them, and a slab of its real size for the rest. In the solver's frame, m; its edges along `u` and `v` from `at`. */
interface Flat {
  plane: number;
  slab: number;
  at: Vec3;
  u: Vec3;
  v: Vec3;
  n: Vec3;
  edges: readonly [u0: number, u1: number, v0: number, v1: number];
}

/** How near an edge a shape is met by the slab it is over and no longer by a plane, m: further than any goes in a step. */
const EDGE_M = 0.005;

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
  /** How fast what holds it is going, m/s: it is brought along with that, and not held back by it. */
  going: Vec3;
  /** What it is brought up to speed with, and strained at where it is stuck; and the most all of it may come to, N. */
  urgeN: Vec3;
  capN: number;
}

/** What a lift or pull trial carries along `dir`. */
interface Carry {
  grab: ActiveGrab;
  fromMm: Vec3;
  dir: Vec3;
  way: Way;
  /** How far along its way it is, and how long it has been kept from going on, ms. */
  ms: number;
  waited: number;
  /** How hard it is strained at, of what it may be, 0 to 1. */
  strain: number;
  over: boolean;
}

interface ActivePulse {
  mjBody: number;
  forceN: Vec3;
  /** Optional local lever arm relative to body origin (mm); null applies at COM. */
  localPointMm: Vec3 | null;
  ticks: number;
  ticksLeft: number;
  /** How long it takes to come up to its full force, and to go down from it, in ticks. */
  easeTicks: number;
}

interface ActiveJointDrive {
  jb: JointBinding;
  /** Generalized force (Nm for hinge, N for slide). */
  force: number;
  ticksLeft: number;
}

interface ActiveMotorDrive {
  jb: JointBinding;
  rawTargetQ: number;
  toStopWay?: 1 | -1;
  targetQ: number;
  cmdQ: number;
  speedSi: number;
  /** s since it set off. */
  t: number;
  maxEffort: number;
  intEffort: number;
  ticksLeft: number;
  saturatedTicks: number;
  stallAnchorQ: number;
  startedOutsideTol: boolean;
  reachedTargetOnce: boolean;
  stalled: boolean;
}

/** Pushes a body along, or spins it, at a steady speed with no more than `cap` of force or torque. */
interface ActiveServo {
  kind: "slide" | "spin";
  mjBody: number;
  joint: JointBinding | null;
  dir: Vec3;
  /** Where the push is, of the body. */
  localPointMm: Vec3 | null;
  /** m to go, and how far of it has been asked for. */
  goal: number;
  asked: number;
  /** The push it has come to hold against what holds the thing back, N. */
  leans: number;
  /** Smoothed push force over 50 ms, N. */
  felt: number;
  startM: Vec3;
  /** Which way a side of the body faced as the push began: a flat pusher keeps it squared. */
  facing: { local: Vec3; was: Vec3 } | null;
  /** m/s or rad/s. */
  speed: number;
  cap: number;
  t: number;
  ticksLeft: number;
}

/** What a trial acts on and watches, as the solver has them, and what is wrong with it. */
interface BoundTrial {
  body: CompiledBody | null;
  prop: DeclaredProp | null;
  joint: JointBinding | null;
  id: string | null;
  mj: number | undefined;
  observed: JointBinding | null;
  /** The body held steady by `steady=`. */
  steady: number | null;
  problems: string[];
}

/** Where an action acts on a body (and where its on-stage mark stands): a point of `mjBody` in that body's own frame (0 for the surface). */
interface Hold {
  of: string;
  mjBody: number;
  localMm: Vec3;
}

interface Acting {
  trial: DeclaredTrial;
  bound: BoundTrial;
  /** Whether the action is still driving forces/servos (`"act"`) or letting the scene play out after (`"after"`). */
  phase: "act" | "after";
  /** Ticks since the action began. */
  since: number;
  /** Ticks the action itself takes, and total ticks until it is considered played out. */
  actTicks: number;
  endTicks: number;
  stillTicks: number;
}

/** All of a scene that lies still. */
interface Rest {
  qpos: Float64Array;
  /** What it is held up with, for it to go on lying so. */
  warm: Float64Array;
  dry: number[];
}

/** Pure-physics start state after stepping an exact `settleMs` from a spawn pose, shared by `act` and `runTrial`. */
interface Settled {
  qpos: Float64Array;
  qvel: Float64Array;
  warm: Float64Array;
  dry: number[];
  conaffinity: number[];
  edged: boolean;
  time: number;
  restTicks: number;
  touchedAges: Array<[number, number]>;
}

/** The surface while it is leaned or shaken. */
interface MovingSurface {
  board: Board;
  leanDeg: number;
  goalDeg: number;
  degPerS: number;
  /** s it has been on its way to `goalDeg`. */
  t: number;
  shake: { mm: number; hz: number; lasts: number; dir: Vec3; t: number } | null;
}

/** A readout and what it is read of, with what it has counted since the start. */
interface Watch {
  decl: DeclaredReadout;
  unit: Unit;
  /** Lever arm from the hinge axis to where an action pulls it, m; null where turned about its middle or nothing turns it. */
  arm: number | null;
  mjBody: number;
  joint: JointBinding | null;
  fromM: Vec3;
  fromQ: number;
  turned: number;
  peakN: number;
  peakTick: number;
}

/** The name a snapshot has the mark under that a part is dragged by. */
export const DRAG = "drag";

/** The most a carried thing falls behind its target before pausing progress, mm, and how long it waits before giving up, ms. */
const LAG_MM = 8;
const GIVES_UP_MS = 900;
/** Minimum pull duration, ms: a shorter pull is over before it gets anywhere. */
const PULL_MS = 600;
/** Minimum free-body press duration, ms. */
const PRESS_MS = 700;
/** Target angular speed when pulling a hinge, degrees a second. */
const TURNS_DEG_PER_S = 200;
/** A mark is put as far as this in from the edge's end on a board, mm. */
const FROM_CORNER_MM = 12;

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

/** How far a body's own axis `up` stands from straight up. */
function tiltDegOf(d: MjData, b: number, up: Vec3 = [0, 0, 1]): number {
  return Math.acos(Math.max(-1, Math.min(1, rotateByBody(d, b, up)[2]))) * RAD_TO_DEG;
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
    if (gt === 0 || model.geom_group[gi] === 1) continue; // plane, or of the room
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
  /** What is in each other by more than `mm` as it stands now. */
  overlaps(mm: number): InitialPenetration[];
  /** Independent frame-0 penetration audit for `"cad"` and every declared `spawn_pose()`. */
  readonly posePenetrations: Readonly<Record<string, InitialPenetration[]>>;
  reset(settleMs?: number, poseId?: string | null): PhysicsSnapshot;
  /** All as it lies once it has come to rest from that pose, which is how a scene is first seen; or as declared, where something goes away by itself. */
  rest(poseId?: string | null): PhysicsSnapshot;
  step(ticks: number): PhysicsSnapshot;
  snapshot(): PhysicsSnapshot;
  grab(bodyId: string, worldPointMm: Vec3, opts?: { dangle?: boolean }): boolean;
  holdBody(bodyId: string, liftMm?: number): boolean;
  grabMode(): GrabMode | null;
  moveGrab(worldTargetMm: Vec3): void;
  rotateGrab(axisWorld: Vec3, angleRad: number): void;
  levelGrab(): void;
  syncGrabTarget(): void;
  releaseGrab(): void;
  applyPulse(bodyId: string, forceN: number, dir: Vec3, durationMs: number, worldPointMm?: Vec3 | null): void;
  /**
   * Starts `trial` live using the same physics path as `runTrial`, returning an error message if it cannot be done.
   */
  act(trial: DeclaredTrial): string | null;
  /** Leans the surface to `deg` interactively after a tilt has started. */
  leanTo(deg: number): void;
  /** Plays `trial` to its end by the same steps, and measures it. */
  runTrial(trial: DeclaredTrial): PhysicsTrialReport;
  /** Updates a `sim.js` slider or button control input and wakes the live simulation. */
  setScriptInput(id: string, value: number | boolean): void;
  /** Lists declared check names exported by `sim.js` (empty when absent or failing to compile). */
  scriptCheckNames(): string[];
  /** Runs exported scripted checks in `sim.js` (or one matching `name`) from fresh pure-physics resets. */
  runScriptChecks(name?: string, onProgress?: (report: ScriptCheckReport) => void): ScriptCheckReport[];
  close(): void;
}

/** What the program declared wrong is why MuJoCo misses something, and is said in its place. */
function loadModel(mj: MainModule, scene: CompiledPhysicsScene): MjModel {
  try {
    return mj.MjModel.from_xml_string(scene.mjcf);
  } catch (cause) {
    if (!scene.validationErrors?.length) throw cause;
    throw new Error(scene.validationErrors.join("; "), { cause });
  }
}

export function createPhysicsSim(
  mj: MainModule,
  scene: CompiledPhysicsScene,
  qjs?: QuickJSWASMModule,
  scriptOpts?: ScriptRuntimeOptions,
): PhysicsSim {
  if (scene.script && !qjs) {
    throw new Error("QuickJS WASM module is required for scripted scenes (pass loadQuickJs() to createPhysicsSim)");
  }
  const model = loadModel(mj, scene);
  const d = new mj.MjData(model);
  const baseDt = scene.timestep;
  const minSceneThickM = computeMinSceneThicknessM(model);

  // Pre-allocate reusable MuJoCo DoubleBuffers (must be freed in close() to prevent WASM heap leaks).
  const jacpBuf = new mj.DoubleBuffer(Math.max(3, 3 * model.nv));
  const jacrBuf = new mj.DoubleBuffer(Math.max(3, 3 * model.nv));
  const force6Buf = new mj.DoubleBuffer(6);
  const rayGeom = new mj.IntBuffer(1);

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

  /** What the pointer holds, and what a lift/pull action carries. */
  let grabState: ActiveGrab | null = null;
  let carry: Carry | null = null;
  let pulseState: ActivePulse | null = null;
  let jointDriveState: ActiveJointDrive | null = null;
  let motorDriveState: ActiveMotorDrive | null = null;
  let lastMotorStalled = false;
  let peakContactForceN = 0;
  let resetCount = 0;
  let substepJointTracks: Array<{
    jb: JointBinding;
    min: number;
    max: number;
    clampedMin: number;
    clampedMax: number;
    rangeSpan: [number, number] | null;
    breach: { over: number; peak: number; range: [number, number]; dynamic: boolean } | null;
  }> = [];
  /** The body a trial measures the speed of, tick by tick, and the fastest it went, m/s. */
  let speedTrack: { mjBody: number; peak: number; turned: number; gone: () => boolean } | null = null;
  let servoState: ActiveServo | null = null;
  /** External force application point on a driven joint's child body; null when applying force or torque directly in joint space. */
  let drawnAt: { mjBody: number; localMm: Vec3 } | null = null;
  /** The body held steady (`steady=`) until the action finishes and everything comes to rest. */
  let steadied: { mjBody: number; comM: Vec3; quat: Quat4 } | null = null;
  /** The hinges that turn on a pin, and how far out its friction is felt, m. */
  const pins = jointBindings.flatMap(({ decl: { pin, child }, dofAdr }) => (pin ? [{ dofAdr, mjBody: idToMj.get(child)!, armM: pin.friction * pin.radiusMm * MM }] : []));
  let acting: Acting | null = null;
  let surface: MovingSurface | null = null;
  /** The tilt the surface was last leaned by, for its slider to be taken up again. */
  let leaned: { trial: DeclaredTrial; bound: BoundTrial } | null = null;
  let watches: Watch[] = [];
  let followed: { root: number; from: Vec3 | null } | null = null;
  /** The pull of gravity in the surface's frame: the scene's own, but while the surface leans or shakes. */
  let gravity: Vec3 = [...scene.gravity];
  /** What the action pushes or turns with now, and the most it had to. */
  let effort = 0;
  let peakEffort = 0;
  /** The hardest hit since the last step. */
  let hitN = 0;
  let placed = false;
  /** The tick two shapes last touched at. */
  const touched = new Map<number, number>();
  /** The bodies whose convex pieces start in each other, two by two, as a lid's do in its box's though the two have room: what they press each other with is the pieces' and no force there is. */
  let squeezed = new Set<number>();
  /** Whether anything was told by `mindEdges` what to mind. */
  let edged = false;
  let tickCount = 0;
  let restTicks = 0;
  const mocapOf = (body: string) => (idToMj.has(body) ? (model.body_mocapid[idToMj.get(body)!] ?? -1) : -1);
  const [rimMocap, boardMocap, roomMocap] = [mocapOf(SURFACE_RIM), mocapOf(SURFACE_BOARD), mocapOf(WORLD_ROOM)];
  const geomOf = (name: string) => mj.mj_name2id(model, mj.mjtObj.mjOBJ_GEOM.value, name);
  const [floorGeom, tableGeom] = [geomOf(WORLD_FLOOR), geomOf(ROOM_TABLE)];
  const [rimGeom, boardGeom] = [SURFACE_RIM, SURFACE_BOARD].map((of) => model.body_geomadr[idToMj.get(of)!]!);
  /** The shapes of whatever can move, which are what can go past an edge. What stays where it is has nothing to do with the room. */
  const looseGeoms: number[] = [];
  for (let g = 0; g < model.ngeom; g++) {
    const body = model.geom_bodyid[g]!;
    if (!body || model.body_mocapid[body]! >= 0) continue;
    if (model.body_weldid[body]) looseGeoms.push(g);
    else model.geom_conaffinity[g] = 0;
  }
  const place = furnish(scene.setting, scene.laid.room);

  const defaultPoseId = scene.spawnPoses.find((p) => p.default)?.id ?? "cad";
  let activePoseId = defaultPoseId;
  /** The pose that was chosen to start from: an action may begin from another. */
  let startPoseId = defaultPoseId;

  const [mjMeshType, BOX, CAPSULE, CYLINDER] = [mj.mjtGeom.mjGEOM_MESH, mj.mjtGeom.mjGEOM_BOX, mj.mjtGeom.mjGEOM_CAPSULE, mj.mjtGeom.mjGEOM_CYLINDER].map((t) => t.value);

  /** Resolve a pose reference unambiguously: `null`/`undefined`/`"cad"` -> CAD rest, exact `id` match first, case-insensitive name second; empty/whitespace strings are rejected. */
  function resolvePose(ref: string | null | undefined): { id: string; pose: DeclaredSpawnPose | null; found: boolean } {
    if (ref === null || ref === undefined || ref === "cad") return { id: "cad", pose: null, found: true };
    if (ref.trim().length === 0) return { id: "cad", pose: null, found: false };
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
    fn: (c: { geom1: number; geom2: number; dist: number; pos: Float64Array | number[]; frame: Float64Array | number[]; efc_address: number }, index: number) => void,
  ): void {
    const n = d.ncon;
    if (n <= 0) return;
    const contacts = d.contact as unknown as {
      get(i: number): {
        geom1: number;
        geom2: number;
        dist: number;
        pos: Float64Array | number[];
        frame: Float64Array | number[];
        efc_address: number;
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
      // Of the room it is the thing that is meant, as `room/wall`: all of it is one body.
      const idOf = (body: number, geom: number) => (body === 0 ? WORLD_FLOOR : model.body_mocapid[body] === roomMocap ? readMjName(model, model.name_geomadr[geom]!).split("/").slice(0, 2).join("/") : (mjToId.get(body) ?? `body_${body}`));
      const labelOf = (id: string) => (id === WORLD_FLOOR ? "Floor" : id.startsWith("room/") ? `${id[5]!.toUpperCase()}${id.slice(6)}` : (bodyMeta.get(id)?.label ?? propMeta.get(id)?.label ?? id));
      const idA = idOf(b1, c.geom1);
      const idB = idOf(b2, c.geom2);
      const labelA = labelOf(idA);
      const labelB = labelOf(idB);
      const key = idA < idB ? `${idA}|${idB}` : `${idB}|${idA}`;
      const penMm = Math.round(-c.dist * 1000 * 100) / 100;
      const cur = worst.get(key);
      if (!cur || penMm > cur.penetrationMm) {
        worst.set(key, {
          between: [idA, idB],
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

  /** Applies `effort` (N·m on a hinge, N on a slide) on `jb`: externally at `drawnAt` when set (pulling an unsteadied base along), else directly in joint space. */
  function urge(jb: JointBinding, effort: number) {
    if (!drawnAt) {
      d.qfrc_applied[jb.dofAdr] = effort;
      return;
    }
    const at = (of: ArrayLike<number>, i: number): Vec3 => [of[i * 3]!, of[i * 3 + 1]!, of[i * 3 + 2]!];
    const { mjBody } = drawnAt;
    const heldM = toWorldM(d, mjBody, drawnAt.localMm);
    const axis = at(d.xaxis, jb.mjJnt);
    const by = (v: Vec3, k: number) => v.map((x) => x * k) as Vec3;
    if (jb.decl.kind === "slide") return applyWrench(mjBody, by(axis, effort), heldM);
    const pivot = at(d.xanchor, jb.mjJnt);
    const round = cross3(axis, [heldM[0] - pivot[0], heldM[1] - pivot[1], heldM[2] - pivot[2]]);
    const arm = Math.hypot(...round);
    if (arm < BETWEEN_FINGERS_M) addBodyTorque(mjBody, by(axis, effort));
    else applyWrench(mjBody, by(round, effort / (arm * arm)), heldM);
  }

  /** The dry friction in a joint now. */
  const dryIn = (jb: JointBinding) => model.dof_frictionloss[jb.dofAdr] ?? 0;

  /** Lets each pin rub in its hole by how hard the tick just solved pressed them on each other. */
  function rubPins(dt: number) {
    if (!pins.length) return;
    mj.mj_rnePostConstraint(model, d);
    const f = d.cfrc_int;
    for (const { dofAdr, mjBody, armM } of pins) {
      const load = Math.hypot(f[mjBody * 6 + 3]!, f[mjBody * 6 + 4]!, f[mjBody * 6 + 5]!);
      const was = model.dof_frictionloss[dofAdr]!;
      model.dof_frictionloss[dofAdr] = was + (armM * load - was) * Math.min(1, dt / LOAD_S);
    }
  }

  /** Holds the steadied body (`steady=`) in place up to `STEADIES_N` without supporting its weight. */
  function steady({ mjBody, comM, quat }: NonNullable<typeof steadied>) {
    const held = (v: Vec3, most: number) => v.map((x) => x * Math.min(1, most / (Math.hypot(...v) || 1))) as Vec3;
    const now: Vec3 = [d.xipos[mjBody * 3]!, d.xipos[mjBody * 3 + 1]!, d.xipos[mjBody * 3 + 2]!];
    const { v, omega } = pointAndAngularVelocity(mjBody, now);
    const mass = model.body_subtreemass[mjBody]!;
    applyWrench(mjBody, held(now.map((x, k) => mass * (14400 * (comM[k]! - x) - 240 * v[k]!)) as Vec3, STEADIES_N), now);
    const [off, turning] = [quatErrorVec(quat, bodyQuat(d, mjBody)), omega].map((w) => worldToInertialFrame(d, mjBody, w)) as [Vec3, Vec3];
    addBodyTorque(mjBody, held(inertialFrameToWorld(d, mjBody, off.map((x, k) => model.body_inertia[mjBody * 3 + k]! * (14400 * x - 240 * turning[k]!)) as Vec3), STEADIES_N * PALM_M));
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
    // The room is the world, though the solver has it as bodies of its own.
    if (model.body_mocapid[cur]! >= 0) return { root: 0, freeRoot: false };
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
      // MuJoCo contact frame[0..2] is the unit normal pointing from geom1 toward geom2.
      const nz = c.frame[2] ?? 0;
      const [r1, r2] = [rootBodyOf(b1), rootBodyOf(b2)];
      if (r1.root === r2.root) return;
      if (r1.root === ownRoot && -nz > 0.35) supportedFromBelow = true;
      if (r2.root === ownRoot && nz > 0.35) supportedFromBelow = true;

      if (nz > 0.35 && r2.freeRoot) {
        let upN = 0;
        if (r1.root > 0) {
          mj.mj_contactForce(model, d, idx, force6Buf);
          upN = Math.max(0, force6Buf.GetView()[0]! * nz);
        }
        recordSupport(r1.root, r2.root, upN);
      } else if (-nz > 0.35 && r1.freeRoot) {
        let upN = 0;
        if (r2.root > 0) {
          mj.mj_contactForce(model, d, idx, force6Buf);
          upN = Math.max(0, force6Buf.GetView()[0]! * -nz);
        }
        recordSupport(r2.root, r1.root, upN);
      }
    });

    const gravMag = Math.max(1e-3, Math.hypot(gravity[0], gravity[1], gravity[2]));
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

  /** Active physical joint stop range currently enforced by MuJoCo (SI: rad or m), never counting unengaged pending stops. */
  function effectiveJointRangeSi(jb: JointBinding): [number, number] | null {
    if (!model.jnt_limited[jb.mjJnt]) return null;
    return [model.jnt_range[jb.mjJnt * 2]!, model.jnt_range[jb.mjJnt * 2 + 1]!];
  }

  /** Active physical joint stop range in user units (deg or mm), preserving exact declared bounds where untouched by `w.setJointRange`. */
  function effectiveJointRangeUser(jb: JointBinding): [number, number] | null {
    if (!stopsAsked.has(jb.mjJnt)) return jb.decl.range;
    const r = effectiveJointRangeSi(jb);
    if (!r) return null;
    const scale = jb.decl.kind === "hinge" ? DEG_TO_RAD : MM;
    const lo = jb.decl.range && r[0] === builtStops.range[jb.mjJnt * 2] ? jb.decl.range[0] : r[0] / scale;
    const hi = jb.decl.range && r[1] === builtStops.range[jb.mjJnt * 2 + 1] ? jb.decl.range[1] : r[1] / scale;
    return [lo, hi];
  }

  /** Returns breach details if `jv` exceeds an active finite stop of `jb` by more than `stopTol`. */
  function stopBreachOf(
    jb: JointBinding,
    jv: number,
    r: [number, number] | null,
  ): { over: number; peak: number; range: [number, number]; dynamic: boolean } | null {
    if (!r) return null;
    const stopTol = jb.decl.kind === "hinge" ? 3.5 : 0.4;
    const overHi = Number.isFinite(r[1]) ? jv - r[1] : -Infinity;
    const overLo = Number.isFinite(r[0]) ? r[0] - jv : -Infinity;
    const over = Math.max(overHi, overLo);
    if (!(over > stopTol)) return null;
    return { over, peak: jv, range: [r[0], r[1]], dynamic: stopsAsked.has(jb.mjJnt) };
  }

  /** Active motor drive target in SI units, following active stops without reversing an unbounded pull. */
  function motorTargetQ(jb: JointBinding, rawTargetQ: number, toStopWay?: 1 | -1, minAheadQ?: number): number {
    if (toStopWay) {
      const r = effectiveJointRangeSi(jb);
      const stop = r ? (toStopWay > 0 ? r[1] : r[0]) : NaN;
      if (Number.isFinite(stop)) return stop;
      if (minAheadQ !== undefined) {
        rawTargetQ = toStopWay > 0 ? Math.max(rawTargetQ, minAheadQ) : Math.min(rawTargetQ, minAheadQ);
      }
    }
    return clampJointTarget(jb, rawTargetQ);
  }

  /** Strictly clamp joint-space drag/drive target inside active physical stops (zero stop overshoot!). */
  function clampJointTarget(jb: JointBinding, q: number): number {
    const range = effectiveJointRangeSi(jb);
    if (!range) return q;
    return Math.max(range[0], Math.min(range[1], q));
  }

  const pairOf = ({ geom1, geom2 }: { geom1: number; geom2: number }) => {
    const [a, b] = [model.geom_bodyid[geom1]!, model.geom_bodyid[geom2]!];
    return Math.min(a, b) * model.nbody + Math.max(a, b);
  };

  /** Whether a shape is the floor's, the wall's or another's that no part or prop has. */
  const ofRoom = (geom: number) => {
    const id = mjToId.get(model.geom_bodyid[geom]!) ?? "";
    return !bodyMeta.has(id) && !propMeta.has(id);
  };

  function squeezedNow(): Set<number> {
    const pairs = new Set<number>();
    forEachContact((c) => {
      const pieces = model.geom_type[c.geom1] === mjMeshType || model.geom_type[c.geom2] === mjMeshType;
      if (pieces && c.dist < -DRAWN_IN && !ofRoom(c.geom1) && !ofRoom(c.geom2)) pairs.add(pairOf(c));
    });
    return pairs;
  }

  /** The hardest that anything is pressed on now at one point it touches by, and the hardest of those where two things come at each other, N. */
  function pressedNow(): { most: number; hit: number } {
    let [most, hit] = [0, 0];
    forEachContact((c, i) => {
      if (squeezed.size && squeezed.has(pairOf(c))) return;
      mj.mj_contactForce(model, d, i, force6Buf);
      const n = Math.abs(force6Buf.GetView()[0]!);
      most = Math.max(most, n);
      const pair = c.geom1 * model.ngeom + c.geom2;
      const apart = tickCount - (touched.get(pair) ?? -Infinity);
      touched.set(pair, tickCount);
      if (n <= hit || c.efc_address < 0) return;
      if (-d.efc_vel[c.efc_address]! > (apart > APART_MS ? HITS_MPS : FALLS_MPS)) hit = n;
    });
    return { most, hit };
  }

  function readJointValue(jb: JointBinding): number {
    const raw = d.qpos[jb.qposAdr] ?? 0;
    // With nothing added to it a joint a hair short of zero would be at minus none.
    return Math.round(raw * (jb.decl.kind === "hinge" ? RAD_TO_DEG : jb.decl.kind === "slide" ? 1000 : 1) * 100) / 100 + 0;
  }

  /** To the hundredth, so that what is just short of its limit does not read as if it were at it. */
  const sayJoint = (jb: JointBinding, v: number) => `${Number(v.toFixed(2))}${jb.decl.kind === "slide" ? " mm" : "°"}`;

  /** Where the surface's frame is in the room, or null while it stands still. */
  const surfaceMove = (): number[] | null => surface && roomFrom({ board: surface.board, leanDeg: surface.leanDeg, shakeMm: surface.shake ? shakeAt(surface.shake.t, surface.shake.mm, surface.shake.hz, surface.shake.lasts) : 0, shakeDir: surface.shake?.dir ?? [0, 0, 0] });
  const movedPoint = (m: readonly number[] | null, p: Vec3): Vec3 => (m ? [m[0]! * p[0] + m[1]! * p[1] + m[2]! * p[2] + m[3]!, m[4]! * p[0] + m[5]! * p[1] + m[6]! * p[2] + m[7]!, m[8]! * p[0] + m[9]! * p[1] + m[10]! * p[2] + m[11]!] : [...p]);
  const turned = (m: readonly number[] | null, v: Vec3): Vec3 => (m ? [m[0]! * v[0] + m[1]! * v[1] + m[2]! * v[2], m[4]! * v[0] + m[5]! * v[1] + m[6]! * v[2], m[8]! * v[0] + m[9]! * v[1] + m[10]! * v[2]] : [...v]);
  /** What the pointer gives is in the room: this takes it to the solver's frame. */
  const fromRoom = () => {
    const m = surfaceMove();
    return m && inverse(m);
  };
  const { at: laidAt, turn: laidTurn } = scene.laid;
  const [laidU, laidV] = [0, 90].map((deg): Vec3 => [Math.cos((laidTurn + deg) * DEG_TO_RAD), Math.sin((laidTurn + deg) * DEG_TO_RAD), 0]) as [Vec3, Vec3];
  const topEdges = scene.host ? null : place?.top && ([place.top.x0, place.top.x1, place.top.y0, place.top.y1].map((mm) => mm * MM) as [number, number, number, number]);
  const inMetres = (p: Vec3): Vec3 => [p[0] * MM, p[1] * MM, p[2] * MM];
  /** The top of the place, as the plane whose bit is `plane` stands for it. */
  const topFlat = (plane: number, room: readonly number[] | null): Flat[] => (topEdges ? [{ plane, slab: MEETS.slab, at: inMetres(movedPoint(room, laidAt)), u: turned(room, laidU), v: turned(room, laidV), n: turned(room, [0, 0, 1]), edges: topEdges }] : []);
  const worldMm = (mjBody: number, localMm: Vec3): Vec3 => {
    const p = toWorldM(d, mjBody, localMm);
    return [p[0] * 1000, p[1] * 1000, p[2] * 1000];
  };

  /** How far `at` (mm, in the room) is along the top of the place, across it and over it, from where that is laid, m. */
  const overTop = (at: Vec3): Vec3 => {
    const p = at.map((v, k) => (v - laidAt[k]!) * MM) as Vec3;
    return [dot3(p, laidU), dot3(p, laidV), p[2]];
  };

  /** Where what is followed is `at`, and where it was as that began: the first time it is asked for. */
  function wentFrom(followed: { from: Vec3 | null }, at: Vec3): { at: Vec3; from: Vec3 } {
    return { at, from: (followed.from ??= at) };
  }

  /** `at`, or where the top ends on the way there: what goes over the edge is looked after from there, and not run after down to the floor. */
  function onTop(at: Vec3): Vec3 {
    if (!topEdges) return at;
    const [a, b] = overTop(at);
    const [x, y] = [Math.max(topEdges[0], Math.min(topEdges[1], a)), Math.max(topEdges[2], Math.min(topEdges[3], b))];
    return [laidAt[0] + (x * laidU[0] + y * laidV[0]) * 1000, laidAt[1] + (x * laidU[1] + y * laidV[1]) * 1000, at[2]];
  }

  /** Where the middle of all that hangs together with `mjBody` is over the top of the place: past its edge, and fallen from it; null where that has none, or it cannot fall. */
  function overEdge(mjBody: number): { past: boolean; fallen: boolean } | null {
    const { root, freeRoot } = rootBodyOf(mjBody);
    if (!freeRoot || !topEdges) return null;
    const of = d.subtree_com;
    const [a, b, over] = overTop(movedPoint(surfaceMove(), [of[root * 3]! * 1000, of[root * 3 + 1]! * 1000, of[root * 3 + 2]! * 1000]));
    return { past: a < topEdges[0] || a > topEdges[1] || b < topEdges[2] || b > topEdges[3], fallen: over < -0.001 };
  }

  /** The move from where a loose body is drawn to where it is on the level surface, mm. */
  const moveOf = (b: CompiledBody) => compose(bodyWorldMatrixMm(d, idToMj.get(b.id)!), restInv.get(b.id)!);

  function snapshot(): PhysicsSnapshot {
    const room = surfaceMove();
    const solidMoves = new Array<number[] | null>(scene.solidCount).fill(null);
    const bodies: BodyTelemetry[] = [];

    for (const b of scene.bodies) {
      const mjIdx = idToMj.get(b.id);
      if (mjIdx === undefined) continue;
      const worldM = bodyWorldMatrixMm(d, mjIdx);
      const still = b.fixed ? null : moveOf(b);
      const rel = room ? compose(room, still ?? IDENTITY) : still;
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
      const at = mjIdx !== undefined ? bodyWorldMatrixMm(d, mjIdx) : [1, 0, 0, p.pos[0], 0, 1, 0, p.pos[1], 0, 0, 1, p.pos[2]];
      return room ? compose(room, at) : at;
    });

    const joints: JointTelemetry[] = jointBindings.map((jb) => {
      const r = stopsAsked.has(jb.mjJnt) ? effectiveJointRangeUser(jb) : jb.decl.range;
      return {
        id: jb.decl.id,
        label: jb.decl.label,
        kind: jb.decl.kind,
        value: readJointValue(jb),
        range: r && Number.isFinite(r[0]) && Number.isFinite(r[1]) ? r : null,
      };
    });

    let grabLine: GrabLine | null = null;
    if (grabState) {
      const bi = grabState.mjBody;
      const baseStart = startMoves.get(grabState.bodyId) ?? IDENTITY;
      grabLine = {
        bodyId: grabState.bodyId,
        anchorMm: movedPoint(room, worldMm(bi, grabState.localMm)),
        targetMm: movedPoint(room, grabState.targetMm),
        bodyComMm: movedPoint(room, comMm(bi)),
        bodyQuat: surface ? quatMul(axisAngleToQuat([-surface.board.dir[1], surface.board.dir[0], 0], surface.leanDeg * DEG_TO_RAD), bodyQuat(d, bi)) : bodyQuat(d, bi),
        startMove: room ? compose(room, baseStart) : baseStart,
        mode: grabState.mode,
        held: grabState.held,
      };
    }

    const readings: Reading[] = watches.map((w) => ({
      id: w.decl.id,
      label: w.decl.label,
      measure: w.decl.measure,
      unit: w.unit,
      value: readWatch(w),
      ...((w.decl.measure === "distance" || w.decl.measure === "height") && overEdge(w.mjBody)?.fallen ? { off: place!.called } : {}),
    }));
    if (scriptRuntime) {
      for (const sr of scriptRuntime.getReadouts()) {
        readings.push({ id: sr.id, label: sr.label, measure: "custom", unit: sr.unit, value: sr.value });
      }
    }

    const transformOverlay = (cmds: SimDrawCmd[]): SimDrawCmd[] => {
      if (!room || cmds.length === 0) return cmds;
      const moveM = (p: Vec3): Vec3 => {
        const mm = movedPoint(room, [p[0] * 1000, p[1] * 1000, p[2] * 1000]);
        return [mm[0] * MM, mm[1] * MM, mm[2] * MM];
      };
      return cmds.map((cmd) => {
        switch (cmd.kind) {
          case "arrow":
            return { ...cmd, fromM: moveM(cmd.fromM), toM: moveM(cmd.toM) };
          case "line":
            return { ...cmd, pointsM: cmd.pointsM.map(moveM) };
          case "ring":
            return { ...cmd, centerM: moveM(cmd.centerM), normal: turned(room, cmd.normal) };
          case "sphere":
            return { ...cmd, centerM: moveM(cmd.centerM) };
          case "label":
            return { ...cmd, posM: moveM(cmd.posM) };
        }
      });
    };

    return {
      simTimeS: Math.round(d.time * 1000) / 1000,
      activePoseId,
      doing: acting && { trial: acting.trial.id },
      surface: surface && { board: surface.board, move: room!, leanDeg: surface.leanDeg },
      readings,
      marks: Object.fromEntries(marks.map((m) => [m.trial, movedPoint(room, m.mjBody ? worldMm(m.mjBody, m.localMm) : m.localMm)])),
      follow: followed ? wentFrom(followed, onTop(movedPoint(room, comMm(followed.root)))) : null,
      placed,
      hitN,
      solidMoves,
      propMatrices,
      bodies,
      joints,
      contactCount: d.ncon,
      peakContactForceN: Math.round(peakContactForceN * 100) / 100,
      grabLine,
      // Never auto-sleep live playback while a healthy `step(w)` hook may trigger future time-based events.
      still: !(scriptRuntime && scriptRuntime.hasStep && !scriptRuntime.error) && !underway() && restTicks * baseDt * 1000 > REST.ms,
      ...(scriptRuntime
        ? {
            scriptControls: scriptRuntime.getControls(),
            overlay: transformOverlay(scriptRuntime.getOverlay()),
            scriptError: scriptRuntime.error,
            teleported: scriptRuntime.teleported,
          }
        : {}),
    };
  }

  /** `f` plus feedforward urge clamped to `g.capN`, recorded as `effort` for an active carry trial. */
  function byGrip(g: ActiveGrab, f: Vec3): Vec3 {
    const all: Vec3 = [f[0] + g.urgeN[0], f[1] + g.urgeN[1], f[2] + g.urgeN[2]];
    const size = Math.hypot(...all);
    if (carry?.grab === g) effort = Math.min(size, g.capN);
    return size > g.capN ? (all.map((v) => (v * g.capN) / size) as Vec3) : all;
  }

  /** The forces and torques of `g` for a single substep of length `subDt`. */
  function applyGrab(g: ActiveGrab, subDt: number) {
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
      const jFric = dryIn(g.joint);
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
      const jFric = dryIn(g.joint);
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
    const { v: rawV, omega } = pointAndAngularVelocity(g.mjBody, ptM);
    const v: Vec3 = [rawV[0] - g.going[0], rawV[1] - g.going[1], rawV[2] - g.going[2]];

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
            fW[0] - gravScale * supportedMassKg * gravity[0],
            fW[1] - gravScale * supportedMassKg * gravity[1],
            fW[2] - gravScale * supportedMassKg * gravity[2],
          ];
        }

        // Bounded hand force scales with the grabbed part + carried payloads while staying capped against fixed walls.
        const fCap = Math.max(0.02, supportedMassKg * 45);
        const fMag = Math.hypot(fW[0], fW[1], fW[2]);
        if (fMag > fCap) {
          const s = fCap / fMag;
          fW = [fW[0] * s, fW[1] * s, fW[2] * s];
        }
        applyWrench(g.mjBody, byGrip(g, fW), ptM);

        // Natural pendulum damping (~0.7 critical damping): earcups swing briskly straight down upright in ~0.35 s without sluggishness or wild wobbling!
        const omegaP = worldToInertialFrame(d, g.mjBody, omega);
        const rLen = Math.hypot(rWorldM[0], rWorldM[1], rWorldM[2]);
        const gravMag = Math.hypot(gravity[0], gravity[1], gravity[2]);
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
      if (g.freeRoot) fW = [fW[0] - supportedMassKg * gravity[0], fW[1] - supportedMassKg * gravity[1], fW[2] - supportedMassKg * gravity[2]];
      addBodyForceAtCom(g.mjBody, byGrip(g, fW));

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
      fx -= artSupportedMassKg * gravity[0];
      fy -= artSupportedMassKg * gravity[1];
      fz -= artSupportedMassKg * gravity[2];
    }
    const fMag = Math.hypot(fx, fy, fz);
    const fCap = Math.max(0.15, artSupportedMassKg * 55);
    if (fMag > fCap) {
      const s = fCap / fMag;
      fx *= s;
      fy *= s;
      fz *= s;
    }
    applyWrench(g.mjBody, byGrip(g, [fx, fy, fz]), ptM);
  }

  /** Compute adaptive substep count for ALL dynamic free bodies (grabbed OR released/falling) AND limited 1-DOF joints. */
  function neededSubsteps(): number {
    const gravStepSpeed = Math.hypot(gravity[0], gravity[1], gravity[2]) * baseDt;
    let maxLinSpeed = 0;
    for (const g of [grabState, carry?.grab]) {
      if (!g || (g.mode !== "free6dof" && g.mode !== "articulated")) continue;
      const ptM = toWorldM(d, g.mjBody, g.localMm);
      const { v } = pointAndAngularVelocity(g.mjBody, ptM);
      const errDistM = Math.hypot(g.smoothTargetMm[0] * MM - ptM[0], g.smoothTargetMm[1] * MM - ptM[1], g.smoothTargetMm[2] * MM - ptM[2]);
      maxLinSpeed = Math.max(maxLinSpeed, Math.hypot(v[0], v[1], v[2]), errDistM * 25);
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
      if (!model.jnt_limited[jb.mjJnt]) continue;
      const lo: number = model.jnt_range[jb.mjJnt * 2]!;
      const hi: number = model.jnt_range[jb.mjJnt * 2 + 1]!;
      let accelPred = jb.decl.stiffness > 0 ? Math.abs(jb.decl.stiffness * (q - springRefSi)) / effI : 0;
      if (jointDriveState && jointDriveState.ticksLeft > 0 && jointDriveState.jb === jb) {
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
    hitN = 0;
    placed = false;
    for (let i = 0; i < ticks; i++) {
      tickCount++;
      if (acting && goOn(acting)) acting = steadied = null;
      if (scriptRuntime && !suppressScriptStep) {
        scriptRuntime.runStep();
        if ([clickStops(), scriptRuntime.consumeEqDirty()].some(Boolean)) mj.mj_step1(model, d);
        for (const trk of substepJointTracks) {
          const cur = effectiveJointRangeUser(trk.jb);
          if (!cur) trk.rangeSpan = null;
          else if (trk.rangeSpan) trk.rangeSpan = [Math.min(trk.rangeSpan[0], cur[0]), Math.max(trk.rangeSpan[1], cur[1])];
        }
      }
      mindEdges();
      const sub = neededSubsteps();
      const subDt = baseDt / sub;
      if (sub > 1) model.opt.timestep = subDt;

      try {
        for (let s = 0; s < sub; s++) {
          d.xfrc_applied.fill(0);
          d.qfrc_applied.fill(0);
          effort = 0;
          if (scriptRuntime && !suppressScriptStep) scriptRuntime.applySubstepActuation();
          moveSurface(subDt);
          if (servoState) driveServo(servoState, subDt);

          if (pulseState && pulseState.ticksLeft > 0) {
            const b = pulseState.mjBody;
            const ptM: Vec3 = pulseState.localPointMm
              ? toWorldM(d, b, pulseState.localPointMm)
              : [d.xipos[b * 3]!, d.xipos[b * 3 + 1]!, d.xipos[b * 3 + 2]!];
            const { ticks, ticksLeft, easeTicks } = pulseState;
            const share = easeTicks ? Math.min(1, (ticks - ticksLeft + 1) / easeTicks, ticksLeft / easeTicks) : 1;
            const f = pulseState.forceN.map((v) => v * share) as Vec3;
            applyWrench(b, f, ptM);
            effort = Math.hypot(...f);
          }

          if (jointDriveState && jointDriveState.ticksLeft > 0) {
            urge(jointDriveState.jb, jointDriveState.force);
            effort = Math.abs(jointDriveState.force);
          }

          if (motorDriveState && motorDriveState.ticksLeft > 0) {
            const md = motorDriveState;
            const jb = md.jb;
            const q = d.qpos[jb.qposAdr] ?? 0;
            const qd = d.qvel[jb.dofAdr] ?? 0;
            const isHinge = jb.decl.kind === "hinge";
            const aheadQ = md.toStopWay ? q + md.toStopWay * md.speedSi * md.ticksLeft * baseDt : undefined;
            md.targetQ = motorTargetQ(jb, md.rawTargetQ, md.toStopWay, aheadQ);
            const stallErrTolNow = isHinge ? 4 * DEG_TO_RAD : 1.0 * MM;
            if (Math.abs(md.targetQ - q) > stallErrTolNow) md.startedOutsideTol = true;
            md.t += subDt;
            const rem = md.targetQ - md.cmdQ;
            const maxStep = softly(md.speedSi, md.t, Math.abs(rem)) * subDt;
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
            urge(jb, applied);
            effort = Math.abs(applied);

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

          if (carry) bringAlong(carry, subDt);
          if (steadied) steady(steadied);
          if (grabState) applyGrab(grabState, subDt);

          const prevTime = d.time;
          mj.mj_step2(model, d);
          if (scriptRuntime && !suppressScriptStep) captureActuatorEfforts();
          rubPins(subDt);
          const { most, hit } = pressedNow();
          if (scriptRuntime && !suppressScriptStep && s === sub - 1) scriptRuntime.captureSolvedContacts();
          if (most > peakContactForceN) peakContactForceN = most;
          if (hit > hitN) hitN = hit;
          if (effort > peakEffort) peakEffort = effort;
          for (const w of watches) countForce(w);
          mj.mj_step1(model, d);
          if (d.time < prevTime + subDt * 0.25) {
            resetCount++;
          }
          for (const trk of substepJointTracks) {
            const jv = readJointValue(trk.jb);
            if (jv < trk.min) trk.min = jv;
            if (jv > trk.max) trk.max = jv;
            // Clip and check stop integrity against the stop active AT THAT SUBSTEP so later script calls cannot credit overshoot or erase breaches.
            const r = effectiveJointRangeUser(trk.jb);
            const cv = r ? Math.max(r[0], Math.min(r[1], jv)) : jv;
            if (cv < trk.clampedMin) trk.clampedMin = cv;
            if (cv > trk.clampedMax) trk.clampedMax = cv;
            const b = stopBreachOf(trk.jb, jv, r);
            if (b && (!trk.breach || b.over > trk.breach.over)) trk.breach = b;
          }
        }
      } finally {
        if (sub > 1) model.opt.timestep = baseDt;
        if (scriptRuntime && !suppressScriptStep) scriptRuntime.endTick();
      }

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
      if (servoState && --servoState.ticksLeft <= 0) servoState = null;
      for (const w of watches) countWatch(w);
      if (speedTrack) {
        if (!speedTrack.gone()) speedTrack.peak = Math.max(speedTrack.peak, speedOf(speedTrack.mjBody));
        speedTrack.turned += turnedIn(speedTrack.mjBody);
      }
      restTicks = underway() || fastest() > REST.speed ? 0 : restTicks + 1;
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

  const initialWind: Vec3 = [model.opt.wind[0] ?? 0, model.opt.wind[1] ?? 0, model.opt.wind[2] ?? 0];
  let suppressScriptStep = false;
  const mjTrnJoint = mj.mjtTrn.mjTRN_JOINT.value;
  const mjTrnJointInParent = mj.mjtTrn.mjTRN_JOINTINPARENT.value;
  const mjTrnSite = mj.mjtTrn.mjTRN_SITE.value;
  const mjTrnBody = mj.mjtTrn.mjTRN_BODY.value;
  const mjJntBall = mj.mjtJoint.mjJNT_BALL.value;
  const mjJntHinge = mj.mjtJoint.mjJNT_HINGE.value;

  function captureActuatorEfforts() {
    if (!scriptRuntime || model.nu <= 0) return;
    const forces = d.actuator_force;
    const ctrls = d.ctrl;
    const trnTypes = model.actuator_trntype;
    const trnIds = model.actuator_trnid;
    const gears = model.actuator_gear;
    for (let i = 0; i < model.nu; i++) {
      const fRaw = forces[i] ?? 0;
      const cRaw = ctrls[i] ?? 0;
      if (Math.abs(cRaw) <= 1e-12 && Math.abs(fRaw) <= 1e-9) continue;
      const fAbs = Math.abs(fRaw);
      if (!Number.isFinite(fAbs)) continue;
      const trn = trnTypes[i];
      const go = i * 6;
      if (trn === mjTrnSite || trn === mjTrnBody) {
        const gLin = Math.hypot(gears[go] ?? 0, gears[go + 1] ?? 0, gears[go + 2] ?? 0);
        const gRot = Math.hypot(gears[go + 3] ?? 0, gears[go + 4] ?? 0, gears[go + 5] ?? 0);
        const fN = fAbs * (gLin > 0 ? gLin : gRot > 0 ? 0 : 1);
        const tNm = fAbs * gRot;
        scriptRuntime.recordActuatorEffort(fN, tNm);
      } else {
        const g = Math.abs(gears[go] ?? 1);
        const eff = fAbs * (g > 0 ? g : 1);
        let isRot = false;
        if (trn === mjTrnJoint || trn === mjTrnJointInParent) {
          const jIdx = trnIds[i * 2] ?? -1;
          const jt = jIdx >= 0 ? model.jnt_type[jIdx] : -1;
          isRot = jt === mjJntHinge || jt === mjJntBall;
        }
        if (isRot) scriptRuntime.recordActuatorEffort(0, eff);
        else scriptRuntime.recordActuatorEffort(eff, 0);
      }
    }
  }

  function setWind(to: Vec3) {
    const w = model.opt.wind;
    for (let k = 0; k < 3; k++) w[k] = to[k]!;
  }

  function hasNonZeroCtrl(): boolean {
    for (let k = 0; k < model.nu; k++) {
      if (Math.abs(d.ctrl[k] ?? 0) > 1e-12) return true;
    }
    return false;
  }

  const hiddenSolverBodies = new Set<string>([SURFACE_BOARD, SURFACE_RIM, WORLD_ROOM]);
  const bodyLabelToId = new Map<string, string>();
  for (const b of scene.bodies) bodyLabelToId.set(b.label.toLowerCase(), b.id);
  for (const p of scene.props) if (!bodyLabelToId.has(p.label.toLowerCase())) bodyLabelToId.set(p.label.toLowerCase(), p.id);

  const jointLabelToId = new Map<string, string>();
  for (const j of scene.joints) jointLabelToId.set(j.label.toLowerCase(), j.id);

  const siteByName = new Map<string, number>();
  for (let si = 0; si < model.nsite; si++) {
    const name = readMjName(model, model.name_siteadr[si] ?? -1);
    if (name) siteByName.set(name, si);
  }
  const sensorByName = new Map<string, { adr: number; dim: number }>();
  for (let si = 0; si < model.nsensor; si++) {
    const name = readMjName(model, model.name_sensoradr[si] ?? -1);
    if (name) sensorByName.set(name, { adr: model.sensor_adr[si]!, dim: model.sensor_dim[si]! });
  }
  const tendonByName = new Map<string, number>();
  for (let ti = 0; ti < model.ntendon; ti++) {
    const name = readMjName(model, model.name_tendonadr[ti] ?? -1);
    if (name) tendonByName.set(name, ti);
  }
  const actuatorByName = new Map<string, number>();
  for (let ai = 0; ai < model.nu; ai++) {
    const name = readMjName(model, model.name_actuatoradr[ai] ?? -1);
    if (name) actuatorByName.set(name, ai);
  }
  const eqByName = new Map<string, number>();
  for (let ei = 0; ei < model.neq; ei++) {
    const name = readMjName(model, model.name_eqadr[ei] ?? -1);
    if (name) eqByName.set(name, ei);
  }

  const qposSnap = scene.script ? new Float64Array(model.nq) : null;
  const qvelSnap = scene.script ? new Float64Array(model.nv) : null;

  function resolveScriptBody(name: string): { mjBody: number; id: string; label: string; fixed: boolean } | null {
    let id = name;
    let mjBody = idToMj.get(id);
    if (mjBody === undefined) {
      const byLabel = bodyLabelToId.get(name.toLowerCase());
      if (byLabel !== undefined) {
        id = byLabel;
        mjBody = idToMj.get(id);
      }
    }
    if (mjBody === undefined || hiddenSolverBodies.has(id)) return null;
    const bMeta = bodyMeta.get(id);
    const pMeta = propMeta.get(id);
    const label = bMeta?.label ?? pMeta?.label ?? id;
    const fixed = bMeta?.fixed ?? pMeta?.fixed ?? model.body_weldid[mjBody] === 0;
    return { mjBody, id, label, fixed };
  }

  function readScriptBody(mjBody: number, id: string, label: string): SimBodyData {
    const px = d.xipos[mjBody * 3]!;
    const py = d.xipos[mjBody * 3 + 1]!;
    const pz = d.xipos[mjBody * 3 + 2]!;
    const pos: Vec3 = [px, py, pz];
    const quat = bodyQuat(d, mjBody);
    const { v: vel, omega: angvel } = pointAndAngularVelocity(mjBody, pos);
    const ri = mjBody * 9;
    const r00 = d.xmat[ri]!;
    const r01 = d.xmat[ri + 1]!;
    const r02 = d.xmat[ri + 2]!;
    const r10 = d.xmat[ri + 3]!;
    const r11 = d.xmat[ri + 4]!;
    const r12 = d.xmat[ri + 5]!;
    const r20 = d.xmat[ri + 6]!;
    const r21 = d.xmat[ri + 7]!;
    const r22 = d.xmat[ri + 8]!;
    return {
      id,
      label,
      pos,
      quat,
      vel,
      angvel,
      forward: [r00, r10, r20],
      right: [r01, r11, r21],
      up: [r02, r12, r22],
      mass: model.body_mass[mjBody] ?? 0,
      grabbed: grabState?.bodyId === id,
    };
  }

  function resolveScriptJoint(name: string): { id: string; kind: "hinge" | "slide" | "ball"; dofAdr: number; qposAdr: number } | null {
    const jb = jointById.get(name) ?? jointById.get(jointLabelToId.get(name.toLowerCase()) ?? "");
    if (jb) {
      return { id: jb.decl.id, kind: jb.decl.kind, dofAdr: jb.dofAdr, qposAdr: jb.qposAdr };
    }
    const ji = mjJointByName.get(name);
    if (ji === undefined) return null;
    const jt = model.jnt_type[ji];
    if (jt === mjFreeType) return null;
    const kind: "hinge" | "slide" | "ball" = jt === 2 ? "slide" : jt === 1 ? "ball" : "hinge";
    return { id: name, kind, dofAdr: model.jnt_dofadr[ji]!, qposAdr: model.jnt_qposadr[ji]! };
  }

  /** Where the pose the part was last put in has each loose body begin, by its id. */
  let startMoves = new Map<string, number[]>();

  const builtStops = { limited: model.jnt_limited.slice(), range: model.jnt_range.slice() };
  /** The stops sim.js asks for, rad or m, and whether each is in. */
  const stopsAsked = new Map<number, { min: number; max: number; minIn: boolean; maxIn: boolean }>();

  /** Past a stop by less than this, rad and m, a joint is at it: a script finds its stops from where the joint rests, and rounds. */
  const AT_STOP = { hinge: 0.5 * DEG_TO_RAD, slide: 0.2 * MM };

  /** A stop holds and never pushes: one asked for past where the joint stands clicks in when the joint gets there, as a latch does, and one it is at holds it where it stands. */
  function clickStops(): boolean {
    let clicked = false;
    for (const [ji, asked] of stopsAsked) {
      const q = d.qpos[model.jnt_qposadr[ji]!]!;
      const near = model.jnt_type[ji] === 2 ? AT_STOP.slide : AT_STOP.hinge;
      if (!asked.minIn && asked.min <= q + near) {
        model.jnt_range[ji * 2] = Math.min(asked.min, q);
        asked.minIn = clicked = true;
      }
      if (!asked.maxIn && asked.max >= q - near) {
        model.jnt_range[ji * 2 + 1] = Math.max(asked.max, q);
        asked.maxIn = clicked = true;
      }
    }
    return clicked;
  }

  const scriptRuntime: ScriptRuntime | null = scene.script
    ? createScriptRuntime(
        scene.script.source,
        qjs!,
        {
          dt: baseDt,
          defaultGravity: [...scene.gravity],
          defaultWind: [...initialWind],
          time: () => d.time,
          grabbedBodyId: () => grabState?.bodyId ?? null,
          resolveBody: resolveScriptBody,
          readBody: readScriptBody,
          bodyComM: (mjBody) => [d.xipos[mjBody * 3]!, d.xipos[mjBody * 3 + 1]!, d.xipos[mjBody * 3 + 2]!],
          rotateByBody: (mjBody, v) => rotateByBody(d, mjBody, v),
          readSite(name: string): SimSiteView | null {
            let idx = siteByName.get(name);
            if (idx === undefined) {
              const looked = mj.mj_name2id(model, mj.mjtObj.mjOBJ_SITE.value, name);
              if (looked >= 0) {
                idx = looked;
                siteByName.set(name, looked);
              }
            }
            if (idx === undefined) return null;
            const po = idx * 3;
            const mo = idx * 9;
            return {
              name,
              pos: [d.site_xpos[po]!, d.site_xpos[po + 1]!, d.site_xpos[po + 2]!],
              mat: [
                d.site_xmat[mo]!,
                d.site_xmat[mo + 1]!,
                d.site_xmat[mo + 2]!,
                d.site_xmat[mo + 3]!,
                d.site_xmat[mo + 4]!,
                d.site_xmat[mo + 5]!,
                d.site_xmat[mo + 6]!,
                d.site_xmat[mo + 7]!,
                d.site_xmat[mo + 8]!,
              ],
            };
          },
          resolveJoint: resolveScriptJoint,
          readJoint(name: string): SimJointView | null {
            const j = resolveScriptJoint(name);
            if (!j) return null;
            const q = d.qpos[j.qposAdr] ?? 0;
            const qd = d.qvel[j.dofAdr] ?? 0;
            return { id: j.id, kind: j.kind, q, qd, qDeg: j.kind === "hinge" ? q * RAD_TO_DEG : 0 };
          },
          readSensor(name: string): number | number[] | null {
            const s = sensorByName.get(name);
            if (!s) return null;
            if (s.dim === 1) return d.sensordata[s.adr] ?? 0;
            const out = new Array<number>(s.dim);
            for (let k = 0; k < s.dim; k++) out[k] = d.sensordata[s.adr + k] ?? 0;
            return out;
          },
          readTendon(name: string): SimTendonView | null {
            let idx = tendonByName.get(name);
            if (idx === undefined) {
              const looked = mj.mj_name2id(model, mj.mjtObj.mjOBJ_TENDON.value, name);
              if (looked >= 0) {
                idx = looked;
                tendonByName.set(name, looked);
              }
            }
            if (idx === undefined) return null;
            return { name, length: d.ten_length[idx] ?? 0, vel: d.ten_velocity[idx] ?? 0 };
          },
          setCtrl(actuatorName: string, value: number): boolean {
            let idx = actuatorByName.get(actuatorName);
            if (idx === undefined) {
              const looked = mj.mj_name2id(model, mj.mjtObj.mjOBJ_ACTUATOR.value, actuatorName);
              if (looked >= 0) {
                idx = looked;
                actuatorByName.set(actuatorName, looked);
              }
            }
            if (idx === undefined) return false;
            d.ctrl[idx] = value;
            return true;
          },
          setEqActive(eqName: string, active: boolean): boolean {
            let idx = eqByName.get(eqName);
            if (idx === undefined) {
              const looked = mj.mj_name2id(model, mj.mjtObj.mjOBJ_EQUALITY.value, eqName);
              if (looked >= 0) {
                idx = looked;
                eqByName.set(eqName, looked);
              }
            }
            if (idx === undefined) return false;
            d.eq_active[idx] = active ? 1 : 0;
            return true;
          },
          setJointRange(jointName: string, min: number, max: number): boolean {
            const j = resolveScriptJoint(jointName);
            if (!j || j.kind === "ball" || !(min <= max) || min === Infinity || max === -Infinity) return false;
            const ji = model.dof_jntid[j.dofAdr]!;
            if (!model.jnt_limited[ji]) {
              model.jnt_limited[ji] = 1;
              model.jnt_range.set([-Infinity, Infinity], ji * 2);
            }
            const was = stopsAsked.get(ji);
            stopsAsked.set(ji, { min, max, minIn: was?.min === min && was.minIn, maxIn: was?.max === max && was.maxIn });
            return true;
          },
          setGravity,
          setWind,
          restoreEnvironment() {
            setGravity([...scene.gravity]);
            setWind([...initialWind]);
          },
          applyBufferedWrenches(wrenches: readonly BufferedBodyWrench[], jointTorques: readonly BufferedJointTorque[]) {
            const xfrc = d.xfrc_applied;
            for (const w of wrenches) {
              const o = w.mjBody * 6;
              xfrc[o] = (xfrc[o] ?? 0) + w.forceN[0];
              xfrc[o + 1] = (xfrc[o + 1] ?? 0) + w.forceN[1];
              xfrc[o + 2] = (xfrc[o + 2] ?? 0) + w.forceN[2];
              xfrc[o + 3] = (xfrc[o + 3] ?? 0) + w.torqueNm[0];
              xfrc[o + 4] = (xfrc[o + 4] ?? 0) + w.torqueNm[1];
              xfrc[o + 5] = (xfrc[o + 5] ?? 0) + w.torqueNm[2];
            }
            const qfrc = d.qfrc_applied;
            for (const jt of jointTorques) {
              qfrc[jt.dofAdr] = (qfrc[jt.dofAdr] ?? 0) + jt.effort;
            }
          },
          snapshotSolvedContacts() {
            const list: Array<{ bodyA: string; bodyB: string; forceN: number; pos: Vec3; normal: Vec3 }> = [];
            forEachContact((c, idx) => {
              const b1 = model.geom_bodyid[c.geom1]!;
              const b2 = model.geom_bodyid[c.geom2]!;
              mj.mj_contactForce(model, d, idx, force6Buf);
              const forceN = Math.abs(force6Buf.GetView()[0]!);
              const bodyA = b1 === 0 ? WORLD_FLOOR : (mjToId.get(b1) ?? `body_${b1}`);
              const bodyB = b2 === 0 ? WORLD_FLOOR : (mjToId.get(b2) ?? `body_${b2}`);
              list.push({
                bodyA,
                bodyB,
                forceN,
                pos: [c.pos[0] ?? 0, c.pos[1] ?? 0, c.pos[2] ?? 0],
                normal: [c.frame[0] ?? 0, c.frame[1] ?? 0, c.frame[2] ?? 0],
              });
            });
            return list;
          },
          snapshotQState() {
            const qp = d.qpos;
            const qv = d.qvel;
            for (let i = 0; i < qposSnap!.length; i++) qposSnap![i] = qp[i]!;
            for (let i = 0; i < qvelSnap!.length; i++) qvelSnap![i] = qv[i]!;
          },
          didQStateChange() {
            for (let i = 0; i < qposSnap!.length; i++) if (d.qpos[i] !== qposSnap![i]) return true;
            for (let i = 0; i < qvelSnap!.length; i++) if (d.qvel[i] !== qvelSnap![i]) return true;
            return false;
          },
        },
        scriptOpts,
      )
    : null;

  function resetInternal(settleMs: number, poseId: string | null | undefined, skipScriptInit: boolean): PhysicsSnapshot {
    grabState = null;
    letGo();
    acting = steadied = null;
    followed = null;
    settleSurface();
    setWind([...initialWind]);
    lastMotorStalled = false;
    peakContactForceN = 0;
    peakEffort = 0;
    hitN = 0;
    touched.clear();
    restTicks = 0;
    resetCount = 0;
    model.opt.timestep = baseDt;
    const resolved = poseId === undefined ? resolvePose(activePoseId) : resolvePose(poseId);
    activePoseId = resolved.found ? resolved.id : "cad";
    for (const { dofAdr } of pins) model.dof_frictionloss[dofAdr] = 0;
    model.jnt_limited.set(builtStops.limited);
    model.jnt_range.set(builtStops.range);
    stopsAsked.clear();
    mj.mj_resetData(model, d);
    applySpawnPoseToQpos(resolved.pose);
    mj.mj_step1(model, d);
    if (mindEdges()) mj.mj_step1(model, d);
    startMoves = new Map(scene.bodies.filter((b) => !b.fixed && idToMj.has(b.id)).map((b) => [b.id, moveOf(b)]));
    squeezed = squeezedNow();
    if (settleMs > 0) {
      const prevSuppress = suppressScriptStep;
      suppressScriptStep = true;
      try {
        step(Math.round(settleMs / (baseDt * 1000)));
      } finally {
        suppressScriptStep = prevSuppress;
      }
    }
    hitN = 0;
    watches = readoutsFor(scene, null).flatMap(watch);
    if (!skipScriptInit && scriptRuntime) {
      scriptRuntime.resetAndInit();
      if ([clickStops(), scriptRuntime.consumeEqDirty()].some(Boolean)) mj.mj_step1(model, d);
    }
    return snapshot();
  }

  function reset(settleMs = 0, poseId?: string | null): PhysicsSnapshot {
    return resetInternal(settleMs, poseId, false);
  }

  const rests = new Map<string, Rest | null>();
  const settledCache = new Map<string, Settled>();

  const asItLies = (): Rest => ({ qpos: d.qpos.slice(), warm: d.qacc_warmstart.slice(), dry: pins.map(({ dofAdr }) => model.dof_frictionloss[dofAdr]!) });

  function lie({ qpos, warm, dry }: Rest) {
    d.qpos.set(qpos);
    d.qvel.fill(0);
    d.qacc_warmstart.set(warm);
    pins.forEach(({ dofAdr }, i) => (model.dof_frictionloss[dofAdr] = dry[i]!));
    mj.mj_step1(model, d);
    if (mindEdges()) mj.mj_step1(model, d);
  }

  const captureSettled = (): Settled => ({
    qpos: d.qpos.slice(),
    qvel: d.qvel.slice(),
    warm: d.qacc_warmstart.slice(),
    dry: pins.map(({ dofAdr }) => model.dof_frictionloss[dofAdr]!),
    conaffinity: looseGeoms.map((g) => model.geom_conaffinity[g]!),
    edged,
    time: d.time,
    restTicks,
    touchedAges: [...touched.entries()].map(([pair, tick]) => [pair, tickCount - tick]),
  });

  function applySettled(s: Settled) {
    d.qpos.set(s.qpos);
    d.qvel.set(s.qvel);
    d.qacc_warmstart.set(s.warm);
    d.time = s.time;
    pins.forEach(({ dofAdr }, i) => (model.dof_frictionloss[dofAdr] = s.dry[i]!));
    looseGeoms.forEach((g, i) => (model.geom_conaffinity[g] = s.conaffinity[i]!));
    edged = s.edged;
    restTicks = s.restTicks;
    touched.clear();
    for (const [pair, age] of s.touchedAges) touched.set(pair, tickCount - age);
    mj.mj_step1(model, d);
  }

  /** The axis of each body that pointed up where it was put to start, before anything settled. */
  const startUp = new Map<number, Vec3>();
  /** Over on its side, from how it was made to stand and from how it was put there alike: what starts on its back and stays so has not gone over, nor has what rights itself. */
  const wentOver = (mjBody: number) => Math.min(tiltDegOf(d, mjBody, madeUp(mjBody)), tiltDegOf(d, mjBody, startUp.get(mjBody))) > 45;

  /** Resets to `poseId` and runs exact pure-physics settling for `settleMs`, caching clean snapshots for unscripted scenes so repeated runs start byte-for-byte identically. */
  function settleStart(poseId: string, settleMs: number): { diverged: boolean; initPens: InitialPenetration[] } {
    reset(0, poseId);
    for (const mjBody of idToMj.values()) startUp.set(mjBody, rotateVecByQuatConj(bodyQuat(d, mjBody), [0, 0, 1]));
    const id = activePoseId;
    const initPens = posePenetrations[id] ?? detectInitialPenetrations();
    const settleTicks = settleMs > 0 ? ticksOf(settleMs) : 0;
    if (settleTicks <= 0) return { diverged: false, initPens };
    // Bypass cached physics snapshots when a script is active so script state advances identically on every trial.
    if (scriptRuntime) {
      step(settleTicks);
      hitN = 0;
      const diverged = resetCount > 0 || hasNonFiniteState() || peakContactForceN > 1e6;
      return { diverged, initPens };
    }
    const key = `${id}:${settleTicks}`;
    const cached = settledCache.get(key);
    if (cached) {
      applySettled(cached);
      return { diverged: false, initPens };
    }
    step(settleTicks);
    hitN = 0;
    const diverged = resetCount > 0 || hasNonFiniteState() || peakContactForceN > 1e6;
    if (!diverged) settledCache.set(key, captureSettled());
    return { diverged, initPens };
  }

  function rest(poseId?: string | null): PhysicsSnapshot {
    if (poseId !== undefined) startPoseId = resolvePose(poseId).id;
    const seen = seenAt();
    const now = restIn(startPoseId);
    return { ...now, placed: elsewhere(seen) };
  }

  /** Where all of it is, as it is seen. */
  const seenAt = () => [...idToMj.keys()].map((id) => frameNow(id));
  /** Whether any of it has been put anywhere else than it was `seen` at. */
  const elsewhere = (seen: readonly number[][]) => seenAt().some((m, i) => m.some((v, k) => Math.abs(v - seen[i]![k]!) > (k % 4 === 3 ? 0.5 : 0.01)));

  function restIn(poseId: string): PhysicsSnapshot {
    reset(0, poseId);
    if (scriptRuntime) return snapshot();
    const id = activePoseId;
    const lies = () => restTicks * baseDt * 1000 > REST.ms;
    if (!rests.has(id)) {
      const from = d.xipos.slice();
      const far = () => Math.max(...from.map((v: number, k: number) => Math.abs(d.xipos[k]! - v))) / MM;
      for (let ms = 0; ms < SETTLES.ms && !lies() && far() < SETTLES.mm; ms += 50) {
        if (ms > SETTLES.rocks && restTicks === 0) for (let k = 0; k < model.nv; k++) d.qvel[k]! *= 1 - SETTLES.loses;
        step(ticksOf(50));
      }
      rests.set(id, lies() && far() < SETTLES.mm && !hasNonFiniteState() && !resetCount ? asItLies() : null);
      reset(0, id);
    }
    const at = rests.get(id);
    if (at) {
      lie(at);
      restTicks = ticksOf(REST.ms) + 1;
      watches = readoutsFor(scene, null).flatMap(watch);
    }
    return snapshot();
  }

  // Independently validate CAD rest pose AND every declared spawn pose for frame-0 overlaps.
  const posePenetrations: Record<string, InitialPenetration[]> = {};
  let marks: Array<{ trial: string; mjBody: number; localMm: Vec3 }> = [];
  resetInternal(0, "cad", true);
  posePenetrations.cad = detectInitialPenetrations();
  marks = [...scene.trials.flatMap(markOf), ...dragMark()];
  for (const sp of scene.spawnPoses) {
    resetInternal(0, sp.id, true);
    posePenetrations[sp.id] = detectInitialPenetrations();
  }
  resetInternal(0, defaultPoseId, false);
  const initialPenetrations = posePenetrations[activePoseId] ?? posePenetrations.cad ?? [];

  function comMm(mjBody: number): Vec3 {
    return [d.xipos[mjBody * 3]! * 1000, d.xipos[mjBody * 3 + 1]! * 1000, d.xipos[mjBody * 3 + 2]! * 1000];
  }

  /** How fast the middle of a body goes over the surface, m/s. */
  function speedOf(mjBody: number): number {
    return Math.hypot(...pointAndAngularVelocity(mjBody, [d.xipos[mjBody * 3]!, d.xipos[mjBody * 3 + 1]!, d.xipos[mjBody * 3 + 2]!]).v);
  }

  function setGravity(to: Vec3) {
    gravity = to;
    const pull = model.opt.gravity;
    for (let k = 0; k < 3; k++) pull[k] = to[k]!;
  }

  /** The surface level and still again. Its board, its rim and the room go back to where they were with the rest of the reset. */
  function settleSurface() {
    surface = null;
    leaned = null;
    setGravity([...scene.gravity]);
    model.geom_contype[floorGeom] = MEETS.floor;
    // Where they are parked is where something that has fallen off a shelf comes by.
    for (const g of [tableGeom, rimGeom!, boardGeom!]) model.geom_contype[g] = 0;
  }

  /** The flat things there are now: what the part stands on, or the board it stands on and the table under that. */
  function flatsNow(): Flat[] {
    if (!surface) return topFlat(MEETS.floor, null);
    const { board: b } = surface;
    const [along, across] = [b.half[0] * MM, b.half[1] * MM];
    const board: Flat[] = b.drawn ? [{ plane: MEETS.floor, slab: MEETS.board, at: inMetres(b.at), u: b.dir, v: [-b.dir[1], b.dir[0], 0], n: [0, 0, 1], edges: [-along, along, -across, across] }] : [];
    return [...board, ...topFlat(MEETS.table, fromRoom())];
  }

  /** Has each shape mind what it is over: of a flat thing with edges the plane while all of it is inside them, and else the slab. Says whether any changed. */
  function mindEdges(): boolean {
    const flats = flatsNow();
    if (!flats.length && !edged) return false;
    const [mind, pos, mat, box, round] = [model.geom_conaffinity, d.geom_xpos, d.geom_xmat, model.geom_aabb, model.geom_rbound];
    let changed = false;
    for (const g of looseGeoms) {
      let bits: number = MEETS.things | MEETS.floor | MEETS.table;
      for (const { plane, slab, at, u, v, n, edges } of flats) {
        const [x, y, z] = [pos[g * 3]! - at[0], pos[g * 3 + 1]! - at[1], pos[g * 3 + 2]! - at[2]];
        const r = round[g]! + EDGE_M;
        let [a, b] = [x * u[0] + y * u[1] + z * u[2], x * v[0] + y * v[1] + z * v[2]];
        let within = a - r > edges[0] && a + r < edges[1] && b - r > edges[2] && b + r < edges[3];
        if (!within) {
          // Its ball sticks out, and its box may not.
          let [ea, eb] = [EDGE_M, EDGE_M];
          for (let k = 0; k < 3; k++) {
            const [ax, ay, az] = [mat[g * 9 + k]!, mat[g * 9 + 3 + k]!, mat[g * 9 + 6 + k]!];
            const [ku, kv] = [ax * u[0] + ay * u[1] + az * u[2], ax * v[0] + ay * v[1] + az * v[2]];
            a += ku * box[g * 6 + k]!;
            b += kv * box[g * 6 + k]!;
            ea += Math.abs(ku) * box[g * 6 + 3 + k]!;
            eb += Math.abs(kv) * box[g * 6 + 3 + k]!;
          }
          within = a - ea > edges[0] && a + ea < edges[1] && b - eb > edges[2] && b + eb < edges[3];
        }
        // What has fallen past it and gone under is not pushed up through it. A thin foot pressed into the plane is under it as well, and stays with it.
        if (!within || (mind[g]! & slab && x * n[0] + y * n[1] + z * n[2] < 0)) bits += slab - plane;
      }
      if (mind[g] !== bits) {
        mind[g] = bits;
        changed = true;
      }
    }
    edged = flats.length > 0;
    return changed;
  }

  function putMocap(at: number, posMm: Vec3, quat: readonly number[]) {
    for (let k = 0; k < 3; k++) d.mocap_pos[at * 3 + k] = posMm[k]! * MM;
    for (let k = 0; k < 4; k++) d.mocap_quat[at * 4 + k] = quat[k]!;
  }

  /** The box round `ids` as they stand now, mm. */
  function boxRound(ids: Iterable<string>): number[] {
    const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    for (const id of ids) {
      const mjBody = idToMj.get(id);
      if (mjBody === undefined) continue;
      const b = computeBodyLocalBoundsMm(model, mjBody);
      for (const x of [b.minX, b.maxX]) for (const y of [b.minY, b.maxY]) for (const z of [b.minZ, b.maxZ]) worldMm(mjBody, [x, y, z]).forEach((v, k) => ((box[k] = Math.min(box[k]!, v)), (box[k + 3] = Math.max(box[k + 3]!, v))));
    }
    return box;
  }

  /** The board that comes under all there is. */
  function boardFor(dir: Vec3, leans: boolean): Board {
    return boardUnder(boxRound([...bodyMeta.keys(), ...propMeta.keys()]), scene.floorZ, dir, leans);
  }

  /** The surface as a tilt or a shake takes it up: a board under all that stands on it, with the solver's rim at its foot where it leans; or `base` itself, where what is tilted is fixed. */
  function raiseSurface(dir: Vec3, leans: boolean, degPerS: number, base: CompiledBody | null) {
    const board = base ? baseOf(boxRound([base.id]), dir) : boardFor(dir, leans);
    surface = { board, leanDeg: 0, goalDeg: 0, degPerS, t: 0, shake: null };
    // A fixed base tilts directly with nothing under it but the table, which does not lean.
    model.geom_contype[floorGeom] = board.drawn ? MEETS.floor : 0;
    model.geom_contype[tableGeom] = MEETS.table;
    model.geom_contype[boardGeom!] = board.drawn ? MEETS.board : 0;
    model.geom_contype[rimGeom!] = board.lip ? MEETS.things : 0;
    if (!board.drawn) return;
    const about = axisAngleToQuat([0, 0, 1], Math.atan2(dir[1], dir[0]));
    const size = model.geom_size;
    const [along, across, thick] = [board.half[0], board.half[1], board.thick / 2].map((mm) => mm * MM) as Vec3;
    size.set([along, across, thick], boardGeom! * 3);
    putMocap(boardMocap, [board.at[0], board.at[1], board.at[2] - board.thick / 2], about);
    if (!board.lip) return;
    const out = board.half[0] - board.lip.thick + 5;
    size[rimGeom! * 3 + 1] = across;
    putMocap(rimMocap, [board.at[0] + dir[0] * out, board.at[1] + dir[1] * out, scene.floorZ + board.lip.high - RIM_HALF * 1000], about);
  }

  function moveSurface(dt: number) {
    if (!surface) return;
    const s = surface;
    // Steadily, off softly and slower as it comes near, so what stands on it is not jolted.
    const left = s.goalDeg - s.leanDeg;
    s.t = left ? s.t + dt : 0;
    const most = softly(s.degPerS, s.t, Infinity) * dt;
    s.leanDeg += Math.abs(left) < 0.01 ? left : Math.max(-most, Math.min(most, left * 6 * dt));
    if (s.shake && (s.shake.t += dt) >= s.shake.lasts) s.shake = null;
    setGravity(pullOn(scene.gravity, s.board.dir, s.leanDeg, s.shake?.dir ?? [0, 0, 0], s.shake ? shakePull(s.shake.t, s.shake.mm, s.shake.hz, s.shake.lasts) : 0));
    // The room, as it is seen from the surface.
    putMocap(roomMocap, movedPoint(fromRoom(), [0, 0, 0]), axisAngleToQuat([s.board.dir[1], -s.board.dir[0], 0], s.leanDeg * DEG_TO_RAD));
  }

  function driveServo(s: ActiveServo, dt: number) {
    s.t += dt;
    if (s.kind === "slide") {
      const b = s.mjBody;
      const ptM: Vec3 = s.localPointMm ? toWorldM(d, b, s.localPointMm) : [d.xipos[b * 3]!, d.xipos[b * 3 + 1]!, d.xipos[b * 3 + 2]!];
      const speed = s.asked < s.goal ? softly(s.speed, s.t, s.goal - s.asked) : 0;
      s.asked = Math.min(s.goal, s.asked + speed * dt);
      const gone = dot3([ptM[0] - s.startM[0], ptM[1] - s.startM[1], ptM[2] - s.startM[2]], s.dir);
      if (s.asked >= s.goal && gone > s.goal - 0.0003 && s.ticksLeft <= ticksOf(LATE_MS)) {
        servoState = null;
        return;
      }
      const m = model.body_subtreemass[b] ?? 0.01;
      // It comes to push with what the thing's friction takes, or it would stay that much behind.
      s.leans = Math.max(0, Math.min(s.cap, s.leans + m * 3600 * (s.asked - gone) * dt * 6));
      // A slide servo only pushes forward and never pulls back.
      const f = Math.max(0, Math.min(s.cap, s.leans + m * (3600 * (s.asked - gone) + 110 * (speed - dot3(pointAndAngularVelocity(b, ptM).v, s.dir)))));
      applyWrench(b, [s.dir[0] * f, s.dir[1] * f, s.dir[2] * f], ptM);
      if (s.facing) holdFacing(b, s.facing, f * PALM_M);
      s.felt += (f - s.felt) * Math.min(1, dt / 0.05);
      effort = s.felt;
      return;
    }
    const speed = s.speed * Math.min(1, s.t / 0.2);
    const stiff = Math.min(80, 0.2 / dt);
    if (s.joint) {
      const jb = s.joint;
      const { inertia, damping } = effectiveJointInertia(jb);
      const tau = Math.max(-s.cap, Math.min(s.cap, inertia * stiff * (speed - (d.qvel[jb.dofAdr] ?? 0)) + damping * speed + Math.sign(speed) * dryIn(jb)));
      urge(jb, tau);
      effort = Math.abs(tau);
      return;
    }
    const about = worldToInertialFrame(d, s.mjBody, s.dir);
    const inertia = about.reduce((sum, v, k) => sum + v * v * (model.body_inertia[s.mjBody * 3 + k] ?? 0), 0);
    const now = dot3(pointAndAngularVelocity(s.mjBody, [d.xipos[s.mjBody * 3]!, d.xipos[s.mjBody * 3 + 1]!, d.xipos[s.mjBody * 3 + 2]!]).omega, s.dir);
    const tau = Math.max(-s.cap, Math.min(s.cap, inertia * stiff * (speed - now)));
    addBodyTorque(s.mjBody, [s.dir[0] * tau, s.dir[1] * tau, s.dir[2] * tau]);
    effort = Math.abs(tau);
  }

  /** Which way the side of a body that is nearest to level faces. */
  function facingOf(mjBody: number): ActiveServo["facing"] {
    const [local] = ([[1, 0, 0], [0, 1, 0]] as Vec3[]).map((local) => ({ local, up: Math.abs(rotateByBody(d, mjBody, local)[2]) })).sort((a, b) => a.up - b.up);
    return { local: local!.local, was: rotateByBody(d, mjBody, local!.local) };
  }

  /** Keeps a body from being turned on the level, by no more than `most` N·m. */
  function holdFacing(mjBody: number, { local, was }: NonNullable<ActiveServo["facing"]>, most: number) {
    const now = rotateByBody(d, mjBody, local);
    const off = Math.atan2(was[0] * now[1] - was[1] * now[0], was[0] * now[0] + was[1] * now[1]);
    const about = worldToInertialFrame(d, mjBody, [0, 0, 1]);
    const inertia = about.reduce((sum, v, k) => sum + v * v * (model.body_inertia[mjBody * 3 + k] ?? 0), 0);
    const turning = pointAndAngularVelocity(mjBody, [d.xipos[mjBody * 3]!, d.xipos[mjBody * 3 + 1]!, d.xipos[mjBody * 3 + 2]!]).omega[2];
    addBodyTorque(mjBody, [0, 0, Math.max(-most, Math.min(most, -inertia * (3600 * off + 110 * turning)))]);
  }

  /** Where something going along `along` through `throughMm` first meets the body, coming from outside it; null where it misses. */
  function meets(mjBody: number, throughMm: Vec3, along: Vec3): Vec3 | null {
    const far = 1;
    // A ray passes through what is fixed unless it is asked not to, and here through all of the room.
    const fixed = model.body_weldid[mjBody] === 0;
    let from = throughMm.map((v, k) => v * MM - along[k]! * far) as Vec3;
    for (let tries = 0; tries < 16; tries++) {
      const dist = mj.mj_ray(model, d, from, along, [1, 0, 1, 1, 1, 1], fixed, -1, rayGeom, null);
      if (dist < 0) return null;
      from = from.map((v, k) => v + along[k]! * dist) as Vec3;
      if (model.geom_bodyid[rayGeom.GetView()[0]!] === mjBody) return from.map((v) => v * 1000) as Vec3;
      from = from.map((v, k) => v + along[k]! * 2e-5) as Vec3;
    }
    return null;
  }

  /** Where the skin of `mjBody` is that one who comes `along` for `atMm`, a place on the side of the box round it, meets first: there or beside it, where less far in. */
  function nearest(mjBody: number, atMm: Vec3, along: Vec3): Vec3 | null {
    const across = norm3(cross3(along, Math.abs(along[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0]))!;
    const up = cross3(across, along);
    let best: { at: Vec3; cost: number } | null = null;
    for (let i = -BESIDE.steps; i <= BESIDE.steps; i++)
      for (let j = -BESIDE.steps; j <= BESIDE.steps; j++) {
        const at = meets(mjBody, atMm.map((v, k) => v + BESIDE.each * (i * across[k]! + j * up[k]!)) as Vec3, along);
        if (!at) continue;
        const cost = dot3([at[0] - atMm[0], at[1] - atMm[1], at[2] - atMm[2]], along) + BESIDE.each * Math.hypot(i, j);
        if (!best || cost < best.cost - 1e-6) best = { at, cost };
      }
    return best?.at ?? null;
  }

  /** Which way each action goes where the trial does not say. */
  function dirOf(tr: DeclaredTrial): Vec3 {
    return tr.dir ?? (tr.action === "press" ? [0, 0, -1] : ["pull", "lift", "drop", "spin"].includes(tr.action) ? [0, 0, 1] : [1, 0, 0]);
  }

  /** Whether what a joint guides is slid or spun along its axis (1) or back against it (-1), by the way the trial says. */
  function alongJoint(tr: DeclaredTrial, joint: JointBinding): 1 | -1 {
    return tr.dir && dot3(jointWorldFrameMm(joint).axis, tr.dir) < 0 ? -1 : 1;
  }

  /** Which way the surface goes down, or is shaken along: `dir`, level. */
  function levelDir(tr: DeclaredTrial): Vec3 {
    return norm3([dirOf(tr)[0], dirOf(tr)[1], 0]) ?? [1, 0, 0];
  }

  /** Where the edge of a board that goes up is held, on the side it is seen from; nearest to `by`, a point of the surface, where that is given. */
  function edgeOf(b: Board, by: Vec3 | null): Vec3 {
    const most = b.half[1] - FROM_CORNER_MM;
    const aside = by ? Math.max(-most, Math.min(most, (by[1] - b.at[1]) * b.dir[0] - (by[0] - b.at[0]) * b.dir[1])) : b.half[1] * (b.dir[0] + b.dir[1] >= 0 ? -0.55 : 0.55);
    return [b.at[0] - b.dir[0] * b.half[0] - b.dir[1] * aside, b.at[1] - b.dir[1] * b.half[0] + b.dir[0] * aside, b.at[2] - b.thick / 2];
  }

  /** What `tr` moves along its joint, how far that has come and where it is to go, in degrees or mm; null where it moves none. */
  function alongIts(tr: DeclaredTrial, bound: BoundTrial): { jb: JointBinding; from: number; to: number; toStopWay?: 1 | -1 } | null {
    const jb = bound.joint;
    if (!jb || jb.decl.kind === "ball" || !["press", "turn", "drive", "spin", "slide", "pull"].includes(tr.action)) return null;
    const { value } = amountOf(tr);
    const from = readJointValue(jb);
    const hinge = jb.decl.kind === "hinge";
    if (tr.action === "drive") return { jb, from, to: value };
    if (tr.action === "slide") return { jb, from, to: from + value * alongJoint(tr, jb) };
    if (tr.action === "spin") return { jb, from, to: from + (alongJoint(tr, jb) * value * tr.durationMs) / 1000 };
    // Given how hard and not how far: as far as it goes that way, following any runtime w.setJointRange stop.
    const rawWay = tr.action === "pull" ? Math.sign(pullOnJoint(tr, bound)) : Math.sign(value) || 1;
    if (rawWay === 0) return { jb, from, to: from };
    const way: 1 | -1 = rawWay > 0 ? 1 : -1;
    const fallback = from + way * ((hinge ? TURNS_DEG_PER_S : carrySpeed(0)) * Math.max(tr.durationMs, PULL_MS)) / 1000;
    return { jb, from, to: fallback, toStopWay: way };
  }

  /** How hard a pull of 1 N at where it is taken comes to on the joint of what is pulled, N or N·m, one way (+) or the other. */
  function pullOnJoint(tr: DeclaredTrial, bound: BoundTrial): number {
    const { originMm, axis } = jointWorldFrameMm(bound.joint!);
    const dir = norm3(dirOf(tr))!;
    if (bound.joint!.decl.kind === "slide") return dot3(axis, dir);
    const at = saidAt(tr, bound);
    const p = at ? worldMm(at.mjBody, at.localMm) : takenBy(bound);
    return dot3(cross3([p[0] - originMm[0], p[1] - originMm[1], p[2] - originMm[2]], dir), axis) * MM;
  }

  /** Default point on a hinged body where a lever/handle is pulled. */
  function takenBy(bound: BoundTrial): Vec3 {
    const handle = bodyMeta.get(bound.id!)?.handle;
    return handle ? worldMm(bound.mj!, ofBody(bound.id!, handle)) : comMm(bound.mj!);
  }

  /** The point the program says an action is done at, and the thing that is of. */
  function saidAt(tr: DeclaredTrial, bound: BoundTrial): { of: string; mjBody: number; localMm: Vec3 } | null {
    const at = Array.isArray(tr.at) ? tr.at : null;
    const of = tr.atOf || bound.id;
    const mjBody = of ? idToMj.get(of) : undefined;
    return at && of && mjBody !== undefined ? { of, mjBody, localMm: ofBody(of, at) } : null;
  }

  /** Where `tr` acts on the part (and where its on-stage mark stands): at `at` if declared, else on the body surface or handle. */
  function holdOf(tr: DeclaredTrial, bound: BoundTrial): Hold | null {
    const fixedBase = bound.body?.fixed ? bound.body : null;
    if (tr.action === "tilt" || tr.action === "shake") {
      const dir = levelDir(tr);
      const by = Array.isArray(tr.at) ? tr.at : null;
      if (!fixedBase) return { of: SURFACE, mjBody: 0, localMm: edgeOf(surface?.board ?? boardFor(dir, tr.action === "tilt"), by) };
    }
    if (bound.mj === undefined || !bound.id) return null;
    const told = saidAt(tr, bound);
    // What was worked out is a place on the box round it, before which there may be nothing: it is met on the way through there.
    const said = tr.workedOut ? null : told;
    const named = typeof tr.at === "string" ? idToMj.get(tr.at) : undefined;
    const mjBody = said?.mjBody ?? named ?? bound.mj;
    const of = said?.of ?? (named === undefined ? bound.id : (tr.at as string));
    const worldM = bodyWorldMatrixMm(d, mjBody);
    const hold = (at: () => Vec3): Hold => ({ of, mjBody, localMm: said?.localMm ?? toLocalMm(worldM, at()) });
    const com = comMm(mjBody);
    /** The face of it met on the way `along` near where it was worked out, or through its middle. */
    const face = (along: Vec3) => (told && !said ? nearest(mjBody, worldMm(told.mjBody, told.localMm), along) : null) ?? meets(mjBody, com, along) ?? com;
    const back = (v: Vec3): Vec3 => [-v[0], -v[1], -v[2]];

    if (fixedBase) {
      const dir = levelDir(tr);
      return hold(() => meets(mjBody, [com[0], com[1], liveBodyLowestZMm(mjBody) + 2], dir) ?? com);
    }
    const goes = alongIts(tr, bound);
    if (goes) {
      const { originMm, axis } = jointWorldFrameMm(goes.jb);
      const ahead = goes.to >= goes.from ? axis : back(axis);
      const parent = model.body_parentid[bound.mj] ?? 0;
      const from = parent > 0 ? comMm(parent) : originMm;
      const out: Vec3 = [com[0] - from[0], com[1] - from[1], com[2] - from[2]];
      if (goes.jb.decl.kind === "slide") {
        // Drawn out by its front, or pushed in on the same.
        const drawn = dot3(ahead, out) > 0;
        return hold(() => face(drawn ? back(ahead) : ahead));
      }
      return hold(() => (named === undefined ? takenBy(bound) : com));
    }
    const dir = norm3(dirOf(tr)) ?? [1, 0, 0];
    switch (tr.action) {
      case "push":
      case "slide":
      case "bump":
      case "press":
        return hold(() => face(dir));
      case "spin":
        return hold(() => face(back(dir)));
      default: {
        // A mug is taken by its handle; anything else by its top, or by the side it is pulled at.
        const bar = propMeta.get(of)?.more?.reduce((far, m) => (Math.hypot(...m.pos) > Math.hypot(...far.pos) ? m : far)).pos;
        const up: Vec3 = tr.action === "drop" ? [0, 0, 1] : dir;
        return hold(() => (bar ? worldMm(mjBody, bar) : face(back(up))));
      }
    }
  }

  /** The most `tr` may turn (N·m) or draw (N) what it takes along its joint with. */
  const drawsWith = (tr: DeclaredTrial, kind: "hinge" | "slide") => (kind === "slide" ? (tr.maxForceN ?? tr.forceN ?? 6) : (tr.maxTorqueNm ?? tr.torqueNm ?? (tr.action === "spin" ? 0.08 : 0.06)));

  /** The mark of `tr` stands where it acts, and over the edge of a board, which is not there till it is leaned. */
  function markOf(tr: DeclaredTrial): typeof marks {
    const bound = bindTrial(tr);
    const hold = bound.problems.length ? null : holdOf(tr, bound);
    if (!hold) return [];
    const over = hold.mjBody ? 0 : boardFor(levelDir(tr), tr.action === "tilt").thick / 2;
    return [{ trial: tr.id, mjBody: hold.mjBody, localMm: [hold.localMm[0], hold.localMm[1], hold.localMm[2] + over] }];
  }

  /** Where a part is dragged by: the top of the heaviest that is free to move, or of what a joint moves where nothing is. */
  function dragMark(): typeof marks {
    const free = scene.bodies.filter((b) => !b.fixed && !jointByChild.has(b.id)).sort((a, b) => b.massG - a.massG)[0] ?? scene.bodies.find((b) => !b.fixed);
    const on = free && idToMj.get(free.id);
    if (on === undefined) return [];
    return [{ trial: DRAG, mjBody: on, localMm: toLocalMm(bodyWorldMatrixMm(d, on), meets(on, comMm(on), [0, 0, -1]) ?? comMm(on)) }];
  }

  function watch(decl: DeclaredReadout): Watch[] {
    const joint = jointById.get(decl.of) ?? (decl.measure === "joint" || decl.measure === "turns" ? jointById.get(jointNamed(scene, decl.of)?.id ?? "") : undefined) ?? null;
    const low = decl.of.toLowerCase();
    const id = [...scene.bodies, ...scene.props].find((b) => b.id === decl.of || b.label.toLowerCase() === low)?.id ?? joint?.decl.child;
    const mjBody = decl.of === SURFACE ? 0 : (id && idToMj.get(id));
    if (mjBody === undefined || mjBody === "" || (decl.measure === "joint" && !joint)) return [];
    const slides = joint?.decl.kind === "slide";
    const turned = decl.measure === "effort" ? turnedBy(mjBody) : null;
    const units: Record<DeclaredReadout["measure"], Unit> = { tilt: "deg", speed: joint && !slides ? "degps" : "mps", distance: "mm", height: "mm", joint: slides ? "mm" : "deg", turns: "turns", force: "N", effort: turned && !turned.arm ? "Nm" : "N" };
    return [{ decl, unit: units[decl.measure], arm: turned?.arm ?? null, mjBody, joint, fromM: [d.xipos[mjBody * 3]!, d.xipos[mjBody * 3 + 1]!, d.xipos[mjBody * 3 + 2]!], fromQ: joint ? (d.qpos[joint.qposAdr] ?? 0) : 0, turned: 0, peakN: 0, peakTick: 0 }];
  }

  /** Lever arm from the hinge axis to where the scene's action pulls it, m; null where turned about its middle or no action turns it. */
  function turnedBy(mjBody: number): { arm: number | null } | null {
    const taken = scene.trials.map((tr) => ({ tr, bound: bindTrial(tr) })).find(({ tr, bound }) => bound.mj === mjBody && turnsIt(tr, bound));
    if (!taken) return null;
    const { originMm, axis } = jointWorldFrameMm(taken.bound.joint!);
    const at = saidAt(taken.tr, taken.bound);
    const p = at ? worldMm(at.mjBody, at.localMm) : takenBy(taken.bound);
    const arm = Math.hypot(...cross3([p[0] - originMm[0], p[1] - originMm[1], p[2] - originMm[2]], axis)) * MM;
    // What is turned by its middle is felt as a twist.
    return { arm: arm > 0.005 ? arm : null };
  }

  /** Whether `tr` works its hinge, and not the thing on it. */
  function turnsIt(tr: DeclaredTrial, bound: BoundTrial): boolean {
    return bound.joint?.decl.kind === "hinge" && ["turn", "drive", "spin"].includes(tr.action);
  }

  /** How hard everything else presses on the body and what hangs from it, N. */
  function pressedOn(mjBody: number): number {
    const { root } = rootBodyOf(mjBody);
    let sum = 0;
    forEachContact((c, i) => {
      const [a, b] = [rootBodyOf(model.geom_bodyid[c.geom1]!).root, rootBodyOf(model.geom_bodyid[c.geom2]!).root];
      if ((a === root) === (b === root)) return;
      mj.mj_contactForce(model, d, i, force6Buf);
      sum += Math.abs(force6Buf.GetView()[0]!);
    });
    return sum;
  }

  /** How much of a turn a body goes round in a tick, whichever way. */
  const turnedIn = (mjBody: number): number => (Math.hypot(...pointAndAngularVelocity(mjBody, [d.xipos[mjBody * 3]!, d.xipos[mjBody * 3 + 1]!, d.xipos[mjBody * 3 + 2]!]).omega) * baseDt) / (2 * Math.PI);

  /** Samples solved contact force right after `mj_step2`, before `mj_step1` rebuilds contacts without solving them. */
  function countForce(w: Watch) {
    if (w.decl.measure !== "force") return;
    const now = pressedOn(w.mjBody);
    if (now >= w.peakN || tickCount - w.peakTick > 500) [w.peakN, w.peakTick] = [now, tickCount];
  }

  /** Counts turns of what no joint holds tick by tick. */
  function countWatch(w: Watch) {
    if (w.decl.measure === "turns" && !w.joint) w.turned += turnedIn(w.mjBody);
  }

  function readWatch(w: Watch): number | null {
    const comM: Vec3 = [d.xipos[w.mjBody * 3]!, d.xipos[w.mjBody * 3 + 1]!, d.xipos[w.mjBody * 3 + 2]!];
    switch (w.decl.measure) {
      case "tilt": {
        if (w.decl.of === SURFACE) return surface?.leanDeg ?? 0;
        // From upright in the room, not from the surface it stands on.
        const up = turned(surfaceMove(), rotateByBody(d, w.mjBody, [0, 0, 1]));
        return Math.acos(Math.max(-1, Math.min(1, up[2]))) * RAD_TO_DEG;
      }
      case "speed":
        if (w.joint) return Math.abs(d.qvel[w.joint.dofAdr] ?? 0) * (w.unit === "degps" ? RAD_TO_DEG : 1);
        return speedOf(w.mjBody);
      case "distance":
        return Math.hypot(comM[0] - w.fromM[0], comM[1] - w.fromM[1], comM[2] - w.fromM[2]) * 1000;
      case "height":
        return Math.max(0, liveBodyLowestZMm(w.mjBody) - scene.floorZ);
      case "joint":
        return w.joint ? jointSaid(w.joint.decl, readJointValue(w.joint)) : null;
      case "turns":
        return w.joint ? Math.abs((d.qpos[w.joint.qposAdr] ?? 0) - w.fromQ) / (2 * Math.PI) : w.turned;
      case "force":
        return w.peakN;
      case "effort":
        if (acting?.bound.mj !== w.mjBody) return 0;
        return w.arm && turnsIt(acting.trial, acting.bound) ? effort / w.arm : effort;
    }
  }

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

  /** A person takes the part, whatever was being done to it: that is let go of. Default drag keeps orientation steady unless `dangle` is requested. */
  const grab = (bodyId: string, roomPointMm: Vec3, opts?: { dangle?: boolean }): boolean => {
    grabState = gripAt(bodyId, movedPoint(fromRoom(), roomPointMm));
    if (grabState) {
      if (grabState.mode === "free6dof") grabState.orientLocked = !opts?.dangle;
      if (acting) cancelAction();
    }
    return !!grabState;
  };

  /** A hold of `bodyId` at a point of the surface's frame, where it is free to be moved. */
  function gripAt(bodyId: string, worldPointMm: Vec3): ActiveGrab | null {
    const mjBody = idToMj.get(bodyId);
    if (mjBody === undefined) return null;
    const bMeta = bodyMeta.get(bodyId);
    const pMeta = propMeta.get(bodyId);
    if (bMeta?.fixed || pMeta?.fixed) return null;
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
    return {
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
      going: [0, 0, 0],
      urgeN: [0, 0, 0],
      capN: Infinity,
    };
  }

  /** Advances an active carry trajectory by `dt` s, pausing progress when the body lags behind and ramping effort if obstructed. */
  function bringAlong(c: Carry, dt: number) {
    const g = c.grab;
    const at = worldMm(g.mjBody, g.localMm);
    const now = onItsWay(c.way, c.ms);
    const behind = Math.hypot(...at.map((v, k) => c.fromMm[k]! + c.dir[k]! * now.mm - v));
    const waits = behind > LAG_MM;
    if (waits) c.waited += dt * 1000;
    else c.ms += dt * 1000;
    c.strain = Math.max(0, Math.min(1, c.strain + (waits ? dt / 0.35 : -dt / 0.1)));
    const next = onItsWay(c.way, c.ms);
    c.over = next.over || c.waited > GIVES_UP_MS;
    const mmps = waits ? 0 : next.mmps;
    const gathers = waits ? 0 : ((next.mmps - now.mmps) * MM) / dt;
    // Up or along, and not down onto what is under it.
    const strains = Number.isFinite(g.capN) && next.mmps >= 0 ? c.strain * g.capN : 0;
    for (let k = 0; k < 3; k++) {
      g.targetMm[k] = g.smoothTargetMm[k] = c.fromMm[k]! + c.dir[k]! * next.mm;
      g.going[k] = c.dir[k]! * mmps * MM;
      g.urgeN[k] = c.dir[k]! * (g.actualMassKg * gathers + strains);
    }
    applyGrab(g, dt);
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
    grabState = gripAt(bodyId, comWorldMm);
    if (!grabState) return false;
    if (acting) cancelAction();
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

  function moveGrab(roomTargetMm: Vec3) {
    if (!grabState) return;
    const worldTargetMm = movedPoint(fromRoom(), roomTargetMm);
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

  function rotateGrab(axisRoom: Vec3, angleRad: number) {
    if (!grabState || Math.abs(angleRad) < 1e-6) return;
    const axisWorld = turned(fromRoom(), axisRoom);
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

  /** How far the shapes of `mjBody` reach along `way` from its own origin, mm; both in the body's own frame. */
  function reachesTo(mjBody: number, way: Vec3): number {
    let most = -Infinity;
    const first = model.body_geomadr[mjBody] ?? 0;
    for (let g = first; g < first + (model.body_geomnum[mjBody] ?? 0); g++) {
      const three = (of: ArrayLike<number>, at: number): Vec3 => [of[at * 3] ?? 0, of[at * 3 + 1] ?? 0, of[at * 3 + 2] ?? 0];
      const to = rotateVecByQuatConj(quatNormalize([0, 1, 2, 3].map((k) => model.geom_quat[g * 4 + k] ?? 0) as Quat4), way);
      const [type, size] = [model.geom_type[g]!, three(model.geom_size, g)];
      let out = size[0];
      if (type === mjMeshType) {
        const mesh = model.geom_dataid[g]!;
        const from = model.mesh_vertadr[mesh]!;
        out = -Infinity;
        for (let v = from; v < from + model.mesh_vertnum[mesh]!; v++) out = Math.max(out, dot3(three(model.mesh_vert, v), to));
      } else if (type === BOX) out = Math.abs(to[0]) * size[0] + Math.abs(to[1]) * size[1] + Math.abs(to[2]) * size[2];
      else if (type === CAPSULE) out = Math.abs(to[2]) * size[1] + size[0];
      else if (type === CYLINDER) out = Math.abs(to[2]) * size[1] + Math.hypot(to[0], to[1]) * size[0];
      most = Math.max(most, dot3(three(model.geom_pos, g), way) + out);
    }
    return most * 1000;
  }

  /** Exact upright downward reach (mm) from body COM (`body_ipos`) to the lowest collision geom vertex/surface at identity orientation. */
  const uprightDropBelowComMm = (mjBody: number) => Math.max(0, (model.body_ipos[mjBody * 3 + 2] ?? 0) * 1000 + reachesTo(mjBody, [0, 0, -1]));

  /** The axis of `mjBody` that points up as the program has it: a phone given at 65° in its cradle has not gone over there. */
  function madeUp(mjBody: number): Vec3 {
    const prop = propMeta.get(mjToId.get(mjBody) ?? "");
    return prop ? rotateVecByQuatConj(eulerDegToQuat(prop.eulerDeg), [0, 0, 1]) : [0, 0, 1];
  }

  /** How far `mjBody` and all it carries by its joints can go along `dir` before it meets the wall, mm. */
  function toWall(mjBody: number, dir: Vec3): number {
    const into = scene.wall ? -dot3(dir, scene.wall.toward) : 0;
    if (into < 0.05) return Infinity;
    const way = scene.wall!.toward.map((v) => -v) as Vec3;
    const { root } = rootBodyOf(mjBody);
    let near = Infinity;
    for (let b = root; b < model.nbody; b++) {
      if (!model.body_geomnum[b] || rootBodyOf(b).root !== root) continue;
      const at = dot3(scene.wall!.at.map((v, k) => v - d.xpos[b * 3 + k]! * 1000) as Vec3, way);
      const turn = bodyQuat(d, b);
      const own = rotateVecByQuatConj(turn, way);
      near = Math.min(near, at - reachesTo(b, own));
      // What a program gives the solver may be a little less than what is drawn, whose box fits it as it is built.
      const { boxMm: box, restPos } = bodyMeta.get(mjToId.get(b) ?? "") ?? {};
      if (box && Math.abs(turn[0]) > 0.99996) near = Math.min(near, at - own.reduce((sum, v, k) => sum + v * (box[v > 0 ? k + 3 : k]! - restPos![k]!), 0));
    }
    return Math.max(0, near / into);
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

  /** A point of the part as it is built, in the frame of the body or prop `id`, wherever that has gone since. */
  function ofBody(id: string, cadPointMm: Vec3): Vec3 {
    const bMeta = bodyMeta.get(id);
    const pMeta = propMeta.get(id);
    const from = bMeta?.restPos ?? pMeta?.pos ?? [0, 0, 0];
    const delta: Vec3 = [cadPointMm[0] - from[0], cadPointMm[1] - from[1], cadPointMm[2] - from[2]];
    return pMeta ? rotateVecByQuatConj(eulerDegToQuat(pMeta.eulerDeg), delta) : delta;
  }

  const applyPulse = (bodyId: string, forceN: number, dir: Vec3, durationMs: number, cadPointMm: Vec3 | null = null) => idToMj.has(bodyId) && pulseAt(idToMj.get(bodyId)!, forceN, dir, durationMs, cadPointMm && ofBody(bodyId, cadPointMm), 0);

  function pulseAt(mjBody: number, forceN: number, dir: Vec3, durationMs: number, localPointMm: Vec3 | null, easeMs: number) {
    const len = Math.hypot(dir[0], dir[1], dir[2]) || 1;
    const ticks = Math.max(1, Math.round(durationMs / (baseDt * 1000)));
    pulseState = {
      mjBody,
      forceN: [(dir[0] / len) * forceN, (dir[1] / len) * forceN, (dir[2] / len) * forceN],
      localPointMm,
      ticks,
      ticksLeft: ticks,
      easeTicks: Math.round(easeMs / (baseDt * 1000)),
    };
  }

  function applyJointDrive(jointId: string, force: number, durationMs: number) {
    const jb = jointById.get(jointId);
    if (!jb) return;
    motorDriveState = null;
    const ticks = Math.max(1, Math.round(durationMs / (baseDt * 1000)));
    jointDriveState = { jb, force, ticksLeft: ticks };
  }

  function applyJointMotorDrive(
    jointId: string,
    targetUser: number,
    maxEffort: number,
    speedUser: number,
    durationMs: number,
    toStopWay?: 1 | -1,
  ) {
    const jb = jointById.get(jointId);
    if (!jb || jb.decl.kind === "ball") return;
    jointDriveState = null;
    lastMotorStalled = false;
    const scale = jb.decl.kind === "hinge" ? DEG_TO_RAD : MM;
    const q0 = d.qpos[jb.qposAdr] ?? 0;
    const rawTargetQ = targetUser * scale;
    const targetQ = motorTargetQ(jb, rawTargetQ, toStopWay);
    const speedSi = Math.max(1e-4, Math.abs(speedUser) * scale);
    const ticks = Math.max(1, Math.round(durationMs / (baseDt * 1000)));
    const stallErrTol = jb.decl.kind === "hinge" ? 4 * DEG_TO_RAD : 1.0 * MM;
    motorDriveState = {
      jb,
      rawTargetQ,
      toStopWay,
      targetQ,
      cmdQ: q0,
      speedSi,
      t: 0,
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

  /** What `tr` acts on, as the solver has it, and every reason it cannot be done. */
  function bindTrial(tr: DeclaredTrial): BoundTrial {
    const problems: string[] = [];
    const target = targetOf(scene, tr);
    if (target.problem) problems.push(target.problem);
    const { body, prop } = target;
    const joint = (target.joint && jointById.get(target.joint.id)) ?? null;
    for (const c of scene.couplings ?? []) if (c.error) problems.push(`Invalid coupling "${c.label}": ${c.error}`);

    let observed: JointBinding | null = null;
    if (tr.observeError) problems.push(tr.observeError);
    else if (tr.observe != null) {
      observed = (tr.observe.trim() && jointById.get(jointNamed(scene, tr.observe)?.id ?? "")) || null;
      if (!observed) problems.push(tr.observe.trim() ? `Observed joint "${tr.observe}" not found in physics scene` : 'Observed target "" not found in physics scene');
    }

    const id = body?.id ?? prop?.id ?? null;
    const mjBody = id ? idToMj.get(id) : undefined;
    const kind = joint?.decl.kind;
    const free = () => {
      if (mjBody === undefined) problems.push(`Action "${tr.action}" requires a target body`);
      else if (body?.fixed || prop?.fixed) problems.push(`Action "${tr.action}" cannot drive fixed body "${body?.label ?? prop?.label}"`);
    };
    switch (tr.action) {
      case "turn":
      case "press":
        // Pressed on is a button in a part, or the part.
        if (!joint && tr.action === "press") free();
        else if (!joint) problems.push(`Action "${tr.action}" requires a joint target`);
        else if (kind !== (tr.action === "turn" ? "hinge" : "slide")) problems.push(`Action "${tr.action}" is incompatible with ${kind} joint "${joint.decl.label}"`);
        break;
      case "drive":
        if (!joint) problems.push('Action "drive" requires a 1-DOF hinge or slide joint target');
        else if (kind === "ball") problems.push(`Action "drive" does not support ball joint "${joint.decl.label}"`);
        else if (kind === "hinge" && !Number.isFinite(tr.targetDeg ?? NaN)) problems.push('Action "drive" on a hinge requires finite target_deg');
        else if (kind === "slide" && !Number.isFinite(tr.targetMm ?? NaN)) problems.push('Action "drive" on a slide requires finite target_mm');
        break;
      case "slide":
        free();
        if (kind === "hinge" || kind === "ball") problems.push(`Action "slide" is incompatible with ${kind} joint "${joint!.decl.label}"`);
        else if (!joint && (norm3(dirOf(tr)) ?? [0, 0, 0])[2] > 0.5) problems.push('Action "slide" pushes a part along what it stands on: what is taken up is action "lift"');
        break;
      case "lift":
        free();
        if (mjBody !== undefined && !body?.fixed && !prop?.fixed && !rootBodyOf(mjBody).freeRoot) problems.push(`Action "lift" cannot take up "${body?.label}", which is jointed to what stays: action "drive" takes it along its joint`);
        break;
      case "spin":
        free();
        if (kind === "slide" || kind === "ball") problems.push(`Action "spin" is incompatible with ${kind} joint "${joint!.decl.label}"`);
        break;
      case "tilt":
      case "shake":
        break;
      default:
        free();
    }
    if (tr.steadyError) problems.push(tr.steadyError);
    const held = tr.steady ? scene.bodies.find((b) => b.id === tr.steady) : undefined;
    if (tr.steady && !held) problems.push(`Steadied "${tr.steady}" is no body of the physics scene`);
    else if (held && held.id === id) problems.push(`Action "${tr.action}" moves "${held.label}" and cannot steady it as well`);
    return { body, prop, joint, id, mj: mjBody, observed, steady: held && !held.fixed ? idToMj.get(held.id)! : null, problems };
  }

  const SHAKES_PER_S = 3;
  const TILT_DEG_PER_S = 15;
  const SLIDE_MM_PER_S = 60;

  /** How far `tr` slides what is loose, mm: as far as it says, or to the wall. */
  const slidesBy = (tr: DeclaredTrial, mjBody: number) => Math.min(Math.abs(amountOf(tr).value), toWall(mjBody, norm3(dirOf(tr)) ?? [1, 0, 0]));

  /** The way something is carried by `tr`. */
  function wayOf(tr: DeclaredTrial): Way {
    if (tr.action === "pull") {
      // As far as a pull gets with it in the time there is.
      const speed = tr.speed ?? carrySpeed(0);
      return { far: (speed * Math.max(tr.durationMs, PULL_MS)) / 1875, speed, beat: 250, back: dirOf(tr)[2] > 0.5 };
    }
    const far = Math.abs(amountOf(tr).value);
    return { far, speed: tr.speed ?? carrySpeed(far), beat: 700, back: true };
  }

  /** How long `tr` acts for by itself, ms. */
  function actMsOf(tr: DeclaredTrial, bound: BoundTrial): number {
    const { value } = amountOf(tr);
    if (tr.action === "tilt") return (Math.abs(value) / (tr.speed ?? TILT_DEG_PER_S)) * 1000 + 800;
    if (tr.action === "drop") return 0;
    if (tr.action === "lift") return wayMs(wayOf(tr));
    const goes = alongIts(tr, bound);
    if (tr.action === "pull") return goes && !bySide(bound) ? Math.max(tr.durationMs, PULL_MS) : wayMs(wayOf(tr));
    if (tr.action === "slide") return goes ? (Math.abs(value) / (tr.speed ?? SLIDE_MM_PER_S)) * 1000 + 600 : softlyTakes(slidesBy(tr, bound.mj!), tr.speed ?? SLIDE_MM_PER_S) * 1000;
    if (tr.action === "press" && !goes) return Math.max(tr.durationMs, PRESS_MS);
    return tr.action === "drive" && tr.durationMs <= 70 ? tr.runMs : tr.durationMs;
  }

  /** Whether what is jointed hangs on something loose, which a pull at it brings along. */
  const bySide = (bound: BoundTrial) => rootBodyOf(bound.mj!).freeRoot || bound.joint?.decl.kind === "ball";

  /** How long `tr` is watched for: as long as the program says, and long enough for what takes its own time to get where it goes. */
  const runMsOf = (tr: DeclaredTrial, bound: BoundTrial) => (["tilt", "slide", "shake", "spin", "lift", "pull"].includes(tr.action) || (tr.action === "press" && !bound.joint) ? Math.max(tr.runMs, actMsOf(tr, bound) + 900) : tr.runMs);

  /** Lifts what `bound` is, with all that hangs from it or lies in it, `mm` up. */
  function raise(bound: BoundTrial, mm: number) {
    if (bound.mj === undefined || !(mm > 0)) return;
    const { root } = rootBodyOf(bound.mj);
    const box = computeBodyLocalBoundsMm(model, bound.mj);
    const frame = bodyWorldMatrixMm(d, bound.mj);
    for (let b = 1; b < model.nbody; b++) {
      const jAdr = model.body_jntadr[b] ?? -1;
      if ((model.body_jntnum[b] ?? 0) <= 0 || model.jnt_type[jAdr] !== mjFreeType) continue;
      const at = toLocalMm(frame, comMm(b));
      const inside = at[0] > box.minX && at[0] < box.maxX && at[1] > box.minY && at[1] < box.maxY && at[2] > box.minZ;
      if (b === root || inside) d.qpos[model.jnt_qposadr[jAdr]! + 2]! += mm * MM;
    }
    mj.mj_step1(model, d);
  }

  const ticksOf = (ms: number) => Math.round(ms / (baseDt * 1000));

  /** Starts `tr` immediately on the single physics path shared by live `act` and headless `runTrial`. */
  function begin(tr: DeclaredTrial, bound: BoundTrial) {
    if ((tr.action === "tilt" || tr.action === "shake") && !surface) raiseSurface(levelDir(tr), tr.action === "tilt", tr.speed ?? TILT_DEG_PER_S, bound.body?.fixed ? bound.body : null);
    if (tr.action === "tilt") leaned = { trial: tr, bound };
    if (tr.action === "drop") raise(bound, amountOf(tr).value);
    const actTicks = ticksOf(actMsOf(tr, bound));
    acting = { trial: tr, bound, phase: "act", since: 0, actTicks, endTicks: actTicks + ticksOf(runMsOf(tr, bound)), stillTicks: 0 };
    // What is sent off across the floor, and not a lid that swings on what stays.
    const { root, freeRoot } = rootBodyOf(bound.mj ?? 0);
    followed = bound.mj !== undefined && freeRoot ? { root, from: null } : null;
    watches = readoutsFor(scene, tr).flatMap(watch);
    const held = bound.steady;
    if (held !== null) steadied = { mjBody: held, comM: [d.xipos[held * 3]!, d.xipos[held * 3 + 1]!, d.xipos[held * 3 + 2]!], quat: bodyQuat(d, held) };
    takeHold(acting);
  }

  /** Applies the forces, joint drives, servos, or surface motion for `a`. */
  function takeHold(a: Acting) {
    const { trial: tr, bound } = a;
    const { value } = amountOf(tr);
    const { joint, mj: mjBody } = bound;
    const ms = actMsOf(tr, bound);
    /** What is pushed, and where on it: where the program says, or where that which was worked out is met, else through its middle. */
    const told = saidAt(tr, bound);
    const on = (told && tr.workedOut ? holdOf(tr, bound) : told) ?? { mjBody: (typeof tr.at === "string" && idToMj.get(tr.at)) || mjBody!, localMm: null };
    const goes = alongIts(tr, bound);
    drawnAt = goes ? heldOn(goes.jb, holdOf(tr, bound)!) : null;
    /** Taken along its joint, as far as that goes, by no more than `effort`. */
    const along = (effort: number, speed: number) => applyJointMotorDrive(goes!.jb.decl.id, goes!.to, effort, speed, ms, goes!.toStopWay);
    switch (tr.action) {
      case "push":
      case "bump":
        pulseAt(on.mjBody, value, dirOf(tr), tr.durationMs, on.localMm, 0);
        break;
      case "pull":
        if (goes && !bySide(bound)) along(Math.abs(value * pullOnJoint(tr, bound)), goes.jb.decl.kind === "hinge" ? TURNS_DEG_PER_S : carrySpeed(0));
        else takeUp(tr, bound, value);
        break;
      case "lift":
        takeUp(tr, bound, tr.maxForceN ?? Infinity);
        break;
      case "drop":
        break;
      case "press":
        if (!joint) pulseAt(on.mjBody, value, dirOf(tr), ms, on.localMm, 160);
        else applyJointDrive(joint.decl.id, value, tr.durationMs);
        break;
      case "turn":
        applyJointDrive(joint!.decl.id, value, tr.durationMs);
        break;
      case "drive": {
        const hinge = joint!.decl.kind === "hinge";
        along(drawsWith(tr, hinge ? "hinge" : "slide"), tr.speed ?? (hinge ? 180 : 60));
        break;
      }
      case "slide": {
        if (joint?.decl.kind === "slide") {
          along(drawsWith(tr, "slide"), tr.speed ?? SLIDE_MM_PER_S);
          break;
        }
        const { mjBody: pushed, localMm: localPointMm } = on;
        const startM = localPointMm ? toWorldM(d, pushed, localPointMm) : (comMm(pushed).map((v) => v * MM) as Vec3);
        const weight = (model.body_subtreemass[mjBody!] ?? 0) * Math.hypot(...scene.gravity);
        servoState = { kind: "slide", mjBody: pushed, joint: null, dir: norm3(dirOf(tr)) ?? [1, 0, 0], localPointMm, goal: slidesBy(tr, pushed) * MM, asked: 0, leans: 0, felt: 0, startM, facing: facingOf(pushed), speed: (tr.speed ?? SLIDE_MM_PER_S) * MM, cap: tr.maxForceN ?? Math.max(2, weight * 3), t: 0, ticksLeft: ticksOf(ms + LATE_MS) };
        break;
      }
      case "spin": {
        servoState = { kind: "spin", mjBody: mjBody!, joint, dir: norm3(dirOf(tr)) ?? [0, 0, 1], localPointMm: null, goal: 0, asked: 0, leans: 0, felt: 0, startM: [0, 0, 0], facing: null, speed: value * DEG_TO_RAD * (joint ? alongJoint(tr, joint) : 1), cap: drawsWith(tr, "hinge"), t: 0, ticksLeft: ticksOf(tr.durationMs) };
        break;
      }
      case "tilt":
        surface!.goalDeg = value;
        break;
      case "shake":
        surface!.shake = { mm: value, hz: tr.speed ?? SHAKES_PER_S, lasts: tr.durationMs / 1000, dir: surface!.board.dir, t: 0 };
        break;
    }
  }

  /** Where `jb` is pulled when driven externally: at `hold` if on its child body, else at the child's middle. */
  function heldOn(jb: JointBinding, hold: Hold): NonNullable<typeof drawnAt> {
    const child = idToMj.get(jb.decl.child)!;
    for (let b = hold.mjBody; b > 0; b = model.body_parentid[b]!) if (b === child) return hold;
    return { mjBody: child, localMm: toLocalMm(bodyWorldMatrixMm(d, child), comMm(child)) };
  }

  /** Takes hold of a body for a `lift` or free-body `pull`. */
  function takeUp(tr: DeclaredTrial, bound: BoundTrial, capN: number) {
    const hold = holdOf(tr, bound)!;
    const fromMm = worldMm(hold.mjBody, hold.localMm);
    const grab = gripAt(hold.of, fromMm);
    if (!grab) return;
    const dir = norm3(dirOf(tr))!;
    // Carried it is kept upright; pulled along the floor it may turn or tip.
    grab.mode = grab.mode === "free6dof" ? "free6dof" : "articulated";
    grab.orientLocked = grab.mode === "free6dof" && (tr.action !== "pull" || dir[2] > 0.5);
    grab.capN = capN;
    carry = { grab, fromMm, dir, way: wayOf(tr), ms: 0, waited: 0, strain: 0, over: false };
  }

  /** Nothing is done to the part any more. */
  function letGo() {
    drawnAt = null;
    carry = null;
    pulseState = null;
    jointDriveState = null;
    motorDriveState = null;
    servoState = null;
  }

  function cancelAction() {
    letGo();
    acting = steadied = null;
  }

  /** Whether the active forcing phase of `a` has finished. */
  function done(a: Acting): boolean {
    if (a.trial.action === "tilt" && surface) return a.since >= a.actTicks;
    return !(pulseState || jointDriveState || motorDriveState || servoState || surface?.shake || (carry && !carry.over));
  }

  /** Advances `a` by one tick and returns true once it has finished playing out. */
  function goOn(a: Acting): boolean {
    if (a.phase === "act" && done(a)) {
      letGo();
      a.phase = "after";
    }
    a.since++;
    if (a.phase !== "after") return false;
    a.stillTicks = fastest() < 0.02 ? a.stillTicks + 1 : 0;
    return a.stillTicks > 250 || a.since >= a.endTicks;
  }

  function fastest(): number {
    let most = 0;
    for (let k = 0; k < model.nv; k++) most = Math.max(most, Math.abs(d.qvel[k]!));
    return most;
  }

  /** Whether anything is being done to the part, or its surface is on its way. */
  function underway(): boolean {
    return !!(
      acting ||
      grabState ||
      pulseState ||
      jointDriveState ||
      motorDriveState ||
      servoState ||
      (surface && (surface.shake || surface.leanDeg !== surface.goalDeg)) ||
      (scriptRuntime && !suppressScriptStep && (scriptRuntime.hadActuation() || hasNonZeroCtrl()))
    );
  }

  /** Where the frame of a body as it is built, of a prop, or of the surface is in the room now. */
  function frameNow(of: string, room = surfaceMove() ?? IDENTITY): number[] {
    const mjBody = idToMj.get(of);
    if (mjBody === undefined || bodyMeta.get(of)?.fixed) return [...room];
    const rest = restInv.get(of);
    const own = bodyWorldMatrixMm(d, mjBody);
    return compose(room, rest ? compose(own, rest) : own);
  }

  function act(tr: DeclaredTrial): string | null {
    if (scene.validationErrors?.length) return scene.validationErrors[0]!;
    const pose = resolvePose(tr.spawnPose ?? defaultPoseId);
    if (!pose.found) return `Unknown spawn pose "${tr.spawnPose}"`;
    if (pose.pose?.invalidTargets?.length) {
      return `Spawn pose "${pose.pose.name}" has invalid targets: ${pose.pose.invalidTargets.join(", ")}`;
    }
    const bound = bindTrial(tr);
    if (bound.problems.length) return bound.problems[0]!;
    const seen = seenAt();
    const { diverged } = settleStart(pose.id, tr.action === "drop" ? 0 : tr.settleMs);
    if (diverged) {
      reset(0, pose.id);
      placed = elsewhere(seen);
      return "Simulation diverged while settling";
    }
    peakContactForceN = 0;
    peakEffort = 0;
    begin(tr, bound);
    placed = elsewhere(seen);
    return null;
  }

  function leanTo(deg: number) {
    if (!surface || !leaned) return;
    leaned.trial = { ...leaned.trial, targetDeg: deg };
    surface.goalDeg = deg;
    if (acting?.trial.action === "tilt") {
      acting.trial = leaned.trial;
      const more = ticksOf((Math.abs(deg - surface.leanDeg) / surface.degPerS) * 1000 + 800);
      acting.actTicks = Math.max(acting.actTicks, acting.since + more);
      acting.endTicks = acting.actTicks + ticksOf(runMsOf(acting.trial, acting.bound));
    }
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

    const poseResolved = resolvePose(tr.spawnPose ?? defaultPoseId);
    if (!poseResolved.found) {
      invalidReason = true;
      notes.push(`Unknown spawn pose "${tr.spawnPose}"`);
    } else if (poseResolved.pose?.invalidTargets?.length) {
      invalidReason = true;
      notes.push(`Spawn pose "${poseResolved.pose.name}" has invalid targets: ${poseResolved.pose.invalidTargets.join(", ")}`);
    }
    const poseId = poseResolved.found ? poseResolved.id : "cad";
    // Pure-physics settle shared with live `act()` (for drop, start from t=0 so drop height is measured accurately).
    const { diverged: settleDiverged, initPens } = settleStart(poseId, tr.action === "drop" ? 0 : tr.settleMs);
    if (initPens.length > 0) {
      invalidReason = true;
      notes.push(
        `Initial overlap detected (${initPens.map((p) => `${p.bodyA} vs ${p.bodyB}: ${p.penetrationMm} mm`).join(", ")})`,
      );
    }

    const bound = bindTrial(tr);
    if (bound.problems.length) {
      invalidReason = true;
      notes.push(...bound.problems);
    }
    const { body: targetBody, joint: targetJoint, id: targetId, mj: targetMj, observed: observedJoint } = bound;

    let diverged = settleDiverged;
    if (diverged) {
      invalidReason = true;
      notes.push(
        resetCount > 0
          ? `Simulation diverged during settle (${resetCount} MuJoCo auto-reset${resetCount === 1 ? "" : "s"})`
          : `Simulation diverged during settle (peak contact force ${Number.isFinite(peakContactForceN) ? `${peakContactForceN.toFixed(1)} N` : "non-finite"})`,
      );
    }
    if (!diverged) {
      peakContactForceN = 0;
      peakEffort = 0;
      if (!bound.problems.length) begin(tr, bound);
    }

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
    const holderByMj = new Map(allCadHolders.map((h) => [h.mjIdx, h]));
    /** The CAD bodies that each thing rests on or hangs from now: those that touch it from below. */
    const supports = () => {
      const under = new Map<number, Set<number>>();
      forEachContact((c) => {
        const b1 = model.geom_bodyid[c.geom1]!;
        const b2 = model.geom_bodyid[c.geom2]!;
        if (b1 === b2 || b1 <= 0 || b2 <= 0) return;
        const nz = c.frame[2] ?? 0;
        if (nz > 0.35 && holderByMj.has(b1)) under.set(b2, (under.get(b2) ?? new Set()).add(b1));
        else if (-nz > 0.35 && holderByMj.has(b2)) under.set(b1, (under.get(b1) ?? new Set()).add(b2));
      });
      return under;
    };
    if (!targetBody && tr.action !== "drop" && scene.props.length > 0 && allCadHolders.length > 0) {
      const contactSupportByPropMj = supports();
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

    const freeCadRootOf = (mjIdx: number): number | null => {
      const { root, freeRoot } = rootBodyOf(mjIdx);
      return freeRoot && bodyMeta.has(mjToId.get(root) ?? "") ? root : null;
    };

    /** How many props the part has now: off the floor, and in an upright holder's own footprint or carried by it from beside that, as a mug by a hook. */
    const heldNow = (over: ReadonlySet<number> = new Set()): Set<string> => {
      const under = supports();
      return new Set(scene.props.filter((p) => {
        const mjIdx = idToMj.get(p.id);
        // 0.4 mm handles thin 1-2 mm printed tray floors cleanly.
        if (p.fixed || mjIdx === undefined || propBottomZMm(d, mjIdx, p) <= scene.floorZ + 0.4) return false;
        const pt: Vec3 = [d.xpos[mjIdx * 3]! * 1000, d.xpos[mjIdx * 3 + 1]! * 1000, d.xpos[mjIdx * 3 + 2]! * 1000];
        const holders = targetBody ? allCadHolders : (propStartHolders.get(p.id) ?? allCadHolders);
        // An overturned holder never counts as holding the prop, even if an unrelated holder elsewhere stayed upright.
        return !holders.length || holders.some((h) => !over.has(rootBodyOf(h.mjIdx).root) && (under.get(mjIdx)?.has(h.mjIdx) || isPointInHolder(pt, bodyWorldMatrixMm(d, h.mjIdx), h.bounds)));
      }).map((p) => p.id));
    };
    const heldAtFirst = heldNow();
    const laidAt = new Map(givenToHold(scene).map((p) => [p.id, comMm(idToMj.get(p.id)!)]));
    /** What of the part holds things up, and may go over with them, the target too where it does: whatever is free. */
    const stands = new Set(
      [...[...supports().values()].flatMap((under) => [...under]), ...[...propStartHolders.values()].flatMap((hs) => hs.map((h) => h.mjIdx))].flatMap((mjIdx) => {
        const r = freeCadRootOf(mjIdx);
        return r !== null ? [r] : [];
      }),
    );

    const obsTicks = Math.max(100, Math.round(runMsOf(tr, bound) / (baseDt * 1000)));
    let peakTiltDeg = targetMj !== undefined ? tiltDegOf(d, targetMj) : 0;
    const startTiltDeg = peakTiltDeg;
    let maxDispMm = 0;
    // Root assembly body and how far external joint force pulls it along when unsteadied.
    const base = targetMj === undefined ? 0 : rootBodyOf(targetMj).root;
    const baseWas = comMm(base);
    let alongMm = 0;
    // What is measured of it ends at the edge of what it stands on; what hangs out past that from the first has none to go over.
    const hangsOut = targetMj !== undefined && !!overEdge(targetMj)?.past;
    const gone = () => {
      const over = overEdge(targetMj!);
      return !!over && (over.fallen || (over.past && !hangsOut));
    };
    let lastOver = false;
    speedTrack = targetMj === undefined ? null : { mjBody: targetMj, peak: 0, turned: 0, gone };
    // How far the surface leaned while the part was last seen where it stood, and while it was last seen upright.
    let stoodAtDeg = 0;
    let uprightAtDeg = 0;
    // How far it had gone by then: what slid first and went over where it was stopped gave way by sliding. The tilt it still counts as upright with moves none by 0.3 mm that is under 60 cm tall.
    let uprightMm = 0;
    // Either way: what is round and starts a little turned rolls back through upright.
    let turnedDeg = 0;
    let peakLeanDeg = 0;
    let motorStalled = false;
    const trackOf = (jb: JointBinding) => {
      const jInit = readJointValue(jb);
      const r0 = effectiveJointRangeUser(jb);
      const cInit = r0 ? Math.max(r0[0], Math.min(r0[1], jInit)) : jInit;
      return { jb, min: jInit, max: jInit, clampedMin: cInit, clampedMax: cInit, rangeSpan: r0, breach: stopBreachOf(jb, jInit, r0) };
    };
    const targetTrack = targetJoint ? trackOf(targetJoint) : null;
    const observedTrack = observedJoint && observedJoint !== targetJoint ? trackOf(observedJoint) : null;
    substepJointTracks = [...(targetTrack ? [targetTrack] : []), ...(observedTrack ? [observedTrack] : [])];

    // Sample joint extrema inside EVERY MuJoCo substep so sub-millisecond transient stop peaks never hide!
    const chunk = 10;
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
      if (drawnAt && base !== targetMj) alongMm = Math.max(alongMm, Math.hypot(...comMm(base).map((v, k) => v - baseWas[k]!)));
      if (targetMj !== undefined && !gone()) {
        const tilt = tiltDegOf(d, targetMj);
        lastOver = wentOver(base);
        if (tilt > peakTiltDeg) peakTiltDeg = tilt;
        const dx = d.xpos[targetMj * 3]! * 1000 - startPos[0];
        const dy = d.xpos[targetMj * 3 + 1]! * 1000 - startPos[1];
        const dz = d.xpos[targetMj * 3 + 2]! * 1000 - startPos[2];
        const disp = Math.hypot(dx, dy, dz);
        if (disp > maxDispMm) maxDispMm = disp;
        if (surface) {
          peakLeanDeg = Math.max(peakLeanDeg, surface.leanDeg);
          if (maxDispMm < 0.05) stoodAtDeg = surface.leanDeg;
          turnedDeg = Math.max(turnedDeg, Math.abs(tilt - startTiltDeg));
          if (turnedDeg < 0.05) [uprightAtDeg, uprightMm] = [surface.leanDeg, maxDispMm];
        }
      }
    }
    const drawn = bodyMeta.get(mjToId.get(base) ?? "");
    if (alongMm > 5 && drawn) notes.push(`"${drawn.label}" comes along, ${alongMm.toFixed(0)} mm: ${bound.steady === base ? `this takes more than the ${STEADIES_N} N and ${STEADIES_N * PALM_M} N·m that steady= holds it by` : "pass steady= to hold it in place"}`);
    const jMin = targetTrack ? targetTrack.min : null;
    const jMax = targetTrack ? targetTrack.max : null;
    const trackedJoints = substepJointTracks;
    substepJointTracks = [];
    const peakSpeedMps = speedTrack?.peak ?? 0;
    const turned = speedTrack?.turned ?? 0;
    speedTrack = null;

    // Unconditionally verify physical stop integrity on every tracked limited joint against the stops active at each substep.
    for (const trk of trackedJoints) {
      if (!trk.breach) continue;
      const [rLo, rHi] = trk.breach.range;
      const fmtBound = (v: number) => (Number.isFinite(v) ? (trk.breach!.dynamic ? Number(v.toFixed(2)) : v) : v);
      invalidReason = true;
      notes.push(
        `Joint "${trk.jb.decl.label}" breached ${trk.breach.dynamic ? "stop" : "declared stop"} [${fmtBound(rLo)}, ${fmtBound(rHi)}] (substep peak ${trk.breach.peak.toFixed(2)})`,
      );
    }

    const finalTiltDeg = targetMj !== undefined ? tiltDegOf(d, targetMj) : 0;
    const finalPos: Vec3 =
      targetMj !== undefined
        ? [d.xpos[targetMj * 3]! * 1000, d.xpos[targetMj * 3 + 1]! * 1000, d.xpos[targetMj * 3 + 2]! * 1000]
        : [0, 0, 0];
    const finalDropMm = targetMj !== undefined ? Math.max(0, startPos[2] - finalPos[2]) : 0;
    const jointFinal = targetJoint ? readJointValue(targetJoint) : null;
    const observedJointFinal = observedJoint ? readJointValue(observedJoint) : null;
    const fell = [...scene.bodies.filter((b) => rootBodyOf(idToMj.get(b.id) ?? 0).root === idToMj.get(b.id)), ...scene.props].map((x) => x.id).filter((id) => overEdge(idToMj.get(id) ?? 0)?.fallen);
    const targetFell = targetMj !== undefined && fell.includes(mjToId.get(rootBodyOf(targetMj).root) ?? "");
    // How it lies where it lands is not how it went over the edge. And a lid that opens has not gone over: what it is on would have to.
    const tippedOver = targetMj !== undefined && (targetFell ? lastOver : wentOver(base));
    // Overturned free CAD roots across all candidate holders (independent of whether initial contacts had formed at t=0).
    const allOver = new Set(
      allCadHolders.flatMap((h) => {
        const r = freeCadRootOf(h.mjIdx);
        return r !== null && wentOver(r) ? [r] : [];
      }),
    );
    const endUnder = supports();
    const standRoots = new Set<number>([
      ...stands,
      ...[...endUnder.values()].flatMap((u) => [...u]).flatMap((mjIdx) => {
        const r = freeCadRootOf(mjIdx);
        return r !== null ? [r] : [];
      }),
      ...scene.props.flatMap((p) => {
        const mjIdx = idToMj.get(p.id);
        if (p.fixed || mjIdx === undefined) return [];
        const pt: Vec3 = [d.xpos[mjIdx * 3]! * 1000, d.xpos[mjIdx * 3 + 1]! * 1000, d.xpos[mjIdx * 3 + 2]! * 1000];
        return allCadHolders
          .filter((h) => isPointInHolder(pt, bodyWorldMatrixMm(d, h.mjIdx), h.bounds))
          .flatMap((h) => {
            const r = freeCadRootOf(h.mjIdx);
            return r !== null ? [r] : [];
          });
      }),
    ]);
    // How the target went is said of it first, and not again of a stand.
    const toppled = [...standRoots]
      .filter((r) => allOver.has(r) && !(targetMj !== undefined && r === rootBodyOf(targetMj).root))
      .flatMap((r) => mjToId.get(r) ?? []);

    const heldInTheEnd = heldNow(allOver);
    const retainedProps = scene.props.length ? heldInTheEnd.size : null;
    const cameOff = !!targetId && heldAtFirst.has(targetId) && !heldInTheEnd.has(targetId);
    // What it never had, and what never stirred, lies elsewhere: a screw in its block beside a screwdriver.
    const toHold = [...laidAt].filter(([id, was]) => heldAtFirst.has(id) || heldInTheEnd.has(id) || Math.hypot(...comMm(idToMj.get(id)!).map((v, k) => v - was[k]!)) > 1);
    const totalProps = Math.min(scene.props.length, Math.max(toHold.length, retainedProps ?? 0, tr.expect?.retained_count ?? 0));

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
        ex.min_displacement_mm !== undefined ||
        ex.max_displacement_mm !== undefined;
      if (needBody && targetMj === undefined) {
        passed = false;
        notes.push("Expected body telemetry, but no valid target body was resolved");
      }
      /** What was to stay within `most` and did not, by `far` or over the edge of all it stood on. */
      const within = (most: number | undefined, unit: string, far: number, how: string) => {
        if (most === undefined || targetMj === undefined || (far <= most && !targetFell)) return;
        passed = false;
        notes.push(`It ${targetFell ? `fell off the ${place!.called}` : `${how} ${far.toFixed(1)}${unit}`}, and should stay within ${most}${unit}`);
      };
      within(ex.max_tilt_deg, "°", peakTiltDeg, "leaned");
      if (ex.min_tilt_deg !== undefined && targetMj !== undefined && peakTiltDeg < ex.min_tilt_deg) {
        passed = false;
        notes.push(`It leaned only ${peakTiltDeg.toFixed(1)}°, and should reach ${ex.min_tilt_deg}°`);
      }
      within(ex.max_drop_mm, " mm", finalDropMm, "sank");
      if (ex.min_displacement_mm !== undefined && targetMj !== undefined && maxDispMm < ex.min_displacement_mm) {
        passed = false;
        notes.push(`It moved only ${maxDispMm.toFixed(1)} mm, and should go at least ${ex.min_displacement_mm} mm`);
      }
      within(ex.max_displacement_mm, " mm", maxDispMm, "moved");
      if (ex.min_travel !== undefined) {
        if (jMin === null || jMax === null || !targetJoint || !targetTrack) {
          passed = false;
          notes.push(`Expected joint travel >= ${ex.min_travel}, but no joint measurement was available`);
        } else {
          const range = targetTrack.rangeSpan;
          if (range && Number.isFinite(range[0]) && Number.isFinite(range[1])) {
            const span = range[1] - range[0];
            if (ex.min_travel > span + 1e-6) {
              passed = false;
              notes.push(`Expected travel ${ex.min_travel} exceeds declared joint stop span ${span.toFixed(1)}`);
            }
          }
          const effTravel = Math.max(0, targetTrack.clampedMax - targetTrack.clampedMin);
          if (effTravel + 1e-6 < ex.min_travel) {
            passed = false;
            notes.push(`The joint went only ${sayJoint(targetJoint, effTravel)}, and should go at least ${sayJoint(targetJoint, ex.min_travel)}`);
          }
        }
      }
      if (ex.returns_within !== undefined) {
        if (jointFinal === null) {
          passed = false;
          notes.push(`Expected joint return within ±${ex.returns_within}, but no joint measurement was available`);
        } else if (Math.abs(jointFinal) > ex.returns_within) {
          passed = false;
          notes.push(`The joint came to rest at ${sayJoint(targetJoint!, jointFinal)}, and should come back to within ${sayJoint(targetJoint!, ex.returns_within)} of its start`);
        }
      }
      if (ex.joint_final_min !== undefined) {
        if (jointFinal === null) {
          passed = false;
          notes.push(`Expected joint final >= ${ex.joint_final_min}, but no joint measurement was available`);
        } else if (jointFinal < ex.joint_final_min) {
          passed = false;
          notes.push(`The joint ended at ${sayJoint(targetJoint!, jointFinal)}, and should end at ${sayJoint(targetJoint!, ex.joint_final_min)} or more`);
        }
      }
      if (ex.joint_final_max !== undefined) {
        if (jointFinal === null) {
          passed = false;
          notes.push(`Expected joint final <= ${ex.joint_final_max}, but no joint measurement was available`);
        } else if (jointFinal > ex.joint_final_max) {
          passed = false;
          notes.push(`The joint ended at ${sayJoint(targetJoint!, jointFinal)}, and should end at ${sayJoint(targetJoint!, ex.joint_final_max)} or less`);
        }
      }
      if (ex.observed_final_min !== undefined) {
        if (observedJointFinal === null) {
          passed = false;
          notes.push(`Expected observed joint final >= ${ex.observed_final_min}, but no observed joint was configured`);
        } else if (observedJointFinal < ex.observed_final_min) {
          passed = false;
          notes.push(`The joint watched ended at ${sayJoint(observedJoint!, observedJointFinal)}, and should end at ${sayJoint(observedJoint!, ex.observed_final_min)} or more`);
        }
      }
      if (ex.observed_final_max !== undefined) {
        if (observedJointFinal === null) {
          passed = false;
          notes.push(`Expected observed joint final <= ${ex.observed_final_max}, but no observed joint was configured`);
        } else if (observedJointFinal > ex.observed_final_max) {
          passed = false;
          notes.push(`The joint watched ended at ${sayJoint(observedJoint!, observedJointFinal)}, and should end at ${sayJoint(observedJoint!, ex.observed_final_max)} or less`);
        }
      }
      if (ex.max_contact_force_n !== undefined) {
        if (peakContactForceN > ex.max_contact_force_n) {
          passed = false;
          notes.push(`The hardest it was pressed at one point was ${peakContactForceN.toFixed(2)} N, and should stay within ${ex.max_contact_force_n} N`);
        }
        const names = (pair: number) => [Math.floor(pair / model.nbody), pair % model.nbody].map((b) => bodyMeta.get(mjToId.get(b) ?? "")?.label ?? propMeta.get(mjToId.get(b) ?? "")?.label ?? "a part").join(" and ");
        for (const pair of squeezed) notes.push(`What ${names(pair)} press each other with is not counted: the simpler shapes they are tried as start in each other`);
      }
      if (ex.stalled !== undefined && motorStalled !== ex.stalled) {
        passed = false;
        notes.push(ex.stalled ? "It got there, and should be stopped short" : "It was stopped short, and should get there");
      }
      if (ex.retained_count !== undefined) {
        if (retainedProps === null) {
          passed = false;
          notes.push(`Expected ${ex.retained_count} retained props, but scene has 0 props`);
        } else if (retainedProps < ex.retained_count) {
          passed = false;
          notes.push(`It held ${retainedProps} of ${totalProps} things, and should hold at least ${ex.retained_count}`);
        }
      }
      }
    }

    let script: string | undefined;
    if (scriptRuntime?.error) {
      passed = false;
      notes.push(`"${scene.script!.name}" failed: ${scriptRuntime.error}`);
    }
    if (scriptRuntime?.hadIntervention()) {
      const parts: string[] = [];
      if (scriptRuntime.peakScriptForceN > 0) parts.push(`peak force ${scriptRuntime.peakScriptForceN.toFixed(2)} N`);
      if (scriptRuntime.peakScriptTorqueNm > 0) parts.push(`peak torque ${scriptRuntime.peakScriptTorqueNm.toFixed(3)} N·m`);
      if (scriptRuntime.peakActuatorForceN > 0) parts.push(`actuator force ${scriptRuntime.peakActuatorForceN.toFixed(2)} N`);
      if (scriptRuntime.peakActuatorTorqueNm > 0) parts.push(`actuator torque ${scriptRuntime.peakActuatorTorqueNm.toFixed(3)} N·m`);
      if (scriptRuntime.gravityOverride) {
        parts.push(`gravity override [${scriptRuntime.gravityOverride.map((v) => v.toFixed(2)).join(", ")}] m/s^2`);
      }
      if (scriptRuntime.windOverride) {
        parts.push(`wind override [${scriptRuntime.windOverride.map((v) => v.toFixed(2)).join(", ")}] m/s`);
      }
      if (scriptRuntime.eqToggled.length > 0) parts.push(`equalities toggled: ${scriptRuntime.eqToggled.join(", ")}`);
      if (scriptRuntime.stopsSet.length > 0) parts.push(`joint stops set: ${scriptRuntime.stopsSet.join(", ")}`);
      if (scriptRuntime.teleported) parts.push("qpos/qvel mutated directly");
      if (parts.length > 0) script = `Active script "${scene.script!.name}" intervened during trial (${parts.join("; ")})`;
    }

    const safeRound = (v: number, scale: number) => (Number.isFinite(v) ? Math.round(v * scale) / scale : 0);
    const report: Omit<PhysicsTrialReport, "said"> = {
      id: tr.id,
      name: tr.name,
      action: tr.action,
      target: targetId,
      initialPenetrations: initPens,
      peakTiltDeg: safeRound(peakTiltDeg, 10),
      finalTiltDeg: safeRound(finalTiltDeg, 10),
      maxDisplacementMm: safeRound(maxDispMm, 10),
      finalDropMm: safeRound(finalDropMm, 10),
      peakSpeedMps: safeRound(peakSpeedMps, 1000),
      ...(tr.action === "tilt" ? { leanDeg: safeRound(peakLeanDeg, 10), ...(tippedOver && uprightMm < 0.3 ? { tippedAtDeg: safeRound(uprightAtDeg, 10) } : maxDispMm > 3 ? { slidAtDeg: safeRound(stoodAtDeg, 10) } : {}) } : {}),
      ...(tr.action === "spin" && !targetJoint ? { turns: safeRound(turned, 100) } : {}),
      ...(peakEffort > 0 ? { peakEffort: safeRound(peakEffort, 1000) } : {}),
      tippedOver,
      toppled,
      cameOff,
      fell,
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
      totalProps,
      passed,
      notes,
      ...(script ? { script } : {}),
    };
    // What was measured of an action that never began, or that the solver lost, is not how it went.
    const said = !poseResolved.found || bound.problems.length ? "It could not be done." : diverged ? "It could not be worked out." : sayResult(scene, tr, report);
    return { ...report, said };
  }

  function setScriptInput(id: string, value: number | boolean) {
    if (!scriptRuntime) return;
    // Exclusive control ownership: firing a scripted action button releases any active manual Hold/drag.
    if (typeof value === "boolean" && value) grabState = null;
    scriptRuntime.setInput(id, value);
    restTicks = 0;
  }

  function scriptCheckNames(): string[] {
    if (!scriptRuntime || scriptRuntime.compileError) return [];
    return scriptRuntime.getCheckNames();
  }

  function runScriptChecks(name?: string, onProgress?: (report: ScriptCheckReport) => void): ScriptCheckReport[] {
    if (!scene.script || !scriptRuntime) return [];
    if (scriptRuntime.compileError) {
      const rep: ScriptCheckReport = {
        name: scene.script.name,
        passed: false,
        durationMs: 0,
        readouts: {},
        peakScriptForceN: 0,
        peakScriptTorqueNm: 0,
        teleported: false,
        diverged: false,
        error: scriptRuntime.compileError,
        notes: [scriptRuntime.compileError],
      };
      onProgress?.(rep);
      return [rep];
    }

    const declaredChecks = scriptRuntime.getChecks();
    let indices = declaredChecks.map((_, idx) => idx);
    if (name !== undefined && name !== "") {
      const exact = indices.filter((idx) => declaredChecks[idx]?.name === name);
      indices = exact.length ? exact : indices.filter((idx) => declaredChecks[idx]?.name?.toLowerCase() === name.toLowerCase());
      if (indices.length === 0) return [];
    }

    const reports: ScriptCheckReport[] = [];
    for (const idx of indices) {
      const specMeta = declaredChecks[idx];
      const checkName = String(specMeta?.name ?? `check_${idx + 1}`);
      const durationMs = Math.max(0, Number.isFinite(specMeta?.durationMs) ? Number(specMeta!.durationMs) : 2000);
      const settleMs = Math.max(0, Number.isFinite(specMeta?.settleMs) ? Number(specMeta!.settleMs) : 0);
      const poseRef = specMeta?.pose ?? defaultPoseId;
      const notes: string[] = [];

      const poseResolved = resolvePose(poseRef);
      if (!poseResolved.found) {
        const err = `Unknown spawn pose "${poseRef}"`;
        const rep: ScriptCheckReport = {
          name: checkName,
          passed: false,
          durationMs,
          readouts: {},
          peakScriptForceN: 0,
          peakScriptTorqueNm: 0,
          teleported: false,
          diverged: false,
          error: err,
          notes: [err],
        };
        onProgress?.(rep);
        reports.push(rep);
        continue;
      }

      // Fresh pure-physics settle, followed by clean module re-instantiation + init(w).
      reset(settleMs, poseResolved.id);
      const liveSpec = scriptRuntime.getCheckAt(idx) ?? specMeta;
      let diverged = resetCount > 0 || hasNonFiniteState() || peakContactForceN > 1e6;
      if (diverged) {
        notes.push(
          resetCount > 0
            ? `Simulation diverged during settle (${resetCount} MuJoCo auto-reset${resetCount === 1 ? "" : "s"})`
            : "Simulation diverged during settle",
        );
      }

      let errMsg: string | undefined = scriptRuntime.error ?? undefined;
      if (errMsg) notes.push(errMsg);

      if (!diverged && !errMsg && liveSpec?.inputs) {
        for (const [k, v] of Object.entries(liveSpec.inputs)) {
          setScriptInput(k, v);
        }
      }

      const schedule = (liveSpec?.schedule ?? [])
        .filter((ev) => ev && Number.isFinite(ev.atMs) && ev.atMs >= 0)
        .map((ev) => ({ tick: Math.round(ev.atMs / (baseDt * 1000)), ev }))
        .sort((a, b) => a.tick - b.tick);

      const readoutStats: Record<string, { min: number; max: number; last: number }> = {};
      const recordStats = () => {
        for (const r of scriptRuntime.getReadouts()) {
          const cur = readoutStats[r.id];
          if (!cur) readoutStats[r.id] = { min: r.value, max: r.value, last: r.value };
          else {
            if (r.value < cur.min) cur.min = r.value;
            if (r.value > cur.max) cur.max = r.value;
            cur.last = r.value;
          }
        }
      };
      recordStats();

      const totalTicks = Math.round(durationMs / (baseDt * 1000));
      let nextEv = 0;
      for (let t = 0; !diverged && !errMsg && t < totalTicks; t++) {
        if (nextEv < schedule.length && schedule[nextEv]!.tick <= t) {
          scriptRuntime.beginTick();
          while (nextEv < schedule.length && schedule[nextEv]!.tick <= t) {
            const { ev } = schedule[nextEv++]!;
            if (ev.inputs) {
              for (const [k, v] of Object.entries(ev.inputs)) setScriptInput(k, v);
            }
            if (ev.hasRun) {
              try {
                scriptRuntime.runScheduleEvent(idx, ev.scheduleIndex);
              } catch (e) {
                errMsg = e instanceof Error ? e.message : String(e);
                notes.push(errMsg);
                break;
              }
            }
          }
        }
        if (errMsg) {
          scriptRuntime.endTick();
          break;
        }

        step(1);
        recordStats();

        if (scriptRuntime.error) {
          errMsg = scriptRuntime.error;
          notes.push(errMsg);
          break;
        }
        if (resetCount > 0 || hasNonFiniteState() || peakContactForceN > 1e6) {
          diverged = true;
          notes.push(
            resetCount > 0
              ? `Simulation diverged (${resetCount} MuJoCo auto-reset${resetCount === 1 ? "" : "s"})`
              : `Simulation diverged (peak contact force ${Number.isFinite(peakContactForceN) ? `${peakContactForceN.toFixed(1)} N` : "non-finite"})`,
          );
          break;
        }
      }

      const finalSnap = snapshot();
      const readoutsObj: Record<string, { label: string; value: number; unit: string }> = {};
      for (const r of scriptRuntime.getReadouts()) {
        readoutsObj[r.id] = { label: r.label, value: r.value, unit: r.unit };
      }

      let teleported = scriptRuntime.teleported;
      let passed = !diverged && !errMsg && !teleported;
      if (passed && (liveSpec?.hasCheck || liveSpec?.invalidCheck)) {
        const outcome = scriptRuntime.evaluateCheck(idx, {
          t: d.time,
          durationMs,
          readouts: readoutsObj,
          readoutStats,
          bodies: finalSnap.bodies,
          joints: finalSnap.joints,
          peakScriptForceN: scriptRuntime.peakScriptForceN,
          peakScriptTorqueNm: scriptRuntime.peakScriptTorqueNm,
          peakActuatorForceN: scriptRuntime.peakActuatorForceN,
          peakActuatorTorqueNm: scriptRuntime.peakActuatorTorqueNm,
          peakContactForceN,
          teleported,
          diverged,
        });
        passed = outcome.passed;
        if (outcome.error) errMsg = outcome.error;
        for (const n of outcome.notes) notes.push(n);
        if (scriptRuntime.teleported) {
          teleported = true;
          passed = false;
        }
      }

      if (teleported) {
        notes.push("Simulation state (qpos/qvel) was mutated outside MuJoCo physics");
      }

      const safeRound = (v: number, scale: number) => (Number.isFinite(v) ? Math.round(v * scale) / scale : 0);
      const report: ScriptCheckReport = {
        name: checkName,
        passed,
        durationMs,
        readouts: readoutsObj,
        peakScriptForceN: safeRound(scriptRuntime.peakScriptForceN, 1000),
        peakScriptTorqueNm: safeRound(scriptRuntime.peakScriptTorqueNm, 10000),
        ...(scriptRuntime.peakActuatorForceN > 0 ? { peakActuatorForceN: safeRound(scriptRuntime.peakActuatorForceN, 1000) } : {}),
        ...(scriptRuntime.peakActuatorTorqueNm > 0 ? { peakActuatorTorqueNm: safeRound(scriptRuntime.peakActuatorTorqueNm, 10000) } : {}),
        ...(scriptRuntime.gravityOverride ? { gravityOverride: scriptRuntime.gravityOverride } : {}),
        ...(scriptRuntime.windOverride ? { windOverride: scriptRuntime.windOverride } : {}),
        ...(scriptRuntime.eqToggled.length > 0 ? { eqToggled: scriptRuntime.eqToggled } : {}),
        ...(scriptRuntime.stopsSet.length > 0 ? { stopsSet: scriptRuntime.stopsSet } : {}),
        teleported,
        diverged,
        ...(errMsg ? { error: errMsg } : {}),
        notes,
      };
      onProgress?.(report);
      reports.push(report);
    }
    return reports;
  }

  function close() {
    scriptRuntime?.dispose();
    jacpBuf.delete();
    jacrBuf.delete();
    force6Buf.delete();
    rayGeom.delete();
    d.delete();
    model.delete();
  }

  return {
    model,
    data: d,
    initialPenetrations,
    overlaps: (mm) => detectInitialPenetrations(mm, mm),
    posePenetrations,
    reset,
    rest,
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
    act,
    leanTo,
    runTrial,
    setScriptInput,
    scriptCheckNames,
    runScriptChecks,
    close,
  };
}

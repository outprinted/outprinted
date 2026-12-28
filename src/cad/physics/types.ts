/**
 * Shared types for MuJoCo rigid-body & articulated mechanism physics (`Try it`
 * viewport and headless `check_physics` MCP trials). All CAD coordinates are
 * in mm, masses in g, inertias in g*mm^2, and hinge angles in degrees until
 * compiled to SI units (m, kg, rad) inside the MJCF compiler.
 */

import type { FlexBandSpec } from "../flex";
import type { MountedHost } from "../host";
import type { Laid } from "./layout";

export type Vec3 = [number, number, number];
export type Quat4 = [number, number, number, number];
type Friction3 = [number, number, number];

export type CollisionPrimitive =
  | { kind: "box"; pos: Vec3; size: Vec3; eulerDeg?: Vec3; quat?: Quat4; friction?: Friction3 }
  | { kind: "cylinder"; pos: Vec3; radius: number; halfHeight: number; eulerDeg?: Vec3; quat?: Quat4; friction?: Friction3 }
  | { kind: "capsule"; pos: Vec3; radius: number; halfHeight: number; eulerDeg?: Vec3; quat?: Quat4; friction?: Friction3 }
  | { kind: "sphere"; pos: Vec3; radius: number; friction?: Friction3 };

export interface CollisionHull {
  name: string;
  vertsB64: string;
  facesB64: string;
  vertCount: number;
  triCount: number;
}

interface SolidPhysicsMeta {
  solid: number;
  name: string;
  bought: boolean;
  fixedHint: boolean;
  massG: number;
  com: Vec3;
  diagInertiaGmm2: Vec3;
  inertiaQuat: Quat4;
  inertiaWorldGmm2?: [number, number, number, number, number, number];
  box: [number, number, number, number, number, number] | null;
  primitive: CollisionPrimitive | null;
}

interface DeclaredCollisionSpec {
  mode: "auto" | "convex" | "coacd" | "primitives";
  primitives?: CollisionPrimitive[];
  threshold?: number;
  maxConvexHull?: number;
}

export interface DeclaredRigidBody {
  id: string;
  label: string;
  solids: number[];
  collisionExcludedSolids?: number[];
  collisionExcludedLabels?: string[];
  massG: number;
  massMeasured: boolean;
  com: Vec3;
  diagInertiaGmm2: Vec3;
  inertiaQuat: Quat4;
  fixed: boolean;
  friction: Friction3 | null;
  collision: DeclaredCollisionSpec;
}

export interface DeclaredJoint {
  id: string;
  label: string;
  kind: "hinge" | "slide" | "ball";
  child: string;
  parent: string | null;
  axis: Vec3;
  anchor: Vec3;
  /** Degrees for hinge, mm for slide. */
  range: [number, number] | null;
  damping: number;
  stiffness: number;
  springref: number;
  /** Dry friction the program gives it, N·m on a hinge and N on a slide. */
  frictionloss: number;
  /** The pin a hinge turns on, where the program gives no friction: it rubs in its hole as hard as the two are pressed on each other, which the solver finds as it goes. */
  pin?: { radiusMm: number; friction: number };
  collideParent: boolean;
}

export interface DeclaredCoupling {
  id: string;
  label: string;
  driver: string;
  follower: string;
  /** Scalar ratio `q_follower = offset + ratio * q_driver` (deg/deg, mm/mm, or mm/deg for hinge->slide). */
  ratio: number;
  offset: number;
  error?: string | null;
}

interface DeclaredContactPair {
  a: string;
  b: string;
  friction: Friction3 | null;
  margin: number;
}

/** The place a part is tried in, round it: what it stands on and all that stands there is met where it is drawn (`furniture.ts`). */
export type SettingKind = "studio" | "desk" | "kitchen" | "table" | "workbench" | "garden" | "playroom" | "wall" | "shelf";

/** What a prop is drawn as, over the plain shape the physics has of it; what each comes as (its size, its weight) is `THINGS` in build123d/physics.py. */
export type PropLook = "plain" | "mug" | "glass" | "bottle" | "can" | "plate" | "book" | "phone" | "laptop" | "pencil" | "coin" | "ball" | "block" | "apple" | "plant" | "lamp";

/** What a readout reads: how far it leans, how fast it goes, how far it is from where it started, how high it is, how far its joint has turned or slid, how often it has gone round, how hard it is pressed on, or how hard the action pushes or turns it. */
const MEASURES = ["tilt", "speed", "distance", "height", "joint", "turns", "force", "effort"] as const;
export type Measure = (typeof MEASURES)[number];

/** What stands in for a body where a readout is of the surface the part stands on, which leans while it is tilted. */
export const SURFACE = "surface";

/** A number shown live over the stage while the part is tried ("Base tilt 11°"). */
export interface DeclaredReadout {
  id: string;
  label: string;
  measure: Measure;
  /** The body, prop or joint it is read of, by its id, or `SURFACE`. */
  of: string;
}

/** Tessellated triangle mesh for a custom CAD `prop(shape)` in local body mm coordinates (centered at COM). */
export interface PropMesh {
  vertsB64: string;
  facesB64: string;
  vertCount: number;
  triCount: number;
}

export interface DeclaredProp {
  id: string;
  label: string;
  look?: PropLook;
  kind: "box" | "cylinder" | "capsule" | "sphere" | "mesh";
  pos: Vec3;
  eulerDeg: Vec3;
  size: number[];
  massG: number;
  color: string;
  fixed: boolean;
  friction: Friction3 | null;
  /** It stands on the floor to begin with, or on another that does: nothing the part is given to hold. Until the scene is compiled, its `pos` is measured from there. */
  standing?: true;
  /** What else of it things meet, in its own coordinates: a mug's handle, which a hook goes through. */
  more?: CollisionPrimitive[];
  /** Custom CAD prop visual mesh (local mm, centered at COM) when `kind === "mesh"`. */
  mesh?: PropMesh;
  /** Collision mode for custom CAD mesh props (`"convex"` default, or `"coacd"` for concave shapes). */
  collision?: "convex" | "coacd";
  /** Compiled convex collision hulls for `kind === "mesh"` props. */
  hulls?: CollisionHull[];
  /** Principal inertia tensor in g*mm^2 and inertia frame quaternion for `kind === "mesh"` props. */
  diagInertiaGmm2?: Vec3;
  inertiaQuat?: Quat4;
  /** Local bounding box [minX, minY, minZ, maxX, maxY, maxZ] in mm for `kind === "mesh"` props. */
  boxMm?: [number, number, number, number, number, number];
}

/** Named MuJoCo `<site>` attached to a rigid body (or world when `body === null`) in CAD mm coordinates. */
export interface DeclaredSite {
  id: string;
  name: string;
  body: string | null;
  pos: Vec3;
  sizeMm: number;
  color: string;
}

/** Spatial tendon routed through named sites (cables, bungees, slings, catapults). */
export interface DeclaredTendon {
  id: string;
  name: string;
  sites: string[];
  stiffness: number;
  damping: number;
  restLengthMm: number | null;
  rangeMm: [number, number] | null;
  widthMm: number;
  color: string;
}

/** MuJoCo actuator attached to a joint or tendon. */
export interface DeclaredActuator {
  id: string;
  name: string;
  kind: "motor" | "position" | "velocity";
  target: string;
  targetKind: "joint" | "tendon";
  gear: number;
  kp?: number;
  kv?: number;
  ctrlRange: [number, number] | null;
  forceRange: [number, number] | null;
}

/** MuJoCo sensor reading live physical state via `d.sensordata`. */
export interface DeclaredSensor {
  id: string;
  name: string;
  kind: "touch" | "force" | "torque" | "framepos" | "framequat" | "velocimeter" | "gyro" | "accelerometer" | "jointpos" | "jointvel" | "tendonlen";
  target: string;
}

/** Validated raw MJCF XML fragment injected into a body (`inside = bodyId`) or top-level `<mujoco>` (`inside = null`). */
export interface DeclaredMjcfFragment {
  id: string;
  xml: string;
  inside: string | null;
}

/** Interactive control registered dynamically by a project's `sim.js`. */
export type SimControl =
  | { kind: "button"; id: string; label: string; toggle?: boolean; active: boolean }
  | { kind: "slider"; id: string; label: string; min: number; max: number; step?: number; value: number; unit?: string };

/** Pure-data 3D debug/telemetry drawing primitive emitted by `sim.js` (`w.draw.*`), rendered by both Three.js and C++ `look()`. */
export type SimDrawCmd =
  | { kind: "arrow"; fromM: Vec3; toM: Vec3; color: string; radiusMm?: number; label?: string }
  | { kind: "line"; pointsM: Vec3[]; color: string; width?: number }
  | { kind: "ring"; centerM: Vec3; normal: Vec3; radiusMm: number; color: string }
  | { kind: "sphere"; centerM: Vec3; radiusMm: number; color: string; alpha?: number }
  | { kind: "label"; posM: Vec3; text: string; color: string };

/** Scripted simulation source loaded from a project file (default `sim.js`). */
export interface CompiledScript {
  name: string;
  source: string;
}

/** Headless verification report for one scripted check exported by `sim.js`. */
export interface ScriptCheckReport {
  name: string;
  passed: boolean;
  durationMs: number;
  /** Final values of all `w.show(...)` readouts at end of check. */
  readouts: Record<string, { label: string; value: number; unit: string }>;
  /** Peak script-applied force (N) and torque (N·m) disclosed for physical honesty. */
  peakScriptForceN: number;
  peakScriptTorqueNm: number;
  /** Peak solved MuJoCo actuator force (N) and torque (N·m) when actuators exerted effort. */
  peakActuatorForceN?: number;
  peakActuatorTorqueNm?: number;
  /** Non-default gravity vector (m/s^2) when `w.setGravity(...)` overrode scene gravity. */
  gravityOverride?: Vec3;
  /** Peak non-default wind vector (m/s) when `w.setWind(...)` overrode initial wind. */
  windOverride?: Vec3;
  /** Unique MuJoCo equality constraint names toggled via `w.setEqActive(...)`. */
  eqToggled?: string[];
  /** Joints given stops of the script's own via `w.setJointRange(...)`. */
  stopsSet?: string[];
  /** True if `qpos` or `qvel` was mutated directly outside MuJoCo physics ("moved by the program"). */
  teleported: boolean;
  diverged: boolean;
  error?: string;
  notes: string[];
}

interface TrialExpectation {
  max_tilt_deg?: number;
  min_tilt_deg?: number;
  max_drop_mm?: number;
  min_displacement_mm?: number;
  max_displacement_mm?: number;
  min_travel?: number;
  returns_within?: number;
  retained_count?: number;
  joint_final_min?: number;
  joint_final_max?: number;
  observed_final_min?: number;
  observed_final_max?: number;
  max_contact_force_n?: number;
  stalled?: boolean;
}

export interface DeclaredSpawnPose {
  id: string;
  name: string;
  default: boolean;
  poses: Record<string, { offsetMm: Vec3; rotDeg: Vec3 }>;
  /** Unregistered, unknown, fixed, or jointed targets flagged during Python/TS validation. */
  invalidTargets?: string[];
}

/** What can be done to a part as it is tried. `src/cad/physics/actions.ts` has each one's amount. */
const TRIAL_ACTIONS = ["drop", "lift", "push", "pull", "press", "turn", "drive", "tilt", "bump", "shake", "slide", "spin"] as const;
export type TrialAction = (typeof TRIAL_ACTIONS)[number];

export interface DeclaredTrial {
  id: string;
  name: string;
  action: TrialAction;
  target: string | null;
  observe?: string | null;
  /** Preserved when Python received an unregistered CAD object as `target=...`. */
  targetError?: string | null;
  observeError?: string | null;
  forceN: number | null;
  dir: Vec3 | null;
  torqueNm: number | null;
  targetDeg?: number | null;
  targetMm?: number | null;
  maxTorqueNm?: number | null;
  maxForceN?: number | null;
  speed?: number | null;
  durationMs: number;
  settleMs: number;
  runMs: number;
  spawnPose?: string | null;
  /** Lets the person set the action's amount from the stage, between `min` and `max` in that amount's own unit. */
  slider?: { label: string; min: number; max: number } | null;
  /** Where the action is applied and its mark stands: a point of the part as it is built (mm), or a body or prop by its id. */
  at?: Vec3 | string | null;
  /** The body a point `at` is of, where that is not the one the action is done to. */
  atOf?: string | null;
  /** The body held still in place until the action finishes and everything comes to rest. */
  steady?: string | null;
  steadyError?: string | null;
  /** The program declared none, and this one was worked out from the part (`workedOutTrials`). */
  workedOut?: boolean;
  expect: (TrialExpectation & Record<string, unknown>) | null;
}

export interface DeclaredPhysics {
  declared: boolean;
  /** What the program calls the whole of what it shows. */
  called?: string;
  material: string;
  infill: number;
  scene?: {
    floorZ?: number;
    gravity?: Vec3;
    friction?: Friction3;
    setting?: SettingKind;
    script?: string;
  };
  solids: SolidPhysicsMeta[];
  bodies?: DeclaredRigidBody[];
  joints?: DeclaredJoint[];
  couplings?: DeclaredCoupling[];
  pairs?: DeclaredContactPair[];
  props?: DeclaredProp[];
  sites?: DeclaredSite[];
  tendons?: DeclaredTendon[];
  actuators?: DeclaredActuator[];
  sensors?: DeclaredSensor[];
  mjcfFragments?: DeclaredMjcfFragment[];
  trials?: DeclaredTrial[];
  spawnPoses?: DeclaredSpawnPose[];
  readouts?: DeclaredReadout[];
  warnings?: string[];
  validationErrors?: string[];
}

export interface CompiledBody {
  id: string;
  label: string;
  solids: number[];
  collisionExcludedSolids?: number[];
  collisionExcludedLabels?: string[];
  massG: number;
  massMeasured: boolean;
  com: Vec3;
  diagInertiaGmm2: Vec3;
  inertiaQuat: Quat4;
  fixed: boolean;
  friction: Friction3 | null;
  collisionKind: "primitives" | "coacd" | "convex";
  primitives: CollisionPrimitive[];
  hulls: CollisionHull[];
  hullVolumeRatio?: number;
  decomposeCached?: boolean;
  /** The box round it as it is built, low corner then high, mm; none where no solid of it has one. */
  boxMm: [number, number, number, number, number, number] | null;
  /** Default grip point on a hinged body as it is built, mm (handle.ts). */
  handle?: Vec3;
  /** Initial world frame origin of this MuJoCo body (mm) at t=0. */
  restPos: Vec3;
  /** Parent body id when attached via joint (null for free/world-fixed root bodies). */
  parentId: string | null;
}

export interface InitialPenetration {
  /** The two by their ids, and by what they are called. */
  between: [string, string];
  bodyA: string;
  bodyB: string;
  geomA: string;
  geomB: string;
  penetrationMm: number;
}

/** A wall: a point of its face, mm, and which way that face looks, level. */
export interface Wall {
  at: Vec3;
  toward: Vec3;
}

export interface CompiledPhysicsScene {
  build: string;
  declared: boolean;
  material: string;
  infill: number;
  floorZ: number;
  gravity: Vec3;
  defaultFriction: Friction3;
  timestep: number;
  /** Adaptive contact solref time constant (s), scaled from thinnest scene feature (0.0002 s at <=1 mm to 0.0012 s at >=3 mm). */
  contactSolrefTime?: number;
  solidCount: number;
  bodies: CompiledBody[];
  joints: DeclaredJoint[];
  couplings: DeclaredCoupling[];
  pairs: DeclaredContactPair[];
  props: DeclaredProp[];
  sites?: DeclaredSite[];
  tendons?: DeclaredTendon[];
  actuators?: DeclaredActuator[];
  sensors?: DeclaredSensor[];
  mjcfFragments?: DeclaredMjcfFragment[];
  script?: CompiledScript;
  trials: DeclaredTrial[];
  spawnPoses: DeclaredSpawnPose[];
  setting: SettingKind;
  /** Where that place is laid round it, by which it is drawn and the solver's room is made (`furniture.ts`). */
  laid: Laid;
  /** What it hangs on in `wall`; elsewhere the wall behind it, where the place has one it can get to. */
  wall?: Wall;
  /** Stationary mounting surface (`have=True, fixed=True` desk/table/workbench/shelf) extended seamlessly across Try it. */
  host?: MountedHost;
  /** Pinned-end flexible child solids whose visual mesh bends smoothly with live MuJoCo slide deflection. */
  flexBands?: FlexBandSpec[];
  readouts: DeclaredReadout[];
  mjcf: string;
  warnings: string[];
  validationErrors?: string[];
  /** Body ordering matching MuJoCo `d.xpos` indices from 1 on; the board a surface leans or shakes on, and the room, come after them. */
  mjBodyIds: string[];
}

export interface BodyTelemetry {
  id: string;
  label: string;
  tiltDeg: number;
  displacementMm: number;
  posMm: Vec3;
}

export interface JointTelemetry {
  id: string;
  label: string;
  kind: "hinge" | "slide" | "ball";
  /** Degrees for hinge, mm for slide. */
  value: number;
  range: [number, number] | null;
}

export interface PhysicsTrialReport {
  id: string;
  name: string;
  action: TrialAction;
  target: string | null;
  /** What happened, in a sentence for the person. */
  said: string;
  initialPenetrations: InitialPenetration[];
  /** Both of the target's own up from that of the surface it stands on, whichever way it was given: a phone in its cradle has them from the first. */
  peakTiltDeg: number;
  finalTiltDeg: number;
  maxDisplacementMm: number;
  finalDropMm: number;
  /** The fastest its middle went, m/s, over the surface it stands on. */
  peakSpeedMps: number;
  /** The most the surface leaned, and the lean the part first gave way at: by tipping over, or by sliding or rolling off. A tilt alone has them. */
  leanDeg?: number;
  tippedAtDeg?: number;
  slidAtDeg?: number;
  /** How often a free part went round, where it is spun. */
  turns?: number;
  /** The hardest a push along or a turn had to be, N or N·m. */
  peakEffort?: number;
  tippedOver: boolean;
  /** What of the part held things up and tipped over with them, by its ids; the target's own is `tippedOver`. */
  toppled: string[];
  /** The target is a prop the part had, and has no more. */
  cameOff: boolean;
  /** The parts and props that went over the edge of what they stood on, by their ids. What is measured of one ends there. */
  fell: string[];
  /** The hardest it was pressed at one point, N. Of a knock it is the solver's own: the time a knock takes is that of its step, whatever the part is of. */
  peakContactForceN: number;
  jointMin: number | null;
  jointMax: number | null;
  jointFinal: number | null;
  observedJointId?: string | null;
  observedJointLabel?: string | null;
  observedJointFinal?: number | null;
  stalled?: boolean;
  /** How many props it holds in the end; null with none in the scene. */
  retainedProps: number | null;
  /** How many were its to hold: what it is given (`givenToHold`) that did not just lie elsewhere, and at least what the program asks it to hold and what it caught. */
  totalProps: number;
  passed: boolean | null;
  /** Why it did not pass, and what was off in how it was played. */
  notes: string[];
  /** What sim.js did to the scene meanwhile: for who wrote it to know, and no reason for how it came out. */
  script?: string;
}

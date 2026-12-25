/**
 * Shared types for MuJoCo rigid-body & articulated mechanism physics (`Try it`
 * viewport and headless `check_physics` MCP trials). All CAD coordinates are
 * in mm, masses in g, inertias in g*mm^2, and hinge angles in degrees until
 * compiled to SI units (m, kg, rad) inside the MJCF compiler.
 */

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
  frictionloss: number;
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

export interface DeclaredProp {
  id: string;
  label: string;
  kind: "box" | "cylinder" | "capsule" | "sphere";
  pos: Vec3;
  eulerDeg: Vec3;
  size: number[];
  massG: number;
  color: string;
  fixed: boolean;
  friction: Friction3 | null;
}

interface TrialExpectation {
  max_tilt_deg?: number;
  min_tilt_deg?: number;
  max_drop_mm?: number;
  min_displacement_mm?: number;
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

export interface DeclaredTrial {
  id: string;
  name: string;
  action: "drop" | "push" | "pull" | "press" | "turn" | "drive";
  target: string | null;
  observe?: string | null;
  /** Preserved when Python received an unregistered CAD object as `target=...`. */
  targetError?: string | null;
  observeError?: string | null;
  forceN: number | null;
  dir: Vec3 | null;
  point: Vec3 | null;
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
  expect: (TrialExpectation & Record<string, unknown>) | null;
}

export interface DeclaredPhysics {
  declared: boolean;
  material: string;
  infill: number;
  scene?: {
    floorZ?: number;
    gravity?: Vec3;
    friction?: Friction3;
  };
  solids: SolidPhysicsMeta[];
  bodies?: DeclaredRigidBody[];
  joints?: DeclaredJoint[];
  couplings?: DeclaredCoupling[];
  pairs?: DeclaredContactPair[];
  props?: DeclaredProp[];
  trials?: DeclaredTrial[];
  spawnPoses?: DeclaredSpawnPose[];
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
  decomposeMs?: number;
  decomposeCached?: boolean;
  /** Initial world frame origin of this MuJoCo body (mm) at t=0. */
  restPos: Vec3;
  /** Parent body id when attached via joint (null for free/world-fixed root bodies). */
  parentId: string | null;
}

export interface InitialPenetration {
  bodyA: string;
  bodyB: string;
  geomA: string;
  geomB: string;
  penetrationMm: number;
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
  trials: DeclaredTrial[];
  spawnPoses: DeclaredSpawnPose[];
  mjcf: string;
  warnings: string[];
  validationErrors?: string[];
  /** Body ordering matching MuJoCo `d.xpos` indices 1..nbody-1. */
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
  action: DeclaredTrial["action"];
  target: string | null;
  initialPenetrations: InitialPenetration[];
  peakTiltDeg: number;
  finalTiltDeg: number;
  maxDisplacementMm: number;
  finalDropMm: number;
  tippedOver: boolean;
  peakContactForceN: number;
  jointMin: number | null;
  jointMax: number | null;
  jointFinal: number | null;
  observedJointId?: string | null;
  observedJointLabel?: string | null;
  observedJointFinal?: number | null;
  stalled?: boolean;
  retainedProps: number | null;
  totalProps: number;
  passed: boolean | null;
  notes: string[];
}

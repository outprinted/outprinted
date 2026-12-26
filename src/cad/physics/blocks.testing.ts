import { placeOf } from "./layout";
import { compileMjcf } from "./mjcf";
import type { CollisionPrimitive, CompiledBody, CompiledPhysicsScene, DeclaredCoupling, DeclaredJoint, DeclaredProp, DeclaredReadout, DeclaredSpawnPose, DeclaredTrial, SettingKind, TrialAction, Vec3, Wall } from "./types";

/** Scenes of blocks and rollers for the solver's tests, put together without a build. */

export const G = 9.81;
/** The friction all of them have. */
export const MU = 0.5;

export const block = (id: string, size: Vec3, at: Vec3, massG: number, over: Partial<CompiledBody> = {}): CompiledBody => {
  const [x, y, z] = size;
  return body(id, { kind: "box", pos: at, size: [x / 2, y / 2, z / 2] }, at, massG, [(massG * (y * y + z * z)) / 12, (massG * (x * x + z * z)) / 12, (massG * (x * x + y * y)) / 12], [at[0] - x / 2, at[1] - y / 2, at[2] - z / 2, at[0] + x / 2, at[1] + y / 2, at[2] + z / 2], over);
};

/** A cylinder lying along y. */
export const roller = (id: string, d: number, long: number, at: Vec3, massG: number, over: Partial<CompiledBody> = {}): CompiledBody => {
  const across = (massG * (3 * (d / 2) ** 2 + long * long)) / 12;
  return body(id, { kind: "cylinder", pos: at, radius: d / 2, halfHeight: long / 2, eulerDeg: [90, 0, 0] }, at, massG, [across, (massG * (d / 2) ** 2) / 2, across], [at[0] - d / 2, at[1] - long / 2, at[2] - d / 2, at[0] + d / 2, at[1] + long / 2, at[2] + d / 2], over);
};

function body(id: string, shape: CollisionPrimitive, com: Vec3, massG: number, diagInertiaGmm2: Vec3, boxMm: CompiledBody["boxMm"], over: Partial<CompiledBody>): CompiledBody {
  return { id, label: id, solids: [], massG, massMeasured: false, com, diagInertiaGmm2, inertiaQuat: [1, 0, 0, 0], fixed: false, friction: null, collisionKind: "primitives", primitives: [shape], hulls: [], boxMm, restPos: com, parentId: null, ...over };
}

/** The same boxes as pieces of a shape that is no box: what a build's solids are split into. */
export function pieces(id: string, boxes: [size: Vec3, at: Vec3][], massG: number, over: Partial<CompiledBody> = {}): CompiledBody {
  const b64 = (a: Float32Array | Uint32Array) => Buffer.from(a.buffer).toString("base64");
  const faces = b64(new Uint32Array([0, 2, 1, 1, 2, 3, 4, 5, 6, 5, 7, 6, 0, 1, 4, 1, 5, 4, 2, 6, 3, 3, 6, 7, 0, 4, 2, 2, 4, 6, 1, 3, 5, 3, 7, 5]));
  const hulls = boxes.map(([size, at], k) => ({ name: `${id}_${k}`, vertsB64: b64(new Float32Array([...Array(8).keys()].flatMap((i) => at.map((c, n) => c + (size[n]! / 2) * (i & (1 << n) ? 1 : -1))))), facesB64: faces, vertCount: 8, triCount: 12 }));
  return { ...block(id, boxes[0]![0], boxes[0]![1], massG), collisionKind: "convex", primitives: [], hulls, ...over };
}

export const joint = (id: string, child: string, parent: string | null, anchor: Vec3, over: Partial<DeclaredJoint> = {}): DeclaredJoint => ({ id, label: id, kind: "hinge", child, parent, axis: [0, 1, 0], anchor, range: null, damping: 0, stiffness: 0, springref: 0, frictionloss: 0, collideParent: false, ...over });

export function scene(bodies: CompiledBody[], over: { joints?: DeclaredJoint[]; couplings?: DeclaredCoupling[]; readouts?: DeclaredReadout[]; props?: DeclaredProp[]; setting?: SettingKind; /** What it hangs on. */ wall?: Wall; trials?: DeclaredTrial[]; spawnPoses?: DeclaredSpawnPose[] } = {}): CompiledPhysicsScene {
  const [setting, trials] = [over.setting ?? "studio", over.trials ?? []];
  const stands = { floorZ: 0, gravity: [0, 0, -G] as Vec3, defaultFriction: [MU, 0.001, 0.0001] as Vec3, timestep: 0.001, contactSolrefTime: 0.0012, bodies, joints: over.joints ?? [], couplings: over.couplings ?? [], pairs: [], props: over.props ?? [] };
  const spawnPoses = over.spawnPoses ?? [];
  const of = { ...stands, setting, ...placeOf({ ...stands, setting, trials, spawnPoses }, over.wall) };
  return { ...of, ...compileMjcf(of), build: "", declared: true, material: "PLA", infill: 20, solidCount: 0, trials, spawnPoses, readouts: over.readouts ?? [], warnings: [] };
}

export const trial = (action: TrialAction, target: string, over: Partial<DeclaredTrial> = {}): DeclaredTrial => ({ id: "t", name: action, action, target, forceN: null, dir: [1, 0, 0], torqueNm: null, durationMs: 70, settleMs: 300, runMs: 1500, expect: null, ...over });

export const car = (readouts: DeclaredReadout[] = []) =>
  scene([block("hull", [100, 40, 20], [0, 0, 25], 60), roller("front", 30, 60, [35, 0, 15], 8, { parentId: "hull" }), roller("rear", 30, 60, [-35, 0, 15], 8, { parentId: "hull" })], {
    joints: [joint("front_axle", "front", "hull", [35, 0, 15]), joint("rear_axle", "rear", "hull", [-35, 0, 15])],
    readouts,
  });

import type { BuildState } from "../../engine/build/state";
import { getBlob } from "../../store/blobs";
import { projectFile } from "../../store/project";
import { type Made, madeOf } from "../build123d/poses";
import type { FlexBandSpec } from "../flex";
import { detectMountedHost } from "../host";
import { solidsOf } from "../making/shape";
import { readMesh } from "../mesh/meshbin";
import { buildAllMesh, buildMesh } from "../read";
import { onScreen } from "../state";
import { workedOutTrials } from "./actions";
import { convexPieces, FINE, type Solid } from "./decompose";
import { handleOf } from "./handle";
import { aggregateSolidInertia, eulerDegToQuat } from "./inertia";
import { placeOf } from "./layout";
import { applyMassOverrides, compileMjcf, validateMjcfFragment } from "./mjcf";
import { goesWith } from "./mounted";
import { overlapsAtStart } from "./nodeRunner";
import { settingFor, wallBehind } from "./place";
import type {
  CollisionHull,
  CollisionPrimitive,
  CompiledBody,
  CompiledPhysicsScene,
  CompiledScript,
  DeclaredActuator,
  DeclaredCoupling,
  DeclaredJoint,
  DeclaredMjcfFragment,
  DeclaredPhysics,
  DeclaredProp,
  DeclaredRigidBody,
  DeclaredSensor,
  DeclaredSite,
  DeclaredSpawnPose,
  DeclaredTendon,
  PropMesh,
  Vec3,
} from "./types";

/**
 * Compiles the active CAD build's exact OCCT mass/inertia metadata, explicit
 * physics declarations (or, where the program makes none, a body for each piece
 * with what is bought for it, mounted.ts), and lazy cached CoACD convex hulls
 * into a complete `CompiledPhysicsScene` + MJCF XML.
 */

const DEFAULT_FRICTION: [number, number, number] = [0.5, 0.001, 0.0001];
const DEFAULT_GRAVITY: Vec3 = [0, 0, -9.81];
const TIMESTEP = 0.001;
/** Matches src/shared/reaches.ts and src/shared/published.ts so only scanned text JS/TS files can be loaded as sim scripts. */
const SCRIPT_EXT = /\.(?:m?js|cjs|ts)$/i;
/** How far under what hangs on a wall the console below it stands, mm: what drops from a hook lands on it, in sight. */
const UNDER_A_WALL = 240;

/** How far into each other the convex pieces of two bodies may be before they push apart hard, mm: a lid laid on its box is at 0.2 to 0.4. */
const SQUEEZED = 0.5;

function extractSolidMesh(
  positions: Float32Array,
  index: Uint32Array,
  groups: ReadonlyArray<{ start: number; count: number; body: number }>,
  solidIdx: number,
): { verts: Float32Array; faces: Uint32Array } | null {
  const remap = new Map<number, number>();
  const vList: number[] = [];
  const fList: number[] = [];

  for (const g of groups) {
    if (g.body !== solidIdx) continue;
    for (let i = g.start, end = g.start + g.count; i < end; i++) {
      const orig = index[i]!;
      let mapped = remap.get(orig);
      if (mapped === undefined) {
        mapped = vList.length / 3;
        remap.set(orig, mapped);
        vList.push(positions[orig * 3]!, positions[orig * 3 + 1]!, positions[orig * 3 + 2]!);
      }
      fList.push(mapped);
    }
  }
  if (fList.length < 12 || vList.length < 12) return null;
  return { verts: new Float32Array(vList), faces: new Uint32Array(fList) };
}

/** A body for all that move `together`, a number for each solid: a piece of the build with what is mounted on it, or some that are tried as one. */
function buildZeroConfigBodies(meta: DeclaredPhysics, { pieces, givesWay }: Made, together: readonly number[], mounted: boolean): DeclaredRigidBody[] {
  const printed = meta.solids.some((s) => !s.bought);
  const byPiece = new Map<number, typeof meta.solids>();
  for (const s of meta.solids) {
    // What stays put by design, beside what is made: the wall it hangs on, the rail it runs along.
    if (printed && s.bought && s.fixedHint) continue;
    const p = together[s.solid] ?? s.solid;
    const list = byPiece.get(p) ?? [];
    list.push(s);
    byPiece.set(p, list);
  }
  const bodies: DeclaredRigidBody[] = [];
  let idx = 0;
  for (const group of byPiece.values()) {
    idx++;
    const first = group[0]!;
    const agg = aggregateSolidInertia(group);
    const single = group.length === 1;
    const own = group.filter((s) => !s.bought);
    const names = [...new Map((own.length ? own : group.slice(0, 1)).map((s) => [pieces[s.solid] ?? s.solid, s.name || `Part ${idx}`])).values()];
    const bends = group.filter((s) => givesWay?.includes(s.solid));
    bodies.push({
      id: `body_${idx}`,
      label: names.length > 2 ? `${names[0]} and ${names.length - 1} more` : names.join(" and "),
      solids: group.map((s) => s.solid),
      massG: agg.massG,
      massMeasured: false,
      com: agg.com,
      diagInertiaGmm2: agg.diagInertiaGmm2,
      inertiaQuat: agg.inertiaQuat,
      fixed: mounted || group.every((s) => s.fixedHint),
      friction: null,
      collision:
        single && first.primitive
          ? { mode: "primitives", primitives: [first.primitive] }
          : { mode: "auto" },
      ...(bends.length && !single ? { collisionExcludedSolids: bends.map((s) => s.solid), collisionExcludedLabels: bends.map((s) => s.name) } : {}),
    });
  }
  return bodies;
}

/** The box round all of `solids`, as they are built. */
function boxRound(meta: DeclaredPhysics, solids: readonly number[]): CompiledBody["boxMm"] {
  const boxes = solids.flatMap((s) => meta.solids[s]?.box ?? []);
  if (!boxes.length) return null;
  const side = (k: number) => boxes.filter((_, i) => i % 6 === k);
  return [Math.min(...side(0)), Math.min(...side(1)), Math.min(...side(2)), Math.max(...side(3)), Math.max(...side(4)), Math.max(...side(5))];
}

/** What is fixed on the floor its program gives is no less there than what is loose on it. */
const standsOn = (box: CompiledBody["boxMm"], floorZ: number | undefined) => !!box && floorZ !== undefined && Math.abs(box[2] - floorZ) < 1;

function decodePropMesh(mesh: PropMesh): { verts: Float32Array; faces: Uint32Array } {
  const vb = Buffer.from(mesh.vertsB64, "base64");
  const fb = Buffer.from(mesh.facesB64, "base64");
  const vCopy = vb.buffer.slice(vb.byteOffset, vb.byteOffset + vb.byteLength);
  const fCopy = fb.buffer.slice(fb.byteOffset, fb.byteOffset + fb.byteLength);
  return {
    verts: new Float32Array(vCopy, 0, mesh.vertCount * 3),
    faces: new Uint32Array(fCopy, 0, mesh.triCount * 3),
  };
}

/** Exact vertical extents (mm) below and above a prop's origin given its XYZ Euler orientation. */
function propZExtentsMm(p: DeclaredProp): { below: number; above: number } {
  if (p.kind === "mesh") {
    const hasRot = Boolean(p.eulerDeg[0] || p.eulerDeg[1] || p.eulerDeg[2]);
    if (!hasRot) {
      if (p.boxMm) return { below: -p.boxMm[2], above: p.boxMm[5] };
      const hz = p.size[2] ?? 10;
      return { below: hz, above: hz };
    }
    const [w, x, y, z] = eulerDegToQuat(p.eulerDeg);
    const r20 = 2 * (x * z - w * y);
    const r21 = 2 * (y * z + w * x);
    const r22 = 1 - 2 * (x * x + y * y);
    if (p.mesh) {
      const { verts } = decodePropMesh(p.mesh);
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (let i = 0; i < verts.length; i += 3) {
        const vz = r20 * verts[i]! + r21 * verts[i + 1]! + r22 * verts[i + 2]!;
        if (vz < minZ) minZ = vz;
        if (vz > maxZ) maxZ = vz;
      }
      if (Number.isFinite(minZ) && Number.isFinite(maxZ)) return { below: -minZ, above: maxZ };
    }
    if (p.boxMm) {
      const [x0, y0, z0, x1, y1, z1] = p.boxMm;
      const minZ = (r20 >= 0 ? r20 * x0 : r20 * x1) + (r21 >= 0 ? r21 * y0 : r21 * y1) + (r22 >= 0 ? r22 * z0 : r22 * z1);
      const maxZ = (r20 >= 0 ? r20 * x1 : r20 * x0) + (r21 >= 0 ? r21 * y1 : r21 * y0) + (r22 >= 0 ? r22 * z1 : r22 * z0);
      return { below: -minZ, above: maxZ };
    }
    const hz = Math.abs(r20) * (p.size[0] ?? 10) + Math.abs(r21) * (p.size[1] ?? 10) + Math.abs(r22) * (p.size[2] ?? 10);
    return { below: hz, above: hz };
  }
  const hz = propHalfExtentZMm(p);
  return { below: hz, above: hz };
}

/** Exact vertical half-extent (mm) of a prop primitive given its XYZ Euler orientation. */
function propHalfExtentZMm(p: DeclaredProp): number {
  if (p.kind === "sphere") return p.size[0] ?? 5;
  const q = eulerDegToQuat(p.eulerDeg);
  const [w, x, y, z] = q;
  // Row 2 of rotation matrix from unit quaternion [w, x, y, z]:
  const r20 = Math.abs(2 * (x * z - w * y));
  const r21 = Math.abs(2 * (y * z + w * x));
  const r22 = Math.abs(1 - 2 * (x * x + y * y));
  if (p.kind === "box" || p.kind === "mesh") {
    return r20 * (p.size[0] ?? 10) + r21 * (p.size[1] ?? 10) + r22 * (p.size[2] ?? 10);
  }
  const rad = p.size[0] ?? 5;
  const hh = p.size[1] ?? 20;
  if (p.kind === "capsule") {
    return r22 * hh + rad;
  }
  // Cylinder: |u_z| * halfHeight + sqrt(1 - u_z^2) * radius.
  return r22 * hh + Math.sqrt(Math.max(0, 1 - r22 * r22)) * rad;
}

/** `props` with those marked that stand on the floor, or on others that do: they are beside the part, and not what it is given to hold. */
function beside(props: DeclaredProp[], floorZ: number): DeclaredProp[] {
  const half = (p: DeclaredProp) => (p.kind === "box" || p.kind === "mesh" ? Math.min(p.size[0] ?? 10, p.size[1] ?? 10) : (p.size[0] ?? 10));
  const stand = new Set<DeclaredProp>();
  for (const p of [...props].sort((a, b) => a.pos[2] - b.pos[2])) {
    const foot = p.pos[2] - propZExtentsMm(p).below;
    const under = (q: DeclaredProp) => Math.abs(q.pos[2] + propZExtentsMm(q).above - foot) < 1 && Math.hypot(p.pos[0] - q.pos[0], p.pos[1] - q.pos[1]) < half(p) + half(q);
    if (foot < floorZ + 0.4 || [...stand].some(under)) stand.add(p);
  }
  return props.map((p) => (stand.has(p) ? { ...p, standing: true } : p));
}

/** Minimum feature thickness (mm) across active collision shapes to calibrate contact compliance without thin-wall tunneling. */
function estimateMinFeatureThicknessMm(
  bodies: readonly CompiledBody[],
  solids: DeclaredPhysics["solids"],
  props: readonly DeclaredProp[],
): number {
  let minT = Infinity;
  for (const b of bodies) {
    if (b.primitives.length > 0) {
      for (const p of b.primitives) {
        if (p.kind === "box") {
          minT = Math.min(minT, p.size[0] * 2, p.size[1] * 2, p.size[2] * 2);
        } else if (p.kind === "cylinder" || p.kind === "capsule") {
          minT = Math.min(minT, p.radius * 2, p.halfHeight * 2);
        } else {
          minT = Math.min(minT, p.radius * 2);
        }
      }
    }
    if (b.hulls.length > 0) {
      const excl = new Set(b.collisionExcludedSolids ?? []);
      for (const sIdx of b.solids) {
        if (excl.has(sIdx)) continue;
        const box = solids[sIdx]?.box;
        if (!box) continue;
        const dx = Math.max(0.05, box[3] - box[0]);
        const dy = Math.max(0.05, box[4] - box[1]);
        const dz = Math.max(0.05, box[5] - box[2]);
        minT = Math.min(minT, dx, dy, dz);
      }
    }
  }
  for (const p of props) {
    if (p.kind === "box" || p.kind === "mesh") {
      minT = Math.min(minT, (p.size[0] ?? 10) * 2, (p.size[1] ?? 10) * 2, (p.size[2] ?? 10) * 2);
    } else if (p.kind === "cylinder" || p.kind === "capsule") {
      minT = Math.min(minT, (p.size[0] ?? 5) * 2, (p.size[1] ?? 20) * 2);
    } else {
      minT = Math.min(minT, (p.size[0] ?? 5) * 2);
    }
  }
  return Number.isFinite(minT) ? minT : 5.0;
}

/** Map thinnest scene feature (mm) to MuJoCo contact solref time constant (s): 0.2 ms for <=1 mm walls up to 1.2 ms for >=3 mm parts. */
function adaptiveContactSolrefTime(minThickMm: number): number {
  if (minThickMm <= 1.0) return 0.0002;
  if (minThickMm >= 3.0) return 0.0012;
  const t = (minThickMm - 1.0) / 2.0;
  return Math.round((0.0002 + t * 0.001) * 1e6) / 1e6;
}

export async function compilePhysicsScene(
  s: BuildState,
  opts?: { massOverrides?: Readonly<Record<string, number>>; together?: readonly number[] },
): Promise<CompiledPhysicsScene> {
  const shown = onScreen(s);
  if (!shown.shown) throw new Error("Nothing is built yet — build the model first.");
  const made = madeOf(shown.shown);
  const meta = made?.physics;
  if (!meta || meta.solids.length === 0) {
    throw new Error("Build contains no solid mass properties — rebuild the model to enable physics.");
  }

  // Load binary viewport mesh (including bought hardware when present, matching `held` solid indices 1:1).
  const meshKey = made.bought ? await buildAllMesh(shown.shown) : await buildMesh(shown.shown);
  const meshBytes = await getBlob(`outputs/${meshKey}`);
  if (!meshBytes) throw new Error("Built mesh is missing — rebuild the part and try again.");
  const { mesh } = readMesh(meshBytes);

  const detectedHost = detectMountedHost(mesh, made);
  const setting =
    meta.scene?.setting ??
    (detectedHost
      ? detectedHost.kind
      : settingFor({
          asked: meta.scene?.setting,
          title: s.title,
          called: meta.called,
          names: [...meta.solids.map((x) => x.name), ...(meta.bodies ?? []).map((b) => b.label)],
          props: (meta.props ?? []).map((p) => p.look ?? p.label),
          fixed: meta.bodies?.length
            ? meta.bodies.filter((b) => b.fixed && !standsOn(boxRound(meta, b.solids), meta.scene?.floorZ)).map((b) => b.label)
            : null,
        }));
  // Only extend a detected mounting host when the scene uses a room setting — never add invisible desk collision in "studio".
  const host = setting === "studio" ? null : detectedHost;
  const said = meta.declared && meta.bodies?.length ? meta.bodies : null;
  const together = opts?.together ?? (said ? made.pieces : goesWith(made, solidsOf(meshBytes)));
  const declaredBodies = said ?? buildZeroConfigBodies(meta, made, together, setting === "wall");
  const rawJoints: DeclaredJoint[] = meta.joints ?? [];
  const rawCouplings: DeclaredCoupling[] = meta.couplings ?? [];
  const pairs = meta.pairs ?? [];
  const declaredProps = meta.props ?? [];
  const spawnPoses: DeclaredSpawnPose[] = meta.spawnPoses ?? [];
  const warnings: string[] = [...(meta.warnings ?? [])];
  const validationErrors: string[] = [...(meta.validationErrors ?? [])];

  // Reject duplicate joints on the same child body and parent-child cycles cleanly instead of silently dropping bodies.
  const declaredBodyIds = new Set(declaredBodies.map((b) => b.id));
  const joints: DeclaredJoint[] = [];
  const jointByChild = new Map<string, DeclaredJoint>();
  const jointById = new Map<string, DeclaredJoint>();
  for (const j of rawJoints) {
    if (!declaredBodyIds.has(j.child)) {
      const msg = `Joint "${j.label}" child "${j.child}" not found in rigid bodies`;
      validationErrors.push(msg);
      warnings.push(msg);
      continue;
    }
    if (j.parent && !declaredBodyIds.has(j.parent)) {
      const msg = `Joint "${j.label}" parent "${j.parent}" not found in rigid bodies`;
      validationErrors.push(msg);
      warnings.push(msg);
      continue;
    }
    if (j.parent === j.child) {
      const msg = `Joint "${j.label}" cannot attach body "${j.child}" to itself`;
      validationErrors.push(msg);
      warnings.push(msg);
      continue;
    }
    const existing = jointByChild.get(j.child);
    if (existing) {
      const msg = `Duplicate joint "${j.label}" on child "${j.child}" (already jointed by "${existing.label}")`;
      validationErrors.push(msg);
      warnings.push(msg);
      continue;
    }
    // Check if adding `j.child -> j.parent` introduces a kinematic cycle.
    let cur = j.parent;
    let createsCycle = false;
    while (cur) {
      if (cur === j.child) {
        createsCycle = true;
        break;
      }
      cur = jointByChild.get(cur)?.parent ?? null;
    }
    if (createsCycle) {
      const msg = `Joint "${j.label}" creates a kinematic cycle involving "${j.child}" and "${j.parent}"`;
      validationErrors.push(msg);
      warnings.push(msg);
      continue;
    }
    joints.push(j);
    jointByChild.set(j.child, j);
    jointById.set(j.id, j);
  }

  // Validate declared kinematic couplings cleanly — reject unknown/ball/self/zero couplings without silent fallback.
  const couplings: DeclaredCoupling[] = rawCouplings.map((c) => {
    const errs: string[] = [];
    if (c.error) errs.push(c.error);
    const jDrv = jointById.get(c.driver);
    const jFlw = jointById.get(c.follower);
    if (!c.error) {
      if (!jDrv) errs.push(`driver joint "${c.driver}" not found`);
      if (!jFlw) errs.push(`follower joint "${c.follower}" not found`);
      if (jDrv && jFlw && jDrv.id === jFlw.id) errs.push("driver and follower cannot be the same joint");
      if (jDrv && jDrv.kind === "ball") errs.push(`driver "${jDrv.label}" is a ball joint (only 1-DOF hinge/slide supported)`);
      if (jFlw && jFlw.kind === "ball") errs.push(`follower "${jFlw.label}" is a ball joint (only 1-DOF hinge/slide supported)`);
    }
    if (!Number.isFinite(c.ratio) || Math.abs(c.ratio) < 1e-9) {
      errs.push(`ratio must be finite and non-zero (got ${c.ratio})`);
    }
    if (errs.length > 0) {
      const msg = errs.join("; ");
      warnings.push(`Coupling "${c.label}": ${msg}`);
      return { ...c, error: msg };
    }
    return c;
  });

  // Collect CoACD decomposition jobs across all bodies that need non-primitive collision hulls.
  const jobs: Array<{ bodyIdx: number; solidIdx: number; solid: Solid }> = [];
  const primitivesByBody = new Map<number, CollisionPrimitive[]>();
  const kindByBody = new Map<number, "primitives" | "coacd" | "convex">();

  /** What is bought is met by its one hull where the program says nothing of it: a scene may have hundreds. */
  const isClosed = (solid: number) => !said && !!meta.solids[solid]?.bought && meta.solids.some((x) => !x.bought);

  declaredBodies.forEach((b, bIdx) => {
    if (b.collision.mode === "primitives" && b.collision.primitives?.length) {
      primitivesByBody.set(bIdx, b.collision.primitives);
      kindByBody.set(bIdx, "primitives");
      return;
    }

    const excluded = new Set(b.collisionExcludedSolids ?? []);
    // Per-solid analytical fast-path inside auto mode: exact boxes/cylinders/spheres skip CoACD!
    const fastPrims: CollisionPrimitive[] = [];
    const needMeshSolids: number[] = [];
    for (const sIdx of b.solids) {
      if (excluded.has(sIdx)) continue;
      const sm = meta.solids[sIdx];
      if (b.collision.mode === "auto" && sm?.primitive) {
        fastPrims.push(sm.primitive);
      } else {
        needMeshSolids.push(sIdx);
      }
    }

    if (needMeshSolids.length === 0 && fastPrims.length > 0) {
      primitivesByBody.set(bIdx, fastPrims);
      kindByBody.set(bIdx, "primitives");
      return;
    }

    if (fastPrims.length > 0) primitivesByBody.set(bIdx, fastPrims);
    const maxHulls = b.collision.mode === "convex" ? 1 : (b.collision.maxConvexHull ?? 32);
    kindByBody.set(bIdx, b.collision.mode === "convex" ? "convex" : "coacd");

    for (const sIdx of needMeshSolids) {
      const tri = extractSolidMesh(mesh.positions, mesh.index, mesh.groups, sIdx);
      if (!tri) {
        warnings.push(`Body "${b.label}" solid #${sIdx} has no triangles for collision.`);
        continue;
      }
      jobs.push({ bodyIdx: bIdx, solidIdx: sIdx, solid: { ...tri, name: `${b.id}_s${sIdx}`, threshold: b.collision.threshold ?? FINE, most: isClosed(sIdx) ? 1 : maxHulls } });
    }
  });

  const propJobs: Array<{ propIdx: number; solid: Solid }> = [];
  declaredProps.forEach((p, pIdx) => {
    if (p.kind !== "mesh" || !p.mesh) return;
    const tri = decodePropMesh(p.mesh);
    if (tri.faces.length < 12 || tri.verts.length < 12) {
      warnings.push(`Prop "${p.label}" mesh has no triangles for collision.`);
      return;
    }
    propJobs.push({
      propIdx: pIdx,
      solid: { ...tri, name: p.id, threshold: FINE, most: p.collision === "coacd" ? 32 : 1 },
    });
  });

  const allJobResults = await convexPieces([...jobs.map((j) => j.solid), ...propJobs.map((j) => j.solid)]);
  const jobResults = allJobResults.slice(0, jobs.length);
  const propJobResults = allJobResults.slice(jobs.length);

  const hullsByProp = new Map<number, CollisionHull[]>();
  propJobs.forEach((job, i) => {
    const res = propJobResults[i]!;
    const prop = declaredProps[job.propIdx]!;
    if (res.closed && prop.collision === "coacd") {
      warnings.push(`Prop "${prop.label}" is met as one closed shape: its CoACD decomposition timed out.`);
    }
    hullsByProp.set(
      job.propIdx,
      res.hulls.map((h, k) => ({ ...h, name: `${prop.id}_h${k}` })),
    );
  });
  const enrichedProps: DeclaredProp[] = declaredProps.map((p, i) => {
    const hulls = hullsByProp.get(i);
    return hulls ? { ...p, hulls } : p;
  });

  const hullsByBody = new Map<number, CollisionHull[]>();
  const volRatiosByBody = new Map<number, number[]>();
  const cachedByBody = new Map<number, boolean>();

  jobs.forEach((job, i) => {
    const res = jobResults[i]!;
    if (res.closed) warnings.push(`"${meta.solids[job.solidIdx]?.name ?? declaredBodies[job.bodyIdx]!.label}" is met as one closed shape: its own takes too long to work out, so nothing goes into it. Give its body \`collision=\` shapes of its own.`);
    const list = hullsByBody.get(job.bodyIdx) ?? [];
    list.push(...res.hulls);
    hullsByBody.set(job.bodyIdx, list);
    if (!isClosed(job.solidIdx)) volRatiosByBody.set(job.bodyIdx, [...(volRatiosByBody.get(job.bodyIdx) ?? []), res.volumeRatio]);
    cachedByBody.set(job.bodyIdx, (cachedByBody.get(job.bodyIdx) ?? true) && res.cached);
  });

  const compiledBodies: CompiledBody[] = declaredBodies.map((b, bIdx) => {
    const j = jointByChild.get(b.id);
    // Jointed child bodies anchor their MuJoCo body frame at the joint anchor; roots anchor at COM.
    const restPos: Vec3 = j ? j.anchor : b.com;
    const ratios = volRatiosByBody.get(bIdx);
    const avgRatio = ratios?.length ? Math.round((ratios.reduce((a, x) => a + x, 0) / ratios.length) * 1000) / 1000 : undefined;
    const hulls = hullsByBody.get(bIdx) ?? [];
    const primitives = primitivesByBody.get(bIdx) ?? [];
    if (hulls.length === 0 && primitives.length === 0) {
      warnings.push(`Body "${b.label}" has no collision shapes.`);
    }
    // One hull is larger by what it closes over, and the program asked for one.
    if (avgRatio !== undefined && avgRatio > 1.25 && kindByBody.get(bIdx) !== "convex") {
      warnings.push(`CoACD hulls for "${b.label}" are ${Math.round((avgRatio - 1) * 100)}% larger in volume than the CAD mesh — toggle Collision shapes to inspect.`);
    }
    return {
      id: b.id,
      label: b.label,
      solids: b.solids,
      ...(b.collisionExcludedSolids?.length
        ? {
            collisionExcludedSolids: b.collisionExcludedSolids,
            collisionExcludedLabels: b.collisionExcludedLabels ?? [],
          }
        : {}),
      massG: b.massG,
      massMeasured: b.massMeasured,
      com: b.com,
      diagInertiaGmm2: b.diagInertiaGmm2,
      inertiaQuat: b.inertiaQuat,
      fixed: b.fixed,
      friction: b.friction,
      collisionKind: kindByBody.get(bIdx) ?? "coacd",
      primitives,
      hulls,
      ...(avgRatio !== undefined ? { hullVolumeRatio: avgRatio } : {}),
      ...(cachedByBody.has(bIdx) ? { decomposeCached: cachedByBody.get(bIdx)! } : {}),
      boxMm: boxRound(meta, b.solids),
      restPos,
      parentId: j?.parent ?? null,
    };
  });

  const bodyById = new Map(compiledBodies.map((b) => [b.id, b]));
  const propById = new Map(enrichedProps.map((p) => [p.id, p]));
  const validatedSpawns: DeclaredSpawnPose[] = spawnPoses.map((sp) => {
    const invalidTargets = [...(sp.invalidTargets ?? [])];
    for (const bid of Object.keys(sp.poses)) {
      const b = bodyById.get(bid);
      const pr = propById.get(bid);
      if (!b && !pr) {
        invalidTargets.push(`${bid} (unknown body)`);
        warnings.push(`Spawn pose "${sp.name}" references unknown body "${bid}".`);
      } else if (b && (b.fixed || jointByChild.has(bid))) {
        invalidTargets.push(`${b.label} (${b.fixed ? "fixed" : "jointed"})`);
        warnings.push(`Spawn pose "${sp.name}" targets "${b.label}" which is ${b.fixed ? "fixed" : "jointed"}; only free root bodies can be offset.`);
      } else if (pr && pr.fixed) {
        invalidTargets.push(`${pr.label} (fixed)`);
        warnings.push(`Spawn pose "${sp.name}" targets "${pr.label}" which is fixed; only free root bodies or props can be offset.`);
      }
    }
    return invalidTargets.length > 0 ? { ...sp, invalidTargets } : sp;
  });

  for (const j of joints) {
    const [turns, holds] = [j.child, j.parent].map((id) => compiledBodies.find((b) => b.id === id));
    if (j.kind !== "hinge" || !turns) continue;
    // Out from what holds it; a lid or a door may be level with that, and is as well taken from either side.
    const from = holds?.com ?? j.anchor;
    const out = (turns.com[0] - from[0]) * j.axis[0] + (turns.com[1] - from[1]) * j.axis[1] + (turns.com[2] - from[2]) * j.axis[2];
    turns.handle = handleOf(mesh, turns.solids, j.anchor, j.axis.map((v) => v * (out < 0 ? -1 : 1)) as Vec3);
  }

  // World-fixed floor placement: explicit floor_z if given; otherwise real room floor beneath a mounted host,
  // or minZ of dynamic CAD parts & oriented props (dropped 120 mm below hanging mounts without a host).
  let floorZ = meta.scene?.floorZ;
  if (floorZ === undefined) {
    if (host) {
      floorZ = host.zMax - host.floorDropMm;
    } else {
      let minAll = Infinity;
      for (const b of compiledBodies) {
        if (b.boxMm && b.boxMm[2] < minAll) minAll = b.boxMm[2];
      }
      for (const p of enrichedProps) {
        if (p.standing) continue;
        const below = propZExtentsMm(p).below;
        if (p.pos[2] - below < minAll) minAll = p.pos[2] - below;
      }
      if (!Number.isFinite(minAll)) minAll = 0;
      const hasFixed = compiledBodies.some((b) => b.fixed);
      floorZ = hasFixed ? minAll - (setting === "wall" ? UNDER_A_WALL : 120) : minAll;
    }
  }
  const props = beside(enrichedProps.map(({ standing, ...p }): DeclaredProp => (standing ? { ...p, pos: [p.pos[0], p.pos[1], p.pos[2] + floorZ] } : p)), floorZ);

  // Validate declared sites, tendons, actuators, sensors, and raw MJCF fragments.
  const sites: DeclaredSite[] = [];
  const siteByName = new Map<string, DeclaredSite>();
  for (const site of meta.sites ?? []) {
    if (siteByName.has(site.name)) {
      const msg = `Duplicate site name "${site.name}"`;
      validationErrors.push(msg);
      warnings.push(msg);
      continue;
    }
    if (site.body !== null && !bodyById.has(site.body) && !propById.has(site.body)) {
      const msg = `Site "${site.name}" references unknown body "${site.body}"`;
      validationErrors.push(msg);
      warnings.push(msg);
      continue;
    }
    sites.push(site);
    siteByName.set(site.name, site);
  }

  const tendons: DeclaredTendon[] = [];
  const tendonByName = new Map<string, DeclaredTendon>();
  for (const t of meta.tendons ?? []) {
    if (tendonByName.has(t.name)) {
      const msg = `Duplicate tendon name "${t.name}"`;
      validationErrors.push(msg);
      warnings.push(msg);
      continue;
    }
    const missing = t.sites.filter((sn) => !siteByName.has(sn));
    if (t.sites.length < 2 || missing.length > 0) {
      const msg =
        t.sites.length < 2
          ? `Tendon "${t.name}" needs at least 2 sites`
          : `Tendon "${t.name}" references unknown site(s): ${missing.join(", ")}`;
      validationErrors.push(msg);
      warnings.push(msg);
      continue;
    }
    tendons.push(t);
    tendonByName.set(t.name, t);
  }

  const actuators: DeclaredActuator[] = [];
  const seenActuators = new Set<string>();
  for (const a of meta.actuators ?? []) {
    if (seenActuators.has(a.name)) {
      const msg = `Duplicate actuator name "${a.name}"`;
      validationErrors.push(msg);
      warnings.push(msg);
      continue;
    }
    const okTarget = a.targetKind === "tendon" ? tendonByName.has(a.target) : jointById.has(a.target);
    if (!okTarget) {
      const msg = `Actuator "${a.name}" targets unknown ${a.targetKind} "${a.target}"`;
      validationErrors.push(msg);
      warnings.push(msg);
      continue;
    }
    seenActuators.add(a.name);
    actuators.push(a);
  }

  const sensors: DeclaredSensor[] = [];
  const seenSensors = new Set<string>();
  for (const sn of meta.sensors ?? []) {
    if (seenSensors.has(sn.name)) {
      const msg = `Duplicate sensor name "${sn.name}"`;
      validationErrors.push(msg);
      warnings.push(msg);
      continue;
    }
    let okTarget = false;
    if (
      sn.kind === "touch" ||
      sn.kind === "force" ||
      sn.kind === "torque" ||
      sn.kind === "velocimeter" ||
      sn.kind === "gyro" ||
      sn.kind === "accelerometer"
    ) {
      okTarget = siteByName.has(sn.target);
    } else if (sn.kind === "framepos" || sn.kind === "framequat") {
      okTarget = siteByName.has(sn.target) || bodyById.has(sn.target) || propById.has(sn.target);
    } else if (sn.kind === "jointpos" || sn.kind === "jointvel") {
      okTarget = jointById.has(sn.target);
    } else if (sn.kind === "tendonlen") {
      okTarget = tendonByName.has(sn.target);
    }
    if (!okTarget) {
      const msg = `Sensor "${sn.name}" (${sn.kind}) targets unknown "${sn.target}"`;
      validationErrors.push(msg);
      warnings.push(msg);
      continue;
    }
    seenSensors.add(sn.name);
    sensors.push(sn);
  }

  const mjcfFragments: DeclaredMjcfFragment[] = [];
  for (const frag of meta.mjcfFragments ?? []) {
    try {
      validateMjcfFragment(frag.xml, frag.inside);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      validationErrors.push(msg);
      warnings.push(msg);
      continue;
    }
    if (frag.inside !== null && frag.inside !== "worldbody" && !bodyById.has(frag.inside) && !propById.has(frag.inside)) {
      const msg = `mjcf() fragment targets unknown body "${frag.inside}"`;
      validationErrors.push(msg);
      warnings.push(msg);
      continue;
    }
    mjcfFragments.push(frag);
  }

  // Load explicit physics_scene(script=...) file or auto-detect optional `sim.js` in the project's files.
  const filesId = shown.filesId ?? s.filesId;
  let script: CompiledScript | undefined;
  const declaredScript = meta.scene?.script;
  if (declaredScript !== undefined) {
    const cleanPath = declaredScript.trim();
    if (
      !cleanPath ||
      cleanPath.startsWith("/") ||
      cleanPath.includes("\\") ||
      cleanPath.includes(":") ||
      cleanPath.includes("\0") ||
      cleanPath.split("/").some((seg) => seg === "" || seg === "." || seg === "..")
    ) {
      const msg = `physics_scene(script=${JSON.stringify(declaredScript)}): script must be a safe relative path`;
      validationErrors.push(msg);
      warnings.push(msg);
    } else if (!SCRIPT_EXT.test(cleanPath)) {
      const msg = `physics_scene(script=${JSON.stringify(declaredScript)}): script must end with .js, .mjs, .cjs, or .ts`;
      validationErrors.push(msg);
      warnings.push(msg);
    } else {
      const bytes = await projectFile(filesId, cleanPath);
      if (!bytes) {
        const msg = `physics_scene(script=${JSON.stringify(cleanPath)}): file "${cleanPath}" not found in project files`;
        validationErrors.push(msg);
        warnings.push(msg);
      } else {
        script = { name: cleanPath, source: new TextDecoder().decode(bytes) };
      }
    }
  } else if (filesId) {
    const bytes = await projectFile(filesId, "sim.js");
    if (bytes) {
      script = { name: "sim.js", source: new TextDecoder().decode(bytes) };
    }
  }
  const mountedOn = new Set((compiledBodies.some((b) => b.fixed) ? compiledBodies.filter((b) => b.fixed) : compiledBodies).flatMap((b) => b.solids));
  // Scripted simulations (`sim.js`) supply their own interactive controls; keep only author-declared trials.
  const trials = meta.trials?.length ? meta.trials : script ? [] : workedOutTrials({ bodies: compiledBodies, joints, couplings, floorZ });
  const stands = { bodies: compiledBodies, joints, props, spawnPoses: validatedSpawns, trials, floorZ, setting };
  const place = placeOf(stands, setting === "wall" ? wallBehind(mesh, mountedOn) : undefined, host ?? undefined);

  // Detect pinned-end flexible child solids (`gives_way = True` + slide joint to parent rigid body)
  // so Try it deforms their center 1:1 with MuJoCo contact deflection while keeping both ends pinned.
  const givesWaySet = new Set(made.givesWay ?? []);
  const flexBands: FlexBandSpec[] = [];
  for (const b of compiledBodies) {
    if (!b.parentId || b.solids.length !== 1 || !b.boxMm) continue;
    const solid = b.solids[0]!;
    if (!givesWaySet.has(solid)) continue;
    const j = jointByChild.get(b.id);
    if (!j || j.kind !== "slide") continue;
    const aLen = Math.hypot(j.axis[0], j.axis[1], j.axis[2]) || 1;
    const slideAxis: Vec3 = [j.axis[0] / aLen, j.axis[1] / aLen, j.axis[2] / aLen];
    const extents = [b.boxMm[3] - b.boxMm[0], b.boxMm[4] - b.boxMm[1], b.boxMm[5] - b.boxMm[2]];
    const axes: Vec3[] = [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ];
    let bestIdx = 1;
    let bestScore = -1;
    for (let k = 0; k < 3; k++) {
      const orth = 1 - Math.abs(slideAxis[k]!);
      const score = extents[k]! * orth;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = k;
      }
    }
    const halfSpan = Math.max(5, 0.5 * extents[bestIdx]!);
    const center: Vec3 = [
      0.5 * (b.boxMm[0] + b.boxMm[3]),
      0.5 * (b.boxMm[1] + b.boxMm[4]),
      0.5 * (b.boxMm[2] + b.boxMm[5]),
    ];
    flexBands.push({
      solid,
      parentBodyId: b.parentId,
      bodyId: b.id,
      jointId: j.id,
      slideAxis,
      spanAxis: axes[bestIdx]!,
      center,
      halfSpan,
      plateauFrac: 0.72,
    });
  }

  // Guard against simultaneously enforcing an ideal kinematic coupling and colliding gear-tooth pairs.
  for (const c of couplings) {
    if (c.error) continue;
    const jDrv = jointById.get(c.driver);
    const jFlw = jointById.get(c.follower);
    if (!jDrv || !jFlw) continue;
    const hasExplicitPair = pairs.some(
      (pr) =>
        (pr.a === jDrv.child && pr.b === jFlw.child) || (pr.a === jFlw.child && pr.b === jDrv.child),
    );
    if (hasExplicitPair) {
      warnings.push(
        `Coupling "${c.label}" also declares a contact_pair between coupled bodies — avoid colliding gear teeth alongside kinematic joint equality (use smooth pitch/hub collision primitives and check_motion for tooth clearance).`,
      );
    }
  }

  const minThickMm = estimateMinFeatureThicknessMm(compiledBodies, meta.solids, props);
  const contactSolrefTime = adaptiveContactSolrefTime(minThickMm);

  const gravity = meta.scene?.gravity ?? DEFAULT_GRAVITY;
  const defaultFriction = meta.scene?.friction ?? DEFAULT_FRICTION;
  const { mjcf, mjBodyIds } = compileMjcf({
    floorZ,
    gravity,
    defaultFriction,
    timestep: TIMESTEP,
    contactSolrefTime,
    bodies: compiledBodies,
    joints,
    couplings,
    pairs,
    props,
    ...(sites.length ? { sites } : {}),
    ...(tendons.length ? { tendons } : {}),
    ...(actuators.length ? { actuators } : {}),
    ...(sensors.length ? { sensors } : {}),
    ...(mjcfFragments.length ? { mjcfFragments } : {}),
    setting,
    ...place,
    ...(host ? { host } : {}),
  });

  let scene: CompiledPhysicsScene = {
    build: shown.shown.output,
    declared: meta.declared,
    material: meta.material,
    infill: meta.infill,
    floorZ: Math.round(floorZ * 100) / 100,
    gravity,
    defaultFriction,
    timestep: TIMESTEP,
    contactSolrefTime,
    solidCount: meta.solids.length,
    bodies: compiledBodies,
    joints,
    couplings,
    pairs,
    props,
    ...(sites.length ? { sites } : {}),
    ...(tendons.length ? { tendons } : {}),
    ...(actuators.length ? { actuators } : {}),
    ...(sensors.length ? { sensors } : {}),
    ...(mjcfFragments.length ? { mjcfFragments } : {}),
    ...(script ? { script } : {}),
    trials,
    spawnPoses: validatedSpawns,
    setting,
    ...place,
    ...(host ? { host } : {}),
    ...(flexBands.length ? { flexBands } : {}),
    readouts: meta.readouts ?? [],
    mjcf,
    warnings,
    ...(validationErrors.length > 0 ? { validationErrors } : {}),
    mjBodyIds,
  };

  // A lid on its thread is in the jar closer than convex pieces can follow, and would be forced off it. Where the program says nothing of either, they are tried as one; one that only rests there can still be lifted.
  if (!said && !opts?.together && compiledBodies.length > 1) {
    const pieceOf = (id: string) => together[compiledBodies.find((b) => b.id === id)?.solids[0] ?? -1];
    let joined = [...together];
    for (const { between } of await overlapsAtStart(scene, SQUEEZED)) {
      const [a, b] = between.map((id) => joined[made.pieces.indexOf(pieceOf(id) ?? -1)]);
      if (a !== undefined && b !== undefined) joined = joined.map((p) => (p === b ? a : p));
    }
    if (joined.some((p, i) => p !== together[i])) return compilePhysicsScene(s, { ...opts, together: joined });
  }

  if (opts?.massOverrides && Object.keys(opts.massOverrides).length > 0) {
    scene = applyMassOverrides(scene, opts.massOverrides);
  }
  return scene;
}

import type {
  CollisionHull,
  CollisionPrimitive,
  CompiledBody,
  CompiledPhysicsScene,
  DeclaredJoint,
  DeclaredProp,
  Vec3,
} from "./types";
import { furnish, type Slab, type Thing } from "./furniture";
import { axisAngleToQuat, quatMul, rotateVecByQuat } from "./inertia";

/**
 * Pure TypeScript compiler from the CAD-unit physics scene (mm, g,
 * deg) into MuJoCo MJCF XML (m, kg, rad) with inline CoACD convex-hull assets,
 * principal-axis inertia tensors, kinematic joint nesting, world-fixed floor,
 * the room round it, and explicit parent-child contact pairs.
 */

const MM = 1e-3;
const DEG = Math.PI / 180;

/** The board a surface leans or shakes on, where something has gone past its edge, and the lip at its foot, which stops what slides down: bodies of the solver's, larger than any and parked under the floor until a surface does. */
export const SURFACE_BOARD = "surface_board";
export const SURFACE_RIM = "surface_rim";
/** Half the lip's height, m: it is sunk in the floor until as much shows as the board's lip has. */
export const RIM_HALF = 0.02;
export const WORLD_FLOOR = "world_floor";
/** All of the room but what the part stands on: the wall behind it or that it hangs on, the things of the place, what is below. A body of the solver's as well, as it stays where it is while the surface leans. */
export const WORLD_ROOM = "world_room";
/** The table itself, seen from a surface that leans on it: what goes over the foot of the surface lands there. */
export const ROOM_TABLE = "room/table";
/** What the shapes of the room are met as (contype), which each shape of a part minds or not (conaffinity): a plane has no end, so what has gone past the edge of what it stands for minds the slab of that size instead. */
export const MEETS = { things: 1, floor: 2, board: 4, table: 8, slab: 16 } as const;

function fmt(n: number): string {
  const v = Math.abs(n) < 1e-12 ? 0 : n;
  return Number(v.toPrecision(7)).toString();
}

function fmtVec(v: readonly number[], scale = 1): string {
  return v.map((x) => fmt(x * scale)).join(" ");
}

function escapeAttr(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function decodeBase64(b64: string): Uint8Array {
  if (typeof Buffer !== "undefined") {
    return new Uint8Array(Buffer.from(b64, "base64"));
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function sub3(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function serializeHullMeshAsset(hull: CollisionHull, restPos: Vec3): string {
  const vb = decodeBase64(hull.vertsB64);
  const fb = decodeBase64(hull.facesB64);
  const verts = new Float32Array(vb.buffer, vb.byteOffset, hull.vertCount * 3);
  const faces = new Uint32Array(fb.buffer, fb.byteOffset, hull.triCount * 3);

  const vParts = new Array<string>(verts.length);
  for (let i = 0; i < hull.vertCount; i++) {
    vParts[i * 3] = fmt((verts[i * 3]! - restPos[0]) * MM);
    vParts[i * 3 + 1] = fmt((verts[i * 3 + 1]! - restPos[1]) * MM);
    vParts[i * 3 + 2] = fmt((verts[i * 3 + 2]! - restPos[2]) * MM);
  }
  const fParts = new Array<string>(faces.length);
  for (let i = 0; i < faces.length; i++) fParts[i] = String(faces[i]!);

  return `    <mesh name="${escapeAttr(hull.name)}" vertex="${vParts.join(" ")}" face="${fParts.join(" ")}"/>`;
}

function serializePrimitiveGeom(
  name: string,
  prim: CollisionPrimitive,
  restPos: Vec3,
  bodyFriction: readonly [number, number, number] | null,
): string {
  const relPos = sub3(prim.pos, restPos);
  const fr = prim.friction ?? bodyFriction;
  const frAttr = fr ? ` friction="${fmtVec(fr)}"` : "";
  const rotAttr =
    "quat" in prim && prim.quat
      ? ` quat="${fmtVec(prim.quat)}"`
      : "eulerDeg" in prim && prim.eulerDeg && (prim.eulerDeg[0] || prim.eulerDeg[1] || prim.eulerDeg[2])
        ? ` euler="${fmtVec(prim.eulerDeg, DEG)}"`
        : "";

  if (prim.kind === "box") {
    return `<geom name="${escapeAttr(name)}" type="box" pos="${fmtVec(relPos, MM)}" size="${fmtVec(prim.size, MM)}"${rotAttr}${frAttr}/>`;
  }
  if (prim.kind === "cylinder") {
    return `<geom name="${escapeAttr(name)}" type="cylinder" pos="${fmtVec(relPos, MM)}" size="${fmt(prim.radius * MM)} ${fmt(prim.halfHeight * MM)}"${rotAttr}${frAttr}/>`;
  }
  if (prim.kind === "capsule") {
    return `<geom name="${escapeAttr(name)}" type="capsule" pos="${fmtVec(relPos, MM)}" size="${fmt(prim.radius * MM)} ${fmt(prim.halfHeight * MM)}"${rotAttr}${frAttr}/>`;
  }
  return `<geom name="${escapeAttr(name)}" type="sphere" pos="${fmtVec(relPos, MM)}" size="${fmt(prim.radius * MM)}"${frAttr}/>`;
}

function serializeJointTag(j: DeclaredJoint, childRestPos: Vec3, coupled: boolean, timestep: number): string {
  const relAnchor = sub3(j.anchor, childRestPos);
  const attrs: string[] = [
    `name="${escapeAttr(j.id)}"`,
    `type="${j.kind}"`,
    `pos="${fmtVec(relAnchor, MM)}"`,
  ];
  if (j.kind !== "ball") {
    attrs.push(`axis="${fmtVec(j.axis)}"`);
  }
  if (j.range && j.kind !== "ball") {
    const scale = j.kind === "hinge" ? DEG : MM;
    attrs.push(
      `limited="true"`,
      `range="${fmt(j.range[0] * scale)} ${fmt(j.range[1] * scale)}"`,
      `solreflimit="0.0002 1"`,
      `solimplimit="0.99 0.9999 0.00005 0.5 2"`,
    );
  }
  if (j.damping > 0) attrs.push(`damping="${fmt(j.damping)}"`);
  if (j.stiffness > 0) {
    const refScale = j.kind === "hinge" ? DEG : j.kind === "slide" ? MM : 1;
    attrs.push(`stiffness="${fmt(j.stiffness)}"`, `springref="${fmt(j.springref * refScale)}"`);
  }
  // As stiff as the solver can hold it: at its own softness a wheel that its axle holds on a slope creeps down that.
  if (j.pin || j.frictionloss > 0) attrs.push(`frictionloss="${fmt(j.frictionloss)}"`, `solreffriction="${fmt(2 * timestep)} 1"`, `solimpfriction="0.99 0.99 0.001"`);
  // On coupled 1-DOF joints ONLY, MuJoCo computes constraint pre-accelerations with bare `M` while implicitfast
  // integrates with `M + dt*D + dt^2*K`. Stabilizing armature on coupled joints keeps both undamped and damped
  // couplings tight and unconditionally stable without altering uncoupled button/spring dynamics.
  if (coupled && j.kind !== "ball") {
    const minArm = j.kind === "hinge" ? 1e-6 : 1e-4;
    const arm = Math.max(minArm, j.damping * timestep * 1.5 + j.stiffness * timestep * timestep * 1.5);
    attrs.push(`armature="${fmt(arm)}"`);
  }
  return `<joint ${attrs.join(" ")}/>`;
}

function serializePropBody(p: DeclaredProp, geomMap: Map<string, string[]>): string {
  const gName = `${p.id}_g0`;
  geomMap.set(p.id, [gName]);
  const frAttr = p.friction ? ` friction="${fmtVec(p.friction)}"` : "";
  const eulerAttr =
    p.eulerDeg[0] || p.eulerDeg[1] || p.eulerDeg[2] ? ` euler="${fmtVec(p.eulerDeg, DEG)}"` : "";
  const massAttr = p.fixed ? "" : ` mass="${fmt(Math.max(1e-4, p.massG * 1e-3))}"`;

  let geom: string;
  if (p.kind === "sphere") {
    geom = `<geom name="${escapeAttr(gName)}" type="sphere" size="${fmt((p.size[0] ?? 5) * MM)}"${massAttr}${frAttr}/>`;
  } else if (p.kind === "cylinder" || p.kind === "capsule") {
    const r = (p.size[0] ?? 4) * MM;
    const hh = (p.size[1] ?? 20) * MM;
    geom = `<geom name="${escapeAttr(gName)}" type="${p.kind}" size="${fmt(r)} ${fmt(hh)}"${massAttr}${frAttr}/>`;
  } else {
    const s: Vec3 = [p.size[0] ?? 10, p.size[1] ?? 10, p.size[2] ?? 10];
    geom = `<geom name="${escapeAttr(gName)}" type="box" size="${fmtVec(s, MM)}"${massAttr}${frAttr}/>`;
  }

  return [
    `    <body name="${escapeAttr(p.id)}" pos="${fmtVec(p.pos, MM)}"${eulerAttr}>`,
    ...(p.fixed ? [] : ["      <freejoint/>"]),
    `      ${geom}`,
    ...(p.more ?? []).map((shape, i) => {
      const name = `${p.id}_g${i + 1}`;
      geomMap.get(p.id)!.push(name);
      // Weighed with the shape itself: `massG` is the whole of it.
      return `      ${serializePrimitiveGeom(name, shape, [0, 0, 0], p.friction).replace("/>", ' mass="0"/>')}`;
    }),
    "    </body>",
  ].join("\n");
}

/** A slab as boxes, and its corners as posts where they are rounded by more than a finger's breadth. */
function slabShapes({ x0, x1, y0, y1, z, thick, r }: Slab): CollisionPrimitive[] {
  const [x, y, w, d] = [(x0 + x1) / 2, (y0 + y1) / 2, (x1 - x0) / 2, (y1 - y0) / 2];
  const flat = (hx: number, hy: number): CollisionPrimitive => ({ kind: "box", pos: [x, y, z - thick / 2], size: [hx, hy, thick / 2] });
  if (r < 20) return [flat(w, d)];
  return [flat(w, d - r), flat(w - r, d), ...[-1, 1].flatMap((i) => [-1, 1].map((j): CollisionPrimitive => ({ kind: "cylinder", pos: [x + i * (w - r), y + j * (d - r), z - thick / 2], radius: r, halfHeight: thick / 2 })))];
}

/** The body `WORLD_ROOM`: at rest its frame is the scene's own. */
function serializeRoom({ setting, laid, wall, floorZ }: Pick<CompiledPhysicsScene, "setting" | "laid" | "wall" | "floorZ">): string {
  const lines: string[] = [];
  const add = (name: string, geom: string, meets: number) => lines.push(`      ${geom.replace("/>", ` contype="${meets}" conaffinity="0" group="1"/>`).replace("<geom", `<geom name="room/${name}"`)}`);
  const plane = (pos: Vec3, toward: Vec3) => `<geom type="plane" pos="${fmtVec(pos, MM)}" zaxis="${fmtVec(toward)}" size="2 2 0.01"/>`;
  const has = furnish(setting, laid.room);
  if (wall) add("wall", plane(wall.at, wall.toward), MEETS.things);
  add("table", plane([0, 0, floorZ], [0, 0, 1]), MEETS.table);
  if (has) {
    const turned = axisAngleToQuat([0, 0, 1], laid.turn * DEG);
    const { half, y } = has.walls;
    for (const [side, at, toward] of [["left", [-half, 0, 0], [1, 0, 0]], ["right", [half, 0, 0], [-1, 0, 0]], ...(wall ? [] : [["far", [0, y, 0], [0, -1, 0]] as const])] as const) add(`${side} wall`, plane(rotateVecByQuat(turned, [...at]).map((v, k) => v + laid.at[k]!) as Vec3, rotateVecByQuat(turned, [...toward])), MEETS.things);
    /** A shape of what stands `at` in the place, in the scene. */
    const put = (name: string, shape: CollisionPrimitive, meets: number, { x, y, z = 0, turn = 0, tip = 0 }: Thing["at"] = { x: 0, y: 0 }) => {
      const stands = quatMul(quatMul(turned, axisAngleToQuat([0, 0, 1], turn * DEG)), axisAngleToQuat([1, 0, 0], tip * DEG));
      const [from, own] = [rotateVecByQuat(turned, [x, y, z]), rotateVecByQuat(stands, shape.pos)];
      const pos = [0, 1, 2].map((k) => laid.at[k]! + from[k]! + own[k]!) as Vec3;
      const as: CollisionPrimitive = shape.kind === "sphere" ? { ...shape, pos } : { ...shape, pos, quat: quatMul(stands, shape.quat ?? [1, 0, 0, 0]) };
      add(name, serializePrimitiveGeom("", as, [0, 0, 0], null).replace(' name=""', ""), meets);
    };
    if (has.top) {
      add("below", plane([0, 0, laid.at[2] + has.floor], [0, 0, 1]), MEETS.things);
      slabShapes(has.top).forEach((shape, i) => put(`${has.called}/${i}`, shape, MEETS.slab));
    }
    has.boards.forEach((board, k) => slabShapes(board).forEach((shape, i) => put(`${has.called} ${k + 2}/${i}`, shape, MEETS.things)));
    for (const [name, { at, meets }] of Object.entries(has.things)) meets.forEach((shape, i) => put(`${name}/${i}`, shape, MEETS.things, at));
  }
  return [`    <body name="${WORLD_ROOM}" mocap="true">`, ...lines, "    </body>"].join("\n");
}

export interface MjcfCompiled {
  mjcf: string;
  mjBodyIds: string[];
}

/**
 * Compile a `CompiledPhysicsScene` (or a copy with updated measured masses)
 * into deterministic MuJoCo MJCF XML and body index mapping (`mjBodyIds`).
 */
export function compileMjcf(
  scene: Pick<
    CompiledPhysicsScene,
    "floorZ" | "gravity" | "defaultFriction" | "timestep" | "contactSolrefTime" | "bodies" | "joints" | "couplings" | "pairs" | "props" | "setting" | "laid" | "wall"
  >,
): MjcfCompiled {
  const bodyMap = new Map<string, CompiledBody>();
  const childrenOf = new Map<string, CompiledBody[]>();
  const jointByChild = new Map<string, DeclaredJoint>();
  for (const j of scene.joints) jointByChild.set(j.child, j);
  const coupledJointIds = new Set<string>();
  for (const c of scene.couplings ?? []) {
    if (c.error) continue;
    coupledJointIds.add(c.driver);
    coupledJointIds.add(c.follower);
  }
  for (const b of scene.bodies) {
    bodyMap.set(b.id, b);
    if (b.parentId) {
      const list = childrenOf.get(b.parentId) ?? [];
      list.push(b);
      childrenOf.set(b.parentId, list);
    }
  }

  const assets: string[] = [];
  const geomNamesByBody = new Map<string, string[]>();
  const mjBodyIds: string[] = [];

  for (const b of scene.bodies) {
    for (const hull of b.hulls) {
      assets.push(serializeHullMeshAsset(hull, b.restPos));
    }
  }

  function emitBody(b: CompiledBody, parentRest: Vec3, depth: number): string {
    const pad = "  ".repeat(depth);
    mjBodyIds.push(b.id);
    const relOrigin = sub3(b.restPos, parentRest);
    const lines: string[] = [`${pad}<body name="${escapeAttr(b.id)}" pos="${fmtVec(relOrigin, MM)}">`];

    const j = jointByChild.get(b.id);
    if (j) {
      lines.push(`${pad}  ${serializeJointTag(j, b.restPos, coupledJointIds.has(j.id), scene.timestep)}`);
    } else if (!b.fixed) {
      lines.push(`${pad}  <freejoint/>`);
    }

    if (!b.fixed) {
      const comRel = sub3(b.com, b.restPos);
      const massKg = Math.max(1e-5, b.massG * 1e-3);
      // g * mm^2 -> kg * m^2 (1e-9); tiny positive floor preserves small-pin inertia (e.g. 0.33 g*mm^2).
      const iMin = Math.max(1e-12, massKg * 1e-9);
      const diag: Vec3 = [
        Math.max(iMin, b.diagInertiaGmm2[0] * 1e-9),
        Math.max(iMin, b.diagInertiaGmm2[1] * 1e-9),
        Math.max(iMin, b.diagInertiaGmm2[2] * 1e-9),
      ];
      lines.push(
        `${pad}  <inertial pos="${fmtVec(comRel, MM)}" quat="${fmtVec(b.inertiaQuat)}" mass="${fmt(massKg)}" diaginertia="${fmtVec(diag)}"/>`,
      );
    }

    const gNames: string[] = [];
    if (b.primitives.length > 0) {
      b.primitives.forEach((prim, k) => {
        const gName = `${b.id}_p${k}`;
        gNames.push(gName);
        lines.push(`${pad}  ${serializePrimitiveGeom(gName, prim, b.restPos, b.friction)}`);
      });
    }
    if (b.hulls.length > 0) {
      const frAttr = b.friction ? ` friction="${fmtVec(b.friction)}"` : "";
      b.hulls.forEach((hull, k) => {
        const gName = `${b.id}_h${k}`;
        gNames.push(gName);
        lines.push(`${pad}  <geom name="${escapeAttr(gName)}" type="mesh" mesh="${escapeAttr(hull.name)}"${frAttr}/>`);
      });
    }
    geomNamesByBody.set(b.id, gNames);

    for (const child of childrenOf.get(b.id) ?? []) {
      lines.push(emitBody(child, b.restPos, depth + 1));
    }
    lines.push(`${pad}</body>`);
    return lines.join("\n");
  }

  const worldLines: string[] = [
    `    <geom name="${WORLD_FLOOR}" type="plane" pos="0 0 ${fmt(scene.floorZ * MM)}" size="2 2 0.01" contype="${MEETS.floor}" conaffinity="0" group="1"/>`,
  ];

  const roots = scene.bodies.filter((b) => !b.parentId || !bodyMap.has(b.parentId));
  for (const r of roots) {
    worldLines.push(emitBody(r, [0, 0, 0], 2));
  }
  for (const p of scene.props) {
    mjBodyIds.push(p.id);
    worldLines.push(serializePropBody(p, geomNamesByBody));
  }

  // Explicit contact pairs: declared contact_pair() AND joints with collideParent=true (overriding MuJoCo's default parent-child suppression).
  const pairSet = new Set<string>();
  const contactLines: string[] = [];
  const addPair = (idA: string, idB: string, friction: readonly [number, number, number] | null, margin = 0) => {
    const gsA = geomNamesByBody.get(idA) ?? [];
    const gsB = geomNamesByBody.get(idB) ?? [];
    for (const ga of gsA) {
      for (const gb of gsB) {
        const key = ga < gb ? `${ga}|${gb}` : `${gb}|${ga}`;
        if (pairSet.has(key)) continue;
        pairSet.add(key);
        const frAttr = friction ? ` friction="${fmt(friction[0])} ${fmt(friction[0])} ${fmt(friction[1])} ${fmt(friction[2])} ${fmt(friction[2])}"` : "";
        const mAttr = margin > 0 ? ` margin="${fmt(margin * MM)}"` : "";
        contactLines.push(`    <pair geom1="${escapeAttr(ga)}" geom2="${escapeAttr(gb)}"${frAttr}${mAttr}/>`);
      }
    }
  };

  // Explicit contact pairs AND parent-child excludes:
  // MuJoCo's built-in parent-child filter does NOT suppress contacts when the parent is welded to the world (`fixed=True`),
  // so emit explicit `<exclude>` for every parent-child joint unless `collideParent=True` or an explicit `contact_pair` exists.
  const explicitBodyPairs = new Set<string>();
  for (const pr of scene.pairs) {
    explicitBodyPairs.add(pr.a < pr.b ? `${pr.a}|${pr.b}` : `${pr.b}|${pr.a}`);
  }
  const excludeBodyPairs = new Set<string>();
  for (const j of scene.joints) {
    if (!j.parent) continue;
    if (j.collideParent) {
      addPair(j.parent, j.child, null, 0);
    } else {
      const bKey = j.parent < j.child ? `${j.parent}|${j.child}` : `${j.child}|${j.parent}`;
      if (!explicitBodyPairs.has(bKey) && !excludeBodyPairs.has(bKey)) {
        excludeBodyPairs.add(bKey);
        contactLines.push(`    <exclude body1="${escapeAttr(j.parent)}" body2="${escapeAttr(j.child)}"/>`);
      }
    }
  }
  for (const pr of scene.pairs) {
    addPair(pr.a, pr.b, pr.friction, pr.margin);
  }

  // Kinematic joint couplings (`q_follower = offset + ratio * q_driver`).
  // Emit a fixed tendon (`L = 1*q_flw - c1*q_drv`) + `<equality><tendon>` instead of `<equality><joint>`:
  // MuJoCo computes `tendon_invweight0` using the exact Jacobian-weighted `J*M^-1*J^T = invM_flw + c1^2*invM_drv`
  // rather than the unweighted `dof_invweight0[j1] + dof_invweight0[j2]` sum, so mixed-unit hinge<->slide ratios,
  // high-reduction gears, non-zero offsets, and rack stops all stay uniformly stiff and unconditionally stable.
  const jointById = new Map<string, DeclaredJoint>();
  for (const j of scene.joints) jointById.set(j.id, j);
  const tendonLines: string[] = [];
  const equalityLines: string[] = [];
  for (const c of scene.couplings ?? []) {
    if (c.error) continue;
    const jDrv = jointById.get(c.driver);
    const jFlw = jointById.get(c.follower);
    if (!jDrv || !jFlw || jDrv.kind === "ball" || jFlw.kind === "ball" || jDrv.id === jFlw.id) continue;
    const drvScale = jDrv.kind === "hinge" ? DEG : MM;
    const flwScale = jFlw.kind === "hinge" ? DEG : MM;
    // User relation: `flw_user = offset + ratio * drv_user` => `flw_si - (ratio * flwScale / drvScale) * drv_si = offset * flwScale`.
    const c0 = c.offset * flwScale;
    const c1 = (c.ratio * flwScale) / drvScale;
    if (!Number.isFinite(c1) || Math.abs(c1) < 1e-9) continue;
    const tName = `t_${c.id}`;
    tendonLines.push(
      `    <fixed name="${escapeAttr(tName)}">`,
      `      <joint joint="${escapeAttr(jFlw.id)}" coef="1"/>`,
      `      <joint joint="${escapeAttr(jDrv.id)}" coef="${fmt(-c1)}"/>`,
      `    </fixed>`,
    );
    equalityLines.push(
      `    <tendon name="${escapeAttr(c.id)}" tendon1="${escapeAttr(tName)}" polycoef="${fmt(c0)} 0 0 0 0" solref="0.004 1" solimp="0.99 0.9998 0.0002 0.5 2"/>`,
    );
  }

  const solrefT = Math.max(0.0002, Math.min(0.002, scene.contactSolrefTime ?? 0.0002));
  const parts = [
    '<mujoco model="cad_try_it">',
    '  <compiler angle="radian" autolimits="true"/>',
    `  <option timestep="${fmt(scene.timestep)}" gravity="${fmtVec(scene.gravity)}" integrator="implicitfast" cone="elliptic" impratio="5" iterations="80" noslip_iterations="3"/>`,
    "  <default>",
    `    <geom condim="4" conaffinity="${Object.values(MEETS).reduce<number>((all, bit) => all | bit, 0)}" friction="${fmtVec(scene.defaultFriction)}" solref="${fmt(solrefT)} 1" solimp="0.96 0.999 0.00008 0.5 2"/>`,
    `    <pair condim="4" solref="${fmt(solrefT)} 1" solimp="0.96 0.999 0.00008 0.5 2"/>`,
    "  </default>",
  ];
  if (assets.length > 0) {
    parts.push("  <asset>", ...assets, "  </asset>");
  }
  const parked = `mocap="true" pos="0 0 ${fmt(scene.floorZ * MM - 1)}"`;
  const boxed = (name: string, size: string, meets: number) => `    <body name="${name}" ${parked}><geom type="box" size="${size}" contype="${meets}" conaffinity="0" group="1"/></body>`;
  parts.push("  <worldbody>", ...worldLines, boxed(SURFACE_RIM, `0.005 2 ${RIM_HALF}`, MEETS.things), boxed(SURFACE_BOARD, "2 2 0.05", MEETS.board), serializeRoom(scene), "  </worldbody>");
  if (tendonLines.length > 0) {
    parts.push("  <tendon>", ...tendonLines, "  </tendon>");
  }
  if (equalityLines.length > 0) {
    parts.push("  <equality>", ...equalityLines, "  </equality>");
  }
  if (contactLines.length > 0) {
    parts.push("  <contact>", ...contactLines, "  </contact>");
  }
  parts.push("</mujoco>");

  return { mjcf: parts.join("\n"), mjBodyIds };
}

/** Recompile MJCF with updated per-body measured masses (scaling inertia tensors proportionally). */
export function applyMassOverrides(
  scene: CompiledPhysicsScene,
  overrides: Readonly<Record<string, number>>,
): CompiledPhysicsScene {
  const bodies = scene.bodies.map((b) => {
    const next = overrides[b.id];
    if (next === undefined || !Number.isFinite(next) || next <= 0 || Math.abs(next - b.massG) < 1e-6) return b;
    const k = next / Math.max(1e-6, b.massG);
    return {
      ...b,
      massG: next,
      massMeasured: true,
      diagInertiaGmm2: [b.diagInertiaGmm2[0] * k, b.diagInertiaGmm2[1] * k, b.diagInertiaGmm2[2] * k] as Vec3,
    };
  });
  const props = scene.props.map((p) => {
    const next = overrides[p.id];
    if (next === undefined || !Number.isFinite(next) || next <= 0) return p;
    return { ...p, massG: next };
  });
  const compiled = compileMjcf({ ...scene, bodies, props });
  return { ...scene, bodies, props, mjcf: compiled.mjcf, mjBodyIds: compiled.mjBodyIds };
}

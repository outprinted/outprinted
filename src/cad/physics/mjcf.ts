import type {
  CollisionHull,
  CollisionPrimitive,
  CompiledBody,
  CompiledPhysicsScene,
  DeclaredJoint,
  DeclaredProp,
  Vec3,
} from "./types";

/**
 * Pure TypeScript compiler from the CAD-unit physics scene (mm, g,
 * deg) into MuJoCo MJCF XML (m, kg, rad) with inline CoACD convex-hull assets,
 * principal-axis inertia tensors, kinematic joint nesting, world-fixed floor,
 * and explicit parent-child contact pairs.
 */

const MM = 1e-3;
const DEG = Math.PI / 180;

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

function serializeJointTag(
  j: DeclaredJoint,
  childRestPos: Vec3,
  coupled: boolean,
  timestep: number,
  childBody: CompiledBody,
): string {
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
  if (j.frictionloss > 0) attrs.push(`frictionloss="${fmt(j.frictionloss)}"`);
  // MuJoCo computes constraint pre-accelerations using bare `M` while implicitfast integrates with `M + dt*D + dt^2*K`.
  // Stabilize coupled joints AND limited stiff-sprung micro-joints whenever implicit `dt*D + dt^2*K` exceeds bare inertia
  // so coupled gears stay tight and preloaded micro-buttons rest calmly at sub=1 instead of chattering or pumping energy.
  if (j.kind !== "ball") {
    const implicitDiag = j.damping * timestep * 1.5 + j.stiffness * timestep * timestep * 1.5;
    if (coupled) {
      const minArm = j.kind === "hinge" ? 1e-6 : 1e-4;
      attrs.push(`armature="${fmt(Math.max(minArm, implicitDiag))}"`);
    } else if (j.range && implicitDiag > 0) {
      const baseI =
        j.kind === "slide"
          ? Math.max(1e-5, childBody.massG * 1e-3)
          : Math.max(1e-10, Math.min(...childBody.diagInertiaGmm2) * 1e-9);
      if (implicitDiag > 0.5 * baseI) {
        attrs.push(`armature="${fmt(implicitDiag - 0.5 * baseI)}"`);
      }
    }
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
    "    </body>",
  ].join("\n");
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
    "floorZ" | "gravity" | "defaultFriction" | "timestep" | "contactSolrefTime" | "bodies" | "joints" | "couplings" | "pairs" | "props"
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
      lines.push(`${pad}  ${serializeJointTag(j, b.restPos, coupledJointIds.has(j.id), scene.timestep, b)}`);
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
    `    <geom name="world_floor" type="plane" pos="0 0 ${fmt(scene.floorZ * MM)}" size="2 2 0.01" friction="${fmtVec(scene.defaultFriction)}"/>`,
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
    `    <geom condim="4" friction="${fmtVec(scene.defaultFriction)}" solref="${fmt(solrefT)} 1" solimp="0.96 0.999 0.00008 0.5 2"/>`,
    `    <pair condim="4" solref="${fmt(solrefT)} 1" solimp="0.96 0.999 0.00008 0.5 2"/>`,
    "  </default>",
  ];
  if (assets.length > 0) {
    parts.push("  <asset>", ...assets, "  </asset>");
  }
  parts.push("  <worldbody>", ...worldLines, "  </worldbody>");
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

import type {
  CompiledBody,
  CompiledPhysicsScene,
  DeclaredJoint,
  DeclaredProp,
  DeclaredSpawnPose,
  DeclaredTrial,
  InitialPenetration,
  Vec3,
} from "./types";

export interface ResolvedSpawnPose {
  id: string;
  pose: DeclaredSpawnPose | null;
  found: boolean;
}

export interface ValidatedTrialResolution {
  poseId: string;
  pose: DeclaredSpawnPose | null;
  poseFound: boolean;
  targetBody: CompiledBody | null;
  targetProp: DeclaredProp | null;
  targetJoint: DeclaredJoint | null;
  observedJoint: DeclaredJoint | null;
  errors: string[];
}

/**
 * Resolve a spawn-pose reference consistently across headless `check_physics`
 * and live viewport trials:
 * - `null`, `undefined`, or `"cad"` -> CAD rest pose (`found: true`)
 * - empty/whitespace string (e.g. `""`) -> rejected (`found: false`)
 * - exact `id` match first, case-insensitive `name` match second
 */
export function resolveSpawnPose(
  scene: Pick<CompiledPhysicsScene, "spawnPoses">,
  ref: string | null | undefined,
): ResolvedSpawnPose {
  if (ref === null || ref === undefined || ref === "cad") {
    return { id: "cad", pose: null, found: true };
  }
  if (ref.trim().length === 0) {
    return { id: "cad", pose: null, found: false };
  }
  const byId = scene.spawnPoses.find((p) => p.id === ref);
  if (byId) return { id: byId.id, pose: byId, found: true };
  const low = ref.toLowerCase();
  const byName = scene.spawnPoses.find((p) => p.name.toLowerCase() === low);
  if (byName) return { id: byName.id, pose: byName, found: true };
  return { id: "cad", pose: null, found: false };
}

/**
 * Resolve trial pose, target body/prop/joint, and observed joint identically
 * for headless `check_physics` and Live viewport trials, collecting every
 * declaration, spawn-pose, coupling, and action-compatibility error before
 * simulation or playback state changes.
 */
export function resolveAndValidateTrial(
  scene: Pick<
    CompiledPhysicsScene,
    "bodies" | "joints" | "couplings" | "props" | "spawnPoses" | "validationErrors"
  >,
  tr: DeclaredTrial,
): ValidatedTrialResolution {
  const errors: string[] = [];

  if (scene.validationErrors && scene.validationErrors.length > 0) {
    for (const err of scene.validationErrors) errors.push(err);
  }

  const poseResolved = resolveSpawnPose(scene, tr.spawnPose);
  if (!poseResolved.found) {
    errors.push(`Unknown spawn pose "${tr.spawnPose}"`);
  } else if (poseResolved.pose?.invalidTargets?.length) {
    errors.push(
      `Spawn pose "${poseResolved.pose.name}" has invalid targets: ${poseResolved.pose.invalidTargets.join(", ")}`,
    );
  }

  const bodyById = new Map(scene.bodies.map((b) => [b.id, b]));
  const propById = new Map(scene.props.map((p) => [p.id, p]));
  const jointById = new Map(scene.joints.map((j) => [j.id, j]));
  const jointByChild = new Map(scene.joints.map((j) => [j.child, j]));

  const findExplicitBody = (t: string): CompiledBody | null =>
    bodyById.get(t) ?? scene.bodies.find((b) => b.label.toLowerCase() === t.toLowerCase()) ?? null;
  const findExplicitProp = (t: string): DeclaredProp | null =>
    propById.get(t) ?? scene.props.find((p) => p.label.toLowerCase() === t.toLowerCase()) ?? null;
  const findExplicitJoint = (t: string): DeclaredJoint | null =>
    jointById.get(t) ??
    jointByChild.get(t) ??
    scene.joints.find((j) => j.label.toLowerCase() === t.toLowerCase()) ??
    null;

  let targetBody: CompiledBody | null = null;
  let targetProp: DeclaredProp | null = null;
  let targetJoint: DeclaredJoint | null = null;

  if (tr.targetError) {
    errors.push(tr.targetError);
  } else if (tr.target !== null && tr.target !== undefined) {
    if (tr.target.trim().length === 0) {
      errors.push('Target "" not found in physics scene');
    } else {
      // Exact ID match first, then case-insensitive label match; whenever a body is matched
      // (whether by ID or label), also bind its child joint so telemetry, stop enforcement,
      // and joint actions behave identically across body ID, body label, joint ID, and joint label.
      const exactJoint = jointById.get(tr.target) ?? null;
      const exactBody = bodyById.get(tr.target) ?? null;
      const exactProp = propById.get(tr.target) ?? null;
      if (exactJoint) {
        targetJoint = exactJoint;
        targetBody = bodyById.get(exactJoint.child) ?? null;
      } else if (exactBody) {
        targetBody = exactBody;
        targetJoint = jointByChild.get(exactBody.id) ?? null;
      } else if (exactProp) {
        targetProp = exactProp;
      } else {
        targetJoint = findExplicitJoint(tr.target);
        if (targetJoint) {
          targetBody = bodyById.get(targetJoint.child) ?? null;
        } else {
          targetBody = findExplicitBody(tr.target);
          if (targetBody) {
            targetJoint = jointByChild.get(targetBody.id) ?? null;
          } else {
            targetProp = findExplicitProp(tr.target);
          }
        }
      }
      if (!targetBody && !targetProp && !targetJoint) {
        errors.push(`Target "${tr.target}" not found in physics scene`);
      }
    }
  } else {
    targetBody = scene.bodies.find((b) => !b.fixed) ?? scene.bodies[0] ?? null;
    if (targetBody) targetJoint = jointByChild.get(targetBody.id) ?? null;
  }

  for (const c of scene.couplings ?? []) {
    if (c.error) {
      errors.push(`Invalid coupling "${c.label}": ${c.error}`);
    }
  }

  let observedJoint: DeclaredJoint | null = null;
  if (tr.observeError) {
    errors.push(tr.observeError);
  } else if (tr.observe !== null && tr.observe !== undefined) {
    if (tr.observe.trim().length === 0) {
      errors.push('Observed target "" not found in physics scene');
    } else {
      observedJoint = findExplicitJoint(tr.observe);
      if (!observedJoint) {
        const ob = findExplicitBody(tr.observe);
        if (ob) observedJoint = jointByChild.get(ob.id) ?? null;
      }
      if (!observedJoint) {
        errors.push(`Observed joint "${tr.observe}" not found in physics scene`);
      }
    }
  }

  if (tr.action === "turn" || tr.action === "press") {
    if (!targetJoint) {
      errors.push(`Action "${tr.action}" requires a joint target`);
    } else if (tr.action === "turn" && targetJoint.kind !== "hinge") {
      errors.push(`Action "turn" is incompatible with ${targetJoint.kind} joint "${targetJoint.label}"`);
    } else if (tr.action === "press" && targetJoint.kind !== "slide") {
      errors.push(`Action "press" is incompatible with ${targetJoint.kind} joint "${targetJoint.label}"`);
    }
  } else if (tr.action === "drive") {
    if (!targetJoint) {
      errors.push('Action "drive" requires a 1-DOF hinge or slide joint target');
    } else if (targetJoint.kind === "ball") {
      errors.push(`Action "drive" does not support ball joint "${targetJoint.label}"`);
    } else if (
      targetJoint.kind === "hinge" &&
      (tr.targetDeg === null || tr.targetDeg === undefined || !Number.isFinite(tr.targetDeg))
    ) {
      errors.push('Action "drive" on a hinge requires finite target_deg');
    } else if (
      targetJoint.kind === "slide" &&
      (tr.targetMm === null || tr.targetMm === undefined || !Number.isFinite(tr.targetMm))
    ) {
      errors.push('Action "drive" on a slide requires finite target_mm');
    }
  } else if (tr.action === "push" || tr.action === "pull" || tr.action === "drop") {
    const targetEntity = targetBody ?? targetProp;
    if (!targetEntity) {
      errors.push(`Action "${tr.action}" requires a target body`);
    } else if (targetEntity.fixed) {
      errors.push(`Action "${tr.action}" cannot drive fixed body "${targetEntity.label}"`);
    }
  }

  return {
    poseId: poseResolved.found ? poseResolved.id : "cad",
    pose: poseResolved.pose,
    poseFound: poseResolved.found,
    targetBody,
    targetProp,
    targetJoint,
    observedJoint,
    errors,
  };
}

export type LiveTrialPlan =
  | { ok: false; error: string }
  | { ok: true; poseId: string; kind: "overlapPause"; penetrations: InitialPenetration[] }
  | { ok: true; poseId: string; kind: "reset"; settleMs: number }
  | {
      ok: true;
      poseId: string;
      kind: "pulse";
      bodyId: string;
      forceN: number;
      dir: Vec3;
      durationMs: number;
      pointMm: Vec3 | null;
      resetSettleMs: number;
    }
  | {
      ok: true;
      poseId: string;
      kind: "jointDrive";
      jointId: string;
      force: number;
      durationMs: number;
      resetSettleMs: number;
    }
  | {
      ok: true;
      poseId: string;
      kind: "jointMotorDrive";
      jointId: string;
      targetUser: number;
      maxEffort: number;
      speedUser: number;
      durationMs: number;
      resetSettleMs: number;
    };

/**
 * Validate a trial and compute its Live worker dispatch plan before mutating
 * any playback state or posting any worker message.
 */
export function planLiveTrialAction(
  scene: Pick<
    CompiledPhysicsScene,
    "bodies" | "joints" | "couplings" | "props" | "spawnPoses" | "validationErrors"
  >,
  tr: DeclaredTrial,
  posePenetrations: Record<string, InitialPenetration[]>,
): LiveTrialPlan {
  const resolved = resolveAndValidateTrial(scene, tr);
  if (resolved.errors.length > 0) {
    return { ok: false, error: `Trial "${tr.name}": ${resolved.errors[0]}` };
  }
  const { poseId, targetBody, targetProp, targetJoint } = resolved;
  const pens = posePenetrations[poseId] ?? [];
  if (pens.length > 0) {
    return { ok: true, poseId, kind: "overlapPause", penetrations: pens };
  }
  const targetEntity = targetBody ?? targetProp;
  if (tr.action === "drop") {
    return { ok: true, poseId, kind: "reset", settleMs: 0 };
  }
  if ((tr.action === "push" || tr.action === "pull") && targetEntity && !targetEntity.fixed) {
    return {
      ok: true,
      poseId,
      kind: "pulse",
      bodyId: targetEntity.id,
      forceN: tr.forceN ?? 1.0,
      dir: tr.dir ?? (tr.action === "pull" ? [0, 0, 1] : [1, 0, 0]),
      durationMs: tr.durationMs,
      pointMm: tr.point ?? null,
      resetSettleMs: tr.settleMs,
    };
  }
  if (
    targetJoint &&
    ((tr.action === "turn" && targetJoint.kind === "hinge") ||
      (tr.action === "press" && targetJoint.kind === "slide"))
  ) {
    return {
      ok: true,
      poseId,
      kind: "jointDrive",
      jointId: targetJoint.id,
      force: tr.torqueNm ?? tr.forceN ?? (tr.action === "turn" ? 0.08 : 5.0),
      durationMs: tr.durationMs,
      resetSettleMs: tr.settleMs,
    };
  }
  if (tr.action === "drive" && targetJoint && targetJoint.kind !== "ball") {
    const isHinge = targetJoint.kind === "hinge";
    const targetUser = isHinge ? tr.targetDeg : tr.targetMm;
    if (targetUser === null || targetUser === undefined || !Number.isFinite(targetUser)) {
      return {
        ok: false,
        error: `Trial "${tr.name}": Action "drive" on a ${targetJoint.kind} requires finite ${isHinge ? "target_deg" : "target_mm"}`,
      };
    }
    return {
      ok: true,
      poseId,
      kind: "jointMotorDrive",
      jointId: targetJoint.id,
      targetUser,
      maxEffort: isHinge ? (tr.maxTorqueNm ?? tr.torqueNm ?? 0.06) : (tr.maxForceN ?? tr.forceN ?? 6.0),
      speedUser: tr.speed ?? (isHinge ? 180 : 60),
      durationMs: tr.durationMs > 70 ? tr.durationMs : tr.runMs,
      resetSettleMs: tr.settleMs,
    };
  }
  return { ok: false, error: `Trial "${tr.name}": Action "${tr.action}" is incompatible with its target.` };
}

import { z } from "zod";
import { builtDoc, type Doc, OK, rebuild, refused, type Result } from "../../commands/commands";
import { sayReading, summarizeExcludedLabels } from "../physics/actions";
import { compilePhysicsScene } from "../physics/compile";
import { checkInitialPenetrations, listHeadlessScriptChecks, runHeadlessScriptChecks, runHeadlessTrials } from "../physics/nodeRunner";
import type { PhysicsTrialReport, ScriptCheckReport, TrialAction } from "../physics/types";

/**
 * Advisory `check_physics` MCP command: compiles the build's physics scene
 * (exact OCCT mass/inertia + analytical/authored/CoACD collisions) to MJCF and
 * runs declared `trial(...)` cases (or those worked out from the part) using
 * headless MuJoCo 4.2 WASM — identical to the interactive `Try it` viewport.
 */

const CHECK_PHYSICS_SCHEMA = z.object({
  trial: z.string().optional().describe("trial/check name; default all"),
});

/** The actions that end in a knock, whose force is no measure of the part (types.ts `peakContactForceN`). */
const KNOCKS: ReadonlySet<TrialAction> = new Set(["drop", "bump"]);

function formatScriptCheck(r: ScriptCheckReport): string[] {
  const verdict = r.passed ? "pass" : "FAIL";
  const lines: string[] = [`[${r.name}] (script check, ${(r.durationMs / 1000).toFixed(2)} s) — ${verdict}${r.diverged ? " (diverged)" : ""}`];
  const entries = Object.values(r.readouts);
  if (entries.length > 0) {
    lines.push(
      `- Readouts: ${entries.map((x) => `${x.label} = ${sayReading({ id: x.label, label: x.label, measure: "custom", value: x.value, unit: x.unit })}`).join(" · ")}`,
    );
  }
  const actParts: string[] = [];
  if ((r.peakActuatorForceN ?? 0) > 0) actParts.push(`${r.peakActuatorForceN!.toFixed(2)} N`);
  if ((r.peakActuatorTorqueNm ?? 0) > 0) actParts.push(`${r.peakActuatorTorqueNm!.toFixed(3)} N·m`);
  const actSuffix = actParts.length > 0 ? ` · actuator ${actParts.join(" / ")}` : "";
  lines.push(
    `- Script external loading: peak force ${r.peakScriptForceN.toFixed(2)} N · peak torque ${r.peakScriptTorqueNm.toFixed(3)} N·m${actSuffix}`,
  );
  if (r.gravityOverride) {
    lines.push(`- Gravity overridden to [${r.gravityOverride.map((v) => v.toFixed(2)).join(", ")}] m/s²`);
  }
  if (r.windOverride) {
    lines.push(`- Wind set to [${r.windOverride.map((v) => v.toFixed(2)).join(", ")}] m/s`);
  }
  if (r.eqToggled?.length) {
    lines.push(`- Equality constraints toggled: ${r.eqToggled.join(", ")}`);
  }
  if (r.stopsSet?.length) {
    lines.push(`- Joint stops set: ${r.stopsSet.join(", ")}`);
  }
  if (r.teleported) {
    lines.push("- Warning: body state was moved directly by script (qpos/qvel mutated), not pure MuJoCo physics.");
  }
  if (r.error) lines.push(`- Error: ${r.error}`);
  for (const n of r.notes) {
    if (n !== r.error) lines.push(`- Note: ${n}`);
  }
  return lines;
}

function formatReport(r: PhysicsTrialReport): string[] {
  const verdict = r.passed === null ? "observed" : r.passed ? "pass" : "FAIL";
  const lines: string[] = [`[${r.name}] (${r.action}) — ${verdict}. ${r.said}`];
  lines.push(
    `- Tilt: peak ${r.peakTiltDeg.toFixed(1)}°, final ${r.finalTiltDeg.toFixed(1)}°${r.tippedOver ? " (tipped over)" : " (recovered)"} · max displacement ${r.maxDisplacementMm.toFixed(1)} mm · drop ${r.finalDropMm.toFixed(1)} mm · hardest pressed at one point ${r.peakContactForceN.toFixed(2)} N${KNOCKS.has(r.action) ? " (a knock: the solver's own stiffness, not a force the part feels)" : ""}`,
  );
  if (r.jointMin !== null && r.jointMax !== null && r.jointFinal !== null) {
    const obsPart =
      r.observedJointLabel && r.observedJointFinal !== undefined && r.observedJointFinal !== null
        ? ` · ${r.observedJointLabel}: ${r.observedJointFinal.toFixed(1)}`
        : "";
    const stallPart = r.stalled ? " (stalled)" : "";
    lines.push(
      `- Joint travel: min ${r.jointMin.toFixed(1)}, max ${r.jointMax.toFixed(1)}, final ${r.jointFinal.toFixed(1)}${obsPart}${stallPart}`,
    );
  }
  if (r.totalProps) {
    lines.push(`- Retained props: ${r.retainedProps}/${r.totalProps}`);
  }
  for (const n of [...r.notes, ...(r.script ? [r.script] : [])]) lines.push(`- Note: ${n}`);
  return lines;
}

export const CHECK_PHYSICS = {
  schema: CHECK_PHYSICS_SCHEMA,
  description: "Run MuJoCo physics trials and sim.js checks; reports tilt, travel, retention, readouts, and overlaps.",
  readOnly: true,
  run: async (p: Doc, a: { trial?: string }): Promise<Result> => {
    const s = await builtDoc(p);
    if (!("id" in s)) return s;
    const scene = await compilePhysicsScene(s);
    const chosen = a.trial
      ? scene.trials.filter((t) => t.name.toLowerCase() === a.trial!.toLowerCase() || t.id.toLowerCase() === a.trial!.toLowerCase())
      : undefined;
    if (a.trial && (!chosen || chosen.length === 0) && !scene.script) {
      return refused(`no physics trial named "${a.trial}"; declared trials: ${scene.trials.map((t) => t.name).join(", ") || "none"}`);
    }

    const { posePenetrations } = await checkInitialPenetrations(scene);
    const reports = !a.trial || (chosen && chosen.length > 0) ? await runHeadlessTrials(scene, chosen) : [];
    const scriptReports = scene.script ? await runHeadlessScriptChecks(scene, a.trial ? { name: a.trial } : undefined) : [];
    if (a.trial && reports.length === 0 && scriptReports.length === 0) {
      const scriptNames = scene.script ? await listHeadlessScriptChecks(scene) : [];
      const declaredList = scene.trials.map((t) => t.name).join(", ") || "none";
      const scriptPart = scene.script ? `; script checks: ${scriptNames.join(", ") || "none"}` : "";
      return refused(`no physics trial or script check named "${a.trial}"; declared trials: ${declaredList}${scriptPart}`);
    }

    const lines: string[] = [];
    const hullSummary = scene.bodies
      .map((b) => {
        const parts: string[] = [];
        if (b.hulls.length > 0) parts.push(`${b.hulls.length} CoACD hulls`);
        if (b.primitives.length > 0) parts.push(`${b.primitives.length} prims`);
        const shape = parts.join(" + ") || "no collisions";
        const exclLabels = b.collisionExcludedLabels?.length ? summarizeExcludedLabels(b.collisionExcludedLabels) : "";
        const excl = exclLabels ? `; collision excluded (mass kept): ${exclLabels}` : "";
        return `${b.label} (${b.fixed ? "fixed" : `${b.massG.toFixed(1)} g`}, ${shape}${excl})`;
      })
      .join(", ");
    const scriptPart = scene.script ? ` · script: ${scene.script.name}` : "";
    lines.push(`MuJoCo 4.2 scene: ${hullSummary}${scriptPart}. Rigid-body estimate — does not test part strength or layer adhesion.`);
    for (const sp of scene.spawnPoses) {
      const spPens = posePenetrations[sp.id] ?? [];
      if (spPens.length > 0) {
        lines.push(
          `- Spawn pose "${sp.name}" overlap: ${spPens.map((x) => `${x.bodyA} vs ${x.bodyB}: ${x.penetrationMm} mm`).join(", ")}`,
        );
      } else {
        lines.push(`- Spawn pose "${sp.name}": clean (0 overlaps)`);
      }
    }
    for (const w of scene.warnings) lines.push(`- Warning: ${w}`);
    for (const r of reports) lines.push(...formatReport(r));
    for (const r of scriptReports) lines.push(...formatScriptCheck(r));

    const anyScriptError = scriptReports.some((r) => Boolean(r.error));
    const anyFailed = reports.some((r) => r.passed === false) || scriptReports.some((r) => !r.passed);
    const anyInitPen =
      reports.some((r) => r.initialPenetrations.length > 0) ||
      Object.values(posePenetrations).some((list) => list.length > 0);
    return {
      lines,
      exit: OK,
      next: anyInitPen
        ? `fix the initial part overlap before trusting contact results${rebuild("run check_physics again")}`
        : anyScriptError
          ? `fix the error in ${scene.script?.name ?? "sim.js"}${rebuild("run check_physics again")}`
          : anyFailed
            ? `adjust geometry, center of mass, retaining lips, joint stops, or simulation parameters to pass the failing check${rebuild("run check_physics again")}`
            : "physics trials completed cleanly",
    };
  },
};

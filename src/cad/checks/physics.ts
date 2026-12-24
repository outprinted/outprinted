import { z } from "zod";
import { builtDoc, type Doc, OK, rebuild, refused, type Result } from "../../commands/commands";
import { compilePhysicsScene } from "../physics/compile";
import { checkInitialPenetrations, runHeadlessTrials } from "../physics/nodeRunner";
import type { PhysicsTrialReport } from "../physics/types";

/**
 * Advisory `check_physics` MCP command: compiles the build's physics scene
 * (exact OCCT mass/inertia + analytical/authored/CoACD collisions) to MJCF and
 * runs declared `trial(...)` cases (or a default gravity settle check) using
 * headless MuJoCo 4.2 WASM — identical to the interactive `Try it` viewport.
 */

const CHECK_PHYSICS_SCHEMA = z.object({
  trial: z.string().optional().describe("trial name; default all"),
});

function formatReport(r: PhysicsTrialReport): string[] {
  const verdict = r.passed === null ? "observed" : r.passed ? "pass" : "FAIL";
  const lines: string[] = [`[${r.name}] (${r.action}) — ${verdict}`];
  lines.push(
    `- Tilt: peak ${r.peakTiltDeg.toFixed(1)}°, final ${r.finalTiltDeg.toFixed(1)}°${r.tippedOver ? " (tipped over)" : " (recovered)"} · max displacement ${r.maxDisplacementMm.toFixed(1)} mm · drop ${r.finalDropMm.toFixed(1)} mm · peak contact ${r.peakContactForceN.toFixed(2)} N`,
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
  if (r.retainedProps !== null) {
    lines.push(`- Retained props: ${r.retainedProps}/${r.totalProps}`);
  }
  for (const n of r.notes) lines.push(`- Note: ${n}`);
  return lines;
}

export const CHECK_PHYSICS = {
  schema: CHECK_PHYSICS_SCHEMA,
  description: "Run MuJoCo rigid-body physics trials (drop, push, pull, press, turn, drive); reports tilt, retention, travel, coupling, and overlaps.",
  readOnly: true,
  run: async (p: Doc, a: { trial?: string }): Promise<Result> => {
    const s = await builtDoc(p);
    if (!("id" in s)) return s;
    const scene = await compilePhysicsScene(s);
    const chosen = a.trial
      ? scene.trials.filter((t) => t.name.toLowerCase() === a.trial!.toLowerCase())
      : undefined;
    if (a.trial && (!chosen || chosen.length === 0)) {
      return refused(`no physics trial named "${a.trial}"; declared trials: ${scene.trials.map((t) => t.name).join(", ") || "none"}`);
    }

    const { posePenetrations } = await checkInitialPenetrations(scene);
    const reports = await runHeadlessTrials(scene, chosen);
    const lines: string[] = [];
    const hullSummary = scene.bodies
      .map((b) => {
        const parts: string[] = [];
        if (b.hulls.length > 0) parts.push(`${b.hulls.length} CoACD hulls`);
        if (b.primitives.length > 0) parts.push(`${b.primitives.length} prims`);
        const shape = parts.join(" + ") || "no collisions";
        const excl = b.collisionExcludedLabels?.length
          ? `; collision excluded (mass kept): ${b.collisionExcludedLabels.join(", ")}`
          : "";
        return `${b.label} (${b.fixed ? "fixed" : `${b.massG.toFixed(1)} g`}, ${shape}${excl})`;
      })
      .join(", ");
    lines.push(`MuJoCo 4.2 scene: ${hullSummary}. Rigid-body estimate — does not test part strength or layer adhesion.`);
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

    const anyFailed = reports.some((r) => r.passed === false);
    const anyInitPen =
      reports.some((r) => r.initialPenetrations.length > 0) ||
      Object.values(posePenetrations).some((list) => list.length > 0);
    return {
      lines,
      exit: OK,
      next: anyInitPen
        ? `fix the initial part overlap before trusting contact results${rebuild("run check_physics again")}`
        : anyFailed
          ? `adjust geometry, center of mass, retaining lips, or joint stops to pass the failing trial${rebuild("run check_physics again")}`
          : "physics trials completed cleanly",
    };
  },
};

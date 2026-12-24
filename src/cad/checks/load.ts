import { z } from "zod";
import { builtDoc, type Doc, OK, rebuild, refused, type Result } from "../../commands/commands";
import { simInit, solveLoadSimulation } from "../sim/worker";
import type { SimResult, SimScenario } from "../sim/types";

/**
 * Advisory `check_load` MCP command: runs quadratic-tet linear-elastic FEA on
 * declared `clamp()`/`load()` cases in main.py, reporting deflection,
 * singularity-robust 99.5th-percentile stress, print orientation ranking by
 * interlayer tension + shear, and sharp-corner advice. Never fails the
 * completion gate.
 */

const CHECK_LOAD_SCHEMA = z.object({
  case: z.string().optional().describe("declared case name; default all"),
  material: z.string().optional().describe("material override (PLA, PETG, PC-ABS, ALUMINUM, etc.)"),
  mode: z.enum(["solid", "printed"]).optional().describe("solid or printed walls+infill"),
  walls: z.number().int().min(1).max(20).optional(),
  infill: z.number().min(0).max(100).optional(),
  sustained: z.boolean().optional().describe("apply creep knockdown"),
  quality: z.enum(["fast", "standard", "fine"]).optional(),
});

type Args = z.infer<typeof CHECK_LOAD_SCHEMA>;

function formatPoint(pt: readonly [number, number, number]): string {
  return `(${pt[0].toFixed(1)}, ${pt[1].toFixed(1)}, ${pt[2].toFixed(1)}) mm`;
}

function summarizeResult(name: string, r: SimResult): string[] {
  const m = r.metrics;
  const defStatus = m.deflectionPass ? "estimated pass" : "too flexible";
  const sfStatus = m.strengthPass ? "estimated pass" : m.safetyFactor < 1 ? `overloaded by ~${m.overloadedPct}% (yields at ~${Math.round(m.yieldsAtScale * 100)}% of load)` : "below target safety factor";
  const lines: string[] = [
    `[${name}] ${r.material.name} · ${r.printModel.note}${r.material.sustained ? " · sustained creep knockdown" : ""}`,
    `- Deflection: ${m.maxDeflectionMm.toFixed(3)} mm at ${formatPoint(m.maxDeflectionAt)} (limit ${m.maxDeflectionLimitMm} mm — ${defStatus})`,
    `- Stress (99.5th pct): ${m.p995StressMpa.toFixed(2)} MPa · peak: ${m.peakStressMpa.toFixed(2)} MPa at ${formatPoint(m.peakAt)} (limit ${r.material.limitMpa} MPa, ${m.limitingMode})`,
    `- Safety factor: ${m.safetyFactor.toFixed(2)} (required ${m.requiredSafetyFactor.toFixed(1)} — ${sfStatus})`,
  ];
  if (m.singularitySuspected) {
    lines.push(`- Sharp corner: raw peak (${m.peakStressMpa.toFixed(1)} MPa) is ${(m.peakStressMpa / Math.max(m.p995StressMpa, 0.01)).toFixed(1)}x the 99.5th percentile — add a fillet near ${formatPoint(m.peakAt)} rather than chasing mesh noise.`);
  }
  if (r.orientations.length) {
    const ranked = r.orientations.map((o) => `${o.label}: SF ${o.safetyFactor.toFixed(2)} (tension ${o.interlayerTensionMpa.toFixed(1)} MPa, shear ${o.interlayerShearMpa.toFixed(1)} MPa)${o.recommended ? " [strongest]" : ""}`);
    lines.push(`- Print orientation interlayer ranking: ${ranked.join(" | ")}`);
  }
  for (const w of r.warnings) lines.push(`- Note: ${w}`);
  lines.push(`- Solver: ${r.meshStats.tets} quadratic P2 tets, ${r.meshStats.dofs} DOFs, ${r.meshStats.totalMs.toFixed(0)} ms. Linear-elastic estimate — unverified and can be wrong.`);
  return lines;
}

export const CHECK_LOAD = {
  schema: CHECK_LOAD_SCHEMA,
  description: "Run advisory quadratic-tet structural FEA on declared clamp()/load() cases; reports deflection, 99.5th-pct stress, sharp-corner advisories, and strongest print orientation.",
  readOnly: true,
  run: async (p: Doc, a: Args): Promise<Result> => {
    const s = await builtDoc(p);
    if (!("id" in s)) return s;
    const init = await simInit(s);
    if (!init.scenarios.length) {
      return refused(
        "no loads declared: add clamp(face, label=...) and load(face, (fx, fy, fz), label=...) in main.py",
        "declare clamp() and load() on the loaded faces in main.py, then call check_load",
      );
    }

    let targets: SimScenario[] = a.case
      ? init.scenarios.filter((sc) => sc.name.toLowerCase() === a.case!.toLowerCase())
      : init.scenarios;
    if (!targets.length) {
      return refused(`no load case named "${a.case}"; declared cases: ${init.scenarios.map((sc) => sc.name).join(", ")}`);
    }
    targets = targets.map((sc) => ({
      ...sc,
      ...(a.material ? { material: a.material } : {}),
      printSettings: {
        ...sc.printSettings,
        ...(a.mode ? { mode: a.mode } : {}),
        ...(a.walls !== undefined ? { walls: a.walls } : {}),
        ...(a.infill !== undefined ? { infill: a.infill } : {}),
        ...(a.sustained !== undefined ? { sustained: a.sustained } : {}),
      },
    }));

    const lines: string[] = [];
    let anyWeak = false;
    let anyFlex = false;
    for (const sc of targets) {
      if (!sc.clamps.length || !sc.forces.length) {
        lines.push(`[${sc.name}] skipped — needs at least one clamp() and one load().`);
        continue;
      }
      const res = await solveLoadSimulation(s, {
        body: sc.body,
        clamps: sc.clamps,
        forces: sc.forces,
        material: sc.material,
        printSettings: sc.printSettings,
        limits: sc.limits,
        quality: a.quality ?? "standard",
        includeFields: false,
      });
      if (!res.metrics.strengthPass) anyWeak = true;
      if (!res.metrics.deflectionPass) anyFlex = true;
      lines.push(...summarizeResult(sc.name, res));
    }

    return {
      lines,
      // Advisory check: never blocks the completion gate.
      exit: OK,
      next: anyWeak || anyFlex
        ? `strengthen the high-stress region (thicken walls, add ribs/fillets, or reorient the print along the strongest layer axis)${rebuild("check_load again")}`
        : "estimated pass on all checked load cases (unverified linear-elastic estimate)",
    };
  },
};

import { z } from "zod";
import { builtDoc, type Doc, OK, rebuild, refused, type Result } from "../../commands/commands";
import { simInit, solveLoadSimulation } from "../sim/worker";
import type { SimClamp, SimForce, SimResult, SimScenario } from "../sim/types";

/**
 * Advisory `check_load` MCP command: runs quadratic-tet linear-elastic FEA on
 * declared `clamp()`/`load()` cases in main.py (or inline point/face loads),
 * reporting deflection, singularity-robust 99.5th-percentile stress, print
 * orientation ranking by interlayer tension + shear, and sharp-corner advice.
 * Never fails the completion gate.
 */

const VEC3 = z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]);

const INLINE_CLAMP = z.object({
  label: z.string().max(80).optional(),
  point: VEC3.describe("3D point [x, y, z] mm on the clamped face or bolt hole"),
  radius: z.number().positive().max(200).optional().describe("clamp patch radius in mm"),
});

const INLINE_FORCE = z.object({
  label: z.string().max(80).optional(),
  point: VEC3.describe("3D point [x, y, z] mm where the force acts"),
  vector: VEC3.describe("force vector [fx, fy, fz] in Newtons"),
  radius: z.number().positive().max(200).optional().describe("load patch radius in mm"),
});

const CHECK_LOAD_SCHEMA = z.object({
  case: z.string().optional().describe("declared load case name; default runs all declared cases"),
  body: z.number().int().min(0).optional().describe("printed solid index (default 0)"),
  material: z.string().optional().describe("material override (PLA, PETG, ABS, ASA, PC-ABS, PA, PC, ALUMINUM, STEEL)"),
  mode: z.enum(["solid", "printed"]).optional().describe("'printed' models walls + infill; 'solid' assumes 100% infill"),
  walls: z.number().int().min(1).max(20).optional().describe("perimeter wall count when mode='printed'"),
  infill: z.number().min(0).max(100).optional().describe("infill percent when mode='printed'"),
  sustained: z.boolean().optional().describe("true for continuous/creep loads (applies creep knockdown)"),
  quality: z.enum(["fast", "standard", "fine"]).optional().describe("mesh resolution (default 'standard')"),
  max_deflection: z.number().positive().optional().describe("deflection limit in mm"),
  safety_factor: z.number().positive().optional().describe("required safety factor (default 2.0)"),
  clamps: z.array(INLINE_CLAMP).optional().describe("optional inline clamps when not declared via clamp() in main.py"),
  forces: z.array(INLINE_FORCE).optional().describe("optional inline forces when not declared via load() in main.py"),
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
  description:
    "Advisory structural FEA check (quadratic tets): solves declared clamp()/load() cases in main.py or inline clamps/forces, reporting deflection, 99.5th-percentile stress, sharp-corner warnings, walls/infill stiffness, and strongest print orientation by interlayer bond margin.",
  readOnly: true,
  run: async (p: Doc, a: Args): Promise<Result> => {
    const s = await builtDoc(p);
    if (!("id" in s)) return s;
    const init = await simInit(s);
    const hasInline = !!(a.clamps?.length && a.forces?.length);
    let targets: SimScenario[] = [];

    if (hasInline) {
      const clamps: SimClamp[] = a.clamps!.map((c, i) => ({
        id: `clamp-${i + 1}`,
        label: c.label ?? `Clamp ${i + 1}`,
        point: c.point,
        ...(c.radius ? { radius: c.radius } : {}),
      }));
      const forces: SimForce[] = a.forces!.map((f, i) => ({
        id: `force-${i + 1}`,
        label: f.label ?? `Load ${i + 1}`,
        point: f.point,
        vector: f.vector,
        ...(f.radius ? { radius: f.radius } : {}),
      }));
      targets = [
        {
          id: "inline-1",
          name: a.case ?? "Inline load",
          body: a.body ?? 0,
          material: a.material ?? init.printDefaults.material,
          printSettings: {
            mode: a.mode ?? init.printDefaults.mode,
            walls: a.walls ?? init.printDefaults.walls,
            infill: a.infill ?? init.printDefaults.infill,
            sustained: !!a.sustained,
            ...(init.printDefaults.layerNormal ? { layerNormal: init.printDefaults.layerNormal } : {}),
          },
          clamps,
          forces,
          limits: {
            ...(a.max_deflection ? { maxDeflectionMm: a.max_deflection } : {}),
            ...(a.safety_factor ? { requiredSafetyFactor: a.safety_factor } : {}),
          },
        },
      ];
    } else if (init.scenarios.length) {
      targets = a.case ? init.scenarios.filter((sc) => sc.name.toLowerCase() === a.case!.toLowerCase()) : init.scenarios;
      if (!targets.length) {
        return refused(`no load case named "${a.case}"; declared cases: ${init.scenarios.map((sc) => sc.name).join(", ")}`);
      }
      targets = targets.map((sc) => ({
        ...sc,
        ...(a.body !== undefined ? { body: a.body } : {}),
        ...(a.material ? { material: a.material } : {}),
        printSettings: {
          ...sc.printSettings,
          ...(a.mode ? { mode: a.mode } : {}),
          ...(a.walls !== undefined ? { walls: a.walls } : {}),
          ...(a.infill !== undefined ? { infill: a.infill } : {}),
          ...(a.sustained !== undefined ? { sustained: a.sustained } : {}),
        },
        limits: {
          ...sc.limits,
          ...(a.max_deflection ? { maxDeflectionMm: a.max_deflection } : {}),
          ...(a.safety_factor ? { requiredSafetyFactor: a.safety_factor } : {}),
        },
      }));
    } else {
      return refused(
        "no loads declared: add clamp(face, label=...) and load(face, (fx, fy, fz), label=...) in main.py, or pass clamps and forces to check_load",
        "declare clamp() and load() on the loaded faces in main.py (or pass clamps and forces inline), then call check_load",
      );
    }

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

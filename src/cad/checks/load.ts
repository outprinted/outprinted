import { z } from "zod";
import { builtDoc, type Doc, OK, rebuild, refused, type Result } from "../../commands/commands";
import type { SimResult, SimScenario } from "../sim/types";
import { FeaWorkerError, feaSetupHint, simInit, solveLoadSimulation } from "../sim/worker";

/**
 * Advisory `check_load` MCP command: runs isolated Netgen + NGSolve P2
 * linear-elastic FEA on declared `clamp()`/`load()` cases in main.py, reporting
 * deflection, volume-weighted p99.5 stress, solver reaction equilibrium, and
 * print-axis interlayer ranking with explicit unverified solid-model disclosure.
 */

const CHECK_LOAD_SCHEMA = z.object({
  case: z.string().optional().describe("declared case name; default all"),
  material: z.string().optional().describe("material override (PLA, PETG, ALUMINUM, etc.)"),
  sustained: z.boolean().optional().describe("apply creep knockdown"),
  quality: z.enum(["fast", "standard", "fine"]).optional(),
  check_refinement: z.boolean().optional().describe("check peak stress under mesh refinement"),
});

type Args = z.infer<typeof CHECK_LOAD_SCHEMA>;

const DISCLOSURE =
  "Homogeneous solid linear-elastic P2 FEA (Netgen + NGSolve) — does not model printed walls/infill and is not validated against physical break tests.";

function formatPoint(pt: readonly [number, number, number]): string {
  return `(${pt[0].toFixed(1)}, ${pt[1].toFixed(1)}, ${pt[2].toFixed(1)}) mm`;
}

function formatTargetRatio(ratio: number): string {
  return Number.isInteger(ratio) ? String(ratio) : ratio.toFixed(1);
}

function summarizeResult(name: string, r: SimResult, limits?: SimScenario["limits"]): string[] {
  const m = r.metrics;
  const rb = r.reactionBalance;
  const hotRegion = m.hotRegionStressMpa ?? m.designStressMpa;
  const showHotRegion = hotRegion > m.p995StressMpa * 1.15;
  const targetRatio = limits?.requiredSafetyFactor ?? m.requiredSafetyFactor;
  const defNote = m.deflectionWithinTarget
    ? `within advisory target ${m.maxDeflectionLimitMm} mm`
    : `exceeds advisory target ${m.maxDeflectionLimitMm} mm`;
  const ratioNote =
    m.referenceRatio < 1
      ? `exceeds solid reference by ~${Math.round((1 / Math.max(m.referenceRatio, 1e-6) - 1) * 100)}% (${m.overloadedPct.toFixed(1)}% vol over ref)`
      : `${m.referenceRatio.toFixed(2)}x solid reference (${m.limitingMode})`;
  const targetNote =
    targetRatio !== undefined
      ? m.referenceRatio < targetRatio
        ? `; below advisory target ratio ${formatTargetRatio(targetRatio)}x`
        : `; meets advisory target ratio ${formatTargetRatio(targetRatio)}x (unverified)`
      : "";
  const lines: string[] = [
    `[${name}] ${r.material.name} · homogeneous solid${r.material.sustained ? " · sustained creep derating" : ""}`,
    `- Deflection: ${m.maxDeflectionMm.toFixed(3)} mm at ${formatPoint(m.maxDeflectionAt)} (${defNote})`,
    `- Stress (vol-weighted p99.5): ${m.p995StressMpa.toFixed(2)} MPa${showHotRegion ? ` · hot-region (0.15 mm³): ${hotRegion.toFixed(2)} MPa` : ""} · peak: ${m.peakStressMpa.toFixed(2)} MPa at ${formatPoint(m.peakAt)} (solid ref ${r.material.limitMpa} MPa — ${ratioNote}${targetNote})`,
    `- Reaction equilibrium: ΔF ${rb.forceErrorPct.toFixed(3)}%, ΔM ${rb.momentErrorPct.toFixed(3)}% (${rb.balanced ? "balanced" : "drift > 0.1%"})`,
  ];
  const useHotRegionRatio = showHotRegion && m.peakStressMpa / Math.max(hotRegion, 0.01) > 1.5;
  const spikeBase = useHotRegionRatio ? hotRegion : m.p995StressMpa;
  const spikeLabel = useHotRegionRatio ? "hot-region" : "p99.5";
  if (m.refinementChecked) {
    const confirmedSingularity =
      m.refinementStatus === "confirmed_singularity" ||
      (m.refinementStatus === undefined && m.singularitySuspected && !m.refinementNote?.includes("did not converge"));
    if (confirmedSingularity) {
      lines.push(
        `- Sharp corner advisory: mesh refinement confirmed a stress singularity — raw peak (${m.peakStressMpa.toFixed(1)} MPa) is ${(m.peakStressMpa / Math.max(spikeBase, 0.01)).toFixed(1)}x ${spikeLabel}; use design stress (${m.designStressMpa.toFixed(2)} MPa) and add a fillet near ${formatPoint(m.peakAt)}.${m.refinementNote ? ` ${m.refinementNote}` : ""}`,
      );
    } else {
      lines.push(
        `- Refinement check: ${m.refinementNote ?? `converged (no mesh singularity confirmed; design stress ${m.designStressMpa.toFixed(2)} MPa).`}`,
      );
    }
  } else if (m.singularitySuspected) {
    lines.push(
      `- Sharp corner advisory: raw peak (${m.peakStressMpa.toFixed(1)} MPa) is ${(m.peakStressMpa / Math.max(spikeBase, 0.01)).toFixed(1)}x ${spikeLabel} — add a fillet near ${formatPoint(m.peakAt)} rather than chasing corner mesh stress.`,
    );
  }
  if (m.refinementSkippedReason) {
    lines.push(`- Refinement check skipped: ${m.refinementSkippedReason}`);
  }
  if (r.orientations.length) {
    const ranked = r.orientations.map(
      (o) =>
        `${o.label}: ${o.referenceRatio.toFixed(2)}x (tension ${o.interlayerTensionMpa.toFixed(1)} MPa, shear ${o.interlayerShearMpa.toFixed(1)} MPa, idx ${o.interactionIndex.toFixed(2)})${o.recommended ? " [strongest axis]" : ""}`,
    );
    lines.push(`- Print orientation interlayer ranking: ${ranked.join(" | ")}`);
  }
  for (const w of r.warnings) lines.push(`- Note: ${w}`);
  lines.push(
    `- Solver: ${r.meshStats.engine}, ${r.meshStats.tets} P2 tets, ${r.meshStats.dofs} DOFs, ${r.meshStats.gpCount} Gauss pts, ${r.meshStats.totalMs.toFixed(0)} ms.`,
  );
  return lines;
}

export const CHECK_LOAD = {
  schema: CHECK_LOAD_SCHEMA,
  description:
    "Run advisory homogeneous-solid P2 FEA on declared clamp()/load() cases; reports deflection, volume-weighted p99.5 stress, reaction equilibrium, and print-axis ranking.",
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

    if (!init.feaAvailable) {
      return {
        lines: [init.feaHint ?? feaSetupHint(), DISCLOSURE],
        exit: OK,
        next: init.feaDesktop
          ? "install the optional structural FEA layer in the desktop app, or use layer_statics() in main.py for solver-free beam statics"
          : "run `pnpm setup:fea` to install the optional FEA packages, or use layer_statics() in main.py for solver-free beam statics",
      };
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
        mode: "solid",
        ...(a.sustained !== undefined ? { sustained: a.sustained } : {}),
      },
    }));

    const lines: string[] = [];
    let anyHighStress = false;
    let anyFlex = false;
    let anyRefused = false;
    for (const sc of targets) {
      if (!sc.clamps.length || !sc.forces.length) {
        lines.push(`[${sc.name}] refused — needs at least one clamp() and one load().`);
        anyRefused = true;
        continue;
      }
      try {
        const res = await solveLoadSimulation(s, {
          body: sc.body,
          clamps: sc.clamps,
          forces: sc.forces,
          material: sc.material,
          printSettings: sc.printSettings,
          limits: sc.limits,
          quality: a.quality ?? "standard",
          includeFields: false,
          checkRefinement: a.check_refinement ?? false,
        });
        const minRatio = sc.limits.requiredSafetyFactor ?? 1.5;
        if (res.metrics.referenceRatio < minRatio) anyHighStress = true;
        if (!res.metrics.deflectionWithinTarget) anyFlex = true;
        lines.push(...summarizeResult(sc.name, res, sc.limits));
      } catch (e) {
        anyRefused = true;
        const code = e instanceof FeaWorkerError && e.code ? ` (${e.code})` : "";
        const msg = e instanceof Error ? e.message : String(e);
        lines.push(`[${sc.name}] refused${code}: ${msg}`);
      }
    }
    lines.push(DISCLOSURE);

    return {
      lines,
      // Advisory check: never blocks the completion gate.
      exit: OK,
      next: anyRefused
        ? "fix the refused boundary condition, material, or geometry issue and run check_load again"
        : anyHighStress || anyFlex
          ? `reduce peak stress or deflection (add fillets, ribs, thicker sections, or orient printed() along the strongest layer axis)${rebuild("check_load again")}`
          : "advisory homogeneous-solid estimate complete (not validated against physical break tests; consider testing a physical prototype for load-critical parts)",
    };
  },
};

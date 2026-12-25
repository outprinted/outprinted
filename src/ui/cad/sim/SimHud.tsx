import {
  AlertTriangleIcon,
  AnchorIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  CrosshairIcon,
  InfoIcon,
  Loader2Icon,
  MousePointer2Icon,
  PanelRightCloseIcon,
  PanelRightOpenIcon,
  PlusIcon,
  RotateCcwIcon,
  SparklesIcon,
  TerminalIcon,
  WeightIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";
import { cn } from "@platform/ui/utils.ts";
import type { PartEntry } from "../../../cad/shared";
import { SIM_MATERIALS, type SimResult, type SimScenario } from "../../../cad/sim/types";
import { describeForceFootprint, type LiveMetrics } from "./simMath";

/**
 * Interactive 3D FEA `Stress test` HUD: viewport-overlaid scenario tabs and
 * bottom tool pill (`SimStageOverlays`), plus docked side-by-side Results panel
 * (`SimResultsPanel`) with honest unverified solid-model disclosure and solver
 * reaction-equilibrium diagnostics.
 */

export type SimTool = "select" | "clamp" | "force";

function formatLimitingMode(mode: string): string {
  if (mode === "interlayer_tension") return "Interlayer tension";
  if (mode === "interlayer_shear") return "Interlayer shear";
  if (mode === "in_plane_tension") return "In-plane tension";
  if (mode === "von_mises") return "von Mises";
  return mode;
}

interface OverlayProps {
  scenarios: readonly SimScenario[];
  activeId: string;
  scenario: SimScenario;
  printedParts: readonly PartEntry[];
  feaAvailable: boolean;
  tool: SimTool;
  onTool: (t: SimTool) => void;
  onSelectScenario: (id: string) => void;
  onAddScenario: () => void;
  onRemoveScenario: (id: string) => void;
  onUpdateScenario: (patch: Partial<SimScenario>) => void;
  onResetScenario: () => void;
  hasResult: boolean;
  resultsOpen: boolean;
  onToggleResults: () => void;
  onStrengthen: () => void;
  onClose: () => void;
}

export function SimStageOverlays({
  scenarios,
  activeId,
  scenario,
  printedParts,
  feaAvailable,
  tool,
  onTool,
  onSelectScenario,
  onAddScenario,
  onRemoveScenario,
  onUpdateScenario,
  onResetScenario,
  hasResult,
  resultsOpen,
  onToggleResults,
  onStrengthen,
  onClose,
}: OverlayProps) {
  return (
    <>
      {/* Scenario tab strip + Results toggle positioned cleanly below the viewport lens bar */}
      <div className="pointer-events-none absolute top-[92px] right-3 left-3 z-20 flex items-start justify-between gap-2">
        <div
          data-testid="sim-scenario-bar"
          className="pointer-events-auto inline-flex max-w-[calc(100%-108px)] flex-wrap items-center gap-1 rounded-lg border border-border-strong bg-surface/95 p-1 text-meta shadow-lg shadow-black/40 backdrop-blur"
        >
          {scenarios.map((sc) => {
            const active = sc.id === activeId;
            return (
              <div
                key={sc.id}
                className={cn(
                  "inline-flex h-6 items-center gap-1 rounded px-2 transition-colors",
                  active ? "bg-surface-3 text-foreground" : "text-muted-foreground hover:bg-surface-2 hover:text-foreground",
                )}
              >
                <button type="button" onClick={() => onSelectScenario(sc.id)} className="cursor-pointer font-medium">
                  {sc.name}
                  {sc.edited ? <span className="ml-1 text-dim">(edited)</span> : null}
                </button>
                {scenarios.length > 1 && (
                  <button
                    type="button"
                    onClick={() => onRemoveScenario(sc.id)}
                    aria-label={`Close ${sc.name}`}
                    className="ml-0.5 cursor-pointer text-dim hover:text-foreground"
                  >
                    <XIcon className="size-3" />
                  </button>
                )}
              </div>
            );
          })}
          <button
            type="button"
            onClick={onAddScenario}
            title="New load case"
            aria-label="New load case"
            className="inline-flex size-6 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-surface-2 hover:text-foreground"
          >
            <PlusIcon className="size-3.5" />
          </button>

          {printedParts.length > 1 && (
            <>
              <span className="h-4 w-px bg-border" aria-hidden />
              <select
                aria-label="Simulated part"
                value={scenario.body}
                onChange={(e) =>
                  onUpdateScenario({
                    body: Number(e.target.value),
                    clamps: [],
                    forces: [],
                  })
                }
                className="h-6 cursor-pointer rounded bg-surface-2 px-1.5 text-meta text-foreground outline-none"
              >
                {printedParts.map((p) => (
                  <option key={p.id} value={p.bodies[0] ?? 0}>
                    {p.name}
                  </option>
                ))}
              </select>
            </>
          )}

          <span className="h-4 w-px bg-border" aria-hidden />
          <button
            type="button"
            onClick={onClose}
            title="Exit Stress test mode"
            className="inline-flex h-6 cursor-pointer items-center gap-1 rounded px-1.5 text-dim hover:bg-surface-2 hover:text-foreground"
          >
            <XIcon className="size-3.5" />
            <span>Exit</span>
          </button>
        </div>

        {!resultsOpen && (
          <button
            type="button"
            onClick={onToggleResults}
            data-testid="sim-results-toggle"
            className="pointer-events-auto inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-border-strong bg-surface/95 px-2.5 text-meta font-medium text-foreground shadow-lg shadow-black/40 backdrop-blur hover:bg-surface-2"
          >
            <PanelRightOpenIcon className="size-3.5 text-primary" />
            Results
          </button>
        )}
      </div>

      {/* Bottom floating interactive tool bar (keeps clear of bottom-right ViewCube) */}
      {feaAvailable && (
        <div className="pointer-events-none absolute right-[168px] bottom-3 left-3 z-20 flex flex-col items-start gap-1.5">
          {(tool === "clamp" || tool === "force") && (
            <div className="pointer-events-none rounded-full border border-primary/40 bg-surface/95 px-3 py-1 text-meta text-foreground shadow-lg backdrop-blur">
              {tool === "clamp" ? "Click any face to clamp it fixed" : "Click any face to push or pull with a force"}
            </div>
          )}
          <div
            data-testid="sim-bottom-toolbar"
            className="pointer-events-auto inline-flex items-center gap-0.5 whitespace-nowrap rounded-xl border border-border-strong bg-surface/95 p-1 text-[11.5px] shadow-xl shadow-black/50 backdrop-blur"
          >
            <button
              type="button"
              onClick={() => onTool("select")}
              title="Select and drag forces"
              className={cn(
                "inline-flex h-7 cursor-pointer items-center gap-1 whitespace-nowrap rounded-lg px-2 font-medium transition",
                tool === "select" ? "bg-primary/18 text-primary" : "text-muted-foreground hover:bg-surface-3 hover:text-foreground",
              )}
            >
              <MousePointer2Icon className="size-3.5 shrink-0" />
              <span className="sr-only sm:not-sr-only">Select</span>
            </button>

            <button
              type="button"
              data-testid="sim-add-force"
              onClick={() => onTool(tool === "force" ? "select" : "force")}
              title="Click a face on the part to add a force"
              className={cn(
                "inline-flex h-7 cursor-pointer items-center gap-1 whitespace-nowrap rounded-lg px-2 font-medium transition",
                tool === "force" ? "bg-fuchsia-500/20 text-fuchsia-300" : "text-muted-foreground hover:bg-surface-3 hover:text-foreground",
              )}
            >
              <WeightIcon className="size-3.5 shrink-0" />
              <span>Add force</span>
            </button>

            <button
              type="button"
              data-testid="sim-add-clamp"
              onClick={() => onTool(tool === "clamp" ? "select" : "clamp")}
              title="Click a face on the part to hold it fixed"
              className={cn(
                "inline-flex h-7 cursor-pointer items-center gap-1 whitespace-nowrap rounded-lg px-2 font-medium transition",
                tool === "clamp" ? "bg-sky-500/20 text-sky-300" : "text-muted-foreground hover:bg-surface-3 hover:text-foreground",
              )}
            >
              <AnchorIcon className="size-3.5 shrink-0" />
              <span>Add clamp</span>
            </button>

            {(scenario.clamps.length > 0 || scenario.forces.length > 0) && (
              <>
                <span className="h-4 w-px bg-border" aria-hidden />
                <button
                  type="button"
                  onClick={onResetScenario}
                  title="Reset clamps and forces"
                  className="inline-flex h-7 cursor-pointer items-center gap-1 whitespace-nowrap rounded-lg px-2 text-dim transition hover:bg-surface-3 hover:text-foreground"
                >
                  <RotateCcwIcon className="size-3.5 shrink-0" />
                  <span className="hidden sm:inline">Reset</span>
                </button>
              </>
            )}

            {hasResult && (
              <>
                <span className="h-4 w-px bg-border" aria-hidden />
                <button
                  type="button"
                  onClick={onStrengthen}
                  title="Ask the coding agent to improve high-stress regions in main.py"
                  className="inline-flex h-7 cursor-pointer items-center gap-1 whitespace-nowrap rounded-lg px-2 font-medium text-foreground transition hover:bg-primary/15 hover:text-primary"
                >
                  <SparklesIcon className="size-3.5 shrink-0 text-primary" />
                  <span>Change</span>
                </button>
              </>
            )}
          </div>
        </div>
      )}
    </>
  );
}

interface PanelProps {
  scenario: SimScenario;
  onUpdateScenario: (patch: Partial<SimScenario>) => void;
  feaAvailable: boolean;
  feaDesktop?: boolean;
  feaHint: string | null;
  installingFea?: boolean;
  onInstallFea?: () => void;
  result: SimResult | null;
  live: LiveMetrics | null;
  solving: boolean;
  roughPreview: boolean;
  error: string | null;
  exaggerateOn: boolean;
  exaggerateFactor: number;
  onToggleExaggerate: (on: boolean) => void;
  onExaggerateFactor: (k: number) => void;
  onFindWeakPoint: () => void;
  onExplain: () => void;
  onCollapse: () => void;
}

export function SimResultsPanel({
  scenario,
  onUpdateScenario,
  feaAvailable,
  feaDesktop,
  feaHint,
  installingFea,
  onInstallFea,
  result,
  live,
  solving,
  roughPreview,
  error,
  exaggerateOn,
  exaggerateFactor,
  onToggleExaggerate,
  onExaggerateFactor,
  onFindWeakPoint,
  onExplain,
  onCollapse,
}: PanelProps) {
  const [detailsOpen, setDetailsOpen] = useState(false);

  const m = live;
  const stressRatio = m ? Math.min(1, 1 / Math.max(m.referenceRatio, 1e-3)) : 0;
  const overloaded = !!m && m.referenceRatio < 1;
  const exceedsDeflection = !!m && !m.deflectionWithinTarget;
  const targetRatio = scenario.limits.requiredSafetyFactor ?? result?.metrics.requiredSafetyFactor;
  const targetRatioStr = targetRatio !== undefined ? (Number.isInteger(targetRatio) ? String(targetRatio) : targetRatio.toFixed(1)) : null;
  const belowTargetRatio = !!m && targetRatio !== undefined && m.referenceRatio < targetRatio;
  const showHotRegion = !!m && m.hotRegionStressMpa > m.p995StressMpa * 1.15;
  const isKnownMaterial = SIM_MATERIALS.some((mat) => mat.id === scenario.material);
  const needsClamp = scenario.clamps.length === 0;
  const needsForce = !needsClamp && scenario.forces.length === 0;
  const rb = result?.reactionBalance ?? null;
  const eqBalanced = !!rb && rb.balanced && rb.forceErrorPct < 0.1 && rb.momentErrorPct < 0.1;

  return (
    <aside
      data-testid="sim-results-panel"
      className="flex h-full w-[268px] shrink-0 flex-col overflow-y-auto border-l border-border bg-surface text-meta text-foreground"
    >
      <div className="flex h-9 shrink-0 items-center justify-between border-b border-border px-3">
        <div className="flex items-center gap-1.5">
          <span className="font-semibold text-meta text-foreground">Stress test</span>
          <span className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[10px] text-dim">P2 FEA</span>
        </div>
        <button
          type="button"
          onClick={onCollapse}
          data-testid="sim-results-toggle"
          title="Hide results panel"
          aria-label="Hide results panel"
          className="inline-flex size-6 cursor-pointer items-center justify-center rounded text-dim hover:bg-surface-3 hover:text-foreground"
        >
          <PanelRightCloseIcon className="size-3.5" />
        </button>
      </div>

      {/* Missing optional FEA runtime setup state */}
      {!feaAvailable ? (
        <div data-testid="sim-fea-unavailable" className="flex flex-1 flex-col gap-3 p-3 text-[11.5px]">
          <div className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 p-2.5 text-warning">
            <TerminalIcon className="mt-0.5 size-4 shrink-0" />
            <div className="flex flex-col gap-1">
              <span className="font-semibold">FEA solver not installed</span>
              <span className="text-[11px] leading-relaxed text-foreground/85">
                {feaHint ?? "Install the optional isolated Netgen + NGSolve runtime to run structural load checks."}
              </span>
            </div>
          </div>
          {feaDesktop ? (
            <>
              <button
                type="button"
                disabled={installingFea || !onInstallFea}
                onClick={onInstallFea}
                data-testid="sim-install-fea"
                className="inline-flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-md border border-primary/40 bg-primary/15 px-3 font-medium text-primary transition hover:bg-primary/25 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {installingFea && <Loader2Icon className="size-3.5 animate-spin" />}
                <span>{installingFea ? "Installing FEA solver…" : "Install FEA solver"}</span>
              </button>
              {error && (
                <div className="rounded border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-[11px] text-destructive">
                  {error}
                </div>
              )}
            </>
          ) : (
            <>
              <div className="rounded-md border border-border bg-surface-2 px-2.5 py-2 font-mono text-[11px] text-foreground">
                pnpm setup:fea
              </div>
              <p className="text-[11px] leading-relaxed text-dim">
                Installs the optional Netgen/NGSolve FEA packages into <code className="font-mono">.cache/fea</code> alongside your Python runtime.
              </p>
            </>
          )}
        </div>
      ) : (
        <>
          {/* Honest advisory banner — never shows a green "Estimated pass" badge */}
          {m && result ? (
            <div
              data-testid="sim-advisory-banner"
              className={cn(
                "flex flex-col gap-2 border-b border-border p-3",
                overloaded ? "bg-destructive/12" : belowTargetRatio || exceedsDeflection || roughPreview ? "bg-warning/10" : "bg-surface-2/70",
              )}
            >
              <div className="flex items-start gap-1.5">
                {overloaded ? (
                  <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0 text-destructive" />
                ) : belowTargetRatio || exceedsDeflection ? (
                  <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0 text-warning" />
                ) : (
                  <InfoIcon className="mt-0.5 size-3.5 shrink-0 text-amber-400" />
                )}
                <div className="flex flex-col gap-0.5">
                  <div
                    className={cn(
                      "font-semibold text-[12px] leading-tight",
                      overloaded ? "text-destructive" : belowTargetRatio || exceedsDeflection ? "text-warning" : "text-foreground",
                    )}
                  >
                    {overloaded
                      ? `Overload vs solid reference (~${Math.round(m.overloadLoadPct)}%)`
                      : belowTargetRatio
                        ? `Below advisory target ratio (${targetRatioStr}×)`
                        : exceedsDeflection
                          ? "Exceeds stiffness target"
                          : roughPreview
                            ? "Rough unverified preview"
                            : "Unverified solid linear-elastic estimate"}
                  </div>
                  <div className="text-[10.5px] text-dim">
                    Homogeneous solid · unverified (no break-test calibration)
                  </div>
                  {targetRatio !== undefined && targetRatioStr !== null && (
                    <div
                      data-testid="sim-target-ratio"
                      className={cn("text-[10.5px]", belowTargetRatio ? "text-warning" : "text-muted-foreground")}
                    >
                      {belowTargetRatio
                        ? `below advisory target ratio ${targetRatioStr}×`
                        : `meets advisory target ratio ${targetRatioStr}× (unverified)`}
                    </div>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2 pt-0.5">
                <div>
                  <div className="font-semibold text-[13px] leading-tight tabular-nums">
                    {roughPreview ? "≈ " : ""}
                    {m.maxDeflectionMm < 10 ? m.maxDeflectionMm.toFixed(3) : m.maxDeflectionMm.toFixed(2)} mm
                  </div>
                  <div className="text-[10.5px] text-dim">
                    Deflection · target {result.metrics.maxDeflectionLimitMm} mm
                  </div>
                </div>
                <div className="text-right">
                  {solving && !roughPreview ? (
                    <div className="inline-flex items-center gap-1 font-semibold text-[12px] text-foreground">
                      <Loader2Icon className="size-3 animate-spin text-primary" />
                      <span>Solving…</span>
                    </div>
                  ) : (
                    <>
                      <div
                        className={cn(
                          "font-semibold text-[13px] leading-tight tabular-nums",
                          overloaded ? "text-destructive" : "text-foreground",
                        )}
                      >
                        {roughPreview ? "≈ " : ""}
                        {m.referenceRatio >= 10 ? m.referenceRatio.toFixed(1) : m.referenceRatio.toFixed(2)}× solid ref
                      </div>
                      <div className="text-[10.5px] text-dim">
                        {m.yieldsAtLoadN
                          ? `Ref limit ≈ ${m.yieldsAtLoadN} N`
                          : formatLimitingMode(m.limitingMode)}
                      </div>
                    </>
                  )}
                </div>
              </div>

              {/* Numerical solver equilibrium check (green check icon strictly for solver force/moment balance) */}
              {rb && (
                <div
                  data-testid="sim-equilibrium-badge"
                  className="flex items-center gap-1.5 rounded border border-border/80 bg-surface/70 px-2 py-1 font-mono text-[10.5px]"
                >
                  {eqBalanced ? (
                    <CheckCircle2Icon className="size-3 shrink-0 text-success" />
                  ) : (
                    <AlertTriangleIcon className="size-3 shrink-0 text-warning" />
                  )}
                  <span className="text-muted-foreground">
                    Equilibrium: ΔF {rb.forceErrorPct.toFixed(2)}% · ΔM {rb.momentErrorPct.toFixed(2)}%
                  </span>
                </div>
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-1.5 border-b border-border p-3">
              <div className="flex items-center gap-1.5 font-semibold text-[13px]">
                {solving ? (
                  <>
                    <Loader2Icon className="size-3.5 animate-spin text-primary" />
                    <span>Solving P2 FEA…</span>
                  </>
                ) : (
                  <span>Ready to stress test</span>
                )}
              </div>
              <p className="text-[11px] leading-relaxed text-dim">
                {needsClamp
                  ? "Step 1: click any face on the part to hold it fixed (a wall plate, bolt hole, or mount)."
                  : needsForce
                    ? "Step 2: click a face to push or pull it with a force arrow."
                    : "Adjust material or load vectors below."}
              </p>
            </div>
          )}

          {error && (
            <div className="border-b border-destructive/30 bg-destructive/10 px-3 py-2 text-[11px] text-destructive">
              {error}
            </div>
          )}

          {/* Main results body */}
          <div className="flex flex-1 flex-col gap-3 p-3">
            {m && result && (
              <>
                <button
                  type="button"
                  onClick={onExplain}
                  className="inline-flex w-fit cursor-pointer items-center gap-1.5 rounded-md border border-primary/35 bg-primary/12 px-2.5 py-1 text-meta font-medium text-primary transition hover:bg-primary/20"
                >
                  <SparklesIcon className="size-3.5" />
                  Explain this result
                </button>

                {/* Stress bar + sharp-corner advisory */}
                <div className="flex flex-col gap-1">
                  <div className="flex items-baseline justify-between gap-2">
                    <div>
                      <div className="text-[11px] text-dim">Volume p99.5 stress</div>
                      <div className="font-mono font-semibold text-[13px] tabular-nums">
                        {roughPreview ? "≈ " : ""}
                        {m.p995StressMpa.toFixed(2)} MPa
                      </div>
                    </div>
                    <div className="text-right">
                      <div className="text-[11px] text-dim">Solid ref limit</div>
                      <div className="font-mono font-semibold text-[13px] tabular-nums">{result.material.limitMpa} MPa</div>
                    </div>
                  </div>
                  {showHotRegion && (
                    <div
                      data-testid="sim-hot-region-stress"
                      className="flex items-center justify-between rounded border border-warning/40 bg-warning/10 px-2 py-1 text-[10.5px]"
                    >
                      <span className="text-warning">Hot-region (0.15 mm³)</span>
                      <span className="font-mono font-semibold text-foreground tabular-nums">
                        {roughPreview ? "≈ " : ""}
                        {m.hotRegionStressMpa.toFixed(2)} MPa
                      </span>
                    </div>
                  )}
                  <div className="relative h-3 w-full overflow-hidden rounded-full bg-surface-3">
                    <div
                      className="h-full rounded-l-full"
                      style={{
                        width: `${Math.max(4, Math.min(100, stressRatio * 100))}%`,
                        background: "linear-gradient(90deg, #1d4ed8 0%, #06b6d4 35%, #22c55e 62%, #eab308 82%, #ef4444 100%)",
                      }}
                    />
                    <div
                      className="absolute top-0 bottom-0 w-1.5 -translate-x-1/2 rounded-full bg-white shadow"
                      style={{ left: `${Math.max(4, Math.min(98, stressRatio * 100))}%` }}
                    />
                  </div>
                  <div className="flex items-center justify-between text-[11px]">
                    <button
                      type="button"
                      onClick={onFindWeakPoint}
                      className="inline-flex cursor-pointer items-center gap-1 rounded border border-border bg-surface-2 px-2 py-0.5 font-medium text-foreground transition hover:border-primary/60 hover:bg-surface-3"
                    >
                      <CrosshairIcon className="size-3" />
                      Find weak point
                    </button>
                    <span className="font-mono text-[10.5px] text-dim">
                      Peak {m.peakStressMpa.toFixed(1)} MPa
                    </span>
                  </div>
                  {m.singularitySuspected && (() => {
                    const useHotRatio = showHotRegion && m.peakStressMpa / Math.max(m.hotRegionStressMpa, 0.01) > 1.5;
                    const spikeBase = useHotRatio ? m.hotRegionStressMpa : m.p995StressMpa;
                    const spikeLabel = useHotRatio ? "hot-region" : "p99.5";
                    return (
                      <div className="mt-1 rounded border border-warning/40 bg-warning/10 px-2 py-1 text-[10.5px] leading-snug text-warning">
                        Sharp-corner spike ({(m.peakStressMpa / Math.max(spikeBase, 0.01)).toFixed(1)}× {spikeLabel}) — add a fillet at the peak rather than trusting raw corner stress.
                      </div>
                    );
                  })()}
                </div>

                {/* Exaggerate bending toggle */}
                <div className="flex items-center justify-between gap-2 pt-0.5">
                  <span className="text-muted-foreground">Exaggerate bending</span>
                  <div className="flex items-center gap-2">
                    {exaggerateOn && (
                      <button
                        type="button"
                        onClick={() => onExaggerateFactor(exaggerateFactor >= 40 ? 1 : Math.round(exaggerateFactor * 2))}
                        title="Click to step magnification"
                        className="cursor-pointer rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] text-dim hover:text-foreground"
                      >
                        ×{exaggerateFactor < 10 ? exaggerateFactor.toFixed(1).replace(/\.0$/, "") : Math.round(exaggerateFactor)}
                      </button>
                    )}
                    <button
                      type="button"
                      role="switch"
                      aria-checked={exaggerateOn}
                      aria-label="Exaggerate bending"
                      onClick={() => onToggleExaggerate(!exaggerateOn)}
                      className={cn(
                        "relative inline-flex h-5 w-9 cursor-pointer items-center rounded-full transition-colors",
                        exaggerateOn ? "bg-primary" : "bg-surface-3",
                      )}
                    >
                      <span
                        className={cn(
                          "inline-block size-3.5 rounded-full bg-white shadow transition-transform",
                          exaggerateOn ? "translate-x-[18px]" : "translate-x-[3px]",
                        )}
                      />
                    </button>
                  </div>
                </div>

                {/* Live print orientation interlayer ranking cards */}
                {m.orientations.length > 0 && (
                  <div className="flex flex-col gap-1.5">
                    <div className="text-[11px] font-semibold text-muted-foreground">Print orientation interlayer ranking</div>
                    <div className="flex flex-col gap-1">
                      {m.orientations.map((o) => (
                        <div
                          key={o.label}
                          className={cn(
                            "flex flex-col gap-0.5 rounded-lg border px-2 py-1.5 text-[10.5px]",
                            o.recommended ? "border-primary/40 bg-primary/8" : "border-border bg-surface-2/40",
                          )}
                        >
                          <div className="flex items-center justify-between gap-1">
                            <span className={cn("truncate font-medium", o.recommended ? "text-foreground" : "text-muted-foreground")}>
                              {o.label}
                            </span>
                            <span className="shrink-0 font-mono text-foreground tabular-nums">
                              {o.referenceRatio.toFixed(2)}×
                            </span>
                          </div>
                          <div className="flex items-center justify-between font-mono text-[10px] text-dim">
                            <span>
                              σz+ {o.interlayerTensionMpa.toFixed(1)} · τ {o.interlayerShearMpa.toFixed(1)} MPa
                            </span>
                            {o.recommended && <span className="font-sans font-medium text-primary">Strongest axis</span>}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}

            {/* Material & creep controls (strictly homogeneous solid — no fake wall/infill stiffness hacks) */}
            <div className="flex flex-col gap-2 rounded-lg border border-border bg-surface-2/60 p-2.5">
              <div className="flex items-center justify-between gap-2">
                <label className="text-[11px] text-dim" htmlFor="sim-material-select">
                  Material
                </label>
                <select
                  id="sim-material-select"
                  value={scenario.material}
                  onChange={(e) => onUpdateScenario({ material: e.target.value })}
                  className="h-6 cursor-pointer rounded border border-border bg-surface px-1.5 text-[11px] text-foreground outline-none focus:border-primary"
                >
                  {!isKnownMaterial && (
                    <option value={scenario.material} disabled>
                      {scenario.material} (unsupported)
                    </option>
                  )}
                  {SIM_MATERIALS.map((mat) => (
                    <option key={mat.id} value={mat.id}>
                      {mat.name}
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="text-dim">Model</span>
                <span className="font-mono text-[10.5px] text-muted-foreground">Homogeneous solid</span>
              </div>

              <label className="flex cursor-pointer items-center justify-between gap-2 text-[11px] text-dim">
                <span>Sustained load (creep)</span>
                <input
                  type="checkbox"
                  checked={!!scenario.printSettings.sustained}
                  onChange={(e) =>
                    onUpdateScenario({
                      printSettings: { ...scenario.printSettings, sustained: e.target.checked },
                    })
                  }
                  className="accent-primary"
                />
              </label>
            </div>

            {result && m && (
              <div className="border-t border-border pt-2">
                <button
                  type="button"
                  onClick={() => setDetailsOpen((v) => !v)}
                  className="flex w-full cursor-pointer items-center justify-between text-meta font-medium text-foreground/90 hover:text-foreground"
                >
                  <span>Solver details</span>
                  {detailsOpen ? <ChevronDownIcon className="size-3.5 text-dim" /> : <ChevronRightIcon className="size-3.5 text-dim" />}
                </button>
                {detailsOpen && (
                  <div className="mt-2 flex flex-col gap-1.5 text-[10.5px] text-dim">
                    <div className="font-mono">
                      {result.meshStats.engine} · {result.meshStats.tets.toLocaleString()} P2 tets · {result.meshStats.dofs.toLocaleString()} DOFs
                    </div>
                    <div className="font-mono">
                      {result.meshStats.gpCount.toLocaleString()} Gauss pts · h {result.meshStats.hMm.toFixed(2)} mm · {Math.round(result.meshStats.totalMs)} ms
                      {result.meshStats.factorHit ? " (cached)" : ""}
                    </div>
                    <div className="font-mono">
                      p95: {m.p95StressMpa.toFixed(2)} · p99.5: {m.p995StressMpa.toFixed(2)}
                      {showHotRegion ? ` · hot-region: ${m.hotRegionStressMpa.toFixed(2)}` : ""} · peak: {m.peakStressMpa.toFixed(2)} MPa
                    </div>
                    {result.forces.map((rf, idx) => {
                      const scForce = scenario.forces.find((f) => f.id === rf.id) ?? scenario.forces[idx];
                      const footprint = describeForceFootprint(scForce, rf);
                      if (!footprint) return null;
                      return (
                        <div key={rf.id || idx} className="font-mono" data-testid="sim-force-footprint">
                          {result.forces.length > 1 ? `${rf.label || `Force ${idx + 1}`} footprint` : "Footprint"}: {footprint}
                        </div>
                      );
                    })}
                    <div className="text-foreground/75">{result.modelAssumption.note}</div>
                    {result.warnings.map((w, i) => (
                      <div key={i} className="rounded bg-warning/10 px-2 py-1 text-warning">
                        {w}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div className="mt-auto border-t border-border pt-2 text-[10.5px] leading-snug text-dim/85">
              Homogeneous solid linear-elastic P2 FEA — does not model printed walls or infill and is not validated against physical break tests.
            </div>
          </div>
        </>
      )}
    </aside>
  );
}

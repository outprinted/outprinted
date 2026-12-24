import {
  AnchorIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CrosshairIcon,
  Loader2Icon,
  MousePointer2Icon,
  PanelRightCloseIcon,
  PanelRightOpenIcon,
  PlusIcon,
  RotateCcwIcon,
  SparklesIcon,
  WeightIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";
import { cn } from "@platform/ui/utils.ts";
import type { PartEntry } from "../../../cad/shared";
import { SIM_MATERIALS, type SimResult, type SimScenario } from "../../../cad/sim/types";
import type { LiveMetrics } from "./simMath";

/**
 * Interactive structural simulation HUD: viewport-overlaid scenario tabs +
 * bottom tool pill (`SimStageOverlays`), and docked side-by-side Results panel
 * (`SimResultsPanel`) so the 3D model and its callouts are never obscured.
 */

export type SimTool = "select" | "clamp" | "force";

interface OverlayProps {
  scenarios: readonly SimScenario[];
  activeId: string;
  scenario: SimScenario;
  printedParts: readonly PartEntry[];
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
      {/* Scenario tab strip + Results toggle cleanly positioned below the lens bar */}
      <div className="pointer-events-none absolute top-[92px] right-3 left-3 z-20 flex items-start justify-between gap-2">
        <div
          data-testid="sim-scenario-bar"
          className="pointer-events-auto inline-flex max-w-[calc(100%-96px)] flex-wrap items-center gap-1 rounded-lg border border-border-strong bg-surface/95 p-1 text-meta shadow-lg shadow-black/40 backdrop-blur"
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
            title="New load simulation case"
            aria-label="New load simulation case"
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
            title="Exit simulation mode"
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

      {/* Bottom floating interactive tool bar */}
      <div className="pointer-events-none absolute right-3 bottom-3 left-3 z-20 flex flex-col items-center gap-1.5">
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
                title="Ask the coding agent to strengthen weak spots in main.py"
                className="inline-flex h-7 cursor-pointer items-center gap-1 whitespace-nowrap rounded-lg px-2 font-medium text-foreground transition hover:bg-primary/15 hover:text-primary"
              >
                <SparklesIcon className="size-3.5 shrink-0 text-primary" />
                <span>Change</span>
              </button>
            </>
          )}
        </div>
      </div>
    </>
  );
}

interface PanelProps {
  scenario: SimScenario;
  onUpdateScenario: (patch: Partial<SimScenario>) => void;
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
  const stressRatio = m ? Math.min(1, 1 / Math.max(m.safetyFactor, 1e-3)) : 0;
  const overloaded = !!m && m.safetyFactor < 1;
  const passing = !!m && m.deflectionPass && m.strengthPass && !roughPreview;
  const needsClamp = scenario.clamps.length === 0;
  const needsForce = !needsClamp && scenario.forces.length === 0;
  const bestOrient = m?.orientations[0] ?? result?.bestOrientation ?? null;

  return (
    <aside
      data-testid="sim-results-panel"
      className="flex h-full w-[256px] shrink-0 flex-col overflow-y-auto border-l border-border bg-surface text-meta text-foreground"
    >
      <div className="flex h-9 shrink-0 items-center justify-between border-b border-border px-3">
        <span className="font-semibold text-meta text-foreground">Results</span>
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

      {/* Status header card */}
      {m && result ? (
        <div
          className={cn(
            "flex flex-col gap-2 border-b border-border p-3",
            overloaded || !m.deflectionPass || !m.strengthPass
              ? "bg-destructive/12"
              : roughPreview
                ? "bg-warning/10"
                : "bg-success/10",
          )}
        >
          <div className="flex items-start justify-between gap-2">
            <div>
              <div className="font-semibold text-[13.5px] leading-tight tabular-nums">
                Deflection {roughPreview ? "≈ " : ""}
                {m.maxDeflectionMm < 10 ? m.maxDeflectionMm.toFixed(3) : m.maxDeflectionMm.toFixed(2)} mm
              </div>
              <div className="text-[11px] text-dim">Largest movement</div>
            </div>
            <div className="text-right">
              <div
                className={cn(
                  "text-[11px] font-semibold",
                  roughPreview ? "text-warning" : m.deflectionPass ? "text-success" : "text-destructive",
                )}
              >
                {roughPreview ? "Rough estimate" : m.deflectionPass ? "Estimated pass" : "Too flexible"}
              </div>
              <div className="text-[11px] text-dim">Limit {result.metrics.maxDeflectionLimitMm} mm</div>
            </div>
          </div>

          <div className="flex items-start justify-between gap-2">
            {solving && !roughPreview ? (
              <div className="flex items-center gap-1.5 font-semibold text-[13px] text-foreground">
                <Loader2Icon className="size-3.5 animate-spin text-primary" />
                <span>Recalculating…</span>
              </div>
            ) : overloaded ? (
              <div>
                <div className="font-semibold text-[13.5px] leading-tight text-destructive tabular-nums">
                  Overloaded by ≈ {Math.round(m.overloadedPct)}%
                </div>
                <div className="text-[11px] text-dim">
                  {m.yieldsAtLoadN ? `Yields at a load of ≈ ${m.yieldsAtLoadN} N` : `Yields at ≈ ${Math.round(m.yieldsAtScale * 100)}% of load`}
                </div>
              </div>
            ) : (
              <div>
                <div className="font-semibold text-[13.5px] leading-tight tabular-nums">
                  Safety factor {roughPreview ? "≈ " : ""}
                  {m.safetyFactor >= 10 ? m.safetyFactor.toFixed(1) : m.safetyFactor.toFixed(2)}
                </div>
                <div className="text-[11px] text-dim">
                  {result.metrics.limitingMode === "interlayer bond" && result.material.yieldZMpa
                    ? `Interlayer bond (${result.material.yieldZMpa} MPa Z)`
                    : "Material limit ÷ stress"}
                </div>
              </div>
            )}

            <div className="text-right">
              <div
                className={cn(
                  "text-[11px] font-semibold",
                  roughPreview
                    ? "text-warning"
                    : overloaded
                      ? "text-destructive"
                      : m.strengthPass
                        ? "text-success"
                        : "text-warning",
                )}
              >
                {roughPreview ? "Rough estimate" : overloaded ? "Too weak" : m.strengthPass ? "Estimated pass" : "Low margin"}
              </div>
              <div className="text-[11px] text-dim">Required {result.metrics.requiredSafetyFactor.toFixed(1)}</div>
            </div>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-1.5 border-b border-border p-3">
          <div className="flex items-center gap-1.5 font-semibold text-[13px]">
            {solving ? (
              <>
                <Loader2Icon className="size-3.5 animate-spin text-primary" />
                <span>Solving quadratic FEA…</span>
              </>
            ) : (
              <span>Ready to simulate</span>
            )}
          </div>
          <p className="text-[11px] leading-relaxed text-dim">
            {needsClamp
              ? "Step 1: click any face on the part to hold it fixed (a wall plate, bolt hole, or mount)."
              : needsForce
                ? "Step 2: click a face to push or pull it with a force arrow."
                : "Adjust material, walls, or loads below."}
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

            <div className="flex flex-col gap-1">
              <div className="flex items-baseline justify-between gap-2">
                <div>
                  <div className="text-[11px] text-dim">{m.singularitySuspected ? "Stress (99.5th pct)" : "Peak stress"}</div>
                  <div className="font-mono font-semibold text-[13px] tabular-nums">
                    {roughPreview ? "≈ " : ""}
                    {m.designStressMpa.toFixed(2)} MPa
                  </div>
                </div>
                <div className="text-right">
                  <div className="text-[11px] text-dim">Material limit</div>
                  <div className="font-mono font-semibold text-[13px] tabular-nums">{result.material.limitMpa} MPa</div>
                </div>
              </div>
              <div className="relative h-3 w-full overflow-hidden rounded-full bg-surface-3">
                <div
                  className="h-full rounded-l-full"
                  style={{
                    width: `${Math.max(6, Math.min(100, stressRatio * 100))}%`,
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
                <span className={cn("font-medium", overloaded ? "text-destructive" : passing ? "text-warning" : "text-dim")}>
                  {overloaded ? "Past yield limit" : "Safety margin"}
                </span>
              </div>
            </div>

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
          </>
        )}

        {/* Material & 3D print structure controls */}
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
              {SIM_MATERIALS.map((mat) => (
                <option key={mat.id} value={mat.id}>
                  {mat.name}
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-dim">Structure</span>
            <div className="inline-flex rounded border border-border bg-surface p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => onUpdateScenario({ printSettings: { ...scenario.printSettings, mode: "solid" } })}
                className={cn(
                  "cursor-pointer rounded px-2 py-0.5 font-medium transition",
                  scenario.printSettings.mode === "solid" ? "bg-surface-3 text-foreground" : "text-dim hover:text-foreground",
                )}
              >
                Solid
              </button>
              <button
                type="button"
                onClick={() =>
                  onUpdateScenario({
                    printSettings: {
                      ...scenario.printSettings,
                      mode: "printed",
                      walls: scenario.printSettings.walls ?? 2,
                      infill: scenario.printSettings.infill ?? 15,
                    },
                  })
                }
                className={cn(
                  "cursor-pointer rounded px-2 py-0.5 font-medium transition",
                  scenario.printSettings.mode === "printed" ? "bg-surface-3 text-foreground" : "text-dim hover:text-foreground",
                )}
              >
                Printed
              </button>
            </div>
          </div>

          {scenario.printSettings.mode === "printed" && (
            <div className="grid grid-cols-2 gap-2 pt-0.5">
              <label className="flex items-center justify-between gap-1 text-[11px] text-dim">
                <span>Walls</span>
                <input
                  type="number"
                  min={1}
                  max={12}
                  value={scenario.printSettings.walls ?? 2}
                  onChange={(e) =>
                    onUpdateScenario({
                      printSettings: { ...scenario.printSettings, walls: Math.max(1, Math.min(12, Number(e.target.value) || 2)) },
                    })
                  }
                  className="w-11 rounded border border-border bg-surface px-1 py-0.5 text-right font-mono text-[11px] text-foreground outline-none focus:border-primary"
                />
              </label>
              <label className="flex items-center justify-between gap-1 text-[11px] text-dim">
                <span>Infill %</span>
                <input
                  type="number"
                  min={0}
                  max={100}
                  step={5}
                  value={scenario.printSettings.infill ?? 15}
                  onChange={(e) =>
                    onUpdateScenario({
                      printSettings: { ...scenario.printSettings, infill: Math.max(0, Math.min(100, Number(e.target.value) || 0)) },
                    })
                  }
                  className="w-12 rounded border border-border bg-surface px-1 py-0.5 text-right font-mono text-[11px] text-foreground outline-none focus:border-primary"
                />
              </label>
            </div>
          )}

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

        {result && (
          <div className="flex flex-col gap-1 text-[11px] leading-snug text-dim">
            <div>
              Covers only this part. Held at {scenario.clamps.length} {scenario.clamps.length === 1 ? "place" : "places"}.{" "}
              {result.material.name} · {result.printModel.note}.
            </div>
            {bestOrient && (
              <div className="text-foreground/90">
                Strongest print: <span className="font-medium text-success">{bestOrient.label}</span> (interlayer SF {bestOrient.safetyFactor.toFixed(1)})
              </div>
            )}
          </div>
        )}

        {result && m && (
          <div className="border-t border-border pt-2">
            <button
              type="button"
              onClick={() => setDetailsOpen((v) => !v)}
              className="flex w-full cursor-pointer items-center justify-between text-meta font-medium text-foreground/90 hover:text-foreground"
            >
              <span>Details</span>
              {detailsOpen ? <ChevronDownIcon className="size-3.5 text-dim" /> : <ChevronRightIcon className="size-3.5 text-dim" />}
            </button>
            {detailsOpen && (
              <div className="mt-2 flex flex-col gap-2 text-[11px] text-dim">
                {m.orientations.length > 0 && (
                  <div className="flex flex-col gap-1">
                    <div className="font-medium text-muted-foreground">Print orientation interlayer margin</div>
                    {m.orientations.map((o) => (
                      <div key={o.label} className="flex items-center justify-between gap-1 font-mono">
                        <span className={cn("truncate font-sans", o.recommended && "font-medium text-success")}>{o.label}</span>
                        <span>
                          SF {o.safetyFactor.toFixed(1)} · σz {o.interlayerTensionMpa.toFixed(1)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
                <div className="flex flex-col gap-0.5 font-mono">
                  <div>
                    p99.5: {m.p995StressMpa.toFixed(2)} MPa · peak: {m.peakStressMpa.toFixed(2)} MPa
                  </div>
                  <div>
                    {result.meshStats.tets.toLocaleString()} P2 tets · {result.meshStats.dofs.toLocaleString()} DOFs ·{" "}
                    {Math.round(result.meshStats.totalMs)} ms{result.meshStats.factorHit ? " (cached)" : ""}
                  </div>
                </div>
                {result.warnings.map((w, i) => (
                  <div key={i} className="rounded bg-warning/10 px-2 py-1 text-warning">
                    {w}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        <div className="mt-auto border-t border-border pt-2 text-[10.5px] text-dim/85">
          This simulation is unverified and can be wrong.
        </div>
      </div>
    </aside>
  );
}

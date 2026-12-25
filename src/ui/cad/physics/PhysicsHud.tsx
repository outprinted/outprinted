import { useEffect, useRef, useState } from "react";
import {
  AlertTriangleIcon,
  ArrowDownToLineIcon,
  ArrowUpToLineIcon,
  BoxIcon,
  CheckCircle2Icon,
  GaugeIcon,
  HandIcon,
  Loader2Icon,
  PanelRightCloseIcon,
  PanelRightOpenIcon,
  PauseIcon,
  PlayIcon,
  RotateCcwIcon,
  SparklesIcon,
  XCircleIcon,
  XIcon,
} from "lucide-react";
import { cn } from "@platform/ui/utils.ts";
import type { GrabMode, PhysicsSnapshot } from "../../../cad/physics/sim";
import type {
  CompiledPhysicsScene,
  DeclaredTrial,
  InitialPenetration,
  PhysicsTrialReport,
} from "../../../cad/physics/types";

/**
 * Interactive MuJoCo `Try it` viewport HUD:
 * - `PhysicsStageOverlays`: bottom action pill (Play/Pause, Reset, Slow-mo,
 *   one-click live trial triggers, Collision shapes toggle, Exit) and collapsed
 *   panel toggle button.
 * - `PhysicsInspectorPanel`: docked side-by-side inspector showing frame-0
 *   penetration alerts, live body/joint/contact telemetry, editable measured
 *   masses (g), repeatable trial verification, and honest physical assumptions.
 */

interface MassInputProps {
  label: string;
  value: number;
  onCommit: (massG: number) => void;
}

function formatMassDraft(v: number): string {
  if (v < 1) return String(Math.round(v * 100) / 100);
  return String(Math.round(v * 10) / 10);
}

/** Local-draft numeric mass field: lets users clear while typing and enter sub-gram masses (>= 0.01 g). */
function MassInput({ label, value, onCommit }: MassInputProps) {
  const [draft, setDraft] = useState(() => formatMassDraft(value));
  const [focused, setFocused] = useState(false);
  const beforeFocusRef = useRef(value);

  useEffect(() => {
    if (!focused) setDraft(formatMassDraft(value));
  }, [value, focused]);

  const tryCommit = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const n = Number(trimmed);
    if (Number.isFinite(n) && n >= 0.01 && n <= 100_000) {
      onCommit(n);
    }
  };

  return (
    <input
      type="number"
      min={0.01}
      max={100000}
      step="any"
      aria-label={`${label} mass in grams`}
      value={draft}
      onFocus={() => {
        beforeFocusRef.current = value;
        setFocused(true);
      }}
      onChange={(e) => {
        const raw = e.target.value;
        setDraft(raw);
        tryCommit(raw);
      }}
      onBlur={() => {
        setFocused(false);
        const trimmed = draft.trim();
        const n = Number(trimmed);
        if (!trimmed || !Number.isFinite(n) || n < 0.01 || n > 100_000) {
          setDraft(formatMassDraft(value));
        }
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          tryCommit(draft);
          (e.currentTarget as HTMLInputElement).blur();
        } else if (e.key === "Escape") {
          const prev = beforeFocusRef.current;
          setDraft(formatMassDraft(prev));
          if (Math.abs(prev - value) > 1e-6) onCommit(prev);
          (e.currentTarget as HTMLInputElement).blur();
        }
      }}
      className="w-16 rounded border border-border bg-surface px-1 py-0.5 text-right font-mono text-[10.5px] text-foreground outline-none focus:border-primary"
    />
  );
}

interface OverlayProps {
  scene: CompiledPhysicsScene | null;
  loading: boolean;
  playing: boolean;
  slowMo: boolean;
  showCollisions: boolean;
  panelOpen: boolean;
  grabbingLabel: string | null;
  grabMode: GrabMode | null;
  heldLabel: string | null;
  onLevelHeld: () => void;
  onDropHeld: () => void;
  onTriggerLiveTrial: (trial: DeclaredTrial) => void;
  onTogglePlay: () => void;
  onReset: () => void;
  onToggleSlowMo: () => void;
  onToggleCollisions: () => void;
  onTogglePanel: () => void;
  onClose: () => void;
}

function grabHintText(label: string, mode: GrabMode | null): string {
  if (mode === "jointHinge") return `Turning ${label} · Drag around axis or Q/E`;
  if (mode === "jointSlide") return `Sliding ${label} · Drag along axis`;
  if (mode === "articulated") return `Lifting ${label} · Scroll: depth`;
  return `Holding ${label} · Shift: flat glide · Scroll: depth · A/D: spin`;
}

export function PhysicsStageOverlays({
  scene,
  loading,
  playing,
  slowMo,
  showCollisions,
  panelOpen,
  grabbingLabel,
  grabMode,
  heldLabel,
  onLevelHeld,
  onDropHeld,
  onTriggerLiveTrial,
  onTogglePlay,
  onReset,
  onToggleSlowMo,
  onToggleCollisions,
  onTogglePanel,
  onClose,
}: OverlayProps) {
  const quickTrials = scene?.trials.slice(0, 3) ?? [];
  return (
    <>
      {!panelOpen && (
        <div className="pointer-events-none absolute top-[92px] right-3 z-20 flex justify-end">
          <button
            type="button"
            onClick={onTogglePanel}
            data-testid="physics-panel-toggle"
            className="pointer-events-auto inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-border-strong bg-surface/95 px-2.5 text-meta font-medium text-foreground shadow-lg shadow-black/40 backdrop-blur hover:bg-surface-2"
          >
            <PanelRightOpenIcon className="size-3.5 text-primary" />
            Physics
          </button>
        </div>
      )}

      <div className="pointer-events-none absolute right-[168px] bottom-3 left-3 z-20 flex flex-col items-start gap-1.5">
        {heldLabel ? (
          <div
            data-testid="physics-hold-bar"
            className="pointer-events-auto inline-flex max-w-full flex-wrap items-center gap-1.5 rounded-xl border border-sky-400/50 bg-surface/95 px-2.5 py-1.5 text-[11.5px] text-foreground shadow-xl shadow-black/50 backdrop-blur"
          >
            <span className="inline-flex items-center gap-1.5 font-medium text-sky-300">
              <HandIcon className="size-3.5 shrink-0" />
              <span className="max-w-[180px] truncate">Holding {heldLabel}</span>
            </span>
            <span className="h-3.5 w-px bg-border" aria-hidden />
            <button
              type="button"
              data-testid="physics-hold-upright"
              onClick={onLevelHeld}
              title="Smoothly level upright (R)"
              className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border border-border-strong bg-surface-2 px-2 font-medium text-[11px] text-foreground transition hover:bg-surface-3"
            >
              <ArrowUpToLineIcon className="size-3 shrink-0 text-emerald-300" />
              Upright
            </button>
            <button
              type="button"
              data-testid="physics-hold-drop"
              onClick={onDropHeld}
              title="Release into live gravity and contact physics (Space)"
              className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md bg-primary px-2.5 font-medium text-[11px] text-primary-foreground shadow-sm transition hover:bg-primary/90"
            >
              <ArrowDownToLineIcon className="size-3 shrink-0" />
              Drop
            </button>
            <span className="hidden text-[10.5px] text-dim xl:inline">Drag arrows or rings · Orbit freely</span>
          </div>
        ) : grabbingLabel ? (
          <div
            data-testid="physics-grab-badge"
            className="pointer-events-none inline-flex items-center gap-1.5 rounded-full border border-sky-400/50 bg-surface/95 px-3 py-1 text-[11.5px] font-medium text-sky-300 shadow-lg backdrop-blur"
          >
            <HandIcon className="size-3.5 shrink-0" />
            <span>{grabHintText(grabbingLabel, grabMode)}</span>
          </div>
        ) : loading ? (
          <div className="pointer-events-none inline-flex items-center gap-1.5 rounded-full border border-border-strong bg-surface/95 px-3 py-1 text-[11.5px] text-muted-foreground shadow-lg backdrop-blur">
            <Loader2Icon className="size-3.5 animate-spin text-primary" />
            <span>Preparing MuJoCo collision shapes…</span>
          </div>
        ) : (
          <div className="pointer-events-none rounded-full border border-border/80 bg-surface/85 px-2.5 py-0.5 text-[11px] text-dim backdrop-blur">
            Grab & drag any part like a hand (gravity swings it naturally) · Click once for 3D handles · Drag background to orbit
          </div>
        )}

        <div
          data-testid="physics-bottom-toolbar"
          className="pointer-events-auto inline-flex max-w-full flex-nowrap items-center gap-0.5 overflow-x-auto rounded-xl border border-border-strong bg-surface/95 p-1 text-[11.5px] shadow-xl shadow-black/50 backdrop-blur"
        >
          <button
            type="button"
            data-testid="physics-play-toggle"
            onClick={onTogglePlay}
            disabled={!scene || loading}
            className={cn(
              "inline-flex h-7 cursor-pointer items-center gap-1 whitespace-nowrap rounded-lg px-2 font-medium transition disabled:opacity-40",
              playing ? "bg-primary/18 text-primary" : "text-foreground hover:bg-surface-3",
            )}
          >
            {playing ? <PauseIcon className="size-3.5 shrink-0" /> : <PlayIcon className="size-3.5 shrink-0" />}
            <span>{playing ? "Pause" : "Play"}</span>
          </button>

          <button
            type="button"
            data-testid="physics-reset"
            onClick={onReset}
            disabled={!scene || loading}
            title="Reset all parts to their starting positions"
            aria-label="Reset"
            className="inline-flex h-7 cursor-pointer items-center gap-1 whitespace-nowrap rounded-lg px-2 text-muted-foreground transition hover:bg-surface-3 hover:text-foreground disabled:opacity-40"
          >
            <RotateCcwIcon className="size-3.5 shrink-0" />
            <span>Reset</span>
          </button>

          <button
            type="button"
            onClick={onToggleSlowMo}
            disabled={!scene || loading}
            title="Toggle 0.25x slow motion"
            className={cn(
              "inline-flex h-7 cursor-pointer items-center gap-1 whitespace-nowrap rounded-lg px-1.5 font-mono text-[11px] transition disabled:opacity-40",
              slowMo ? "bg-warning/20 text-warning" : "text-dim hover:bg-surface-3 hover:text-foreground",
            )}
          >
            <GaugeIcon className="size-3.5 shrink-0" />
            <span>{slowMo ? "0.25×" : "1×"}</span>
          </button>

          {quickTrials.length > 0 && (
            <>
              <span className="mx-0.5 hidden h-4 w-px shrink-0 bg-border lg:inline-block" aria-hidden />
              {quickTrials.map((tr) => (
                <button
                  key={tr.id}
                  type="button"
                  data-testid="physics-quick-trial"
                  onClick={() => onTriggerLiveTrial(tr)}
                  disabled={!scene || loading}
                  title={`Run "${tr.name}" live in MuJoCo`}
                  className="hidden h-7 cursor-pointer items-center gap-1 whitespace-nowrap rounded-lg px-2 text-[11px] font-medium text-muted-foreground transition hover:bg-surface-3 hover:text-foreground disabled:opacity-40 lg:inline-flex"
                >
                  <PlayIcon className="size-2.5 shrink-0 text-primary" />
                  <span>{tr.name}</span>
                </button>
              ))}
            </>
          )}

          <span className="mx-0.5 h-4 w-px shrink-0 bg-border" aria-hidden />

          <button
            type="button"
            data-testid="physics-collisions-toggle"
            aria-pressed={showCollisions}
            onClick={onToggleCollisions}
            disabled={!scene || loading}
            title="Show the exact MuJoCo collision primitives and CoACD convex hulls"
            className={cn(
              "inline-flex h-7 cursor-pointer items-center gap-1 whitespace-nowrap rounded-lg px-2 font-medium transition disabled:opacity-40",
              showCollisions ? "bg-emerald-500/18 text-emerald-300" : "text-muted-foreground hover:bg-surface-3 hover:text-foreground",
            )}
          >
            <BoxIcon className="size-3.5 shrink-0" />
            <span>Hulls</span>
          </button>

          <span className="mx-0.5 h-4 w-px shrink-0 bg-border" aria-hidden />

          <button
            type="button"
            onClick={onClose}
            title="Exit Try it physics mode"
            aria-label="Exit"
            className="inline-flex size-7 cursor-pointer items-center justify-center rounded-lg text-dim transition hover:bg-surface-3 hover:text-foreground"
          >
            <XIcon className="size-3.5 shrink-0" />
          </button>
        </div>
      </div>
    </>
  );
}

interface PanelProps {
  scene: CompiledPhysicsScene | null;
  snapshot: PhysicsSnapshot | null;
  penetrations: readonly InitialPenetration[];
  posePenetrations: Readonly<Record<string, InitialPenetration[]>>;
  activePoseId: string;
  loading: boolean;
  error: string | null;
  massOverrides: Readonly<Record<string, number>>;
  trialReports: Readonly<Record<string, PhysicsTrialReport>>;
  verifyingTrialId: string | null;
  onSelectPose: (poseId: string) => void;
  onMassOverride: (bodyId: string, massG: number) => void;
  onTriggerLiveTrial: (trial: DeclaredTrial) => void;
  onVerifyTrial: (trial: DeclaredTrial) => void;
  onVerifyAll: () => void;
  onFixOverlap: () => void;
  onAskChange: () => void;
  onCollapse: () => void;
}

export function PhysicsInspectorPanel({
  scene,
  snapshot,
  penetrations,
  posePenetrations,
  activePoseId,
  loading,
  error,
  massOverrides,
  trialReports,
  verifyingTrialId,
  onSelectPose,
  onMassOverride,
  onTriggerLiveTrial,
  onVerifyTrial,
  onVerifyAll,
  onFixOverlap,
  onAskChange,
  onCollapse,
}: PanelProps) {
  return (
    <aside
      data-testid="physics-inspector-panel"
      className="flex h-full w-[268px] shrink-0 flex-col overflow-y-auto border-l border-border bg-surface text-meta text-foreground"
    >
      <div className="flex h-9 shrink-0 items-center justify-between border-b border-border px-3">
        <div className="flex items-center gap-1.5">
          <span className="font-semibold text-meta text-foreground">Try it</span>
          <span className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[10px] text-dim">MuJoCo 4.2</span>
        </div>
        <button
          type="button"
          onClick={onCollapse}
          title="Hide physics panel"
          aria-label="Hide physics panel"
          className="inline-flex size-6 cursor-pointer items-center justify-center rounded text-dim hover:bg-surface-3 hover:text-foreground"
        >
          <PanelRightCloseIcon className="size-3.5" />
        </button>
      </div>

      {loading && (
        <div className="flex items-center gap-2 border-b border-border p-3 text-dim">
          <Loader2Icon className="size-3.5 animate-spin text-primary" />
          <span>Compiling MJCF & CoACD hulls…</span>
        </div>
      )}

      {error && (
        <div className="border-b border-destructive/40 bg-destructive/12 px-3 py-2 text-[11px] text-destructive">
          {error}
        </div>
      )}

      {penetrations.length > 0 && (
        <div
          data-testid="physics-overlap-warning"
          className="flex flex-col gap-1.5 border-b border-destructive/40 bg-destructive/12 p-3 text-[11px]"
        >
          <div className="flex items-center gap-1.5 font-semibold text-destructive">
            <AlertTriangleIcon className="size-3.5 shrink-0" />
            <span>Initial overlap detected</span>
          </div>
          <p className="text-foreground/85">
            Parts intersect at t = 0 (highlighted red). Contact physics cannot be trusted until clearance is fixed:
          </p>
          <ul className="flex flex-col gap-0.5 font-mono text-[10.5px] text-destructive">
            {penetrations.slice(0, 4).map((p, i) => (
              <li key={i}>
                {p.bodyA} ↔ {p.bodyB}: {p.penetrationMm} mm
              </li>
            ))}
          </ul>
          <button
            type="button"
            onClick={onFixOverlap}
            className="mt-1 inline-flex w-fit cursor-pointer items-center gap-1 rounded border border-destructive/50 bg-destructive/15 px-2 py-1 text-[11px] font-medium text-destructive hover:bg-destructive/25"
          >
            <SparklesIcon className="size-3" />
            Ask agent to fix overlap
          </button>
        </div>
      )}

      {scene && snapshot && (
        <div className="flex flex-1 flex-col gap-3 p-3">
          {/* Live telemetry grid */}
          <div className="grid grid-cols-3 gap-1.5 rounded-lg border border-border bg-surface-2/60 p-2 font-mono text-[11px]">
            <div>
              <div className="font-sans text-[10px] text-dim">Time</div>
              <div className="font-semibold tabular-nums">{snapshot.simTimeS.toFixed(2)} s</div>
            </div>
            <div>
              <div className="font-sans text-[10px] text-dim">Contacts</div>
              <div className="font-semibold tabular-nums">{snapshot.contactCount}</div>
            </div>
            <div>
              <div className="font-sans text-[10px] text-dim">Peak F</div>
              <div className="font-semibold tabular-nums">{snapshot.peakContactForceN.toFixed(1)} N</div>
            </div>
          </div>

          {/* Start Pose switcher when alternate spawn poses are declared */}
          {scene.spawnPoses.length > 0 && (
            <div className="flex flex-col gap-1.5">
              <div className="text-[11px] font-semibold text-muted-foreground">Start pose</div>
              <div className="flex flex-wrap gap-1" role="radiogroup" aria-label="Start pose">
                {[
                  { id: "cad", name: "CAD rest pose" },
                  ...scene.spawnPoses.map((sp) => ({ id: sp.id, name: sp.name })),
                ].map((opt) => {
                  const hasPen = (posePenetrations[opt.id]?.length ?? 0) > 0;
                  const active = activePoseId === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      onClick={() => onSelectPose(opt.id)}
                      className={cn(
                        "inline-flex cursor-pointer items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition",
                        active
                          ? "border-primary/50 bg-primary/15 text-primary"
                          : "border-border bg-surface-2/40 text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {hasPen && <span className="size-1.5 rounded-full bg-destructive" title="Initial overlap detected" />}
                      <span>{opt.name}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Joints live readout */}
          {snapshot.joints.length > 0 && (
            <div className="flex flex-col gap-1.5">
              <div className="text-[11px] font-semibold text-muted-foreground">Joints</div>
              <div className="flex flex-col gap-1">
                {snapshot.joints.map((j) => (
                  <div key={j.id} className="flex items-center justify-between gap-2 rounded border border-border bg-surface-2/40 px-2 py-1 text-[11px]">
                    <span className="truncate font-medium">{j.label}</span>
                    <span className="shrink-0 font-mono text-foreground tabular-nums">
                      {j.value.toFixed(1)} {j.kind === "hinge" ? "°" : "mm"}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Repeatable Trials */}
          {scene.trials.length > 0 && (
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold text-muted-foreground">Trials</span>
                <button
                  type="button"
                  onClick={onVerifyAll}
                  disabled={!!verifyingTrialId}
                  className="cursor-pointer text-[11px] font-medium text-primary hover:underline disabled:opacity-40"
                >
                  Verify all
                </button>
              </div>
              <div className="flex flex-col gap-1.5">
                {scene.trials.map((tr) => {
                  const rep = trialReports[tr.id];
                  const running = verifyingTrialId === tr.id;
                  return (
                    <div key={tr.id} className="flex flex-col gap-1 rounded-lg border border-border bg-surface-2/40 p-2">
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="truncate font-medium text-[11.5px]">{tr.name}</span>
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            onClick={() => onTriggerLiveTrial(tr)}
                            title="Play this trial live in 3D"
                            className="inline-flex h-5 cursor-pointer items-center gap-0.5 rounded border border-border bg-surface px-1.5 text-[10.5px] text-foreground hover:border-primary/60 hover:text-primary"
                          >
                            <PlayIcon className="size-2.5" />
                            Live
                          </button>
                          <button
                            type="button"
                            onClick={() => onVerifyTrial(tr)}
                            disabled={running}
                            title="Run deterministic headless verification"
                            className="inline-flex h-5 cursor-pointer items-center gap-0.5 rounded border border-border bg-surface px-1.5 text-[10.5px] text-muted-foreground hover:border-primary/60 hover:text-foreground disabled:opacity-40"
                          >
                            {running ? <Loader2Icon className="size-2.5 animate-spin" /> : "Check"}
                          </button>
                        </div>
                      </div>
                      {rep && (
                        <div className="flex flex-col gap-0.5 border-t border-border/60 pt-1 text-[10.5px]">
                          <div className="flex items-center gap-1 font-medium">
                            {rep.passed === true ? (
                              <>
                                <CheckCircle2Icon className="size-3 text-success" />
                                <span className="text-success">Passed</span>
                              </>
                            ) : rep.passed === false ? (
                              <>
                                <XCircleIcon className="size-3 text-destructive" />
                                <span className="text-destructive">Failed</span>
                              </>
                            ) : (
                              <span className="text-dim">Measured</span>
                            )}
                            <span className="ml-auto font-mono text-dim tabular-nums">
                              tilt {rep.peakTiltDeg.toFixed(1)}° → {rep.finalTiltDeg.toFixed(1)}°
                            </span>
                          </div>
                          <div className="font-mono text-[10px] text-dim tabular-nums">
                            move {rep.maxDisplacementMm.toFixed(1)} mm
                            {rep.retainedProps !== null ? ` · ${rep.retainedProps}/${rep.totalProps} kept` : ""}
                            {rep.jointMax !== null && rep.jointMin !== null ? ` · travel ${(rep.jointMax - rep.jointMin).toFixed(1)}` : ""}
                            {rep.observedJointLabel && rep.observedJointFinal !== undefined && rep.observedJointFinal !== null
                              ? ` · ${rep.observedJointLabel} ${rep.observedJointFinal.toFixed(1)}`
                              : ""}
                            {rep.stalled ? " · stalled" : ""}
                          </div>
                          {rep.notes.map((n, i) => (
                            <div key={i} className="text-warning">
                              {n}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Bodies & editable measured mass */}
          <div className="flex flex-col gap-1.5">
            <div className="text-[11px] font-semibold text-muted-foreground">Bodies & mass</div>
            <div className="flex flex-col gap-1.5">
              {scene.bodies.map((b) => {
                const liveB = snapshot.bodies.find((x) => x.id === b.id);
                const curMass = massOverrides[b.id] ?? b.massG;
                const shapeParts: string[] = [];
                if (b.hulls.length > 0) shapeParts.push(`${b.hulls.length} hulls`);
                if (b.primitives.length > 0) shapeParts.push(`${b.primitives.length} exact`);
                const shapeTag = `${shapeParts.join(" + ") || "none"}${b.hulls.length > 0 && b.decomposeCached ? " · cached" : ""}`;
                return (
                  <div key={b.id} className="flex flex-col gap-1 rounded-lg border border-border bg-surface-2/40 p-2 text-[11px]">
                    <div className="flex items-center justify-between gap-1">
                      <span className="truncate font-medium text-foreground">{b.label}</span>
                      <span className="shrink-0 font-mono text-[10px] text-dim">{b.fixed ? "Fixed" : shapeTag}</span>
                    </div>
                    {b.collisionExcludedLabels && b.collisionExcludedLabels.length > 0 && (
                      <div className="rounded bg-warning/10 px-1.5 py-0.5 text-[10px] text-warning">
                        Collision excluded (mass kept): {b.collisionExcludedLabels.join(", ")}
                      </div>
                    )}
                    {!b.fixed && (
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-[10.5px] text-dim tabular-nums">
                          {liveB ? `tilt ${liveB.tiltDeg.toFixed(1)}° · ${liveB.displacementMm.toFixed(1)} mm` : ""}
                        </span>
                        <label className="inline-flex items-center gap-1 text-[10.5px] text-dim">
                          <MassInput label={b.label} value={curMass} onCommit={(v) => onMassOverride(b.id, v)} />
                          <span>g</span>
                        </label>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Warnings */}
          {scene.warnings.length > 0 && (
            <div className="flex flex-col gap-1">
              {scene.warnings.map((w, i) => (
                <div key={i} className="rounded bg-warning/10 px-2 py-1 text-[10.5px] text-warning">
                  {w}
                </div>
              ))}
            </div>
          )}

          <button
            type="button"
            onClick={onAskChange}
            className="inline-flex w-fit cursor-pointer items-center gap-1.5 rounded-md border border-primary/35 bg-primary/12 px-2.5 py-1 text-[11.5px] font-medium text-primary transition hover:bg-primary/20"
          >
            <SparklesIcon className="size-3.5" />
            Improve based on physics
          </button>

          <div className="mt-auto border-t border-border pt-2 text-[10.5px] leading-snug text-dim/85">
            {scene.material} ({scene.infill}% infill est., editable mass overrides) · friction {scene.defaultFriction[0]}. Rigid-body estimate — does not test part strength or layer adhesion.
          </div>
        </div>
      )}
    </aside>
  );
}

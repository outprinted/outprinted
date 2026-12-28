import { type ReactNode, useEffect, useRef, useState } from "react";
import { AlertTriangleIcon, CheckIcon, ChevronRightIcon, Loader2Icon, PlayIcon, SlidersHorizontalIcon, XIcon } from "lucide-react";
import { Button } from "@platform/ui/button.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@platform/ui/collapsible.tsx";
import { SwitchRow } from "@platform/ui/switch.tsx";
import { cn } from "@platform/ui/utils.ts";
import { friendlyLabel, isFallbackOnly, jointSaid, sayNumber, sliderOf, summarizeExcludedLabels, whatItShows } from "../../../cad/physics/actions";
import type { CompiledPhysicsScene, DeclaredJoint, DeclaredTrial, SimControl } from "../../../cad/physics/types";
import { TabPanel } from "../tabs/TabPanel";
import { SetupCallout } from "./SetupCallout";
import { type AsSet, formatScriptControlValue, type Outcome, type Physics, scriptControlInputStep, scriptControlStep, useLive, useScriptControls } from "./usePhysics";

/** Beside the stage of Try it: what can be done to the part and how it comes out, and the numbers it stands on in a fold. */
export function TryPanel({ physics, phone, refusal, own }: { physics: Physics; phone: boolean; refusal?: string; own?: boolean }) {
  const { scene, error, penetrations } = physics;
  const scriptControls = useScriptControls(physics.live);
  const scriptError = useLive(physics.live, (now) => now?.scriptError ?? null);
  const teleported = useLive(physics.live, (now) => !!now?.teleported);
  const stepped = useLive(physics.live, (now) => (now?.simTimeS ?? 0) > 0);
  const activeWithOverlap = physics.playing || stepped;
  return (
    <TabPanel label="Try it" phone={phone} className={cn("gap-4 p-4", phone && "max-h-[36%]")}>
      <p className="text-muted-foreground">{scene ? whatItShows(scene) : "How the part moves, falls and holds in use."}</p>
      {scene && isFallbackOnly(scene) && <SetupCallout scene={scene} loading={physics.loading} settingUp={physics.settingUp} refusal={refusal} own={own} onSetUp={physics.setUp} />}
      {error && <p className="rounded-lg bg-destructive/15 px-3 py-2 text-destructive">{error}</p>}
      {scriptError && (
        <p data-testid="physics-script-error" className="rounded-lg bg-destructive/15 px-3 py-2 text-destructive">
          {scriptError}
        </p>
      )}
      {teleported && (
        <div data-testid="physics-teleported-badge" className="flex items-center gap-2 rounded-lg bg-warning/10 px-3 py-2 text-meta text-warning">
          <AlertTriangleIcon className="size-3.5 shrink-0" />
          Moved directly by script, not pure physics
        </div>
      )}
      {penetrations.length > 0 && (
        <div data-testid="physics-overlap-warning" className="flex flex-col gap-2 rounded-lg bg-destructive/12 p-3">
          <div className="flex items-center gap-2 font-medium text-destructive">
            <AlertTriangleIcon className="size-4 shrink-0" />
            Parts overlap where they start
          </div>
          <ul>
            {penetrations.slice(0, 4).map((p) => (
              <li key={`${p.bodyA}/${p.bodyB}`}>
                {p.bodyA} and {p.bodyB}, by {p.penetrationMm} mm
              </li>
            ))}
          </ul>
          <p className="text-muted-foreground">
            {activeWithOverlap
              ? "Parts overlap at rest, so contact forces may cause them to bounce or diverge until that is fixed."
              : "Paused at start because overlapping parts can bounce or diverge when played."}
          </p>
          <Button size="sm" variant="destructive" className="w-fit" onClick={physics.fixOverlap}>
            Ask to fix it
          </Button>
        </div>
      )}
      {scriptControls.length > 0 && <ScriptControls controls={scriptControls} disabled={physics.loading} resetSeq={physics.resetSeq} onInput={physics.setScriptInput} />}
      {!!scene?.trials.length && (
        <ul className="-mx-2 flex flex-col" aria-label="Actions">
          {scene.trials.map((t) => (
            <Action key={t.id} trial={t} report={physics.reports[t.id]} asSet={physics.asSet(t)} on={physics.doing === t.id} off={physics.loading} play={() => physics.act(t)} />
          ))}
        </ul>
      )}
      {scene && <Details physics={physics} scene={scene} />}
    </TabPanel>
  );
}

/** Interactive buttons and sliders registered by a project's `sim.js` (`w.control`). */
function ScriptControls({ controls, disabled, resetSeq, onInput }: { controls: readonly SimControl[]; disabled: boolean; resetSeq: number; onInput: (id: string, value: number | boolean) => void }) {
  const buttons = controls.filter((c): c is Extract<SimControl, { kind: "button" }> => c.kind === "button");
  const sliders = controls.filter((c): c is Extract<SimControl, { kind: "slider" }> => c.kind === "slider");
  return (
    <section data-testid="physics-script-controls" aria-label="Simulation controls" className="flex flex-col gap-2.5">
      {buttons.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {buttons.map((c) => (
            <Button
              key={c.id}
              size="sm"
              variant={c.active ? "active" : "outline"}
              aria-pressed={c.toggle ? c.active : undefined}
              disabled={disabled}
              onClick={() => onInput(c.id, c.toggle ? !c.active : true)}
            >
              {c.label}
            </Button>
          ))}
        </div>
      )}
      {sliders.length > 0 && (
        <div className="flex flex-col gap-2">
          {sliders.map((c) => (
            <ScriptSlider key={c.id} control={c} disabled={disabled} resetSeq={resetSeq} onInput={onInput} />
          ))}
        </div>
      )}
    </section>
  );
}

/** Range slider backed by local optimistic state so worker round-trips and off-grid defaults never snap user/programmatic updates back. */
function ScriptSlider({
  control: c,
  disabled,
  resetSeq,
  onInput,
}: {
  control: Extract<SimControl, { kind: "slider" }>;
  disabled: boolean;
  resetSeq: number;
  onInput: (id: string, value: number | boolean) => void;
}) {
  const [pending, setPending] = useState<number | null>(null);
  const lastSent = useRef<number | null>(null);
  useEffect(() => {
    lastSent.current = null;
    setPending(null);
  }, [resetSeq]);
  useEffect(() => {
    if (lastSent.current !== null && Math.abs(c.value - lastSent.current) < 1e-6) {
      lastSent.current = null;
      setPending(null);
    }
  }, [c.value]);
  const value = pending ?? c.value;
  const step = scriptControlStep(c.min, c.max, c.step);
  const inputStep = scriptControlInputStep(c.min, c.max, step, value);
  const shown = formatScriptControlValue(value, step, c.unit);
  return (
    <label className="flex flex-col gap-1">
      <span className="flex items-center justify-between gap-2">
        <span className="truncate font-medium">{c.label}</span>
        <span className="shrink-0 text-muted-foreground tabular-nums">{shown}</span>
      </span>
      <input
        type="range"
        aria-label={c.label}
        aria-valuetext={shown}
        min={c.min}
        max={c.max}
        step={inputStep}
        value={value}
        disabled={disabled}
        onChange={(e) => {
          const next = Number(e.currentTarget.value);
          if (!Number.isFinite(next)) return;
          lastSent.current = next;
          setPending(Math.abs(next - c.value) < 1e-6 ? null : next);
          onInput(c.id, next);
        }}
        className="w-full cursor-pointer pointer-coarse:h-control"
      />
    </label>
  );
}

const DOT = "grid shrink-0 place-items-center rounded-full";

/** How an action came out against what the program expects of it. */
function Verdict({ report, small }: { report: Outcome | undefined; small?: boolean }) {
  const failed = report?.passed === false;
  return (
    <span className={cn(DOT, small ? "size-4 [&_svg]:size-2.5" : "mt-0.5 size-5 [&_svg]:size-3", failed ? "bg-destructive/20 text-destructive" : report?.passed ? "bg-success/20 text-success" : "bg-surface-3 text-muted-foreground")}>
      {!report ? <Loader2Icon className="animate-spin" /> : failed ? <XIcon aria-label="Failed" /> : report.passed ? <CheckIcon aria-label="Passed" /> : <PlayIcon className="fill-current" />}
    </span>
  );
}

/** Whether more went over, came off, fell or was let go of in `r` than in `than`. */
function wentWorse(r: Outcome, than: Outcome | undefined): boolean {
  const lost = (o: Outcome | undefined) => Number(!!o?.tippedOver) + Number(!!o?.cameOff) + (o?.toppled?.length ?? 0) + (o?.fell?.length ?? 0);
  return lost(r) > lost(than) || (r.retainedProps ?? 0) < (than?.retainedProps ?? 0);
}

/** How an action comes out where the person has set it: no expectation of the program's judges that, so it neither passes nor fails. */
function SetVerdict({ report, than }: { report: Outcome | undefined; than: Outcome | undefined }) {
  const worse = !!report && wentWorse(report, than);
  return (
    <span className={cn(DOT, "mt-0.5 size-5 [&_svg]:size-3", worse ? "bg-warning/20 text-warning" : "bg-surface-3 text-muted-foreground")}>
      {!report ? <Loader2Icon className="animate-spin" /> : worse ? <AlertTriangleIcon aria-label="Worse than as designed" /> : <SlidersHorizontalIcon aria-label="As you set it" />}
    </span>
  );
}

/**
 * An action, and how it came out when it was played through once from its
 * start: as the program has it, which is what passes or fails. With its slider
 * left elsewhere (`asSet`) how it comes out there leads, and what passed is
 * said under it with the amount it passed at.
 */
export function Action({ trial, report, asSet, on, off, play }: { trial: DeclaredTrial; report: Outcome | undefined; asSet?: AsSet; on: boolean; off: boolean; play: () => void }) {
  const defaultSlider = sliderOf(trial);
  const slider = asSet && defaultSlider;
  const notes = report?.passed === false && report.notes.map((n) => <span key={n} className="block text-destructive">{n}.</span>);
  return (
    <li>
      <button type="button" disabled={off} onClick={play} className={cn("group flex w-full gap-3 rounded-lg px-2 py-2 text-left transition-colors enabled:cursor-pointer enabled:hover:bg-surface-2", on && "bg-surface-2")}>
        {slider ? <SetVerdict report={asSet.report} than={report} /> : <Verdict report={report} />}
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline justify-between gap-2">
            <span className="font-medium">{trial.name}</span>
            {!slider && defaultSlider && (
              <span data-testid="action-default-amount" className="shrink-0 text-meta text-muted-foreground tabular-nums">
                {sayNumber(defaultSlider.value, defaultSlider.unit)}
              </span>
            )}
          </span>
          {slider ? (
            <>
              <span data-testid="action-as-set" className="block text-muted-foreground">
                <span className="text-foreground">At {sayNumber(asSet.amount, slider.unit)}:</span> {asSet.report?.said ?? "Working it out…"}
              </span>
              {report && (
                <span data-testid="action-as-designed" className="mt-2 flex gap-2 border-border border-t pt-2 text-meta text-muted-foreground">
                  <Verdict report={report} small />
                  <span className="min-w-0 flex-1">
                    <span className="block">
                      {report.passed === false ? "Failed at" : report.passed ? "Passed at" : "As designed, at"} {sayNumber(slider.value, slider.unit)}: {report.said}
                    </span>
                    {notes}
                  </span>
                </span>
              )}
            </>
          ) : (
            <>
              {report && <span className="block text-muted-foreground">{report.said}</span>}
              {notes}
            </>
          )}
        </span>
      </button>
    </li>
  );
}

function Details({ physics, scene }: { physics: Physics; scene: CompiledPhysicsScene }) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="mt-auto border-border border-t pt-3">
      <CollapsibleTrigger className="flex w-full cursor-pointer items-center gap-1.5 font-medium text-muted-foreground hover:text-foreground">
        <ChevronRightIcon className={cn("size-4 transition-transform", open && "rotate-90")} />
        Details
      </CollapsibleTrigger>
      <CollapsibleContent className="flex flex-col gap-4 pt-3">
        <Now physics={physics} />
        {scene.spawnPoses.length > 0 && (
          <Group title="Starts from">
            <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Starts from">
              {[{ id: "cad", name: "As it is built" }, ...scene.spawnPoses].map((pose) => (
                <Button key={pose.id} size="sm" role="radio" aria-checked={physics.activePoseId === pose.id} variant={physics.activePoseId === pose.id ? "active" : "outline"} onClick={() => physics.restart(pose.id)}>
                  {!!physics.posePenetrations[pose.id]?.length && <AlertTriangleIcon className="text-destructive" aria-label="Parts overlap" />}
                  {pose.name}
                </Button>
              ))}
            </div>
          </Group>
        )}
        {scene.joints.length > 0 && (
          <Group title="Joints">
            {scene.joints.map((j) => (
              <Row key={j.id} label={friendlyLabel(j.label)}>
                <JointNow physics={physics} of={j} />
              </Row>
            ))}
          </Group>
        )}
        <Group title="Weight of each part">
          {scene.bodies.map((b) => (
            <BodyWeightRow
              key={b.id}
              body={b}
              massG={physics.massOverrides[b.id] ?? b.massG}
              onCommit={(g) => physics.setMass(b.id, g)}
            />
          ))}
          <p className="text-meta text-muted-foreground">Weighed one? Put its weight in, and all is worked out again with it.</p>
        </Group>
        <SwitchRow label="Show the shapes that touch" hint="The simpler shapes the physics has the part as." on={physics.showCollisions} onChange={physics.toggleCollisions} />
        {scene.warnings.map((w) => (
          <p key={w} className="rounded-lg bg-warning/10 px-3 py-2 text-warning">
            {w}
          </p>
        ))}
        <p className="text-meta text-muted-foreground">
          Worked out by the MuJoCo physics solver for stiff parts in {scene.material} at {scene.infill}% infill, friction {scene.defaultFriction[0]}. It does not say whether a part is strong enough, or how well its layers hold.
        </p>
      </CollapsibleContent>
    </Collapsible>
  );
}

const Group = ({ title, children }: { title: string; children: ReactNode }) => (
  <section className="flex flex-col gap-1.5">
    <h3 className="font-medium">{title}</h3>
    {children}
  </section>
);

const Row = ({ label, note, children }: { label: string; note?: string; children: ReactNode }) => (
  <div className={cn("flex justify-between gap-3", note ? "items-start" : "items-center")}>
    <span className="min-w-0">
      <span className="block truncate text-muted-foreground">{label}</span>
      {note && <span className="block text-dim text-meta">{note}</span>}
    </span>
    <span className="shrink-0 tabular-nums">{children}</span>
  </div>
);

/** Collapse long non-colliding hardware lists (>4 unique items) behind a toggle so the weight input stays right beside the body name. */
function BodyWeightRow({
  body: b,
  massG,
  onCommit,
}: {
  body: CompiledPhysicsScene["bodies"][number];
  massG: number;
  onCommit: (g: number) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const rawExcluded = b.collisionExcludedLabels ?? [];
  const uniqueCount = rawExcluded.length ? new Set(rawExcluded.map((s) => s.trim()).filter(Boolean)).size : 0;
  const excludedText = rawExcluded.length ? summarizeExcludedLabels(rawExcluded) : "";
  const pieces = b.hulls.length ? `its shape in ${b.hulls.length} ${b.hulls.length === 1 ? "piece" : "pieces"}` : "";
  const longExcluded = uniqueCount > 4;

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-start justify-between gap-3">
        <span className="min-w-0 pt-0.5">
          <span className="block truncate text-muted-foreground">{b.label}</span>
          {!longExcluded && (excludedText || pieces) && (
            <span className="block text-dim text-meta">
              {[excludedText ? `mass kept, non-colliding: ${excludedText}` : "", pieces].filter(Boolean).join(" · ")}
            </span>
          )}
          {longExcluded && (
            <span className="flex flex-wrap items-center gap-x-1.5 text-dim text-meta">
              <button
                type="button"
                aria-expanded={expanded}
                onClick={() => setExpanded((v) => !v)}
                className="inline-flex cursor-pointer items-center gap-0.5 text-left text-muted-foreground hover:text-foreground"
              >
                <ChevronRightIcon className={cn("size-3 shrink-0 transition-transform", expanded && "rotate-90")} />
                {uniqueCount} hardware items (mass kept, non-colliding)
              </button>
              {pieces && <span>· {pieces}</span>}
            </span>
          )}
        </span>
        <span className="shrink-0 tabular-nums">
          {b.fixed ? "Fixed" : <MassInput label={b.label} value={massG} onCommit={onCommit} />}
        </span>
      </div>
      {longExcluded && expanded && (
        <p className="rounded-md bg-surface-2 px-2 py-1.5 text-dim text-meta leading-relaxed">{excludedText}</p>
      )}
    </div>
  );
}

/** The scene as it is this moment, in tenths, which is as fast as it can be read. */
function Now({ physics }: { physics: Physics }) {
  const said = useLive(physics.live, (now) => now && [`${now.simTimeS.toFixed(1)} s`, String(now.contactCount), sayNumber(now.peakContactForceN, "N")].join("\t"));
  if (!said) return null;
  const [time, touching, hardest] = said.split("\t");
  return (
    <Group title="Now">
      <Row label="Time">{time}</Row>
      <Row label="Places that touch">{touching}</Row>
      <Row label="Hardest pressed" note="At one point. Of a knock it is only how stiff the solver is, not how hard it hit.">
        {hardest}
      </Row>
    </Group>
  );
}

function JointNow({ physics, of }: { physics: Physics; of: DeclaredJoint }) {
  return useLive(physics.live, (now) => {
    const joint = now?.joints.find((j) => j.id === of.id);
    return joint && sayNumber(jointSaid(of, joint.value), joint.kind === "slide" ? "mm" : "deg");
  });
}

const draftOf = (g: number) => String(Number(g.toFixed(g < 1 ? 2 : 1)));

/** A weight in grams, taken as it is typed; one that is no weight leaves the last. */
function MassInput({ label, value, onCommit }: { label: string; value: number; onCommit: (massG: number) => void }) {
  const [draft, setDraft] = useState(() => draftOf(value));
  const [focused, setFocused] = useState(false);
  const before = useRef(value);
  useEffect(() => {
    if (!focused) setDraft(draftOf(value));
  }, [value, focused]);
  const commit = (raw: string) => {
    const g = Number(raw);
    if (raw.trim() && g >= 0.01 && g <= 100_000) onCommit(g);
  };
  return (
    <label className="inline-flex items-center gap-1.5">
      <input
        type="number"
        min={0.01}
        max={100000}
        step="any"
        aria-label={`Weight of ${label}, grams`}
        value={draft}
        onFocus={() => {
          before.current = value;
          setFocused(true);
        }}
        onChange={(e) => {
          setDraft(e.target.value);
          commit(e.target.value);
        }}
        onBlur={() => setFocused(false)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && Math.abs(before.current - value) > 1e-6) onCommit(before.current);
          if (e.key === "Escape" || e.key === "Enter") e.currentTarget.blur();
        }}
        className="w-20 rounded-md border border-border bg-background px-2 py-1 text-right tabular-nums outline-none focus:border-primary"
      />
      g
    </label>
  );
}

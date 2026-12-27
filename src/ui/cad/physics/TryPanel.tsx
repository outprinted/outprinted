import { type ReactNode, useEffect, useRef, useState } from "react";
import { AlertTriangleIcon, CheckIcon, ChevronRightIcon, Loader2Icon, PlayIcon, XIcon } from "lucide-react";
import { Button } from "@platform/ui/button.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@platform/ui/collapsible.tsx";
import { SwitchRow } from "@platform/ui/switch.tsx";
import { cn } from "@platform/ui/utils.ts";
import { jointSaid, sayNumber, sliderOf, whatItShows } from "../../../cad/physics/actions";
import type { CompiledPhysicsScene, DeclaredJoint, DeclaredTrial, SimControl } from "../../../cad/physics/types";
import { TabPanel } from "../tabs/TabPanel";
import { formatScriptControlValue, type Outcome, type Physics, scriptControlStep, useLive, useScriptControls } from "./usePhysics";

/** Beside the stage of Try it: what can be done to the part and how it comes out, and the numbers it stands on in a fold. */
export function TryPanel({ physics, phone }: { physics: Physics; phone: boolean }) {
  const { scene, error, penetrations } = physics;
  const scriptControls = useScriptControls(physics.live);
  const scriptError = useLive(physics.live, (now) => now?.scriptError ?? null);
  const teleported = useLive(physics.live, (now) => !!now?.teleported);
  return (
    <TabPanel label="Try it" phone={phone} className={cn("gap-4 p-4", phone && "max-h-[36%]")}>
      <p className="text-muted-foreground">{scene ? whatItShows(scene) : "How the part moves, falls and holds in use."}</p>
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
          <p className="text-muted-foreground">They would be forced apart, so it is not played until that is put right.</p>
          <Button size="sm" variant="destructive" className="w-fit" onClick={physics.fixOverlap}>
            Ask to fix it
          </Button>
        </div>
      )}
      {scriptControls.length > 0 && <ScriptControls controls={scriptControls} disabled={physics.loading} onInput={physics.setScriptInput} />}
      {!!scene?.trials.length && (
        <ul className="-mx-2 flex flex-col" aria-label="Actions">
          {scene.trials.map((t) => (
            <Action key={t.id} trial={t} report={physics.reports[t.id]} asSet={physics.reportAsSet(t)?.said} amount={physics.amount(t)} on={physics.doing === t.id} off={physics.loading} play={() => physics.act(t)} />
          ))}
        </ul>
      )}
      {scene && <Details physics={physics} scene={scene} />}
    </TabPanel>
  );
}

/** Interactive buttons and sliders registered by a project's `sim.js` (`w.control`). */
function ScriptControls({ controls, disabled, onInput }: { controls: readonly SimControl[]; disabled: boolean; onInput: (id: string, value: number | boolean) => void }) {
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
          {sliders.map((c) => {
            const step = scriptControlStep(c.min, c.max, c.step);
            const shown = formatScriptControlValue(c.value, step, c.unit);
            return (
              <label key={c.id} className="flex flex-col gap-1">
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
                  step={step}
                  value={c.value}
                  disabled={disabled}
                  onChange={(e) => onInput(c.id, Number(e.currentTarget.value))}
                  className="w-full cursor-pointer pointer-coarse:h-control"
                />
              </label>
            );
          })}
        </div>
      )}
    </section>
  );
}

/** An action, and how it came out when it was played through once from its start: as the program has it, which is what passes or fails, and `asSet`, with its slider at `amount`. */
function Action({ trial, report, asSet, amount, on, off, play }: { trial: DeclaredTrial; report: Outcome | undefined; asSet?: string; amount: number; on: boolean; off: boolean; play: () => void }) {
  const failed = report?.passed === false;
  const slider = asSet && sliderOf(trial);
  return (
    <li>
      <button type="button" disabled={off} onClick={play} className={cn("group flex w-full gap-3 rounded-lg px-2 py-2 text-left transition-colors enabled:cursor-pointer enabled:hover:bg-surface-2", on && "bg-surface-2")}>
        <span className={cn("mt-0.5 grid size-5 shrink-0 place-items-center rounded-full [&_svg]:size-3", failed ? "bg-destructive/20 text-destructive" : report?.passed ? "bg-success/20 text-success" : "bg-surface-3 text-muted-foreground")}>
          {!report ? <Loader2Icon className="animate-spin" /> : failed ? <XIcon aria-label="Failed" /> : report.passed ? <CheckIcon aria-label="Passed" /> : <PlayIcon className="fill-current" />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block font-medium">{trial.name}</span>
          {report && <span className="block text-muted-foreground">{report.said}</span>}
          {failed && report.notes.map((n) => <span key={n} className="block text-destructive">{n}.</span>)}
          {slider && (
            <span className="mt-1 block text-muted-foreground">
              <span className="text-foreground">At {sayNumber(amount, slider.unit)}</span> {asSet}
            </span>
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
              <Row key={j.id} label={j.label}>
                <JointNow physics={physics} of={j} />
              </Row>
            ))}
          </Group>
        )}
        <Group title="Weight of each part">
          {scene.bodies.map((b) => (
            <Row key={b.id} label={b.label} note={[b.collisionExcludedLabels?.length ? `nothing touches ${b.collisionExcludedLabels.join(", ")}` : "", b.hulls.length ? `its shape in ${b.hulls.length} pieces` : ""].filter(Boolean).join(", ")}>
              {b.fixed ? "Fixed" : <MassInput label={b.label} value={physics.massOverrides[b.id] ?? b.massG} onCommit={(g) => physics.setMass(b.id, g)} />}
            </Row>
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
  <div className="flex items-center justify-between gap-3">
    <span className="min-w-0">
      <span className="block truncate text-muted-foreground">{label}</span>
      {note && <span className="block text-dim text-meta">{note}</span>}
    </span>
    <span className="shrink-0 tabular-nums">{children}</span>
  </div>
);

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

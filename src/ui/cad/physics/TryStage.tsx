import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowDownToLineIcon, ArrowUpToLineIcon, CoinsIcon, HandIcon, Loader2Icon, MousePointer2Icon, PauseIcon, PlayIcon, RotateCcwIcon, ScanEyeIcon, SnailIcon, ViewIcon } from "lucide-react";
import { Button } from "@platform/ui/button.tsx";
import { cn } from "@platform/ui/utils.ts";
import { moved } from "../../../cad/moves";
import { sayNumber, sayReading, sliderOf } from "../../../cad/physics/actions";
import { DRAG, type GrabMode } from "../../../cad/physics/sim";
import type { DeclaredTrial, SimControl, Vec3 } from "../../../cad/physics/types";
import { ChangeButton, Dock, SoundButton } from "../tabs/Dock";
import type { ViewportHandle } from "../Viewport";
import type { Place } from "../Handles";
import { type Mark, type Placed, placeMarks, type Rect, round } from "./marks";
import { formatScriptControlValue, type Live, type Physics, scriptControlStep, useLive, useScriptControls } from "./usePhysics";

/**
 * What Try it lays over the stage: a mark on the part for each thing that can
 * be done to it there, the numbers of what is happening, and the dock it is all
 * run by.
 */

interface Props {
  physics: Physics;
  viewport: RefObject<ViewportHandle | null>;
  phone: boolean;
  /** The part is drawn so that what is inside shows. */
  inside: boolean;
  onInside: (on: boolean) => void;
  ask: (words: string) => void;
}

const CARD = "rounded-xl border border-border-strong bg-surface/90 shadow-black/40 shadow-lg backdrop-blur";

/** What a button is called, where the stage is wide enough to say it beside its icon. */
const WORDS = "@max-[680px]/stage:hidden";

export function TryStage(props: Props) {
  const { physics, viewport, phone, inside, onInside, ask } = props;
  const { scene, loading } = physics;
  const layer = useRef<HTMLDivElement>(null);
  // Measured as the dock first has its actions, and not again: a bar that comes as something is held must not move the view under the pointer.
  useLayoutEffect(() => {
    const view = viewport.current;
    const dock = layer.current?.querySelector("[data-testid=stage-dock]");
    if (scene && !loading && dock) view?.cover(phone ? 74 : 84, dock.clientHeight + 14);
  }, [viewport, !scene || loading, phone]);
  useEffect(() => () => viewport.current?.cover(0, 0), [viewport]);
  return (
    <div ref={layer} data-testid="try-stage" className="@container/stage pointer-events-none absolute inset-0 z-10 overflow-hidden">
      {scene && !loading && <Marks physics={physics} viewport={viewport} layer={layer} />}
      {/* The numbers stand in the middle, and give way to the buttons where the stage is narrow. */}
      <div className={cn("absolute inset-x-3 top-3 grid items-start gap-2", phone ? "grid-cols-[1fr_auto]" : "grid-cols-[1fr_auto_1fr]")}>
        <div className={phone ? "" : "col-start-2"}>
          <Numbers live={physics.live} phone={phone} />
        </div>
        <div data-covers className={cn("pointer-events-auto flex items-center gap-0.5 justify-self-end p-1", CARD)}>
        <Button size="sm" variant={inside ? "active" : "ghost"} aria-pressed={inside} aria-label="See inside" title="See inside the part" onClick={() => onInside(!inside)}>
          <ScanEyeIcon />
          <span className={WORDS}>See inside</span>
        </Button>
        {scene && standsOnFloor(physics) && (
          <Button size="sm" variant={physics.coin ? "active" : "ghost"} aria-pressed={physics.coin} aria-label="Coin for scale" title="A US quarter beside it, 24 mm across" onClick={physics.toggleCoin}>
            <CoinsIcon />
            <span className={WORDS}>Coin</span>
          </Button>
        )}
        <Button size="sm" variant="ghost" aria-label="Reset view" title="Look at the whole part again" onClick={() => viewport.current?.setView("iso")}>
          <ViewIcon />
          <span className={WORDS}>Reset view</span>
        </Button>
        </div>
      </div>
      <TryDock physics={physics} phone={phone} ask={ask} />
    </div>
  );
}

/** A part that hangs from a wall has no floor by it to put a coin on. */
const standsOnFloor = ({ scene }: Physics) => !!scene?.bodies.some((b) => b.boxMm && Math.abs(b.boxMm[2] - scene.floorZ) < 5);

/** The live numbers, large and quiet at the top of the stage. */
function Numbers({ live, phone }: { live: Live; phone: boolean }) {
  // One text for them all, so this is drawn again only when what is read changes.
  const said = useLive(live, (now) => (now?.readings ?? []).map((r) => `${r.label}\t${sayReading(r)}`).join("\n"));
  if (!said) return null;
  return (
    <div data-testid="try-numbers" data-covers className={cn("flex w-fit", phone ? "gap-4 px-3 py-1.5" : "gap-7 px-5 py-2", CARD)}>
      {said.split("\n").map((line) => {
        const [label, value] = line.split("\t");
        return (
          <div key={label} className="min-w-24">
            <div className="whitespace-nowrap text-meta text-muted-foreground">{label}</div>
            <div className={cn("whitespace-nowrap font-light tabular-nums leading-tight", phone ? "text-[22px]" : "text-[28px]")}>{value}</div>
          </div>
        );
      })}
    </div>
  );
}

/** How many actions are marked on the part: more would hide it, and the dock has every one. */
const SHOWN = 2;

/** The marks on the part. They are moved with each frame drawn, past React: it draws them again only when there are others. */
function Marks({ physics, viewport, layer }: { physics: Physics; viewport: Props["viewport"]; layer: RefObject<HTMLDivElement | null> }) {
  const { scene, live, doing, open, grabbing } = physics;
  const parts = useRef(new Map<string, HTMLElement>());
  const placeRef = useRef<Place | null>(null);
  const was = useRef(new Map<string, Placed>());

  const trials = scene?.trials ?? [];
  const first = trials.filter((t) => t.id === open);
  const chosen = [...first, ...trials.filter((t) => t.id !== open).slice(0, SHOWN - first.length)];
  // An action plays with nothing over it so the part stays clear to see.
  const ids = grabbing || doing ? [] : [...chosen.map((t) => t.id), DRAG];

  const paint = useCallback(() => {
    const [place, box, now] = [placeRef.current, layer.current, live.get()];
    if (!place || !box || !now || !scene) return;
    const { marks } = now;
    const base = box.getBoundingClientRect();
    const taken = [...box.querySelectorAll("[data-covers], [data-testid=stage-dock]")].map((el): Rect => {
      const r = el.getBoundingClientRect();
      return { x: r.x - base.x, y: r.y - base.y, w: r.width, h: r.height };
    });
    const wanted = ids.flatMap((id): Mark[] => {
      const at = marks[id] && place(marks[id], -1);
      const el = parts.current.get(`${id}/label`);
      return at && el ? [{ id, at, label: { w: el.offsetWidth, h: el.offsetHeight } }] : [];
    });
    const seen = (corners: Vec3[]) => round(corners.flatMap((at) => place(at, -1) ?? []));
    const part = seen(scene.bodies.flatMap(({ boxMm, solids }) => (boxMm ? cornersOf(boxMm, now.solidMoves[solids[0]!]) : [])));
    const things = scene.props.flatMap((p, i) => {
      if (p.kind === "mesh" && p.boxMm) return seen(cornersOf(p.boxMm, now.propMatrices[i])) ?? [];
      const [x, y, z] = p.kind === "box" || p.kind === "mesh" ? [p.size[0] ?? 10, p.size[1] ?? 10, p.size[2] ?? 10] : [p.size[0]!, p.size[0]!, p.kind === "sphere" ? p.size[0]! : p.size[1]! + (p.kind === "capsule" ? p.size[0]! : 0)];
      return seen(cornersOf([-x!, -y!, -z!, x!, y!, z!], now.propMatrices[i])) ?? [];
    });
    const placed = placeMarks(wanted, { w: base.width, h: base.height }, taken, was.current, part, things);
    was.current = placed;
    const put = (key: string, on: boolean, x = 0, y = 0, size?: { w: number; h: number }) => {
      const el = parts.current.get(key);
      if (!el) return;
      el.style.opacity = on ? "1" : "0";
      el.style.pointerEvents = on && el.dataset.press ? "auto" : "none";
      if (!on) return;
      el.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
      if (size) Object.assign(el.style, { width: `${Math.round(size.w)}px`, height: `${Math.round(size.h)}px` });
    };
    for (const m of wanted) {
      const p = placed.get(m.id);
      put(`${m.id}/label`, !!p, p?.label.x, p?.label.y);
      put(`${m.id}/line`, !!p, p?.line.x, p?.line.y, p?.line);
      put(`${m.id}/dot`, !!p, m.at.x - 5, m.at.y - 5);
    }
  }, [ids.join(), layer, live, scene]);

  useEffect(() => {
    return viewport.current?.onFrame((place) => {
      placeRef.current = place;
      paint();
    });
  }, [viewport, paint]);
  // What is drawn has changed size or number, and the stage may not draw another frame by itself.
  useLayoutEffect(paint);

  const part = (key: string) => (el: HTMLElement | null) => {
    if (el) parts.current.set(key, el);
    else parts.current.delete(key);
  };
  return (
    <>
      {(ids.length ? chosen : []).map((t) => (
        <div key={t.id} data-mark={t.id}>
          <Pointer id={t.id} part={part} />
          <button ref={part(`${t.id}/label`)} data-press="1" type="button" onClick={() => physics.act(t)} className="absolute top-0 left-0 inline-flex h-9 cursor-pointer items-center gap-2 whitespace-nowrap rounded-[10px] bg-foreground px-3 font-medium text-background text-body opacity-0 shadow-black/40 shadow-lg outline-primary transition-opacity duration-200 hover:bg-white pointer-coarse:h-control">
            <MousePointer2Icon className="size-4" />
            {t.name}
          </button>
        </div>
      ))}
      {!!ids.length && (
        // The pointer goes through it to the part it is on.
        <span data-mark={DRAG}>
          <Pointer id={DRAG} part={part} />
          <span ref={part(`${DRAG}/label`)} className="absolute top-0 left-0 inline-flex h-9 items-center gap-2 rounded-full bg-foreground px-3.5 font-medium text-background text-body opacity-0 shadow-black/40 shadow-lg ring-8 ring-foreground/25 transition-opacity duration-200">
            <HandIcon className="size-4" />
            Drag
          </span>
        </span>
      )}
    </>
  );
}

/** The point of a mark on the part, and the line from there to its label. */
function Pointer({ id, part }: { id: string; part: (key: string) => (el: HTMLElement | null) => void }) {
  return (
    <>
      <span ref={part(`${id}/line`)} className="absolute top-0 left-0 bg-foreground opacity-0 shadow-black/50 shadow-sm transition-opacity duration-200" />
      <span ref={part(`${id}/dot`)} className="absolute top-0 left-0 size-2.5 rounded-full bg-foreground opacity-0 shadow-black/60 shadow-md transition-opacity duration-200" />
    </>
  );
}

/** The corners of the box `b` (its low corner, then its high one), `m` having moved it. */
const cornersOf = (b: readonly number[], m: readonly number[] | null | undefined): Vec3[] =>
  [b[0]!, b[3]!].flatMap((x) => [b[1]!, b[4]!].flatMap((y) => [b[2]!, b[5]!].map((z): Vec3 => (m ? moved(m, [x, y, z]) : [x, y, z]))));

/** The slider of an action, in the dock so it stays clear of the part on stage. */
function ActionSlider({ trial, physics }: { trial: DeclaredTrial; physics: Physics }) {
  const slider = sliderOf(trial);
  if (!slider) return null;
  const { label, min, max, step, unit } = slider;
  const value = physics.amount(trial);
  const set = (el: HTMLInputElement, done: boolean) => physics.setAmount(trial, Number(el.value), done);
  return (
    <label className="flex items-center gap-3 px-1.5 text-body">
      <span className="whitespace-nowrap font-medium">{label}</span>
      <input
        type="range"
        aria-label={label}
        aria-valuetext={sayNumber(value, unit)}
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => set(e.currentTarget, false)}
        onPointerUp={(e) => set(e.currentTarget, true)}
        // Not the Tab that came to it, which has set nothing.
        onKeyUp={(e) => /^(Arrow|Page|Home|End)/.test(e.key) && set(e.currentTarget, true)}
        className="min-w-0 flex-1 cursor-pointer pointer-coarse:h-control"
      />
      <span className="min-w-10 text-right tabular-nums">{sayNumber(value, unit)}</span>
    </label>
  );
}

function grabHint(label: string, mode: GrabMode | null): string {
  if (mode === "jointHinge") return `Turning ${label}`;
  if (mode === "jointSlide") return `Sliding ${label}`;
  return `Moving ${label}. Scroll to bring it nearer, A and D turn it.`;
}

/** Quick interactive `sim.js` controls right in the stage dock. */
function DockScriptControls({ controls, disabled, onInput }: { controls: readonly SimControl[]; disabled: boolean; onInput: (id: string, value: number | boolean) => void }) {
  const buttons = controls.filter((c): c is Extract<SimControl, { kind: "button" }> => c.kind === "button");
  const sliders = controls.filter((c): c is Extract<SimControl, { kind: "slider" }> => c.kind === "slider");
  return (
    <div data-testid="physics-dock-script-controls" className="flex max-h-36 flex-col gap-1.5 overflow-y-auto px-1">
      {buttons.length > 0 && (
        <div role="group" aria-label="Simulation buttons" className="flex flex-wrap gap-1 rounded-lg bg-surface-2 p-0.5">
          {buttons.map((c) => (
            <Button
              key={c.id}
              size="sm"
              variant="ghost"
              aria-pressed={c.toggle ? c.active : undefined}
              disabled={disabled}
              onClick={() => onInput(c.id, c.toggle ? !c.active : true)}
              className={cn("text-body", c.active ? "bg-border-strong text-foreground hover:bg-border-strong" : "text-foreground/85")}
            >
              {c.label}
            </Button>
          ))}
        </div>
      )}
      {sliders.map((c) => {
        const step = scriptControlStep(c.min, c.max, c.step);
        const shown = formatScriptControlValue(c.value, step, c.unit);
        return (
          <label key={c.id} className="flex items-center gap-3 px-0.5 text-body">
            <span className="whitespace-nowrap font-medium">{c.label}</span>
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
              className="min-w-0 flex-1 cursor-pointer pointer-coarse:h-control"
            />
            <span className="min-w-12 text-right tabular-nums">{shown}</span>
          </label>
        );
      })}
    </div>
  );
}

function TryDock({ physics, phone, ask }: { physics: Physics; phone: boolean; ask: (words: string) => void }) {
  const { scene, loading, error, playing, slow, doing, open, grabbing, held } = physics;
  const scriptControls = useScriptControls(physics.live);
  const off = !scene || loading;
  const set = scene?.trials.find((t) => t.id === open);
  const row = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState(false);
  // What is playing is brought into sight where the actions scroll.
  useEffect(() => {
    row.current?.querySelector("[aria-pressed=true]")?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
  }, [doing]);
  useEffect(() => {
    const el = row.current;
    if (!el) return;
    const see = () => setMore(el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
    see();
    el.addEventListener("scroll", see, { passive: true });
    const seen = new ResizeObserver(see);
    seen.observe(el);
    return () => {
      el.removeEventListener("scroll", see);
      seen.disconnect();
    };
  }, [scene]);

  if (off && !error)
    return (
      <Dock className="px-4">
        <div className="flex h-7 items-center gap-2 text-body text-muted-foreground">
          <Loader2Icon className="size-4 animate-spin text-primary" />
          Getting it ready to try…
        </div>
      </Dock>
    );

  const actions = !!scene?.trials.length && (
    <div ref={row} role="group" aria-label="Actions" className={cn("flex min-w-0 gap-0.5 overflow-x-auto rounded-lg bg-surface-2 p-0.5 [scrollbar-width:none]", more && "[mask-image:linear-gradient(to_right,black_85%,transparent)]")}>
      {scene.trials.map((t) => {
        const on = doing === t.id || (!doing && open === t.id);
        return (
          <Button key={t.id} size="sm" variant="ghost" aria-pressed={on} disabled={off} onClick={() => physics.act(t)} className={cn("relative text-body", on ? "bg-border-strong text-foreground hover:bg-border-strong" : "text-foreground/85")}>
            {t.name}
          </Button>
        );
      })}
    </div>
  );
  return (
    <Dock className="min-w-0">
      {held ? (
        <div data-testid="physics-hold-bar" className="flex items-center gap-2 px-1">
          <span className="flex min-w-0 flex-1 items-center gap-2 text-body">
            <HandIcon className="size-4 shrink-0 text-primary" />
            <span className="truncate">Holding {held.label}</span>
          </span>
          <Button size="sm" variant="outline" data-testid="physics-hold-upright" onClick={physics.grab.onLevel}>
            <ArrowUpToLineIcon />
            Upright
          </Button>
          <Button size="sm" data-testid="physics-hold-drop" onClick={physics.grab.onEnd}>
            <ArrowDownToLineIcon />
            Let go
          </Button>
        </div>
      ) : (
        grabbing && <div className="px-1 text-center text-body text-muted-foreground">{grabHint(grabbing, physics.grabMode)}</div>
      )}
      {set && !grabbing && <ActionSlider key={set.id} trial={set} physics={physics} />}
      {scriptControls.length > 0 && !grabbing && <DockScriptControls controls={scriptControls} disabled={off} onInput={physics.setScriptInput} />}
      <div className={cn("flex min-w-0 gap-1.5", phone ? "flex-col" : "items-center")}>
        {actions}
        <div className="flex shrink-0 items-center justify-center gap-0.5">
          <Button size="icon-sm" data-testid="physics-play-toggle" aria-label={playing ? "Pause" : "Play"} title={playing ? "Pause" : "Play"} disabled={off} onClick={() => physics.setPlaying(!playing)} className="mr-1 bg-foreground text-background hover:bg-white">
            {playing ? <PauseIcon className="fill-current" /> : <PlayIcon className="fill-current" />}
          </Button>
          <Button size="sm" variant="ghost" data-testid="physics-reset" aria-label="Restart" title="Put everything back where it starts" disabled={off} onClick={() => physics.restart()} className="text-body text-foreground/85">
            <RotateCcwIcon />
            <span className={WORDS}>Restart</span>
          </Button>
          <Button size="sm" variant={slow ? "active" : "ghost"} aria-pressed={slow} aria-label="Slow" title="Play it at a quarter of the speed" disabled={off} onClick={() => physics.setSlow(!slow)} className="text-body">
            <SnailIcon />
            <span className={WORDS}>Slow</span>
          </Button>
          <SoundButton />
          <ChangeButton about={physics.about()} ask={ask} placeholder="What should it do better?" />
        </div>
      </div>
    </Dock>
  );
}

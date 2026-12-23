import { Popover } from "@platform/ui/popover.tsx";
import { cn } from "@platform/ui/utils.ts";
import { SlidersHorizontalIcon } from "lucide-react";
import { useEffect, useState, type RefObject } from "react";
import type { MotionRange } from "../../cad/shared";
import { NumberField } from "../workbench/ParamRow";
import type { ViewportHandle } from "./Viewport";

/**
 * A slider for each motion of an exact build, in the viewport where the
 * user is looking: each moves the pieces as its motion moves them, live,
 * the page moving them itself between the positions the build kept
 * (Viewport showMotions), so nothing is built and nothing is fetched after
 * the first time; the motions combine in the program's order, so a door
 * stays open while the wheels turn. Play moves the motion its menu picks
 * from where its slider is, and the sliders follow it; that motion's slider
 * dragged, or its value typed, pauses Play there (Spin). Stop puts every
 * motion back at 0. A value is typed as the Parameters' are, the pose kept
 * within the range as it is typed. A view: the program and its exports are
 * untouched.
 */
interface Props {
  /** The build's motions (CadView `motions`); none, no control. */
  motions: MotionRange[] | undefined;
  /** What can move the program as it stands (CadView.programMotion): an edit that changes it puts the sliders back at 0. */
  programMotion: string;
  /** Something is being rendered or built. */
  busy: boolean;
  /** Changes whenever the viewport drops what it derived from the part for new geometry (Viewport onEpoch). */
  epoch: string | null;
  /** The part is off rest (Viewport onPosed): a slider is off 0, or Play moved one. */
  posed: boolean;
  viewport: RefObject<ViewportHandle | null>;
  /** The toolbar's words are hidden (ViewportToolbar `Room`): its icon, named Move for screen readers. */
  compact: boolean;
  /** What its panel stays inside: the stage, never the conversation beside it. */
  boundary: HTMLElement | null;
  /** Whether bought hardware is currently drawn in 3D. */
  hardwareOn?: boolean;
  /** Enable Hardware when the user moves a hardware-only motion slider. */
  onRequireHardware?: () => void;
}

export function MoveControl({ motions, programMotion, busy, epoch, posed, viewport, compact, boundary, hardwareOn, onRequireHardware }: Props) {
  if (!motions?.length) return null;
  return (
    <Popover
      label={
        <span className={cn("inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2 text-meta hover:bg-surface-3 hover:text-foreground pointer-coarse:h-control", posed ? "bg-primary/15 text-foreground ring-1 ring-primary/40 ring-inset" : "text-muted-foreground")}>
          <SlidersHorizontalIcon className="size-3.5" />
          <span className={cn("font-medium", compact && "sr-only")}>Move</span>
        </span>
      }
      title="A slider for each way the part moves: drag one to move its pieces, the others staying where they are. A view only — the program and its exports stay at rest."
      align="end"
      panelClassName="min-w-64"
      boundary={boundary}
    >
      {() => <Sliders key={`${programMotion} ${epoch}`} motions={motions} busy={busy || !epoch} viewport={viewport} hardwareOn={hardwareOn} onRequireHardware={onRequireHardware} />}
    </Popover>
  );
}

/** The sliders, while the popover is open: each shows where its motion is now, Play moving one too. */
function Sliders({ motions, busy, viewport, hardwareOn, onRequireHardware }: { motions: MotionRange[]; busy: boolean; viewport: RefObject<ViewportHandle | null>; hardwareOn?: boolean; onRequireHardware?: () => void }) {
  const [values, setValues] = useState<Record<string, number>>(() => viewport.current?.motionValues() ?? {});
  const [ready, setReady] = useState(false);

  // The motions' moves, fetched once for the part on screen; then each frame shows where they are, Play moving one or Stop putting all back.
  useEffect(() => {
    let raf = 0;
    let gone = false;
    // Moves that did not come leave the sliders off, as before they come; the popover opened again asks again.
    void viewport.current?.loadMotions().catch(() => null).then((loaded) => {
      if (gone) return;
      setReady(!!loaded);
      const follow = () => {
        const now = viewport.current?.motionValues() ?? {};
        setValues((was) => (motions.every((m) => (was[m.name] ?? 0) === (now[m.name] ?? 0)) ? was : now));
        raf = requestAnimationFrame(follow);
      };
      raf = requestAnimationFrame(follow);
    });
    return () => {
      gone = true;
      cancelAnimationFrame(raf);
    };
  }, [motions, viewport]);

  const move = (m: MotionRange, v: number) => {
    if (m.hardwareOnly && !hardwareOn && onRequireHardware) onRequireHardware();
    setValues((was) => ({ ...was, [m.name]: v }));
    viewport.current?.showMotions({ [m.name]: v });
  };

  return (
    <div className="flex flex-col gap-2 px-1.5 py-1 text-meta text-muted-foreground">
      {motions.map((m) => {
        const v = values[m.name] ?? 0;
        const step = (m.to - m.from) / 200;
        return (
          <label key={m.name} className="flex flex-col gap-1" title={m.about || m.name}>
            <span className="flex items-baseline justify-between gap-3">
              <span className="font-medium text-foreground">
                {m.name}
                {m.hardwareOnly && !hardwareOn && <span className="ml-1.5 font-normal text-[11px] text-dim">(Hardware)</span>}
              </span>
              {m.about && <span className="truncate text-dim">{m.about}</span>}
            </span>
            <span className="flex items-center gap-2">
              <input type="range" aria-label={m.name} min={m.from} max={m.to} step={step} value={v} disabled={busy || !ready} onChange={(e) => move(m, Number(e.target.value))} className="min-w-0 flex-1 disabled:opacity-40" />
              <NumberField value={v} step={step} disabled={busy || !ready} label={`${m.name} value`} onChange={(n) => move(m, Math.min(m.to, Math.max(m.from, n)))} />
            </span>
          </label>
        );
      })}
    </div>
  );
}

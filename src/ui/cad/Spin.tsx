import { MenuItem, Popover } from "@platform/ui/popover.tsx";
import { cn } from "@platform/ui/utils.ts";
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { AlertTriangleIcon, ChevronDownIcon, PauseIcon, PlayIcon, SquareIcon } from "lucide-react";
import { phaseOf, swept, sweepSeconds } from "../../cad/moves";
import { FRAMES, type MotionRange } from "../../cad/shared";
import type { ViewportHandle } from "./Viewport";
import { Divide, MenuGroup, type Room } from "./ViewportToolbar";
import { CAD_CHECKS, type Loop } from "./workbench";
import { plural } from "@platform/shared/fmt.ts";

/**
 * Viewport motion playback controls (Play/Pause/Stop, motion selector, speed).
 * Plays build-cached motion poses purely as a view without mutating the program.
 */
interface Props {
  /** What can move the program as it stands (CadView.programMotion): an edit that changes it starts Play over as soon as it is made, a color leaves it. */
  programMotion: string;
  /** Its build's motions, where it keeps where they move its pieces (CadView `motions`): the page moves them, the menu picking which one plays; with none to play, no Play. */
  motions: MotionRange[] | undefined;
  /** The part is off rest, posed by its motions (Viewport onPosed): Stop is offered. */
  posed: boolean;
  /** Something is being rendered: a program that is changing is not played. */
  busy: boolean;
  /** Changes whenever the viewport drops its posed view for new geometry (Viewport onEpoch); a recolor keeps it, repainted. */
  epoch: string | null;
  viewport: RefObject<ViewportHandle | null>;
  sessionId: string;
  /** How the toolbar has room for it. */
  room: Room;
  /** Whether bought hardware is currently drawn in 3D (so hardware-only motions can auto-enable it on Play). */
  hardwareOn?: boolean;
  /** Enable Hardware before playing a bought-only motion. */
  onRequireHardware?: () => void;
  /** Run the server-side collision check when Play starts (disabled for static published parts). */
  checkMotion?: boolean;
}

/** Play is offered: the build has motions to play. */
export const playOffered = (motions: MotionRange[] | undefined) => !!motions?.length;

/** How fast Play moves the pieces, as a share of one sweep a second: the first is where it starts. */
const SPEEDS = [1, 0.5, 0.25] as const;
type Speed = (typeof SPEEDS)[number];

export function SpinControl({ programMotion, motions, posed, busy, epoch, viewport, sessionId, room, hardwareOn, onRequireHardware, checkMotion = true }: Props) {
  const [playing, setPlaying] = useState(false);
  /** The motion Play plays, by name: the first until another is picked. */
  const [chosen, setChosen] = useState<string | null>(null);
  const played = motions?.find((m) => m.name === chosen) ?? motions?.[0];
  const [failed, setFailed] = useState(false);
  /** Whether the moves did not come from the server the last time Play asked, which it says, and asks for again at the next press. */
  const [missing, setMissing] = useState(false);
  const [motion, setMotion] = useState<Loop | null>(null);
  const [speed, setSpeed] = useState<Speed>(SPEEDS[0]);
  /** The speed as the running loop reads it at each frame: a new one takes at the next frame, without starting the loop over. */
  const pace = useRef<Speed>(speed);
  pace.current = speed;
  /** Bumped by anything that must stop a build in flight: a pause, a stop, a new version. */
  const run = useRef(0);
  /** Whether the motion has been checked since the part was last started over: a recolor keeps the verdict. */
  const checked = useRef(false);
  /** Remember Play intent when turning Hardware on automatically for a hardware-only motion. */
  const pendingPlay = useRef(false);

  // A new program, or one being built, or another motion picked: whatever was playing is of the old part, or the old motion.
  useEffect(() => {
    run.current++;
    setFailed(false);
    setMissing(false);
    setMotion(null);
    checked.current = false;
    if (pendingPlay.current && hardwareOn) {
      pendingPlay.current = false;
      setPlaying(true);
      return;
    }
    setPlaying(false);
  }, [epoch, programMotion]);
  useEffect(() => {
    setMotion(null);
    setFailed(false);
    checked.current = false;
  }, [played?.name]);

  /** Check one sweep of the motion once. */
  const checkLoop = async (my: number, name: string) => {
    if (!checkMotion) return;
    const loop = CAD_CHECKS.loop;
    if (checked.current) return;
    const r = await fetch(`/api/session/${sessionId}/${loop.path}?motion=${encodeURIComponent(name)}`);
    const j = (await r.json()) as Loop & { moves?: boolean };
    if (my !== run.current) return;
    checked.current = true;
    if (j.moves !== false) setMotion({ ok: j.ok, frames: j.frames ?? FRAMES, faults: j.faults ?? [], collided: j.collided ?? 0 });
  };

  // The page moves its pieces itself, on every frame the screen draws, the
  // motion picked through one sweep a second at 1× (there and back in two),
  // from where it is, the others where they are.
  const name = played?.name;
  useEffect(() => {
    if (!playing || !motions) return;
    const my = ++run.current;
    let raf = 0;
    setMissing(false);
    (async () => {
      // Moves that did not come, asked for twice, throw (Viewport loadMotions): missing, which stops Play and fails nothing; only the server saying there is no such motion does.
      const loaded = await viewport.current?.loadMotions().catch(() => undefined);
      if (my !== run.current) return;
      const m = loaded?.find((x) => x.name === name);
      if (!m) {
        if (loaded === undefined) setMissing(true);
        else setFailed(true);
        setPlaying(false);
        return;
      }
      const from = viewport.current?.motionValues()?.[m.name] ?? 0;
      let phase = phaseOf(m, from);
      let last = performance.now();
      /**
       * Where the motion was as this loop started, then where the loop last
       * put it: anywhere else, its slider was dragged or its value typed
       * (Move), and Play pauses there. From the start, not from the first
       * frame: a slider moved before it would be put back by it, and Play
       * would go on.
       */
      let shown = from;
      const tick = (now: number) => {
        if (my !== run.current) return;
        if ((viewport.current?.motionValues()?.[m.name] ?? 0) !== shown) return setPlaying(false);
        phase += (((now - last) / 1000) * pace.current) / sweepSeconds(m);
        last = now;
        shown = swept(m, phase);
        viewport.current?.showMotions({ [m.name]: shown });
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
      await checkLoop(my, m.name);
    })();
    return () => {
      run.current++;
      cancelAnimationFrame(raf);
    };
  }, [playing, !!motions, name, viewport, sessionId]);

  if (!playOffered(motions) || !played) return null;
  const loop = CAD_CHECKS.loop;
  const { boundary } = room;
  /** Rows of More's panel, drawn into it while it is open. */
  const inMore = (id: "motion" | "speed", rows: ReactNode) => {
    const slot = room.slot(id);
    return slot && createPortal(rows, slot);
  };
  const speedHint = (s: Speed) => `${played.loops ? "once round" : "there and back"} in ${plural(sweepSeconds(played) / s, "second")}`;
  const motionItems = (done: () => void) =>
    motions?.map((m) => (
      <MenuItem
        key={m.name}
        pressed={m.name === played?.name}
        hint={[m.about, m.loops ? "round and round" : "there and back"].filter(Boolean).join(" · ")}
        onSelect={() => {
          setChosen(m.name);
          done();
        }}
      >
        {m.name}
      </MenuItem>
    ));
  const speedItems = (done: () => void) =>
    SPEEDS.map((s) => (
      <MenuItem
        key={s}
        pressed={s === speed}
        disabled={failed}
        hint={speedHint(s)}
        onSelect={() => {
          setSpeed(s);
          done();
        }}
      >
        <span className="font-mono">{s}×</span>
      </MenuItem>
    ));

  return (
    <>
      <Divide />
      <button
        type="button"
        // Not played while something renders, but always paused: a part playing as a change renders is still the person's to hold.
        disabled={(busy && !playing) || failed}
        aria-pressed={playing}
        onClick={() => {
          if (!playing && played.hardwareOnly && !hardwareOn && onRequireHardware) {
            pendingPlay.current = true;
            onRequireHardware();
            return;
          }
          setPlaying(!playing);
        }}
        className={cn(
          "flex size-7 cursor-pointer items-center justify-center rounded-md disabled:cursor-default disabled:opacity-40 pointer-coarse:size-control",
          playing ? "bg-primary/15 text-foreground ring-1 ring-primary/40 ring-inset" : "text-muted-foreground hover:bg-surface-3 hover:text-foreground",
        )}
        title={
          failed
            ? `This build does not keep where ${played.name} moves the pieces, so it cannot be played${motions && motions.length > 1 ? "; another motion, picked beside Play, may be" : ""}.`
            : `Play moves the pieces as ${played.name} moves them${played.loops ? ", round and round" : ", there and back"}${played.hardwareOnly && !hardwareOn ? " (turns Hardware on)" : ""}, the other motions staying where they are. Pause holds the pose it is at, and Play goes on from there. A view only — the program and its exports stay at rest.`
        }
      >
        {playing ? <PauseIcon className="size-4" /> : <PlayIcon className="size-4" />}
        <span className="sr-only">{playing ? "Pause" : "Play"}</span>
      </button>
      {motions && motions.length > 1 && room.inMore("motion") && inMore("motion", <MenuGroup label="Which motion Play plays">{motionItems(room.close)}</MenuGroup>)}
      {motions && motions.length > 1 && !room.inMore("motion") && (
        <Popover
          label={
            <span className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-2 text-meta text-muted-foreground hover:bg-surface-3 hover:text-foreground pointer-coarse:h-control">
              <span className="sr-only">Motion </span>
              {played.name}
              <ChevronDownIcon className="size-3.5" />
            </span>
          }
          title="Which motion Play plays"
          panelClassName="min-w-48"
          boundary={boundary}
        >
          {(close) => motionItems(close)}
        </Popover>
      )}
      {(playing || posed) && (
        <button
          type="button"
          aria-label="Stop"
          onClick={() => {
            // Now, not when the loop's cleanup runs: no pose may land after the part is back at rest.
            run.current++;
            setPlaying(false);
            viewport.current?.showRest();
          }}
          className="flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-surface-3 hover:text-foreground pointer-coarse:size-control"
          title="Back to rest"
        >
          <SquareIcon className="size-3.5 fill-current" />
        </button>
      )}
      {room.inMore("speed") && inMore("speed", <MenuGroup label="Play's speed">{speedItems(room.close)}</MenuGroup>)}
      {!failed && !room.inMore("speed") && (
        <Popover
          label={
            <span className={cn("inline-flex h-7 cursor-pointer items-center rounded-md px-2 font-mono text-meta hover:bg-surface-3 hover:text-foreground pointer-coarse:h-control", speed === SPEEDS[0] ? "text-muted-foreground" : "bg-primary/15 text-foreground ring-1 ring-primary/40 ring-inset")}>
              <span className="sr-only">Speed </span>
              {speed}×
            </span>
          }
          title="How fast Play moves the pieces: slower to watch"
          panelClassName="min-w-48"
          boundary={boundary}
        >
          {(close) => speedItems(close)}
        </Popover>
      )}
      {motion && !motion.ok && loop && (
        <span
          className="flex h-7 items-center gap-1.5 rounded-md bg-destructive/15 px-2 text-destructive text-meta ring-1 ring-destructive/40 ring-inset"
          title={`${loop.about}\n\n${motion.faults.slice(0, 6).map((f) => f.message).join("\n")}`}
        >
          <AlertTriangleIcon className="size-4" />
          <span className="font-medium">{loop.label(motion)}</span>
        </span>
      )}
      {missing && (
        <span
          className="flex h-7 items-center gap-1.5 rounded-md bg-destructive/15 px-2 text-destructive text-meta ring-1 ring-destructive/40 ring-inset"
          title="Where the pieces move did not come from the server — it may be restarting, or the connection dropped. Press Play again to ask again."
        >
          <AlertTriangleIcon className="size-4" />
          <span className="font-medium">Motion unavailable</span>
        </span>
      )}
    </>
  );
}

import { ChevronLeftIcon, ChevronRightIcon, PauseIcon, PlayIcon, RotateCcwIcon } from "lucide-react";
import { useEffect, useRef } from "react";
import { Button } from "@platform/ui/button.tsx";
import { useStore } from "@platform/ui/store.ts";
import { ChangeButton, Dock, SoundButton } from "../tabs/Dock";
import type { Play } from "./play";

/** What the Build it tab is run by, at the stage's foot: the step it is at, the line of time in as many pieces as there are steps, its sound and its Change. */
export function MakingDock({ play, ask }: { play: Play; ask: (words: string) => void }) {
  const { chapter, playing, built, done } = useStore(play.state);
  const { chapters } = play.line;
  const now = chapters[chapter]!;
  return (
    <>
      <div aria-hidden className="absolute inset-x-0 bottom-0 h-48 bg-gradient-to-t from-35% from-background to-transparent" />
      <div className="absolute inset-x-0 bottom-[72px] z-10 mx-auto flex max-w-[600px] items-center gap-2 px-3">
        <Button size="icon" variant="ghost" className="pointer-events-auto" aria-label="Previous step" title="Previous step (left arrow)" disabled={chapter === 0 && !built} onClick={() => play.back()}>
          <ChevronLeftIcon />
        </Button>
        <div className="min-w-0 flex-1 text-center" aria-live="polite" data-testid="making-now">
          {!built && <p className="text-meta text-muted-foreground tabular-nums">{`Step ${now.number} of ${chapters.length}`}</p>}
          <p className="line-clamp-2 text-balance font-medium text-foreground text-title leading-snug sm:text-xl">{built ? "Built" : now.title}</p>
        </div>
        <Button size="icon" variant="ghost" className="pointer-events-auto" aria-label="Next step" title="Next step (right arrow)" disabled={built} onClick={() => play.next()}>
          <ChevronRightIcon />
        </Button>
      </div>
      <Dock className="w-full max-w-[600px]">
        <div className="flex items-center gap-1.5">
          <Button size="icon-sm" variant="ghost" className="text-foreground" aria-label={done ? "Play again" : playing ? "Pause" : "Play"} title={done ? "Play again (space)" : playing ? "Pause (space)" : "Play (space)"} onClick={() => play.play(!playing)}>
            {done ? <RotateCcwIcon /> : playing ? <PauseIcon className="fill-current" /> : <PlayIcon className="fill-current" />}
          </Button>
          <Scrubber play={play} />
          <SoundButton />
          <span aria-hidden className="h-5 w-px bg-border-strong" />
          <ChangeButton about={built ? "About how it is built, on the Build it tab:" : `About step ${now.number} of the Build it tab, "${now.title}":`} ask={ask} />
        </div>
      </Dock>
    </>
  );
}

/** The line of time, one piece a step, as long as the step takes: filled as it is played, and dragged to any moment. Moved by the play itself (`follow`), not drawn again each frame. */
function Scrubber({ play }: { play: Play }) {
  const { chapter } = useStore(play.state);
  const { chapters } = play.line;
  const bar = useRef<HTMLDivElement>(null);
  const thumb = useRef<HTMLSpanElement>(null);
  const pieces = useRef<Array<HTMLSpanElement | null>>([]);
  useEffect(() => {
    const show = (t: number) => {
      let x = 0;
      chapters.forEach((c, i) => {
        const piece = pieces.current[i];
        if (!piece) return;
        const share = Math.min(1, Math.max(0, (t - c.start) / (c.end - c.start)));
        (piece.firstElementChild as HTMLElement).style.transform = `scaleX(${share})`;
        if (share > 0 || i === 0) x = piece.offsetLeft + piece.offsetWidth * share;
      });
      if (thumb.current) thumb.current.style.transform = `translateX(${x}px)`;
    };
    const sized = new ResizeObserver(() => show(play.time()));
    sized.observe(bar.current!);
    const unfollow = play.follow(show);
    return () => {
      sized.disconnect();
      unfollow();
    };
  }, [play, chapters]);

  /** It was playing as it was taken hold of, and goes on from where it is let go. */
  const going = useRef<boolean | null>(null);
  const to = (x: number) => {
    const at = pieces.current.flatMap((p, i) => (p ? [{ box: p.getBoundingClientRect(), c: chapters[i]! }] : []));
    const on = at.find(({ box }) => x <= box.right) ?? at.at(-1);
    if (on) play.seek(on.c.start + (on.c.end - on.c.start) * Math.min(1, Math.max(0, (x - on.box.left) / on.box.width)));
  };
  const letGo = () => {
    if (going.current) play.play(true);
    going.current = null;
  };
  return (
    <div
      ref={bar}
      role="slider"
      tabIndex={0}
      aria-label="Steps"
      aria-valuemin={1}
      aria-valuemax={chapters.length}
      aria-valuenow={chapter + 1}
      aria-valuetext={`Step ${chapter + 1} of ${chapters.length}: ${chapters[chapter]!.title}`}
      data-testid="making-line"
      className="relative flex h-7 min-w-0 flex-1 cursor-pointer touch-none items-center gap-[3px] rounded-sm outline-none focus-visible:[box-shadow:var(--focus)] pointer-coarse:h-10"
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        going.current = play.state.get().playing;
        play.play(false);
        to(e.clientX);
      }}
      onPointerMove={(e) => going.current !== null && to(e.clientX)}
      onPointerUp={letGo}
      onPointerCancel={letGo}
      onKeyDown={(e) => {
        if (e.key === "Home") {
          e.preventDefault();
          play.goTo(0);
        } else if (e.key === "End") {
          e.preventDefault();
          play.goTo(chapters.length - 1);
        }
      }}
    >
      {chapters.map((c, i) => (
        <span key={c.number} ref={(el) => void (pieces.current[i] = el)} className="h-1 min-w-[3px] overflow-hidden rounded-full bg-border-strong" style={{ flex: `${c.end - c.start} 1 0` }}>
          <span className="block h-full origin-left bg-foreground" style={{ transform: "scaleX(0)" }} />
        </span>
      ))}
      <span ref={thumb} aria-hidden className="absolute top-1/2 left-0 -mt-[7px] -ml-[7px] size-3.5 rounded-full bg-foreground shadow-black/50 shadow-md" />
    </div>
  );
}

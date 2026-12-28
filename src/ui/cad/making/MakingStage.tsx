import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Spinner } from "@platform/ui/spinner.tsx";
import { store, useStore } from "@platform/ui/store.ts";
import { makingMesh } from "../mesh";
import { type StageScene, useShowOnStage } from "../onStage";
import { choose, showPrintView } from "../print/shown";
import { useTicks } from "../print/ticks";
import { type StageTabProps, TabPanel } from "../tabs/TabPanel";
import { MakingDock } from "./MakingDock";
import { MakingPanel } from "./MakingPanel";
import { type Pictures, picturesOf } from "./pictures";
import { makingPlan } from "./asked";
import { type Play, type Played as Made, playOf, playsOn } from "./play";

const NO_PICTURES = store<Pictures>(new Map());

/** What is played, and the document it is of. */
type Played = Made & { sessionId: string };

/** The Build it tab: how the part is made and put together, played on the stage and listed beside it. */
export function MakingStage({ sessionId, build, phone, ticked, rev, ask, request, own, showPrint }: StageTabProps) {
  const asked = useQuery(makingPlan(sessionId, build));
  const drawn = useQuery(makingMesh(sessionId, build));
  const plan = asked.data?.plan;

  const [play, setPlay] = useState<Play | null>(null);
  const mesh = drawn.data;
  const now = useMemo((): Played | undefined => (plan?.build === build && mesh ? { sessionId, plan, mesh } : undefined), [sessionId, build, plan, mesh]);
  // What is played stays as the next build is read, and after it where that is made the same: one that changed a study alone does not start the printer again.
  const [kept, setKept] = useState<Played>();
  useEffect(() => {
    if (now) setKept((was) => (was?.sessionId === now.sessionId && playsOn(was, now) ? was : now));
  }, [now]);
  const played = kept?.sessionId === sessionId ? kept : undefined;
  const made = now?.plan ?? played?.plan;
  useEffect(() => {
    if (!played) return;
    const next = playOf(played.plan, played.mesh);
    setPlay(next);
    if (import.meta.env.DEV) (window as { __making?: Play }).__making = next;
    if (!matchMedia("(prefers-reduced-motion: reduce)").matches) next.play(true);
    return () => {
      if (import.meta.env.DEV && (window as { __making?: Play }).__making === next) delete (window as { __making?: Play }).__making;
      setPlay((was) => (was === next ? null : was));
      next.dispose();
    };
  }, [played]);

  const [pictures, setPictures] = useState(NO_PICTURES);
  useEffect(() => {
    if (!play || !made) return;
    const taken = picturesOf(made, play.bodies);
    setPictures(taken.pictures);
    return taken.stop;
  }, [play]);

  const scene = useMemo(
    (): StageScene | null => play && { sessionId, scene: play.scene, box: play.box, attach: play.attach, tick: play.tick, turned: play.turned, overlay: <MakingDock play={play} ask={ask} /> },
    // `ask` is made anew each time the stage is drawn, and asks the same.
    [play, sessionId],
  );
  useShowOnStage(scene);
  useKeys(play);

  const ticks = useTicks(sessionId, ticked, rev);
  const shown = useStore(pictures);

  const failed = asked.error ?? drawn.error;
  if (!play || !made || (failed && !now)) {
    return (
      <TabPanel label="Build it" phone={phone}>
        <p role="status" className="flex items-center gap-2 p-4 text-muted-foreground">
          {failed ? `How it is built could not be worked out: ${failed.message}.` : <><Spinner /> Working out how it is built</>}
        </p>
      </TabPanel>
    );
  }
  return (
    <MakingPanel
      sessionId={sessionId}
      phone={phone}
      plan={made}
      play={play}
      pictures={shown}
      ticks={ticks}
      shop={{ ask: () => request("shop"), copied: own }}
      ask={ask}
      onPrint={(plate) => {
        if (plate !== undefined) choose(sessionId, { plate });
        showPrintView("slice");
        showPrint();
      }}
    />
  );
}

/** Space plays and pauses, the arrows go from step to step, wherever the person is not writing. */
function useKeys(play: Play | null) {
  useEffect(() => {
    if (!play) return;
    const onKey = (e: KeyboardEvent) => {
      const at = e.target as HTMLElement;
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || at.closest?.("input, textarea, select, [contenteditable=true], [role=menu], [role=dialog]")) return;
      if (e.key === "ArrowRight") play.next();
      else if (e.key === "ArrowLeft") play.back();
      // On a button, the space bar presses it.
      else if (e.key === " " && !at.closest?.("button, a, [role=tab]")) play.play(!play.state.get().playing);
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [play]);
}

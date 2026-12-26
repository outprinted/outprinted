import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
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
import { type Play, playKey, playOf } from "./play";

const NO_PICTURES = store<Pictures>(new Map());

/** The Build it tab: how the part is made and put together, played on the stage and listed beside it. */
export function MakingStage({ sessionId, build, phone, ticked, rev, ask, request, own, showPrint }: StageTabProps) {
  const asked = useQuery(makingPlan(sessionId, build));
  const drawn = useQuery(makingMesh(sessionId, build));
  const plan = asked.data?.plan;

  // A plan read again after a slice finishes updates only minutes, grams and before's weight total, so Play stays keyed on the structural plan and keeps going.
  const [play, setPlay] = useState<Play | null>(null);
  const made = plan?.build === build ? plan : undefined;
  const madeRef = useRef(made);
  madeRef.current = made;
  const key = useMemo(() => (made ? playKey(made) : undefined), [made]);
  useEffect(() => {
    const current = madeRef.current;
    if (!key || !current || !drawn.data) return;
    const next = playOf(current, drawn.data);
    setPlay(next);
    if (import.meta.env.DEV) (window as { __making?: Play }).__making = next;
    if (!matchMedia("(prefers-reduced-motion: reduce)").matches) next.play(true);
    return () => {
      if (import.meta.env.DEV && (window as { __making?: Play }).__making === next) delete (window as { __making?: Play }).__making;
      setPlay((was) => (was === next ? null : was));
      next.dispose();
    };
  }, [key, drawn.data]);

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

  if (!play || !made) {
    const failed = asked.error ?? drawn.error;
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

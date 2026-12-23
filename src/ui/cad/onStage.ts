import { type ReactNode, useEffect, useRef } from "react";
import type * as THREE from "three";
import { store, useStore } from "@platform/ui/store.ts";

/** The viewport a scene is shown in, as the scene asks of it. */
export interface Stage {
  /** Draw it again: what changes the scene, its controls among it, asks. */
  redraw(): void;
  /** Turn the view to `box`, from where it is seen now. */
  frame(box: THREE.Box3): void;
}

/**
 * Alternate 3D scene rendered on a document's stage in place of the part
 * (the plates as they go to the slicer, a plate's layers). Framed on `box`
 * while active; restores the part camera when dismissed. One with another
 * `overlay` and the same `scene` goes on being shown as it is seen.
 */
export interface StageScene {
  /** The document it is of: drawn on that document's stage alone. */
  sessionId: string;
  /** What is drawn in the part's place, the viewport's background behind it. */
  scene: THREE.Scene;
  /** What the camera frames as it shows. */
  box: THREE.Box3;
  /** Which way it is looked at from as it shows; unset, the standard three-quarter view. */
  from?: readonly [number, number, number];
  /** Handed the viewport as it shows, and null as it goes. */
  attach(stage: Stage | null): void;
  /** What a pointer over it meets along `ray`, null as it leaves: whether a click there does anything. */
  over?(ray: THREE.Raycaster | null): boolean;
  /** A click along `ray`, or the second of two. */
  click?(ray: THREE.Raycaster, twice: boolean): void;
  /** What goes over the stage while it shows: its controls, each of which takes the pointer itself; on a phone, above the checks button at the stage's bottom (stage.tsx). */
  overlay: ReactNode;
  /** The view cube shows beside it. */
  cube?: true;
}

/** The part itself, with `overlay` beside its own controls: the way back to a scene that stood in its place. */
export interface PartOnStage {
  sessionId: string;
  scene?: undefined;
  overlay: ReactNode;
}

const shown = store<StageScene | PartOnStage | null>(null);

/** Show `scene` on its document's stage for as long as the component that asks is drawn with it; null shows the part, as it always is. */
export function useShowOnStage(scene: StageScene | PartOnStage | null): void {
  const mine = useRef<StageScene | PartOnStage | null>(null);
  useEffect(() => {
    // Put in the last one's place rather than after it, or the part would show between the two.
    if (scene) shown.set(scene);
    else if (mine.current && shown.get() === mine.current) shown.set(null);
    mine.current = scene;
  }, [scene]);
  useEffect(
    () => () => {
      if (mine.current && shown.get() === mine.current) shown.set(null);
    },
    [],
  );
}

/** What is asked to be shown for `sessionId`, or null to draw the part. */
export function useOnStage(sessionId: string | null): StageScene | PartOnStage | null {
  return useStore(shown, (scene) => (scene && scene.sessionId === sessionId ? scene : null));
}

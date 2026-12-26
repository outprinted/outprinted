import { type ReactNode, useEffect, useRef } from "react";
import type * as THREE from "three";
import { store, useStore } from "@platform/ui/store.ts";
import type { V3 } from "./measure";

/** The viewport a scene is shown in, as the scene asks of it. */
export interface Stage {
  /** Draw it again: what changes the scene, its controls among it, asks. */
  redraw(): void;
  /** Turn the view to `box`, from `from` or from where it is seen now. */
  frame(box: THREE.Box3, from?: V3): void;
  /** Glide the camera to `from`, looking at `to`, over `ms`, starting at `start` or from where it is; a glide asked for during another takes its place. */
  fly(to: { from: V3; to: V3 }, ms?: number, start?: { from: V3; to: V3 }): void;
  /** Put the camera at `from`, looking at `to`, seeing `fov` degrees up and down, at once: what a scene that moves its own camera asks as it is drawn (`tick`). */
  look(to: { from: V3; to: V3 }, fov: number): void;
  /** Where the camera is and what it turns about, now. */
  eye(): { from: V3; to: V3 };
  /** Where the part itself was seen from last, before this scene took its place. */
  before(): { from: V3; to: V3 };
  /** Where a point of the scene is over the stage, px from its top left corner; null behind the camera. */
  project(at: V3): { x: number; y: number } | null;
  /** How large the stage is, px. */
  size(): { width: number; height: number };
  /** Have the graphics card take in how `object` is drawn, ahead of its first frame, without holding the page for it; `signal` says when `object` is let go of (warm.ts). */
  warm(object: THREE.Object3D, signal: AbortSignal): Promise<void>;
  /** The light of a room, for materials that reflect one (`Scene.environment`): the viewport's, made once. */
  room(): THREE.Texture;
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
  /** Drawn without perspective while it shows, as a drawing is. */
  flat?: true;
  /** Handed the viewport as it shows, already framed, and null as it goes. */
  attach(stage: Stage | null): void;
  /** Called ahead of each frame with the page's clock, ms: what moves in the scene moves here. True asks for the frame after it, so a scene at rest draws nothing. */
  tick?(now: number): boolean;
  /** The person took hold of the view, to turn, pan or zoom it: a camera the scene was moving is theirs from here. */
  turned?(): void;
  /** What a pointer over it meets along `ray`, null as it leaves: whether a click there does anything. */
  over?(ray: THREE.Raycaster | null): boolean;
  /** A click along `ray`, or the second of two. */
  click?(ray: THREE.Raycaster, twice: boolean): void;
  /** What goes over the stage while it shows: its controls, each of which takes the pointer itself; on a phone's editor, above the checks button at the stage's bottom (stage.tsx). */
  overlay: ReactNode;
  /** The view cube shows beside it. */
  cube?: true;
  /** It goes over the editor, from a panel beside it (the Print tab's): out of sight while another tab has the stage, and back with the editor. */
  overEditor?: true;
}

/** The part itself, with `overlay` beside its own controls: the way back to a scene that stood in its place. */
export interface PartOnStage {
  sessionId: string;
  scene?: undefined;
  overlay: ReactNode;
  overEditor?: true;
}

/** What each component that asks has asked for, the last to start asking on top: another scene from one below it stays below. */
const asked = store<ReadonlyArray<{ by: object; shows: StageScene | PartOnStage }>>([]);

/** Show `scene` on its document's stage for as long as the component that asks is drawn with it; null shows what is under it, the part at the bottom. */
export function useShowOnStage(scene: StageScene | PartOnStage | null): void {
  const by = useRef({}).current;
  useEffect(() => {
    const now = asked.get();
    const there = now.some((a) => a.by === by);
    if (!scene) return there ? asked.set(now.filter((a) => a.by !== by)) : undefined;
    // In the last one's place, or the part would show between the two.
    asked.set(there ? now.map((a) => (a.by === by ? { by, shows: scene } : a)) : [...now, { by, shows: scene }]);
  }, [scene]);
  useEffect(() => () => asked.set(asked.get().filter((a) => a.by !== by)), []);
}

/** What is asked to be shown for `sessionId`, in the editor or in another tab, or null to draw the part. */
export function useOnStage(sessionId: string | null, editing: boolean): StageScene | PartOnStage | null {
  return useStore(asked, (all) => all.filter((a) => a.shows.sessionId === sessionId && (editing || !a.shows.overEditor)).at(-1)?.shows ?? null);
}

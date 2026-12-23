import { useEffect, useRef } from "react";
import type { FaceNote } from "../../cad/pointed";
import type { FaceHandle } from "../../cad/shared";
import { store, useStore } from "@platform/ui/store.ts";

/**
 * What passes between the stage and the Parameters tab of a face picked: the
 * stage tells which faces are (`useTellPicked`), the tab shows what they are
 * made by (workbench/PickedFace.tsx) and hands back what drags them
 * (`useTellGrips`), on the one queue every edit of the panel goes on, which
 * the stage draws over the part (Handles.tsx).
 */

export interface Picked {
  sessionId: string;
  /** Counts the person's picks: a face carried on to the next build is the same pick. */
  n: number;
  /** The build its faces are of. */
  build: string;
  faces: FaceNote[];
}

/** What drags a face: a handle measured on the part, and the control it turns. */
export interface Grip {
  key: string;
  body: number;
  handle: FaceHandle;
  label: string;
  unit?: string;
  /** The control's value now, which the drag in hand is ahead of the build by. */
  value: number;
  step: number;
  /** The range the program declares, or a size's least. */
  min?: number;
  max?: number;
  /** Why the program refused the last value. */
  limit?: string;
  turn: (value: number) => void;
  commit: () => void;
  cancel: () => void;
}

const picked = store<Picked | null>(null);
const grips = store<{ sessionId: string; grips: readonly Grip[] } | null>(null);
const NONE: readonly Grip[] = [];

/** Tell what is picked on the stage, until it is not. */
export function useTellPicked(now: Picked | null): void {
  useEffect(() => {
    picked.set(now);
    return () => {
      if (picked.get() === now) picked.set(null);
    };
  }, [now]);
}

/** What is picked on this document's stage. */
export const usePicked = (sessionId: string): Picked | null => useStore(picked, (p) => (p?.sessionId === sessionId ? p : null));

/** Hand the stage what drags the face picked: told again only as what it draws changes, its controls always the latest. */
export function useTellGrips(sessionId: string, now: readonly Grip[]): void {
  const latest = useRef(now);
  latest.current = now;
  const drawn = JSON.stringify(now);
  useEffect(() => {
    const control = (key: string) => latest.current.find((g) => g.key === key);
    grips.set({
      sessionId,
      grips: latest.current.map((g) => ({ ...g, turn: (v) => control(g.key)?.turn(v), commit: () => control(g.key)?.commit(), cancel: () => control(g.key)?.cancel() })),
    });
  }, [sessionId, drawn]);
  useEffect(() => () => grips.set(null), []);
}

/** What drags the face picked on this document's stage. */
export const useGrips = (sessionId: string): readonly Grip[] => useStore(grips, (g) => (g?.sessionId === sessionId ? g.grips : NONE));

/** The value a grip gives dragged `mm` along its way from where it was `from`: on its control's step, and inside its range. */
export function draggedTo({ handle, step, min, max }: Pick<Grip, "handle" | "step" | "min" | "max">, from: number, mm: number): number {
  const least = min ?? 0;
  const on = least + Math.round((from + mm / handle.rate - least) / step) * step;
  return Number(Math.min(max ?? Infinity, Math.max(min ?? -Infinity, on)).toPrecision(12));
}

/** How far a grip's label keeps from the middle of the grip, and from the stage's edge, px. */
const CLEAR = 18;
const EDGE = 8;

interface Size {
  w: number;
  h: number;
}

/** Where the middle of a grip's label goes: past the grip on the way it is dragged, or, where the stage ends too soon for that, over it or under it. */
export function labelAt(grip: { x: number; y: number }, way: { x: number; y: number }, label: Size, stage: Size): { x: number; y: number } {
  const apart = { x: CLEAR + label.w / 2, y: CLEAR + label.h / 2 };
  const past = Math.min(apart.x / Math.abs(way.x), apart.y / Math.abs(way.y));
  const inside = (at: number, size: number, of: number) => Math.max(EDGE + size / 2, Math.min(at, of - EDGE - size / 2));
  const x = inside(grip.x + way.x * past, label.w, stage.w);
  const y = inside(grip.y + way.y * past, label.h, stage.h);
  if (Math.abs(x - grip.x) >= apart.x - 1e-6 || Math.abs(y - grip.y) >= apart.y - 1e-6) return { x, y };
  const over = grip.y - apart.y;
  return { x, y: over - label.h / 2 >= EDGE ? over : grip.y + apart.y };
}

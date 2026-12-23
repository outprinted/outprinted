import { useEffect, useRef } from "react";
import type { PartEntry } from "../../cad/shared";
import type { ExplodeMap } from "../../cad/pieces";
import { store, useStore } from "@platform/ui/store.ts";

/**
 * Shared hover and focus bus between the Print tab BOM, the viewport Parts Tree,
 * and the 3D scene so hovering or clicking a part in one surface highlights it
 * across all of them without prop-drilling through the workbench shell.
 */

export interface PartRef {
  kind: "printed" | "bought";
  name: string;
  /** The BOM's name for it where that is another (PartEntry.purchase). */
  purchase?: string;
}

const norm = (name: string) => name.trim().toLowerCase().replace(/×/g, "x").replace(/\s+/g, "");

/** Whether two part references identify the same printed or bought part. */
export function samePart(a: PartRef | null | undefined, b: PartRef | null | undefined): boolean {
  return !!a && !!b && a.kind === b.kind && norm(a.name) === norm(b.name);
}

/** Whether a `PartEntry` matches a `PartRef` by kind and normalized name: its own, or the one it is bought under. */
export function matchesPart(entry: PartEntry, ref: PartRef | null | undefined): boolean {
  if (!ref || entry.kind !== ref.kind) return false;
  return [entry.name, entry.purchase, ...entry.solidNames].some((name) => name !== undefined && norm(name) === norm(ref.name));
}

/** Whether the BOM's bought row `name` is of the part: lists it, or the group it is bought in. */
export function boughtAs(name: string, ref: PartRef | null): boolean {
  return samePart(ref && { kind: ref.kind, name: ref.purchase ?? ref.name }, { kind: "bought", name });
}

/** Resolve a set of `PartEntry` items to body indices for either rest/hardware views or an exploded mesh. */
export function bodyIndicesFor(entries: readonly PartEntry[], explode?: ExplodeMap | null): Set<number> {
  const out = new Set<number>();
  if (!entries.length) return out;
  if (!explode) {
    for (const e of entries) for (const b of e.bodies) out.add(b);
    return out;
  }
  const wanted = new Set<string>();
  for (const e of entries) {
    wanted.add(norm(e.name));
    for (const s of e.solidNames) wanted.add(norm(s));
  }
  explode.names.forEach((name, idx) => {
    if (wanted.has(norm(name))) out.add(idx);
  });
  return out;
}

const hovered = store<ReadonlyMap<string, PartRef>>(new Map());
const focusListeners = new Set<(sessionId: string, ref: PartRef) => void>();

/** Publish the currently hovered part for a document (null clears it). */
export function setHoveredPart(sessionId: string | null, ref: PartRef | null): void {
  if (!sessionId) return;
  const cur = hovered.get().get(sessionId) ?? null;
  if ((!cur && !ref) || samePart(cur, ref)) return;
  const next = new Map(hovered.get());
  if (ref) next.set(sessionId, ref);
  else next.delete(sessionId);
  hovered.set(next);
}

/** Subscribe to the currently hovered part for `sessionId`. */
export function useHoveredPart(sessionId: string | null): PartRef | null {
  return useStore(hovered, (by) => (sessionId ? (by.get(sessionId) ?? null) : null));
}

/** Ask the viewport of `sessionId` to focus and ring `ref` in 3D. */
export function focusPart(sessionId: string | null, ref: PartRef): void {
  if (!sessionId) return;
  for (const tell of focusListeners) tell(sessionId, ref);
}

/** Run `then` whenever any surface asks to focus a part in `sessionId`. */
export function useFocusPartAsked(sessionId: string | null, then: (ref: PartRef) => void): void {
  const latest = useRef(then);
  latest.current = then;
  useEffect(() => {
    if (!sessionId) return;
    const tell = (of: string, ref: PartRef) => of === sessionId && latest.current(ref);
    focusListeners.add(tell);
    return () => void focusListeners.delete(tell);
  }, [sessionId]);
}

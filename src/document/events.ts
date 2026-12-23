import { perProcess } from "@platform/shared/process.ts";
import type { DocState } from "../shared/types";
import { driver } from "./driver";
import { building, type Change, type Session, sessions } from "./state";

/**
 * Document change and status event bus backing `/api/session/<id>/events`
 * (`src/document/listen.ts`) and document list status badges (`stateOf`).
 */

const listeners = perProcess("listeners", () => new Map<string, Set<(change: Change) => void>>());
const moved = perProcess("states", () => new Set<(id: string) => void>());

export function onChange(id: string, fn: (change: Change) => void): () => void {
  let set = listeners.get(id);
  if (!set) listeners.set(id, (set = new Set()));
  set.add(fn);
  return () => {
    set.delete(fn);
    if (set.size === 0) listeners.delete(id);
  };
}

export function onStateMoved(fn: (id: string) => void): () => void {
  moved.add(fn);
  return () => void moved.delete(fn);
}

function stateMoved(id: string) {
  for (const fn of moved) {
    try {
      fn(id);
    } catch {
      // A listener's failure is its own.
    }
  }
}

/** Mark `s` as actively building while `work` runs, notifying state listeners on entry and exit. */
export async function whileBuilding<T>(s: Session, work: () => Promise<T>): Promise<T> {
  building.set(s.id, (building.get(s.id) ?? 0) + 1);
  stateMoved(s.id);
  try {
    return await work();
  } finally {
    const left = (building.get(s.id) ?? 1) - 1;
    if (left) building.set(s.id, left);
    else building.delete(s.id);
    stateMoved(s.id);
  }
}

/** Current status badge for document `id`: active turn, active build, or failed last build. */
export function stateOf(id: string, written?: { failed?: boolean }): DocState | undefined {
  if (driver().held(id)) return "turn";
  if (building.has(id)) return "building";
  const s = sessions.get(id);
  const failed = s ? (s.report ? !s.report.ok : s.failed) : written?.failed;
  return failed ? "failed" : undefined;
}

export const changeLine = ({ rev, running }: Change): string => JSON.stringify({ rev, running });

const changeOf = (s: Session): Change => ({ rev: s.rev, running: driver().holder(s)?.work ?? null });

export const eventOf = (s: Session): string => changeLine(changeOf(s));

function tell(id: string, change: Change) {
  stateMoved(id);
  for (const fn of listeners.get(id) ?? []) {
    try {
      fn(change);
    } catch {
      // A listener's failure is its own.
    }
  }
}

/** Bump `s.rev` monotonically (`>= Date.now()`) and notify document listeners. */
export function announce(s: Session) {
  s.rev = Math.max(s.rev + 1, Date.now());
  tell(s.id, changeOf(s));
}

/** Notify open pages that document `id` has been removed (`routes/api/-remove.ts`). */
export function announceRemoved(id: string): void {
  tell(id, { rev: 0, running: null });
}

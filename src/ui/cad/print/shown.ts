import { store, useStore } from "@platform/ui/store.ts";
import { brand } from "../../../shared/built";

/**
 * What the Print tab shows, held for the page rather than the tab, so it
 * stays while another tab shows and a command or a click on the stage sets
 * it too: which of its views, kept for this browser, and of each document
 * the plate and the piece chosen and what the stage shows of them.
 */

/** Slice: the plates, what they print with, and the settings. Parts: what is bought and printed. Steps: what is done, in order. */
const PRINT_VIEWS = ["slice", "parts", "steps"] as const;
export type PrintView = (typeof PRINT_VIEWS)[number];

const VIEW = `${brand().id}.printView`;

function remembered(): PrintView {
  try {
    return PRINT_VIEWS.find((v) => v === localStorage.getItem(VIEW)) ?? "slice";
  } catch {
    // Storage blocked, or no browser: the first.
    return "slice";
  }
}

const view = store<PrintView>(remembered(), "slice");

export const usePrintView = (): PrintView => useStore(view);

/** Show one of the tab's views, as this browser keeps it. */
export function showPrintView(to: PrintView): void {
  try {
    localStorage.setItem(VIEW, to);
  } catch {
    // Not remembered; still shown.
  }
  view.set(to);
}

export interface Chosen {
  /** The plate, from 0. */
  plate: number;
  /** The piece, by its slug (cad/print/settings.ts pieceSlug). */
  piece?: string;
  /** What the process settings are set of: the whole print, or the piece chosen. */
  scope: "print" | "piece";
  /** On the stage: the plates as they go to the slicer, the chosen plate's layers as they come back, or the part as it is built. */
  stage: "plates" | "layers" | "model";
  /** Open over the Slice view's foot: the checks, or what sending the plate to the printer asks. */
  drawer?: "checks" | "send" | null;
}

const FIRST: Chosen = { plate: 0, scope: "print", stage: "plates" };

const chosen = store<ReadonlyMap<string, Chosen>>(new Map());

export const useChosen = (sessionId: string): Chosen => useStore(chosen, (by) => by.get(sessionId) ?? FIRST);

export function choose(sessionId: string, change: Partial<Chosen>): void {
  chosen.set(new Map(chosen.get()).set(sessionId, { ...(chosen.get().get(sessionId) ?? FIRST), ...change }));
}

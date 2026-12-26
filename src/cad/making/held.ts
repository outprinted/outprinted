import type { ToolKind } from "./types";

/** A tool held straight out from what it turns: how thick its shaft is and how far that goes, then its handle and where that ends, mm from the face it is on. */
export interface Straight {
  shaft: number;
  long: number;
  grip: number;
  end: number;
  /** A socket: how far it comes down round what it turns, and a bolt's end goes up into it. */
  over?: number;
}

/** The tools held so, by the size they are called by: what the planner looks for room for (shape.ts), and the scene draws (ui/cad/making/tools.ts). */
export const STRAIGHT_TOOLS = {
  "hex-key": (size: number): Straight => ({ shaft: Math.max(0.8, (0.92 * size) / Math.sqrt(3)), long: 46 + 4 * size, grip: 5.4 + 0.5 * size, end: 118 + 4 * size }),
  screwdriver: (size: number): Straight => ({ shaft: Math.min(4, Math.max(1.6, 0.62 * size)), long: 58 + 3 * size, grip: Math.max(10, 9 + 0.6 * size), end: 136 + 3 * size }),
  "nut-driver": (size: number): Straight => ({ shaft: 0.6 * size + 1.1, long: 62 + 2 * size, grip: Math.max(10.5, 8 + 0.7 * size), end: 142 + 2 * size, over: 0.4 * size }),
} satisfies Partial<Record<ToolKind, (size: number) => Straight>>;

/** The size a tool is drawn at where nothing says it: an M3 screw's, and an M3 nut's. */
export const usualSize = (kind: ToolKind): number => (kind === "wrench" || kind === "nut-driver" ? 5.5 : 3);

export const isStraight = (kind: ToolKind): kind is keyof typeof STRAIGHT_TOOLS => kind in STRAIGHT_TOOLS;

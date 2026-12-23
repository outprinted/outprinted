import type { PanelEdit } from "./types";

/**
 * A number written out in the program's text, such as the `3` of
 * `fillet(edges, 3)`: where it stands (`NumberAt`), so it can be read and set
 * as the program around it changes. No name finds it as a parameter's does,
 * so it is found by its line's text with every number on it left out: that
 * stays the same as the number is turned, and an edit above only moves the
 * line. Shared by the page, which shows its value, and the server, which
 * writes it (engine/params/panel.ts).
 */
export interface NumberAt {
  /** Its line when it was found, 1-based. */
  line: number;
  /** That line with each number on it written `#`. */
  shape: string;
  /** Which of the line's numbers it is, from 0. */
  index: number;
}

/** A number of the text and the sign that is its own: the minus of `(-3)` or `* -3`, and not of `x - 3`. */
const NUMBER = /(?:(?<=(?:^|[([{,=:+\-*/%<>])\s*)-)?(?<![\w.])(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][-+]?\d+)?(?!\w)/g;

const found = (line: string) => [...line.matchAll(NUMBER)].map((m) => ({ start: m.index, end: m.index + m[0].length }));

const shapeOf = (line: string): string => line.replace(NUMBER, "#");

/** The text of each line and where it starts. */
function* linesOf(code: string): Generator<{ text: string; at: number; line: number }> {
  let at = 0;
  let line = 1;
  for (const text of code.split("\n")) {
    yield { text: text.replace(/\r$/, ""), at, line: line++ };
    at += text.length + 1;
  }
}

/** Where the number from `start` to `end` of the program stands; null where that is no number as the program writes one. */
export function placeOf(code: string, start: number, end: number): NumberAt | null {
  for (const { text, at, line } of linesOf(code)) {
    if (start < at || start > at + text.length) continue;
    const index = found(text).findIndex((n) => at + n.start === start && at + n.end === end);
    return index < 0 ? null : { line, shape: shapeOf(text), index };
  }
  return null;
}

/** The number standing there now, on the nearest line that reads the same; null where the program no longer has that line. */
export function numberAt(code: string, place: NumberAt): { start: number; end: number; value: number; line: number } | null {
  const same = [...linesOf(code)].filter((l) => shapeOf(l.text) === place.shape);
  const near = same.sort((a, b) => Math.abs(a.line - place.line) - Math.abs(b.line - place.line)).at(0);
  const n = near && found(near.text)[place.index];
  if (!n) return null;
  return { start: near.at + n.start, end: near.at + n.end, value: Number(near.text.slice(n.start, n.end).replaceAll("_", "")), line: near.line };
}

/** One name for the place, the same as its number is turned. */
export const placeKey = (p: NumberAt): string => `${p.line}:${p.index}:${p.shape}`;

/** The control an edit gives one value, by its name (PanelParam `name`); none where it does anything else. */
export const turnedBy = (e: PanelEdit): string | undefined => (e.op === "set" ? e.name : e.op === "number" ? placeKey(e.at) : undefined);

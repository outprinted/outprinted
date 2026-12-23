import { fmt, plural } from "@platform/shared/fmt.ts";
import { printTime } from "./shared";

/**
 * A box of the part, mm, from its lowest corner to its highest, in the
 * coordinates it is laid out to print in (those of `pauses`, settings.ts;
 * the program's own where it sets no `printed()` pose): what a test print is
 * of (testprint.ts), kept on its document (store.ts) until another is named.
 */
export interface Region {
  min: [number, number, number];
  max: [number, number, number];
}

const corner = (x: unknown): x is [number, number, number] => Array.isArray(x) && x.length === 3 && x.every((v) => typeof v === "number" && Number.isFinite(v));

/** A region as a document keeps it, or undefined for anything else: one with a side of no length among it. */
export function readRegion(written: unknown): Region | undefined {
  const r = written as Partial<Region> | null;
  return r && corner(r.min) && corner(r.max) && r.min.every((v, k) => v < r.max![k]) ? { min: r.min, max: r.max } : undefined;
}

/** A region as the Print tab and test_print say it: "x 10 to 40, y 0 to 30, z 0 to 8 mm". */
export const regionWords = ({ min, max }: Region): string => `${["x", "y", "z"].map((a, k) => `${a} ${fmt(min[k], 1)} to ${fmt(max[k], 1)}`).join(", ")} mm`;

/** A test print as the Print tab shows it (testprint.ts): its box, its pieces, its plate pictured, how many times it pauses, and its time and grams as sliced, or why it is not. */
export interface TestPrint {
  region: Region;
  /** The box in words (`regionWords`). */
  box: string;
  pieces: string[];
  picture: string | null;
  pauses: number;
  /** The bought parts nothing pauses for (file.ts PrintPlan `loose`): how many lie in a piece of it, to go in once it is printed, and how many lie outside every piece it holds; none where there are none. */
  bought?: { after: number; outside: number };
  sliced?: { seconds: number; grams: number };
  /** Why it is not sliced, or why it cannot be printed at all. */
  unavailable?: string;
}

/** A test print's bought parts nothing pauses for, as the Print tab and test_print say them: "1 bought part goes in once it is printed, and 3 lie outside the box". */
export function boughtWords({ after, outside }: NonNullable<TestPrint["bought"]>): string {
  const parts = (n: number) => plural(n, "bought part");
  const goes = after ? `${parts(after)} ${after === 1 ? "goes" : "go"} in once it is printed` : null;
  const left = outside ? `${goes ? outside : parts(outside)} ${outside === 1 ? "lies" : "lie"} outside the box` : null;
  return [goes, left].filter(Boolean).join(", and ");
}

/** How long a print is, seconds, past which the Print tab offers a test of its fit first. */
const TEST_OFFER = 3600;

/** Whether the Print tab offers a test print first: for a part with a fit to test (measure's routes.ts `fitted`) whose print, as sliced, runs past an hour. */
export const offersTest = (seconds: number, fitted: boolean): boolean => fitted && seconds > TEST_OFFER;

/** The request the Print tab's offer sends: a test print of the fit before a print of `seconds`. */
export const testRequest = (seconds: number): string =>
  `This part takes ${printTime(seconds)} to print. Before that, I want a short test print of the fit: name the smallest box around where it fits with test_print, so I print just that slice of the real part and say whether it fit.`;

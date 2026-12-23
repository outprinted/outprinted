import { describe, expect, it } from "vitest";
import { clashes, fitNotes, fitTold, pressedIn } from "./fits";
import type { FitMapStats, FitPair } from "./shared";

const pair = (printed: string, bought: string, gap: number, more: Partial<FitPair> = {}): FitPair => ({ printed, bought, gap, at: [1, 2, 3], ...more });
const stats = (...pairs: FitPair[]): FitMapStats => ({ pairs, interferingAreaMm2: 1, touchingAreaMm2: 2, closeFitAreaMm2: 3, clearAreaMm2: 4 });

describe("the fit map's words", () => {
  it("says each piece and bought part by name once, by the tightest of those of one name, past six how many more", () => {
    const screws = [0.3, 0.2, 0.4].map((gap) => pair("board", "M3 screw", gap));
    const notes = fitNotes(stats(...screws, pair("lid", "LED ring", -0.92), pair("case", "magnet", -2, { buried: true })), "fit map against bought hardware");
    expect(notes).toEqual([
      "fit map against bought hardware, each two within 0.5 mm at their tightest:",
      "magnet lies wholly inside case at (1, 2, 3), 2 mm under its surface, with no room made for it",
      "lid is 0.92 mm inside LED ring at (1, 2, 3)",
      "board is 0.2 mm from M3 screw at (1, 2, 3), the tightest of 3 by those names",
      "surface area by gap: 1 mm² interfering (red, < -0.02 mm) · 2 mm² touching (amber, -0.02..0.05 mm) · 3 mm² close fit (green, 0.05..0.5 mm) · 4 mm² clear (blue, > 0.5 mm)",
    ]);
    const many = fitNotes(stats(...Array.from({ length: 8 }, (_, i) => pair(`piece ${i}`, "nut", i / 20))), "fit map");
    expect(many.slice(-3)).toEqual(["piece 5 is 0.25 mm from nut at (1, 2, 3)", "… and 2 more, none tighter", expect.stringMatching(/^surface area by gap/)]);
    expect(many[1]).toBe("piece 0 touches nut at (1, 2, 3)");
  });

  it("names the nearest two where none is within reach", () => {
    expect(fitTold(stats(pair("lid", "screw", 5)))).toEqual({ told: [{ ...pair("lid", "screw", 5), alike: 1 }], far: true });
    expect(fitNotes(stats(pair("lid", "screw", 5)), "fit map of lid")[0]).toBe("fit map of lid: nothing within 0.5 mm; the nearest, lid is 5 mm from screw at (1, 2, 3)");
  });

  it("holds a press fit the program marks no fault, and says it is one", () => {
    const marked = pressedIn(stats(pair("plate", "insert", -0.3), pair("plate", "screw", -0.3)), new Set(["insert"]));
    expect(marked.pairs.map(clashes)).toEqual([false, true]);
    expect(fitNotes(marked, "fit map")[1]).toBe("plate is 0.3 mm inside insert at (1, 2, 3), a press fit as marked");
  });
});

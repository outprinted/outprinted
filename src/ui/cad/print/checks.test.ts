import { describe, expect, it } from "vitest";
import type { SlicesSaid } from "../../../cad/print/bill";
import type { PrintPlan } from "../../../cad/print/file";
import type { Slices } from "../../../cad/print/sliced";
import { checksOf, worstOf } from "./checks";

/** A plan of `plates`, each of the pieces named, the first two of them set on their own. */
function planOf(plates: Array<Partial<PrintPlan["plates"][number]>>, more: Partial<PrintPlan> = {}): PrintPlan {
  return {
    printer: "Bambu Lab A1 0.4 nozzle",
    asked: {},
    filaments: [],
    pieces: [
      { key: "arm", name: "Arm", names: ["Arm"], asked: {}, plates: [0] },
      { key: "pin", name: "Pin", names: ["Pin"], asked: {}, plates: [1] },
    ],
    plates: plates.map((p) => ({ pieces: [], pauses: [], picture: null, support: [], turns: [], tips: [], ...p })),
    loose: [],
    unpaused: [],
    oversize: [],
    ...more,
  };
}

const sliced = (plates: Slices["plates"], said: Partial<SlicesSaid> = {}): SlicesSaid => ({
  slicing: { slicer: "OrcaSlicer 2.4.2", printer: "Bambu Lab A1 0.4 nozzle", process: "0.20mm Standard @BBL A1", filaments: [], bed: "Textured PEI Plate", layers: { height: 0.2, first: 0.2 }, projectFilaments: [], plates },
  short: [],
  hurried: [],
  ...said,
});

const plate = { key: "k", seconds: 600, grams: [5], swaps: 0, flushed: 0, tower: 0, hurried: [], toolpaths: { layers: 10, points: 100, top: 2 } };

describe("a plate's checks", () => {
  it("say what fails first, then what to look at, and what passes, of the plate asked of alone", () => {
    const plan = planOf([{ tips: [{ said: "arm tips over as it prints", piece: "arm", falls: true }], support: [{ said: "The slicer will want supports for Arm", piece: "arm" }] }, { turns: ["pin prints with less support turned"] }]);
    const first = checksOf(null, plan, undefined, 0);
    expect(first.map((c) => [c.state, c.words])).toEqual([
      ["failed", "Arm tips over as it prints"],
      ["warns", "The slicer will want supports for Arm"],
      ["passed", "Fits the plate"],
    ]);
    expect(worstOf(first)).toBe("failed");
    const second = checksOf(null, plan, undefined, 1);
    expect(second.map((c) => [c.state, c.words])).toEqual([
      ["hint", "Pin prints with less support turned"],
      ["passed", "Fits the plate"],
      ["passed", "Nothing hangs without support"],
    ]);
    expect(worstOf(second)).toBeUndefined();
  });

  it("come with the setting that answers them: on the piece, or the whole print where it is the only one", () => {
    const tips = [{ said: "pin may tip over as it prints", piece: "pin" }];
    expect(checksOf(null, planOf([{}, { tips }]), undefined, 1)[0]?.fix).toEqual({ label: "Add a brim", change: { pieces: { pin: { changed: { brim_type: "outer_only" } } } } });
    const alone = planOf([{ support: [{ said: "The slicer will want supports for Arm", piece: "arm" }] }], { pieces: [{ key: "arm", name: "Arm", names: ["Arm"], asked: {}, plates: [0] }] });
    expect(checksOf(null, alone, undefined, 0)[0]?.fix).toEqual({ label: "Turn on supports", change: { changed: { enable_support: "1" } } });
    // A printer given by its bed alone is not sliced here: nothing set here reaches it.
    expect(checksOf(null, { ...alone, own: true }, undefined, 0)[0]?.fix).toBeUndefined();
  });

  it("say the slicer's refusal of the plate, and what it said of one it sliced, but a piece too large once", () => {
    const plan = planOf([{}, {}]);
    const said = sliced([{ refused: "Engineering Plate does not support filament 1" }, { sliced: { ...plate, warning: "it may not stick" } }], { short: [{ at: 1, said: "the pin prints shorter than drawn" }] });
    expect(checksOf(null, plan, said, 0)[0]).toMatchObject({ state: "failed", words: "The slicer refuses plate 1: Engineering Plate does not support filament 1" });
    expect(checksOf(null, plan, said, 1).filter((c) => c.state === "warns").map((c) => c.words)).toEqual(["The pin prints shorter than drawn", "The slicer warns: it may not stick"]);
    const large = planOf([{}], { oversize: ["Beam, 420 × 40 × 10 mm, is larger than the Bambu Lab A1 prints"] });
    expect(checksOf(null, large, sliced([{ refused: "a piece is larger" }]), 0).filter((c) => c.state === "failed").map((c) => c.words)).toEqual(["Beam, 420 × 40 × 10 mm, is larger than the Bambu Lab A1 prints"]);
  });

  it("say what the build found of the part on every plate, which a plate's card leaves out", () => {
    const report = { diagnostics: [{ code: "thin-wall", category: "geometry", severity: "warning", message: "a wall of 0.6 mm", at: [1, 2, 3] }, { code: "narrow-wall", category: "geometry", severity: "info", message: "a tapering edge" }, { code: "other", category: "geometry", severity: "error", message: "not about printing" }], printability: { manifold: true, minWall: 0.6 } };
    const checks = checksOf(report, planOf([{}]), undefined, 0);
    expect(checks.filter((c) => c.part).map((c) => [c.state, c.words, c.at?.name])).toEqual([
      ["warns", "A wall of 0.6 mm", "thinnest wall"],
      ["hint", "A tapering edge", undefined],
      ["passed", "Watertight", undefined],
    ]);
    expect(worstOf(checks)).toBeUndefined();
    expect(checksOf({ printability: { manifold: true, minWall: 1.234 } }, planOf([{}]), undefined, 0).map((c) => c.words)).toContain("Walls at least 1.2 mm");
    // Where the plan measured the walls in other layers, it is what those find, and what the report alone says of the whole.
    const wall = { code: "thin-wall", category: "printing" as const, severity: "warning" as const, message: "thinner than one 0.28 mm layer" };
    const laid = { diagnostics: [...report.diagnostics, { code: "letters-on-bed", category: "printing", severity: "warning", message: "it stands on its letters" }], printability: report.printability };
    const said = (faults: PrintPlan["faults"]) => checksOf(laid, planOf([{}], { faults }), undefined, 0).filter((c) => c.part && c.state !== "passed").map((c) => c.words);
    expect(said([{ name: "", manifold: true, minWall: 0.25, diagnostics: [wall], plates: [0] }])).toEqual(["It stands on its letters", "Thinner than one 0.28 mm layer"]);
    expect(said([])).toEqual(["It stands on its letters"]);
  });
});

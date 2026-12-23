import { describe, expect, it } from "vitest";
import { recordedSheets, withSheet } from "./sheet";
import { fitRequest, fitsOnFile, resolvedSizes, sizeRow, sizesOnFile, unconfirmed, unconfirmedLine, withCorrection, withFit } from "./sizes";
import type { Sheet, SheetStep } from "./types";

/** The sizes measurements.json puts on file, which of them the person doubts, and what a print answered of them since. */
const RIM: SheetStep = { id: "rim-depth", kind: "number", title: "Across the rim", how: "Close the big jaws across the rim.", tool: "outside" };
const HOOK: SheetStep = { id: "hook-width", kind: "number", title: "Hook width", how: "Across the hook.", tool: "inside" };
const TOP: SheetStep = { id: "top", kind: "photo", title: "From above", how: "Inside up." };

const sheet = (n: number, steps: SheetStep[], answers: Sheet["answers"]): Sheet => ({ n, title: `Sheet ${n}`, steps, answers, at: 0, door: "mcp", done: Date.UTC(2026, 11, n) });
const file = (...sheets: Sheet[]) => sheets.reduce<string | undefined>((text, x) => withSheet(text, x).text, undefined);

describe("the sizes on file", () => {
  it("takes each size's latest reading, a size measured again on a later sheet its new one, and a note alone keeping the reading before it", () => {
    const text = file(
      sheet(1, [RIM, HOOK, TOP], { "rim-depth": { at: 1, values: [136.62], unsure: true }, "hook-width": { at: 1, values: [12.1] }, top: { at: 1, photo: true } }),
      sheet(2, [RIM, HOOK], { "rim-depth": { at: 1, values: [136.4] }, "hook-width": { at: 1, note: "could not reach it" } }),
    );
    expect(sizesOnFile(text)).toEqual([
      { step: "rim-depth", sheet: 2, title: "Across the rim", values: [136.4], unit: "mm", tool: "outside" },
      { step: "hook-width", sheet: 1, title: "Hook width", values: [12.1], unit: "mm", tool: "inside" },
    ]);
    expect(sizesOnFile(undefined)).toEqual([]);
  });

  it("keeps a size the person marked not sure in doubt until a print of it fits, and brings it back when it is measured not sure again", () => {
    const one = file(sheet(1, [RIM, HOOK], { "rim-depth": { at: 1, values: [136.62], unsure: true }, "hook-width": { at: 1, values: [12.1] } }));
    expect(unconfirmed(one).map((x) => x.step)).toEqual(["rim-depth"]);

    // Too tight confirms nothing; It fits, for the version printed, confirms what was in doubt then.
    const tight = withFit(one, "tight", 3, new Date(Date.UTC(2026, 11, 5)));
    expect(unconfirmed(tight).map((x) => x.step)).toEqual(["rim-depth"]);
    const fits = withFit(tight, "fits", 4, new Date(Date.UTC(2026, 11, 6)));
    expect(unconfirmed(fits)).toEqual([]);
    expect(fitsOnFile(fits)).toEqual([
      { answer: "tight", at: "2026-12-05T00:00:00.000Z", version: 3, sizes: [{ step: "rim-depth", sheet: 1 }] },
      { answer: "fits", at: "2026-12-06T00:00:00.000Z", version: 4, sizes: [{ step: "rim-depth", sheet: 1 }] },
    ]);

    // A later sheet keeps the answers, and a new "not sure" reading of the size is in doubt again.
    const again = withSheet(fits, sheet(2, [RIM], { "rim-depth": { at: 1, values: [136.5], unsure: true } })).text;
    expect(fitsOnFile(again)).toHaveLength(2);
    expect(unconfirmed(again).map((x) => [x.step, x.sheet])).toEqual([["rim-depth", 2]]);
  });

  it("is not merged into a measurements.json the sheets did not write", () => {
    expect(withFit('{"phone": 71.5}', "fits", 1)).toBeUndefined();
    expect(fitsOnFile('{"sheets": [], "fits": [{"answer": "maybe"}]}')).toEqual([]);
  });

  it("tells the agent what is in doubt, and what to change when the print is too loose or too tight", () => {
    const text = file(sheet(2, [RIM, HOOK], { "rim-depth": { at: 1, values: [136.6, 136.62], unsure: true }, "hook-width": { at: 1, values: [12.1] } }));
    expect(unconfirmedLine(unconfirmed(text))).toBe(
      "not confirmed by a print: rim-depth (Across the rim): 136.6, 136.62 mm, with the caliper's outside jaws, sheet 2, marked not sure — the person doubts it: do not present the part as finished; offer a short test print of that fit first (test_print, a box around it), and the person answers Did it fit? on the Print tab",
    );
    expect(unconfirmedLine([])).toBeUndefined();
    expect(fitRequest("tight", 7, text).split("\n")).toEqual([
      "I printed version 7 of this part, and it is too tight.",
      "The sizes in doubt, which no print has confirmed:",
      "- rim-depth (Across the rim): 136.6, 136.62 mm, with the caliper's outside jaws, sheet 2, marked not sure",
      "Make it looser by changing one number: the gap the program keeps for this fit, where it keeps one as its own parameter, else the size most likely read wrong. Say which you changed, from what to what. Where a size may be wrong, ask for it again with measure.",
    ]);
    // With nothing in doubt, every size on file is named.
    const sure = withFit(text, "fits", 7);
    expect(fitRequest("loose", 8, sure).split("\n").slice(1, 4)).toEqual([
      "The sizes it was measured to:",
      "- rim-depth (Across the rim): 136.6, 136.62 mm, with the caliper's outside jaws, sheet 2, marked not sure",
      "- hook-width (Hook width): 12.1 mm, with the caliper's inside jaws, sheet 2",
    ]);
  });
});

describe("a size the person corrects in the Measured panel", () => {
  it("takes the reading typed on the sheet it was read from, in its unit, no longer in doubt, marked corrected; the file else as it was", () => {
    const text = file(
      sheet(1, [RIM, HOOK], { "rim-depth": { at: 1, values: [136.6, 136.64], unsure: true }, "hook-width": { at: 1, values: [12.1] } }),
      sheet(2, [RIM], { "rim-depth": { at: 1, values: [136.5], unsure: true } }),
    );
    const fitted = withFit(text, "tight", 3, new Date(Date.UTC(2026, 11, 5)))!;
    const r = withCorrection(fitted, "rim-depth", "5 3/8 in", new Date(Date.UTC(2026, 11, 9)));
    if ("refused" in r) throw new Error(r.refused);
    expect([r.was.values, r.now]).toEqual([[136.5], { step: "rim-depth", sheet: 2, title: "Across the rim", values: [136.53], unit: "mm", typed: ["5 3/8 in"], tool: "outside", corrected: Date.UTC(2026, 11, 9) }]);
    expect(sizeRow(r.now).how).toBe("Across the rim, with the caliper's outside jaws, sheet 2, corrected by hand");
    expect(unconfirmed(r.text)).toEqual([]);
    // The sheet before keeps its readings, and the answers to Did it fit? stay.
    expect(recordedSheets(r.text)[0].answers["rim-depth"].values).toEqual([136.6, 136.64]);
    expect(fitsOnFile(r.text)).toHaveLength(1);
    expect(JSON.parse(r.text).sheets[1].steps[0]).toMatchObject({ values: [136.53], typed: ["5 3/8 in"], corrected: "2026-12-09T00:00:00.000Z" });
  });

  it("is refused for a size not on file, a reading that is no number, and a file the sheets did not write", () => {
    const text = file(sheet(1, [RIM], { "rim-depth": { at: 1, values: [136.6] } }));
    expect(withCorrection(text, "lid", "4")).toEqual({ refused: "measurements.json has no size lid" });
    expect(withCorrection(text, "rim-depth", "about 5")).toEqual({ refused: '"about 5" does not read as a size in mm' });
    expect(withCorrection('{"phone": 71.5}', "rim-depth", "4")).toEqual({ refused: expect.stringContaining("not one the measuring sheets wrote") });
  });
});

describe("the sizes a part of a project reads", () => {
  it("are the project's, unless the part has its own of that id, which takes the place of the project's", () => {
    const own = sizesOnFile(file(sheet(1, [RIM], { "rim-depth": { at: 1, values: [80] } })));
    const project = sizesOnFile(file(sheet(1, [RIM, HOOK], { "rim-depth": { at: 1, values: [81] }, "hook-width": { at: 1, values: [12] } })));
    expect(resolvedSizes(own, project).map((x) => [x.step, x.values, x.of, x.over?.values])).toEqual([
      ["rim-depth", [80], undefined, [81]],
      ["hook-width", [12], "project", undefined],
    ]);
    expect(resolvedSizes(own)).toEqual(own);
  });
});

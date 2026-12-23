import { describe, expect, it } from "vitest";
import { describeSheet, isAnswered, isOpen, nextSheetNumber, photoPath, readAnswer, readingOf, recordedSheets, sheetMessage, sheetSummary, switchable, withSheet } from "./sheet";
import type { Sheet, SheetStep } from "./types";

/** A sheet as data: what counts as answered, what an answer may hold, and the words and file it is kept in. */
const RIM: SheetStep = { id: "rim-depth", kind: "number", title: "Across the rim", how: "Close the big jaws across the rim.", tool: "outside", readings: 3 };
const TOP: SheetStep = { id: "top", kind: "photo", title: "The bottom from above", how: "Inside up, the phone flat above it." };
const sheet = (answers: Sheet["answers"] = {}, done?: number): Sheet => ({ n: 1, title: "Original bottom", steps: [RIM, TOP], answers, at: 0, door: "mcp", ...(done ? { done } : {}) });

describe("a measuring sheet", () => {
  it("counts a number step answered by a reading, a photo step by its photo, and either by asking to be shown again or by a note alone", () => {
    expect(isAnswered(RIM, undefined)).toBe(false);
    expect(isAnswered(RIM, { at: 1, unsure: true })).toBe(false);
    expect(isAnswered(RIM, { at: 1, values: [136.6] })).toBe(true);
    expect(isAnswered(TOP, { at: 1, values: [] })).toBe(false);
    expect(isAnswered(TOP, { at: 1, photo: true })).toBe(true);
    expect(isAnswered(TOP, { at: 1, again: true })).toBe(true);
    expect(isAnswered(RIM, { at: 1, note: "I don't understand" })).toBe(true);
    expect(isAnswered(TOP, { at: 1, note: "a ruler won't fit there" })).toBe(true);
    expect(sheetSummary(sheet({ top: { at: 1, photo: true } }))).toEqual({ n: 1, title: "Original bottom", steps: 2, answered: 1 });
  });

  it("takes an answer the step can hold, and says why it cannot hold another", () => {
    expect(readAnswer(RIM, { values: [136.6, 136.62], unsure: true, note: " at the ends " }, false)).toMatchObject({ values: [136.6, 136.62], unsure: true, note: "at the ends" });
    expect(readAnswer(RIM, { values: [1, 2, 3, 4] }, false)).toBe("rim-depth asks for 3 readings");
    expect(readAnswer(RIM, { values: ["136"] }, false)).toBe("each reading has to be a number");
    expect(readAnswer(TOP, { values: [1] }, true)).toBe("top asks for a photo, not a number");
    expect(readAnswer(TOP, {}, true)).toMatchObject({ photo: true });
    expect(readAnswer(RIM, { again: "yes" }, false)).toBe("again is true or false");
    expect(readAnswer(RIM, { note: "x".repeat(501) }, false)).toBe("a note is text, 500 characters at most");
  });

  it("reads a reading typed as a decimal, a fraction or in inches, keeping millimeters with what was typed", () => {
    expect(readingOf("5/16", "in", "mm")).toEqual({ value: 7.94, typed: "5/16 in" });
    expect(readingOf("1 5/16", "in", "mm")).toEqual({ value: 33.34, typed: "1 5/16 in" });
    expect(readingOf('5/16"', "mm", "mm")).toEqual({ value: 7.94, typed: "5/16 in" });
    expect(readingOf("136,62", "mm", "mm")).toEqual({ value: 136.62 });
    expect(readingOf("1/2", "mm", "mm")).toEqual({ value: 0.5, typed: "1/2 mm" });
    expect(readingOf("8 mm", "in", "in")).toEqual({ value: 0.315, typed: "8 mm" });
    expect(readingOf("  ", "mm", "mm")).toBeUndefined();
    expect(readingOf("5/0", "in", "mm")).toBeNull();
    expect(readingOf("about 5", "mm", "mm")).toBeNull();
    // A unit other than a length takes no other unit.
    expect(readingOf("12 mm", "g", "g")).toBeNull();
    expect([switchable({}), switchable({ unit: "in" }), switchable({ unit: "g" })]).toEqual([true, true, false]);

    // Kept as millimeters with what was typed, which must read as them, and said to the agent and in measurements.json.
    expect(readAnswer(RIM, { values: [7.94], typed: ["5/16 in"] }, false)).toMatchObject({ values: [7.94], typed: ["5/16 in"] });
    expect(readAnswer(RIM, { values: [7.9], typed: ["5/16 in"] }, false)).toBe("what was typed does not read as the readings");
    expect(readAnswer(RIM, { values: [7.94], typed: ["5/16 in", "1"] }, false)).toBe("typed is what was typed for each reading");
    const answers = { "rim-depth": { at: 1, values: [7.94, 8], typed: ["5/16 in", "8 mm"] }, top: { at: 1, photo: true } };
    expect(describeSheet(sheet(answers))[1]).toBe("- rim-depth (Across the rim): 7.94, 8 mm (typed 5/16 in, 8 mm)");
    const text = withSheet(undefined, sheet(answers, 5)).text;
    expect(JSON.parse(text).sheets[0].steps[0]).toMatchObject({ values: [7.94, 8], typed: ["5/16 in", "8 mm"] });
    expect(recordedSheets(text)[0].answers["rim-depth"]).toEqual({ at: 5, values: [7.94, 8], typed: ["5/16 in", "8 mm"] });
  });

  it("reads back to the agent step by step, with the photo's place in the project once done", () => {
    const answers = { "rim-depth": { at: 1, values: [136.6], unsure: true }, top: { at: 1, photo: true, note: "ruler along the front" } };
    expect(describeSheet(sheet(answers))).toEqual([
      'Measuring sheet 1, "Original bottom": every step answered; waiting for Done.',
      "- rim-depth (Across the rim): 136.6 mm (not sure)",
      '- top (The bottom from above): photo taken; note: "ruler along the front"',
    ]);
    expect(describeSheet(sheet(answers, 5))[2]).toBe(`- top (The bottom from above): photo ${photoPath({ n: 1 }, "top")}; note: "ruler along the front"`);
    expect(describeSheet(sheet())[0]).toContain("0 of 2 steps answered so far");
    // A note in place of the measurement says that nothing was measured.
    expect(describeSheet(sheet({ "rim-depth": { at: 1, note: "I don't understand" }, top: { at: 1, note: "a ruler won't fit there" } })).slice(1)).toEqual([
      '- rim-depth (Across the rim): no reading; note: "I don\'t understand"',
      '- top (The bottom from above): no photo; note: "a ruler won\'t fit there"',
    ]);
  });

  it("comes back to the app's agent as a message with the photos attached, named in their order", () => {
    const done = sheet({ "rim-depth": { at: 1, values: [136.6] }, top: { at: 1, photo: true } }, 5);
    const m = sheetMessage(done, [{ step: "top", body: new Uint8Array([1, 2, 3]) }]);
    expect(m.text.split("\n")).toEqual([
      'Measuring sheet 1, "Original bottom": done, saved in measurements.json.',
      "- rim-depth (Across the rim): 136.6 mm",
      "- top (The bottom from above): photo measurements/1-top.jpg",
      "The photos are attached in this order: top.",
    ]);
    expect(m.files).toEqual(["data:image/jpeg;base64,AQID"]);
  });

  it("goes into measurements.json beside the sheets already there, in place of one of the same number", () => {
    const first = withSheet(undefined, sheet({ "rim-depth": { at: 1, values: [136.6] }, top: { at: 1, photo: true } }, Date.UTC(2026, 8, 27)));
    const kept = JSON.parse(first.text);
    expect(kept.sheets).toHaveLength(1);
    expect(kept.sheets[0]).toMatchObject({ sheet: 1, done: "2026-09-27T00:00:00.000Z" });
    expect(kept.sheets[0].steps[0]).toEqual({ id: "rim-depth", kind: "number", title: "Across the rim", how: "Close the big jaws across the rim.", tool: "outside", unit: "mm", readings: 3, values: [136.6] });
    expect(kept.sheets[0].steps[1]).toMatchObject({ id: "top", photo: "measurements/1-top.jpg" });
    expect(nextSheetNumber(first.text)).toBe(2);
    const second = withSheet(first.text, { ...sheet({}, 1), n: 2 });
    expect(JSON.parse(second.text).sheets.map((x: { sheet: number }) => x.sheet)).toEqual([1, 2]);
    expect(JSON.parse(withSheet(second.text, sheet({}, 1)).text).sheets).toHaveLength(2);
  });

  it("reads back from measurements.json each step as it was asked and the answer it got, done, for its page", () => {
    const at = Date.UTC(2026, 9, 4);
    const steps: SheetStep[] = [
      { ...RIM, hint: "Twice, a little apart.", on: { from: [0, 0, 10], to: [0, 10, 10], view: "top" } },
      { ...TOP, photo: "assets/IMG_1.jpg", marks: [{ at: [0.2, 0.5], to: [0.8, 0.5], label: "1" }] },
    ];
    const answers = { "rim-depth": { at, values: [136.6, 136.7], unsure: true, photo: true }, top: { at, photo: true, note: "ruler along the front" } };
    const [back] = recordedSheets(withSheet(undefined, { ...sheet(answers, at), steps }).text);
    // A number step's unit is written out, mm when it named none.
    expect(back).toEqual({ n: 1, title: "Original bottom", steps: [{ ...steps[0], unit: "mm" }, steps[1]], answers, done: at });
    // A file written before the steps were kept whole: its `photo` is the answer's, and an unreadable date still leaves the sheet done.
    const [old] = recordedSheets(JSON.stringify({ sheets: [{ sheet: 1, title: "Original bottom", done: "?", steps: [{ id: "top", kind: "photo", title: "From above", how: "Inside up.", photo: "measurements/1-top.jpg" }] }] }));
    expect(old.steps).toEqual([{ id: "top", kind: "photo", title: "From above", how: "Inside up." }]);
    expect(old.answers.top).toMatchObject({ photo: true });
    expect(old.done).toBeTruthy();
  });

  it("reads back a measurements.json written by hand as far as it holds what this writes, and the rest not at all", () => {
    const text = JSON.stringify({
      sheets: [
        { sheet: 1, steps: [null, "rim", { kind: "number" }, { id: "rim", title: { en: "Rim" }, values: "136.6", note: ["loose"], readings: "3", tool: "calipers", on: { from: [0, 0], to: [0, 0, 1] }, marks: [{ at: [0.5, 0.5], to: "x" }, { label: "1" }] }] },
        { sheet: 2, title: "Lid", done: "2026-10-04T00:00:00.000Z", steps: [{ id: "lid", kind: "photo", title: "From above", how: "Lid up.", marks: [{ at: [0.2, 0.5], label: "1" }], on_photo: "assets/lid.jpg", again: true }] },
      ],
    });
    const [hand, lid] = recordedSheets(text);
    expect(hand).toMatchObject({ n: 1, title: "Sheet 1", steps: [{ id: "rim", kind: "number", title: "rim", how: "", marks: [{ at: [0.5, 0.5] }] }], answers: { rim: { at: 1 } } });
    expect(Object.keys(hand.steps[0]).sort()).toEqual(["how", "id", "kind", "marks", "title"]);
    expect(lid.steps).toEqual([{ id: "lid", kind: "photo", title: "From above", how: "Lid up.", marks: [{ at: [0.2, 0.5], label: "1" }], photo: "assets/lid.jpg" }]);
    expect(lid.answers.lid).toEqual({ at: Date.UTC(2026, 9, 4), again: true });
    // A sheet numbered as none of this is, such as 1e400, which JSON reads as Infinity: not a file this wrote.
    expect(recordedSheets('{"sheets":[{"sheet":1e400}]}')).toEqual([]);
    expect(nextSheetNumber('{"sheets":[{"sheet":1e400}]}')).toBe(1);
  });

  it("keeps a sheet replaced before Done as it stood, marked replaced, and reads it back read-only, naming the sheet that replaced it", () => {
    const answers = { "rim-depth": { at: 1, values: [136.6] }, top: { at: 1, photo: true } };
    const text = withSheet(undefined, sheet(answers), 2).text;
    const [kept] = JSON.parse(text).sheets;
    expect(kept).toMatchObject({ sheet: 1, replaced_by: 2 });
    expect(kept.done).toBeUndefined();
    expect(Date.parse(kept.replaced)).toBeGreaterThan(0);
    expect(kept.steps[1]).toMatchObject({ id: "top", photo: "measurements/1-top.jpg" });
    const [back] = recordedSheets(text);
    expect(back).toMatchObject({ n: 1, replaced: 2, answers: { "rim-depth": { values: [136.6] }, top: { photo: true } } });
    // Not a form to fill in: shown as it stood.
    expect(back.done).toBeGreaterThan(0);
  });

  it("does not merge into a measurements.json it did not write, but hands it back to be kept", () => {
    const r = withSheet('{"rim": 136}', sheet({}, 1));
    expect(r.kept).toBe('{"rim": 136}');
    expect(JSON.parse(r.text).sheets).toHaveLength(1);
    expect(nextSheetNumber("not json")).toBe(1);
    expect(nextSheetNumber(undefined)).toBe(1);
  });

  it("reports a dismissed sheet as closed in summary, isOpen, and describeSheet", () => {
    const open = sheet();
    const done = sheet({}, 5);
    const dismissed: Sheet = { ...open, dismissed: 9 };
    expect([isOpen(undefined), isOpen(open), isOpen(done), isOpen(dismissed)]).toEqual([false, true, false, false]);
    expect(sheetSummary(dismissed)).toEqual({ n: 1, title: "Original bottom", steps: 2, answered: 0, dismissed: 9 });
    expect(describeSheet(dismissed)).toEqual(['Measuring sheet 1, "Original bottom": dismissed.']);
  });
});

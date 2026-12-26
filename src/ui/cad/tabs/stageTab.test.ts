import { describe, expect, it } from "vitest";
import type { CadView } from "../../../cad/shared";
import { addsWith, stageTabsOf, stillOpen, tabsChanged, tabsWritten } from "./stageTab";

const PRESSURE = '@study("Under pressure", input="Pressure", unit="bar", to=(0, 8))\ndef pressure(bar):\n    return {"stress": bar * 3}\n';
const DRAIN = '@study("Draining", input="Opening", unit="mm", to=(1, 8))\ndef drain(open):\n    return {"minutes": 9 / open}\n';
const STEPS = 'build_step("Press the bearing in")\n';
const view = (code: string, ...studies: string[]) => ({ code, studies: studies.map((name, i) => ({ id: `study_${i + 1}`, name })) }) as unknown as CadView;
/** With Labs on. */
const tabsOf = (v: CadView | null, built: boolean) => stageTabsOf(v, built, true);

describe("stageTabsOf", () => {
  it("is the editor alone until something is built", () => {
    expect(tabsOf(null, false).map((t) => t.id)).toEqual(["editor"]);
    expect(tabsOf(view(STEPS), false).map((t) => t.id)).toEqual(["editor"]);
  });

  it("is the editor, Try it, Stress test, Build it and each study, marked where the program says something of them", () => {
    const tabs = tabsOf(view(STEPS + PRESSURE, "Under pressure"), true);
    expect(tabs.map((t) => [t.id, t.label, !!t.mark])).toEqual([
      ["editor", "Editor", false],
      ["try", "Try it", false],
      ["stress", "Stress test", false],
      ["build", "Build it", true],
      ["study:study_1", "Under pressure", true],
    ]);
  });

  it("has what is beta only with Labs on, in the bar and in its +", () => {
    expect(stageTabsOf(view(STEPS + PRESSURE, "Under pressure"), true, false).map((t) => t.id)).toEqual(["editor", "build", "study:study_1"]);
    expect(addsWith(false).map((a) => a.request)).toEqual(["steps", "study"]);
    expect(addsWith(true).map((a) => a.request)).toEqual(["try", "steps", "study"]);
  });
});

describe("tabsChanged", () => {
  const was = tabsOf(view(STEPS + PRESSURE, "Under pressure"), true);

  it("is what a build changed, and nothing where only the part did", () => {
    expect(tabsChanged(was, tabsOf(view(`show(Box(1, 1, 1))\n${STEPS}${PRESSURE}`, "Under pressure"), true))).toEqual([]);
    expect(tabsChanged(was, tabsOf(view(STEPS + PRESSURE.replace("* 3", "* 4"), "Under pressure"), true)).map((t) => t.label)).toEqual(["Under pressure"]);
  });

  it("tells a new study from the one whose place in the program it took", () => {
    const now = tabsOf(view(STEPS + DRAIN + PRESSURE, "Draining", "Under pressure"), true);
    expect(tabsChanged(was, now).map((t) => [t.id, t.label])).toEqual([["study:study_1", "Draining"]]);
  });
});

describe("stillOpen", () => {
  const [was] = tabsOf(view(PRESSURE, "Under pressure"), true).slice(-1);

  it("stays on a study that another took the place of", () => {
    const now = tabsOf(view(DRAIN + PRESSURE, "Draining", "Under pressure"), true);
    expect(stillOpen("study:study_1", was!, now)?.id).toBe("study:study_2");
    // Once the address names it by its new place, that is the one.
    expect(stillOpen("study:study_2", now.at(-1)!, now)?.id).toBe("study:study_2");
    expect(stillOpen("study:study_1", null, now)?.id).toBe("study:study_1");
  });

  it("stays on one given another name, and is none that is gone", () => {
    expect(stillOpen("study:study_1", was!, tabsOf(view(PRESSURE, "Pressure at last"), true))?.label).toBe("Pressure at last");
    expect(stillOpen("study:study_1", was!, tabsOf(view(STEPS), true))).toBeUndefined();
  });
});

describe("tabsWritten", () => {
  const code = STEPS + PRESSURE;
  const tabs = tabsOf(view(code, "Under pressure"), true);
  const written = (text: string) => tabsWritten(text, tabs, code).map((t) => t.id);

  it("is the tabs an edit writes something new for, a study to come by its name", () => {
    expect(written('build_step("Close the lid")')).toEqual(["build"]);
    expect(written(DRAIN)).toEqual(["study:Draining"]);
    expect(written(PRESSURE.replace("* 3", "* 4"))).toEqual(["study:study_1"]);
  });

  it("is not those a file written whole only says again", () => {
    expect(written(code + DRAIN)).toEqual(["study:Draining"]);
    expect(written(code)).toEqual([]);
    expect(written("")).toEqual([]);
  });
});

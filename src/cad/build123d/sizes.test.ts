import { describe, expect, it } from "vitest";
import { cannotRender } from "../../engine/build/runner";
import { panelOf } from "../../engine/params/panel";
import { storeFiles } from "../../store/project";
import { installed } from "../../testing/restart";
import { buildPart } from "../kind.testing";
import { sizesOnFile } from "../measure/sizes";
import { block, py } from "./programs.testing";
import { readPython } from "./program";

await installed();

/** Two sheets: the rim measured, then measured twice again and doubted; the hook measured, then answered with a note alone, which keeps its reading. */
const MEASUREMENTS = JSON.stringify({
  sheets: [
    {
      sheet: 1,
      title: "The jar",
      done: "2026-12-01T10:00:00.000Z",
      steps: [
        { id: "rim-depth", kind: "number", title: "Across the rim", how: "Close the big jaws across the rim.", tool: "outside", values: [136.6] },
        { id: "hook-width", kind: "number", title: "Hook width", how: "Across the hook.", values: [12] },
      ],
    },
    {
      sheet: 2,
      title: "Again",
      done: "2026-12-02T10:00:00.000Z",
      steps: [
        { id: "rim-depth", kind: "number", title: "Across the rim", how: "Close the big jaws across the rim.", tool: "outside", readings: 2, values: [136.6, 136.64], unsure: true },
        { id: "hook-width", kind: "number", title: "Hook width", how: "Across the hook.", note: "the same as before" },
      ],
    },
  ],
});

/** A cup for the jar: its rim a measured size, the gap around it its own slider, checked. */
const CUP = py(
  `rim = measured("rim-depth")
hook = measured("hook-width")
inner = rim + 2 * fit(rim_gap)
cup = ${block("inner + 4", "inner + 4", 10)}
show(cup)`,
  "# [Fit]\n# Gap around the rim, each side\nrim_gap = 0.2  # [0.1:0.05:0.6]",
);

describe("the sizes a program reads from the measuring sheets", () => {
  it("are listed by step id, and the panel shows each as on file, with how it was measured", async () => {
    const code = `${CUP}\nmissing = measured("lid-depth")\n`;
    const panel = await panelOf(code, { sizes: sizesOnFile(MEASUREMENTS) });
    expect(panel.measured.map(({ line: _, ...m }) => m)).toEqual([
      { step: "rim-depth", reading: "136.62 mm, the mean of 136.6, 136.64", unit: "mm", how: "Across the rim, with the caliper's outside jaws, sheet 2", unsure: true },
      { step: "hook-width", reading: "12 mm", unit: "mm", how: "Hook width, sheet 1" },
      { step: "lid-depth" },
    ]);
    // What is worked out from a measured size and a fit is computed, not a control; the gap is the control.
    expect((await readPython(code)).derived.map((d) => d.name)).toEqual(["rim", "hook", "inner", "missing"]);
    expect(panel.params.map((p) => p.name)).toEqual(["rim_gap"]);
  });
});

describe.skipIf(cannotRender())("fit and measured, built", () => {
  const built = async (code: string, measurements = MEASUREMENTS) => (await buildPart({ code, filesId: await storeFiles(`sizes-${Date.now()}`, new Map([["measurements.json", new TextEncoder().encode(measurements)]])) })).report;

  it("reads each size as the app reads it: the latest sheet's reading, the mean of several, and how it was taken", { timeout: 120_000 }, async () => {
    const report = await built(
      py(`rim = measured("rim-depth")
hook = measured("hook-width")
assert abs(rim - 136.62) < 1e-9 and rim.values == [136.6, 136.64] and rim.sheet == 2 and rim.unsure and rim.tool == "outside" and rim.unit == "mm"
assert hook == 12 and hook.sheet == 1 and not hook.unsure and hook.title == "Hook width"
show(${block(10)})`),
    );
    expect(report.error, report.error).toBeUndefined();
    expect(report.ok).toBe(true);
  });

  it("fails on a size not on file, naming those that are, and on a project with no sheet", { timeout: 120_000 }, async () => {
    expect((await built(py(`rim = measured("rim")\nshow(${block(10)})`))).error).toMatch(/measured\("rim"\): measurements.json has no size of that id; it has hook-width, rim-depth/);
    const none = (await buildPart({ code: py(`rim = measured("rim-depth")\nshow(${block(10)})`) })).report;
    expect(none.error).toMatch(/measured\("rim-depth"\): the project has no measurements.json: measure the size with a measuring sheet first/);
  });

  it("keeps a gap as given, and warns of a bind under 0.1 mm and of a moving pair under 0.3 mm", { timeout: 120_000 }, async () => {
    const report = await built(
      py(`assert fit(0.2) == 0.2 and fit(0.2).kind == "medium" and fit(0.12).kind == "close" and fit(0.5, moving=True).kind == "loose"
tight = fit(0.05)
rubs = fit(0.2, moving=True)
turns = fit(0.4, moving=True)
show(${block(10)})`),
    );
    expect(report.ok, report.error).toBe(true);
    const warned = (report.diagnostics ?? []).filter((d) => d.severity === "warning").map((d) => [d.line, d.message]);
    // Lines of the program as written, under py()'s three of imports.
    expect(warned).toEqual([
      [5, "fit(0.05): a gap under 0.1 mm a side binds: printed faces that close fuse or jam; close is 0.1"],
      [6, "fit(0.2, moving=True): a moving pair under 0.3 mm a side rubs and sticks; loose is 0.4"],
    ]);
  });

  it("reports a clear error for non-numeric fit() arguments and strips angle brackets from sizes.py tracebacks", { timeout: 120_000 }, async () => {
    const strErr = (await buildPart({ code: py(`g = fit("medium")\nshow(${block(10)})`) })).report;
    expect(strErr.ok).toBe(false);
    expect(strErr.error).toContain("in sizes.py:");
    expect(strErr.error).not.toContain("sizes.py>");
    expect(strErr.error).toContain("fit(gap, moving=False) expects a numeric clearance in mm (e.g. fit(0.2))");
    const boolErr = (await buildPart({ code: py(`g = fit(True)\nshow(${block(10)})`) })).report;
    expect(boolErr.ok).toBe(false);
    expect(boolErr.error).toContain("fit(gap, moving=False) expects a numeric clearance in mm");
  });

  it("supports copy.copy, copy.deepcopy, pickle, and arithmetic on Fit and Measured", { timeout: 120_000 }, async () => {
    const report = await built(
      py(`import copy, pickle
rim = measured("rim-depth")
gap = fit(0.45, moving=True)

for cloned in (copy.copy(gap), copy.deepcopy(gap), pickle.loads(pickle.dumps(gap))):
    assert type(cloned) is type(gap) and cloned == 0.45 and cloned.moving is True and cloned.kind == "loose"
    assert abs((cloned + 0.05) - 0.5) < 1e-9 and abs((2 * cloned) - 0.9) < 1e-9

for cloned in (copy.copy(rim), copy.deepcopy(rim), pickle.loads(pickle.dumps(rim))):
    assert type(cloned) is type(rim) and abs(cloned - 136.62) < 1e-9
    assert cloned.step == "rim-depth" and cloned.values == [136.6, 136.64] and cloned.sheet == 2
    assert cloned.unsure is True and cloned.tool == "outside" and cloned.title == "Across the rim" and cloned.unit == "mm"
    assert abs((cloned + 2 * gap) - 137.52) < 1e-9

deep_rim = copy.deepcopy(rim)
assert deep_rim.values is not rim.values
show(${block(10)})`),
    );
    expect(report.error, report.error).toBeUndefined();
    expect(report.ok).toBe(true);
  });
});

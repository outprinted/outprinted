import { describe, expect, it } from "vitest";
import { readPython } from "../../cad/build123d/program";
import { HEAD } from "../../cad/build123d/programs.testing";
import { printSettings } from "../../cad/print/group";
import { applyEdits, labelOf, panelOf } from "./panel";

const PLATE = `${HEAD}# [Size]
# Length (mm)
length = 80
width = 40  # [20:100]
# [Look]
units = "mm"  # [mm, inch]
inch = 3

show(Box(inch * 25.4 if units == "inch" else length, width, 10))
`;

describe("the panel's edits", () => {
  it("put back on Reset each value as the baseline wrote it: every digit, an escape", async () => {
    const baseline = `${HEAD}inch = 0.0393701\nlabel = "\\x41\\u00b0"\n\nshow(Box(inch, inch, inch))\n`;
    const turns = { inch: 1, label: "B" };
    const turned = await applyEdits(baseline, Object.entries(turns).map(([name, value]) => ({ op: "set" as const, name, value })), baseline);
    if (!("code" in turned)) throw new Error(turned.refused);
    expect(turned.code).not.toBe(baseline);
    expect(await applyEdits(turned.code, Object.keys(turns).map((name) => ({ op: "reset" as const, name })), baseline)).toEqual({ code: baseline });
  });

  it("turn a whole number by whole steps, and refuse it a fraction rather than write another value than the one asked", async () => {
    const ribs = `${HEAD}ribs: int = 7\n\nshow(Box(ribs, 1, 1))\n`;
    expect((await panelOf(ribs)).params[0].slider).toEqual({ min: 0, max: 14, step: 1 });
    // A range of fractions declared for it, or set on the panel: its slider runs over the whole numbers in it.
    expect((await panelOf(ribs.replace("ribs: int = 7", "ribs: int = 7  # [0.5:0.5:9.5]"))).params[0].slider).toEqual({ min: 1, max: 9, step: 1 });
    expect(await applyEdits(ribs, [{ op: "set", name: "ribs", value: 7.5 }], ribs)).toEqual({ refused: "ribs is a whole number (now 7), not 7.5", at: 0 });
    expect(await applyEdits(ribs, [{ op: "set", name: "ribs", value: 8 }], ribs)).toEqual({ code: ribs.replace("ribs: int = 7", "ribs: int = 8") });
  });

  it("land on the program as it is: values by name", async () => {
    const newer = PLATE.replace("width = 40", "width = 60");
    const set = await applyEdits(newer, [{ op: "set", name: "length", value: 100 }], PLATE);
    expect(set).toEqual({ code: PLATE.replace("length = 80", "length = 100").replace("width = 40", "width = 60") });
  });

  it("let a person go past a declared range, and reset values, one or a group's, to the baseline", async () => {
    expect(await applyEdits(PLATE, [{ op: "set", name: "width", value: 150 }], PLATE)).toEqual({ code: PLATE.replace("width = 40", "width = 150") });
    const turned = PLATE.replace("length = 80", "length = 120").replace("width = 40", "width = 7");
    expect(await applyEdits(turned, [{ op: "reset", name: "width" }], PLATE)).toEqual({ code: PLATE.replace("length = 80", "length = 120") });
    expect(await applyEdits(turned, [{ op: "reset", group: "Size" }], PLATE)).toEqual({ code: PLATE });
    const ranged = await applyEdits(turned, [{ op: "range", name: "width", min: 50, step: 5, max: 100 }, { op: "reset", group: "Size" }, { op: "set", name: "length", value: 95 }], PLATE);
    expect(ranged).toEqual({ code: PLATE.replace("width = 40  # [20:100]", "width = 40  # [50:5:100]").replace("length = 80", "length = 95") });
  });

  it("reset nothing into a parameter declared otherwise since the baseline: a list of another length, a fraction into a whole number", async () => {
    const program = (decls: string) => `${HEAD}# [Size]\n${decls}\nwall = 2\n\nshow(Box(size[0], wall, teeth))\n`;
    const baseline = program("size = [10, 20, 30]\nteeth = 7.5");
    const now = program("size = [10, 20]\nteeth: int = 7").replace("wall = 2", "wall = 3");
    expect((await panelOf(now, { baseline })).params.map((p) => [p.name, p.was ?? null])).toEqual([["size", null], ["teeth", null], ["wall", "2"]]);
    expect(await applyEdits(now, [{ op: "reset", group: "Size" }], baseline)).toEqual({ code: now.replace("wall = 3", "wall = 2") });
  });

  it("count a piece in the Print group: the count added where the program has none, set where it has, and none made of a size of the same name", async () => {
    const counted = await applyEdits(PLATE, [{ op: "count", name: "count_planet_gear", count: 6 }], PLATE);
    if (!("code" in counted)) throw new Error(counted.refused);
    expect(counted.code).toContain("# [Print]\ncount_planet_gear = 6  # [0:1:100] planet gear: how many to print\n");
    expect((await panelOf(counted.code)).params.at(-1)).toMatchObject({ name: "count_planet_gear", group: "Print", heading: "Planet gear: how many to print", value: { kind: "number", value: 6 } });
    expect(await applyEdits(counted.code, [{ op: "count", name: "count_planet_gear", count: 0 }], PLATE)).toEqual({ code: counted.code.replace("count_planet_gear = 6", "count_planet_gear = 0") });
    expect(labelOf([{ op: "count", name: "count_planet_gear", count: 0 }])).toBe("set count_planet_gear");
    const sized = PLATE.replace("width = 40", "count_teeth = 12");
    expect(await applyEdits(sized, [{ op: "count", name: "count_teeth", count: 2 }], sized)).toEqual({ refused: "count_teeth is a setting of the part's own, outside # [Print], so it cannot count a piece: rename it, or the piece", at: 0 });
  });

  it("are labeled so values, ranges and resets keep the baseline and the source moves it", () => {
    expect(labelOf([{ op: "set", name: "length", value: 1 }, { op: "range", name: "width", min: 0, step: 1, max: 9 }])).toBe("set length, width");
    expect(labelOf([{ op: "range", name: "width", min: 0, step: 1, max: 9 }])).toBe("range width");
    expect(labelOf([{ op: "reset", group: "Size" }])).toBe("reset group Size");
    expect(labelOf([{ op: "source", code: "" }])).toBe("edited in panel");
  });
});

describe("the panel of a program", () => {
  it("shows the controls a person can turn, a guessed slider anchored on the baseline, and what Reset puts back", async () => {
    const turned = PLATE.replace("length = 80", "length = 130");
    const panel = await panelOf(turned, { baseline: PLATE });
    expect(panel.params.map((p) => p.name)).toEqual(["length", "width", "units"]);
    const length = panel.params[0];
    expect(length).toMatchObject({ heading: "Length (mm)", unit: "mm", was: "80", value: { kind: "number", value: 130 } });
    expect(length.slider).toEqual({ min: 0, max: 160, step: 1 });
    expect((await panelOf(PLATE.replace("length = 80", "length = 100"), { baseline: PLATE })).params[0].slider).toEqual({ min: 0, max: 160, step: 1 });
    expect(panel.params[1]).toMatchObject({ declared: true, slider: { min: 20, max: 100 } });
    expect((await panelOf(PLATE.replace("width = 40", "width = 150"))).params[1].offRange).toMatch(/^Outside the program's range 20–100/);
    expect((await panelOf(PLATE.replace('units = "mm"', 'units = "inch"'))).params.map((p) => p.name)).toContain("inch");
  });

  it("marks an advanced control as such, in its group and the program's order, with what Reset puts back", async () => {
    const program = (len: number) => `${HEAD}# [Cap]\n# Thread clearance\nthread_gap = 0.2  # [0.1:0.05:0.4]\n# Thread length\nthread_len = ${len}  # [4:1:12] advanced\n\nshow(Box(thread_len, 1, thread_gap))\n`;
    const panel = await panelOf(program(10), { baseline: program(8) });
    expect(panel.groups).toEqual(["Cap"]);
    expect(panel.params.map((p) => [p.name, p.group, p.heading, p.advanced ?? false, p.was ?? null])).toEqual([
      ["thread_gap", "Cap", "Thread clearance", false, null],
      ["thread_len", "Cap", "Thread length", true, "8"],
    ]);
  });

  it("notes a print setting's name outside # [Print], and once the names under it that are no print setting", async () => {
    const code = `${HEAD}# [Style]\nsingle_color = True\n# [Print]\nmaterial = "PETG"  # [PLA, PETG]\nscrew_d = 4\nscrew_len = 16\n\nshow(Box(screw_d, screw_len, 1))\n`;
    const { notes, faults } = printSettings(await readPython(code));
    expect(faults).toEqual([]);
    expect(notes.map(({ code, severity, line, message }) => ({ code, severity, line, message }))).toEqual([
      { code: "print-setting", severity: "info", line: 5, message: "single_color = True changes nothing in the print: the print reads its settings under # [Print] alone, and this is under # [Style]; move it there, or rename it if it is the part's own" },
      { code: "print-setting", severity: "info", line: 8, message: "screw_d and screw_len are under # [Print], where the print reads its own settings by name, and are none of them: move them to a group of the part's, or to # [Hidden] where fixed" },
    ]);
    // In their places, nothing to say; outside # [Print], a count of the part's own and a value the print would not take are the part's.
    const placed = `${HEAD}# [Size]\ncount_slots = 3\nbrim = 12  # [5:1:30]\n# [Print]\nsingle_color = True\n\nshow(Box(count_slots, brim, 1))\n`;
    expect(printSettings(await readPython(placed)).notes).toEqual([]);
  });

  it("says a value under a thousandth by its first digits, not four decimals that round it to another or to none", async () => {
    const tol = (v: string) => `${HEAD}tol = ${v}  # [0.00001:0.00001:0.0004]\n\nshow(Box(1 + tol, 1, 1))\n`;
    expect((await panelOf(tol("0.00002"), { baseline: tol("0.00005") })).params[0].was).toBe("0.00005");
    expect((await panelOf(tol("0.0005"))).params[0].offRange).toBe("Outside the program's range 0.00001–0.0004; the checks did not sample it there.");
  });

  it("gives un-annotated # [Print] sliders valid built-in ranges whose every step passes printSettings", async () => {
    const code = `${HEAD}# [Print]
walls = 3
infill = 20
layer_height = 0.12
count_clip = 2
count_gear = 60

show(Box(10, 10, 10))
`;
    const panel = await panelOf(code);
    const byName = Object.fromEntries(panel.params.map((p) => [p.name, p.slider]));
    expect(byName).toEqual({
      walls: { min: 1, max: 8, step: 1 },
      infill: { min: 0, max: 100, step: 5 },
      layer_height: { min: 0.08, max: 0.28, step: 0.04 },
      count_clip: { min: 0, max: 20, step: 1 },
      count_gear: { min: 0, max: 100, step: 1 },
    });
    // Every slider stop must be accepted by printSettings() with zero faults.
    for (const [name, slider] of Object.entries(byName)) {
      const { min, max, step } = slider!;
      const steps = Math.round((max - min) / step);
      for (let i = 0; i <= steps; i++) {
        const val = Number((min + i * step).toFixed(4));
        const edited = await applyEdits(code, [{ op: "set", name, value: val }], code);
        expect("code" in edited, `${name} = ${val}`).toBe(true);
        if ("code" in edited) {
          const { faults } = printSettings(await readPython(edited.code));
          expect(faults, `${name} = ${val}`).toEqual([]);
        }
      }
    }
    // Non-multiple defaults adjust step cleanly, explicit ranges on integer print keys stay whole, and fractional walls are refused.
    const finer = `${HEAD}# [Print]\nwalls = 3  # [1:6]\ninfill = 12\nlayer_height = 0.10\n\nshow(Box(10, 10, 10))\n`;
    const finerByName = Object.fromEntries((await panelOf(finer)).params.map((p) => [p.name, p.slider]));
    expect(finerByName).toEqual({
      walls: { min: 1, max: 6, step: 1 },
      infill: { min: 0, max: 100, step: 1 },
      layer_height: { min: 0.08, max: 0.28, step: 0.02 },
    });
    expect(await applyEdits(code, [{ op: "set", name: "walls", value: 2.5 }], code)).toEqual({
      refused: "walls is a whole number (now 3), not 2.5",
      at: 0,
    });
  });

  it("sets, adds, and widens material in # [Print] and offers material choices on un-annotated print material", async () => {
    const bare = `${HEAD}width = 20  # [10:1:40]\n\nshow(Box(width, 10, 10))\n`;
    const added = await applyEdits(bare, [{ op: "material", material: "PETG" }], bare);
    expect("code" in added).toBe(true);
    if (!("code" in added)) return;
    expect(added.code).toContain('# [Print]\nmaterial = "PETG"  # [PLA, PETG, TPU, TPU for AMS, ASA]');
    expect(printSettings(await readPython(added.code)).settings.material).toBe("PETG");

    // Updating a narrowed `# [PLA, PETG]` list to ASA widens the choice comment cleanly.
    const narrow = `${HEAD}# [Print]\nmaterial = "PLA"  # [PLA, PETG]\n\nshow(Box(10, 10, 10))\n`;
    const widened = await applyEdits(narrow, [{ op: "material", material: "ASA" }], narrow);
    expect("code" in widened).toBe(true);
    if (!("code" in widened)) return;
    expect(widened.code).toContain('material = "ASA"  # [PLA, PETG, TPU, TPU for AMS, ASA]');

    // Un-annotated `# [Print]` material and print_sequence get built-in dropdown options in panelOf().
    const unannotated = `${HEAD}# [Print]\nmaterial = "PETG"\nprint_sequence = "by object"\n\nshow(Box(10, 10, 10))\n`;
    const unannotatedPanel = await panelOf(unannotated);
    const p = unannotatedPanel.params.find((x) => x.name === "material");
    expect(p?.options?.map((o) => o.value)).toEqual(["PLA", "PETG", "TPU", "TPU for AMS", "ASA"]);
    const seq = unannotatedPanel.params.find((x) => x.name === "print_sequence");
    expect(seq?.options?.map((o) => o.value)).toEqual(["by layer", "by object"]);

    // Never overwrites a geometry parameter named material outside # [Print].
    const conflict = `${HEAD}material = "oak"\n\nshow(Box(10, 10, 10))\n`;
    expect(await applyEdits(conflict, [{ op: "material", material: "PETG" }], conflict)).toEqual({
      refused: "material is a setting of the part's own, outside # [Print], so changing the print material cannot overwrite it",
      at: 0,
    });
  });
});

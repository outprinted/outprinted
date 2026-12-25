import { describe, expect, it, vi } from "vitest";
import { printSettings } from "./group";
import { readPython } from "../build123d/program";
import { block, py } from "../build123d/programs.testing";
import { wholeSlice } from "./jobs.testing";
import { cannotSlice, slicedFile, sliceOf } from "./slice";
import { exportFile } from "../../engine/output/export";
import { runChecks } from "../../engine/checks/verify";
import { bambuExport, printPlan } from "./file";
import type { PrintDoc } from "./choices";
import { BAMBU_PRINTER } from "./bambu/printer";
import { entryText } from "../../shared/unzip.testing";
import { bambuProject } from "../project.testing";
import { buildPart } from "../kind.testing";
import { storeFiles } from "../../store/project";
import { cannotRender } from "../../engine/build/runner";
import type { BuildState } from "../../engine/build/state";
import { installed } from "../../testing/restart";
import { getSession, mutateCode } from "../../document/session";
import { allCommands } from "../../commands/table";
import type { Doc } from "../../commands/commands";
import { changeSetup } from "../../store/setup";

await installed();

describe("print settings", () => {
  it("are the Print group's parameters, faults named with their line, and the same names elsewhere are sizes", async () => {
    const code = `# [Hat]
brim = 12  # [5:1:30]
# [Print]
material = "petg"  # [PLA, PETG, TPU, TPU for AMS, ASA]
print_sequence = "By Object"
walls = 4
infill = 40  # [10:5:100]
supports = True
support_material = "pla"
ironing = True
variable_layers = False
layer_height = 0.12  # [0.08:0.04:0.28]
pauses = [3.9, 7]
count_planet_gear = 3  # [0:1:100] planet gear: how many to print
count_lid = 0
`;
    expect(printSettings(await readPython(code))).toEqual({ settings: { material: "PETG", printSequence: "by object", walls: 4, infill: 40, supports: true, supportMaterial: "PLA", ironing: true, variableLayers: false, layerHeight: 0.12, pauses: [3.9, 7], counts: { count_planet_gear: 3, count_lid: 0 } }, faults: [], notes: [] });
    const wrong = printSettings(
      await readPython('# [Print]\nmaterial = "PLA+"\nwalls = 2.5\ninfill = 140\nbrim = 1\nvariable_layers = "yes"\nlayer_height = 0.4\npauses = "high"\nsupport_material = "nylon"\ncount_lid = 2.5\ncount_tray = 101\nprint_sequence = "diagonal"\n'),
    );
    // Each faulty one is left to the slicer.
    expect(wrong.settings).toEqual({});
    expect(wrong.faults.map((f) => [f.line, f.message])).toEqual([
      [2, 'material = "PLA+" is not a material the export knows: PLA, PETG, TPU, TPU for AMS, ASA'],
      [3, "walls = 2.5 is not a count of walls: a whole number, 1 or more"],
      [4, "infill = 140 is not a percentage from 0 to 100"],
      [5, "brim = 1 is not True or False"],
      [6, 'variable_layers = "yes" is not True or False'],
      [7, "layer_height = 0.4 is not a layer height a 0.4 mm nozzle lays: 0.08 to 0.28 mm"],
      [8, `pauses = "high" is not a list of heights: [3.9], in the part's coordinates as laid out to print`],
      [9, 'support_material = "nylon" is not a material the export knows: PLA, PETG, TPU, TPU for AMS, ASA'],
      [10, "count_lid = 2.5 is not how many of the piece to print: a whole number, 0 to leave it off, up to 100"],
      [11, "count_tray = 101 is not how many of the piece to print: a whole number, 0 to leave it off, up to 100"],
      [12, 'print_sequence = "diagonal" is not a print sequence the export knows: by layer, by object'],
    ]);
    // A support material the part is printed in already changes nothing, and says so.
    const own = printSettings(await readPython('# [Print]\nsupports = True\nsupport_material = "PLA"\n'));
    expect([own.settings, own.faults, own.notes.map((n) => [n.severity, n.line, n.message])]).toEqual([{ supports: true }, [], [["info", 3, 'support_material = "PLA" changes nothing: the part is PLA already, so its supports print in it']]]);

    // Per-piece overrides (walls_*, infill_*, plate_*) parse into settings.overrides and validate bounds; outside # [Print] they stay normal params.
    const over = printSettings(await readPython("walls_side = 3\n# [Print]\nwalls_bracket_arm = 4\ninfill_bracket_arm = 40\nplate_cap = 2\n"));
    expect(over).toEqual({ settings: { overrides: { bracket_arm: { walls: 4, infill: 40 }, cap: { plate: 2 } } }, faults: [], notes: [] });
    const badOver = printSettings(await readPython("# [Print]\nwalls_arm = 0\ninfill_arm = 120\nplate_cap = 1.5\nplate_lid = 100\n"));
    expect(badOver.settings).toEqual({});
    expect(badOver.faults.map((f) => [f.line, f.message])).toEqual([
      [2, "walls_arm = 0 is not a count of walls: a whole number, 1 or more"],
      [3, "infill_arm = 120 is not a percentage from 0 to 100"],
      [4, "plate_cap = 1.5 is not a plate number: a whole number, 1 to 99"],
      [5, "plate_lid = 100 is not a plate number: a whole number, 1 to 99"],
    ]);
  });
});

describe.skipIf(cannotRender())("a program's print settings, built", () => {
  const document = async (code: string, filesId?: string): Promise<BuildState> => {
    const { report, build } = await buildPart({ code, ...(filesId ? { filesId } : {}) });
    return { id: "print-settings", code, ...(filesId ? { filesId } : {}), title: "Spacer", history: [], report, shown: build };
  };
  const sliced = async (s: BuildState) => wholeSlice(await sliceOf(s));
  // A low dome: steep at its foot, nearly flat on top, where 0.2 mm layers print as rings.
  const DOME = "scale(Sphere(30), (1, 1, 0.35)) & Box(80, 80, 40, align=(Align.CENTER, Align.CENTER, Align.MIN))";
  /** A program whose Print group is `print`, its part `body`. */
  const printed = (print: string, body: string) => py(body, `# [Print]\n${print}# [Hidden]`);
  const cube20 = `show(${block(20)})`;
  const dome = (print: string) => printed(print, `show(${DOME})`);

  it("reach the Bambu project and its slice, and one named wrongly is the agent's to fix and refuses the export", async () => {
    const s = await document(printed('material = "PETG"\nwalls = 4\n', cube20));
    const file = await exportFile(s, "3mf-bambu");
    const body = (file as { body: Uint8Array }).body;
    // The configured printer's PETG preset, or with none the generic one, which keeps the user's own printer.
    const project = JSON.parse((await entryText(body, "Metadata/project_settings.config"))!);
    expect([project.filament_type, project.filament_settings_id]).toEqual([["PETG"], [expect.stringMatching(/^(Bambu PETG HF @|Generic PETG$)/)]]);
    expect((await entryText(body, "Metadata/model_settings.config"))).toContain('<metadata key="wall_loops" value="4"/>');
    // Sliced for the configuration's printer with that PETG, and the walls applied: more filament than the same cube with the slicer's own two.
    const petg = await sliced(s);
    expect(petg.filaments).toEqual(["Bambu PETG HF @BBL A1"]);
    const plain = await sliced(await document(printed('material = "PETG"\n', cube20)));
    // A 20 mm cube: 4.6 g with four walls, 3.6 g with two.
    expect(petg.filament[0].grams).toBeGreaterThan(plain.filament[0].grams + 0.5);

    // On the line after the head's three and the group's heading.
    const wrong = await document(printed('material = "nylon"\n', cube20));
    expect(wrong.report!.diagnostics).toContainEqual(expect.objectContaining({ code: "print-setting", line: 5 }));
    expect(await exportFile(wrong, "3mf-bambu")).toEqual({ refused: 'material = "nylon" is not a material the export knows: PLA, PETG, TPU, TPU for AMS, ASA (line 5)' });
  }, 60_000);

  it("print a TPU for AMS part's supports in PLA, a filament of its own after the part's, and slice it with the swaps that makes", async () => {
    // A ledge out of a block, which the supports hold up.
    const part = (supports: boolean) =>
      printed(`material = "TPU for AMS"\nsupports = ${supports ? "True" : "False"}\nsupport_material = "PLA"\n`, `ledge = ${block(20, 20, 12)} + Pos(20, 0, 10) * ${block(10, 20, 2)}\nledge.color = Color("#1a1a1a")\nshow(ledge)`);
    const s = await document(part(true));
    const body = ((await exportFile(s, "3mf-bambu")) as { body: Uint8Array }).body;
    const project = JSON.parse((await entryText(body, "Metadata/project_settings.config"))!);
    // The configuration's A1: Bambu's TPU for AMS preset for it, then PLA in the part's color, every list a value per filament, and a prime tower.
    expect([project.filament_settings_id, project.filament_type, project.filament_ids, project.filament_colour]).toEqual([["Bambu TPU for AMS @BBL A1", "Bambu PLA Basic @BBL A1"], ["TPU-AMS", "PLA"], ["GFU02", "GFA00"], ["#1A1A1A", "#1A1A1A"]]);
    expect([project.filament_diameter.length, project.flush_volumes_matrix.length, project.different_settings_to_system.length, project.wipe_tower_x?.length]).toEqual([2, 4, 4, 1]);
    // Cross-material swaps (TPU <-> PLA) keep at least the 420 mm³ purge floor even when both share the same color.
    expect(Number(project.flush_volumes_matrix[1])).toBeGreaterThanOrEqual(420);
    expect(Number(project.flush_volumes_matrix[2])).toBeGreaterThanOrEqual(420);
    expect([project.independent_support_layer_height, project.different_settings_to_system[0]]).toEqual(["0", "independent_support_layer_height"]);
    // The whole support on filament 2, its interface with no gap and flush beside the part, as Bambu Studio sets PLA under TPU (a TPU base fused to the part's walls).
    expect((await entryText(body, "Metadata/model_settings.config"))).toContain(
      '<metadata key="enable_support" value="1"/><metadata key="support_remove_small_overhang" value="0"/><metadata key="max_bridge_length" value="0"/><metadata key="support_style" value="tree_organic"/><metadata key="support_interface_filament" value="2"/><metadata key="support_top_z_distance" value="0"/><metadata key="support_interface_spacing" value="0"/><metadata key="support_interface_pattern" value="rectilinear_interlaced"/><metadata key="support_filament" value="2"/><metadata key="support_object_xy_distance" value="0"/>',
    );
    // OrcaSlicer takes it, and swaps to the PLA on every layer the supports rise through, the ledge's 10 mm in 0.2 mm layers, a layer starting on the filament the last one ended on.
    const slice = await sliced(s);
    expect([slice.filaments, slice.filament.map((f) => [f.material, f.type])]).toEqual([["Bambu TPU for AMS @BBL A1", "Bambu PLA Basic @BBL A1"], [["Bambu TPU for AMS", "TPU-AMS"], ["Bambu PLA Basic", "PLA"]]]);
    expect(slice.plates[0].swaps).toBe(50);
    // Without supports it changes nothing, and the build says so.
    const off = await document(part(false));
    expect(off.report!.diagnostics).toContainEqual(expect.objectContaining({ code: "print-setting", severity: "info", line: 7 }));
    const one = JSON.parse((await entryText(((await exportFile(off, "3mf-bambu")) as { body: Uint8Array }).body, "Metadata/project_settings.config"))!);
    expect([one.filament_settings_id, one.wipe_tower_x]).toEqual([["Bambu TPU for AMS @BBL A1"], undefined]);
  }, 120_000);

  it("slices PETG with PLA support_material and PLA print_material on one plate without mixed-temperature refusal", async () => {
    const supported = await document(
      printed(
        'material = "PETG"\nsupports = True\nsupport_material = "PLA"\n',
        `ledge = ${block(20, 20, 12)} + Pos(20, 0, 10) * ${block(10, 20, 2)}\nledge.color = Color("#1a1a1a")\nshow(ledge)`,
      ),
    );
    const supportSlice = await sliced(supported);
    expect([supportSlice.filaments, supportSlice.filament.map((f) => [f.material, f.type])]).toEqual([
      ["Bambu PETG HF @BBL A1", "Bambu PLA Basic @BBL A1"],
      [["Bambu PETG HF", "PETG"], ["Bambu PLA Basic", "PLA"]],
    ]);
    expect(supportSlice.plates).toHaveLength(1);
    expect(supportSlice.plates[0]!.swaps).toBeGreaterThan(0);

    const rafted = await document(
      printed(
        'material = "PETG"\n',
        `pad = ${block(20, 20, 0.6)}\npad.label, pad.color = "pad", Color("#b8bfc7")\npad.support = True\npad.print_material = "PLA"\ntop = Pos(0, 0, 0.6) * ${block(16, 16, 1.2)}\ntop.label, top.color = "top", Color("#1a1a1a")\nshow(Compound(children=[top, pad], label="part"))`,
      ),
    );
    const raftSlice = await sliced(rafted);
    expect(raftSlice.plates).toHaveLength(1);
    expect(raftSlice.filament.map((f) => f.type).sort()).toEqual(["PETG", "PLA"]);
    expect(raftSlice.plates[0]!.swaps).toBeGreaterThan(0);
  }, 120_000);

  it("collapses multi-color pieces onto one plate with single_color = True without losing CAD colors, and computes asymmetric flush volumes", async () => {
    const twoColor = (single: boolean) =>
      printed(
        `material = "PETG"\n${single ? "single_color = True\n" : ""}`,
        `base = ${block(15, 15, 10)}\nbase.label, base.color = "base", Color("#000000")\ncap = Pos(25, 0, 0) * ${block(12, 12, 6)}\ncap.label, cap.color = "cap", Color("#ffffff")\nshow(Compound(children=[base, cap], label="pair"))`,
      );
    const multi = await document(twoColor(false));
    const multiPlan = await printPlan(multi);
    expect(multiPlan && "plates" in multiPlan ? multiPlan.plates.length : 0).toBe(2);
    const multiBody = ((await exportFile(multi, "3mf-bambu")) as { body: Uint8Array }).body;
    const multiProject = JSON.parse((await entryText(multiBody, "Metadata/project_settings.config"))!);
    const flush = (multiProject.flush_volumes_matrix as string[]).map(Number);
    // [0->0, 0->1 (black->white), 1->0 (white->black), 1->1]: dark->light purges significantly more than light->dark.
    expect(flush[0]).toBe(0);
    expect(flush[3]).toBe(0);
    expect(flush[1]).toBeGreaterThan(flush[2] + 200);

    const mono = await document(twoColor(true));
    // Viewport keeps both CAD colors intact while the print plan and 3MF collapse onto one plate and one PETG filament.
    expect((mono.report as { colors?: string[] } | undefined)?.colors).toEqual(["#000000", "#ffffff"]);
    const monoPlan = await printPlan(mono);
    expect(monoPlan && "plates" in monoPlan ? monoPlan.plates.length : 0).toBe(1);
    const monoBody = ((await exportFile(mono, "3mf-bambu")) as { body: Uint8Array }).body;
    const monoProject = JSON.parse((await entryText(monoBody, "Metadata/project_settings.config"))!);
    expect(monoProject.filament_type).toEqual(["PETG"]);
    expect(monoProject.wipe_tower_x).toBeUndefined();

    // What a printer takes of its plate is a real Bambu archive, its G-code in it.
    const exported = await slicedFile(mono, 1);
    expect("bytes" in exported).toBe(true);
    if ("bytes" in exported) {
      const gcode = await entryText(exported.bytes, "Metadata/plate_1.gcode");
      expect(gcode?.length).toBeGreaterThan(100);
    }

    // Project-order filament indices stay intact even when T0 (light) uses fewer grams than T1 (heavy).
    const lightHeavy = await document(
      printed(
        'material = "PLA"\n',
        `small = ${block(6, 6, 4)}\nsmall.label, small.color = "small", Color("#000000")\nheavy = Pos(25, 0, 0) * ${block(20, 20, 10)}\nheavy.label, heavy.color = "heavy", Color("#ffffff")\nshow(Compound(children=[small, heavy], label="pair"))`,
      ),
    );
    const lhBody = ((await exportFile(lightHeavy, "3mf-bambu")) as { body: Uint8Array }).body;
    const lhProject = JSON.parse((await entryText(lhBody, "Metadata/project_settings.config"))!);
    const lhSlice = await sliced(lightHeavy);
    // Project-order filament indices match project_settings.config (T0 = heaviest project filament, T1 = lighter),
    // and each plate's grams array is indexed by project T-index with 0 for filaments unused on that plate.
    expect(lhSlice.filament[0]?.color).toBe("#ffffff");
    expect(lhSlice.projectFilaments.map((f) => f.color?.toUpperCase())).toEqual(lhProject.filament_colour);
    expect(lhSlice.projectFilaments.map((f) => f.color)).toEqual(["#ffffff", "#000000"]);
    expect(lhSlice.plates[0]!.grams[0]).toBeGreaterThan(0);
    expect(lhSlice.plates[0]!.grams[1]).toBe(0);
    expect(lhSlice.plates[1]!.grams[0]).toBe(0);
    expect(lhSlice.plates[1]!.grams[1]).toBeGreaterThan(0);
    expect(lhSlice.plates[0]!.grams[0]).toBeGreaterThan(lhSlice.plates[1]!.grams[1]!);
  }, 120_000);

  it("prints different-color pieces sequentially on one plate with print_sequence = \"by object\", one swap per color transition and no prime tower", async () => {
    const picks = (head: string) =>
      printed(
        head,
        `blue_a = ${block(25, 30, 1.2)}\nblue_a.label, blue_a.color = "blue pick", Color("#1F6FEB")\norange = Pos(35, 0, 0) * ${block(25, 30, 1.2)}\norange.label, orange.color = "orange pick", Color("#F26B1D")\nblue_b = Pos(70, 0, 0) * ${block(25, 30, 1.2)}\nblue_b.label, blue_b.color = "blue spare", Color("#1F6FEB")\nshow(Compound(children=[blue_a, orange, blue_b], label="picks"))`,
      );
    const seq = await document(picks('print_sequence = "by object"  # [by layer, by object]\nlayer_height = 0.12\n'));
    const plan = await printPlan(seq);
    expect(plan && "plates" in plan ? { plates: plan.plates.map((p) => p.pieces), asked: plan.asked.print_sequence } : null).toEqual({
      // Color-grouped so both blue picks print before orange, costing 1 swap instead of 2.
      plates: [["blue pick", "blue spare", "orange pick"]],
      asked: "by object",
    });
    const body = ((await exportFile(seq, "3mf-bambu")) as { body: Uint8Array }).body;
    const project = JSON.parse((await entryText(body, "Metadata/project_settings.config"))!);
    expect(project.print_sequence).toBe("by object");
    expect(project.wipe_tower_x).toBeUndefined();
    const slicedSeq = await sliced(seq);
    expect(slicedSeq.plates).toHaveLength(1);
    expect(slicedSeq.plates[0]).toMatchObject({ swaps: 1, tower: 0 });
    expect(slicedSeq.plates[0]!.grams.every((g) => g > 0)).toBe(true);

    // Tall-first mixed heights (> A1 25 mm gantry rod clearance) reorder short before tall so OrcaSlicer clears the gantry cleanly.
    const mixed = await document(
      printed(
        'print_sequence = "by object"\n',
        `tall = ${block(25, 30, 30)}\ntall.label, tall.color = "tall", Color("#1F6FEB")\nshort = Pos(35, 0, 0) * ${block(25, 30, 10)}\nshort.label, short.color = "short", Color("#F26B1D")\nshow(Compound(children=[tall, short], label="pair"))`,
      ),
    );
    const mixedPlan = await printPlan(mixed);
    expect(mixedPlan && "plates" in mixedPlan ? mixedPlan.plates.map((p) => p.pieces) : []).toEqual([["short", "tall"]]);
    const mixedSlice = await sliced(mixed);
    expect(mixedSlice.plates).toHaveLength(1);
    expect(mixedSlice.plates[0]).toMatchObject({ swaps: 1, tower: 0 });

    // Overriding back to by layer on the Print tab restores per-color plates while preserving plan.asked.
    const byLayer = { ...seq, printChoices: { changed: { print_sequence: "by layer" } } };
    const overridden = await printPlan(byLayer);
    expect(overridden && "plates" in overridden ? { count: overridden.plates.length, asked: overridden.asked.print_sequence } : null).toEqual({
      count: 2,
      asked: "by object",
    });

    // Picking by object on the Print tab without # [Print] also combines same-material colors onto one sequential plate.
    const plain = await document(picks(""));
    const tabSeq = { ...plain, printChoices: { changed: { print_sequence: "by object" } } };
    const tabPlan = await printPlan(tabSeq);
    expect(tabPlan && "plates" in tabPlan ? tabPlan.plates.map((p) => p.pieces) : []).toEqual([["blue pick", "blue spare", "orange pick"]]);

    // Pieces in different materials still split onto separate plates even in by-object mode.
    const diffMat = await document(
      printed(
        'material = "PLA"\nprint_sequence = "by object"\n',
        `a = ${block(20, 20, 4)}\na.label, a.color = "pla part", Color("#1F6FEB")\nb = Pos(35, 0, 0) * ${block(20, 20, 4)}\nb.label, b.color, b.print_material = "petg part", Color("#F26B1D"), "PETG"\nshow(Compound(children=[a, b], label="mixed"))`,
      ),
    );
    const diffMatPlan = await printPlan(diffMat);
    expect(diffMatPlan && "plates" in diffMatPlan ? diffMatPlan.plates.length : 0).toBe(2);
  }, 120_000);

  it("print a part given a material of its own on a filament of its color and that material, and refuse one the export knows not", async () => {
    // Report 605ae42a: a TPU for AMS case whose holes through its wall are filled with PLA plugs, one piece, which push out once it is printed.
    // A plug in white, one in the case's own color, and a pin given the case's own material, written in lower case, which shares its filament.
    const program = (plug: string) =>
      printed(
        'material = "TPU for AMS"\n',
        `box = ${block(40, 20, 10)} - Pos(6, 0, 2) * ${block(8, 20, 6)} - Pos(20, 0, 2) * ${block(6, 20, 6)} - Pos(32, 0, 2) * ${block(4, 20, 6)}
box.color = Color("#1a1a1a")
plug = Pos(6, 0, 2) * ${block(8, 20, 6)}
plug.color = Color("#ffffff")
plug.print_material = "${plug}"
dark = Pos(20, 0, 2) * ${block(6, 20, 6)}
dark.color = Color("#1a1a1a")
dark.print_material = "PLA"
pin = Pos(32, 0, 2) * ${block(4, 20, 6)}
pin.color = Color("#1a1a1a")
pin.print_material = "tpu for ams"
case_ = Compound(children=[box, plug, dark, pin], label="case")
case_.one_piece = True
show(case_)`,
      );
    const body = ((await exportFile(await document(program("PLA")), "3mf-bambu")) as { body: Uint8Array }).body;
    const project = JSON.parse((await entryText(body, "Metadata/project_settings.config"))!);
    // The case and its pin on the A1's TPU for AMS; each plug on a PLA of its own color, the dark one apart from the case of its color.
    expect([project.filament_type, project.filament_colour, project.filament_settings_id, project.filament_ids]).toEqual([
      ["TPU-AMS", "PLA", "PLA"],
      ["#1A1A1A", "#FFFFFF", "#1A1A1A"],
      ["Bambu TPU for AMS @BBL A1", "Bambu PLA Basic @BBL A1", "Bambu PLA Basic @BBL A1"],
      ["GFU02", "GFA00", "GFA00"],
    ]);
    expect([project.flush_volumes_matrix.length, project.wipe_tower_x?.length]).toEqual([9, 1]);
    // One object, the white plug its part on filament 2.
    const config = (await entryText(body, "Metadata/model_settings.config"))!;
    expect([config.match(/<object id=/g)?.length, /<metadata key="name" value="#ffffff PLA"\/><metadata key="matrix" value="[^"]+"\/><metadata key="extruder" value="2"\/>/.test(config)]).toEqual([1, true]);
    // A material the export has no filament of refuses the export and the plan, naming the object as they do: a part of one piece by the document's title.
    const wrong = await document(program("nylon"));
    const why = 'the material "nylon" a part of Spacer is given is not a material the export knows: PLA, PETG, TPU, TPU for AMS, ASA';
    expect([await exportFile(wrong, "3mf-bambu"), await printPlan(wrong)]).toEqual([{ refused: why }, { refused: why }]);
  }, 120_000);

  it("pause at the heights the program asks for, with what it lays in there, for what the print does not close over", async () => {
    // A tray whose plate is laid in at a pause, open on top so nothing seals it in (prod b55bcf26: a card pocket's blank).
    const tray = (pauses: string) =>
      document(
        printed(
          `${pauses}\n`,
          `tray = ${block(60, 40, 8)} - Pos(5, 5, 2) * ${block(50, 30, 6.1)}\ntray.label = "tray"\nblank = Pos(5, 5, 2) * ${block(50, 30, 2)}\nblank.label = "blank"\nblank.bought = True\nshow(Compound(children=[tray, blank], label="tray"))`,
        ),
      );
    const s = await tray("pauses = [4, 30]");
    // Before the first 0.2 mm layer whose middle is over 4 mm, the one from 4.0 to 4.2, the plate pictured going in; 30 mm is above the tray.
    const plan = await printPlan(s);
    expect(plan).toMatchObject({ plates: [{ pauses: [{ z: 4.2, parts: 1, picture: expect.stringMatching(/^data:image\/png/) }] }], unpaused: [30] });
    const body = ((await exportFile(s, "3mf-bambu")) as { body: Uint8Array }).body;
    expect([...(await entryText(body, "Metadata/custom_gcode_per_layer.xml"))!.matchAll(/<layer top_z="([\d.]+)" type="1"/g)].map((m) => m[1])).toEqual(["4.2"]);
    // As many heights as the part needs: a list longer than a point's four was no parameter, and every pause in it went unsaid.
    const five = await tray("pauses = [1, 3, 4, 6, 30]");
    expect(await printPlan(five)).toMatchObject({ plates: [{ pauses: [{ z: 1.2 }, { z: 3.2 }, { z: 4.2 }, { z: 6.2 }] }], unpaused: [30] });
  }, 60_000);

  it("make no file to print of a part all of whose pieces are bought, and say so", async () => {
    const s = await document(py(`screw = Cylinder(1.5, 10)\nscrew.label = "screw"\nscrew.bought = True\nshow(screw)`));
    const files = await Promise.all(["stl", "3mf", "3mf-bambu"].map((format) => exportFile(s, format)));
    expect(files).toEqual(files.map(() => ({ refused: expect.stringMatching(/^there is nothing to print: .*marked bought/) })));
    // And the printable check, check_print's, fails it as nothing to print, not as a build it could not measure.
    expect((await runChecks(s, new Set(["printable"])))[0]).toMatchObject({ state: "failed", diagnostics: [{ code: "empty-geometry", message: expect.stringMatching(/all it shows is marked bought/) }] });
  }, 60_000);

  it("say of a T standing on its stem that turned over it needs no support, on its plate and to check_print", async () => {
    const s = await getSession(`print-turns-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    s.title = "Spacer";
    await mutateCode(s, () => py(`show(Pos(8, 0, 0) * ${block(4, 20, 10)} + Pos(0, 0, 10) * ${block(20, 20, 2)})`), "write program");
    const said = "Spacer needs support under 320 mm² as laid out, 12 mm tall; turned 180° about X, its top on the bed, under none, 12 mm tall";
    const doc: Doc = { id: () => s.id, current: async () => s, link: (path) => `http://app.test${path}`, bring: async () => ({ error: "nothing is fetched here" }), asked: new Set() };
    expect(await printPlan(s)).toMatchObject({ plates: [{ turns: [said] }] });
    expect((await allCommands().check_print.run(doc, {})).lines).toContain(`advice: ${said} — lay it out turned so, unless it must print this way up`);
  }, 60_000);

  it("say how many plates a print takes and what is on each, and picture them all", async () => {
    const s = await getSession(`print-plates-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    await mutateCode(s, () => py(`parts = [Box(200, 200, 5), Pos(0, 0, 30) * Box(200, 200, 5)] + [Pos(20 * x, 0, 60) * Cylinder(6, 10) for x in range(4)]\nfor part, label in zip(parts, ["base", "lid", "foot", "foot", "foot", "foot"]):\n    part.label = label\nshow(*parts)`), "write program");
    const doc: Doc = { id: () => s.id, current: async () => s, link: (path) => `http://app.test${path}`, bring: async () => ({ error: "nothing is fetched here" }), asked: new Set() };
    const { lines, pictures } = await allCommands().check_print.run(doc, {});
    expect(lines).toContain("plates: 2 — plate 1: base; plate 2: lid, foot 1–4");
    expect(pictures?.shows).toMatch(/^the 2 plates as laid out for the Bambu Lab A1 .*, each captioned$/);
  }, 60_000);

  it("slice a dome in layers thin near its flat top and thick down its steep foot, and iron its top", async () => {
    const plain = await sliced(await document(dome("")));
    const varied = await sliced(await document(dome("variable_layers = True\n")));
    const ironed = await sliced(await document(dome("variable_layers = True\nironing = True\n")));
    expect(plain.plates[0].varied).toBeUndefined();
    // Within what the A1's nozzle lays, thinner and thicker than the process's 0.2 mm.
    const [thinnest, thickest] = varied.plates[0].varied!;
    expect(thinnest).toBeGreaterThanOrEqual(0.08);
    expect(thinnest).toBeLessThan(0.12);
    expect(thickest).toBeGreaterThan(0.22);
    expect(thickest).toBeLessThanOrEqual(0.28);
    // The slicer slices by the profile — a file it read no profile from
    // prints in exactly the plain dome's time — and irons the top.
    expect(varied.plates[0].seconds).toBeGreaterThan(plain.plates[0].seconds);
    expect(ironed.plates[0].seconds).toBeGreaterThan(varied.plates[0].seconds * 1.1);
  }, 120_000);

  it("take the printer's process of their layer height, and the nearest one's with the height set over it where none has it", async () => {
    const project = async (height: string) => {
      const file = await exportFile(await document(printed(`layer_height = ${height}\n`, cube20)), "3mf-bambu");
      return JSON.parse((await entryText((file as { body: Uint8Array }).body, "Metadata/project_settings.config"))!);
    };
    // The configuration's A1: Bambu's 0.12 mm process for it, unchanged.
    const fine = await project("0.12");
    expect([fine.print_settings_id, fine.different_settings_to_system[0]]).toEqual(["0.12mm Fine @BBL A1", ""]);
    // No process is 0.1 mm: the nearest, 0.12 mm Fine, with the height changed, as Bambu Studio keeps a project's change.
    const between = await project("0.1");
    expect([between.print_settings_id, between.layer_height, between.different_settings_to_system[0]]).toEqual(["0.12mm Fine @BBL A1", "0.1", "layer_height"]);
    // The slice is at the height asked, and takes longer than the standard 0.2 mm.
    const [thin, plain] = await Promise.all([sliced(await document(printed("layer_height = 0.1\n", cube20))), sliced(await document(py(cube20)))]);
    expect([thin.process, thin.layers.height, plain.layers.height]).toEqual(["0.12mm Fine @BBL A1", 0.1, 0.2]);
    expect(thin.plates[0].seconds).toBeGreaterThan(plain.plates[0].seconds * 1.3);
  }, 120_000);

  it("start from a Bambu project's settings: its presets for this printer, with the settings its maker changed, and the program's own over them", async () => {
    const filesId = await storeFiles("print-settings-file", new Map([["assets/box.3mf", (await bambuProject())]]));
    const program = (print: string) => printed(`slicer_settings = "assets/box.3mf"\n${print}`, `box = ${block(20)}\nbox.color = Color("#000000")\nshow(box)`);
    const projectOf = async (s: BuildState) => JSON.parse((await entryText(((await exportFile(s, "3mf-bambu")) as { body: Uint8Array }).body, "Metadata/project_settings.config"))!);
    const s = await document(program(""), filesId);
    // Made for a P1S, exported for the configuration's A1: the same process and filament for it, with the maker's changes, the TPU no piece uses left out.
    const project = await projectOf(s);
    expect([project.print_settings_id, project.filament_settings_id, project.different_settings_to_system]).toEqual(["0.16mm High Quality @BBL A1", ["Bambu PLA Matte @BBL A1"], ["bridge_no_support;initial_layer_print_height;seam_position", "filament_flow_ratio", ""]]);
    expect([project.seam_position, project.initial_layer_print_height, project.filament_flow_ratio]).toEqual(["back", "0.15", ["0.95"]]);
    // Sliced so, and the Print tab says where they came from.
    const slice = await sliced(s);
    expect([slice.process, slice.layers.height, slice.layers.first, slice.filaments]).toEqual(["0.16mm High Quality @BBL A1", 0.16, 0.15, ["Bambu PLA Matte @BBL A1"]]);
    expect(await printPlan(s)).toMatchObject({ printer: "Bambu Lab A1 0.4 nozzle", settings: { path: "assets/box.3mf", printer: "Bambu Lab P1S 0.4 nozzle", process: "0.16mm High Quality @BBL X1C" } });
    // Another layer height takes that height's process, the maker's other changes kept; a material is every filament's, without the maker's filament changes.
    const own = await projectOf(await document(program('layer_height = 0.2\nmaterial = "PETG"\n'), filesId));
    expect([own.print_settings_id, own.layer_height, own.seam_position, own.filament_settings_id, own.different_settings_to_system]).toEqual(["0.20mm Standard @BBL A1", undefined, "back", ["Bambu PETG HF @BBL A1"], ["bridge_no_support;initial_layer_print_height;seam_position", "", ""]]);
    // A file the project does not have refuses the export.
    expect(await exportFile(await document(program("").replace("box.3mf", "gone.3mf"), filesId), "3mf-bambu")).toEqual({ refused: 'slicer_settings = "assets/gone.3mf" names no file of the project: add the Bambu Studio project there, or name the one that is' });
  }, 120_000);

  it("measure walls by a Bambu project's layers, one no printer lays read as the standard ones", async () => {
    const thin = async (layer: string, shelf: number) => {
      const filesId = await storeFiles(`print-settings-layers-${layer}`, new Map([["assets/box.3mf", await bambuProject({ layer_height: layer })]]));
      const plan = await printPlan(await document(printed('slicer_settings = "assets/box.3mf"\n', `show(${block(20, 20, 6)} + Pos(10, 10, 3) * Box(24, 24, ${shelf}))`), filesId));
      if (!plan || !("plates" in plan)) throw new Error(JSON.stringify(plan));
      return plan.faults?.flatMap((f) => f.diagnostics.filter((d) => d.code === "thin-wall").map((d) => d.message));
    };
    // The build's own report has said it of the standard layers.
    for (const none of ["0", "-0.2", "0.005", "15"]) expect(await thin(none, 0.15), none).toBeUndefined();
    expect(await thin("0.16", 0.15)).toEqual([expect.stringMatching(/^a wall only 0\.15 mm thick .*thinner than one 0\.16 mm layer/)]);
    expect(await thin("0.16", 0.18)).toEqual([]);
    expect(await thin("0.9", 0.85)).toEqual([expect.stringMatching(/^a wall only 0\.85 mm thick .*thinner than one 0\.9 mm layer/)]);
  }, 120_000);

  it("measure walls by the thickest layer a Bambu project cuts a piece into, where it varies them or gives a range of heights its own", async () => {
    const boxed = async (name: string, box: { layers: string; range: string }, layer = "0.16") => {
      const filesId = await storeFiles(`print-settings-varied-${name}`, new Map([["assets/box.3mf", await bambuProject({ layer_height: layer }, box)]]));
      // The box where the file has it, a shelf round it 3 mm up.
      return document(printed('slicer_settings = "assets/box.3mf"\n', `show(Pos(118, 118, 0) * ${block(20)} + Pos(128, 128, 3) * Box(24, 24, 0.25))`), filesId);
    };
    const faults = async (s: PrintDoc) => {
      const plan = await printPlan(s);
      if (!plan || !("plates" in plan)) throw new Error(JSON.stringify(plan));
      return plan.faults?.flatMap((f) => f.diagnostics.filter((d) => d.code === "thin-wall").map((d) => d.message));
    };
    const thin = async (...of: Parameters<typeof boxed>) => faults(await boxed(...of));
    const [infill, thick] = [`<option opt_key="sparse_infill_density">50%</option>`, `<option opt_key="layer_height">0.28</option>`];
    const fails = [expect.stringMatching(/^a wall only 0\.25 mm thick .*thinner than one 0\.28 mm layer/)];
    expect(await thin("none", { layers: "", range: infill })).toEqual([]);
    expect(await thin("layers", { layers: "0.000000;0.150000;2.000000;0.280000;20.000000;0.280000", range: infill })).toEqual(fails);
    expect(await thin("range", { layers: "", range: thick })).toEqual(fails);
    // Where a piece has both, OrcaSlicer goes by its variable layers alone, but leaves those of two points unread: sliced, 165 layers and 112.
    expect(await thin("both", { layers: "0.000000;0.150000;10.000000;0.120000;20.000000;0.100000", range: thick })).toEqual([]);
    expect(await thin("two", { layers: "0.000000;0.150000;20.000000;0.100000", range: thick })).toEqual(fails);
    // A profile of no thickness it leaves unread too.
    expect(await thin("flat", { layers: "0.000000;0.000000;10.000000;0.000000;20.000000;0.000000", range: thick })).toEqual(fails);
    // A range that sets only its infill keeps the layers set of the piece alone, in the file as in the check.
    const fine: PrintDoc = { ...(await boxed("fine", { layers: "", range: infill }, "0.28")), printChoices: { pieces: { spacer: { changed: { layer_height: "0.12" } } } } };
    expect(await faults({ ...fine, printChoices: undefined })).toEqual(fails);
    expect(await faults(fine)).toEqual([]);
    const body = ((await bambuExport(fine)) as { file: Uint8Array }).file;
    expect(await entryText(body, "Metadata/layer_config_ranges.xml")).toContain('<range min_z="0" max_z="5"><option opt_key="layer_height">0.12</option><option opt_key="sparse_infill_density">50%</option></range>');
  }, 120_000);

  it("turn a piece over by what its filament holds up, whether the Print group, the piece or a Bambu project names it", async () => {
    // Sides that flare at 40°: they stand in PLA, and hang in TPU.
    const flared = (after = "") => `beam = extrude(make_face(Polyline((20, 0), (24, 0), (44, 16.78), (0, 16.78), close=True)), 20)\nbeam = Rot(90, 0, 0) * beam\n${after}show(beam)`;
    const turns = async (print: string, after?: string, filesId?: string) => {
      const plan = await printPlan(await document(printed(print, flared(after)), filesId));
      if (!plan || !("plates" in plan)) throw new Error(JSON.stringify(plan));
      return [plan.filaments.map((f) => f.material), plan.plates.flatMap((p) => p.turns).length];
    };
    const inTpu = await storeFiles("print-settings-tpu", new Map([["assets/box.3mf", await bambuProject({ filament_settings_id: ["Generic TPU", "Generic TPU"], filament_type: ["TPU", "TPU"] })]]));
    expect(await turns("")).toEqual([["PLA"], 0]);
    expect(await turns('material = "TPU"\n')).toEqual([["TPU"], 1]);
    expect(await turns("", 'beam.print_material = "TPU"\n')).toEqual([["TPU"], 1]);
    expect(await turns('slicer_settings = "assets/box.3mf"\n', "", inTpu)).toEqual([["TPU"], 1]);
    // Its own over the print's, which is the PLA loaded in the printer where the program names none, and beside a larger piece in that.
    expect(await turns('material = "PLA"\n', 'beam.print_material = "TPU"\n')).toEqual([["TPU"], 1]);
    const beside = 'beam.print_material, beam.label = "TPU", "beam"\nslab = Pos(80, 0, 0) * Box(60, 60, 40)\nslab.label = "slab"\nbeam = Compound(children=[slab, beam], label="kit")\n';
    expect(await turns("", beside)).toEqual([["PLA", "TPU"], 1]);
    // A ledge 4.5 mm out: PLA bridges it, and TPU sags.
    const ledge = async (own: string) => {
      const plan = await printPlan(await document(printed('material = "PLA"\n', `body = ${block(20)} + Pos(20, 0, 17) * ${block(4.5, 20, 3)}\n${own}show(body)`)));
      return plan && "plates" in plan && plan.plates[0].support.length;
    };
    expect([await ledge(""), await ledge('body.print_material = "TPU"\n')]).toEqual([0, 1]);
  }, 120_000);

  it("keep a Bambu project's plates for the pieces that stand where its objects did, with their names, own settings and volumes, what it ties to heights while they are as tall, and lay out the rest after them", async () => {
    const filesId = await storeFiles("print-settings-plates", new Map([["assets/box.3mf", (await bambuProject())]]));
    // The box drilled, the lid made 5 mm taller, and a new piece where the file has none.
    const s = await document(
      printed(
        'slicer_settings = "assets/box.3mf"\n',
        `pieces = Pos(118, 118, 0) * ${block(20)} - Pos(128, 128, 10) * Cylinder(3, 30) + Pos(425.2, 118, 0) * ${block(20, 20, 25)} + Pos(0, 400, 0) * ${block(10)}\npieces.color = Color("#000000")\nshow(pieces)`,
      ),
      filesId,
    );
    const plan = await printPlan(s);
    expect(plan && "plates" in plan && plan.plates.map((p) => p.pieces)).toEqual([["Box.stl"], ["Lid.stl"], ["part 3"]]);
    // The Print tab says what the taller lid lost.
    expect(plan && "plates" in plan && plan.settings?.notes).toEqual(["Lid.stl is not as tall as in the file, so its variable layers are left out"]);
    const body = ((await exportFile(s, "3mf-bambu")) as { body: Uint8Array }).body;
    const config = (await entryText(body, "Metadata/model_settings.config"))!;
    // Each plate of the file's keeps its name; the box its own infill and its support blocker, the lid its modifier.
    expect([...config.matchAll(/key="plater_name" value="([^"]+)"/g)].map((m) => m[1])).toEqual(["Box", "Lid"]);
    expect(config).toMatch(/<metadata key="name" value="Box.stl"\/><metadata key="extruder" value="1"\/><metadata key="sparse_infill_density" value="30%"\/>/);
    expect(config).toMatch(/subtype="support_blocker"><metadata key="name" value="Blocker"\/>/);
    expect(config).toMatch(/subtype="modifier_part"><metadata key="name" value="Dense"\/><metadata key="matrix" value="[^"]+"\/><metadata key="sparse_infill_density" value="80%"\/>/);
    // Where they stood on their plates, the A1's bed being the P1S's size: the box and the lid not moved; the new piece on a plate of its own.
    const moves = [...(await entryText(body, "3D/3dmodel.model"))!.matchAll(/<item [^>]*transform="1 0 0 0 1 0 0 0 1 ([^"]+)"/g)].map((m) => m[1]);
    expect(moves.slice(0, 2)).toEqual(["0 0 0", "0 0 0"]);
    // The box, as tall as in the file, keeps its variable layers, its range of heights and its plate's pause; the taller lid's variable layers are left out.
    const written = [...(await entryText(body, "3D/3dmodel.model"))!.matchAll(/<object id="\d+" name="([^"]+)" type="model"><components>/g)].map((m) => m[1]);
    expect((await entryText(body, "Metadata/layer_heights_profile.txt"))).toBe(`object_id=${written.indexOf("Box.stl") + 1}|0.000000;0.150000;20.000000;0.100000\n`);
    expect((await entryText(body, "Metadata/custom_gcode_per_layer.xml"))).toMatch(/<plate><plate_info id="1"\/><layer top_z="10" type="1" [^>]*\/><mode value="SingleExtruder"\/><\/plate>/);
    expect((await entryText(body, "Metadata/layer_config_ranges.xml"))).toBe(`<?xml version="1.0" encoding="utf-8"?>\n<objects><object id="${written.indexOf("Box.stl") + 1}"><range min_z="0" max_z="5"><option opt_key="layer_height">0.16</option><option opt_key="sparse_infill_density">50%</option></range></object></objects>`);
    // OrcaSlicer slices it so, a plate each.
    expect((await sliced(s)).plates).toHaveLength(3);
  }, 120_000);

  it("slice two pieces in two colors with supports on the same variable layers", async () => {
    // Without one profile for both, the prime tower is refused; with the
    // tree supports' default organic style, variable layers are.
    const two = await sliced(
      await document(
        printed(
          "supports = True\nvariable_layers = True\n",
          `dome = ${DOME}\ndome.color = Color("#ea5242")\ndome_tag = Pos(30.02, -2, 0) * ${block(4, 4, 4)}\ndome_tag.color = Color("#1a1a1a")\ndome_piece = Compound(children=[dome, dome_tag], label="dome")\ndome_piece.one_piece = True\npuck = Pos(45, 0, 2) * Cylinder(8, 4)\npuck.color = Color("#ea5242")\npuck_tag = Pos(53.02, -2, 0) * ${block(4, 4, 4)}\npuck_tag.color = Color("#1a1a1a")\npuck_piece = Compound(children=[puck, puck_tag], label="puck")\npuck_piece.one_piece = True\nshow(dome_piece, puck_piece)`,
        ),
      ),
    );
    expect(two.plates).toHaveLength(1);
    expect(two.filament.map((f) => f.color).sort()).toEqual(["#1a1a1a", "#ea5242"]);
    expect(two.plates[0].tower).toBeGreaterThan(0);
    expect(two.plates[0].varied![0]).toBeLessThan(0.2);
  }, 120_000);

  it("slice pieces with supports on standard layers apart by what their supports reach", async () => {
    // A ledge out of a wall: the organic supports under it, kept off the wall, stand on the bed 5 mm past it (like a case's side buttons reaching its bezel 5 mm away).
    const ledge = await sliced(await document(printed("supports = True\n", `show(${block(20, 40, 12)} + Pos(20, 0, 8) * ${block(4, 40, 2)}, Pos(40, 0, 0) * ${block(10, 40, 10)})`)));
    expect(ledge.plates).toHaveLength(1);
  }, 120_000);

  it("uses Generic filament presets when selected or when loaded spools are Generic, and defaults material from loaded spools", async () => {
    const projectOf = async (s: BuildState) => JSON.parse((await entryText(((await exportFile(s, "3mf-bambu")) as { body: Uint8Array }).body, "Metadata/project_settings.config"))!);
    const petgDoc = await document(printed('material = "PETG"\n', cube20));
    changeSetup((now) => ({ ...now, filamentProfile: "generic" }));
    try {
      const genericProject = await projectOf(petgDoc);
      expect([genericProject.filament_type, genericProject.filament_settings_id, genericProject.filament_ids]).toEqual([
        ["PETG"],
        ["Generic PETG @BBL A1"],
        ["GFG99"],
      ]);
      const genericSliced = await sliced(petgDoc);
      expect(genericSliced.filaments).toEqual(["Generic PETG @BBL A1"]);
      expect(genericSliced.filament[0]?.material).toBe("Generic PETG");
    } finally {
      changeSetup(({ filamentProfile: _, ...rest }) => rest);
    }

    // With no material in # [Print], a Bambu printer loaded with Generic PETG defaults to PETG + Generic PETG @BBL A1.
    const plainDoc = await document(py(`show(${block(20)})`));
    const prevStudio = process.env.BAMBU_STUDIO;
    process.env.BAMBU_STUDIO = "/fake/BambuStudio.conf";
    const peek = vi.spyOn(BAMBU_PRINTER, "peek").mockReturnValue({
      spools: [
        { slot: "1", material: "PETG", name: "PETG", preset: "Generic PETG", color: "#ffffff", trayIndex: 0 },
        { slot: "2", material: "PETG", name: "PETG", preset: "Generic PETG", color: "#000000", trayIndex: 1 },
      ],
    });
    try {
      const plan = await printPlan(plainDoc);
      expect(plan && "material" in plan && plan.material).toEqual({ value: "PETG", source: "loaded", profile: "generic" });
      const loadedProject = await projectOf(plainDoc);
      expect([loadedProject.filament_type, loadedProject.filament_settings_id, loadedProject.filament_ids]).toEqual([
        ["PETG"],
        ["Generic PETG @BBL A1"],
        ["GFG99"],
      ]);

      // Explicit Bambu profile overrides the loaded spool's Generic brand while keeping the loaded material.
      changeSetup((now) => ({ ...now, filamentProfile: "bambu" }));
      const bambuProject = await projectOf(plainDoc);
      expect([bambuProject.filament_type, bambuProject.filament_settings_id, bambuProject.filament_ids]).toEqual([
        ["PETG"],
        ["Bambu PETG HF @BBL A1"],
        ["GFG02"],
      ]);
    } finally {
      peek.mockRestore();
      if (prevStudio === undefined) delete process.env.BAMBU_STUDIO;
      else process.env.BAMBU_STUDIO = prevStudio;
      changeSetup(({ filamentProfile: _, ...rest }) => rest);
    }
  }, 120_000);
});

/**
 * check_print of a part whose slice is shorter than it: a 40 mm base,
 * a post and a fin across its top, 46 mm in all. A 0.3 mm fin is under one
 * extrusion line, and the slicer leaves it out, so the print ends at the
 * post's top; the same fin 1.2 mm thick prints whole, and is long enough
 * for each layer of it to cool.
 */
describe.skipIf(cannotRender() || cannotSlice())("check_print, of a part whose slice", () => {
  const holder = (fin: number) => py(`show(Pos(0, 0, 3) * Cylinder(20, 6) + Pos(0, 0, 23) * Cylinder(15, 34) + Pos(0, 0, 43) * Box(28, ${fin}, 6))`);
  const checked = async (code: string) => {
    const s = await getSession(`check-print-short-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    await mutateCode(s, () => code, "write program");
    const doc: Doc = { id: () => s.id, current: async () => s, link: (path) => `http://app.test${path}`, bring: async () => ({ error: "nothing is fetched here" }), asked: new Set() };
    return (await allCommands().check_print.run(doc, {})).lines;
  };

  it("leaves a thin fin out says so, with both heights and the wall that is too thin", async () => {
    expect(await checked(holder(0.3))).toContain("The slice is 40 mm tall, the part 46 mm: a 0.3 mm wall is too thin to print and is left out");
  }, 120_000);

  it("is whole says nothing of its height, and of the printer only that it was assumed, until the person picks theirs", async () => {
    expect(await checked(holder(1.2))).toEqual([
      expect.stringMatching(/^printable: watertight/),
      "printer: assumed, the Bambu Lab A1 0.4 nozzle: the person has not picked theirs — ask them which printer they have; they pick it on the Print tab, and the plates are laid out and sliced for it",
      expect.stringMatching(/^sliced: .* for the Bambu Lab A1 0\.4 nozzle /),
      "plates: 1",
    ]);
    changeSetup((now) => ({ ...now, printer: { name: "Bambu Lab P1S 0.4 nozzle" } }));
    try {
      expect(await checked(holder(1.2))).toEqual([expect.stringMatching(/^printable: watertight/), expect.stringMatching(/^sliced: .* for the Bambu Lab P1S 0\.4 nozzle /), "plates: 1"]);
    } finally {
      changeSetup(({ printer: _, ...rest }) => rest);
    }
  }, 240_000);
});

/**
 * A name tag's letters, raised 1 mm in a color of their own, so each glyph
 * is a solid of its own: the run finds them as the program's Text
 * (build123d/letters.py), so a stroke too thin to print is said as the size
 * the letters need, at the line that draws them, and a tag turned over
 * onto them as standing on them.
 */
describe.skipIf(cannotRender())("check_print, of letters", () => {
  const tag = (letters: string) => py(`plate = Box(60, 16, 2, align=(Align.CENTER, Align.CENTER, Align.MIN))
letters = ${letters}
letters.color = "#202020"
tag = Compound(children=[plate, letters], label="tag")
tag.one_piece = True
show(tag)`);
  const checked = async (code: string) => {
    const { report, build } = await buildPart({ code });
    const [printable] = await runChecks({ id: `letters-${Math.random().toString(36).slice(2, 8)}`, code, title: "Tag", history: [], report, shown: build }, new Set(["printable"]));
    return { report, printable };
  };

  it("too small says the size they need at the line that draws them, once however many solids they are, and a wall too thin beside them as the wall it is", async () => {
    const small = await checked(tag(`Pos(0, 0, 2) * extrude(Text("Anna", 4), amount=1)`));
    const said = { code: "small-letters", line: 5, message: expect.stringMatching(/^these letters are too small to print: make them at least 1[0-4] mm tall — a stroke only 0\.\d+ mm thick at \(.+\), thinner than one 0\.4 mm extrusion line, which a slicer leaves out; bolder letters can be smaller$/) };
    expect(small.printable).toMatchObject({ state: "failed", diagnostics: [said] });
    expect(small.report.diagnostics.filter((d) => /wall|letters/.test(d.code))).toEqual([expect.objectContaining(said)]);
    // Tall enough, they print.
    expect((await checked(tag(`Pos(0, 0, 2) * extrude(Text("Anna", 14), amount=1)`))).printable.state).toBe("passed");
    // A fin too thin beside them is said as the wall it is, where it is.
    const fin = await checked(py(`plate = Box(60, 16, 2, align=(Align.CENTER, Align.CENTER, Align.MIN)) + Pos(25, 0, 2) * Box(0.3, 10, 5, align=(Align.CENTER, Align.CENTER, Align.MIN))
show(plate + Pos(0, 0, 2) * extrude(Text("Anna", 4), amount=1))`));
    expect(fin.printable.diagnostics).toEqual([
      expect.objectContaining({ code: "thin-wall", at: [24.9, expect.any(Number), expect.any(Number)] }),
      expect.objectContaining({ code: "small-letters", line: 5 }),
    ]);
  }, 120_000);

  it("raised on the face the part lies on, the part stands on them; letters alone lie on them as they should", async () => {
    const under = await checked(tag(`Rot(180, 0, 0) * extrude(Text("Anna", 14), amount=1)`));
    expect(under.printable).toMatchObject({ state: "failed" });
    expect(under.printable.diagnostics.map((d) => d.code)).toContain("needs-support");
    expect(under.printable.diagnostics.find((d) => d.code === "letters-on-bed")).toMatchObject({
      line: 5,
      at: [expect.closeTo(0, 0), expect.closeTo(0, 0), -1],
      message: expect.stringMatching(/^the part stands on its raised letters at \(.+\), the rest of it in the air over them — put the letters on a face that is up, or lay the part on another face$/),
    });
    const alone = await checked(py(`show(extrude(Text("Anna", 14), amount=1))`));
    expect(alone.report.diagnostics.map((d) => d.code)).not.toContain("letters-on-bed");
    expect(alone.printable.state).toBe("passed");
  }, 120_000);

  it("in pockets cut wider than they are for room they do not need, say so once, and not of the slivers the gap leaves between a letter's arms; in pockets cut with themselves, nothing", async () => {
    const inlaid = (pocket: string) => checked(py(`word = Text("HOME", 15, font="Liberation Sans", font_style=FontStyle.BOLD)
plate = Box(60, 25, 4, align=(Align.CENTER, Align.CENTER, Align.MIN)) - Pos(0, 0, 2.8) * extrude(${pocket}, amount=2)
letters = Pos(0, 0, 2.8) * extrude(word, amount=1.2)
plate.color = Color("white")
letters.label, letters.color = "HOME letters", Color("#e0262b")
tag = Compound(children=[plate, letters], label="tag")
tag.one_piece = True
show(tag)`));
    const loose = await inlaid("offset(word, amount=0.1)");
    const printing = ({ report }: typeof loose) => report.diagnostics.filter((d) => d.category === "printing").map((d) => [d.code, d.message]);
    expect(printing(loose)).toEqual([["inlay-gap", expect.stringMatching(/^the pockets of its 4 inlays \(HOME letters\) leave a 0\.1 mm gap round them at \(.+\) — a piece and its inlays print in one go, so an inlay needs no room/)]]);
    expect(loose.printable).toMatchObject({ state: "passed", diagnostics: [] });
    expect(printing(await inlaid("word"))).toEqual([]);
  }, 120_000);

  it("curved bold Text inlaid flush into multiple one_piece pieces passes check_print without false 0.01 mm strokes or narrow-wall spam", async () => {
    const chips = py(`def chip(denom, x):
    txt = Text(denom, font_size=9, font="Liberation Sans", font_style=FontStyle.BOLD, align=(Align.CENTER, Align.CENTER))
    disc_2d = Circle(11) - txt
    body = Cylinder(19.5, 3.2, align=(Align.CENTER, Align.CENTER, Align.MIN)) - Pos(0, 0, 2.6) * Cylinder(11, 1.0, align=(Align.CENTER, Align.CENTER, Align.MIN))
    disc = Pos(0, 0, 2.6) * extrude(disc_2d, amount=0.6)
    num = Pos(0, 0, 2.6) * extrude(txt, amount=0.6)
    body.color = Color("#1B7340")
    disc.color = Color("#F3EFE6")
    num.color = Color("#1B7340")
    c = Compound(children=[body, disc, num], label=f"{denom} chip")
    c.one_piece = True
    return Pos(x, 0, 0) * c

show(Compound(children=[chip("25", -22), chip("100", 22)], label="chips"))`);
    const res = await checked(chips);
    expect(res.report.diagnostics.filter((d) => d.code === "narrow-wall" || d.code === "small-letters" || d.code === "thin-wall")).toEqual([]);
    expect(res.printable.diagnostics.filter((d) => d.code === "small-letters" || d.code === "thin-wall" || d.code === "open-surface")).toEqual([]);
    expect(res.printable.state).toBe("passed");
  }, 120_000);
});

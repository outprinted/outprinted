import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { block, py } from "../build123d/programs.testing";
import { buildPart } from "../kind.testing";
import { cannotRender } from "../../engine/build/runner";
import { entryText } from "../../shared/unzip.testing";
import { changeSetup } from "../../store/setup";
import { installed } from "../../testing/restart";
import type { PrintChoices } from "./choices";
import { presetNow, printPlan } from "./file";
import { type Changed, changedSaid, type ChoiceOption, choicesOf, FILAMENT_TABS, idle, NONE, type Option, optionOf, optionSaid, optionTakes, optionValue, PRINTER, PROCESS_TABS, settingTo } from "./options";
import written from "./options.json" with { type: "json" };
import { PRINTERS } from "./printers";
import { cannotSlice, slicedFile } from "./slice";

await installed();

/**
 * The settings a person may change on the Print tab: OrcaSlicer's own at the
 * release that ships, each taking the value it starts from and read by the
 * slicer itself at it, so a key the slicer does not know, or a value written
 * otherwise than its profiles write it, cannot pass for one.
 */
const process = PROCESS_TABS.flatMap((t) => t.groups.flatMap((g) => g.options));
const filament = FILAMENT_TABS.flatMap((t) => t.groups.flatMap((g) => g.options));
const at = (options: readonly Option[]): Changed => Object.fromEntries(options.map((o) => [o.key, o.otherwise]));
const START: Changed = { ...PRINTER, ...at(process), ...at(filament) };
/** The settings as they start, with `set` over them. */
const now = (set: Changed) => (key: string) => set[key] ?? START[key] ?? "";
const of = (key: string) => optionOf(key, "print") ?? optionOf(key, "piece") ?? optionOf(key, "filament");

describe("the settings", () => {
  it("are those of the OrcaSlicer that ships", () => {
    expect(written.version).toBe(readFileSync(new URL("../../../scripts/orcaslicer/.orcaslicer-version", import.meta.url), "utf8").trim());
    expect([process.length, filament.length].every((n) => n > 80)).toBe(true);
  });

  it("run nothing and write no G-code of the document's", () => {
    const keys = [...process, ...filament].map((o) => o.key);
    expect(keys.filter((k) => /gcode|script|process$/.test(k))).toEqual(["gcode_comments", "gcode_label_objects"]);
    // What is written as text is a template of angles or layers, in no sign that would end it where the slicer writes it.
    const text = [...process, ...filament].filter((o) => o.kind === "text");
    expect(text.map((o) => o.key)).toEqual(["sparse_infill_rotate_template", "solid_infill_rotate_template", "extra_solid_infills"]);
    for (const o of text) expect([optionValue(o, "0,+45,90#3"), optionValue(o, ""), optionValue(o, "0\nM104 S300"), optionValue(o, "{if 1}"), optionValue(o, "0;1"), optionValue(o, "9".repeat(501))]).toEqual(["0,+45,90#3", "", undefined, undefined, undefined, undefined]);
  });

  it("are each set once, and start from a value they take, as the profiles write it", () => {
    for (const options of [process, filament]) {
      expect(new Set(options.map((o) => o.key)).size).toBe(options.length);
      for (const o of options) expect([o.key, optionValue(o, o.otherwise)]).toEqual([o.key, o.otherwise]);
    }
  });

  it("read a number as the profiles write it, and refuse what they do not take", () => {
    const read = (key: string, ...typed: string[]) => typed.map((v) => optionValue(of(key)!, v));
    expect(read("layer_height", " 0.20 ", "2", "15%", "0,2", "")).toEqual(["0.2", undefined, undefined, undefined, undefined]);
    expect(read("sparse_infill_density", "30", "30%", "130")).toEqual(["30%", "30%", undefined]);
    expect(read("wall_loops", "3", "2.5", "-1")).toEqual(["3", undefined, undefined]);
    expect(read("outer_wall_line_width", "0.45", "110%", "11", "1100%")).toEqual(["0.45", "110%", undefined, undefined]);
    expect(read("fan_min_speed", "40")).toEqual(["40"]);
    // The slicer would heat a nozzle to 1500 °C, and a build plate to 300 °C.
    const heats = [...process, ...filament].filter((o) => o.kind === "number" && o.unit === "°C" && o.key !== "temperature_vitrification");
    expect(heats.length).toBeGreaterThan(15);
    for (const o of heats) expect([o.key, optionValue(o, o.key.includes("plate") ? "121" : "351"), optionValue(o, "1500")]).toEqual([o.key, undefined, undefined]);
    // Of a filament, one of the printer's settings may be none of its own.
    expect(read("filament_retraction_length", "0.8", "nil")).toEqual(["0.8", "nil"]);
    expect([optionValue(of("filament_wipe")!, "nil"), optionValue(of("wall_loops")!, "nil")]).toEqual(["nil", undefined]);
  });

  it("say what they take and what they are", () => {
    const takes = (key: string) => optionTakes(of(key)!);
    expect(["layer_height", "sparse_infill_density", "wall_loops", "outer_wall_line_width", "support_interface_bottom_layers", "filament_wipe", "ironing_pattern"].map(takes)).toEqual([
      "0.04 to 0.36 mm",
      "0 to 100%",
      "a whole number, 0 to 1000",
      "0 to 10 mm, or a share as 50%",
      "a whole number, 0 layers or more, or -1 for “Auto”",
      "1 for on, 0 for off, or nil for the printer's",
      "one of rectilinear, concentric",
    ]);
    const said = (key: string, value: string) => optionSaid(of(key)!, value);
    expect([said("layer_height", "0.2"), said("fan_min_speed", "40"), said("infill_direction", "45"), said("support_interface_bottom_layers", "-1"), said("seam_position", "aligned_back"), said("filament_wipe", NONE)]).toEqual(["0.2 mm", "40%", "45°", "Auto", "Aligned back", "the printer's"]);
    // A label several share goes under its group's, as one of a single word does, and layers are counted once.
    expect(changedSaid({ wall_loops: "4", outer_wall_line_width: "0.5", outer_wall_speed: "120", top_shell_layers: "5", overhang_reverse: "1", filament_flow_ratio: "0.97" }, "print")).toEqual(["Wall loops 4", "Outer wall line width 0.5 mm", "Outer wall speed 120 mm/s", "Top shell layers 5", "Overhang reverse On"]);
    expect(changedSaid({ nozzle_temperature: "230", close_fan_the_first_x_layers: "1", filament_retraction_length: "0.6", filament_wipe: "1" }, "filament")).toEqual(["Nozzle temperature 230 °C", "Close fan the first x layers 1", "Retraction length 0.6 mm", "Retraction: Wipe On"]);
  });

  it("of the whole print alone are no piece's own, and what is flushed into a piece is no print's", () => {
    const whole = process.filter((o) => o.print);
    expect(whole.length).toBeGreaterThan(0);
    for (const o of whole) expect([o.key, optionOf(o.key, "piece")]).toEqual([o.key, undefined]);
    expect(optionOf("wall_loops", "piece")).toBeDefined();
    expect([optionOf("flush_into_objects", "piece")?.key, optionOf("flush_into_objects", "print")]).toEqual(["flush_into_objects", undefined]);
  });
});

describe("which settings do anything", () => {
  it("goes by settings there are", () => {
    const read = new Set<string>();
    // Of each side of every rule: where all is on, off, as it starts, and of no value.
    for (const value of [() => "1", () => "0", now({}), () => ""]) for (const o of [...process, ...filament]) idle(o.key, (key) => (read.add(key), value(key)));
    expect(read.size).toBeGreaterThan(50);
    expect([...read].filter((key) => !of(key) && !(key in PRINTER) && key !== "curr_bed_type")).toEqual([]);
  });

  it("goes by the others as they are", () => {
    const uses = (set: Changed, ...keys: string[]) => keys.filter((key) => !idle(key, now(set)));
    expect(uses({}, "layer_height", "support_type", "raft_contact_distance")).toEqual(["layer_height"]);
    // A tree's settings are of its kind: the organic one's, or the others'.
    const trees = ["tree_support_branch_angle", "tree_support_branch_angle_organic", "bridge_no_support", "max_bridge_length"];
    expect(uses({ enable_support: "1" }, ...trees)).toEqual(["bridge_no_support"]);
    expect(uses({ enable_support: "1", support_type: "tree(auto)" }, ...trees)).toEqual(["tree_support_branch_angle_organic", "max_bridge_length"]);
    expect(uses({ enable_support: "1", support_type: "tree(auto)", support_style: "tree_slim" }, ...trees)).toEqual(["tree_support_branch_angle", "max_bridge_length"]);
    // One that waits on another that itself does nothing does nothing.
    expect(uses({ support_ironing: "1" }, "support_ironing", "support_ironing_flow")).toEqual([]);
    expect(uses({ sparse_infill_density: "0%", sparse_infill_pattern: "gyroid", top_shell_layers: "0", bottom_shell_layers: "0" }, "sparse_infill_pattern", "gyroid_optimized", "infill_wall_overlap", "wall_loops")).toEqual(["wall_loops"]);
  });

  it("goes by the printer and the plate it prints on", () => {
    const keys = ["timelapse_type", "wipe_tower_bridging", "default_jerk", "default_junction_deviation", "accel_to_decel_enable", "long_retractions_when_ec", "filament_loading_speed", "textured_plate_temp", "cool_plate_temp"];
    const uses = (printer: Changed) => keys.filter((key) => !idle(key, now({ enable_prime_tower: "1", ...printer })));
    expect(uses({ printer_model: "Bambu Lab H2D", nozzle_diameter: "0.4,0.4", curr_bed_type: "Textured PEI Plate" })).toEqual(["timelapse_type", "default_jerk", "long_retractions_when_ec", "textured_plate_temp"]);
    expect(uses({ printer_model: "MK4S", gcode_flavor: "marlin2", curr_bed_type: "Cool Plate" })).toEqual(["wipe_tower_bridging", "default_junction_deviation", "filament_loading_speed", "cool_plate_temp"]);
    expect(uses({ printer_model: "Voron 2.4 350", gcode_flavor: "klipper" })).toEqual(["wipe_tower_bridging", "default_jerk", "accel_to_decel_enable", "filament_loading_speed"]);
  });

  it("goes for the choices of one, too", () => {
    const choices = (key: string, set: Changed) => choicesOf(of(key) as ChoiceOption, now(set)).map(([value]) => value);
    expect(choices("support_style", {})).toEqual(["default", "grid", "snug"]);
    expect(choices("support_style", { support_type: "tree(auto)" })).toEqual(["default", "organic", "tree_slim", "tree_strong", "tree_hybrid"]);
    expect(choices("wipe_tower_wall_type", { printer_model: "Bambu Lab A1" })).toEqual(["rectangle", "rib"]);
    expect(choices("wipe_tower_wall_type", { printer_model: "MK4S" })).toEqual(["rectangle", "cone", "rib"]);
  });
});

describe("a setting put to a value", () => {
  /** `key` put to `value` over what the person set already. */
  const to = (key: string, value: string | null, own: Changed = {}) => settingTo(key, value, now(own), now({}));

  it("is set alone where nothing goes with it", () => {
    expect(to("wall_loops", "3")).toEqual({ wall_loops: "3" });
    expect(to("wall_loops", null, { wall_loops: "3" })).toEqual({ wall_loops: null });
  });

  it("brings no value the settings beside it do not take", () => {
    // Whatever the others are, so each is brought.
    const any = () => "?";
    const brought = process.flatMap((o) => (o.kind === "choice" ? o.choices.map(([value]) => value) : ["0", "1"]).flatMap((value) => Object.entries(settingTo(o.key, value, any, any)).filter(([key]) => key !== o.key)));
    expect(brought.length).toBeGreaterThan(10);
    for (const [key, value] of brought) expect([key, optionValue(of(key)!, value!)]).toEqual([key, value]);
  });

  it("brings what a spiral vase takes, of it only what is otherwise, and takes it back", () => {
    const vase = { spiral_mode: "1", wall_loops: "1", top_shell_layers: "0", sparse_infill_density: "0%" };
    expect(to("spiral_mode", "1")).toEqual(vase);
    expect(to("spiral_mode", "1", { enable_support: "1" })).toEqual({ ...vase, enable_support: null });
    const back = to("spiral_mode", null, vase);
    expect(Object.keys(vase).map((key) => back[key])).toEqual([null, null, null, null]);
    // What the person set otherwise since is theirs.
    expect(to("spiral_mode", null, { ...vase, wall_loops: "2" })).not.toHaveProperty("wall_loops");
  });

  it("keeps the support's style to its type", () => {
    expect(to("support_type", "tree(auto)", { support_style: "snug" })).toEqual({ support_type: "tree(auto)", support_style: null });
    expect(to("support_type", "tree(auto)", {})).toEqual({ support_type: "tree(auto)" });
    expect(to("support_type", null, { support_type: "tree(auto)", support_style: "tree_slim" })).toEqual({ support_type: null, support_style: null });
  });

  it("leaves what the person set beside it where they do not clash", () => {
    expect(to("sparse_infill_pattern", "gyroid", { fill_multiline: "3" })).toEqual({ sparse_infill_pattern: "gyroid" });
    expect(to("sparse_infill_pattern", "line", { fill_multiline: "3" })).toEqual({ sparse_infill_pattern: "line", fill_multiline: null });
    expect(to("alternate_extra_wall", "1")).toEqual({ alternate_extra_wall: "1", ensure_vertical_shell_thickness: "ensure_moderate" });
    expect(to("alternate_extra_wall", "1", { ensure_vertical_shell_thickness: "none" })).toEqual({ alternate_extra_wall: "1" });
  });
});

describe.skipIf(!!cannotRender() || !!cannotSlice())("the slicer", () => {
  /** A cube in `material` for the printer the profiles name `name`: its plan, and each setting as the slicer writes it at the end of its G-code, a filament's the first one's. */
  async function slicedOn(name: string, printChoices: PrintChoices = {}, material = "PLA") {
    changeSetup((now) => ({ ...now, printer: { name } }));
    try {
      const code = py(`cube = ${block(20, 20, 5)}\ncube.color = Color("#3d5a80")\nshow(cube)`, `# [Print]\nmaterial = "${material}"\n# [Hidden]`);
      const { report, build } = await buildPart({ code });
      const doc = { id: `settings ${name}`, code, title: "Cube", history: [], report, shown: build, printChoices };
      const [plan, made] = [await printPlan(doc), await slicedFile(doc, 1)];
      if (!plan || !("plates" in plan) || !("bytes" in made)) throw new Error(`${name}: ${JSON.stringify([plan, made])}`);
      const gcode = (await entryText(made.bytes, "Metadata/plate_1.gcode"))!;
      return { plan, set: new Map([...gcode.matchAll(/^; (\w+) = (.*)$/gm)].map(([, key, value]) => [key!, value!.split(",")[0]!])) };
    } finally {
      changeSetup(({ printer: _, ...rest }) => rest);
    }
  }
  const ofPrint = process.filter((o) => optionOf(o.key, "print"));

  it("reads every setting as it is changed, of the whole print and of a filament", async () => {
    // A filament's own of the printer's and the process's settings are what those have: the slicer writes none it is left without.
    const its = Object.fromEntries(filament.map((o) => [o.key, o.own ? START[o.key.slice("filament_".length)]! : o.otherwise]));
    const { set } = await slicedOn("Bambu Lab A1 0.4 nozzle", { changed: at(ofPrint), filaments: { "PLA #3D5A80": { changed: its } } });
    const changed = { ...at(ofPrint), ...its };
    expect(Object.keys(changed).map((key) => [key, set.get(key)])).toEqual(Object.entries(changed));
  }, 60_000);

  it("starts each from what the page shows of the presets, for every printer", async () => {
    const differ: string[] = [];
    // The A2L is none of the profiles' yet.
    for (const { name } of PRINTERS.filter((p) => p.model !== "A2L")) {
      const { plan, set } = await slicedOn(name);
      changeSetup((now) => ({ ...now, printer: { name } }));
      const preset = { ...(await presetNow("process", plan.process!.name)), ...(await presetNow("filament", plan.filaments[0]!.preset)) };
      for (const o of [...ofPrint, ...filament]) {
        const shown = preset[o.key] ?? o.otherwise;
        const read = (v = "") => optionValue(o, v) ?? (o.kind === "number" ? `${Number.parseFloat(v)}` : v);
        // A print in one filament has no prime tower, and the slicer's finest resolution is a thousandth.
        const other = { enable_prime_tower: "0", resolution: shown === "0" ? "0.001" : undefined }[o.key] ?? shown;
        if (other !== NONE && read(set.get(o.key)) !== read(other)) differ.push(`${name}: ${o.key} is shown as ${shown} and sliced as ${set.get(o.key)}`);
      }
    }
    changeSetup(({ printer: _, ...rest }) => rest);
    expect(differ).toEqual([]);
  }, 120_000);

  it("takes a change of one that the preset writes by the name it had", async () => {
    const chamber = await slicedOn("Bambu Lab H2D 0.4 nozzle", { filaments: { "ASA #3D5A80": { changed: { chamber_temperature: "45" } } } }, "ASA");
    expect(chamber.set.get("chamber_temperature")).toBe("45");
    const walls = await slicedOn("Prusa MK3S 0.4 nozzle", { changed: { is_infill_first: "0" } });
    expect([walls.set.get("is_infill_first"), walls.set.get("wall_sequence")]).toEqual(["0", "outer wall/inner wall"]);
  }, 60_000);
});

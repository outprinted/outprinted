import { describe, expect, it, vi } from "vitest";
import { bambuExport, printPlan } from "./file";
import { OWN_UNSLICED } from "./chosen";
import { runChecks } from "../../engine/checks/verify";
import { printJobs } from "./jobs";
import { entryText } from "../../shared/unzip.testing";
import { buildPart } from "../kind.testing";
import { cannotRender } from "../../engine/build/runner";
import type { BuildState } from "../../engine/build/state";
import { installed } from "../../testing/restart";
import { block, py } from "../build123d/programs.testing";
import { changeSetup } from "../../store/setup";
import type { PrintChoices } from "./choices";

await installed();

describe.skipIf(cannotRender())("the Print tab's plan", () => {
  it("is worked out once per build, and again when the document is renamed, since a one-piece part is named after it", async () => {
    const code = py(`show(${block(20, 20, 5)})`);
    const { report, build } = await buildPart({ code });
    const s: BuildState = { id: "plan", code, title: "Plate", history: [], report, shown: build };
    const asked = vi.spyOn(printJobs, "inBox");
    const planned = () => asked.mock.calls.filter(([job]) => job === "printPlanOf").length;
    try {
      const plan = await printPlan(s);
      expect(plan && "plates" in plan && plan.plates.map((p) => p.pieces)).toEqual([["Plate"]]);
      expect(await printPlan(s)).toEqual(plan);
      expect(planned()).toBe(1);
      s.title = "Tile";
      const renamed = await printPlan(s);
      expect(renamed && "plates" in renamed && renamed.plates.map((p) => p.pieces)).toEqual([["Tile"]]);
      expect(planned()).toBe(2);
    } finally {
      asked.mockRestore();
    }
  });

  it("is laid out for the default printer, assumed, until the person picks theirs, and then for theirs, on its bed", async () => {
    const code = py(`show(${block(20, 20, 5)})`);
    const { report, build } = await buildPart({ code });
    const s: BuildState = { id: "picked", code, title: "Plate", history: [], report, shown: build };
    expect(await printPlan(s)).toMatchObject({ printer: "Bambu Lab A1 0.4 nozzle", bed: [256, 256, 256], assumed: true });
    changeSetup((now) => ({ ...now, printer: { name: "Bambu Lab P1S 0.4 nozzle" } }));
    try {
      const plan = await printPlan(s);
      expect(plan).toMatchObject({ printer: "Bambu Lab P1S 0.4 nozzle", bed: [256, 256, 250] });
      expect(plan && "assumed" in plan).toBe(false);
    } finally {
      changeSetup(({ printer: _, ...rest }) => rest);
    }
  });

  it("is laid out by what the person set of it, each piece and filament with what the program asks of it under that, and not again for what moves nothing", async () => {
    const code = py(`arm = ${block(20, 20, 5)}\narm.label, arm.color = "arm", Color("#3d5a80")\npin = Pos(40, 0, 0) * ${block(10, 10, 8)}\npin.label, pin.color = "pin", Color("#3d5a80")\nshow(arm, pin)`, "# [Print]\nwalls_arm = 4\ninfill = 25\n# [Hidden]");
    const { report, build } = await buildPart({ code });
    const plan = (printChoices?: PrintChoices) => printPlan({ id: "set", code, title: "Set", history: [], report, shown: build, printChoices });
    expect(await plan()).toMatchObject({
      process: { name: "0.20mm Standard @BBL A1", height: 0.2, first: 0.2 },
      asked: { sparse_infill_density: "25%" },
      filaments: [{ key: "PLA #3D5A80", color: "#3D5A80", material: "PLA", preset: "Bambu PLA Basic @BBL A1", asked: {}, plates: [0] }],
      pieces: [{ key: "arm", name: "arm", asked: { wall_loops: "4" }, plates: [0] }, { key: "pin", name: "pin", asked: {}, plates: [0] }],
      plates: [{ pieces: ["arm", "pin"] }],
    });
    expect(await plan({ process: "0.12mm Fine @BBL A1", changed: { initial_layer_print_height: "0.24" }, pieces: { pin: { plate: 2 } }, filaments: { "PLA #3D5A80": { preset: "Bambu PLA Matte @BBL A1" } } })).toMatchObject({
      process: { name: "0.12mm Fine @BBL A1", height: 0.12, first: 0.24 },
      filaments: [{ preset: "Bambu PLA Matte @BBL A1", plates: [0, 1] }],
      pieces: [{ key: "arm", plates: [0] }, { key: "pin", plates: [1] }],
      plates: [{ pieces: ["arm"] }, { pieces: ["pin"] }],
    });
    const asked = vi.spyOn(printJobs, "inBox");
    try {
      await plan({ bed: "Cool Plate", changed: { wall_loops: "3" }, pieces: { pin: { changed: { sparse_infill_density: "40%" } } }, filaments: { "PLA #3D5A80": { changed: { nozzle_temperature: "230" } } } });
      expect(asked).not.toHaveBeenCalled();
    } finally {
      asked.mockRestore();
    }
  });

  it("prints with the nearest of the printer's own presets where one was picked for another printer, and with the one picked once that is the printer again", async () => {
    const code = py(`show(${block(20, 20, 5)})`);
    const { report, build } = await buildPart({ code });
    const printChoices: PrintChoices = { process: "0.12mm Fine @BBL A1", filaments: { "PLA #C8CCD4": { preset: "Bambu PLA Matte @BBL A1" } } };
    const plan = () => printPlan({ id: "elsewhere", code, title: "Plate", history: [], report, shown: build, printChoices });
    const picked = { process: { name: "0.12mm Fine @BBL A1", height: 0.12 }, filaments: [{ preset: "Bambu PLA Matte @BBL A1" }] };
    expect(await plan()).toMatchObject(picked);
    changeSetup((now) => ({ ...now, printer: { name: "Bambu Lab H2D 0.4 nozzle" } }));
    try {
      expect(await plan()).toMatchObject({ process: { name: "0.12mm Fine @BBL H2D", height: 0.12 }, filaments: [{ preset: "Bambu PLA Matte @BBL H2D" }] });
    } finally {
      changeSetup(({ printer: _, ...rest }) => rest);
    }
    expect(await plan()).toMatchObject(picked);
  });

  it("is laid out on the bed of another printer, given by its bed alone: a piece larger than it said, the file one of no printer's, and nothing sliced", async () => {
    const code = py(`a = ${block(200, 40, 20)}\na.label = "rail"\nb = Pos(0, 60, 0) * ${block(100, 100, 10)}\nb.label = "plate"\nshow(a, b)`);
    const { report, build } = await buildPart({ code });
    const s: BuildState = { id: "own", code, title: "Rail", history: [], report, shown: build };
    changeSetup((now) => ({ ...now, printer: { bed: [180, 180, 180] } }));
    try {
      const plan = await printPlan(s);
      expect(plan).toMatchObject({ printer: "Another printer", bed: [180, 180, 180], own: true, oversize: ["rail, 200 × 40 × 20 mm, is larger than your printer prints (180 × 180 × 180 mm), so no plate holds it — split it, or turn it to fit"] });
      const made = await bambuExport(s);
      const project = made && "file" in made ? JSON.parse((await entryText(made.file, "Metadata/project_settings.config"))!) : {};
      expect([project.layer_height, project.printer_settings_id, project.print_settings_id]).toEqual([undefined, undefined, undefined]);
      const [checked] = await runChecks(s, new Set(["printable"]));
      expect([checked.state, checked.diagnostics.map((d) => d.message)]).toEqual(["failed", [expect.stringMatching(/^rail, 200 × 40 × 20 mm, is larger than your printer prints/)]]);

      changeSetup((now) => ({ ...now, printer: { bed: [220, 220, 250] } }));
      const fits = await printPlan(s);
      expect(fits).toMatchObject({ printer: "Another printer", bed: [220, 220, 250], own: true, oversize: [] });
      expect(await runChecks(s, new Set(["printable"]))).toEqual([{ check: "printable", state: "passed", diagnostics: [], detail: `not sliced: ${OWN_UNSLICED}` }]);
    } finally {
      changeSetup(({ printer: _, ...rest }) => rest);
    }
  });

  it("says where on the part, as it is built, each piece the slicer wants supports for starts in the air", async () => {
    // Two walls and a roof standing 5 mm up, and under the roof's middle a block starting 6 mm above the walls' feet.
    const at = (x: number, y: number, z: number, b: string) => `Pos(${x}, ${y}, ${z}) * ${b}`;
    const code = py(`show(${[at(0, 0, 5, block(2, 20, 12)), at(18, 0, 5, block(2, 20, 12)), at(0, 0, 17, block(20, 20, 2)), at(8, 8, 11, block(4, 4, 6))].join(" + ")})`);
    const { report, build } = await buildPart({ code });
    const plan = await printPlan({ id: "spots", code, title: "Bridge", history: [], report, shown: build });
    expect(plan && "plates" in plan && plan.plates[0].support[0].said).toMatch(/^The slicer will want supports for Bridge: .*at 6\.2 mm a 16 mm² piece starts in the air/);
    expect(plan && "plates" in plan && plan.plates[0].support[0]).toMatchObject({ piece: "bridge", at: { at: [10, 10, 11.2], name: "starts on air" } });
  });
});

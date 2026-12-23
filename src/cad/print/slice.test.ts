import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zip } from "@platform/shared/zip.ts";
import { unzip } from "../../shared/unzip.testing";
import { describe, expect, it, vi } from "vitest";
import * as box from "../../engine/build/box";
import { written } from "../../engine/build/held";
import * as blobs from "../../store/blobs";
import { cannotSlice, sliceOf } from "./slice";
import { slicesIn, type Slicing } from "./sliced";
import { buildPart } from "../kind.testing";
import { cannotRender } from "../../engine/build/runner";
import type { BuildState } from "../../engine/build/state";
import { installed } from "../../testing/restart";
import { block, py } from "../build123d/programs.testing";
import { changeSetup } from "../../store/setup";
import { BAMBU_LAB, PRINTERS } from "./printers";
import { printJobs } from "./jobs";
import { wholeSlice } from "./jobs.testing";
import { slicerRelease } from "./file";
import type { PrintChoices } from "./choices";

await installed();

/**
 * The Bambu 3MF sliced for the configuration's printer (the A1). OrcaSlicer's
 * command line takes filaments loaded under one preset name for one spool,
 * and then slices with no prime tower and no purge between them: two colors
 * of Bambu PLA Basic came out as if printed in one.
 */
describe.skipIf(cannotRender() || cannotSlice())("a part sliced", () => {
  const document = async (code: string, printChoices?: PrintChoices) => {
    const { report, build } = await buildPart({ code });
    return { id: "slice", code, title: "Two cubes", history: [], report, shown: build, printChoices } satisfies BuildState & { printChoices: unknown };
  };
  const slicing = async (code: string, asked?: { again: boolean }): Promise<Slicing> => sliceOf(await document(code), asked);
  type Whole = ReturnType<typeof wholeSlice>;
  const sliced = async (code: string): Promise<Whole> => wholeSlice(await slicing(code));
  const total = (s: Whole) => s.filament.reduce((n, f) => n + f.grams, 0);
  /** Wait for what was kept without anybody waiting (slice.ts keeps it beside the build, outputs.ts keepBeside), so the next build can find it. */
  const keeping = () => {
    const kept = vi.spyOn(blobs, "putBlob");
    return async () => {
      await Promise.all(kept.mock.results.map((r) => r.value));
      kept.mockRestore();
    };
  };
  /** One multi-color piece of adjacent 15 × 15 × `z` blocks spaced 2 mm apart and tied by a 0.4 mm base strip so they slice as one object with identical walls in one or many colors. */
  const multicolor = (colors: string[], z = 15, head = "") =>
    py(
      `${colors.map((c, i) => `c${i} = Pos(${i * 17}, 0, 0) * ${block(15, 15, z)}${i === 0 && colors.length > 1 ? ` + Pos(15, 7, 0) * ${block((colors.length - 1) * 17 - 15 + 0.02, 1, 0.4)}` : ""}\nc${i}.color = Color("${c}")`).join("\n")}\npiece = Compound(children=[${colors.map((_, i) => `c${i}`).join(", ")}], label="piece")\npiece.one_piece = True\nshow(piece)`,
      head,
    );
  const separateCubes = (a: string, b: string) => py(`a = ${block(15)}\na.color = Color("${a}")\nb = Pos(25, 0, 0) * ${block(15)}\nb.color = Color("${b}")\nshow(a, b)`);

  it("prints each color on its own filament, and counts the purge between them and the prime tower", async () => {
    const two = await sliced(multicolor(["#ea5242", "#1a1a1a"]));
    const one = await sliced(multicolor(["#ea5242", "#ea5242"]));
    expect(two.filament.map((f) => f.color).sort()).toEqual(["#1a1a1a", "#ea5242"]);
    expect(one.filament.map((f) => f.color)).toEqual(["#ea5242"]);
    // The same plastic in the cubes; a filament change every layer, and the tower, on top.
    expect(total(two)).toBeGreaterThan(total(one) + 3);
    expect(two.plates).toHaveLength(1);
    expect(two.plates[0].seconds).toBeGreaterThan(one.plates[0].seconds);
    expect([two.printer, two.bed]).toEqual(["Bambu Lab A1 0.4 nozzle", "Textured PEI Plate"]);
    // Read from the G-code (changesOf): a swap on every layer the two share,
    // and what the second color adds to the same cubes is the flush and the
    // prime tower, to the slicer's own hundredths of a gram.
    expect(one.plates[0]).toMatchObject({ swaps: 0, flushed: 0, tower: 0 });
    expect(two.plates[0].swaps).toBe(Math.round(15 / two.layers.height));
    expect(two.plates[0].flushed).toBeGreaterThan(1);
    expect(two.plates[0].tower).toBeGreaterThan(1);
    expect(total(two) - two.plates[0].flushed - two.plates[0].tower).toBeCloseTo(total(one), 1);
  }, 60_000);

  it("splits separate monochrome pieces of different colors onto single-color plates with zero swaps and zero purge waste", async () => {
    const split = await sliced(separateCubes("#ea5242", "#1a1a1a"));
    const same = await sliced(separateCubes("#ea5242", "#ea5242"));
    expect(split.filament.map((f) => f.color).sort()).toEqual(["#1a1a1a", "#ea5242"]);
    expect(split.plates).toHaveLength(2);
    expect(same.plates).toHaveLength(1);
    for (const plate of split.plates) expect(plate).toMatchObject({ swaps: 0, flushed: 0, tower: 0 });
    // Two single-color plates add only the second plate's start prime line (~0.06 g), with no swap or tower waste.
    expect(Math.abs(total(split) - total(same))).toBeLessThan(0.2);
  }, 60_000);

  it("keeps the prime tower clear of the pieces however many filaments the plate changes between", async () => {
    // The tower is a square whose area grows with what each layer's changes purge into it: 30 mm with its brim
    // for two colors, 49 for five, which crossed the first cube where every plate kept it 45.
    const colors = ["#e63946", "#f1faee", "#a8dadc", "#457b9d", "#1d3557"];
    const five = await sliced(multicolor(colors, 10));
    expect(five.filament.map((f) => f.color).sort()).toEqual([...colors].sort());
    // Four changes on each of the cubes' 50 layers.
    expect(five.plates[0].swaps).toBe(200);
  }, 60_000);

  /** What slicing `code` for the printer named `name` comes to, the printer picked for it alone. */
  const slicedFor = async (name: string, code: string): Promise<Slicing> => {
    changeSetup((now) => ({ ...now, printer: { name } }));
    try {
      return await slicing(code);
    } finally {
      changeSetup(({ printer: _, ...rest }) => rest);
    }
  };

  it("slices for each printer the person may pick, of every make, in each material, each its own filament, but the A2L, which OrcaSlicer's profiles do not have yet", async () => {
    const said: Array<{ model: string; material: string; words: string; wanted: string }> = [];
    for (const printer of PRINTERS)
      for (const [material, preset] of Object.entries(printer.filaments)) {
        const made = await slicedFor(printer.name, py(`show(${block(10)})`, `# [Print]\nmaterial = "${material}"\n# [Hidden]`));
        said.push({ model: printer.model, material, words: "plates" in made ? `${made.printer}: ${wholeSlice(made).filament.map((f) => f.material).join(", ")}` : JSON.stringify(made), wanted: `${printer.name}: ${preset.split(" @")[0]}` });
      }
    expect(said.filter((s) => s.model !== "A2L" && s.words !== s.wanted)).toEqual([]);
    expect(said.filter((s) => s.model === "A2L").map((s) => s.words)).toEqual(Array(4).fill(expect.stringMatching(/have no printer preset \\"Bambu Lab A2L 0\.4 nozzle\\"/)));
  }, 600_000);

  it("slices a cube for a printer of each other make, with its own process, in the time and grams its G-code says", async () => {
    const makes = [...new Set(PRINTERS.map((p) => p.make))].filter((m) => m !== BAMBU_LAB);
    expect(makes).toEqual(["Prusa", "Voron", "Creality", "Anycubic", "Elegoo"]);
    for (const make of makes) {
      const printer = PRINTERS.find((p) => p.make === make);
      const made = wholeSlice(await slicedFor(printer!.name, py(`show(${block(20)})`)));
      expect([made.printer, made.process]).toEqual([printer!.name, printer!.print]);
      expect(made.plates[0].seconds).toBeGreaterThan(300);
      expect(made.filament[0].grams).toBeGreaterThan(2);
    }
  }, 120_000);

  it("keeps the prime tower clear of the pieces on another make's printer, whose tower is OrcaSlicer's own and takes the purge", async () => {
    // Its tower was 60 mm wide and took each change's whole purge: in the room a Bambu printer's keeps, it crossed the first cube.
    const two = wholeSlice(await slicedFor("Prusa MK4 0.4 nozzle", multicolor(["#ea5242", "#1a1a1a"])));
    expect(two.plates[0]).toMatchObject({ swaps: 75, flushed: 0, tower: expect.any(Number) });
    expect(two.plates[0].tower).toBeGreaterThan(10);
    // Four colors at the thinnest layer, on the smallest bed, purge the most each layer.
    const colors = ["#e63946", "#f1faee", "#457b9d", "#1d3557"];
    const four = wholeSlice(await slicedFor("Prusa MINI 0.4 nozzle", multicolor(colors, 15, "# [Print]\nlayer_height = 0.08\n# [Hidden]")));
    expect(four.plates[0].swaps).toBeGreaterThan(500);
  }, 120_000);

  it("counts what a printer flushes by its own firmware, whose length is all its G-code says of it", async () => {
    const name = "Bambu Lab H2S 0.4 nozzle";
    const two = wholeSlice(await slicedFor(name, multicolor(["#ea5242", "#1a1a1a"], 10)));
    const one = wholeSlice(await slicedFor(name, multicolor(["#ea5242", "#ea5242"], 10)));
    expect(two.plates[0].flushed).toBeGreaterThan(1);
    expect(total(two) - two.plates[0].flushed - two.plates[0].tower).toBeCloseTo(total(one), 1);
  }, 60_000);

  it("flushes between its filaments what OrcaSlicer works out itself, handed the project without it", async () => {
    // Four of the colors it measured (resources/flush) and one it did not.
    const colors = ["#000000", "#c12e1f", "#00ae42", "#f4ee2a", "#457b9d"];
    const SETTINGS = "Metadata/project_settings.config";
    const FLUSH = ["flush_volumes_matrix", "flush_multiplier"] as const;
    type Flush = Partial<Record<(typeof FLUSH)[number], string[]>>;
    const real = box.run;
    let layers = 3;
    /** What the project for `name` says of its flush, and what the slicer fills in of it, handed `given` alone. */
    const both = async (name: string, given: Flush): Promise<{ ours: Flush & { nozzle_diameter?: string[] }; orcas: Flush }> => {
      let ours: Flush = {};
      const orcas: Flush = {};
      const jobs = vi.spyOn(box, "run").mockImplementation(async (job) => {
        if (job.kind !== "slice") return real(job);
        const file = join(job.run, "model.3mf");
        const entries = await unzip(readFileSync(file));
        ours = JSON.parse(new TextDecoder().decode(entries.get(SETTINGS))) as Flush;
        const bare: Flush = { ...ours };
        for (const key of FLUSH) delete bare[key];
        // It works one out only where each filament says whether it is a support's, which Prusa's and Creality's leave unsaid.
        const handed = { filament_is_support: colors.map(() => "0"), ...bare, ...given };
        writeFileSync(file, await zip([...entries].map(([entry, data]) => ({ name: entry, data: entry === SETTINGS ? JSON.stringify(handed) : data }))));
        const ran = await real(job);
        const at = join(job.run, "out", "plate_1.gcode");
        // One it refuses has none, and is said as that.
        const gcode = existsSync(at) ? readFileSync(at, "utf8") : "";
        for (const key of FLUSH) orcas[key] = new RegExp(`^; ${key} = (.*)$`, "m").exec(gcode)?.[1]?.split(",");
        return ran;
      });
      try {
        // A print of its own each time: one sliced before is not sliced again.
        wholeSlice(await slicedFor(name, multicolor(colors, ++layers / 5)));
      } finally {
        jobs.mockRestore();
      }
      return { ours, orcas };
    };
    // Whole, so that its G-code says each volume as it is.
    const whole = { flush_multiplier: ["1"] };
    const one = new Map<string, string[]>();
    // A nozzle the filament is drawn back out of before it is cut, one of the other set of measured colors, one whose profile says not what it holds, and one that holds the most.
    for (const name of ["Bambu Lab A1 0.4 nozzle", "Bambu Lab H2S 0.4 nozzle", "Prusa MK4 0.4 nozzle", "Creality K2 Plus 0.4 nozzle"]) {
      const { ours, orcas } = await both(name, whole);
      expect([name, ours.nozzle_diameter, ours.flush_multiplier, ours.flush_volumes_matrix]).toEqual([name, ["0.4"], undefined, orcas.flush_volumes_matrix]);
      expect(new Set(ours.flush_volumes_matrix).size).toBeGreaterThan(colors.length);
      one.set(name, ours.flush_volumes_matrix!);
    }
    // Of two nozzles its command line works both out by what the first holds, and its app each by its own: the H2D's second is the H2S's.
    const two = await both("Bambu Lab H2D 0.4 nozzle", whole);
    const half = colors.length ** 2;
    expect([two.ours.nozzle_diameter, two.ours.flush_volumes_matrix?.slice(0, half)]).toEqual([["0.4", "0.4"], two.orcas.flush_volumes_matrix?.slice(0, half)]);
    expect(two.ours.flush_volumes_matrix?.slice(half)).toEqual(one.get("Bambu Lab H2S 0.4 nozzle"));
    // And the share of it each flushes, as the slicer has it of a project that names none.
    expect(two.ours.flush_multiplier).toEqual((await both("Bambu Lab H2D 0.4 nozzle", {})).orcas.flush_multiplier);
  }, 120_000);

  it("names each spool by its filament, the material the program asks for", async () => {
    expect((await sliced(separateCubes("#ea5242", "#1a1a1a"))).filament.map((f) => f.material)).toEqual(["Bambu PLA Basic", "Bambu PLA Basic"]);
    const petg = await sliced(py(`cube = ${block(15)}\ncube.color = Color("#c9cdd2")\nshow(cube)`, '# [Print]\nmaterial = "PETG"  # [PLA, PETG]\n# [Hidden]'));
    expect(petg.filament).toEqual([{ material: "Bambu PETG HF", type: "PETG", color: "#c9cdd2", grams: expect.any(Number) }]);
  }, 60_000);

  it("resolves every Bambu printer's Generic filament preset in OrcaSlicer profiles", async () => {
    const release = slicerRelease();
    expect(release).toBeTruthy();
    const missing: Array<{ model: string; material: string; preset: string; got: unknown }> = [];
    for (const printer of PRINTERS.filter((p) => p.make === BAMBU_LAB && p.model !== "A2L")) {
      for (const [material, preset] of Object.entries(printer.genericFilaments ?? {})) {
        const res = await printJobs.inBox("slicerPresets", release!, {
          printer_settings_id: printer.name,
          print_settings_id: printer.print,
          filament_settings_id: [preset],
        });
        if ("missing" in res) missing.push({ model: printer.model, material, preset, got: res });
      }
    }
    expect(missing).toEqual([]);
  }, 60_000);

  it("has what each filament of a printer sets where nobody changes it, one its profiles have under another printer's name too", async () => {
    const without: string[] = [];
    for (const printer of PRINTERS.filter((p) => p.model !== "A2L"))
      for (const preset of Object.values(printer.filaments)) {
        const values = await printJobs.inBox("presetValues", slicerRelease()!, printer.name, "filament", preset);
        if (!values?.filament_type) without.push(`${printer.name}: ${preset}`);
      }
    expect(without).toEqual([]);
  }, 60_000);

  it("slices a file once: a version whose file comes out the same, as one that changed a comment, or the part after a restart, reads it back", async () => {
    const code = py(`show(${block(20, 20, 5)})`);
    const kept = keeping();
    const first = await sliced(code);
    await kept();
    const jobs = vi.spyOn(box, "run");
    try {
      // Another program, built afresh, whose Bambu 3MF holds the same: kept in memory under another build, so only the stored slice can answer.
      const again = await sliced(`${code}# a plate\n`);
      // The box rendered the new program, and was handed no slice.
      const kinds = jobs.mock.calls.map(([job]) => job.kind);
      expect(kinds).toContain("render");
      expect(kinds).not.toContain("slice");
      expect(again).toEqual(first);
    } finally {
      jobs.mockRestore();
    }
  }, 60_000);

  it("keeps a slice that ran out of time as that, says so for the same file without slicing it again, and slices it when asked again", async () => {
    const code = py(`show(${block(22, 22, 4)})`);
    // The box ends the slicer at its time, as a part too heavy for its box's one core is.
    const real = box.run;
    const jobs = vi.spyOn(box, "run").mockImplementation((job) => (job.kind === "slice" ? Promise.resolve({ end: "timeout", code: null, stdout: "", stderr: "", ms: 180_000 }) : real(job)));
    const kept = keeping();
    const late = { plates: [{ stopped: "OrcaSlicer stopped without a result: it ran past 3 minutes; sliced again, it gets 10" }] };
    const same = `${code}# a plate\n`;
    try {
      expect(await slicing(code)).toMatchObject(late);
      await kept();
      jobs.mockClear();
      // Another program whose Bambu 3MF holds the same: only what was kept can answer, and the slicer is not run for it.
      expect(await slicing(same)).toMatchObject(late);
      expect(jobs.mock.calls.map(([job]) => job.kind)).not.toContain("slice");
    } finally {
      jobs.mockRestore();
    }
    // Asked again, as the Slice button and check_print ask, it is sliced, with longer.
    const again = vi.spyOn(box, "run");
    try {
      expect(wholeSlice(await slicing(same, { again: true })).plates).toHaveLength(1);
      expect(again.mock.calls.find(([job]) => job.kind === "slice")?.[0].timeout).toBe(600_000);
    } finally {
      again.mockRestore();
    }
  }, 60_000);

  it("keeps nothing of a slice the box did not carry through: check_print, asking for the same build's slice, has it sliced", async () => {
    const code = py(`show(${block(18, 18, 3)})`);
    const real = box.run;
    let slices = 0;
    // The box lets go of the slice once, as an engine that restarted under it does.
    const jobs = vi.spyOn(box, "run").mockImplementation((job) => (job.kind === "slice" && !slices++ ? Promise.resolve({ end: "failed", code: null, stdout: "", stderr: "", ms: 0, error: "the build server did not finish this run" }) : real(job)));
    try {
      expect(slicesIn(await slicing(code))?.plates).toEqual([{ stopped: expect.stringMatching(/^OrcaSlicer stopped without a result/) }]);
      // As check_print asks for it (command.ts): the slice of the build on screen, not asked again.
      expect(wholeSlice(await slicing(code)).plates).toHaveLength(1);
      expect(slices).toBe(2);
    } finally {
      jobs.mockRestore();
    }
  }, 60_000);

  it("says what the slicer warned of on a plate, on every system, as its log has it, the last of a plate's", async () => {
    // A slab 8 mm past its post all round, beside a piece it says nothing of.
    const slab = (size: number) => py(`slab = ${block(4, 4, 10)} + Pos(0, 0, 10) * ${block(size, size, 2)}\nslab.label = "Stütze"\nfoot = Pos(40, 0, 0) * ${block(10)}\nfoot.label = "foot"\nshow(slab, foot)`);
    const words = "It seems object Stütze has floating cantilever. Please re-orient the object or enable support generation.";
    expect((await sliced(slab(20))).plates.map((p) => p.warning)).toEqual([words]);
    expect((await sliced(py(`show(${block(21, 21, 5)})`))).plates.map((p) => p.warning)).toEqual([undefined]);
    // One graver than that may run over lines, ended by what it checked. No part here makes the slicer say one.
    const grave = "An object's XY size compensation will not be used because it is also color-painted.\nXY Size compensation cannot be combined with color-painting.";
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "cad-warn-test-")));
    try {
      mkdirSync(join(dir, "out"));
      writeFileSync(join(dir, "out", "plate_1.gcode"), "; CHANGE_LAYER\n; Z_HEIGHT: 0.2\n");
      writeFileSync(join(dir, "out", "result.json"), JSON.stringify({ return_code: 0, sliced_plates: [{ id: 1 }] }));
      writeFileSync(join(dir, "00000.log"), `plate 1: found NON_CRITICAL slicing warnings: ${words}\nplate 1: found slicing warnings: ${grave}, no_check=0\n`);
      const afterJobs = [printJobs.after("slicerRun", written("out"), written("00000.log"))] as const;
      const ran = await box.run({ kind: "slice", now: true, bin: "/bin/sh", args: ["-c", "true"], env: { PATH: "/usr/bin:/bin" }, run: dir, outputs: [], timeout: 20_000, maxOutput: 1 << 20, maxWritten: 1 << 20, after: { jobs: [...afterJobs] } });
      const [read] = box.madeAs<typeof afterJobs>(ran.made!);
      expect(read.result?.result.sliced_plates?.map((p) => p.warning_message)).toEqual([grave]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("says a prime tower set larger than the room the export keeps for it as that", async () => {
    const made = await sliceOf(await document(multicolor(["#ea5242", "#1a1a1a"]), { changed: { prime_tower_brim_width: "40" } }));
    expect(slicesIn(made)?.plates).toEqual([{ refused: "OrcaSlicer's paths for Two cubes cross the prime tower's (a G-code conflict): as it is set (Prime tower brim width 40 mm), the tower is larger than the room the export keeps for it beside the pieces — set it back, or print the plate in fewer filaments" }]);
  }, 60_000);

  it("says a G-code conflict by the two objects the slicer's log names, not its advice to move a wipe tower", async () => {
    // A ledge out of a wall, whose supports stand on the bed 5 mm past it, and a block beside it, which the slicer is handed 10 mm nearer than the export lays it, as a reach past the export's gap would be.
    const code = py(
      `wall = ${block(20, 30, 12)} + Pos(20, 0, 8) * ${block(4, 30, 2)}\nwall.label = "wall"\nblock = Pos(40, 0, 0) * ${block(10, 30, 10)}\nblock.label = "block"\nshow(wall, block)`,
      "# [Print]\nsupports = True\n# [Hidden]",
    );
    const nearer = async (file: Uint8Array) => {
      const entries = await unzip(file);
      let item = 0;
      const model = new TextDecoder().decode(entries.get("3D/3dmodel.model")).replace(/(<item [^>]*transform="1 0 0 0 1 0 0 0 1 )([-\d.]+)/g, (all, head: string, x: string) => (item++ === 1 ? `${head}${Number(x) - 10}` : all));
      return zip([...entries].map(([name, data]) => ({ name, data: name === "3D/3dmodel.model" ? model : data })));
    };
    const real = box.run;
    const jobs = vi.spyOn(box, "run").mockImplementation(async (job) => {
      if (job.kind === "slice") writeFileSync(join(job.run, "model.3mf"), await nearer(readFileSync(join(job.run, "model.3mf"))));
      return real(job);
    });
    try {
      expect(slicesIn(await slicing(code))?.plates).toEqual([{ refused: "OrcaSlicer's paths for block and wall cross (a G-code conflict): the supports of one reach the other. The export lays the pieces out on the plate itself, so moving one in the program does not move it there" }]);
    } finally {
      jobs.mockRestore();
    }
  }, 60_000);

  /** Runs `work`, telling how many slices the box was handed meanwhile. */
  const slicesDuring = async (work: () => Promise<void>): Promise<number> => {
    const jobs = vi.spyOn(box, "run");
    try {
      await work();
      return jobs.mock.calls.filter(([job]) => job.kind === "slice").length;
    } finally {
      jobs.mockRestore();
    }
  };

  it("slices the plate asked for alone, and a setting of one plate's piece leaves the other plate's slice as it is", async () => {
    const code = py(`a = ${block(16, 16, 4)}\na.label = "left"\nb = Pos(25, 0, 0) * ${block(14, 14, 4)}\nb.label = "right"\nshow(a, b)`, "# [Print]\nplate_right = 2\n# [Hidden]");
    const s = await document(code);
    expect(await slicesDuring(async () => expect(slicesIn(await sliceOf(s, { plate: 2 }))?.plates).toEqual([null, { sliced: expect.objectContaining({ seconds: expect.any(Number) }) }]))).toBe(1);
    const plain = wholeSlice(await sliceOf(s));
    const walled = await document(code, { pieces: { left: { changed: { wall_loops: "6" } } } });
    let after = plain;
    expect(await slicesDuring(async () => void (after = wholeSlice(await sliceOf(walled))))).toBe(1);
    expect(after.plates[1]).toEqual(plain.plates[1]);
    expect(after.plates[0].grams[0]).toBeGreaterThan(plain.plates[0].grams[0]! + 0.1);
    expect(await sliceOf(s, { plate: 3 })).toEqual({ unavailable: "plate 3 does not exist (this print has 2 plates)" });
  }, 60_000);

  it("says why the slicer refuses a plate without the number it has for it, each plate being sliced from a file of its own", async () => {
    const s = await document(separateCubes("#ea5242", "#1a1a1a"), { bed: "Engineering Plate" });
    const plates = slicesIn(await sliceOf(s))?.plates;
    expect(plates).toEqual([{ refused: expect.stringMatching(/Engineering Plate/) }, { refused: expect.stringMatching(/Engineering Plate/) }]);
    expect(JSON.stringify(plates)).not.toMatch(/plate \d/i);
  }, 60_000);

  it("is sliced once for all who ask at a time, and no further once the last of them lets go", async () => {
    const s = await document(py(`show(${block(60, 60, 40)})`));
    const [first, second] = [new AbortController(), new AbortController()];
    expect(
      await slicesDuring(async () => {
        const asked = [sliceOf(s, { signal: first.signal }), sliceOf(s, { signal: second.signal })];
        // Both are at it once the box is.
        await vi.waitFor(() => expect(vi.mocked(box.run).mock.calls.some(([job]) => job.kind === "slice")).toBe(true), 20_000);
        first.abort();
        second.abort();
        // What was let go of is kept as nothing: it is neither a slice nor a refusal.
        for (const slicing of await Promise.all(asked)) expect(slicesIn(slicing)?.plates).toEqual([null]);
      }),
    ).toBe(1);
    expect(wholeSlice(await sliceOf(s)).plates).toHaveLength(1);
  }, 60_000);
});

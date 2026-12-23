import { describe, expect, it } from "vitest";
import { changeChoices, choicesSaid, laidOutBy, type PrintChoices, readPrintChoices, withChoices } from "./choices";

/** Choices of every kind there is. */
const ALL: PrintChoices = {
  process: "0.16mm Optimal @BBL A1",
  bed: "Cool Plate",
  changed: { wall_loops: "4", layer_height: "0.16" },
  pieces: { arm: { plate: 2, changed: { enable_support: "1", wall_loops: "6" } } },
  filaments: { "PLA #3D5A80": { preset: "Bambu PLA Matte @BBL A1", changed: { filament_flow_ratio: "0.97" } } },
};

/** What `change` makes of `was`, or what is said of it. */
const after = (was: PrintChoices | undefined, change: unknown) => {
  const made = changeChoices(was, change);
  return "error" in made ? made.error : made.choices;
};

describe("a document's print choices, read", () => {
  it("are as they were written, where every one is a choice there is", () => {
    const wrong: string[] = [];
    expect(readPrintChoices(ALL, (said) => wrong.push(said))).toEqual(ALL);
    expect(wrong).toEqual([]);
    expect([readPrintChoices(undefined), readPrintChoices({}), readPrintChoices("all"), readPrintChoices([ALL])]).toEqual([undefined, undefined, undefined, undefined]);
  });

  it("leave out what is none, so a document from elsewhere hands the slicer no script and no G-code", () => {
    const wrong: string[] = [];
    const read = readPrintChoices(
      {
        process: 7,
        bed: "Glass",
        changed: { post_process: "/bin/sh run.sh", machine_start_gcode: "M112", wall_loops: "4", sparse_infill_density: "900%" },
        pieces: { "../arm": { plate: 1 }, arm: { plate: 0, changed: { skirt_loops: "3" } }, pin: { plate: 1.5 } },
        filaments: { "PLA #3D5A80": { changed: { filament_start_gcode: "M112", nozzle_temperature: "900" } }, "": { preset: "x" } },
        machine: "x",
      },
      (said) => wrong.push(said),
    );
    expect(read).toEqual({ changed: { wall_loops: "4" } });
    expect(wrong).toEqual([
      "process is a process preset's name",
      "bed is one of Textured PEI Plate, High Temp Plate, Supertack Plate, Cool Plate, Textured Cool Plate, Engineering Plate",
      "machine_start_gcode is no setting of the print that can be changed",
      "post_process is no setting of the print that can be changed",
      'sparse_infill_density takes 0 to 100%, not "900%"',
      '"../arm" names nothing the print has',
      "arm's plate is a plate's number, 1 to 99",
      "skirt_loops is no setting of a piece that can be changed",
      "pin's plate is a plate's number, 1 to 99",
      '"" names nothing the print has',
      "filament_start_gcode is no setting of a filament that can be changed",
      'nozzle_temperature takes a whole number, 150 to 350 °C, not "900"',
    ]);
  });

  it("are the same however they were come to, as what is made of them is kept by them", () => {
    const one = after({ changed: { wall_loops: "4" } }, { changed: { brim_type: "no_brim" } });
    const other = after({ changed: { brim_type: "no_brim" } }, { changed: { wall_loops: "4" } });
    expect(JSON.stringify(one)).toBe(JSON.stringify(other));
  });
});

describe("a change of print choices", () => {
  it("sets what it names over what was, and leaves the rest", () => {
    expect(after(undefined, { changed: { wall_loops: "4" } })).toEqual({ changed: { wall_loops: "4" } });
    expect(after(ALL, { pieces: { arm: { changed: { wall_loops: "2" } } }, bed: "Textured PEI Plate" })).toEqual({
      ...ALL,
      bed: "Textured PEI Plate",
      pieces: { arm: { plate: 2, changed: { enable_support: "1", wall_loops: "2" } } },
    });
    // A value typed is kept as the profiles write it.
    expect(after(undefined, { changed: { layer_height: "0.20", sparse_infill_density: "30" } })).toEqual({ changed: { layer_height: "0.2", sparse_infill_density: "30%" } });
  });

  it("takes back what it names null, and keeps nothing that comes to nothing", () => {
    expect(after(ALL, { process: null, changed: { wall_loops: null }, filaments: null })).toEqual({ bed: ALL.bed, changed: { layer_height: "0.16" }, pieces: ALL.pieces });
    expect(after({ pieces: { arm: { changed: { wall_loops: "6" } } } }, { pieces: { arm: { changed: { wall_loops: null } } } })).toBeUndefined();
  });

  it("is refused whole, saying why, where any of it is no choice there is", () => {
    expect(after(ALL, { changed: { wall_loops: "2", post_process: "x" } })).toBe("post_process is no setting of the print that can be changed");
    expect(after(ALL, { changed: { wall_loops: 2 } })).toBe("wall_loops takes a whole number, 0 to 1000, not 2");
    expect(after(ALL, null)).toBe("a change names what to set: process, bed, changed, pieces or filaments");
  });

  it("cannot reach past the choices by a name JavaScript keeps for itself", () => {
    const change = (written: string): unknown => after(undefined, JSON.parse(written));
    expect(change('{"pieces":{"__proto__":{"plate":3}}}')).toBe('"__proto__" names nothing the print has');
    expect(change('{"__proto__":{"process":"x"},"filaments":{"__proto__":{"preset":"x"}}}')).toBeUndefined();
    expect(change('{"pieces":{"constructor":{"plate":4}}}')).toEqual({ pieces: { constructor: { plate: 4 } } });
    expect(["plate", "process", "preset"].filter((key) => key in {})).toEqual([]);
  });
});

describe("what the print's jobs are asked for", () => {
  it("is what the program asks, and the person's over it, a piece's of each kept", () => {
    const program = { material: "PLA" as const, walls: 3, overrides: { arm: { walls: 5, plate: 1 }, pin: { infill: 40 } } };
    expect(withChoices(program)).toEqual(program);
    const { pieces, ...own } = ALL;
    expect(withChoices(program, ALL)).toEqual({ ...program, ...own, overrides: { arm: { walls: 5, ...pieces!.arm }, pin: { infill: 40 } } });
  });

  it("is laid out again for what moves a piece, its supports or its layers, and for nothing else", () => {
    expect(laidOutBy(undefined)).toEqual({});
    expect(laidOutBy({ bed: "Cool Plate", changed: { wall_loops: "4" }, pieces: { arm: { changed: { wall_loops: "6" } } }, filaments: { "PLA #3D5A80": { changed: { filament_flow_ratio: "0.97" } } } })).toEqual({});
    expect(laidOutBy(ALL)).toEqual({
      process: ALL.process,
      changed: { layer_height: "0.16" },
      pieces: { arm: { plate: 2, changed: { enable_support: "1" } } },
      filaments: { "PLA #3D5A80": { preset: "Bambu PLA Matte @BBL A1" } },
    });
  });
});

describe("the choices in words, for the agent", () => {
  it("say each once, under what it is of, and nothing where none was made", () => {
    expect(choicesSaid(undefined)).toEqual([]);
    expect(choicesSaid(ALL)).toEqual([
      "set by the person on the Print tab, over what the program asks of the same: process 0.16mm Optimal @BBL A1; build plate Cool Plate; Wall loops 4; Layer height 0.16 mm; " +
        "arm: plate 2, Enable support On, Wall loops 6; PLA #3D5A80: Bambu PLA Matte @BBL A1, Flow ratio 0.97",
    ]);
  });
});

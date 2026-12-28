import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { searchDocs } from "./libdocs";
import { docsIn } from "./locate";
import { locatePython } from "./run";

const python = locatePython();
const installed = !!python && existsSync(docsIn(python.dir));

describe.skipIf(!installed)("library_docs for build123d", () => {
  it("answers an exact name with its class, signature, and documentation", async () => {
    const box = await searchDocs("Box");
    expect(box.confidence).toBe("exact");
    expect(box.text).toMatch(/^Box\b.* — class, build123d/);
    expect(box.text).toContain("Box(");
  });

  it("names the file and line a name is defined at in this install, and none for a runner helper", async () => {
    const [, file, line] = /\nsource: (.+\/bd_warehouse\/gear\.py):(\d+)\n/.exec((await searchDocs("SpurGear")).text) ?? [];
    expect(file?.startsWith(python!.dir)).toBe(true);
    expect(readFileSync(file!, "utf8").split("\n")[Number(line) - 1]).toMatch(/^class SpurGear\b/);
    expect((await searchDocs("clearance")).text).not.toContain("\nsource: ");
  });

  it("answers members, inherited methods, Builder mode classes, bd_warehouse classes, and runner conventions", async () => {
    expect((await searchDocs("ShapeList.filter_by")).text).toContain("filter_by(");
    expect((await searchDocs("Shape.moved")).text).toContain("moved(");
    expect((await searchDocs("Part.volume")).text).toMatch(/\.volume — /);
    expect((await searchDocs("BuildPart")).confidence).toBe("exact");
    expect((await searchDocs("SpurGear")).text).toMatch(/^SpurGear\b.* — class, bd_warehouse/);
    expect((await searchDocs("bd_warehouse.gear.SpurGear")).confidence).toBe("exact");
    expect((await searchDocs("build123d.fillet")).confidence).toBe("exact");
    expect((await searchDocs("Cylinder()")).text).toMatch(/^Cylinder\b.* — class, build123d/);
    expect((await searchDocs("extrude(face, 5)")).text).toMatch(/^extrude\b.* — function, build123d/);
    expect((await searchDocs("shipped_fonts")).text).toContain("Liberation Sans");
    expect((await searchDocs("print_material")).text).toContain("print_material");
    expect((await searchDocs("snaps_over")).text).toContain("snaps_over");
    expect((await searchDocs("clearance")).text).toContain("overlap_volume");
    expect((await searchDocs("section_info")).text).toContain("inner_loops");
    expect((await searchDocs("fit")).text).toMatch(/^fit\b.* — function, build123d[^]*close 0\.1[^]*medium 0\.2[^]*loose 0\.4[^]*moving=True/);
    expect((await searchDocs("measured")).text).toMatch(/^measured\b.* — function, build123d[^]*measurements\.json/);
    // The class Part is found first, the same word.
    expect((await searchDocs("part")).text).toMatch(/^part\(name, piece=None, \*\*params\) — function, build123d[^]*part\("tray",\s+width=40\)/m);
    for (const helper of ["hardware", "fastener", "heat_set_insert", "clearance_hole", "insert_hole", "cable", "ribbon", "cable_length", "spin_about", "cached_part", "site", "tendon", "actuator", "sensor", "mjcf"]) {
      const hit = await searchDocs(helper);
      expect(hit.confidence, helper).toBe("exact");
    }
  });

  it("finds what fills the tabs beside the model by the words an agent would look for", async () => {
    const finds = { trial: ["tilt", "tip over", "push", "drop", "lift", "carried", "lever", "steady", "hold it still", "comes along"], joint: ["hinge friction", "wheel axle rubs"], readout: ["speed", "wheel turns"], build_step: ["assembly instructions", "assembly steps"], made_by: ["laser cut", "milled", "mold"], study: ["chart", "wall stress", "pressure limit", "formula", "lever pulled", "lid open", "label place"] };
    for (const [helper, asked] of Object.entries(finds)) for (const words of asked) expect((await searchDocs(words)).text, words).toMatch(new RegExp(`^(- )?${helper}\\b`, "m"));
  });

  it("lists word matches and reports when nothing matches", async () => {
    const found = await searchDocs("fillet edges");
    expect(found.confidence).toBe("words");
    expect(found.text).toMatch(/matches? for "fillet edges"/);
    expect((await searchDocs("frobnicate the quux")).confidence).toBe("none");
  });

  it("finds a word's plural, needs every word of two, and puts what a program writes before what prose says", async () => {
    expect((await searchDocs("inlay")).text).toMatch(/^1 match for "inlay":\n- one_piece /);
    expect((await searchDocs("layer time")).confidence).toBe("none");
    expect((await searchDocs("filament_profile")).confidence).toBe("none");
    expect((await searchDocs("price")).text).toMatch(/:\n- (hardware|fastener|heat_set_insert|cable|ribbon|bought) /);
  });

  it("says where show comes from and how a second gear meshes", async () => {
    expect((await searchDocs("show")).text).toMatch(/^show\(.*\) — function, ocp_vscode \(from ocp_vscode import show\)/);
    expect((await searchDocs("have")).text).toMatch(/^have — attribute, build123d/);
    expect((await searchDocs("gear mesh")).text).toContain("Rot(Z=180 + 180 / n1)");
  });

  it("documents the sim.js w API and strict checks contract", async () => {
    const sim = await searchDocs("sim.js");
    expect(sim.confidence).toBe("exact");
    expect(sim.text).toContain("init(w)");
    expect(sim.text).toContain("step(w)");
    expect(sim.text).toContain("{ passed: true");
    expect(sim.text).toContain("w.contacts");

    const force = await searchDocs("applyForce");
    expect(force.confidence).toBe("exact");
    expect(force.text).toContain("w.applyLocalForce");
    expect(force.text).toContain("w.setCtrl");
    expect(force.text).toContain("w.setGravity");
    expect(force.text).toContain("w.setWind");
    expect(force.text).toContain("w.setEqActive");

    expect((await searchDocs("w.setJointRange")).text).toContain("w.setJointRange(\"spindle\"");
    for (const asked of ["ratchet", "one-way clutch", "latch"]) expect((await searchDocs(asked)).text).toContain("w.setJointRange (");

    const draw = await searchDocs("w.draw");
    expect(draw.confidence).toBe("exact");
    expect(draw.text).toContain("w.draw.arrow");
    expect(draw.text).toContain("w.draw.line");
    expect(draw.text).toContain("w.draw.ring");
    expect(draw.text).toContain("w.draw.sphere");
    expect(draw.text).toContain("w.draw.label");

    const control = await searchDocs("w.control");
    expect(control.confidence).toBe("exact");
    expect(control.text).toContain("w.control.button");
    expect(control.text).toContain("w.control.slider");
    expect(control.text).toContain("w.show");

    const scene = await searchDocs("physics_scene");
    expect(scene.confidence).toBe("exact");
    expect(scene.text).toContain("sim.js");
  });
});

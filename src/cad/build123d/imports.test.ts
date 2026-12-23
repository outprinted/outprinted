import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ParsedMesh } from "../mesh/triangles";
import { addTetrahedron } from "../mesh/triangles.testing";
import { afterAll, describe, expect, it } from "vitest";
import { pythonImports } from "./imports";
import { locatePython } from "./run";
import { heldBeside, runMain } from "./exact.testing";
import { convertModel, formatOf } from "../import/convert";
import { ROOT } from "../../shared/env";

/**
 * A file of solids brought into a project and built: build123d
 * reads it, the import's bodies being the solids of its build of the file
 * shown whole (the language's `imports.read`, which import_model builds
 * apart from the document), and the module the import writes beside it
 * places each body as that build's solid at its place, where the file's
 * parts are not its solids: a part of two solids (a pair of feet, a word's
 * letters) among parts of one, parts nested in groups three deep, and
 * groups three deep each placed by its own location, the outermost 500 mm
 * off; an OpenCascade BREP, and an IGES of faces, sewn into the solids
 * they close, each body an STL. Each body built is the solid read at its
 * place, its volume and its middle. Where build123d's Python runtime is not
 * installed nothing is run.
 */
const python = locatePython();
const DIR = mkdtempSync(join(tmpdir(), "app-imports-"));
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

/** The files build123d writes, each an assembly whose parts are not its solids, into the folder it runs in. */
const MADE = `from OCP.IGESControl import IGESControl_Writer
from build123d import *
from ocp_vscode import show

screw = Cylinder(1.5, 10)
plate = Box(30, 30, 3)
plate.label = "plate"
feet = Compound([Pos(-12, -12, -2) * Box(3, 3, 1), Pos(12, 12, -2) * Box(4, 4, 1)])
feet.label = "feet"
kit = [plate, feet]
for x in (-10.0, 10.0):
    for y in (-10.0, 10.0):
        s = Pos(x, y, 5) * screw
        s.label = "screw"
        kit.append(s)
export_step(Compound(children=kit, label="kit"), "kit.step")

tag = Box(40, 20, 3)
tag.label = "tag"
tag.color = Color("gray")
letters = Compound([Pos(-5, 0, 3) * Box(4, 4, 1), Pos(5, 0, 3) * Box(5, 4, 1)])
letters.label = "letters"
letters.color = Color("red")
export_step(Compound(children=[tag, letters], label="tag"), "letters.step")

a = Box(5, 5, 5)
a.label = "a"
b = Pos(10, 0, 0) * Box(6, 5, 5)
b.label = "b"
c = Pos(20, 0, 0) * Box(7, 5, 5)
c.label = "c"
d = Pos(30, 0, 0) * Box(8, 5, 5)
d.label = "d"
export_step(Compound(children=[d, Compound(children=[Compound(children=[a, b], label="inner"), c], label="mid")], label="top"), "nested.step")

e = Box(4, 4, 4)
e.label = "e"
pair = Compound([Pos(10, 0, 0) * Box(5, 4, 4), Pos(20, 0, 0) * Box(6, 4, 4)])
pair.label = "pair"
deep = Compound(children=[e, pair], label="deep")
deep.location = Pos(0, 0, 30)
post = Pos(0, 20, 0) * Box(7, 4, 4)
post.label = "post"
middle = Compound(children=[deep, post], label="middle")
middle.location = Pos(100, 0, 0)
moved = Compound(children=[middle], label="moved")
moved.location = Pos(0, 500, 0)
base = Box(50, 50, 2)
base.label = "base"
export_step(Compound(children=[base, moved], label="placed"), "placed.step")

two = Compound([Box(10, 10, 10), Pos(20, 0, 0) * Cylinder(3, 5)])
export_brep(two, "pair.brep")
faces = IGESControl_Writer("MM", 0)
faces.AddShape(two.wrapped)
faces.ComputeModel()
faces.Write("faces.iges")
show(Box(1, 1, 1))
`;

/** A program run as a build runs it, in its project's folder, its solids as the box holds them. */
async function built(project: string, program: string): Promise<ParsedMesh[]> {
  return heldBeside((await runMain(project, program)).out);
}

/** A solid's volume, mm³, and its middle. */
const weighed = (o: ParsedMesh) => {
  const acc = { volume: 0, centroid: [0, 0, 0] };
  for (let t = 0; t < o.count; t++) addTetrahedron(o.tris, t, acc);
  return { volume: Math.abs(acc.volume), middle: acc.centroid.map((c) => c / acc.volume) };
};

describe.skipIf(!python)("a model's module placed in a program", () => {
  const placing = { file: "assets/part_step.py", calls: ["show_object(part_step())"], model: "part.step" };

  it("is imported after the program's last import, as Python reads it: never inside one written over lines, nor a function's", async () => {
    const code = "from ocp_vscode import show\nfrom build123d import (\n    Box,\n    Pos,\n)\n\ndef block():\n    import math\n    return Box(1, 1, math.pi)\n\nshow(block())\n";
    expect(await pythonImports.place(code, placing)).toBe(
      "from ocp_vscode import show\nfrom build123d import (\n    Box,\n    Pos,\n)\nfrom ocp_vscode import show_object\nfrom assets.part_step import *\n\ndef block():\n    import math\n    return Box(1, 1, math.pi)\n\nshow(block())\n\n# part.step, imported\nshow_object(part_step())\n",
    );
  });

  it("uses importlib.util with a JSON-escaped path for hyphenated, keyword, or injection-payload folder names", async () => {
    const hyphen = "my-parts/foo_step.py";
    const keyword = "from/part_step.py";
    const inject = "os import system; system('id') #/part_step.py";

    for (const file of [hyphen, keyword, inject]) {
      const line = pythonImports.uses(file);
      expect(line).toContain("spec_from_file_location");
      expect(line).toContain(JSON.stringify(file));
      expect(line).not.toMatch(/^from /);
      const placed = await pythonImports.place("", { file, calls: ["show_object(part_step())"], model: "part.step" });
      expect(pythonImports.placed(placed, file)).toBe(true);
    }
    expect(pythonImports.uses("assets/part_step.py")).toBe("from assets.part_step import *");
  });
});

describe.skipIf(!python)("a STEP imported into the app", () => {
  it("places each body as the solid build123d read at its place", { timeout: 180_000 }, async () => {
    const files = join(DIR, "files");
    mkdirSync(files);
    await built(files, MADE);
    copyFileSync(join(ROOT, "src", "engine", "fixtures", "nested.step"), join(files, "gearbox.step"));
    // Each file's solids: the kit's plate, two feet and four screws, the tag and its two letters, …, the IGES's box and cylinder each closed from its faces.
    const SOLIDS = { "kit.step": 7, "letters.step": 3, "nested.step": 4, "placed.step": 5, "gearbox.step": 3, "pair.brep": 2, "faces.iges": 2 };
    for (const [name, count] of Object.entries(SOLIDS)) {
      const path = `assets/${name}`;
      const bytes = new Uint8Array(readFileSync(join(files, name)));
      const project = join(DIR, name.replace(".", "-"));
      mkdirSync(join(project, "assets"), { recursive: true });
      writeFileSync(join(project, path), bytes);
      const format = formatOf(path);
      if (typeof format !== "string" || (format !== "step" && format !== "brep" && format !== "iges")) throw new Error(`${name} is no file of solids`);
      const solids = await built(project, pythonImports.read(path, format));
      const c = await convertModel(path, bytes, { solids });
      if ("refused" in c) throw new Error(c.refused);
      for (const [file, text] of c.files) {
        mkdirSync(dirname(join(project, file)), { recursive: true });
        writeFileSync(join(project, file), text);
      }
      const placed = (await built(project, `from build123d import *\nfrom ocp_vscode import show\n${pythonImports.uses(c.placing)}\n\nshow(${c.bodies.map((b) => `${b.module}()`).join(", ")})\n`)).map(weighed);
      const imported = solids.map(weighed);
      expect(imported.length, name).toBe(count);
      // Its bodies are named as the build names its pieces, below the file's own label.
      if (name === "gearbox.step") expect(c.bodies.map((b) => b.name)).toEqual(["base", "gearbox/input_gear", "gearbox/output_gear"]);
      expect(placed.length, name).toBe(imported.length);
      placed.forEach((b, i) => {
        expect(b.volume / imported[i].volume, `${name}: body ${i}'s volume`).toBeCloseTo(1, 2);
        b.middle.forEach((v, k) => expect(v, `${name}: body ${i}'s middle`).toBeCloseTo(imported[i].middle[k], 1));
      });
    }
  });

  it("caches import_step by file SHA-256 without aliasing caller mutations", { timeout: 180_000 }, async () => {
    const cacheDir = join(DIR, "step-cache");
    const files = join(DIR, "step-cache-src");
    mkdirSync(files, { recursive: true });
    await built(files, MADE);
    const runDir = join(DIR, "step-cache-run");
    mkdirSync(runDir, { recursive: true });
    copyFileSync(join(files, "placed.step"), join(runDir, "placed.step"));
    copyFileSync(join(files, "letters.step"), join(runDir, "letters.step"));
    const script = `from build123d import *
from ocp_vscode import show

p1 = import_step("placed.step")
p1.label = "MUTATED"
p1.color = Color("yellow")
p1.move(Pos(1000, 0, 0))
for leaf in p1.leaves:
    leaf.label = "MUTATED_LEAF"
    leaf.move(Pos(200, 0, 0))

p2 = import_step("placed.step")
l1 = import_step("letters.step")
l1.label = "BAD"
for leaf in l1.leaves:
    leaf.color = Color("green")
l2 = import_step("letters.step")
print("META:" + repr((p2.label, l2.label, [(l.label, tuple(round(c, 2) for c in tuple(l.color)) if l.color else None) for l in p2.leaves + l2.leaves])))
show(p2, l2)
`;
    const first = await runMain(runDir, script, cacheDir);
    const second = await runMain(runDir, script, cacheDir);
    const metaOf = (stderr: string) => stderr.split("\n").find((l) => l.includes("META:"));
    expect(metaOf(first.stderr)).toContain("'placed'");
    expect(metaOf(first.stderr)).toContain("'tag'");
    expect(metaOf(first.stderr)).toContain("'letters'");
    expect(metaOf(second.stderr)).toBe(metaOf(first.stderr));
    const expected = [
      ...heldBeside((await runMain(runDir, 'from build123d import *\nfrom ocp_vscode import show\nshow(import_step("placed.step"), import_step("letters.step"))\n')).out),
    ].map(weighed);
    for (const run of [first, second]) {
      const got = heldBeside(run.out).map(weighed);
      expect(got).toHaveLength(expected.length);
      got.forEach((b, i) => {
        expect(b.volume / expected[i].volume).toBeCloseTo(1, 3);
        b.middle.forEach((v, k) => expect(v).toBeCloseTo(expected[i].middle[k], 2));
      });
    }
    const vxstFiles: string[] = [];
    const walk = (d: string) => {
      if (!existsSync(d)) return;
      for (const entry of readdirSync(d, { withFileTypes: true })) {
        const full = join(d, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".vxst")) vxstFiles.push(full);
      }
    };
    walk(cacheDir);
    expect(vxstFiles.length).toBeGreaterThan(0);

    // Corrupt .vxst files must self-heal (unlink + rewrite) and empty Compound must not assert in _step_remember.
    writeFileSync(vxstFiles[0], Buffer.from("CORRUPT"));
    const recovered = await runMain(
      runDir,
      `from build123d import *
from ocp_vscode import show
from _cad_runner import opcache

opcache._step_remember(b"empty_compound_test", Compound(), 0.01)
p = import_step("placed.step")
l = import_step("letters.step")
show(p, l)
`,
      cacheDir,
    );
    const recoveredGot = heldBeside(recovered.out).map(weighed);
    expect(recoveredGot).toHaveLength(expected.length);
    expect(readFileSync(vxstFiles[0]).subarray(0, 4).toString("ascii")).toBe("VXST");
  });
});

import { stlOf } from "../../engine/build/standin.testing";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { getSession, mutateCode } from "../../document/session";
import { cannotRender } from "../../engine/build/runner";
import { bambuProject } from "../project.testing";
import { changeFiles } from "../../commands/draft";
import { convertModel, importModel, moduleName, useModel } from "./convert";
import { filesOf } from "../../store/project";
import { installed } from "../../testing/restart";
import type { CadReport } from "../shared";
import { block, py } from "../build123d/programs.testing";

await installed();

/**
 * A model file made into files a language reads, and placed in a part: by
 * the agents' import_model into the workspace, by the Files tab's Use in
 * part as a version, in the app's language; and a file the program reads,
 * which cannot be removed.
 */
const FIXTURES = join(import.meta.dirname, "..", "..", "engine", "fixtures");
const step = (name: string) => new Uint8Array(readFileSync(join(FIXTURES, name)));
let n = 0;
const doc = () => `import-${Date.now()}-${n++}`;

/** A 10 mm cube as a binary STL. */
const cubeStl = () => {
  const v = [0, 1].flatMap((x) => [0, 1].flatMap((y) => [0, 1].map((z) => [x * 10, y * 10, z * 10])));
  const faces = [[0, 3, 2], [0, 1, 3], [4, 7, 5], [4, 6, 7], [0, 5, 1], [0, 4, 5], [2, 7, 6], [2, 3, 7], [0, 6, 4], [0, 2, 6], [1, 7, 3], [1, 5, 7]];
  return stlOf({ tris: new Float32Array(faces.flatMap((f) => f.flatMap((i) => v[i]))), count: 12, colors: new Array(12).fill(null) }, "the test");
};

/** The same cube as an STL in text. */
const cubeText = async () => {
  const b = await cubeStl();
  const at = (t: number, k: number) => new DataView(b.buffer, b.byteOffset).getFloat32(84 + t * 50 + 12 + k * 4, true);
  const facets = Array.from({ length: 12 }, (_, t) => `facet normal 0 0 0\nouter loop\n${[0, 1, 2].map((c) => `vertex ${at(t, c * 3)} ${at(t, c * 3 + 1)} ${at(t, c * 3 + 2)}`).join("\n")}\nendloop\nendfacet`);
  return new TextEncoder().encode(`solid cube\n${facets.join("\n")}\nendsolid cube\n`);
};

describe("making a model file into a part's files", () => {
  it("names modules after the file, never after a builtin", () => {
    expect(moduleName("assets/Bracket v2.step")).toBe("bracket_v2_step");
    expect(moduleName("cube.stl")).toBe("cube_stl");
    expect(moduleName("3d part.STP")).toBe("m_3d_part_stp");
    // Letters a name cannot take leave a name of the file's own, one per file.
    expect(moduleName("assets/חלק.stl")).toMatch(/^model_[0-9a-f]{6}_stl$/);
    expect(moduleName("assets/חלק.stl")).not.toBe(moduleName("assets/תושבת.stl"));
    expect(moduleName("class")).toBe("m_class");
  });

  it("says what to export from another tool's own file, and refuses what is no model file", async () => {
    expect(await convertModel("assets/case.f3d", new Uint8Array(4))).toEqual({ refused: expect.stringMatching(/assets\/case\.f3d is a Fusion design; in Fusion, File → Export, type STEP/) });
    expect(await convertModel("notes.pdf", new Uint8Array(4))).toEqual({ refused: expect.stringMatching(/not a model file this reads: it takes STEP, IGES, OpenCascade BREP, KiCad PCB, STL, OBJ, OFF or 3MF/) });
  });
});

describe.skipIf(cannotRender())("models and files in a document", () => {
  it("uses a STEP file in a new document: added as unbuilt work, then placed and built as its first version", async () => {
    const s = await getSession(doc());
    expect(await changeFiles(s, { add: new Map([["assets/bracket.step", step("bracket.step")]]) }, "add assets/bracket.step")).toEqual({ saved: "draft" });
    expect(s.history).toHaveLength(0);
    const r = await useModel(s, "assets/bracket.step");
    expect(r).toMatchObject({ saved: "version" });
    expect(s.history.map((h) => h.label)).toEqual(["import assets/bracket.step"]);
    expect(s.code).toBe(py("# bracket.step as imported\nshow_object(bracket_step())").replace("from ocp_vscode import show\n", "from ocp_vscode import show, show_object\nfrom assets.bracket_step import *\n"));
    expect(s.report?.ok).toBe(true);
    expect((s.report as CadReport | null)?.volume).toBeGreaterThan(6400);
    expect((s.report as CadReport | null)?.colors).toEqual(["#3373cc"]);
    expect([...(await filesOf(s.filesId)).keys()].sort()).toEqual(["assets/bracket.step", "assets/bracket_step.py"]);
  });

  it("uses a Bambu Studio project in a new part with its print settings, each object in its filament's color", async () => {
    const s = await getSession(doc());
    await changeFiles(s, { add: new Map([["assets/box.3mf", (await bambuProject())]]) }, "add assets/box.3mf");
    expect(await useModel(s, "assets/box.3mf")).toMatchObject({ saved: "version" });
    expect(s.code).toBe(
      py("# box.3mf as imported\nshow_object(box_3mf_box_stl())\nshow_object(box_3mf_lid_stl())", '# [Print]\nslicer_settings = "assets/box.3mf"\nlayer_height = 0.16  # [0.08:0.04:0.28]').replace("from ocp_vscode import show\n", "from ocp_vscode import show, show_object\nfrom assets.box_3mf import *\n"),
    );
    expect([s.report?.ok, (s.report as CadReport | null)?.colors]).toEqual([true, ["#000000"]]);
  });

  it("adds a model to a part that has a program, as the part's next version", async () => {
    const s = await getSession(doc());
    expect((await mutateCode(s, () => py(`show(Pos(30, 0, 0) * ${block(10)})`), "write program")).ok).toBe(true);
    expect(await changeFiles(s, { add: new Map([["assets/cube.stl", await cubeStl()]]) }, "add assets/cube.stl")).toEqual({ saved: "version" });
    expect(await useModel(s, "assets/cube.stl")).toMatchObject({ saved: "version" });
    expect(s.code).toBe(py(`show(Pos(30, 0, 0) * ${block(10)})\n\n# cube.stl, imported\nshow_object(cube_stl())`).replace("from ocp_vscode import show\n", "from ocp_vscode import show\nfrom ocp_vscode import show_object\nfrom assets.cube_stl import *\n"));
    expect((s.report as CadReport | null)?.volume).toBeCloseTo(2000, 0);
    expect(await useModel(s, "assets/cube.stl")).toEqual({ refused: "assets/cube.stl is in the part already: main.py uses assets/cube_stl.py" });
    expect(s.history.map((h) => h.label)).toEqual(["write program", "add assets/cube.stl", "import assets/cube.stl"]);
  });

  it("uses a model whose name has quotes in it, and one in a text STL, which build123d reads only as the binary one written beside it", async () => {
    for (const [file, bytes] of [[`assets/6" ruler's.stl`, await cubeStl()], ["assets/text.stl", await cubeText()]] as const) {
      const s = await getSession(doc());
      await changeFiles(s, { add: new Map([[file, bytes]]) }, `add ${file}`);
      expect(await useModel(s, file), file).toMatchObject({ saved: "version" });
      expect([file, s.report?.ok, (s.report as CadReport | null)?.volume]).toEqual([file, true, expect.closeTo(1000, 0)]);
    }
  });

  it("removes a file the program does not read, and refuses one it does", async () => {
    const s = await getSession(doc());
    await changeFiles(s, { add: new Map([["assets/cube.stl", await cubeStl()], ["notes.txt", new TextEncoder().encode("hello")]]) }, "add files");
    expect(await useModel(s, "assets/cube.stl")).toMatchObject({ saved: "version" });
    expect(await changeFiles(s, { remove: ["notes.txt"] }, "remove notes.txt")).toEqual({ saved: "version" });
    expect((await filesOf(s.filesId)).has("notes.txt")).toBe(false);
    expect(await changeFiles(s, { remove: ["assets/cube.stl"] }, "remove assets/cube.stl")).toEqual({ refused: expect.stringMatching(/^the program did not build with that change \(.*\), so nothing was saved$/) });
    expect((await filesOf(s.filesId)).has("assets/cube.stl")).toBe(true);
    expect(await changeFiles(s, { remove: ["main.py"] }, "x")).toEqual({ refused: "not a file of the project: main.py, which is the program" });
    expect(await changeFiles(s, { add: new Map([["../x", new Uint8Array(1)]]) }, "x")).toEqual({ refused: expect.stringMatching(/not plainly inside the project/) });
  });

  it("uses a KiCad PCB file in a new document, placing one assembly call", async () => {
    const s = await getSession(doc());
    const pcb = new TextEncoder().encode('(kicad_pcb (general (thickness 1.6)) (gr_rect (start 0 0) (end 30 20) (layer "Edge.Cuts")))');
    await changeFiles(s, { add: new Map([["assets/board.kicad_pcb", pcb]]) }, "add assets/board.kicad_pcb");
    const r = await useModel(s, "assets/board.kicad_pcb");
    expect(r).toMatchObject({ saved: "version" });
    expect(s.code).toBe(
      py("# board.kicad_pcb as imported\nshow_object(board_kicad_pcb())").replace("from ocp_vscode import show\n", "from ocp_vscode import show, show_object\nfrom assets.board_kicad_pcb import *\n"),
    );
    expect(s.report?.ok).toBe(true);
    expect((s.report as CadReport | null)?.volume).toBeCloseTo(960, 0);
  });

  it("converts a model in the workspace for an agent, leaving main.py to it", async () => {
    const s = await getSession(doc());
    const program = py(`show(${block(1)})`);
    expect((await mutateCode(s, () => program, "write program")).ok).toBe(true);
    await changeFiles(s, { add: new Map([["parts/pinned.step", step("pinned-inch.step")]]) }, "add parts/pinned.step");
    const c = await importModel(s, "parts/pinned.step", {});
    if ("refused" in c) throw new Error(c.refused);
    expect(c.module).toBe("pinned_step");
    expect(s.draft?.code).toBe(program);
    expect([...(await filesOf(s.draft?.filesId)).keys()].sort()).toEqual(["parts/pinned.step", "parts/pinned_step.py"]);
    expect(await importModel(s, "../etc/passwd", {})).toEqual({ refused: expect.stringMatching(/not a model file this reads/) });
    expect(await importModel(s, "../x.step", {})).toEqual({ refused: expect.stringMatching(/not a file of the project/) });
    expect(await importModel(s, "missing.step", {})).toEqual({ refused: "no file missing.step in the project" });
  });

  it("imports models from hyphenated folders and injection-payload folder names without SyntaxError or code execution", async () => {
    const marker = `pwned-${Date.now()}.txt`;
    const cases = [
      "my-parts/bracket.step",
      `os import system; open(${JSON.stringify(marker)}, 'w').write('x') #/bracket.step`,
      "from/bracket.step",
    ];
    for (const path of cases) {
      const s = await getSession(doc());
      await changeFiles(s, { add: new Map([[path, step("bracket.step")]]) }, `add ${path}`);
      const r = await useModel(s, path);
      expect(r, path).toMatchObject({ saved: "version" });
      expect(s.report?.ok, path).toBe(true);
      expect((s.report as CadReport | null)?.volume, path).toBeGreaterThan(6400);
      expect(s.code, path).not.toMatch(/^from os import/m);
      expect(s.code, path).toContain("spec_from_file_location");
      // Second import recognizes it is already placed.
      expect(await useModel(s, path)).toEqual({ refused: expect.stringContaining("is in the part already") });
      expect((await filesOf(s.filesId)).has(marker)).toBe(false);
    }
  });
});

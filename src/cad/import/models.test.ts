import { zip } from "@platform/shared/zip.ts";
import { stlOf } from "../../engine/build/standin.testing";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HeldObjects } from "../mesh/names";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Engine, startEngine } from "../../engine/build/engine";
import { cannotRender } from "../../engine/build/runner";
import { pythonImports } from "../build123d/imports";
import { ROOT } from "../../shared/env";
import { installed } from "../../testing/restart";
import { cpuOf, processesNow } from "../../engine/build/processes.testing";
import { storeFiles } from "../../store/project";
import { buildPart } from "../kind.testing";
import { type ModelFormat, modelFormat, nativeCad } from "./formats";
import { cornersOf, importJob, solidsIn } from "./jobs.testing";
import { boxFaces, mesh } from "../mesh/mesh.testing";
import type { Vec3 } from "../shapes";

await installed();

/**
 * Model files read into bodies by the import's half of the engine: the mesh
 * formats from their bytes, a STEP from the objects of the app's language's
 * build of it, each body placed, named and colored as the file has it, in
 * millimeters, and measured. The STEP fixtures are made by
 * src/engine/fixtures/step-fixtures.py.
 */
const FIXTURES = join(import.meta.dirname, "..", "..", "engine", "fixtures");

/** A 10 mm cube's twelve triangles, wound outward. */
const CUBE = boxFaces([0, 0, 0], [10, 10, 10]);

/** A model file read as the import reads it, its bodies measured. */
const read = (source: Uint8Array | HeldObjects, format: ModelFormat) => importJob("model", source, format, "the test", { inspect: {} });

/** A read's bodies, each by its name and as many triangles as it has; none where it failed. */
async function bodiesOf(source: Uint8Array | HeldObjects, format: ModelFormat) {
  const r = await read(source, format);
  if ("error" in r) throw new Error(r.error);
  return r.inspection!.bodies;
}

const text = (s: string) => new TextEncoder().encode(s);

describe("model files", () => {
  it("knows the formats by extension, and what to export from another tool's own", () => {
    expect(modelFormat("assets/Bracket.STEP")).toBe("step");
    expect(modelFormat("x.stp")).toBe("step");
    expect(modelFormat("x.igs")).toBe("iges");
    expect(modelFormat("scan.stl")).toBe("stl");
    expect(modelFormat("x.3mf")).toBe("3mf");
    expect(modelFormat("notes.pdf")).toBeUndefined();
    expect(nativeCad("case.f3d")).toMatch(/Fusion.*STEP/);
    expect(nativeCad("bracket.SLDPRT")).toMatch(/SolidWorks.*STEP/);
    expect(nativeCad("scan.stl")).toBeUndefined();
  });

  it("reads a binary STL by its size and a text one with several solids", async () => {
    const binary = await stlOf(mesh(CUBE), "the test");
    // A binary header may itself start with "solid".
    binary.set(text("solid made by a tool"), 0);
    const [b] = await bodiesOf(binary, "stl");
    expect(b.triangles).toBe(12);
    expect(b.volume).toBeCloseTo(1000, 3);
    const facet = (t: Vec3[]) => `facet normal 0 0 0\nouter loop\n${t.map((p) => `vertex ${p.join(" ")}`).join("\n")}\nendloop\nendfacet`;
    const solids = `solid first\n${CUBE.map(facet).join("\n")}\nendsolid first\nsolid second\n${facet(CUBE[0])}\nendsolid second\n`;
    expect((await bodiesOf(text(solids), "stl")).map((x) => [x.name, x.triangles])).toEqual([["first", 12], ["second", 1]]);
    expect(await read(text("not a mesh"), "stl")).toEqual({ error: expect.stringMatching(/neither a binary STL nor one in text/) });
  });

  it("reads OBJ objects with quads and negative indices, and OFF with face colors", async () => {
    const obj = `o block\nv 0 0 0\nv 10 0 0\nv 10 10 0\nv 0 10 0\nf 1 2 3 4\no tri\nv 0 0 5\nv 1 0 5\nv 0 1 5\nf -3 -2 -1\n`;
    const r = await read(text(obj), "obj");
    if ("error" in r) throw new Error(r.error);
    expect(r.inspection!.bodies.map((b) => [b.name, b.triangles])).toEqual([["block", 2], ["tri", 1]]);
    expect(Array.from(cornersOf(r.stls[1]).slice(0, 3))).toEqual([0, 0, 5]);
    // A red square and a triangle of no color: the body is the color most of it is.
    const off = `OFF\n# a square and a triangle\n5 2 0\n0 0 0\n10 0 0\n10 10 0\n0 10 0\n0 0 9\n4 0 1 2 3 255 0 0\n3 0 1 4\n`;
    expect((await bodiesOf(text(off), "off")).map((b) => [b.triangles, b.color])).toEqual([[3, "#ff0000"]]);
    expect(await read(text("OFF\n3 1 0\n0 0 0\n1 0 0\n0 1 0\n3 0 1 7\n"), "off")).toEqual({ error: expect.stringMatching(/vertex that is not there/) });
  });

  it("reads a text STL in one pass: 'solid' lines and no endsolid hold no solid, said at once", async () => {
    // Each "solid" searched the rest of the file for its endsolid: 200,000 of them took a minute, a million past the job's time.
    expect(await read(text("solid e\n".repeat(1_000_000)), "stl")).toEqual({ error: "the STL file holds no triangles" });
  });

  it("holds an OFF to its counts: a file that ends before them, or a face listing fewer corners than it says, is refused", async () => {
    const square = "0 0 0\n1 0 0\n1 1 0\n";
    expect(await read(text(`OFF\n1000000 1 0\n${square}3 0 1 2\n`), "off")).toEqual({ error: expect.stringMatching(/ends before its 1000000 vertices do/) });
    expect(await read(text(`OFF\n3 2 0\n${square}3 0 1 2\n`), "off")).toEqual({ error: expect.stringMatching(/ends before its 2 faces do/) });
    expect(await read(text(`OFF\n3 1 0\n${square}100 0 1 2\n`), "off")).toEqual({ error: expect.stringMatching(/face 1 lists 3 of the 100 corners it says it has/) });
  });

  it("reads a 3MF's XML in time of its length: an object of a million attributes", async () => {
    // Each attribute was held against every one before it, to refuse one met again: 200,000 took 17 s, a million past the job's time.
    const attributes = Array.from({ length: 1_000_000 }, (_, i) => `a${i}="1"`).join(" ");
    const xml = `<?xml version="1.0"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object id="1" type="model" ${attributes}><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object></resources><build><item objectid="1"/></build></model>`;
    expect((await bodiesOf(await zip([{ name: "3D/3dmodel.model", data: xml }]), "3mf")).map((b) => b.triangles)).toEqual([1]);
  });

  it("counts what a 3MF's build places before placing it: components ten of the one before past the depth it reads, a build past 10,000 objects or 10 million triangles", async () => {
    const pack = (resources: string, items: string) =>
      zip([{ name: "3D/3dmodel.model", data: `<?xml version="1.0"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources>${resources}</resources><build>${items}</build></model>` }]);
    const triangles = (n: number) =>
      `<object id="1" type="model"><mesh><vertices>${Array.from({ length: n * 3 }, (_, i) => `<vertex x="${i}" y="${i % 3}" z="0"/>`).join("")}</vertices><triangles>${Array.from({ length: n }, (_, t) => `<triangle v1="${t * 3}" v2="${t * 3 + 1}" v3="${t * 3 + 2}"/>`).join("")}</triangles></mesh></object>`;
    const components = (id: number, of: number, n: number) => `<object id="${id}" type="model"><components>${`<component objectid="${of}"/>`.repeat(n)}</components></object>`;
    // Seventeen levels of ten, the triangle under the last past the sixteen the build is read to: 10^16 parts walked to place none.
    const deep = Array.from({ length: 17 }, (_, k) => components(k + 2, k + 1, 10)).join("");
    expect(await read(await pack(triangles(1) + deep, `<item objectid="18"/>`), "3mf")).toEqual({ error: "the 3MF file holds no triangles" });
    expect(await read(await pack(triangles(1), `<item objectid="1"/>`.repeat(10_001)), "3mf")).toEqual({ error: expect.stringMatching(/places 10001 objects, more than the 10000 this reads/) });
    // Read without its measures, its words alone held: on the code before, its ten million triangles were placed and written, an answer of 500 MB.
    const many = await importJob("model", await pack(triangles(1_001) + components(2, 1, 10_000), `<item objectid="2"/>`), "3mf", "the test");
    expect("error" in many && many.error).toMatch(/places 10010000 triangles, more than the 10000000 this reads/);
  });

  it("reads a mesh file into 10 million triangles at most, said before more are made: an OBJ of one face of ten million corners, in 20 MB", async () => {
    // Without its measures, its words alone held: on the code before, a fan of 5 million in 10 MB took the engine past 7.8 GB with them.
    const fan = await importJob("model", text(`v 0 0 0\nv 1 0 0\nv 0 1 0\nf ${"1 2 3 ".repeat(3_333_335)}\n`), "obj", "the test");
    expect("error" in fan && fan.error).toMatch(/its faces make more than the 10000000 triangles this reads/);
  });

  it("reads a 3MF's objects where its build places them, in millimeters", async () => {
    const model = (unit: string, transform: string) =>
      `<?xml version="1.0"?><model unit="${unit}" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources>` +
      `<object id="1" name="leg" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object>` +
      `<object id="2" name="pair" type="model"><components><component objectid="1"/><component objectid="1" transform="1 0 0 0 1 0 0 0 1 5 0 0"/></components></object>` +
      `</resources><build><item objectid="2" transform="${transform}"/></build></model>`;
    const pack = (xml: string) => zip([{ name: "3D/3dmodel.model", data: xml }]);
    const xml = model("inch", "1 0 0 0 1 0 0 0 1 0 0 2");
    const r = await read(await pack(xml), "3mf");
    if ("error" in r) throw new Error(r.error);
    expect(r.inspection!.bodies.map((b) => [b.name, b.triangles])).toEqual([["pair", 2]]);
    // The second leg moved 5 in along x, the pair 2 in up; inches become millimeters.
    const t = Array.from(cornersOf(r.stls[0])).map((x) => Math.round(x * 100) / 100);
    expect(t.slice(0, 3)).toEqual([0, 0, 50.8]);
    expect(t.slice(9, 12)).toEqual([127, 0, 50.8]);
    // Spelled as other tools write it — single quotes, spaces around `=`, the core namespace under a prefix — it reads the same.
    const quoted = xml.replace(/="([^"]*)"/g, " = '$1'");
    const prefixed = xml.replace(/<(\/?)(\w)/g, "<$1ns0:$2").replace("xmlns=", "xmlns:ns0=");
    for (const spelled of [quoted, prefixed]) expect(await read(await pack(spelled), "3mf")).toEqual(r);
  });

  it("reads a slicer's project: its objects' parts from model files of their own, named as the slicer shows them, a negative volume cut and a modifier left out", async () => {
    // As Bambu Studio and OrcaSlicer write it: the root model's object is unnamed and its parts are
    // objects in another model file (the production extension); the slicer's config names it and says what each part is.
    const ns = `xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06" requiredextensions="p"`;
    const box = (id: number, min: Vec3, max: Vec3) => {
      const faces = boxFaces(min, max);
      return `<object id="${id}" type="model"><mesh><vertices>${faces.flat().map(([x, y, z]) => `<vertex x="${x}" y="${y}" z="${z}"/>`).join("")}</vertices><triangles>${faces.map((_, t) => `<triangle v1="${t * 3}" v2="${t * 3 + 1}" v3="${t * 3 + 2}"/>`).join("")}</triangles></mesh></object>`;
    };
    const parts = [1, 3, 4].map((id) => `<component p:path="/3D/Objects/object_1.model" objectid="${id}" transform="1 0 0 0 1 0 0 0 1 0 0 0"/>`).join("");
    const root =
      `<?xml version="1.0"?><model unit="millimeter" ${ns}><resources><object id="2" p:UUID="a" type="model"><components>${parts}</components></object></resources>` +
      `<build><item objectid="2" transform="1 0 0 0 1 0 0 0 1 100 0 0"/><item objectid="2" transform="1 0 0 0 1 0 0 0 1 200 0 0"/></build></model>`;
    const objects = `<?xml version="1.0"?><model unit="millimeter" ${ns}><resources>${box(1, [0, 0, 0], [10, 10, 10])}${box(3, [5, 5, 5], [15, 15, 15])}${box(4, [20, 0, 0], [30, 10, 10])}</resources><build/></model>`;
    const config =
      `<?xml version="1.0"?><config><object id="2"><metadata key="name" value="Lid.stl"/><metadata key="extruder" value="2"/>` +
      `<part id="1" subtype="normal_part"><metadata key="name" value="Lid part"/></part><part id="3" subtype="negative_part"/><part id="4" subtype="modifier_part"/></object>` +
      `<plate><metadata key="plater_name" value="Plate 1"/></plate></config>`;
    const bodies = await bodiesOf(await zip([{ name: "3D/3dmodel.model", data: root }, { name: "3D/Objects/object_1.model", data: objects }, { name: "Metadata/model_settings.config", data: config }]), "3mf");
    // The 10 mm cube less the 5 mm corner the negative volume takes, where each build item puts it; the modifier beside it is no material.
    expect(bodies.map((b) => [b.name, Math.round(b.volume), b.min[0], b.max[0]])).toEqual([["Lid.stl", 875, 100, 110], ["Lid.stl", 875, 200, 210]]);
  });

  it.skipIf(cannotRender())("reads a STEP assembly in inches as the solids of the language's build of it, named and colored, in millimeters", async () => {
    const bodies = await bodiesOf(await solidsIn("pinned-inch.step"), "step");
    expect(bodies.map((b) => [b.name, b.color])).toEqual([
      ["base", "#d93333"],
      ["pin", "#e6cc1a"],
    ]);
    [25.4, 25.4, 6.35].forEach((x, i) => expect(bodies[0].max[i] - bodies[0].min[i]).toBeCloseTo(x, 2));
    expect(bodies.every((b) => b.closed)).toBe(true);
  });

  it("says what is wrong with a file it cannot read, and refuses a file of solids sent as its bytes", async () => {
    expect(await read(new Uint8Array(readFileSync(join(FIXTURES, "bracket.step"))), "step")).toEqual({ error: "a file of solids (STEP) is read from the document's language's build of it, not from its bytes" });
    expect(await read(text("hello"), "stl")).toEqual({ error: expect.stringMatching(/not a STL file/) });
    expect(await read(await zip([{ name: "3D/3dmodel.model", data: "<model><resources/></model>" }]), "3mf")).toEqual({ error: expect.stringMatching(/holds no triangles/) });
    expect(await read(await zip([{ name: "3D/3dmodel.model", data: "<model><resources>" }]), "3mf")).toEqual({ error: expect.stringMatching(/not a 3MF file/) });
  });
});

/**
 * A person's model file that holds or crashes what reads it, read as every
 * such file is, in an isolated child of the engine
 * (the import's and bambu's halves register their readers as children's
 * jobs; a STEP is read by the language's build of it): the child ends at its
 * time or as it crashes, the job says so, and the engine answers the next.
 * Before, the import's and bambu's readers ran on the engine's own threads,
 * where a reader past its time went on as long as its file held it, and one
 * that crashed ended the engine and every job it ran.
 */
describe("a hostile model file", () => {
  const folder = mkdtempSync(join(tmpdir(), "cad-import-"));
  let engine: Engine;
  beforeAll(async () => {
    engine = await startEngine(ROOT, {}, { folder });
  });
  afterAll(() => {
    engine?.end();
    rmSync(folder, { recursive: true, force: true });
  });

  /** 20,000 triangles of 2 mm, each over the one before: an STL of 1 MB that import_model's measures and picture take some seconds over, as 50 MB of it would take minutes. */
  const stacked = Array.from({ length: 20_000 }, (_, i): [Vec3, Vec3, Vec3] => [[-1, -1, i * 1e-6], [1, -1, i * 1e-6], [0, 1, i * 1e-6 + 1]]);
  const looked = (bytes: Uint8Array, format: ModelFormat) => engine.compute("import.model", [bytes, format, "the test", { inspect: {}, picture: { width: 360, height: 270 } }], { timeout: 1000 });
  const answersNext = async () => expect(((await engine.compute("import.model", [await stlOf(mesh(CUBE), "the test"), "stl", "the test", {}], { timeout: 10_000 })).result as { bodies: unknown[] }).bodies).toHaveLength(1);

  /** This test's engine's process, as this process started it in `folder`. */
  const enginePid = () => processesNow().find((p) => p.ppid === process.pid && p.args.includes(folder))!.pid;
  /** The processor time the engine's own process takes over a second and a half: none once a job of its own threads, as a reader past its time was, is ended. */
  const spent = async () => {
    const pid = enginePid();
    const from = cpuOf(pid);
    await new Promise((r) => setTimeout(r, 1500));
    return cpuOf(pid) - from;
  };

  it("that holds its reader past its time, an STL and a 3MF, ends its child then, the engine's own threads idle after, and the engine answers the next", async () => {
    await expect(looked(await stlOf(mesh(stacked), "the test"), "stl")).rejects.toThrow("import.model ran past 1 s and was stopped");
    expect(await spent()).toBeLessThan(300);
    await answersNext();
    const vertices = stacked.flat().map(([x, y, z]) => `<vertex x="${x}" y="${y}" z="${z}"/>`).join("");
    const triangles = stacked.map((_, t) => `<triangle v1="${t * 3}" v2="${t * 3 + 1}" v3="${t * 3 + 2}"/>`).join("");
    const model = `<?xml version="1.0"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object id="1" type="model"><mesh><vertices>${vertices}</vertices><triangles>${triangles}</triangles></mesh></object></resources><build><item objectid="1"/></build></model>`;
    await expect(looked(await zip([{ name: "3D/3dmodel.model", data: model }]), "3mf")).rejects.toThrow("import.model ran past 1 s and was stopped");
    await answersNext();
  });

  it("that nests a slicer project's settings a million deep, which read by recursion ran the reader out of its stack, is no project, and the engine answers the next", async () => {
    const settings = `${"[".repeat(1_000_000)}${"]".repeat(1_000_000)}`;
    expect((await engine.compute("bambu.project", [await zip([{ name: "Metadata/project_settings.config", data: settings }])], { timeout: 10_000 })).result).toBe(null);
    await answersNext();
  });

  it.skipIf(cannotRender())("that crashes or holds its reader, a STEP whose edge is its own edge, which OpenCascade follows until its stack runs out on Linux and for good on macOS, is not read, in words, and the engine answers the next", async () => {
    const path = "assets/loop.step";
    const step = [
      "ISO-10303-21;",
      "HEADER;",
      "FILE_DESCRIPTION((''),'2;1');",
      "FILE_NAME('loop.step','2026-11-20T00:00:00',(''),(''),'','','');",
      "FILE_SCHEMA(('AUTOMOTIVE_DESIGN { 1 0 10303 214 1 1 1 1 }'));",
      "ENDSEC;",
      "DATA;",
      "#1=APPLICATION_CONTEXT('automotive design');",
      "#2=PRODUCT_CONTEXT('',#1,'mechanical');",
      "#3=PRODUCT('p','p','',(#2));",
      "#4=PRODUCT_DEFINITION_FORMATION('','',#3);",
      "#5=PRODUCT_DEFINITION_CONTEXT('part definition',#1,'design');",
      "#6=PRODUCT_DEFINITION('design','',#4,#5);",
      "#7=PRODUCT_DEFINITION_SHAPE('','',#6);",
      "#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);",
      "#9=ADVANCED_BREP_SHAPE_REPRESENTATION('',(#10),#20);",
      "#10=MANIFOLD_SOLID_BREP('',#11);",
      "#11=CLOSED_SHELL('',(#12));",
      "#12=ADVANCED_FACE('',(#13),#30,.T.);",
      "#13=FACE_OUTER_BOUND('',#14,.T.);",
      "#14=EDGE_LOOP('',(#15));",
      "#15=ORIENTED_EDGE('',*,*,#15,.T.);",
      "#20=(GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((#21)) GLOBAL_UNIT_ASSIGNED_CONTEXT((#22,#23,#24)) REPRESENTATION_CONTEXT('',''));",
      "#21=UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.E-07),#22,'','');",
      "#22=(LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.));",
      "#23=(NAMED_UNIT(*) PLANE_ANGLE_UNIT() SI_UNIT($,.RADIAN.));",
      "#24=(NAMED_UNIT(*) SI_UNIT($,.STERADIAN.) SOLID_ANGLE_UNIT());",
      "#30=PLANE('',#31);",
      "#31=AXIS2_PLACEMENT_3D('',#32,#33,#34);",
      "#32=CARTESIAN_POINT('',(0.,0.,0.));",
      "#33=DIRECTION('',(0.,0.,1.));",
      "#34=DIRECTION('',(1.,0.,0.));",
      "ENDSEC;",
      "END-ISO-10303-21;",
    ].join("\n");
    const filesId = await storeFiles("import-loop.step", new Map([[path, text(step)]]));
    // Its build ended where its reader holds it: OpenCascade's recursion as clang builds it for macOS goes on for good.
    const { report } = await buildPart({ code: pythonImports.read(path, "step"), filesId }, AbortSignal.timeout(5000));
    expect([report.ok, report.error]).toEqual([false, expect.stringMatching(/SIGSEGV|the build was stopped/)]);
    await answersNext();
  });
});

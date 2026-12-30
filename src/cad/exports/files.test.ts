import { describe, expect, it } from "vitest";
import { block, py } from "../build123d/programs.testing";
import { partsOf } from "../build123d/parts";
import { madeOf } from "../build123d/poses";
import { buildPart } from "../kind.testing";
import { exportFile } from "../../engine/output/export";
import { cannotRender } from "../../engine/build/runner";
import type { BuildState } from "../../engine/build/state";
import { read3MF } from "../../engine/build/standin.testing";
import { installed } from "../../testing/restart";
import { entryText, unzip } from "../../shared/unzip.testing";
import { billOf } from "../print/bill";
import { printPlan } from "../print/file";

await installed();

/** A part built as its document's is, without a document. */
async function document(code: string): Promise<BuildState> {
  const { report, build } = await buildPart({ code });
  return { id: "exports-files", code, title: "Nothing", history: [], report, shown: build };
}

describe.skipIf(!!cannotRender())("the exports' files", () => {
  it("make no GLB of a part with nothing built, and say so", async () => {
    // Everything subtracted away, and one bought screw, which has no printed part to show.
    const gone = await document(py(`show(${block(10)} - Pos(-5, -5, -5) * ${block(20)})`));
    const bought = await document(py(`screw = Cylinder(1.5, 10)\nscrew.label = "screw"\nscrew.bought = True\nshow(screw)`));
    for (const s of [gone, bought]) expect(await exportFile(s, "glb")).toEqual({ refused: expect.stringMatching(/^there is nothing to look at: the program produced no geometry/) });
  }, 120_000);

  it("includes bought hardware tagged with extras.hardware and explode vectors in GLB while keeping 3MF printed-only", async () => {
    const clamped = await document(
      py(`base = ${block(20, 20, 8)}
base.label = "base"
base.color = Color("#2b2d42")
bolt = Pos(10, 10, 8) * Cylinder(3, 12, align=(Align.CENTER, Align.CENTER, Align.MIN))
bolt.label = "m6_bolt"
bolt.color = Color("#b8c1ce")
bolt.bought = True
bolt_at = bolt.location
show(Compound(children=[base, bolt], label="clamp"))

def exploded():
    bolt.location = Pos(0, 0, 25) * bolt_at`),
    );
    expect(clamped.report?.ok, clamped.report?.error).toBe(true);

    const glb = (await exportFile(clamped, "glb")) as { body: Uint8Array };
    const view = new DataView(glb.body.buffer, glb.body.byteOffset, glb.body.byteLength);
    expect(view.getUint32(0, true)).toBe(0x46546c67);
    const jsonLen = view.getUint32(12, true);
    const gltf = JSON.parse(new TextDecoder().decode(glb.body.subarray(20, 20 + jsonLen))) as {
      nodes: Array<{ name?: string; extras?: { hardware?: boolean; explode?: number[] } }>;
    };
    const baseNode = gltf.nodes.find((n) => n.name === "base");
    const boltNode = gltf.nodes.find((n) => n.name === "m6_bolt");
    expect(baseNode).toBeDefined();
    expect(baseNode?.extras?.hardware).toBeUndefined();
    expect(boltNode?.extras?.hardware).toBe(true);
    expect(boltNode?.extras?.explode).toEqual([0, 0, 25]);

    const threemf = (await exportFile(clamped, "3mf")) as { body: Uint8Array };
    const objects = await read3MF(threemf.body);
    expect(objects).toHaveLength(1);
    expect(objects[0]!.name).not.toContain("m6_bolt");
  }, 120_000);

  it("lie a part of one piece down as `printed()` lays it, in each file made to print", async () => {
    const s = await document(py(`post = ${block(10, 20, 40)}\nshow(post)\n\ndef printed():\n    post.location = Pos(0, 0, 10) * Rot(0, 90, 0)`));
    const stl = ((await exportFile(s, "stl")) as { body: Uint8Array }).body;
    const view = new DataView(stl.buffer, stl.byteOffset, stl.byteLength);
    const heights = Array.from({ length: view.getUint32(80, true) * 3 }, (_, v) => view.getFloat32(84 + Math.floor(v / 3) * 50 + 12 + (v % 3) * 12 + 8, true));
    expect([Math.min(...heights), Math.max(...heights)]).toEqual([0, 10]);
    for (const format of ["3mf", "3mf-bambu"]) {
      const model = (await entryText(((await exportFile(s, format)) as { body: Uint8Array }).body, "3D/3dmodel.model"))!;
      const z = [...model.matchAll(/<vertex [^>]*z="([^"]+)"/g)].map((m) => Number(m[1]));
      expect([format, Math.min(...z), Math.max(...z)]).toEqual([format, 0, 10]);
    }
  }, 120_000);

  it("write a part of one piece in two colors as one object in its 3MF, its inlay in its pocket", async () => {
    const tag = await document(
      py(
        `plate = ${block(30, 20, 3)} - Pos(5, 5, 2) * ${block(20, 10, 1)}\nplate.label = "plate"\nplate.color = Color("#2b2d42")\nletters = Pos(5.02, 5.02, 2) * ${block(19.96, 9.96, 1)}\nletters.label = "letters"\nletters.color = Color("#edc531")\nwhole = Compound(children=[plate, letters], label="tag")\nwhole.one_piece = True\nshow(whole)`,
      ),
    );
    const model = (await entryText(((await exportFile(tag, "3mf")) as { body: Uint8Array }).body, "3D/3dmodel.model"))!;
    // One item, of an object whose components are the two solids where they were built: as items of their own, a slicer may move them apart, or drop the letters 2 mm to the bed.
    const items = [...model.matchAll(/<item objectid="(\d+)"/g)].map((m) => m[1]);
    const components = [...model.matchAll(/<object id="(\d+)" name="([^"]*)" type="model"><components>(.*?)<\/components>/g)].map((m) => [m[1], m[2], [...m[3].matchAll(/<component objectid="(\d+)"\/>/g)].map((c) => c[1])]);
    const meshes = [...model.matchAll(/<object id="(\d+)" [^>]*><mesh>/g)].map((m) => m[1]);
    expect([items.length, components]).toEqual([1, [[items[0], "tag", meshes]]]);
    expect(meshes).toHaveLength(2);
  }, 120_000);

  it("keeps print_in_place pieces together where printed() puts them in both 3MF exports and Print plates, while motions still move them apart", async () => {
    // Two moving pieces (base + lid) separated by a 0.35 mm hinge clearance (> 0.05 mm CONTACT) and in different colors,
    // plus a separate clip outside the print_in_place group. In printed(), lid moves to lie beside base at z = 0.5 mm (still 0.35 mm clear).
    const hinged = await document(
      py(`base = ${block(20, 20, 8)}
base.label = "base"
base.color = Color("#2b2d42")
lid = Pos(0, 0, 8.35) * ${block(20, 20, 3)}
lid.label = "lid"
lid.color = Color("#e86a3a")
lid_at = lid.location
hinged_box = Compound(children=[base, lid], label="hinged_box")
hinged_box.print_in_place = True
clip = Pos(40, 0, 0) * ${block(8, 12, 4)}
clip.label = "clip"
clip.color = Color("#3f8f7b")
show(Compound(children=[hinged_box, clip], label="kit"))

def lid_open(angle):  # [0:110] Open the lid (°)
    lid.location = Pos(20, 0, 8.35) * Rot(0, angle, 0) * Pos(-20, 0, -8.35) * lid_at

def printed():
    lid.location = Pos(20.35, 0, 0.5) * Pos(0, 0, -8.35) * lid_at`),
    );
    expect(hinged.report?.ok, hinged.report?.error).toBe(true);
    // Moving base and lid apart in lid_open() or printed() must NOT trigger one_piece's torn warning.
    expect(hinged.report?.diagnostics.map((d) => d.message).join("\n")).not.toContain("one_piece");

    // Parts Tree still lists base, lid, and clip separately, with base and lid tagged with hinged_box for BOM hover.
    const tree = partsOf(madeOf(hinged.shown!));
    expect(tree.map((p) => [p.name, p.solidNames])).toEqual([
      ["hinged_box/base", ["hinged_box/base", "hinged_box"]],
      ["hinged_box/lid", ["hinged_box/lid", "hinged_box"]],
      ["clip", ["clip"]],
    ]);

    const spanX = (tris: Float32Array) => {
      let lo = Infinity, hi = -Infinity;
      for (let i = 0; i < tris.length; i += 3) {
        lo = Math.min(lo, tris[i]!);
        hi = Math.max(hi, tris[i]!);
      }
      return hi - lo;
    };

    // Plain 3MF: two items (hinged_box as one object with base + lid at 40.35 mm total X span, plus clip beside it).
    const plain = (await exportFile(hinged, "3mf")) as { body: Uint8Array };
    const plainObjects = await read3MF(plain.body);
    expect(plainObjects.map((o) => o.name)).toEqual(["hinged_box", "clip"]);
    const boxPlain = plainObjects.find((o) => o.name === "hinged_box")!;
    // Base [0..20] + 0.35 mm clearance + lid [20.35..40.35] => 40.35 mm wide in X, never split apart to 45 mm.
    expect(spanX(boxPlain.mesh.tris)).toBeCloseTo(40.35, 1);

    // Bambu 3MF: hinged_box stays one multi-color assembly object on its plate, keeping base + lid interlocked (40.35 mm span).
    const bambu = (await exportFile(hinged, "3mf-bambu")) as { body: Uint8Array };
    const bambuObjects = await read3MF(bambu.body);
    expect(bambuObjects.map((o) => o.name)).toEqual(["hinged_box", "clip"]);
    const boxBambu = bambuObjects.find((o) => o.name === "hinged_box")!;
    expect(spanX(boxBambu.mesh.tris)).toBeCloseTo(40.35, 1);
    const bambuModel = (await entryText(bambu.body, "3D/3dmodel.model"))!;
    const bambuItems = [...bambuModel.matchAll(/<item objectid="(\d+)"/g)];
    expect(bambuItems).toHaveLength(2);

    // Print plates and BOM keep hinged_box as one printed unit alongside clip.
    const plan = await printPlan(hinged);
    expect(plan && "plates" in plan).toBe(true);
    const platePieces = (plan as { plates: Array<{ pieces: string[] }> }).plates.flatMap((p) => p.pieces);
    expect(platePieces.sort()).toEqual(["clip", "hinged_box"]);
    const bill = (await billOf(hinged))!;
    expect(bill.printed.map((r) => r.name)).toEqual(["hinged_box", "clip"]);
  }, 120_000);

  it("writes a 2D dimensioned orthographic SVG blueprint with exact mm and Ø callouts, and refuses empty parts", async () => {
    const flange = await document(
      py(
        `plate = Box(80, 40, 10, align=(Align.CENTER, Align.CENTER, Align.MIN))
plate = fillet(plate.edges().filter_by(Axis.Z), 5)
plate -= Cylinder(8, 20)
plate -= [Pos(x, y, 0) * Cylinder(3, 20) for x in (-30, 30) for y in (-12, 12)]
plate.label = "mounting_flange"
show(plate)`,
      ),
    );
    const made = await exportFile(flange, "svg");
    expect(made && "body" in made).toBe(true);
    const file = made as { body: Uint8Array; contentType: string; filename: string };
    expect(file.contentType).toBe("image/svg+xml");
    expect(file.filename).toMatch(/\.svg$/);
    const svg = Buffer.from(file.body).toString("utf8");
    expect(svg).toContain("<svg ");
    for (const label of ["TOP (X–Y)", "FRONT (X–Z)", "RIGHT (Y–Z)", "ISOMETRIC 3/4", "80.0 mm", "40.0 mm", "10.0 mm", "Ø16.0", "4× Ø6.0", "4× R5.0", "mounting_flange"]) {
      expect(svg).toContain(label);
    }
    expect(svg).toContain('stroke-dasharray="4 3"');

    const gone = await document(py(`show(${block(10)} - Pos(-5, -5, -5) * ${block(20)})`));
    expect(await exportFile(gone, "svg")).toEqual({ refused: expect.stringMatching(/^there is nothing to draw: the program produced no geometry/) });
  }, 120_000);

  it("embeds cover thumbnails in plain 3MF exports and writes an offline A4 print sheet HTML export", async () => {
    const part = await document(
      py(
        `arm = ${block(40, 15, 8)}\narm.label = "arm"\narm.color = Color("#5e83a8")\ncap = Pos(50, 0, 0) * ${block(12, 12, 5)}\ncap.label = "cap"\ncap.color = Color("#e4c236")\nshow(Compound(children=[arm, cap], label="kit"))`,
        "# [Print]\nwalls_arm = 4\ninfill_arm = 35\nplate_cap = 2\n# [Hidden]",
      ),
    );
    const plain = (await exportFile(part, "3mf")) as { body: Uint8Array };
    const entries = await unzip(plain.body);
    expect([...entries.get("Auxiliaries/.thumbnails/thumbnail_3mf.png")!.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect(entries.has("Auxiliaries/.thumbnails/thumbnail_middle.png")).toBe(true);
    expect(entries.has("Auxiliaries/.thumbnails/thumbnail_small.png")).toBe(true);
    expect(new TextDecoder().decode(entries.get("_rels/.rels"))).toContain("metadata/thumbnail");
    expect(new TextDecoder().decode(entries.get("[Content_Types].xml"))).toContain('Extension="png"');

    const sheet = await exportFile(part, "sheet");
    expect(sheet && "body" in sheet).toBe(true);
    const file = sheet as { body: string; contentType: string; filename: string };
    expect(file.contentType).toBe("text/html; charset=utf-8");
    expect(file.filename).toMatch(/ sheet\.html$/);
    expect(file.body).toContain("<!doctype html>");
    expect(file.body).toContain("@page { size: A4; margin: 12mm; }");
    expect(file.body).toContain("data:image/png;base64,");
    expect(file.body).toContain("Wall loops 4 · Sparse infill density 35%");
    expect(file.body).toContain("arm");
    expect(file.body).toContain("cap");
    expect(file.body).not.toMatch(/<script\b/i);

    const single = (await exportFile(await document(py(`show(${block(15)})`)), "3mf")) as { body: Uint8Array };
    expect((await unzip(single.body)).has("Auxiliaries/.thumbnails/thumbnail_3mf.png")).toBe(true);

    const gone = await document(py(`show(${block(10)} - Pos(-5, -5, -5) * ${block(20)})`));
    expect(await exportFile(gone, "sheet")).toEqual({ refused: expect.stringMatching(/^there is nothing to print/) });
  }, 120_000);

  it("exports a self-contained MuJoCo MJCF XML scene and refuses empty geometry", async () => {
    const part = await document(py(`box = ${block(20, 15, 10)}\nbox.label = "block"\nshow(box)`));
    const mjcf = await exportFile(part, "mjcf");
    expect(mjcf && "body" in mjcf).toBe(true);
    const file = mjcf as { body: string; contentType: string; filename: string };
    expect(file.contentType).toBe("application/xml; charset=utf-8");
    expect(file.filename).toMatch(/ mjcf\.xml$/);
    expect(file.body).toContain("<mujoco");
    expect(file.body).toContain("<worldbody>");
    expect(file.body).toContain("</mujoco>");

    const gone = await document(py(`show(${block(10)} - Pos(-5, -5, -5) * ${block(20)})`));
    expect(await exportFile(gone, "mjcf")).toEqual({ refused: expect.stringMatching(/^there is nothing to simulate/) });
  }, 120_000);
});

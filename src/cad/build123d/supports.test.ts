import { describe, expect, it } from "vitest";
import { allCommands } from "../../commands/table";
import type { Doc } from "../../commands/commands";
import { getSession, mutateCode } from "../../document/session";
import { cannotRender } from "../../engine/build/runner";
import { read3MF } from "../../engine/build/standin.testing";
import type { BuildState } from "../../engine/build/state";
import { exportFile } from "../../engine/output/export";
import { entryText } from "../../shared/unzip.testing";
import { installed } from "../../testing/restart";
import { explodeView, piecesInside } from "../explode";
import { buildPart } from "../kind.testing";
import { printPlan } from "../print/file";
import type { CadReport } from "../shared";
import { block, py } from "./programs.testing";
import { treeFitMap } from "./tree";

await installed();

/**
 * The supports a program makes with its part (`support = True`) and its
 * pause blanks (`support = "blank"`): no part of what is made, so in none of
 * its figures, its pieces, its motion's or its sliders' faults, its GLB or
 * its fit map; a support in the files made to print by the piece it holds
 * up, one object with it in that piece's filament, or its own material's;
 * and a blank an object of its own, which the print pauses to take in and
 * rests on.
 */
const document = async (code: string, title = "Shelf"): Promise<BuildState & { report: CadReport }> => {
  const { report, build } = await buildPart({ code });
  expect(report.ok, report.error).toBe(true);
  return { id: "supports", code, title, history: [], report, shown: build };
};

/** A post with a shelf 30 mm out from its top, 36 mm up. */
const BRACKET = `bracket = ${block(10, 20, 40)} + Pos(10, 0, 36) * ${block(30, 20, 4)}\nbracket.label, bracket.color = "bracket", Color("#3b82f6")`;
/** What holds the shelf up as it prints, a layer short of it. */
const PROP = `prop = Pos(14, 0, 0) * ${block(26, 20, 35.8)}\nprop.label, prop.color, prop.support = "prop", Color("#a3a3a3"), True`;
const [BRACKET_VOLUME, PROP_VOLUME] = [10 * 20 * 40 + 30 * 20 * 4, 26 * 20 * 35.8];
const shown = (...names: string[]) => `show(Compound(children=[${names.join(", ")}], label="set"))`;

const bytesOf = async (s: BuildState, format: string) => ((await exportFile(s, format)) as { body: Uint8Array }).body;

/** A binary STL's box and volume. */
function stlOf(bytes: Uint8Array): { size: number[]; volume: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const [min, max] = [[Infinity, Infinity, Infinity], [-Infinity, -Infinity, -Infinity]];
  let volume = 0;
  for (let t = 0; t < view.getUint32(80, true); t++) {
    const [a, b, c] = [0, 1, 2].map((k) => [0, 1, 2].map((i) => view.getFloat32(84 + t * 50 + 12 + (k * 3 + i) * 4, true))) as [number[], number[], number[]];
    for (const p of [a, b, c]) for (const i of [0, 1, 2]) [min[i], max[i]] = [Math.min(min[i]!, p[i]!), Math.max(max[i]!, p[i]!)];
    volume += (a[0]! * (b[1]! * c[2]! - b[2]! * c[1]!) - a[1]! * (b[0]! * c[2]! - b[2]! * c[0]!) + a[2]! * (b[0]! * c[1]! - b[1]! * c[0]!)) / 6;
  }
  return { size: max.map((v, i) => Math.round((v - min[i]!) * 100) / 100), volume };
}

/** How many objects a Bambu project holds, and the filament of each part of them, by its name. */
async function partsIn(project: Uint8Array): Promise<{ objects: number; parts: string[][] }> {
  const config = (await entryText(project, "Metadata/model_settings.config"))!;
  return { objects: config.match(/<object id=/g)?.length ?? 0, parts: [...config.matchAll(/<part [^>]*><metadata key="name" value="([^"]*)"\/>.*?<metadata key="extruder" value="(\d+)"\/>/g)].map((m) => [m[1]!, m[2]!]) };
}

/** What a command says of a document of `code`. */
async function said(command: string, code: string): Promise<string> {
  const s = await getSession(`supports-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  await mutateCode(s, () => code, "write program");
  const doc: Doc = { id: () => s.id, current: async () => s, link: (path) => `http://app.test${path}`, bring: async () => ({ error: "nothing is fetched here" }), asked: new Set() };
  return (await allCommands()[command]!.run(doc, {})).lines.join("\n");
}

describe.skipIf(cannotRender())("a support made with a part", () => {
  it("is in none of the part's figures, pieces or pictures of use, and said beside them", { timeout: 60_000 }, async () => {
    const s = await document(py(`${BRACKET}\n${PROP}\n${shown("bracket", "prop")}`));
    expect(s.report).toMatchObject({ volume: expect.closeTo(BRACKET_VOLUME, 3), solidCount: 1, bbox: { size: [40, 20, 40] }, supportVolumes: [expect.closeTo(PROP_VOLUME, 3)], colors: ["#3b82f6"] });
    expect([s.report.pieces, s.report.diagnostics.map((d) => d.code)]).toEqual([undefined, ["overhang"]]);
    expect((await explodeView(s))!.pieces.map((p) => [p.name, p.supports?.length])).toEqual([["bracket", 1]]);
    // The GLB is the part as it is used: the support is off it.
    const glb = Buffer.from(await bytesOf(s, "glb"));
    const { nodes } = JSON.parse(glb.subarray(20, 20 + glb.readUInt32LE(12)).toString()) as { nodes: Array<{ name?: string }> };
    expect(nodes.flatMap((n) => n.name ?? [])).not.toContain("prop");
    // A support built by itself is the part being made.
    const alone = await document(py(`show(support_pillar(20))`));
    expect([alone.report.solidCount, alone.report.supportVolumes]).toEqual([1, undefined]);
  });

  it("prints by the piece it holds up, one object with it in its filament, and holds up what is over it", { timeout: 60_000 }, async () => {
    const s = await document(py(`${BRACKET}\n${PROP}\n${shown("bracket", "prop")}`));
    expect(await printPlan(s)).toMatchObject({ plates: [{ pieces: ["Shelf"], support: [], turns: [] }] });
    expect(await printPlan(await document(py(`${BRACKET}\nshow(bracket)`)))).toMatchObject({ plates: [{ pieces: ["Shelf"], support: [{ piece: "shelf", said: expect.stringContaining("floating cantilever") }] }] });
    expect(await partsIn(await bytesOf(s, "3mf-bambu"))).toEqual({ objects: 1, parts: [["#3b82f6", "1"], ["prop", "1"]] });
    // The files of no filaments hold both where they stand.
    const stl = stlOf(await bytesOf(s, "stl"));
    expect([stl.size, stl.volume]).toEqual([[40, 20, 40], expect.closeTo(BRACKET_VOLUME + PROP_VOLUME, 0)]);

    // Beside two pieces, it goes with the one it stands by as they are laid out to print.
    const two = await document(
      py(`${BRACKET}
${PROP}
lid = Pos(0, 0, 40.2) * ${block(40, 20, 3)}
lid.label = "lid"
${shown("lid", "bracket", "prop")}

def printed():
    lid.location = Pos(60, 0, -40.2) * lid.location`),
    );
    expect([two.report.pieces, two.report.supportVolumes?.length]).toEqual([2, 1]);
    expect(await printPlan(two)).toMatchObject({ plates: [{ pieces: ["bracket"], support: [] }, { pieces: ["lid"] }] });
    expect((await partsIn(await bytesOf(two, "3mf-bambu"))).parts.map(([name]) => name)).toEqual(["#3b82f6", "prop", "bare"]);
    expect((await read3MF(await bytesOf(two, "3mf"))).map((o) => o.name)).toEqual(["bracket", "lid"]);
    expect(stlOf(await bytesOf(two, "stl")).volume).toBeCloseTo(BRACKET_VOLUME + PROP_VOLUME + 40 * 20 * 3, 0);
  });

  it("prints in its own material's filament where its program gives it one", { timeout: 60_000 }, async () => {
    const s = await document(py(`${BRACKET}\n${PROP}\nprop.print_material = "PETG"\n${shown("bracket", "prop")}`));
    const project = await bytesOf(s, "3mf-bambu");
    expect(await partsIn(project)).toEqual({ objects: 1, parts: [["#3b82f6", "1"], ["prop", "2"]] });
    expect((JSON.parse((await entryText(project, "Metadata/project_settings.config"))!) as { filament_type: string[] }).filament_type).toEqual(["PLA", "PETG"]);
  });

  it("is in no motion's way, keeps no bought part with it, and a setting that changes it alone is live", { timeout: 60_000 }, async () => {
    // The lever slides through where the prop stands, which is off by then; the bolt stands in the prop, and stays where it is as the print is laid out.
    const slid = py(`${BRACKET}
${PROP}
lever = Pos(16, 30, 10) * ${block(8, 20, 4)}
lever.label = "lever"
lever_at = lever.location
bolt = Pos(30, 20, 0) * Cylinder(6, 20, align=(Align.CENTER, Align.CENTER, Align.MIN))
bolt.label, bolt.bought = "bolt", "after"
${shown("bracket", "lever", "prop", "bolt")}

def slide(y):  # [0:60] Slide (mm)
    lever.location = Pos(0, -y, 0) * lever_at

def printed():
    bracket.location = Pos(0, 80, 0)
    prop.location = Pos(0, 80, 0) * prop.location
    lever.location = Pos(0, 0, -10) * lever_at`);
    expect(await said("check_motion", slid)).toMatch(/^slide: 25 positions from 0 to 60, all clear — 2 printed pieces and 1 bought part clear of each other throughout/);
    const s = await document(slid);
    expect(s.report.diagnostics.filter((d) => d.severity !== "info")).toEqual([]);
    expect(await piecesInside(s)).toEqual([]);
    expect((await treeFitMap(s))!.stats).toMatchObject({ interferingAreaMm2: 0, touchingAreaMm2: 0 });
    expect(await said("check_params", py(`${BRACKET}\n${PROP.replace("26, 20, 35.8", "prop_long, 20, 35.8")}\n${shown("bracket", "prop")}`, "# Prop's length\nprop_long = 26  # [10:1:26]"))).toMatch(/Nothing to fix\./);
  });
});

describe.skipIf(cannotRender())("a pause blank", () => {
  it("prints before what it is laid into, which pauses for it over its top and rests on it", { timeout: 60_000 }, async () => {
    const blank = (made: string) => document(py(`${BRACKET}\nplug = pause_blank(Pos(10.2, 0, 0) * ${block(29.8, 20, 36)}${made}\n${shown("bracket", "plug")}\n\ndef printed():\n    plug.location = Pos(60, 0, 0) * plug.location`));
    const s = await blank(`, label="plug")`);
    expect([s.report.volume, s.report.solidCount, s.report.supportVolumes?.length]).toEqual([expect.closeTo(BRACKET_VOLUME, 3), 1, 1]);
    const plan = (await printPlan(s))!;
    expect(plan).toMatchObject({ plates: [{ pieces: ["plug"], pauses: [] }, { pieces: ["Shelf"], pauses: [{ z: 36.2, pieces: ["Shelf"], parts: 1, picture: expect.stringMatching(/^data:image\/png/) }], support: [], turns: [] }] });
    const project = await bytesOf(s, "3mf-bambu");
    expect(await partsIn(project)).toEqual({ objects: 2, parts: [["#3b82f6", "1"], ["plug", "1"]] });
    expect([...(await entryText(project, "Metadata/custom_gcode_per_layer.xml"))!.matchAll(/<layer top_z="([\d.]+)" type="1"/g)].map((m) => m[1])).toEqual(["36.2"]);
    expect((await read3MF(await bytesOf(s, "3mf"))).map((o) => o.name)).toEqual(["Shelf", "plug"]);
    // Its own material is a filament of its own, and its program may pause before its top, a height as the print is laid out.
    const own = await blank(`, z_top=20, label="plug")\nplug.print_material = "PETG"`);
    expect(await printPlan(own)).toMatchObject({ plates: [{ pieces: ["plug"] }, { pieces: ["Shelf"], pauses: [{ z: 20.2, parts: 1 }] }] });
    expect((await partsIn(await bytesOf(own, "3mf-bambu"))).parts).toEqual([["#3b82f6", "1"], ["plug", "2"]]);
  });

  it("sits in its piece wherever `printed()` turns that, and pauses over what is its top there", { timeout: 60_000 }, async () => {
    // Modeled the other way up: the shelf at the bottom, the plug over it.
    const s = await document(
      py(`bracket = ${block(10, 20, 40)} + Pos(10, 0, 0) * ${block(30, 20, 4)}
bracket.label = "bracket"
plug = pause_blank(Pos(10.2, 0, 4) * ${block(29.8, 20, 36)}, label="plug")
${shown("bracket", "plug")}

def printed():
    bracket.location = Pos(0, 20, 40) * Rot(180, 0, 0)
    plug.location = Pos(60, 0, -4) * plug.location`),
    );
    expect(await printPlan(s)).toMatchObject({ plates: [{ pieces: ["plug"] }, { pieces: ["Shelf"], pauses: [{ z: 36.2, parts: 1 }], support: [] }] });
  });
});

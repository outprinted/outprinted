import { type ParsedMesh } from "../mesh/triangles";
import { concatMeshes, growBox } from "../mesh/triangles.testing";
import { beforeAll, describe, expect, it } from "vitest";
import { entryText, unzip } from "../../shared/unzip.testing";
import { read3MF } from "../../engine/build/standin.testing";
import { box } from "../mesh/mesh.testing";
import { bambuProject } from "../project.testing";
import { PRINTERS, type Printer } from "./printers";
import type { AskedSettings, PrintSettings } from "./settings";
import type { PrintPiece } from "./jobs";
import { printInput, printJob } from "./jobs.testing";

/** The Bambu project print's half of the engine writes of the pieces, each a mesh of its own, for `printer` where it names one. */
async function projectOf(pieces: Array<{ name: string; mesh: ParsedMesh }>, printer?: Printer, settings: PrintSettings = {}, slicerFile?: { path: string; bytes: Uint8Array }): Promise<Uint8Array> {
  return ((await printJob("bambuFile", printInput(pieces, { printer, settings, slicerFile }))) as { file: Uint8Array }).file;
}

/** Each object's own settings in a Bambu project, as model_settings.config lists them, its parts' left out. */
const objectKeys = async (file: Uint8Array) =>
  [...(await entryText(file, "Metadata/model_settings.config"))!.matchAll(/<object id="\d+">([\s\S]*?)<\/object>/g)].map((m) =>
    Object.fromEntries([...m[1].replace(/<part [\s\S]*?<\/part>/g, "").matchAll(/key="(\w+)" value="([^"]*)"/g)].map((k) => [k[1], k[2]])),
  );

/** Repaint some triangles, as a union does: the face is black, the solid is not. */
function paint(mesh: ParsedMesh, from: number, to: number, color: string): ParsedMesh {
  const colors = [...mesh.colors];
  for (let t = from; t < to; t++) colors[t] = color;
  return { ...mesh, colors };
}

const PLATE = box([0, 0, 0], [20, 10, 4], "#ea5242");
/** An insert filling a pocket shares every vertex of that pocket with the plate. */
const INSERT = box([20, 0, 0], [24, 10, 4], "#1a1a1a");

describe("the Bambu project", () => {
  let bytes: Uint8Array;
  beforeAll(async () => {
    bytes = await projectOf([{ name: "alien", mesh: concatMeshes([PLATE, INSERT]) }]);
  });

  it("puts the colors of one piece in one object, as parts on their own filaments", async () => {
    const config = (await entryText(bytes, "Metadata/model_settings.config"))!;
    expect(config).toMatch(/<object id="4">/); // 1 is the material table, 2 and 3 the part meshes
    expect(config.match(/<part /g)).toHaveLength(2);
    expect(config).toMatch(/<part id="2"[\s\S]*?key="extruder" value="1"/);
    expect(config).toMatch(/<part id="3"[\s\S]*?key="extruder" value="2"/);
    expect(config).toMatch(/key="name" value="alien"/);
  });

  it("names one filament per color, in the order the parts refer to", async () => {
    const project = JSON.parse((await entryText(bytes, "Metadata/project_settings.config"))!);
    expect(project.filament_colour).toEqual(["#EA5242", "#1A1A1A"]);
    expect(project.filament_type).toEqual(["PLA", "PLA"]);
    expect(project.from).toBe("project");
  });

  it("stays a 3MF any other slicer can read", async () => {
    const xml = (await entryText(bytes, "3D/3dmodel.model"))!;
    expect(xml.match(/<component /g)).toHaveLength(2);
    expect(xml.match(/<item /g)).toHaveLength(1);
    const back = { count: (await read3MF(bytes)).reduce((n, o) => n + o.mesh.count, 0) };
    expect(back.count).toBe(24);
  });

  it("carries its colors as a color group, the one table Bambu reads from a 3MF it did not write", async () => {
    const xml = (await entryText(bytes, "3D/3dmodel.model"))!;
    expect(xml).toContain('<m:colorgroup id="1"><m:color color="#EA5242FF"/><m:color color="#1A1A1AFF"/></m:colorgroup>');
    expect(xml).toContain('xmlns:m="http://schemas.microsoft.com/3dmanufacturing/material/2015/02"');
    expect(xml).not.toContain("<basematerials");
  });

  it("paints a color welded onto a solid with that color's filament, so it prints in it", async () => {
    // Two of the plate's faces black, four triangles: the plate red on filament 1, those faces painted with filament 2.
    const painted = await projectOf([{ name: "alien", mesh: paint(PLATE, 0, 4, "#1a1a1a") }]);
    const xml = (await entryText(painted, "3D/3dmodel.model"))!;
    expect(xml.match(/paint_color="8"/g)).toHaveLength(4);
    expect(xml.match(/paint_color=/g)).toHaveLength(4);
    expect(JSON.parse((await entryText(painted, "Metadata/project_settings.config"))!).filament_colour).toEqual(["#EA5242", "#1A1A1A"]);
  });

  it("holds the same color to one filament across every object", async () => {
    const two = await projectOf([{ name: "alien", mesh: concatMeshes([PLATE, INSERT, box([100, 0, 0], [104, 10, 4], "#1a1a1a")]) }]);
    const config = (await entryText(two, "Metadata/model_settings.config"))!;
    expect(config.match(/<object /g)).toHaveLength(2);
    expect([...config.matchAll(/<part id="\d+"[\s\S]*?key="extruder" value="(\d+)"/g)].map((m) => m[1])).toEqual(["1", "2", "2"]);
    expect(JSON.parse((await entryText(two, "Metadata/project_settings.config"))!).filament_colour).toEqual(["#EA5242", "#1A1A1A"]);
  });

  it("without a printer is not tagged as Bambu Studio's and names no printer, so opening it keeps the user's own", async () => {
    expect((await entryText(bytes, "3D/3dmodel.model"))).toContain('<metadata name="Application">the app</metadata>');
    expect(JSON.parse((await entryText(bytes, "Metadata/project_settings.config"))!).printer_settings_id).toBeUndefined();
    expect((await entryText(bytes, "Metadata/model_settings.config"))).not.toContain("<plate>");
  });
});

describe("the Bambu project for a printer", () => {
  const mini = PRINTERS.find((p) => p.name === "Bambu Lab A1 mini 0.4 nozzle")!;
  // Five 80 mm squares, lifted off z = 0: four fill the A1 mini's 180 mm bed, the fifth starts a second plate.
  const squares = [0, 1, 2, 3, 4].map((i) => box([i * 100, 0, 10], [i * 100 + 80, 80, 20], "#ea5242"));
  let bytes: Uint8Array;
  beforeAll(async () => {
    bytes = await projectOf(squares.map((mesh, i) => ({ name: `square ${i + 1}`, mesh })), mini);
  });

  it("fills as many of the printer's plates as the pieces need, each piece inside its own, where Bambu Studio lays the plates", async () => {
    const config = (await entryText(bytes, "Metadata/model_settings.config"))!;
    const names = new Map([...config.matchAll(/<object id="(\d+)"><metadata key="name" value="([^"]+)"/g)].map((m) => [m[1], m[2]]));
    const plates = [...config.matchAll(/<plate>([\s\S]*?)<\/plate>/g)].map((p) => [...p[1].matchAll(/key="object_id" value="(\d+)"/g)].map((m) => names.get(m[1])!));
    expect(plates).toEqual([["square 1", "square 2", "square 3", "square 4"], ["square 5"]]);
    // Where each square's corner lands, standing on the bed: the first four
    // two by two, 5 mm apart and centered on the first plate; the fifth
    // centered on the second, which Bambu Studio puts 1.2 beds (216 mm) to
    // the right of the first.
    const corners = (await read3MF(bytes)).map(({ name, mesh }) => {
      const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
      for (let t = 0; t < mesh.count; t++) growBox(min, max, mesh.tris, t);
      return [name, min];
    });
    expect(Object.fromEntries(corners)).toEqual({
      "square 1": [7.5, 7.5, 0],
      "square 2": [92.5, 7.5, 0],
      "square 3": [7.5, 92.5, 0],
      "square 4": [92.5, 92.5, 0],
      "square 5": [216 + 50, 50, 0],
    });
  });

  it("fills the room beside a big piece before it starts another plate, whichever piece the program shows first", async () => {
    const a1 = PRINTERS.find((p) => p.name === "Bambu Lab A1 0.4 nozzle")!;
    const dock = { name: "dock", mesh: box([0, 0, 0], [221, 241, 8], "#24313d") };
    const carriers = [1, 2, 3].map((n) => ({ name: `carrier ${n}`, mesh: box([0, 0, 0], [22, 24, 8], "#24313d") }));
    for (const pieces of [[dock, ...carriers], [...carriers, dock]]) {
      const corners = (await read3MF(await projectOf(pieces, a1))).map(({ name, mesh }) => {
        const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
        for (let t = 0; t < mesh.count; t++) growBox(min, max, mesh.tris, t);
        return [name, min];
      });
      // The carriers in a column 5 mm beside the dock and 5 mm apart, all centered on the one 256 mm plate.
      expect(Object.fromEntries(corners)).toEqual({ dock: [4, 7.5, 0], "carrier 1": [230, 7.5, 0], "carrier 2": [230, 36.5, 0], "carrier 3": [230, 65.5, 0] });
    }
  });

  it("lays pieces in different materials out on plates apart, each keeping the prime tower's room only where it prints in more than one filament", async () => {
    // Report 376c55f2: a TPU liner among PETG pieces shared their plate and changed filament on every layer, 246 times.
    const liner = { ...squares[4], faces: new Int32Array(squares[4].count), materials: ["TPU for AMS"] };
    const file = await projectOf([{ name: "square 1", mesh: squares[0] }, { name: "liner", mesh: liner }, { name: "square 2", mesh: squares[1] }], mini, { material: "PETG" });
    const config = (await entryText(file, "Metadata/model_settings.config"))!;
    const names = new Map([...config.matchAll(/<object id="(\d+)"><metadata key="name" value="([^"]+)"/g)].map((m) => [m[1], m[2]]));
    const plates = [...config.matchAll(/<plate>([\s\S]*?)<\/plate>/g)].map((p) => [...p[1].matchAll(/key="object_id" value="(\d+)"/g)].map((m) => names.get(m[1])!));
    expect(plates).toEqual([["square 1", "square 2"], ["liner"]]);
    expect(JSON.parse((await entryText(file, "Metadata/project_settings.config"))!).filament_type).toEqual(["PETG", "TPU-AMS"]);
    // Each plate in one filament, so no tower's room: the two squares side by side, centered on the first; the liner centered on the second.
    const corners = (await read3MF(file)).map(({ name, mesh }) => {
      const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
      for (let t = 0; t < mesh.count; t++) growBox(min, max, mesh.tris, t);
      return [name, min];
    });
    expect(Object.fromEntries(corners)).toEqual({ "square 1": [7.5, 50, 0], "square 2": [92.5, 50, 0], liner: [216 + 50, 50, 0] });
  });

  it("splits monochrome pieces of different colors onto separate single-color plates without a prime tower, while keeping same-color pieces together", async () => {
    const red1 = box([0, 0, 0], [30, 30, 10], "#ea5242");
    const red2 = box([40, 0, 0], [70, 30, 10], "#ea5242");
    const black1 = box([80, 0, 0], [110, 30, 10], "#1a1a1a");
    const black2 = box([120, 0, 0], [150, 30, 10], "#1a1a1a");
    const white = box([160, 0, 0], [190, 30, 10], "#ffffff");
    const file = await projectOf(
      [
        { name: "red 1", mesh: red1 },
        { name: "black 1", mesh: black1 },
        { name: "red 2", mesh: red2 },
        { name: "white", mesh: white },
        { name: "black 2", mesh: black2 },
      ],
      mini,
    );
    const config = (await entryText(file, "Metadata/model_settings.config"))!;
    const names = new Map([...config.matchAll(/<object id="(\d+)"><metadata key="name" value="([^"]+)"/g)].map((m) => [m[1], m[2]]));
    const plates = [...config.matchAll(/<plate>([\s\S]*?)<\/plate>/g)].map((p) => [...p[1].matchAll(/key="object_id" value="(\d+)"/g)].map((m) => names.get(m[1])!));
    expect(plates).toEqual([["red 1", "red 2"], ["black 1", "black 2"], ["white"]]);
    const project = JSON.parse((await entryText(file, "Metadata/project_settings.config"))!);
    expect(project.filament_colour.sort()).toEqual(["#1A1A1A", "#EA5242", "#FFFFFF"]);
    expect(project.wipe_tower_x).toBeUndefined();
    expect(project.wipe_tower_y).toBeUndefined();
    // Each plate uses a single filament and centers its pieces without reserving prime-tower room.
    const corners = Object.fromEntries(
      (await read3MF(file)).map(({ name, mesh }) => {
        const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
        for (let t = 0; t < mesh.count; t++) growBox(min, max, mesh.tris, t);
        return [name, min];
      }),
    );
    expect(corners["red 1"]).toEqual([57.5, 75, 0]);
    expect(corners["red 2"]).toEqual([92.5, 75, 0]);
    expect(corners["black 1"]).toEqual([216 + 57.5, 75, 0]);
    expect(corners["black 2"]).toEqual([216 + 92.5, 75, 0]);
    expect(corners.white).toEqual([75, -216 + 75, 0]);
  });

  it("keeps a multi-color painted or multi-part object on a prime-towered plate apart from monochrome pieces", async () => {
    const painted = paint(PLATE, 0, 4, "#1a1a1a");
    const solo = box([100, 0, 0], [120, 10, 4], "#3d5a80");
    const file = await projectOf([{ name: "painted", mesh: painted }, { name: "solo", mesh: solo }], mini);
    const config = (await entryText(file, "Metadata/model_settings.config"))!;
    const names = new Map([...config.matchAll(/<object id="(\d+)"><metadata key="name" value="([^"]+)"/g)].map((m) => [m[1], m[2]]));
    const plates = [...config.matchAll(/<plate>([\s\S]*?)<\/plate>/g)].map((p) => [...p[1].matchAll(/key="object_id" value="(\d+)"/g)].map((m) => names.get(m[1])!));
    expect(plates).toEqual([["painted"], ["solo"]]);
    const project = JSON.parse((await entryText(file, "Metadata/project_settings.config"))!);
    expect(project.wipe_tower_x).toHaveLength(2);
    expect(project.wipe_tower_y).toHaveLength(2);
  });

  it("with two colors, names every filament's preset in lists as long as the one the app sizes them by, and leaves the prime tower room clear of the pieces", async () => {
    const two = await projectOf([{ name: "alien", mesh: concatMeshes([PLATE, INSERT]) }], mini);
    const project = JSON.parse((await entryText(two, "Metadata/project_settings.config"))!);
    expect(project.filament_settings_id).toEqual([mini.filaments.PLA, mini.filaments.PLA]);
    expect(project.filament_diameter).toHaveLength(2);
    // The tower, 35 mm with its 3 mm brim, on the bed and clear of the part.
    const [x, y] = [Number(project.wipe_tower_x[0]), Number(project.wipe_tower_y[0])];
    const tower = { min: [x - 3, y - 3], max: [x + 38, y + 38] };
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    const [{ mesh }] = (await read3MF(two));
    for (let t = 0; t < mesh.count; t++) growBox(min, max, mesh.tris, t);
    expect(tower.min.every((v) => v >= 0) && tower.max.every((v) => v <= 180)).toBe(true);
    expect(tower.max[0] < min[0] || max[0] < tower.min[0] || tower.max[1] < min[1] || max[1] < tower.min[1]).toBe(true);
  });

  it("stands a piece turned to fit the bed alone, with the prime tower in a corner its footprint leaves clear", async () => {
    // A 268 × 75 mm bar turned 45° on an A1: its box is 242.5 mm, too
    // deep for the bed beside the tower's 45 mm room and 15 mm gap, but two corners of the bed are far from it.
    const a1 = PRINTERS.find((p) => p.name === "Bambu Lab A1 0.4 nozzle")!;
    const bar = box([0, -37.5, 0], [268, 37.5, 10], "#24313d");
    const c = Math.SQRT1_2;
    const tris = bar.tris.map((v, i, t) => (i % 3 === 0 ? c * (v - t[i + 1]) : i % 3 === 1 ? c * (t[i - 1] + v) : v));
    const file = await projectOf([{ name: "cap", mesh: { ...bar, tris: Float32Array.from(tris) } }], a1, { material: "TPU for AMS", supports: true, supportMaterial: "PLA" });
    const [{ mesh }] = (await read3MF(file));
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let t = 0; t < mesh.count; t++) growBox(min, max, mesh.tris, t);
    expect(min[0] >= 0 && min[1] >= 0 && max[0] <= 256 && max[1] <= 256).toBe(true);
    // The tower, 35 mm with its 3 mm brim, on the bed, and every corner of it on one side of the bar, past its half width.
    const project = JSON.parse((await entryText(file, "Metadata/project_settings.config"))!);
    const [x, y] = [Number(project.wipe_tower_x[0]), Number(project.wipe_tower_y[0])];
    expect(x - 3 >= 0 && y - 3 >= 0 && x + 38 <= 256 && y + 38 <= 256).toBe(true);
    const [cx, cy] = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2];
    const across = [x - 3, x + 38].flatMap((px) => [y - 3, y + 38].map((py) => c * (py - cy - (px - cx))));
    expect(across.every((d) => d > 37.5) || across.every((d) => d < -37.5)).toBe(true);
  });

  it("is tagged as Bambu Studio's, which reads the plates, and names the printer's own presets for it to select", async () => {
    expect((await entryText(bytes, "3D/3dmodel.model"))).toMatch(/<metadata name="Application">BambuStudio-[\d.]+<\/metadata>/);
    const project = JSON.parse((await entryText(bytes, "Metadata/project_settings.config"))!);
    expect([project.printer_settings_id, project.print_settings_id]).toEqual([mini.name, mini.print]);
    expect(project.filament_settings_id).toEqual([mini.filaments.PLA]);
  });

  it("names the material's filament preset for the printer, and puts the program's other settings on every object as Bambu Studio saves them", async () => {
    const petg = await projectOf(squares.slice(0, 2).map((mesh, i) => ({ name: `square ${i + 1}`, mesh })), mini, { material: "PETG", walls: 4, infill: 40, brim: true });
    const project = JSON.parse((await entryText(petg, "Metadata/project_settings.config"))!);
    expect([project.filament_settings_id, project.filament_type, project.filament_ids]).toEqual([["Bambu PETG HF @BBL A1M"], ["PETG"], ["GFG02"]]);
    // Supports are left to the process, which the program did not name.
    expect(await objectKeys(petg)).toEqual([1, 2].map(() => ({ name: expect.any(String), extruder: "1", wall_loops: "4", sparse_infill_density: "40%", brim_type: "outer_only" })));
  });

  it("has Bambu Studio hold up every overhang where the program asks for supports, the small ones it leaves out by default too, and every bridge", async () => {
    // Bambu Studio's supports drop an overhang a 2.5 line widths' erosion takes away (TreeSupport.cpp check_small_overhang), which is the ceiling of every hole through a 1 mm wall; OrcaSlicer's organic ones never do, so no slice here shows it. Bambu's own processes support every bridge; a settings file's may not.
    const [on, off] = await Promise.all([true, false].map((supports) => projectOf([{ name: "square", mesh: squares[0] }], mini, { supports })));
    expect([await objectKeys(on), await objectKeys(off)]).toEqual([[{ name: "square", extruder: "1", enable_support: "1", support_remove_small_overhang: "0", max_bridge_length: "0" }], [{ name: "square", extruder: "1", enable_support: "0" }]]);
  });

  it("puts only the supports' interface of a PETG part on a PLA filament of its own, organic supports laying it under them too, where a TPU part's whole support is PLA, flush beside it", async () => {
    const petg = await projectOf([{ name: "square", mesh: squares[0] }], mini, { material: "PETG", supports: true, supportMaterial: "PLA" });
    expect(JSON.parse((await entryText(petg, "Metadata/project_settings.config"))!).filament_settings_id).toEqual(["Bambu PETG HF @BBL A1M", "Bambu PLA Basic @BBL A1M"]);
    // Organic named: with no gap over the interface Bambu Studio would make them Tree Hybrid, which lays no floor where a support stands on the part.
    expect(await objectKeys(petg)).toEqual([{ name: "square", extruder: "1", enable_support: "1", support_remove_small_overhang: "0", max_bridge_length: "0", support_style: "tree_organic", support_interface_filament: "2", support_top_z_distance: "0", support_interface_spacing: "0", support_interface_pattern: "rectilinear_interlaced" }]);
  });

  it("keeps Tree Hybrid supports under an interface of its own for an object a settings file lays on variable layers, which Bambu Studio refuses organic ones on", async () => {
    // A box where the settings file's (project.testing.ts) stands, as tall: its variable layers are kept, and with them its own other layers.
    const file = await projectOf([{ name: "box", mesh: box([118, 118, 0], [138, 138, 20], "#000000") }], mini, { material: "PETG", supports: true, supportMaterial: "PLA" }, { path: "assets/box.3mf", bytes: (await bambuProject()) });
    expect((await entryText(file, "Metadata/layer_heights_profile.txt"))).toMatch(/^object_id=1\|/);
    expect((await objectKeys(file))[0]).toMatchObject({ support_style: "tree_hybrid", support_interface_filament: "2" });
  });

  it("lets what the person set for the whole print stand over a settings file's own of an object, as what the program asks does, and says what is left of it as the piece's, which its plate calls by the file's name", async () => {
    // A box where the settings file's Box.stl stands (project.testing.ts), which has an infill of its own.
    const bytes = await bambuProject();
    const input = (settings: AskedSettings) => printInput([{ name: "box", mesh: box([118, 118, 0], [138, 138, 20], "#000000") }], { printer: mini, settings, slicerFile: { path: "assets/box.3mf", bytes } });
    const infill = async (settings: AskedSettings) => {
      const { file } = (await printJob("bambuFile", input(settings))) as { file: Uint8Array };
      const { pieces } = (await printJob("printPlanOf", input(settings))) as { pieces: PrintPiece[] };
      return [(await objectKeys(file))[0].sparse_infill_density, pieces[0].asked.sparse_infill_density];
    };
    expect(await infill({})).toEqual(["30%", "30%"]);
    expect(await infill({ infill: 25 })).toEqual(["25%", undefined]);
    expect(await infill({ changed: { sparse_infill_density: "45%" } })).toEqual([undefined, undefined]);
    expect(await printJob("printPlanOf", input({}))).toMatchObject({ pieces: [{ key: "box", name: "box", names: ["box", "Box.stl"] }], plates: [{ pieces: ["Box.stl"] }] });
  });

  it("embeds cover thumbnails with 3MF and Bambu relationships and PNG content type", async () => {
    const files = await unzip(bytes);
    const pngSig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    for (const path of ["Auxiliaries/.thumbnails/thumbnail_3mf.png", "Auxiliaries/.thumbnails/thumbnail_middle.png", "Auxiliaries/.thumbnails/thumbnail_small.png"]) {
      const data = files.get(path);
      expect(data, path).toBeDefined();
      expect([...data!.subarray(0, 8)]).toEqual(pngSig);
    }
    const rels = new TextDecoder().decode(files.get("_rels/.rels"));
    expect(rels).toContain('Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/thumbnail"');
    expect(rels).toContain('Type="http://schemas.bambulab.com/package/2021/cover-thumbnail-middle"');
    expect(rels).toContain('Type="http://schemas.bambulab.com/package/2021/cover-thumbnail-small"');
    expect(new TextDecoder().decode(files.get("[Content_Types].xml"))).toContain('Extension="png" ContentType="image/png"');
  });

  it("applies per-piece walls, infill, and plate overrides (including copies and multi-color pinned plates)", async () => {
    const arm = box([0, 0, 0], [30, 15, 10], "#5e83a8");
    const cap = box([0, 0, 0], [15, 15, 6], "#e4c236");
    const clip = box([0, 0, 0], [10, 10, 5], "#5e83a8");
    // Cap is listed first and pinned to plate 2; arm and clip stay auto (plate 1); clip has 2 copies inheriting its override.
    const file = await projectOf(
      [{ name: "decorative cap", mesh: cap }, { name: "bracket arm", mesh: arm }, { name: "clip", mesh: clip }],
      mini,
      {
        walls: 2,
        counts: { count_clip: 2 },
        overrides: {
          bracket_arm: { walls: 4, infill: 40 },
          decorative_cap: { plate: 2 },
          clip: { infill: 25, plate: 1 },
        },
      },
    );
    const byName = Object.fromEntries((await objectKeys(file)).map((o) => [o.name, o]));
    expect(byName["bracket arm"]).toMatchObject({ wall_loops: "4", sparse_infill_density: "40%" });
    expect(byName["decorative cap"]).toMatchObject({ wall_loops: "2" });
    expect(byName["decorative cap"].sparse_infill_density).toBeUndefined();
    expect(byName["clip"]).toMatchObject({ wall_loops: "2", sparse_infill_density: "25%" });
    expect(byName["clip 2"]).toMatchObject({ wall_loops: "2", sparse_infill_density: "25%" });

    const config = (await entryText(file, "Metadata/model_settings.config"))!;
    const names = new Map([...config.matchAll(/<object id="(\d+)"><metadata key="name" value="([^"]+)"/g)].map((m) => [m[1], m[2]]));
    const plates = [...config.matchAll(/<plate>([\s\S]*?)<\/plate>/g)].map((p) => [...p[1].matchAll(/key="object_id" value="(\d+)"/g)].map((m) => names.get(m[1])!));
    // Pinned plate 1 (clips) -> plate 1; pinned plate 2 (cap) -> plate 2; auto blue arm fills the next open slot (plate 3).
    expect(plates).toEqual([["clip", "clip 2"], ["decorative cap"], ["bracket arm"]]);

    // When only plate 2 is pinned, auto pieces (even listed after) fill plate 1 before it.
    const gapFilled = await projectOf([{ name: "cap", mesh: cap }, { name: "arm", mesh: arm }], mini, { overrides: { cap: { plate: 2 } } });
    const gConfig = (await entryText(gapFilled, "Metadata/model_settings.config"))!;
    const gNames = new Map([...gConfig.matchAll(/<object id="(\d+)"><metadata key="name" value="([^"]+)"/g)].map((m) => [m[1], m[2]]));
    expect([...gConfig.matchAll(/<plate>([\s\S]*?)<\/plate>/g)].map((p) => [...p[1].matchAll(/key="object_id" value="(\d+)"/g)].map((m) => gNames.get(m[1])!))).toEqual([["arm"], ["cap"]]);

    // Pinning two different colors to plate 1 keeps them on one plate and reserves a prime tower.
    const together = await projectOf([{ name: "arm", mesh: arm }, { name: "cap", mesh: cap }], mini, {
      overrides: { arm: { plate: 1 }, cap: { plate: 1 } },
    });
    const tConfig = (await entryText(together, "Metadata/model_settings.config"))!;
    expect(tConfig.match(/<plate>/g)).toHaveLength(1);
    const tProject = JSON.parse((await entryText(together, "Metadata/project_settings.config"))!);
    expect(tProject.wipe_tower_x).toHaveLength(1);

    // Pinning a lone piece to plate 3 compacts cleanly to a single plate (no empty plates).
    const lone = await projectOf([{ name: "cap", mesh: cap }], mini, { overrides: { cap: { plate: 3 } } });
    expect(((await entryText(lone, "Metadata/model_settings.config"))!).match(/<plate>/g)).toHaveLength(1);
  });

  it("groups same-material colors onto one prime-tower-free plate in by-object mode, ordered by height and color with head clearance", async () => {
    const a1 = PRINTERS.find((p) => p.model === "A1")!;
    const p1s = PRINTERS.find((p) => p.model === "P1S")!;
    const blue = box([0, 0, 0], [25, 30, 2], "#1f6feb");
    const orange = box([0, 0, 0], [25, 30, 2], "#f26b1d");
    const spare = box([0, 0, 0], [25, 30, 2], "#1f6feb");
    const file = await projectOf(
      [{ name: "blue pick", mesh: blue }, { name: "orange pick", mesh: orange }, { name: "blue spare", mesh: spare }],
      a1,
      { printSequence: "by object" },
    );
    const project = JSON.parse((await entryText(file, "Metadata/project_settings.config"))!);
    expect(project.print_sequence).toBe("by object");
    expect(project.different_settings_to_system[0]).toContain("print_sequence");
    expect(project.wipe_tower_x).toBeUndefined();
    const config = (await entryText(file, "Metadata/model_settings.config"))!;
    const names = new Map([...config.matchAll(/<object id="(\d+)"><metadata key="name" value="([^"]+)"/g)].map((m) => [m[1], m[2]]));
    const plates = [...config.matchAll(/<plate>([\s\S]*?)<\/plate>/g)].map((p) => [...p[1].matchAll(/key="object_id" value="(\d+)"/g)].map((m) => names.get(m[1])!));
    expect(plates).toEqual([["blue pick", "blue spare", "orange pick"]]);
    // Adjacent pieces on the row stay at least A1's 73 mm head clearance apart (25 mm width + 73 mm gap = 98 mm pitch).
    const model = (await entryText(file, "3D/3dmodel.model"))!;
    const xs = [...model.matchAll(/<item [^>]*transform="1 0 0 0 1 0 0 0 1 ([-\d.]+) ([-\d.]+) ([-\d.]+)"/g)].map((m) => [Number(m[1]), Number(m[2])]);
    expect(xs[1]![0] - xs[0]![0]).toBeGreaterThanOrEqual(98);

    // Two objects taller than A1's 25 mm gantry rod separate into distinct Y rows (gap >= 73 mm) on one plate.
    const tall1 = box([0, 0, 0], [25, 30, 30], "#1f6feb");
    const tall2 = box([0, 0, 0], [25, 30, 30], "#f26b1d");
    const tallFile = await projectOf([{ name: "tall 1", mesh: tall1 }, { name: "tall 2", mesh: tall2 }], a1, { printSequence: "by object" });
    const tallModel = (await entryText(tallFile, "3D/3dmodel.model"))!;
    const tallXY = [...tallModel.matchAll(/<item [^>]*transform="1 0 0 0 1 0 0 0 1 ([-\d.]+) ([-\d.]+) ([-\d.]+)"/g)].map((m) => [Number(m[1]), Number(m[2])]);
    expect(((await entryText(tallFile, "Metadata/model_settings.config"))!).match(/<plate>/g)).toHaveLength(1);
    expect(Math.abs(tallXY[1]![1] - tallXY[0]![1])).toBeGreaterThanOrEqual(103);

    // Two objects taller than P1S's 90 mm top lid clearance split onto separate plates automatically.
    const lid1 = box([0, 0, 0], [25, 30, 100], "#1f6feb");
    const lid2 = box([0, 0, 0], [25, 30, 100], "#f26b1d");
    const lidFile = await projectOf([{ name: "tower 1", mesh: lid1 }, { name: "tower 2", mesh: lid2 }], p1s, { printSequence: "by object" });
    expect(((await entryText(lidFile, "Metadata/model_settings.config"))!).match(/<plate>/g)).toHaveLength(2);
  });
});

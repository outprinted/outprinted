import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { getSession, mutateCode, viewOf } from "../../document/session";
import * as engineBox from "../../engine/build/box";
import { cannotRender } from "../../engine/build/runner";
import { handleApi } from "../../routes/api/router";
import { entryText } from "../../shared/unzip.testing";
import { changeSetup } from "../../store/setup";
import { installed } from "../../testing/restart";
import { block, py } from "../build123d/programs.testing";
import { readMesh } from "../mesh/meshbin";
import type { BomView } from "./bom/types";
import type { PresetsFor } from "./jobs";
import { BEDS } from "./settings";
import { cannotSlice } from "./slice";
import type { Slices } from "./sliced";

await installed();

/** The Print tab's routes, as the page asks them (src/routes/api/router.ts). */
const asked = (path: string, body?: unknown, signal?: AbortSignal) =>
  handleApi(new Request(`http://app.test/api/${path}`, { ...(body === undefined ? {} : { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) }), ...(signal ? { signal } : {}) }));

/** A document built of `code`, and its print's routes. */
async function printOf(code: string) {
  const s = await getSession(`print-routes-${randomUUID()}`);
  const made = await mutateCode(s, () => code, "write program");
  if (!made.ok) throw new Error(made.error);
  return { s, print: (path: string, body?: unknown, signal?: AbortSignal) => asked(`session/${s.id}/print/${path}`, body, signal) };
}

/** Two pieces in a color of their own each, so the print takes a plate for each. */
const TWO = py(`arm = ${block(20, 20, 5)}\narm.label, arm.color = "arm", Color("#3d5a80")\npin = Pos(40, 0, 0) * ${block(10, 10, 8)}\npin.label, pin.color = "pin", Color("#ee6c4d")\nshow(arm, pin)`);

/** `work`, for the printer the profiles name `name`. */
async function onPrinter<T>(name: string, work: () => Promise<T>): Promise<T> {
  changeSetup((now) => ({ ...now, printer: { name } }));
  try {
    return await work();
  } finally {
    changeSetup(({ printer: _, ...rest }) => rest);
  }
}

describe.skipIf(!!cannotRender())("the Print tab's routes", () => {
  it("keep what the person sets on the document, with nothing built and no version made, and refuse what is no choice there is", async () => {
    const { s, print } = await printOf(TWO);
    const rev = s.rev;
    const ran = [vi.spyOn(engineBox, "run"), vi.spyOn(engineBox, "inBox")];
    const kept = await print("choices", { changed: { wall_loops: "4" }, pieces: { pin: { plate: 2 } } });
    expect([kept.status, (await kept.json()).rev > rev]).toEqual([200, true]);
    const set = { changed: { wall_loops: "4" }, pieces: { pin: { plate: 2 } } };
    expect([((await viewOf(s)) as BomView).printChoices, s.history.length]).toEqual([set, 1]);
    for (const spy of ran) {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }

    const refused = await print("choices", { changed: { post_process: "/bin/sh run.sh" }, bed: "Cool Plate" });
    expect([refused.status, await refused.json()]).toEqual([400, { error: "post_process is no setting of the print that can be changed" }]);
    expect((await print("choices", "not JSON")).status).toBe(400);
    expect(s.printChoices).toEqual(set);
    await print("choices", { changed: null, pieces: null });
    expect("printChoices" in (await viewOf(s))).toBe(false);
    expect((await asked("session/no-such-document/print/choices", {})).status).toBe(404);
  }, 60_000);

  it("send the plates side by side, each piece on its own plate and standing on it, and where a plate of several colors has its prime tower", async () => {
    const { print } = await printOf(TWO);
    const bed = 256;
    const sent = async () => {
      const r = await print("plates");
      const { mesh, header } = readMesh(new Uint8Array(await r.arrayBuffer()));
      const { plates, pieces } = header as { plates: Array<{ origin: [number, number]; tower?: [number, number, number] }>; pieces: Array<{ key: string; plate: number }> };
      for (const [body, piece] of pieces.entries()) {
        const [x, y] = plates[piece.plate]!.origin;
        const at = mesh.groups.filter((g) => g.body === body).flatMap((g) => [...mesh.index.slice(g.start, g.start + g.count)]);
        const [least, most] = [Math.min, Math.max].map((of) => [0, 1, 2].map((axis) => of(...at.map((v) => mesh.positions[v * 3 + axis]!)))) as [number[], number[]];
        expect([piece.key, least[0]! >= x, most[0]! <= x + bed, least[1]! >= y, most[1]! <= y + bed, least[2]]).toEqual([piece.key, true, true, true, true, 0]);
      }
      return { on: pieces.map((p) => [p.key, p.plate]), towers: plates.map((p) => p.tower) };
    };
    expect(await sent()).toEqual({ on: [["arm", 0], ["pin", 1]], towers: [undefined, undefined] });
    await print("choices", { pieces: { arm: { plate: 1 }, pin: { plate: 1 } } });
    expect(await sent()).toEqual({ on: [["arm", 0], ["pin", 0]], towers: [[expect.any(Number), expect.any(Number), expect.any(Number)]] });

    const { print: none } = await printOf(py(`part = ${block(5)}\npart.bought = True\nshow(part)`));
    const nothing = await none("plates");
    expect([nothing.status, await nothing.json()]).toEqual([404, { error: "there is nothing to print" }]);
  }, 60_000);

  it("take a plate by its number alone", async () => {
    const { print } = await printOf(TWO);
    const wrong = { error: "plate is a plate's number, 1 for the first" };
    for (const plate of [0, 1.5, "1"]) expect([plate, await (await print("slice", { plate })).json()]).toEqual([plate, wrong]);
    expect(await (await print("gcode?plate=0")).json()).toEqual(wrong);
    expect((await asked("printer/preset?kind=printer&name=x")).status).toBe(400);
  }, 60_000);
});

describe.skipIf(!!cannotRender() || !!cannotSlice())("the Print tab's routes, with the slicer", () => {
  const slices = async (said: Response) => ((await said.json()) as { slicing: Slices }).slicing.plates;

  it("slice the plate asked for alone, and send it as its printer takes it", async () => {
    const { s, print } = await printOf(TWO);
    s.title = "Catch";
    expect(await slices(await print("slice", { plate: 2 }))).toEqual([null, { sliced: expect.objectContaining({ grams: [0, expect.any(Number)] }) }]);
    const bambu = await print("gcode?plate=2");
    expect([bambu.headers.get("content-type"), decodeURIComponent(bambu.headers.get("content-disposition")!)]).toEqual(["model/3mf", "attachment; filename*=UTF-8''Catch v1 plate 2.gcode.3mf"]);
    expect(await entryText(new Uint8Array(await bambu.arrayBuffer()), "Metadata/plate_1.gcode")).toMatch(/^; printer_settings_id = Bambu Lab A1 0\.4 nozzle$/m);
    expect((await print("gcode?plate=3")).status).toBe(400);
    await onPrinter("Prusa MK4S 0.4 nozzle", async () => {
      const prusa = await print("gcode?plate=1");
      expect([prusa.headers.get("content-type"), decodeURIComponent(prusa.headers.get("content-disposition")!)]).toEqual(["text/x.gcode", "attachment; filename*=UTF-8''Catch v1 plate 1.gcode"]);
      expect(await prusa.text()).toMatch(/^; printer_settings_id = Prusa MK4S 0\.4 nozzle$/m);
    });
  }, 120_000);

  it("say a plate is being sliced to whoever asks meanwhile, and slice it no further once it is let go of", async () => {
    const { print } = await printOf(py(`show(${block(60, 60, 40)})`));
    const letGo = new AbortController();
    const slicing = print("slice", { plate: 1 }, letGo.signal);
    await vi.waitFor(async () => expect(await slices(await print("slices"))).toEqual([{ slicing: true }]), 20_000);
    letGo.abort();
    await slicing;
    expect(await slices(await print("slices"))).toEqual([null]);
  }, 60_000);

  it("name the presets and the build plates of the printer there is, and what a preset of them sets", async () => {
    const presets = async () => ((await (await asked("printer/presets")).json()) as { presets: PresetsFor }).presets;
    const a1 = await presets();
    expect(a1.processes).toContainEqual({ name: "0.20mm Standard @BBL A1", height: 0.2 });
    expect(a1.filaments).toContainEqual({ name: "Bambu PLA Basic @BBL A1", type: "PLA", maker: "Bambu Lab" });
    expect(a1.beds).toEqual([...BEDS]);
    const valuesOf = async (kind: string, name: string) => (await (await asked(`printer/preset?kind=${kind}&name=${encodeURIComponent(name)}`)).json()).values as Record<string, string> | null;
    // What the preset says itself, and what it has of the one under it.
    expect(await valuesOf("process", "0.20mm Standard @BBL A1")).toMatchObject({ layer_height: "0.2", wall_loops: "2", sparse_infill_density: "15%" });
    expect(await valuesOf("filament", "Bambu PLA Basic @BBL A1")).toMatchObject({ filament_flow_ratio: "0.98", nozzle_temperature: "220" });
    // Nothing of it but what a person may change is sent, and no preset of that name is none.
    expect(Object.keys((await valuesOf("filament", "Bambu PLA Basic @BBL A1"))!)).not.toContain("filament_start_gcode");
    expect(await valuesOf("process", "0.20mm Standard @BBL X9")).toBeNull();
    // Of the machine, what the settings go by: its two nozzles are two values.
    const machine = async (name: string) => ((await valuesOf("machine", name)) ?? {}) as Record<string, string | undefined>;
    const known = ({ printer_model, nozzle_diameter, gcode_flavor, retraction_length }: Record<string, string | undefined>) => [printer_model, nozzle_diameter, gcode_flavor, retraction_length];
    expect(known(await machine("Bambu Lab A1 0.4 nozzle"))).toEqual(["Bambu Lab A1", "0.4", "marlin", "0.8"]);
    expect(Object.keys(await machine("Bambu Lab A1 0.4 nozzle"))).not.toContain("machine_start_gcode");
    await onPrinter("Bambu Lab H2D 0.4 nozzle", async () => expect((await machine("Bambu Lab H2D 0.4 nozzle")).nozzle_diameter).toBe("0.4,0.4"));

    await onPrinter("Prusa MK4S 0.4 nozzle", async () => {
      const prusa = await presets();
      expect(prusa.processes.map((p) => p.name)).not.toContain("0.20mm Standard @BBL A1");
      expect(prusa.beds).toEqual([]);
    });
    await onPrinter("Bambu Lab A1 mini 0.4 nozzle", async () => expect((await presets()).beds).toEqual(["Textured PEI Plate", "High Temp Plate", "Supertack Plate", "Textured Cool Plate"]));
  }, 60_000);
});

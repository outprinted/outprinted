import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { read3MF } from "../../engine/build/standin.testing";
import { buildPart } from "../kind.testing";
import { cannotRender } from "../../engine/build/runner";
import type { BuildState } from "../../engine/build/state";
import { exportFile } from "../../engine/output/export";
import { installed } from "../../testing/restart";
import { billOf, shortOf } from "./bill";
import type { PrintDoc } from "./choices";
import type { PrintPlan } from "./file";
import type { PrintedRow } from "./jobs";
import { wholeSlice } from "./jobs.testing";
import { cannotSlice, sliceOf } from "./slice";
import type { PlateSlicing, Slices } from "./sliced";

await installed();

describe.skipIf(cannotRender())("the bill of a build", () => {
  it("lists the pill box's pieces as its 3MF export has them, each in its color and at its own size", async () => {
    const code = readFileSync(join(__dirname, "..", "build123d", "examples", "pillbox.py"), "utf8");
    const { report, build } = await buildPart({ code });
    const s: BuildState = { id: "bom-pillbox", code, title: "Pill box", history: [], report, shown: build };
    const bill = (await billOf(s))!;
    const file = await exportFile(s, "3mf-bambu");
    expect(file && "body" in file).toBe(true);
    const exported = (await read3MF((file as { body: Uint8Array }).body));
    expect(bill.printed.map((r) => r.name)).toEqual(exported.map((o) => o.name));
    expect(bill.printed.map((r) => [r.name, r.count, r.colors])).toEqual([
      ["insert", 1, ["#e0fbfc"]],
      ["tray", 1, ["#3d5a80"]],
      ["lid", 1, ["#ee6c4d"]],
    ]);
    // The tray alone, not the box as assembled: four 22 mm cells and five 1.6 mm walls, the insert's clearance and the tray's walls.
    const tray = bill.printed.find((r) => r.name === "tray")!;
    expect(tray.size.map((x) => Math.round(x * 10) / 10)).toEqual([99.8, 52.6, 18]);
    // Sliced, each color on its own filament.
    if (!cannotSlice()) expect(wholeSlice(await sliceOf(s)).filament.map((f) => f.color).sort()).toEqual(["#3d5a80", "#e0fbfc", "#ee6c4d"]);
  }, 60_000);

  it("handles an object name ending with an overflowing numeric suffix without crashing", async () => {
    const huge = `part ${"9".repeat(400)}`;
    const code = `from build123d import *\nfrom ocp_vscode import show\na = Box(10, 10, 10)\na.label = ${JSON.stringify(huge)}\nb = Pos(25, 0, 0) * Box(8, 8, 8)\nb.label = "other"\nshow(a, b)\n`;
    const { report, build } = await buildPart({ code });
    expect(report.ok, report.error).toBe(true);
    const s: BuildState = { id: "bom-huge-num", code, title: "Huge", history: [], report, shown: build };
    const bill = (await billOf(s))!;
    expect(bill.printed.map((r) => r.name)).toEqual([huge, "other"]);
  }, 60_000);
});

describe("where a plate's slice stops short of the part", () => {
  it("is measured against the pieces on that plate, whatever the plate calls them: a copy by its number, one standing as a settings file's object by that one's name", async () => {
    const plate = (top: number): PlateSlicing => ({ sliced: { key: `slice ${top}`, seconds: 60, grams: [1], swaps: 0, flushed: 0, tower: 0, hurried: [], toolpaths: { layers: 50, points: 1000, top } } });
    const slices: Slices = { slicer: "OrcaSlicer 2.4.2", printer: "Bambu Lab A1 0.4 nozzle", process: "0.20mm Standard @BBL A1", filaments: [], bed: "Textured PEI Plate", layers: { height: 0.2, first: 0.2 }, projectFilaments: [], plates: [plate(10), plate(10)] };
    const printed: PrintedRow[] = [
      { name: "box", count: 1, colors: [null], size: [20, 20, 30] },
      { name: "foot", count: 2, colors: [null], size: [10, 10, 10] },
    ];
    const plan = {
      pieces: [
        { key: "box", name: "box", names: ["box", "Box.stl"], asked: {}, plates: [0] },
        { key: "foot", name: "foot", names: ["foot", "foot 2"], asked: {}, plates: [1] },
      ],
      plates: [{ pieces: ["Box.stl"] }, { pieces: ["foot", "foot 2"] }],
    } as unknown as PrintPlan;
    const s = { id: "short", code: "", history: [], report: null, shown: null } as unknown as PrintDoc;
    expect(await shortOf(s, slices, printed, plan)).toEqual([{ at: 0, said: "Plate 1's slice is 10 mm tall, its tallest piece 30 mm: what stands above 10 mm is left out" }]);
  });
});

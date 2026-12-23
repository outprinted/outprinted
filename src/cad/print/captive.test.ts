import { describe, expect, it } from "vitest";
import { buildPart } from "../kind.testing";
import { cannotRender } from "../../engine/build/runner";
import type { BuildState } from "../../engine/build/state";
import type { MeshNames } from "../mesh/names";
import type { Sent } from "../../engine/build/held";
import type { PrintInput } from "./jobs";
import type { PrintSettings } from "./settings";
import { PRINTERS } from "./printers";
import { entryText } from "../../shared/unzip.testing";
import { treeHardware } from "../build123d/tree";
import { printMeshes } from "../explode";
import { installed } from "../../testing/restart";
import { printInput, printJob } from "./jobs.testing";
import { block, py } from "../build123d/programs.testing";

await installed();

/** What print's half of the engine is sent of a part's print, its pieces and its hardware by the names the box holds them under, laid out for `printer`. */
async function printOf(s: BuildState, printer = PRINTERS.find((p) => p.name === "Bambu Lab A1 0.4 nozzle"), settings: PrintSettings = { material: "PLA" }) {
  return printInput(await printMeshes(s), { printer, settings, hardware: treeHardware(s) });
}

/** The print's plates as the Print tab shows them: each pause's heights and how many bought parts go in there, and the bought parts nothing pauses for, by the piece they are in and the ways out of it. */
async function planOf(input: Sent<PrintInput, MeshNames>) {
  const plan = (await printJob("printPlanOf", input)) as Exclude<Awaited<ReturnType<typeof printJob<"printPlanOf">>>, { refused: string } | null>;
  return { pauses: plan.plates.flatMap((p) => p.pauses.map(({ z, parts }) => [z, parts])), loose: plan.loose.map((l) => [l.piece, l.open]).sort() };
}

/** The state of a document showing `code` built. */
async function built(id: string, code: string): Promise<BuildState> {
  const { report, build } = await buildPart({ code });
  return { id, code, title: "Plate", history: [], report, shown: build };
}

/** A part standing `height` tall on z = 0 at (x, y), `r` round: a pocket, or what goes in it. */
const round = (x: number, y: number, z: number, r: number, height: number) => `Pos(${x}, ${y}, ${z + height / 2}) * Cylinder(${r}, ${height})`;

/** The heights the Bambu 3MF's plate pauses at. */
const pausesOf = async (input: Sent<PrintInput, MeshNames>) => entryText(((await printJob("bambuFile", input)) as { file: Uint8Array }).file, "Metadata/custom_gcode_per_layer.xml");

describe.skipIf(cannotRender())("bought parts the print closes over", () => {
  it("pause a printer's plate before the layer that covers them, and nothing pauses for a part that goes in afterwards", async () => {
    const code = py(
      `plate = (
    ${block(100, 30, 8)}
    - ${round(15, 15, 1.6, 5.2, 3.2)}  # a magnet sealed under the top
    - ${round(40, 15, 4.8, 5.2, 4)}  # a magnet pressed into the top
    - ${round(65, 15, -1, 4.2, 4.2)}  # a nut trap open to the bed
    - ${round(88, 15, 2, 4.2, 3.2)}  # a nut sealed in, a bolt hole through it
    - ${round(65, 15, -1, 1.7, 10)}
    - ${round(88, 15, -1, 1.7, 10)}
)
plate.label = "plate"
sealed = ${round(15, 15, 1.6, 5, 3)}
pressed = ${round(40, 15, 4.8, 5, 3)}
trapped = ${round(65, 15, 0, 4, 3)}
nut = ${round(88, 15, 2, 4, 3)}
for bought in (sealed, pressed, trapped, nut):
    bought.bought = True
sealed.label = "sealed magnet"
pressed.label = "pressed magnet"
trapped.label = "trapped nut"
nut.label = "sealed nut"
show(Compound(children=[plate, sealed, pressed, trapped, nut], label="plate"))`,
    );
    const s = await built("captive", code);
    const input = await printOf(s);
    // The sealed magnet is covered from 4.8 mm, the sealed nut from 5.2: the plate pauses before the first 0.2 mm layer
    // whose middle is over each, the layer from 4.8 to 5.0 and the one from 5.2 to 5.4, for one part each. The others can go
    // in once it is printed, and each says the way it goes in: the magnet from the top, the nut from the bed.
    expect(await planOf(input)).toEqual({ pauses: [[5, 1], [5.4, 1]], loose: [["Plate", ["down"]], ["Plate", ["up"]]] });
    const pauses = (await pausesOf(input))!;
    expect([...pauses.matchAll(/<layer top_z="([\d.]+)" type="1"/g)].map((m) => m[1])).toEqual(["5", "5.4"]);
    expect(pauses).toContain('<plate_info id="1"/>');
    // Without a printer the layers are not known, and nothing pauses.
    const { printer: _, ...unprinted } = input;
    expect(await pausesOf(unprinted)).toBeNull();
    // On a process of another height the slicers cut a first layer of the process's own and every one after it of that height: at
    // 0.28 mm after 0.2, the magnet is first covered by the layer from 4.68 to 4.96, the nut by the one from 5.24 to 5.52.
    const draft = await printOf(s, undefined, { material: "PLA", layerHeight: 0.28 });
    expect((await planOf(draft)).pauses).toEqual([[4.96, 1], [5.52, 1]]);
  }, 60_000);

  it("pause before the skin over a part that fills its pocket to the top, not after it", async () => {
    // A magnet drawn flush with the ceiling of its pocket, as a program draws one sealed under a 2 mm skin.
    const code = py(
      `plate = ${block(30, 30, 6)} - ${round(15, 15, 2, 5.2, 2)}\nplate.label = "plate"\nmagnet = ${round(15, 15, 2, 5, 2)}\nmagnet.label = "magnet"\nmagnet.bought = True\nshow(Compound(children=[plate, magnet], label="plate"))`,
    );
    const s = await built("captive-flush", code);
    const input = await printOf(s);
    // Covered from 4 mm: the layer from 4.0 to 4.2 is the first over it; at 6.2 it would be sealed in already.
    expect((await planOf(input)).pauses).toEqual([[4.2, 1]]);
    expect([...(await pausesOf(input))!.matchAll(/<layer top_z="([\d.]+)" type="1"/g)].map((m) => m[1])).toEqual(["4.2"]);
    // Printed three times, each copy takes its magnet, and the plate pauses once for the three.
    expect((await planOf(await printOf(s, undefined, { material: "PLA", counts: { count_plate: 3 } }))).pauses).toEqual([[4.2, 3]]);
  }, 60_000);
});

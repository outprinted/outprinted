import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runMain } from "./exact.testing";
import { type Made, madeSaid } from "./poses";
import { locatePython } from "./run";

/**
 * The bought parts a build123d program draws, through the runner's helpers (build123d/assembly.py)
 * and what the BOM lists of them (build123d/runner.py): a group marked bought is one purchase, as a phone is, not its
 * body and its screen, where like parts, as a bag of screws, are each one; a wire runs through as few as two points;
 * an insert size says which lengths it comes in; and a labelled piece a cut leaves nothing of is said, not dropped
 * without a word. Where build123d's Python runtime is not installed nothing is run.
 */
const python = locatePython();
const DIR = mkdtempSync(join(tmpdir(), "app-hardware-"));
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

let runs = 0;
/** A program run as a build runs it: what it made, and what it warned and failed of. */
async function run(main: string): Promise<{ made?: Made; warnings: string[]; errors: string[] }> {
  const dir = join(DIR, String(runs++));
  mkdirSync(dir);
  const said = await runMain(dir, `from build123d import *\nfrom ocp_vscode import show\n\ndef named(shape, label):\n    shape.label = label\n    return shape\n\n${main}`).then(
    ({ stderr }) => stderr,
    (e: { stderr?: string }) => e.stderr ?? String(e),
  );
  const told = (tag: string) => said.split("\n").filter((l) => l.startsWith(`${tag}: `)).map((l) => (JSON.parse(l.slice(tag.length + 2)) as { message: string }).message);
  return { made: madeSaid(said).kept?.made, warnings: told("WARNING"), errors: told("ERROR") };
}

describe.skipIf(!python)("a program's bought parts", () => {
  it("lists a product of several parts once, by its name, and the like parts of a group each, and says which give way", { timeout: 60_000 }, async () => {
    const { made } = await run(`base = named(Box(40, 40, 4), "base")
motor = hardware(Compound(children=[Pos(0, 0, 10) * Cylinder(10, 12), Pos(0, 0, 20) * Cylinder(8, 6)]), "2207 Motor", price=16.5)
phone = Compound(children=[named(Pos(60, 0, 0) * Box(70, 140, 8), "body"), named(Pos(60, 0, 5) * Box(60, 130, 1), "screen")], label="phone")
phone.bought, phone.have = "after", True
screws = Compound(children=[named(Pos(x, 0, 4) * Cylinder(1.5, 8), "M3×8 screw") for x in (-15, 15)], label="fasteners")
screws.bought = "after"
inserts = heat_set_insert("M3", [Pos(0, -15, 0), Pos(0, 15, 0)])
inserts.url, inserts.price = "https://shop.example/m3", 0.1
harness = ribbon([(0, 0, 30), (20, 0, 30), (40, 10, 30)], 1.0, ["red", "black"], ["5V", "GND"], 1.3, (0, 1, 0), label="harness", price=2)
leads = hardware(Compound(children=[cable([(0, y, 40), (20, y, 40)], 2, label="lead") for y in (0, 5)]), "XT60 pigtail", price=4)
kit = Compound(children=[named(Pos(90, 0, 0) * Box(5, 5, 5), "hinge"), named(Pos(90, 20, 0) * Box(5, 5, 5), "latch")], label="cabinet hardware")
kit.bought, kit.children[0].url = "after", "https://shop.example/hinge"
show(base, motor, phone, screws, inserts, harness, leads, kit)
`);
    const { marked, boughtOf, givesWay, pieces, bought } = made!;
    expect(marked).toEqual([
      { name: "2207 Motor", price: 16.5 },
      { name: "phone", have: true },
      { name: "M3×8 screw" },
      { name: "M3×8 screw" },
      { name: "M3 Heat-Set Insert", url: "https://shop.example/m3", price: 0.1, specs: { thread: "M3-0.5", kind: "heat-set insert", standard: "CNCKitchen" } },
      { name: "M3 Heat-Set Insert", url: "https://shop.example/m3", price: 0.1, specs: { thread: "M3-0.5", kind: "heat-set insert", standard: "CNCKitchen" } },
      { name: "harness", price: 2 },
      { name: "XT60 pigtail", price: 4 },
      { name: "hinge", url: "https://shop.example/hinge" },
      { name: "latch" },
    ]);
    // Each bought solid by what it is bought as; a cable, alone or in a bundle, gives way by itself.
    expect(boughtOf).toEqual([0, 0, 1, 1, 2, 3, 4, 5, 6, 6, 7, 7, 8, 9]);
    expect(givesWay!.map((i) => marked![boughtOf![i - (pieces.length - bought)]!]!.name)).toEqual(["harness", "harness", "XT60 pigtail", "XT60 pigtail"]);
  });

  it("runs a wire through two points", { timeout: 60_000 }, async () => {
    const { made, errors } = await run(`wire = cable([(0, 0, 0), (10, 0, 0)], 2, label="lead")\nassert abs(wire.volume - 31.4159) < 0.01, wire.volume\nshow(wire)\n`);
    expect([errors, made?.marked]).toEqual([[], [{ name: "lead" }]]);
  });

  it("gives an insert's hole for the length it comes in, and refuses one it does not", { timeout: 60_000 }, async () => {
    const { errors } = await run(`assert insert_hole("M3", variant="Medium") == (4.0, 4.8), insert_hole("M3", variant="Medium")\nassert insert_hole("M3") == (4.0, 6.5)\nassert insert_hole("M3-0.5-3") == (4.0, 6.5)\nshow(Box(1, 1, 1))\n`);
    expect(errors).toEqual([]);
    expect((await run(`show(Box(1, 1, 1))\ninsert_hole("M3", variant="Long")\n`)).errors).toEqual([expect.stringContaining("M3 heat-set inserts come in Standard, Short or Medium, not 'Long'")]);
    expect((await run(`show(heat_set_insert("M2", variant="Short"))\n`)).errors).toEqual([expect.stringContaining("M2 heat-set inserts come in Standard only, not 'Short'")]);
  });

  it("says which labelled piece comes out empty", { timeout: 60_000 }, async () => {
    const { warnings } = await run(`show(named(Box(10, 10, 10), "box"), named(Box(10, 10, 2) - Box(20, 20, 20), "lid"))\n`);
    expect(warnings).toEqual([expect.stringContaining("lid")]);
  });
});

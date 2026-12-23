import { beforeAll, describe, expect, it } from "vitest";
import type { BuildState } from "../../engine/build/state";
import { applyEdits } from "../../engine/params/panel";
import { installed } from "../../testing/restart";
import { handlesOf } from "../handles";
import { buildPart } from "../kind.testing";
import { type FaceNote, pointedNotes } from "../pointed";
import type { FaceHandle } from "../shared";
import { sourcesOf, tracedOf, type Traced } from "../source";
import { py } from "./programs.testing";

/**
 * Where a face comes from and what drags it, asked of real programs: the
 * tracer (build123d/sources.py) run on each, and what the server reads of it.
 */

beforeAll(async () => {
  await installed();
});

async function part(code: string) {
  const { report, build } = await buildPart({ code });
  expect(report.ok, report.diagnostics.map((d) => d.message).join("\n")).toBe(true);
  const doc: BuildState = { id: "sources-test", code, history: [], report, shown: build! };
  const t = (await tracedOf(build!)) as Traced;
  expect(t).not.toHaveProperty("refused");
  expect(t.faults).toEqual([]);
  expect(t.faces.filter((f) => f.source === undefined)).toEqual([]);
  /** The one face that is as said, as the page names it. */
  const face = (is: (f: Traced["faces"][number]) => boolean): FaceNote => {
    const found = t.faces.filter(is);
    expect(found).toHaveLength(1);
    const { body, area, center, surface } = found[0]!;
    return { body, area, center, kind: surface.kind };
  };
  const steps = async (f: FaceNote) => (await sourcesOf(doc, [f]))[0]!;
  return { doc, t, face, steps };
}

const facing = (x: number, y: number, z: number) => (f: Traced["faces"][number]) => f.surface.kind === "plane" && Math.hypot(f.surface.normal[0]! - x, f.surface.normal[1]! - y, f.surface.normal[2]! - z) < 1e-6;
const round = (radius: number, near?: number) => (f: Traced["faces"][number]) => f.surface.kind === "cylinder" && Math.abs(f.surface.radius - radius) < 1e-6 && (near === undefined || Math.abs(f.center[0] - near) < 1);

const PLATE = py(
  `plate = Box(width, 30, 5)
plate = fillet(plate.edges().filter_by(Axis.Z), 3)
plate -= [Pos(x, 0, 0) * Cylinder(hole / 2, 20) for x in (-width / 2 + inset, width / 2 - inset)]
show(plate)`,
  "width = 60  # [40:1:120]\ninset = 9  # [6:0.5:15]\nhole = 4.5  # [3:0.1:8]",
);

describe("the code a face comes from", { timeout: 120_000 }, () => {
  it("is the call that made it, with the parameters and plain numbers it is given", async () => {
    const { face, steps } = await part(PLATE);
    const [corner] = await Promise.all([steps(face((f) => round(3)(f) && f.center[0] > 0 && f.center[1] > 0))]);
    expect(corner).toMatchObject([{ role: "made", line: 9, code: "fillet(plate.edges().filter_by(Axis.Z), 3)", settings: [], numbers: [{ label: "radius", value: 3 }] }]);
    const hole = await steps(face(round(2.25, 21)));
    expect(hole.map((s) => [s.role, s.code])).toEqual([
      ["placed", "Pos(x, 0, 0) * Cylinder(hole / 2, 20)"],
      ["made", "Cylinder(hole / 2, 20)"],
    ]);
    expect(hole.map((s) => s.settings)).toEqual([["width", "inset"], ["hole"]]);
    const end = await steps(face(facing(1, 0, 0)));
    expect(end).toMatchObject([{ role: "made", line: 8, code: "Box(width, 30, 5)", settings: ["width"] }]);
  });

  it("is followed through sketches, the program's own functions and places set by hand", async () => {
    const { face, steps } = await part(
      py(
        `def post(x, r):
    return Pos(x, 0, 5) * Cylinder(r, high, align=(Align.CENTER, Align.CENTER, Align.MIN))

with BuildPart() as base:
    with BuildSketch():
        Rectangle(80, 40)
        with Locations((30, 10)):
            Circle(4, mode=Mode.SUBTRACT)
    extrude(amount=5)
stand = base.part + post(-20, 6)
stand.position += (0, 0, 7)
show(stand)`,
        "high = 12  # [5:1:30]",
      ),
    );
    const wall = await steps(face(round(4)));
    expect(wall.map((s) => [s.role, s.code])).toEqual([
      ["made", "extrude(amount=5)"],
      ["drawn", "Circle(4, mode=Mode.SUBTRACT)"],
      ["placed", "Locations((30, 10))"],
    ]);
    expect(wall[2]!.numbers.map((n) => [n.label, n.value])).toEqual([["x", 30], ["y", 10]]);
    const post = await steps(face(round(6)));
    expect(post.map((s) => s.role)).toEqual(["placed", "called", "made"]);
    expect(post[1]).toMatchObject({ code: "post(-20, 6)", numbers: [{ label: "x", value: -20 }, { label: "r", value: 6 }] });
    expect(post[2]!.settings).toEqual(["high"]);
  });

  it("names the numbers of a rotation as such, however it is written", async () => {
    const rotations: Array<[string, Array<[string, number]>]> = [
      ["Pos(1, 2, 3) * Rot(0, 90, 0)", [["x", 1], ["y", 2], ["z", 3], ["rotation x", 0], ["rotation y", 90], ["rotation z", 0]]],
      ["Pos(1, 2, 3) * Rot((0, 90, 0))", [["x", 1], ["y", 2], ["z", 3], ["rotation x", 0], ["rotation y", 90], ["rotation z", 0]]],
      ["Pos(X=1) * Rot(Y=90)", [["x", 1], ["rotation y", 90]]],
      ["Pos((1, 2, 3)) * Rot(Axis.Y, 90)", [["x", 1], ["y", 2], ["z", 3], ["angle", 90]]],
      ["Location((1, 2, 3), (0, 90, 0))", [["x", 1], ["y", 2], ["z", 3], ["rotation x", 0], ["rotation y", 90], ["rotation z", 0]]],
      ["Location((1, 2, 3), 90)", [["x", 1], ["y", 2], ["z", 3], ["angle", 90]]],
      ["Location((1, 2, 3), (0, 1, 0), 90)", [["x", 1], ["y", 2], ["z", 3], ["direction x", 0], ["direction y", 1], ["direction z", 0], ["angle", 90]]],
    ];
    for (const [placed, numbers] of rotations) {
      const { face, steps } = await part(py(`rod = Cylinder(3, 40)\nshow(${placed} * rod)`));
      const [by] = await steps(face(round(3)));
      expect(by!.numbers.map((n) => [n.label, n.value]), placed).toEqual(numbers);
    }
  });

  it("tells a model the lines, the faces that came by the same ones together", async () => {
    const { doc, t, face } = await part(PLATE);
    const corners = t.faces.filter(round(3)).map(({ body, area, center }) => ({ body, area, center, kind: "cylindrical" }));
    const faces = [...corners, face(facing(1, 0, 0))];
    const said = pointedNotes(faces, await sourcesOf(doc, faces)).join("\n");
    expect(said).toContain("In main.py, faces 1, 2, 3 and 4 are made on line 9 by `fillet(plate.edges().filter_by(Axis.Z), 3)`. In main.py, face 5 is made on line 8 by `Box(width, 30, 5)`, from the parameter width.");
    const lost = { kind: "planar", area: 1, center: [500, 0, 0] as [number, number, number] };
    expect(pointedNotes([lost], await sourcesOf(doc, [lost]))[0]).toContain("Work out which part of the program produces it.");
  });
});

describe("the handles of a face", { timeout: 120_000 }, () => {
  const named = (h: FaceHandle) => ("name" in h.turns ? h.turns.name : h.turns.number.label);

  it("turn the number that moves it alone, and go as far as the part does", async () => {
    const { doc, face } = await part(PLATE);
    const [hole, end] = await Promise.all([handlesOf(doc, face(round(2.25, 21))), handlesOf(doc, face(facing(1, 0, 0)))]);
    // In from the edge, not by the plate's width; across it, by the plain 0 it is placed at; and its size, which is given as a diameter.
    expect(hole.map(named).sort()).toEqual(["hole", "inset", "y"]);
    const inset = hole.find((h) => named(h) === "inset")!;
    expect(inset.rate * inset.dir[0]).toBeCloseTo(-1, 2);
    expect(hole.find((h) => named(h) === "hole")).toMatchObject({ radius: true, value: 4.5, rate: expect.closeTo(0.5, 2) });
    // Grown from its middle: each end goes half as far.
    expect(end.map(named)).toEqual(["width"]);
    expect(end[0]).toMatchObject({ value: 60, dir: [1, 0, 0], rate: expect.closeTo(0.5, 2) });
  });

  it("are none for a rotation, which no face goes along a line by", async () => {
    const { doc, face } = await part(py("rod = Cylinder(3, 40)\nshow(Rot(0, 90, 0) * rod)"));
    expect((await handlesOf(doc, face(facing(1, 0, 0)))).map(named)).toEqual(["height"]);
  });

  it("turn a number written out in the program, which the panel's edit then sets", async () => {
    const { doc, face } = await part(PLATE);
    const [fillet] = await handlesOf(doc, face((f) => round(3)(f) && f.center[0] > 0 && f.center[1] > 0));
    expect(fillet).toMatchObject({ value: 3, radius: true });
    const { number } = fillet!.turns as { number: { at: { line: number; shape: string; index: number }; label: string } };
    const edited = await applyEdits(PLATE, [{ op: "number", at: number.at, label: number.label, value: 4.5 }, { op: "number", at: number.at, label: number.label, value: 5 }], undefined);
    expect(edited).toEqual({ code: PLATE.replace("Axis.Z), 3)", "Axis.Z), 5)") });
    expect(await applyEdits(PLATE.replace("fillet(", "chamfer("), [{ op: "number", at: number.at, label: number.label, value: 5 }], undefined)).toEqual({ refused: "line 9 of main.py reads otherwise now, so its radius cannot be set from here: pick the face again", at: 0 });
  });
});

import { describe, expect, it } from "vitest";
import { describeInspection } from "./inspect";
import type { Face, ImportJobs, Inspection, Vec3 } from "./jobs";
import { importJob, solidsIn } from "./jobs.testing";
import { cannotRender } from "../../engine/build/runner";
import { type HeldObjects, type MeshNames, output } from "../mesh/names";
import type { ParsedMesh } from "../mesh/triangles";
import { boxJobs } from "../../engine/build/box";
import { installed } from "../../testing/restart";
import { buildPart } from "../kind.testing";
import { block, py } from "../build123d/programs.testing";

await installed();

/**
 * The measurements a rebuild works from: flat faces by plane, round faces
 * by diameter, axis and span, the share of the surface they make, and a
 * section's outline — from a mesh, the triangles a build's part is shown
 * in, and from a STEP's own faces, as the language's build of it has them.
 */
type Asked = NonNullable<NonNullable<Parameters<ImportJobs["model"]>[3]>["inspect"]>;

/** A model file inspected as import_model inspects it. */
async function inspected(source: Uint8Array | HeldObjects, format: "step" | "stl", opts: Asked = {}): Promise<Inspection> {
  const r = await importJob("model", source, format, "the test", { inspect: opts });
  if ("error" in r) throw new Error(r.error);
  return r.inspection!;
}

const stepOf = async (name: string, opts: Asked = {}) => inspected(await solidsIn(name), "step", opts);

const exportJobs = boxJobs<{ stl(mesh: ParsedMesh, label: string): Uint8Array }, MeshNames>("exports");

/** What a program builds, as an STL of the triangles the box holds it in: a mesh, as an imported STL is. */
async function meshOf(code: string): Promise<Inspection> {
  const { report, build } = await buildPart({ code });
  expect(report.ok, report.error).toBe(true);
  return inspected(await exportJobs.now("stl", output(build!.output), "the test"), "stl");
}

/** A plate with four holes and a boss on it. */
const PLATE = py(`plate = Pos(-20, -15, 0) * ${block(40, 30, 5)}
for x in (-12.0, 12.0):
    for y in (-7.0, 7.0):
        plate = plate - Pos(x, y, 2.5) * Cylinder(1.7, 7)
show(plate + Pos(0, 0, 9) * Cylinder(6, 8))`);

describe.skipIf(cannotRender())("inspecting a model", () => {
  it("finds a mesh's planes, its four holes and its boss", async () => {
    const ins = await meshOf(PLATE);
    const lines = describeInspection(ins, "build123d").join("\n");
    expect(lines).toMatch(/Size 40 × 30 × 13 mm, from \(-20, -15, 0\) to \(20, 15, 13\)/);
    expect(lines).toMatch(/- z = 0, facing -z: 40 × 30 mm/);
    expect(lines).toMatch(/- z = 5, facing \+z: 40 × 30 mm/);
    expect(lines).toMatch(/- z = 13, facing \+z: 12 × 12 mm/);
    expect(lines).toMatch(/- x = -20, facing -x: 30 × 5 mm/);
    expect(lines).toMatch(/Holes[^\n]*:\n- 4 × Ø3\.4 along z, z 0 to 5, at \(-12, -7\), \(-12, 7\), \(12, -7\), \(12, 7\)/);
    expect(lines).toMatch(/Round bosses and shafts:\n- Ø12 along z, z 5 to 13, at \(0, 0\)/);
    expect(ins.regular).toBeGreaterThan(0.99);
    expect(lines).toMatch(/100% of the surface is flat or round faces/);
  });

  it("finds a mesh's slots: the straight sides as flat faces, the ends as half circles", async () => {
    const slotted = py(`plate = Pos(-20, -15, 0) * ${block(40, 30, 5)}
for x in (-12.0, 12.0):
    plate = plate - extrude(Pos(x, 0, -1) * SlotOverall(13.5, 5.5, 90), 7)
show(plate)`);
    const lines = describeInspection((await meshOf(slotted)), "build123d").join("\n");
    expect(lines).toMatch(/- 4 × r 2\.75 \(180° of the circle\) along z, z 0 to 5, at \(-12, -4\), \(-12, 4\), \(12, -4\), \(12, 4\)/);
    expect(lines).toMatch(/- x = -14\.75, facing \+x: 8 × 5 mm/);
    expect(lines).toMatch(/100% of the surface is flat or round faces/);
  });

  it("reads a STEP part's own faces: the bore, the boss, the holes and the rounded corners", async () => {
    const ins = await stepOf("bracket.step");
    const lines = describeInspection(ins, "build123d").join("\n");
    expect(lines).toMatch(/Size 40 × 30 × 13 mm/);
    expect(lines).toMatch(/- 4 × Ø3\.4 along z, z 0 to 5, at \(-12, -7\), \(-12, 7\), \(12, -7\), \(12, 7\)/);
    expect(lines).toMatch(/- Ø5 along z, z 0 to 13, at \(0, 0\)/);
    expect(lines).toMatch(/Round bosses and shafts:\n- Ø12 along z, z 5 to 13, at \(0, 0\)/);
    // The plate's vertical edges, rounded by 3 mm: a quarter of a circle each.
    expect(lines).toMatch(/- 4 × r 3 \(90° of the circle\) along z, z 0 to 5, at \(-17, -12\), /);
    expect(lines).not.toMatch(/bodies:/);
  });

  it("cuts a section into loops: the outline as points, round holes as circles", async () => {
    const ins = await stepOf("bracket.step", { section: { axis: "z", offset: 2.5 } });
    const s = ins.section!;
    expect(s.loops.filter((l) => !l.hole)).toHaveLength(1);
    const holes = s.loops.filter((l) => l.hole);
    expect(holes.map((h) => h.circle?.radius).sort()).toEqual([1.7, 1.7, 1.7, 1.7, 2.5]);
    const outline = s.loops.find((l) => !l.hole)!;
    expect(Math.max(...outline.points.map((p) => p[0]))).toBeCloseTo(20, 1);
    // 40 × 30 less the four quarter-rounds of r 3 and the five holes.
    const holeArea = 4 * Math.PI * 1.7 ** 2 + Math.PI * 2.5 ** 2;
    expect(outline.area).toBeCloseTo(1200 - (4 - Math.PI) * 9, 0);
    expect(holes.reduce((a, h) => a + h.area, 0)).toBeCloseTo(holeArea, 0);
    expect(describeInspection(ins, "build123d").join("\n")).toMatch(/Section at z = 2\.5: 6 loops, points as \(x, y\)\n- an outline, [\d.]+ mm², \d+ points: \[\[/);
  });

  it("names the bodies of an assembly and narrows the faces to one of them", async () => {
    const all = describeInspection(await stepOf("pinned-inch.step"), "build123d").join("\n");
    expect(all).toMatch(/2 bodies:\n- base, #d93333: [\d.]+ mm³/);
    expect(all).toMatch(/, of pin/);
    const pin = describeInspection((await stepOf("pinned-inch.step", { only: "pin" })), "build123d", { only: "pin" }).join("\n");
    expect(pin).toMatch(/Round bosses and shafts of pin:\n- Ø6\.35 along z, z 6\.35 to 19\.05, at \(0, 0\)/);
    expect(pin).not.toMatch(/Flat faces of pin[^]*facing -z: 25\.4/);
  });

  it("says a free-form shape is not one to rebuild", async () => {
    const ins = await meshOf(py("show(Sphere(20))"));
    expect(ins.regular).toBeLessThan(0.3);
    expect(describeInspection(ins, "build123d").join("\n")).toMatch(/free-form shape/);
  });

  it("describes many faces alike in time of their count: 200,000 apart in one plane, 200,000 holes of one size", () => {
    const n = 200_000;
    const flat = (i: number): Face => ({ kind: "flat", body: 0, area: 1, min: [i, 0, 0], max: [i + 1, 1, 0], normal: [0, 0, 1], offset: 0 });
    const hole = (i: number): Face => ({ kind: "round", body: 0, area: 1, min: [i, 0, 0], max: [i + 1, 1, 1], axis: [0, 0, 1], at: [i + 0.5, 0.5, 0.5], radius: 0.5, span: [0, 1], arc: 360, hole: true });
    const faces = [...Array.from({ length: n }, (_, i) => flat(i)), ...Array.from({ length: n }, (_, i) => hole(i))];
    const body = { name: "plate", color: null, volume: n, area: 2 * n, min: [0, 0, 0] as Vec3, max: [n, 1, 1] as Vec3, triangles: 4 * n, closed: true, shells: 1 };
    const lines = describeInspection({ bodies: [body], min: body.min, max: body.max, volume: n, area: 2 * n, faces, regular: 1 }, "build123d");
    expect(lines).toContain(`- z = 0, facing +z: ${n} faces, ${n} × 1 mm, ${n} mm²`);
    expect(lines).toContainEqual(expect.stringMatching(new RegExp(`^- ${n} × Ø1 along z, z 0 to 1, at \\(0\\.5, 0\\.5\\), \\(1\\.5, 0\\.5\\)`)));
  });
});

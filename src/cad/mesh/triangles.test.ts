import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ParsedMesh } from "./triangles";
import { addTetrahedron } from "./triangles.testing";
import { afterAll, describe, expect, it } from "vitest";
import { locatePython } from "../build123d/run";
import { heldBeside, readBack, runMain } from "../build123d/exact.testing";
import { readObjects } from "./objects.testing";

/**
 * An exact build's triangles are its run's own: build123d's runner cuts its
 * solids beside the STEP it writes, and the box makes what it holds of the
 * build from them, never reading the STEP back. They are the STEP's solids as
 * build123d reads them back, as it reads a file the import brings, in its
 * order: each in its color (a group's where it has none, a piece of two
 * solids in its own), its faces numbered as the run lists their surfaces,
 * turned outward, holding the volume the STEP's do where the STEP puts
 * them, an assembly shown out of a placed scene where its own place does;
 * a group placed twice is two in the STEP, each part in its own name and
 * color. What show() is handed is taken as it is: a list of parts as a group
 * named by `names=`, its color its parts' where they have none. A flat face
 * of a thousand holes is covered whole: each face its own triangles, every
 * edge on two. Where build123d's Python runtime is not installed nothing is run.
 */
const HEAD = "from build123d import *\nfrom ocp_vscode import show\n\n";

const STAND = `${HEAD}base = Box(40, 40, 5, align=(Align.CENTER, Align.CENTER, Align.MIN))
base.label = "base"
base.color = Color("#2E3742")
ball = Pos(0, 0, 17) * Sphere(8)
ball.label = "ball"
pins = Compound([Pos(-12, 0, 5) * Cylinder(2, 6, align=(Align.CENTER, Align.CENTER, Align.MIN)), Pos(12, 0, 5) * Cylinder(2, 6, align=(Align.CENTER, Align.CENTER, Align.MIN))])
pins.label = "pins"
pins.color = Color("orange")
top = Compound(children=[ball, pins], label="top")
top.color = Color("#3a7bd5")
stand = Compound(children=[base, top], label="stand")
scene = Compound(children=[stand], label="scene")
scene.location = Pos(100, 50, 0)
show(stand)
`;

/** Two blocks shown as a list beside a third: the list's color theirs, the third's its own, given as a fraction of each channel. */
const LISTED = `${HEAD}a = Box(10, 10, 10)
a.label = "a"
b = Pos(20, 0, 0) * Box(10, 10, 10)
b.label = "b"
c = Pos(40, 0, 0) * Box(10, 10, 10)
c.label = "c"
show([a, b], c, names=["pair", None], colors=["red", (0.0, 0.0, 1.0)])
`;

/** A door of two parts placed twice, its knob red in one, and its knob placed once more on its own, in blue. */
const DOORS = `${HEAD}panel = Box(40, 2, 80)
panel.label = "panel"
panel.color = Color("white")
knob = Pos(15, -3, 0) * Sphere(3)
knob.label = "knob"
knob.color = Color("black")
door = Compound(children=[panel, knob], label="door")
left = Pos(-21, 0, 0) * door
left.label = "left"
right = Pos(21, 0, 0) * Rot(0, 0, 180) * door
right.label = "right"
right.children[1].color = Color("red")
spare = knob.located(Pos(0, 0, 50))
spare.label = "spare"
spare.color = Color("blue")
show(Compound(children=[left, right, spare], label="cabinet"))
`;

const DIR = mkdtempSync(join(tmpdir(), "app-triangles-"));
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

/** Signed volume, mm³, negative for a solid turned inside out, and where its middle is. */
const weighed = (o: ParsedMesh) => {
  const acc = { volume: 0, centroid: [0, 0, 0] };
  for (let t = 0; t < o.count; t++) addTetrahedron(o.tris, t, acc);
  return { volume: acc.volume, middle: acc.centroid.map((c) => c / acc.volume) };
};

/** A plate of 1,024 holes: one flat face around them all. */
const HOLED = `${HEAD}plate = Box(214, 214, 2, align=(Align.CENTER, Align.CENTER, Align.MIN))
plate -= [Pos(-100.75 + i * 6.5, -100.75 + j * 6.5, -1) * Cylinder(1.5, 4, align=(Align.CENTER, Align.CENTER, Align.MIN)) for i in range(32) for j in range(32)]
show(plate)
`;

/** A mesh's corners welded where they are: its edges not on exactly two triangles, and its bodies, the triangles that share a corner one body. */
function closure(m: ParsedMesh): { open: number; bodies: number } {
  const ids = new Map<string, number>();
  const id = (o: number) => {
    const k = `${m.tris[o]},${m.tris[o + 1]},${m.tris[o + 2]}`;
    if (!ids.has(k)) ids.set(k, ids.size);
    return ids.get(k)!;
  };
  const corners = Array.from({ length: m.count * 3 }, (_, c) => id(c * 3));
  const uses = new Map<string, number>();
  const up = Array.from({ length: ids.size }, (_, i) => i);
  const root = (i: number): number => (up[i] === i ? i : (up[i] = root(up[i])));
  for (let t = 0; t < m.count; t++) {
    const c = corners.slice(t * 3, t * 3 + 3);
    for (let k = 0; k < 3; k++) {
      const key = [c[k], c[(k + 1) % 3]].sort((a, b) => a - b).join(" ");
      uses.set(key, (uses.get(key) ?? 0) + 1);
      up[root(c[k])] = root(c[(k + 1) % 3]);
    }
  }
  return { open: [...uses.values()].filter((n) => n !== 2).length, bodies: new Set(corners.map(root)).size };
}

const python = locatePython();

/** A program run as a build runs it, in a folder of its own: the STEP it wrote. */
async function run(main: string, name: string): Promise<string> {
  const dir = join(DIR, name);
  mkdirSync(dir);
  return (await runMain(dir, main)).out;
}

/** The solids' triangles and colors as the run gives them in the objects it writes beside its STEP. */
const listed = (out: string) => ({ solids: readObjects(new Uint8Array(readFileSync(`${out}.objects`)))!.map((o) => ({ count: o.mesh.count, color: o.mesh.colors[0] ?? null })) });

describe.skipIf(!python)("an exact build's triangles", () => {
  it("are its run's, the STEP's solids in their colors, faces and volumes", { timeout: 60_000 }, async () => {
    const out = await run(STAND, "stand");
    const cut = heldBeside(out);
    const back = await readBack(new Uint8Array(readFileSync(out)));
    expect(cut.map((o) => o.count)).toEqual(listed(out).solids.map((s) => s.count));
    const facts = (objects: ParsedMesh[]) => objects.map((o) => ({ colors: [...new Set(o.colors)], faces: Math.max(...o.faces!) + 1 }));
    expect(facts(cut)).toEqual(facts(back));
    expect(facts(cut).map((f) => f.colors)).toEqual([["#2e3742"], ["#3a7bd5"], ["#ffa500"], ["#ffa500"]]);
    // Each face by its surface, as the run listed them.
    expect(cut.map((o) => o.surfaces?.length)).toEqual(facts(cut).map((f) => f.faces));
    cut.forEach((o, i) => {
      const [own, step] = [weighed(o), weighed(back[i])];
      expect(own.volume / step.volume).toBeCloseTo(1, 2);
      own.middle.forEach((c, k) => expect(c).toBeCloseTo(step.middle[k], 1));
    });
  });

  it("are each placed part's own, a group placed twice two groups in the STEP, each part in its own name and color", { timeout: 60_000 }, async () => {
    const out = await run(DOORS, "doors");
    const back = await readBack(new Uint8Array(readFileSync(out)));
    // A move that shared every part with what it moved wrote the three knobs as one product of the STEP, "spare", in blue.
    // Each solid by its own label under its door's, as the import reads it: the left door's, then the right door's, the knob of each its own color.
    expect(back.map((s) => [s.name, s.colors[0]])).toEqual([
      ["left/panel", "#ffffff"],
      ["left/knob", "#000000"],
      ["right/panel", "#ffffff"],
      ["right/knob", "#ff0000"],
      ["spare", "#0000ff"],
    ]);
    expect(listed(out).solids.map((s) => s.color)).toEqual(back.map((s) => s.colors[0]));
  });

  it("are of what show() is handed: a list of parts as a group by its name, in its color where they have none, beside a part in its own", { timeout: 60_000 }, async () => {
    const out = await run(LISTED, "listed");
    expect([heldBeside(out).map((s) => s.name), listed(out).solids.map((s) => s.color)]).toEqual([
      ["pair/a", "pair/b", "c"],
      ["#ff0000", "#ff0000", "#0000ff"],
    ]);
  });

  it("cover a plate of 1,024 holes whole: every face of it triangles of its own, every edge on two, one body", { timeout: 120_000 }, async () => {
    const [plate] = heldBeside(await run(HOLED, "holed"));
    expect(plate.surfaces).toHaveLength(6 + 1024);
    expect(new Set(plate.faces).size).toBe(plate.surfaces!.length);
    expect(closure(plate)).toEqual({ open: 0, bodies: 1 });
  });
});

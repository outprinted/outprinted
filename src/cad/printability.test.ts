import { execFileSync } from "node:child_process";
import { join } from "node:path";
import type { ParsedMesh } from "./mesh/triangles";
import { describe, expect, it } from "vitest";
import { locatePython } from "./build123d/run";
import { cadJob } from "./jobs.testing";
import { box, boxFaces, mesh } from "./mesh/mesh.testing";
import type { Material, PrintedAs } from "./print/settings";
import { type Printability, PRINT_WALL } from "./shapes";
import { ROOT } from "../testing/source";

type V = [number, number, number];

/** Measure a single mesh's printability via native `measureBuild`. */
const assessPrintability = async (m: ParsedMesh, as?: PrintedAs): Promise<Printability> => (await cadJob("measureBuild", [m], "k", undefined, null, as)).printability!;

/** How an assembly's pieces print, each beside the others, said as one. */
const assessPieces = async (pieces: Array<{ name: string; mesh: ParsedMesh }>): Promise<Printability> => (await cadJob("measureBuild", pieces.map(({ name, mesh }) => ({ ...mesh, name })), "k")).printability!;

/** A wedge standing on the edge where its underside meets the ground, 10 mm out and `degrees` from the horizontal: a right-triangle prism, mirrored so the hypotenuse faces down. */
const wedge = (degrees: number): ParsedMesh => {
  const dz = 10 * Math.tan((degrees * Math.PI) / 180);
  const a: V = [0, 0, 0], b: V = [10, 0, 0], c: V = [10, 0, dz], d: V = [0, 10, 0], e: V = [10, 10, 0], f: V = [10, 10, dz];
  const up: V[][] = [
    [a, d, e], [a, e, b], // bottom -z
    [b, e, f], [b, f, c], // right +x
    [a, b, c], // front -y
    [d, f, e], // back +y
    [a, c, f], [a, f, d], // hypotenuse, faces up and -x
  ];
  return mesh(up.map((t) => [t[0], t[2], t[1]].map(([x, y, z]) => [x, y, -z] as V)));
};

describe("printability", () => {
  it("a closed cube is manifold, stands on its bottom, and is as thick as its side", async () => {
    const p = await assessPrintability(mesh(boxFaces([0, 0, 0], [10, 10, 10])));
    expect(p.manifold).toBe(true);
    expect(p.openEdges).toBe(0);
    expect(p.overhangArea).toBe(0);
    expect(p.base).toEqual({ area: 100, z: 0 });
    expect(p.minWall).toBeCloseTo(10, 3);
    expect(p.diagnostics).toEqual([]);
  });

  it("a cube missing its top is not manifold: four open edges", async () => {
    const faces = boxFaces([0, 0, 0], [10, 10, 10]).slice(0, 2).concat(boxFaces([0, 0, 0], [10, 10, 10]).slice(4));
    const p = await assessPrintability(mesh(faces));
    expect(p.manifold).toBe(false);
    expect(p.openEdges).toBe(4);
    expect(p.nonManifoldEdges).toBe(0);
    expect(p.diagnostics.find((d) => d.code === "open-surface")).toMatchObject({ category: "geometry", severity: "warning", message: expect.stringMatching(/not watertight: 4 open edges/) });
  });

  it("a T shape's arms overhang and its base is the stem's foot", async () => {
    // Stem 10×10×10 under a 30×10×5 bar. Two touching boxes: the shared
    // surface stays inside (not a real solid), so only overhang and base are
    // asserted here.
    const faces = [...boxFaces([10, 0, 0], [20, 10, 10]), ...boxFaces([0, 0, 10], [30, 10, 15])];
    const p = await assessPrintability(mesh(faces));
    expect(p.base).toEqual({ area: 100, z: 0 });
    // Bar underside is 300 mm², of which 100 sits on the stem: the two
    // triangles of the bar's bottom both hang past it, so all 300 count.
    expect(p.overhangArea).toBe(300);
    const total = 600 + (2 * 300 + 2 * 150 + 2 * 50);
    expect(p.overhangFraction).toBeCloseTo(300 / total, 6);
    expect(p.diagnostics.find((d) => d.code === "overhang")).toMatchObject({ category: "printing", severity: "info", message: expect.stringMatching(/slopes less than 31° from the horizontal and would need support in PLA$/) });
  });

  it("a thin plate's wall is its height: advice, with where it is", async () => {
    const p = await assessPrintability(mesh(boxFaces([0, 0, 0], [40, 40, 0.6])));
    expect(p.manifold).toBe(true);
    expect(p.minWall).toBeCloseTo(0.6, 3);
    expect(p.minWallAt).toHaveLength(3);
    expect(p.base).toEqual({ area: 1600, z: 0 });
    expect(p.diagnostics.find((d) => d.code === "narrow-wall")).toMatchObject({ category: "printing", severity: "info", measurements: { minWall: 0.6 }, message: expect.stringMatching(/0\.6 mm at \(-?[\d.]+, -?[\d.]+, -?[\d.]+\); under 0\.8 mm prints poorly/), where: expect.stringMatching(/^at \(/) });
    expect(p.diagnostics.some((d) => d.code === "thin-wall")).toBe(false);
  });

  it("a wall thinner than a layer, or a fin thinner than a line, is one a slicer leaves out", async () => {
    const plate = await assessPrintability(mesh(boxFaces([0, 0, 0], [40, 40, 0.15])));
    expect(plate.diagnostics.find((d) => d.code === "thin-wall")).toMatchObject({ severity: "warning", measurements: { minWall: 0.15 }, message: expect.stringMatching(/thinner than one 0\.2 mm layer/) });
    const fin = await assessPrintability(mesh(boxFaces([0, 0, 0], [0.3, 40, 20])));
    expect(fin.diagnostics.find((d) => d.code === "thin-wall")?.message).toMatch(/0\.3 mm thick.*thinner than one 0\.4 mm extrusion line/);
    // The same 0.3 mm vertically is a layer and a half: it prints.
    expect((await assessPrintability(mesh(boxFaces([0, 0, 0], [40, 40, 0.3])))).diagnostics.some((d) => d.code === "thin-wall")).toBe(false);
  });

  it("holds a flat wall to the layers it prints in, not to a standard one", async () => {
    const thin = async (thick: number, layer: number) => (await assessPrintability(mesh(boxFaces([0, 0, 5], [40, 40, 5 + thick])), { layer, material: "PLA" })).diagnostics.find((d) => d.code === "thin-wall")?.message;
    // Two 0.08 mm layers: it prints. Under one of 0.28 mm: it prints or not by where it falls.
    expect(await thin(0.15, 0.08)).toBeUndefined();
    expect(await thin(0.25, 0.28)).toMatch(/0\.25 mm thick.*thinner than one 0\.28 mm layer: a slicer leaves it out where it falls between two layers — make it at least 0\.28 mm$/);
    // One as thick as its layer is a layer, of a height said to the thousandth too.
    for (const layer of [0.28, 0.084, 0.124, 0.125, 0.224]) expect(await thin(layer, layer), `${layer}`).toBeUndefined();
    expect(await thin(0.112, 0.124)).toMatch(/0\.11 mm thick.*thinner than one 0\.124 mm layer/);
    // A line is as wide whatever the layer.
    const fin = await assessPrintability(mesh(boxFaces([0, 0, 0], [0.3, 40, 20])), { layer: 0.08, material: "PLA" });
    expect(fin.diagnostics.find((d) => d.code === "thin-wall")?.message).toMatch(/thinner than one 0\.4 mm extrusion line: a slicer leaves it out — make it at least 0\.4 mm$/);
    // A setting of the sweep, by the same.
    const setting = async (layer: number) => (await cadJob("measureSetting", [mesh(boxFaces([0, 0, 5], [40, 40, 5.25]))], "a setting", null, undefined, undefined, { layer, material: "PLA" })).tooThin;
    expect([await setting(0.2), await setting(0.28)]).toEqual([undefined, 0.25]);
  });

  it.skipIf(!locatePython())("calls an overhang what the print's material does not hold up, by the angles library_docs gives the agent", async () => {
    // Every material the agent has rules for, and what slicers call those with something mixed in.
    const asked = "import json, sys; sys.path.insert(0, sys.argv[1]); import supports; print(json.dumps({m: supports.material_rules(m)['overhang_deg'] for m in [*supports.MATERIAL_RULES, *sys.argv[2:]]}))";
    const mixed = { "PLA-CF": 31, "PETG-CF": 35, "ASA-AERO": 35, "ABS-GF": 35, "PC-CF": 38, "PA6-CF": 38, "TPU-AMS": 45, "TPU for AMS": 45, " petg ": 35, PCTG: 31 };
    const rules = JSON.parse(execFileSync(locatePython()!.bin, ["-I", "-B", "-c", asked, join(ROOT, "build123d"), ...Object.keys(mixed)], { encoding: "utf8" })) as Record<string, number>;
    expect(rules).toMatchObject(mixed);
    for (const [material, degrees] of Object.entries(rules)) {
      const at = async (slope: number) => (await assessPrintability(wedge(slope), { layer: 0.2, material: material as Material })).diagnostics.find((d) => d.code === "overhang")?.message;
      // One drawn at the very angle the rules give holds itself up.
      expect(await at(degrees), material).toBeUndefined();
      expect(await at(degrees - 1), material).toContain(`slopes less than ${degrees}° from the horizontal and would need support in ${material}`);
    }
  });

  it("says where a finding is as a point too, for the screen to turn to: a 0.3 mm fin's at its wall, a hole's at its edges, a stray body's at its middle", async () => {
    const fin = await assessPrintability(mesh(boxFaces([30, 0, 0], [30.3, 40, 20])));
    const thin = fin.diagnostics.find((d) => d.code === "thin-wall")!;
    expect(thin.at).toHaveLength(3);
    expect(Math.abs(thin.at![0] - 30.15)).toBeLessThan(1);
    expect(thin.at![1]).toBeGreaterThanOrEqual(0);
    expect(thin.at![1]).toBeLessThanOrEqual(40);
    expect(thin.where).toBe(`at (${thin.at!.join(", ")})`);
    const faces = boxFaces([0, 0, 0], [10, 10, 10]).slice(0, 2).concat(boxFaces([0, 0, 0], [10, 10, 10]).slice(4));
    expect((await assessPrintability(mesh(faces))).diagnostics.find((d) => d.code === "open-surface")?.at).toEqual([5, 5, 10]);
    const stray = await cadJob("measureBuild", [mesh([...boxFaces([0, 0, 0], [40, 40, 10]), ...boxFaces([60, 0, 0], [60.4, 0.4, 0.4])])], "k");
    expect(stray.diagnostics.find((d) => d.code === "fragment-candidate")?.at).toEqual([60.2, 0.2, 0.2]);
  });

  it("a wall a rounding error thick is a skin, from a flush cut or solids that only just meet, not a thin wall", async () => {
    const p = await assessPrintability(mesh(boxFaces([0, 0, 0], [40, 40, 0.002])));
    expect(p.minWall).toBe(0);
    expect(p.diagnostics.find((d) => d.code === "zero-skin")?.message).toMatch(/zero-thickness skin at .* — run a cut that ends flush with a face.* well past it, and overlap shapes joined where they only just touch$/);
    expect(p.diagnostics.some((d) => d.code === "thin-wall")).toBe(false);
  });

  it("an edge tapering to nothing at an angle is a knife edge — printing advice — not a skin", async () => {
    // A slab whose top slopes up at 10° from a sliver 0.0005 mm thick, as an
    // inlay or a pocket on a curved handle ends; only the top strips and the
    // bottom, which is all the rays from the top see.
    const t = Math.tan((10 * Math.PI) / 180);
    const z = (x: number) => 0.0005 + t * x;
    const xs = [0, 0.0005, 0.001, 0.01, 0.1, 1];
    const top: V[][] = xs.slice(1).flatMap((x1, i) => {
      const x0 = xs[i];
      return [
        [[x0, 0, z(x0)], [x1, 0, z(x1)], [x1, 10, z(x1)]],
        [[x0, 0, z(x0)], [x1, 10, z(x1)], [x0, 10, z(x0)]],
      ] as V[][];
    });
    const bottom: V[][] = [[[0, 0, 0], [0, 10, 0], [1, 10, 0]], [[0, 0, 0], [1, 10, 0], [1, 0, 0]]];
    const p = await assessPrintability(mesh([...top, ...bottom]));
    expect(p.minWall).toBe(0);
    expect(p.diagnostics.find((d) => d.code === "knife-edge")).toMatchObject({ category: "printing", severity: "info" });
    expect(p.diagnostics.some((d) => d.code === "zero-skin")).toBe(false);
  });

  it("a solid tapering to nothing against another, as a color's seam does, is no wall; a thin lid resting on its jar is one", async () => {
    // A 20 × 10 × 10 block cut in two by a plane rising 8° from its bottom
    // edge at x = 0: below it the paint, a wedge that tapers to nothing
    // there, in strips fine enough near the tip for its rays to see it;
    // above it the glass. Each wound outward, as both are convex.
    const t = Math.tan((8 * Math.PI) / 180);
    const xs = [0, 0.001, 0.01, 0.1, 1, 20];
    const strips = (z: (x: number) => number): V[][] =>
      xs.slice(1).flatMap((x1, i) => [
        [[xs[i], 0, z(xs[i])], [x1, 0, z(x1)], [x1, 10, z(x1)]],
        [[xs[i], 0, z(xs[i])], [x1, 10, z(x1)], [xs[i], 10, z(xs[i])]],
      ] as V[][]);
    const outward = (faces: V[][], inside: V): V[][] =>
      faces.map((f) => {
        const [a, b, c] = f;
        const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], w = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
        const n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
        return n[0] * (a[0] - inside[0]) + n[1] * (a[1] - inside[1]) + n[2] * (a[2] - inside[2]) < 0 ? [a, c, b] : f;
      });
    const h = 20 * t;
    const paint = mesh(outward([...strips(() => 0), ...strips((x) => t * x), [[0, 0, 0], [20, 0, 0], [20, 0, h]], [[0, 10, 0], [20, 10, 0], [20, 10, h]], [[20, 0, 0], [20, 10, 0], [20, 10, h]], [[20, 0, 0], [20, 10, h], [20, 0, h]]], [15, 5, 0.5]));
    const cap = (y: number): V[][] => [[[0, y, 0], [20, y, h], [20, y, 10]], [[0, y, 0], [20, y, 10], [0, y, 10]]];
    const glass = mesh(outward([...strips((x) => t * x), ...boxFaces([0, 0, 0], [20, 10, 10]).slice(2, 4), ...boxFaces([0, 0, 0], [20, 10, 10]).slice(6, 8), ...boxFaces([0, 0, 0], [20, 10, 10]).slice(10, 12), ...cap(0), ...cap(10)], [10, 5, 6]));
    // Alone, the paint's tip is a knife edge.
    expect((await assessPrintability(paint)).minWall).toBe(0);
    const seam = await assessPieces([{ name: "paint", mesh: paint }, { name: "glass", mesh: glass }]);
    expect(seam.minWall).toBeGreaterThan(PRINT_WALL.advice);
    expect(seam.diagnostics.some((d) => d.code === "knife-edge")).toBe(false);
    // Faces parallel are a wall whatever lies against them: the lid prints alone.
    const lidded = await assessPieces([{ name: "jar", mesh: box([0, 0, 0], [20, 20, 20]) }, { name: "lid", mesh: box([0, 0, 20], [20, 20, 20.4]) }]);
    expect(lidded.minWall).toBeCloseTo(0.4, 3);
  });

  it("a shallow underside is an overhang, a steep one is not, and neither is a base", async () => {
    // Underside 30° from horizontal: normal 60° below, an overhang.
    const shallow = await assessPrintability(wedge(30));
    expect(shallow.overhangArea).toBeCloseTo(10 * 10 / Math.cos(Math.PI / 6), 3);
    expect(shallow.base).toBeNull();
    expect(shallow.diagnostics.some((d) => d.code === "no-base" && d.category === "printing")).toBe(true);
    // Underside 60° from horizontal: normal 30° below, printable.
    const steep = await assessPrintability(wedge(60));
    expect(steep.overhangArea).toBe(0);
    expect(steep.base).toBeNull();
  });

  it("solids touching along an edge are repairable, not a hole: no 'not watertight', no thin-wall scare", async () => {
    // Two closed cubes sharing one edge, as a mesh made of two touching solids has them.
    const p = await assessPrintability(mesh([...boxFaces([0, 0, 0], [10, 10, 10]), ...boxFaces([10, 10, 0], [20, 20, 10])]));
    expect(p.manifold).toBe(false);
    expect(p.openEdges).toBe(0);
    expect(p.nonManifoldEdges).toBeGreaterThan(0);
    expect(p.diagnostics.some((d) => d.code === "open-surface")).toBe(false);
    expect(p.diagnostics.find((d) => d.code === "touching-edges")?.message).toMatch(/non-manifold edges? at \(10, 10, 5\), 0×0×10 mm: two of its walls only just meet along an edge there, which slicers repair; overlapping them slightly, or parting them, removes (it|them)$/);
  });

  it("a wall at the exact threshold (0.8 mm, 0.4 mm, 0.2 mm) is not flagged despite float32 quantization", async () => {
    // 3.2f - 2.4f = 0.79999995 in float32; previously reported "thinnest wall is about 0.8 mm; under 0.8 mm prints poorly".
    const exactAdvice = await assessPrintability(mesh(boxFaces([0, 0, 2.4], [20, 20, 3.2])));
    expect(exactAdvice.minWall).toBeCloseTo(0.8, 3);
    expect(exactAdvice.diagnostics.some((d) => d.code === "narrow-wall" || d.code === "thin-wall")).toBe(false);
    // 10.4f - 10.0f = 0.3999996 in float32: an exact 0.4 mm fin prints.
    const exactLine = await assessPrintability(mesh(boxFaces([10.0, 0, 0], [10.4, 20, 10])));
    expect(exactLine.diagnostics.some((d) => d.code === "thin-wall")).toBe(false);
    // 10.2f - 10.0f = 0.1999998 in float32: an exact 0.2 mm single-layer plate prints.
    const exactLayer = await assessPrintability(mesh(boxFaces([0, 0, 10.0], [20, 20, 10.2])));
    expect(exactLayer.diagnostics.some((d) => d.code === "thin-wall")).toBe(false);
  });

  it("a 0.6 mm flush one_piece inlay backed by its host body is not a narrow wall, while sub-layer inlays and separate thin lids still warn", async () => {
    const body = { ...box([0, 0, 0], [40, 40, 2.6]), name: "chip" };
    const inlay = { ...box([5, 5, 2.6], [35, 35, 3.2]), name: "chip" };
    // Fused into the same one_piece body (hosts: [-1, 0]): 0.6 mm (3 layers) is standard multi-color inlay depth, not a freestanding thin wall.
    const fused = (await cadJob("measureBuild", [body, inlay], "k", { hosts: [-1, 0] })).printability!;
    expect(fused.diagnostics.some((d) => d.code === "narrow-wall" || d.code === "thin-wall")).toBe(false);
    // Separate piece (hosts: [-1, -1]): a 0.6 mm lid resting on a base still warns.
    const separate = (await cadJob("measureBuild", [body, inlay], "k", { hosts: [-1, -1] })).printability!;
    expect(separate.diagnostics.some((d) => d.code === "narrow-wall")).toBe(true);
    // Sub-layer (0.15 mm) flush inlay inside one_piece still fails thin-wall because a slicer drops it.
    const tooShallow = { ...box([5, 5, 2.6], [35, 35, 2.75]), name: "chip" };
    const shallow = (await cadJob("measureBuild", [body, tooShallow], "k", { hosts: [-1, 0] })).printability!;
    expect(shallow.diagnostics.some((d) => d.code === "thin-wall")).toBe(true);
  });

  it("a pocket cut wider than the inlay printed into it is said, how wide and whose, and not one that fits, a groove, a part in no pocket or a piece of its own", async () => {
    /** A plate with a 10 mm square pocket 1 mm deep in it, `gap` wider all round, in one piece with a badge that stands `off` its floor: what is said of the gap between the two. */
    const gapped = async (gap: number, { color = "#e0262b", hosts = [-1, 0], off = 0 } = {}) => {
      const [a, b] = [-5 - gap, 5 + gap];
      const walls = [boxFaces([-20, -20, 2], [a, 20, 3]), boxFaces([b, -20, 2], [20, 20, 3]), boxFaces([a, -20, 2], [b, a, 3]), boxFaces([a, b, 2], [b, 20, 3])];
      const plate = { ...mesh([...boxFaces([-20, -20, 0], [20, 20, 2]), ...walls.flat()], "#ffffff"), name: "tag" };
      const badge = { ...box([-5, -5, 2 + off], [5, 5, 3 + off], color), name: "tag" };
      const { printability } = await cadJob("measureBuild", [plate, badge], "k", { hosts, labels: [null, "badge"] });
      return printability!.diagnostics.filter((d) => d.code === "inlay-gap");
    };
    expect(await gapped(0.1)).toEqual([
      expect.objectContaining({
        category: "printing",
        severity: "info",
        about: "tag",
        at: [0, 0, 2.5],
        measurements: { gap: 0.1 },
        message: expect.stringMatching(/^the pocket of its inlay \(badge\) leaves a 0\.1 mm gap round it at \(0, 0, 2\.5\) — .*: cut the pocket with the inlay itself$/),
      }),
    ]);
    expect(await Promise.all([gapped(0), gapped(0.5), gapped(0.1, { color: "#ffffff" }), gapped(0.1, { off: 0.2 }), gapped(0.1, { hosts: [-1, -1] })])).toEqual([[], [], [], [], []]);
  });

  it("an empty build reports no printability, but that it is empty", async () => {
    const report = await cadJob("measureBuild", [{ tris: new Float32Array(), count: 0, colors: [] }], "k");
    expect(report.printability).toBeUndefined();
    expect(report.diagnostics.map((d) => d.code)).toEqual(["empty-geometry"]);
  });
});

describe("a closed hollow", () => {
  it("is one body: the cavity's inner surface is part of it, not a second body", async () => {
    // A 20 mm cube with a 10 mm cube void, the void's faces wound inward.
    const outer = boxFaces([0, 0, 0], [20, 20, 20]);
    const inner = boxFaces([5, 5, 5], [15, 15, 15]).map((f) => [f[0], f[2], f[1]]);
    const m = await cadJob("measureBuild", [mesh([...outer, ...inner])], "k");
    expect(m.solidCount).toBe(1);
    expect(m.volume).toBeCloseTo(8000 - 1000, 3);
    expect(m.bodyVolumes!.map(Math.round)).toEqual([7000]);
  });
});

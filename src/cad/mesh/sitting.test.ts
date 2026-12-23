import { describe, expect, it } from "vitest";
import { concatMeshes } from "./triangles.testing";
import type { Vec3 } from "../shapes";
import { box, mesh } from "./mesh.testing";
import { cadJob } from "../jobs.testing";

/** A ball's triangles about `c`, `seg` around and half as many from pole to pole, a vertex on its equator facing +x; wound inward where `inward`. */
function ball(c: Vec3, r: number, seg: number, inward = false): Vec3[][] {
  const at = (i: number, j: number): Vec3 => {
    const lat = Math.PI * (j / (seg / 2) - 0.5), lon = (2 * Math.PI * i) / seg;
    return [c[0] + r * Math.cos(lat) * Math.cos(lon), c[1] + r * Math.cos(lat) * Math.sin(lon), c[2] + r * Math.sin(lat)];
  };
  const faces: Vec3[][] = [];
  for (let j = 0; j < seg / 2; j++)
    for (let i = 0; i < seg; i++) {
      const [a, b, d, e] = [at(i, j), at(i + 1, j), at(i + 1, j + 1), at(i, j + 1)];
      if (j > 0) faces.push([a, b, d]);
      if (j < seg / 2 - 1) faces.push([a, d, e]);
    }
  return inward ? faces.map(([a, b, d]) => [a, d, b]) : faces;
}

describe("how an assembly's solids sit with each other", () => {
  it("finds two touching, two a fit apart, one inside another, one sunk into another and a far pair that sat together at the defaults, and a ball in a socket cut each by itself touching", async () => {
    const named = (name: string, m: ReturnType<typeof box>) => ({ ...m, name });
    const solids = [
      named("body", box([0, 0, 0], [40, 30, 20])),
      named("lid", box([0, 0, 20], [40, 30, 23])),
      named("pin", box([18, 13, 23.3], [22, 17, 30])),
      // Wholly inside the body, their surfaces apart: no triangles cross.
      named("core", box([10, 10, 5], [20, 20, 15])),
      // 4 mm off the body's side, further than a fit: listed only as it touched the body at the defaults.
      named("ball", mesh(ball([-9, 15, 10], 5, 64))),
      named("peg", box([5, 5, 21.5], [9, 9, 26])),
      // A ball in a socket that fits it, each cut into triangles by itself, which cross along the face they share.
      named("knob", mesh(ball([100, 0, 0], 10, 64))),
      named("socket", concatMeshes([mesh(ball([100, 0, 0], 12, 48)), mesh(ball([100, 0, 0], 10, 48, true))])),
    ];
    // Measure this setting relative to the defaults via native `measureSetting`.
    const defaults = { names: ["body", "ball"], volumes: [24000, 520], places: [[0.5, 0.5, 0.5], [0, 0.5, 0.5]] as Vec3[], pairs: [{ a: 0, b: 1, sits: "touches" as const, shared: 0, gap: 0 }] };
    const { sitting } = await cadJob("measureSetting", solids, "a setting", defaults);
    if (!sitting) throw new Error("no sitting");
    const said = Object.fromEntries(sitting.pairs.map((p) => [`${sitting.names[p.a]}–${sitting.names[p.b]}`, [p.sits, Math.round(p.shared), Math.round(p.gap * 100) / 100]]));
    expect(said).toEqual({
      "body–lid": ["touches", 0, 0],
      "body–core": ["shares", 1000, 0],
      "body–ball": ["apart", 0, 4],
      "lid–pin": ["near", 0, 0.3],
      "lid–peg": ["shares", 24, 0],
      "knob–socket": ["touches", 0, 0],
    });
  });

  it("holds a piece a setting puts in between two, or takes out from between them, to the chain they make, and says a piece left off it, left on nothing or run into another", async () => {
    // Modules in a row, each docked 0.15 mm off the next, and layers stacked, each on the one below.
    const piece = (name: string, x0: number, x1: number, z0 = 0, z1 = 10) => ({ ...box([x0, 0, z0], [x1, 10, z1]), name });
    const moved = async (defaults: ReturnType<typeof piece>[], setting: ReturnType<typeof piece>[]) => {
      const { sitting } = await cadJob("measureSetting", defaults, "the defaults");
      const { otherwise } = await cadJob("measureSetting", setting, "a setting", sitting);
      return otherwise!.pieces.map(({ piece, with: w }) => `${piece}: ${w.map((x) => `${x.other} ${x.now.sits}${x.through ? ` held by ${x.through}` : ""}${x.added ? ` added ${x.added}` : ""}`).join(", ")}`);
    };
    const row = [piece("bay 2", 0, 10), piece("end cap", 10.15, 20)];
    // A bay put in between them, docked to both, the end cap moved on past it.
    expect(await moved(row, [piece("bay 2", 0, 10), piece("bay 3", 10.15, 20), piece("end cap", 20.3, 30)])).toEqual([]);
    // Put in, and the end cap moved on further than the bay reaches: left off the row.
    expect(await moved(row, [piece("bay 2", 0, 10), piece("bay 3", 10.15, 20), piece("end cap", 25, 35)])).toEqual(["bay 2: end cap apart"]);
    // Put in 2 mm into bay 2, the end cap docked to it: the bay run into bay 2, once.
    expect(await moved(row, [piece("bay 2", 0, 10), piece("bay 3", 8, 18), piece("end cap", 18.15, 28)])).toEqual(["bay 2: bay 3 shares added bay 3"]);

    const stack = [piece("bread", 0, 10, 0, 10), piece("pickle", 0, 10, 10, 12), piece("cheese", 0, 10, 12, 13)];
    // The middle layer taken out, the one above come down onto the one below.
    expect(await moved(stack, [piece("bread", 0, 10, 0, 10), piece("cheese", 0, 10, 10, 11)])).toEqual([]);
    // Taken out, and the one above sunk into the one below.
    expect(await moved(stack, [piece("bread", 0, 10, 0, 10), piece("cheese", 0, 10, 9, 10)])).toEqual(["cheese: bread shares"]);
    // Taken out, and the one above, the bun on it, left where they were: on nothing.
    const bun = [piece("bread", 0, 10, 0, 10), piece("pickle", 0, 10, 10, 12), piece("cheese", 0, 10, 12, 14), piece("bun", 0, 10, 14, 24)];
    expect(await moved(bun, [piece("bread", 0, 10, 0, 10), piece("cheese", 0, 10, 12, 14), piece("bun", 0, 10, 14, 24)])).toEqual(["cheese: bread apart held by pickle"]);

    // A spacer taken out from between two bins that stay on their base, and a bought part 3 mm off them: none left on nothing.
    const bins = [piece("base", 0, 30, -2, 0), piece("bin", 0, 10), piece("spacer", 10, 12), piece("bin", 12, 22), piece("knob", 33, 38)];
    expect(await moved(bins, bins.filter((p) => p.name !== "spacer"))).toEqual([]);
  });

  it("tells pieces of a kind apart by their places where a setting lists them in another order, and still says the one that is off", async () => {
    type Leg = [x: number, y: number, pad?: { x?: number; r?: number }];
    // A top on feet, a pad under each: the feet in one order, and the pads in another.
    const table = (feet: Leg[], pads: number[], named: (kind: string, i: number) => string, top = 100) => [
      { ...box([-top / 2, -top / 2, 40], [top / 2, top / 2, 46]), name: "top" },
      ...feet.map(([x, y], i) => ({ ...box([x - 6, y - 6, 2], [x + 6, y + 6, 40]), name: named("foot", i) })),
      ...pads.map((k, i) => {
        const [x, y, { x: off = 0, r = 8 } = {}] = feet[k];
        return { ...box([x - r + off, y - r, 0], [x + r + off, y + r, 2]), name: named("pad", i) };
      }),
    ];
    const square: Leg[] = [[35, 35], [-35, 35], [-35, -35], [35, -35]];
    const moved = async (defaults: ReturnType<typeof table>, setting: ReturnType<typeof table>) => {
      const { sitting } = await cadJob("measureSetting", defaults, "the defaults");
      const { otherwise } = await cadJob("measureSetting", setting, "a setting", sitting);
      return otherwise!.pieces.map(({ piece, with: w }) => [piece, ...w.map((x) => `${x.other} ${x.was?.sits ?? "apart"} → ${x.now.sits}`)]);
    };
    for (const named of [(kind: string, i: number) => `${kind}_${i + 1}`, (kind: string) => kind]) {
      const name = (kind: string, i: number) => (named(kind, 0) === named(kind, 1) ? `${kind} ${i + 1}` : named(kind, i));
      // Another order, on a smaller top and on one twice as wide.
      expect(await moved(table(square, [0, 1, 2, 3], named), table([[-30, -30], [30, -30], [30, 30], [-30, 30]], [2, 3, 0, 1], named, 90))).toEqual([]);
      expect(await moved(table(square, [0, 1, 2, 3], named), table(square.map(([x, y]) => [2 * x, 2 * y]), [3, 0, 1, 2], named, 200))).toEqual([]);
      // And the pad listed first, under the fourth foot, 30 mm off it.
      const off: Leg[] = [...square.slice(0, 3), [35, -35, { x: 30 }]];
      expect(await moved(table(square, [0, 1, 2, 3], named), table(off, [3, 0, 1, 2], named))).toEqual([[name("pad", 0), `${name("foot", 3)} touches → apart`]]);
      // Pads of two sizes, a small one listed for a large: each under its own foot still.
      const sized: Leg[] = [[35, 35, { r: 8 }], [-35, 35, { r: 8 }], [-35, -35, { r: 12 }], [35, -35, { r: 12 }]];
      expect(await moved(table(sized, [0, 1, 2, 3], named), table(sized, [2, 1, 0, 3], named))).toEqual([]);
    }
  });

  it("says of two that share more or less than at the defaults the smaller of them at each, its name numbered where several have it", async () => {
    const solids = [
      { ...box([0, 0, 0], [10, 10, 2]), name: "plate" },
      { ...box([3, 3, 0], [7, 7, 20]), name: "stem" },
      { ...box([100, 0, 0], [110, 10, 2]), name: "stem" },
    ];
    // The plate was 8 mm thick, larger than the stem through it, and is now 2 mm, smaller.
    const defaults = { names: ["plate", "stem", "stem"], volumes: [800, 320, 200], places: [[0.05, 0.5, 0.2], [0.05, 0.5, 0.5], [0.95, 0.5, 0.1]] as Vec3[], pairs: [{ a: 0, b: 1, sits: "shares" as const, shared: 128, gap: 0 }] };
    const { otherwise } = await cadJob("measureSetting", solids, "a setting", defaults);
    expect(otherwise?.pieces).toEqual([
      {
        piece: "plate",
        with: [
          {
            other: "stem 1",
            was: { sits: "shares", shared: 128, gap: 0, of: { piece: "stem 1", volume: 320 } },
            now: { sits: "shares", shared: 32, gap: 0, of: { piece: "plate", volume: 200 } },
          },
        ],
      },
    ]);
  });

  it("has pieces a size makes larger all together sit as they did, their gaps grown with them, and says one whose gap grew past that or that grew by itself", async () => {
    /** A body, a button `gap` beside it and a foot under both, `by` times as large; the button's own size times `own`. */
    const at = (by: number, gap = 0.94, own = 1) =>
      [box([0, 0, 2], [40, 30, 20]), box([40 + gap, 5, 5], [40 + gap + 10 * own, 25, 15]), box([0, 0, 0], [60, 30, 2])].map((m, i) => ({ ...m, tris: m.tris.map((v) => v * by), name: ["body", "button", "foot"][i]! }));
    const { sitting } = await cadJob("measureSetting", at(1), "the defaults");
    const otherwise = async (...setting: Parameters<typeof at>) => (await cadJob("measureSetting", at(...setting), "a setting", sitting)).otherwise!.pieces.map(({ piece, with: w }) => [piece, ...w.map((x) => `${x.other} ${x.now.sits} ${x.now.gap}`)]);
    expect(await otherwise(1.2)).toEqual([]);
    expect(await otherwise(0.8)).toEqual([]);
    expect(await otherwise(1.2, 1.3)).toEqual([["button", "body apart 1.56"]]);
    expect(await otherwise(1.2, 0.94, 1.5)).toEqual([["button", "body apart 1.128"]]);
  });

  it("reports curved close-clearance cylinders at ~0.307 mm as near rather than touches, even with degenerate seam slivers", async () => {
    /** A closed cylinder about (cx, cy), z in [0, h], optionally with a float32-collinear sliver triangle along its curved seam. */
    const cylinder = (cx: number, cy: number, r: number, h: number, seg: number, withSliver = false): Vec3[][] => {
      const faces: Vec3[][] = [];
      const ring = (z: number, i: number): Vec3 => [cx + r * Math.cos((2 * Math.PI * i) / seg), cy + r * Math.sin((2 * Math.PI * i) / seg), z];
      const bot: Vec3 = [cx, cy, 0], top: Vec3 = [cx, cy, h];
      for (let i = 0; i < seg; i++) {
        const a = ring(0, i), b = ring(0, i + 1), c = ring(h, i + 1), d = ring(h, i);
        faces.push([a, b, c], [a, c, d], [bot, b, a], [top, d, c]);
      }
      // Collinear zero-area sliver triangle as float32 quantization along a herringbone/helical seam can produce.
      if (withSliver) faces.push([[cx + r, cy, 0], [cx + r, cy, h / 2], [cx + r, cy, h]]);
      return faces;
    };
    const gap = 0.307;
    const solids = [
      { ...mesh(cylinder(0, 0, 10, 12, 72, true)), name: "gear_a" },
      { ...mesh(cylinder(20 + gap, 0, 10, 12, 72, true)), name: "gear_b" },
    ];
    const { sitting } = await cadJob("measureSetting", solids, "gears");
    if (!sitting) throw new Error("no sitting");
    expect(sitting.pairs).toHaveLength(1);
    expect(sitting.pairs[0].sits).toBe("near");
    expect(sitting.pairs[0].gap).toBeCloseTo(gap, 2);

    // Collinear zero-area sliver crossing a separated face's plane (whose oblique edges do not
    // separate the sliver along edge directions alone): previously triggered zero-normal BVH
    // coplanar() false "touches" (gap 0) before Tri::set classified collinear triples as segments.
    const sliverBox = concatMeshes([
      box([0, -5, 0], [10, 5, 12]),
      mesh([[[10, 0, 0], [10, 0, 6], [10, 0, 12]]]),
    ]);
    const p0: Vec3 = [10 + gap, -5, 6], p1: Vec3 = [10 + gap, 5, 6], p2: Vec3 = [20, 0, 6];
    const q0: Vec3 = [10 + gap, -5, 12], q1: Vec3 = [10 + gap, 5, 12], q2: Vec3 = [20, 0, 12];
    const prism = mesh([
      [p0, p2, p1], [q0, q1, q2],
      [p0, p1, q1], [p0, q1, q0],
      [p1, p2, q2], [p1, q2, q1],
      [p2, p0, q0], [p2, q0, q2],
    ]);
    const cross = await cadJob("measureSetting", [{ ...sliverBox, name: "sliver_box" }, { ...prism, name: "prism" }], "collinear-plane-cross");
    expect(cross.sitting?.pairs).toHaveLength(1);
    expect(cross.sitting?.pairs[0].sits).toBe("near");
    expect(cross.sitting?.pairs[0].gap).toBeCloseTo(gap, 2);
  });

  it("groups one_piece solids into one piece so varying insert counts and internal insert gaps never false-fail, while catching detached inserts", async () => {
    const named = (name: string, m: ReturnType<typeof box>) => ({ ...m, name });
    // Two chips, each a one_piece compound of a body + variable rim spots + two center inlays spaced `inlayGap` apart.
    const make = (spots: number, inlayGap: number, detach = 0) => {
      const solids: ReturnType<typeof named>[] = [];
      const hosts: number[] = [];
      for (const [label, cx] of [["chip A", 0], ["chip B", 45]] as const) {
        const host = solids.length;
        solids.push(named(label, box([cx, 0, 0], [cx + 40, 40, 3])));
        hosts.push(-1);
        for (let i = 0; i < spots; i++) {
          solids.push(named(label, box([cx + 2 + i * 6, 37, 0], [cx + 5 + i * 6, 40, 3])));
          hosts.push(host);
        }
        solids.push(named(label, box([cx + 10, 15, 2.4 + detach], [cx + 15, 25, 3 + detach])));
        hosts.push(host);
        solids.push(named(label, box([cx + 15 + inlayGap, 15, 2.4], [cx + 20 + inlayGap, 25, 3])));
        hosts.push(host);
      }
      return { solids, hosts };
    };
    const base = make(3, 0.9);
    const { sitting } = await cadJob("measureSetting", base.solids, "defaults", null, { hosts: base.hosts });
    expect(sitting?.names).toEqual(["chip A", "chip B"]);

    // Changing insert count (3 -> 2) and scaling internal insert gap (0.9 -> 1.2 mm) keeps both chips intact with zero sitting faults.
    const varied = make(2, 1.2);
    const clean = await cadJob("measureSetting", varied.solids, "spots = 2", sitting, { hosts: varied.hosts });
    expect(clean.otherwise?.pieces).toEqual([]);
    expect(clean.otherwise?.detached).toBeUndefined();

    // Detaching an insert (z = 2.4 + 3 = 5.4 vs body top z = 3 -> 2.4 mm gap) off its one_piece body is caught in `detached`, by its own label, or its color where it has none.
    const floated = make(3, 0.9, 3);
    const labels = floated.solids.map((_, i) => (i === 4 ? "eye" : null));
    const bad = await cadJob("measureSetting", floated.solids.map((s) => ({ ...s, colors: s.colors.map(() => "#c62828") })), "detached = 3", sitting, { hosts: floated.hosts, labels });
    expect(bad.otherwise?.detached).toEqual([
      { piece: "chip A", was: 1, parts: 2, loose: [{ label: "eye", at: [12.5, 20, 5.7], gap: 2.4 }] },
      { piece: "chip B", was: 1, parts: 2, loose: [{ color: "#c62828", at: [57.5, 20, 5.7], gap: 2.4 }] },
    ]);
  });
});

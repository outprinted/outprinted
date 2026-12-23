import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { getSession, mutateCode } from "../../document/session";
import { madeAs, run } from "../../engine/build/box";
import { written } from "../../engine/build/held";
import { cannotRender } from "../../engine/build/runner";
import { installed } from "../../testing/restart";
import { handleApi } from "../../routes/api/router";
import { block, py } from "../build123d/programs.testing";
import { printJobs, type SlicerRun } from "./jobs";
import { cannotSlice } from "./slice";
import { sliceAt, type Slicing } from "./sliced";
import { featuresOf, lowestWithin, movesFrom, movesTo, type PlateToolpaths, readToolpaths } from "../../ui/cad/print/toolpaths";

await installed();

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "cad-toolpaths-test-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** What print's half reads of a slicer's folder whose plate 1 is `gcode`, as a slice's run is read once the slicer is done (slice.ts runSlicer). */
async function readPlate(gcode: string): Promise<SlicerRun> {
  const dir = mkdtempSync(join(scratch, "run-"));
  mkdirSync(join(dir, "out"));
  writeFileSync(join(dir, "out", "plate_1.gcode"), gcode);
  writeFileSync(join(dir, "out", "result.json"), JSON.stringify({ return_code: 0, sliced_plates: [{ id: 1 }] }));
  const jobs = [printJobs.after("slicerRun", written("out"), written("log"))] as const;
  const ran = await run({ kind: "slice", now: true, bin: "/bin/sh", args: ["-c", "true"], env: { PATH: "/usr/bin:/bin" }, run: dir, outputs: [], timeout: 20_000, maxOutput: 1 << 20, maxWritten: 1 << 20, after: { jobs: [...jobs] } });
  const [read] = madeAs<typeof jobs>(ran.made!);
  return read.result!;
}

/** The plate's toolpaths, read as the page reads the route's bytes. */
function toolpathsOf(run: SlicerRun): PlateToolpaths {
  const paths = run.plates[1].toolpaths;
  if ("refused" in paths) throw new Error(paths.refused);
  expect(paths.bytes).toBeInstanceOf(Uint8Array);
  const bytes = paths.bytes.slice();
  return readToolpaths(bytes.buffer);
}

/** Each point of a plate, in mm, with how it is drawn. */
const pointsOf = (p: PlateToolpaths) => Array.from({ length: p.points }, (_, i) => ({ x: p.origin[0] + p.at[4 * i] * p.scale, y: p.origin[1] + p.at[4 * i + 1] * p.scale, z: p.origin[2] + p.at[4 * i + 2] * p.scale, style: p.at[4 * i + 3] }));

/**
 * A plate's G-code as OrcaSlicer writes one for a Bambu printer, cut down:
 * its settings, the printer's own start with a purge line, then three
 * layers — the last marked as PrusaSlicer marks them — each with moves of
 * its features, a wipe, a flush at the purge chute, a change of filament
 * and an arc.
 */
const GCODE = `; HEADER_BLOCK_START
; total estimated time: 1m 2s
; HEADER_BLOCK_END
; CONFIG_BLOCK_START
; printable_area = 0x0,256x0,256x256,0x256
; filament_colour = #FF0000;#00FF00
; CONFIG_BLOCK_END
; FEATURE: Custom
G90
M83
G1 X-48 Y0 Z0.3 F3000
G1 X-20 E8 F900
; CHANGE_LAYER
; Z_HEIGHT: 0.2
; LAYER_HEIGHT: 0.2
G1 Z.2
G1 X10 Y10 F42000
; FEATURE: Outer wall
; LINE_WIDTH: 0.42
G1 X20 Y10 E.5
G1 X20 Y20 E.5 ; a comment after a move
; WIPE_START
G1 X19 Y20 E-.4
; WIPE_END
G1 X30 Y10 F42000
; FEATURE: Sparse infill
; LINE_WIDTH: 0.45
G1 X40 Y10 E.5
; FLUSH_START
G1 X-48.2 Y0 E5
; FLUSH_END
M620 S1A
T1
M621 S1A
; CHANGE_LAYER
; Z_HEIGHT: 0.4
; LAYER_HEIGHT: 0.2
G1 Z.4
G1 X10 Y10 F42000
; FEATURE: Outer wall
; LINE_WIDTH: 0.42
G3 X10 Y10 I5 J0 E3
;LAYER_CHANGE
;Z:0.6
;HEIGHT:0.2
;TYPE:Top surface
;WIDTH:0.4
G1 X20 Y20 Z.6 E1
`;

describe.skipIf(cannotRender())("a plate's toolpaths, read from its G-code", () => {
  it("are its layers as the slicer marks them, each move laying plastic down with its feature, width, height and filament, and where the nozzle went without laying any a run's start", async () => {
    const run = await readPlate(GCODE);
    // The time and the grams are read as ever.
    expect(run.plates[1]).toMatchObject({ seconds: 62, toolpaths: { layers: 3 } });
    const p = toolpathsOf(run);
    expect({ layers: p.layers, points: p.points }).toEqual({ layers: 3, points: (run.plates[1].toolpaths as { points: number }).points });
    expect([...p.top].map((z) => +z.toFixed(2))).toEqual([0.2, 0.4, 0.6]);
    expect([...p.height].map((h) => +h.toFixed(2))).toEqual([0.2, 0.2, 0.2]);
    // The features drawn, named as moves lay them down: the printer's own start, its "Custom", draws none.
    expect(p.roles).toEqual(["Outer wall", "Sparse infill", "Top surface"]);
    expect(p.styles).toEqual([
      [1, 0, 0.42, 0.2],
      [2, 0, 0.45, 0.2],
      [1, 1, 0.42, 0.2],
      [3, 1, 0.4, 0.2],
    ]);
    expect(p.bed).toEqual([
      [0, 0],
      [256, 0],
      [256, 256],
      [0, 256],
    ]);
    expect(p.colors).toEqual(["#FF0000", "#00FF00"]);

    const points = pointsOf(p);
    const near = (a: { x: number; y: number }, x: number, y: number) => Math.hypot(a.x - x, a.y - y) < 0.01;
    // The first layer: a run of the outer wall from where the travel left the nozzle, the wipe laying nothing, then the infill's run; the purge and the flush are not drawn.
    const first = points.slice(p.first[0], p.first[1]);
    expect(first.map((q) => q.style)).toEqual([0, 1, 1, 0, 2]);
    expect([near(first[0], 10, 10), near(first[1], 20, 10), near(first[2], 20, 20), near(first[3], 30, 10), near(first[4], 40, 10)]).toEqual([true, true, true, true, true]);
    expect(points.every((q) => q.x >= 0)).toBe(true);
    // The second, on the second filament: the arc's full turn round (15, 10), cut into lines no further than 0.02 mm from it.
    const arc = points.slice(p.first[1], p.first[2]);
    expect(arc[0].style).toBe(0);
    expect(arc.slice(1).every((q) => q.style === 3)).toBe(true);
    expect(arc.length).toBeGreaterThan(20);
    for (const q of arc) expect(Math.abs(Math.hypot(q.x - 15, q.y - 10) - 5)).toBeLessThan(0.02);
    expect(near(arc.at(-1)!, 10, 10)).toBe(true);
    // The third goes on from where the arc ended, rising as it goes, without a travel.
    const third = points.slice(p.first[2]);
    expect(third.map((q) => q.style)).toEqual([4]);
    expect(third[0].z).toBeCloseTo(0.6, 2);

    // The slider at the first layer draws its four moves, from the travel into it; at the last, every move.
    expect([movesFrom(p, 0), movesTo(p, 0), movesTo(p, 2)]).toEqual([0, 4, p.points - 1]);
    expect(movesFrom(p, 1)).toBe(4);
    // Where a frame may draw only so many moves, the layers under the slider's go as far down as they fit; its own whatever it has.
    expect([lowestWithin(p, 2, p.points), lowestWithin(p, 2, movesTo(p, 2) - movesFrom(p, 1)), lowestWithin(p, 2, movesTo(p, 2) - movesFrom(p, 1) - 1), lowestWithin(p, 2, 0)]).toEqual([0, 1, 2, 2]);
    expect(featuresOf(p)).toEqual([
      { name: "Outer wall", color: "#ff7d38" },
      { name: "Sparse infill", color: "#b03029" },
      { name: "Top surface", color: "#f04040" },
    ]);
  });

  it("are none for a G-code that marks no layer, said", async () => {
    const run = await readPlate("G90\nM83\nG1 X10 Y10\nG1 X20 Y10 E1\n");
    expect(run.plates[1].toolpaths).toEqual({ refused: "its G-code marks no layer" });
  });

  it("parses trailing non-Bambu config at EOF and accounts for M82 absolute extrusion and G92 resets", async () => {
    const nonBambuM82 = `; total estimated time: 10m 0s
; filament used [mm] = 1000.00
; filament used [g] = 3.00
G90
M82
T0
;LAYER_CHANGE
;Z:0.2
;HEIGHT:0.2
;TYPE:Outer wall
;WIDTH:0.42
G1 X10 Y10 Z0.2 F6000
G1 X30 Y10 E100.0
; FLUSH_START
G1 X30 Y10 E110.0
G1 X30 Y10 E125.0
; FLUSH_END
G92 E0
;TYPE:Prime tower
G1 X50 Y50 E10.0
G1 X60 Y50 E30.0
G1 X60 Y60 E29.0
; printable_area = 0x0,220x0,220x220,0x220
;filament_colour = #112233;#445566
`;
    const run = await readPlate(nonBambuM82);
    // Flush delta is (110-100) + (125-110) = 25 mm -> 0.075 g; prime tower after G92 E0 is 10 + 20 = 30 mm (retraction to 29 ignored) -> 0.09 g.
    expect(run.plates[1].flushed).toBeCloseTo(0.075, 5);
    expect(run.plates[1].tower).toBeCloseTo(0.09, 5);
    const p = toolpathsOf(run);
    expect(p.bed).toEqual([
      [0, 0],
      [220, 0],
      [220, 220],
      [0, 220],
    ]);
    expect(p.colors).toEqual(["#112233", "#445566"]);
  });

  it("counts what the printer flushes itself by the lengths its G-code says between its marks, not what it feeds back before them", async () => {
    const run = await readPlate(`; filament used [mm] = 1000.00, 1000.00
; filament used [g] = 3.00, 6.00
M83
T0
; CHANGE_LAYER
T1
;VG1 E4 F623
;VG1 E4 F311
; VFLUSH_START

;VG1 E41.5 F623
;VG1 E8.5 F623

SYNC T5

; VFLUSH_END
;VG1 E2 F200
`);
    // 50 mm, of the filament it changes to.
    expect(run.plates[1]).toMatchObject({ swaps: 1, tower: 0 });
    expect(run.plates[1].flushed).toBeCloseTo(0.3, 5);
  });
});

/**
 * A plate in two filaments that ask 8 and 4 s of a layer, as a Bambu printer's is written: its start picks filament `tool`,
 * and each 0.2 mm layer lays `mm` at 10 mm/s in the object `of`, `with` what else the layer holds before it.
 */
const layered = (layers: Array<{ mm: number; of?: string; with?: string }>, { tool = 0, slows = "1,1" } = {}) => `; CONFIG_BLOCK_START
; filament_colour = #FF0000;#00FF00
; slow_down_for_layer_cooling = ${slows}
; slow_down_layer_time = 8,4
; CONFIG_BLOCK_END
G90
M83
    T${tool}
${layers.map(({ mm, of = "pin", with: first = "" }, i) => `; CHANGE_LAYER
; Z_HEIGHT: ${((i + 1) / 5).toFixed(1)}
; LAYER_HEIGHT: 0.2
${first}
; printing object ${of} id:0 copy 0
; FEATURE: Outer wall
G1 X0 Y0 Z${((i + 1) / 5).toFixed(1)} F60000
G1 X${mm} Y0 E1 F600
; stop printing object ${of} id:0 copy 0`).join("\n")}
G1 Z200 F600
`;

describe.skipIf(cannotRender())("where a plate goes up faster than its filament sets", () => {
  const slow = Array.from({ length: 5 }, () => ({ mm: 100 }));
  const quick = (n: number, more: { of?: string; with?: string } = {}) => Array.from({ length: n }, () => ({ mm: 5, ...more }));
  /** The stretches read of a plate, their numbers to 0.1. */
  const hurriedIn = async (gcode: string) => (await readPlate(gcode)).plates[1].hurried.map((h) => ({ ...h, from: +h.from.toFixed(1), to: +h.to.toFixed(1), seconds: +h.seconds.toFixed(1) }));

  it("is each stretch of layers printed in under a fifth of the time asked for, 1.5 mm or more of them, with the objects in it", async () => {
    expect(await hurriedIn(layered([...slow, ...quick(8)]))).toEqual([{ from: 1, to: 2.6, seconds: 0.5, asked: 8, tool: 0, pieces: ["pin"] }]);
    expect(await hurriedIn(layered([...slow, ...quick(4), ...quick(4, { of: "peg 2" })]))).toEqual([{ from: 1, to: 2.6, seconds: 0.5, asked: 8, tool: 0, pieces: ["pin", "peg 2"] }]);
    // 1.7 s a layer is over a fifth of 8; seven layers are a tip's height; and a filament that does not ask is not answered for.
    expect(await hurriedIn(layered([...slow, ...Array.from({ length: 8 }, () => ({ mm: 17 }))]))).toEqual([]);
    expect(await hurriedIn(layered([...slow, ...quick(7)]))).toEqual([]);
    expect(await hurriedIn(layered([...slow, ...quick(8)], { slows: "0,0" }))).toEqual([]);
  });

  it("counts what the printer does between two layers, a change of filament as long enough, and not what it does only on a condition", async () => {
    const away = "G1 X0 Y50 F600";
    expect(await hurriedIn(layered([...slow, ...quick(8, { with: away })]))).toEqual([]);
    expect(await hurriedIn(layered([...slow, ...quick(8, { with: `M622 J1\n${away}\nM623` })]))).toMatchObject([{ from: 1, to: 2.6, seconds: 0.5 }]);
    const swapped = layered([...slow, ...quick(8), ...quick(1, { with: "T1" }), ...quick(8)]);
    expect(await hurriedIn(swapped)).toMatchObject([{ from: 1, to: 2.6, asked: 8, tool: 0 }, { from: 2.8, to: 4.4, asked: 4, tool: 1 }]);
  });

  it("is of the filament the printer's start picks, which the preview draws it in", async () => {
    const run = await readPlate(layered([...slow, ...quick(8)], { tool: 1 }));
    expect(run.plates[1]).toMatchObject({ swaps: 0, hurried: [{ asked: 4, tool: 1 }] });
    expect(toolpathsOf(run).styles.map(([, tool]) => tool)).toEqual([1]);
  });
});

/** Invoke `/api/session/$id/*` through the API router (`src/routes/api/router.ts`). */
const asked = (id: string, path: string, body?: object) => handleApi(new Request(`http://app.test/api/session/${id}/${path}`, body && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));

describe.skipIf(cannotRender() || cannotSlice())("the route of a plate's toolpaths", () => {
  it("sends the build on screen's plate as sliced, and says why where there is none", async () => {
    const s = await getSession(`toolpaths-route-${Date.now()}`);
    await mutateCode(s, () => py(`show(${block(12, 12, 4)})`), "block");
    const error = async (r: Response) => [r.status, ((await r.json()) as { error: string }).error];
    const unsliced = [404, "no plate of the print on screen is sliced so"];
    expect(await error(await asked(s.id, "print/layers?slice=none"))).toEqual(unsliced);
    // Sliced as the Print tab's Slice asks, which names the slice it gets.
    const { slicing } = (await (await asked(s.id, "print/slice", { plate: 1 })).json()) as { slicing: Slicing };
    const { key } = sliceAt(slicing, 0)!;
    const r = await asked(s.id, `print/layers?slice=${key}`);
    expect([r.status, r.headers.get("content-type"), r.headers.get("cache-control")]).toEqual([200, "application/octet-stream", "private, max-age=86400"]);
    const p = readToolpaths(await r.arrayBuffer());
    // 4 mm in 0.2 mm layers, the block's walls among what they lay.
    expect(p.layers).toBe(20);
    expect(p.top[p.layers - 1]).toBeCloseTo(4, 2);
    expect(p.roles).toContain("Outer wall");
    // Of what is on screen alone: the part built on, its slice is the version's before.
    await mutateCode(s, () => py(`show(${block(12, 12, 5)})`), "taller");
    expect(await error(await asked(s.id, `print/layers?slice=${key}`))).toEqual(unsliced);
  }, 60_000);
});

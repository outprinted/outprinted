import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { cannotRender } from "../../engine/build/runner";
import { sweepProgram } from "./sweep";
import { installed } from "../../testing/restart";

await installed();

/**
 * The sweep against real parts: two programs a model wrote, kept as they
 * came out of a benchmark run and written again in the app's language, and
 * one of the app's examples.
 *
 * The fixtures elsewhere in sweep.test.ts are small on purpose — each one
 * isolates a single rule — and that is exactly why they missed the fault
 * worth catching: a small parameter on a hundred-millimeter part moves the
 * volume by parts in a million, where on a twelve-millimeter fixture it
 * moves it by percent. A rounding parameter of a phone stand was reported
 * as wired to nothing until the comparison became exact. A real part is a
 * different test from a small one, so these live here.
 */
const read = (name: string) => readFileSync(new URL(`../../engine/fixtures/${name}.py`, import.meta.url), "utf8");
const example = (id: string) => readFileSync(new URL(`../build123d/examples/${id}.py`, import.meta.url), "utf8");
const swept = (code: string, opts: Parameters<typeof sweepProgram>[1]) => sweepProgram(code, opts);

describe.skipIf(cannotRender())("sweep, against real parts", () => {
  it("passes a pill box's five parameters, its fraction of a millimeter of clearance included, and leaves its advanced wall", async () => {
    // An explicit render budget, not a time one: a time budget turns machine
    // speed into a number of parameters swept, so on a cold or loaded box
    // this test would truncate and fail. 5 parameters is 11 renders; 40
    // leaves room for the narrowing.
    const r = await swept(example("pillbox"), { budget: 40, refine: 2 });
    expect(r.baseline.ok, r.baseline.error).toBe(true);
    expect(r.swept.map((s) => s.name)).toEqual(["columns", "rows", "cell", "height", "clearance"]);
    expect(r.skipped).toContainEqual({ name: "wall", why: "advanced" });
    expect(r.skipped.map((s) => s.why)).not.toContain("no budget left");
    // The lid's clearance moves a few cubic millimeters of a box of tens of thousands: real geometry, far under any tolerance worth having.
    expect(r.swept.flatMap((s) => s.faults)).toEqual([]);
    // Named, the advanced wall is swept too, and builds at both ends.
    const wall = await swept(example("pillbox"), { only: ["wall"], refine: 2 });
    expect([wall.swept.map((s) => s.name), wall.swept.flatMap((s) => s.faults)]).toEqual([["wall"], []]);
  }, 180_000);

  it("catches a flange whose own assert refuses the bottom of its own slider", async () => {
    const r = await swept(read("pipe-flange"), { refine: 2, budget: 40 });
    expect(r.baseline.ok, r.baseline.error).toBe(true);
    // flange_od = 100  # [60:1:250] with assert bolt_circle_dia +
    // bolt_hole_dia < flange_od: 60 is a value its slider offers and its program refuses.
    const od = r.swept.find((s) => s.name === "flange_od")!;
    expect(od.annotated).toBe(true);
    expect(od.faults.map((f) => f.kind)).toContain("refused");
    // And it still says where the slider does work.
    expect(od.domain?.min).toBeGreaterThan(od.range.min);
  }, 180_000);

  it("finds the coaster's ring width written out below its own slider", async () => {
    // engine/fixtures/coaster-flawed.py: the one dead slider, and nothing else wrong with the sliders it has.
    const r = await swept(read("coaster-flawed"), { refine: 2, budget: 40 });
    expect(r.baseline.ok, r.baseline.error).toBe(true);
    expect(r.swept.flatMap((s) => s.faults.map((f) => `${s.name}: ${f.kind}`))).toEqual(["ring_width: dead"]);
  }, 120_000);
});

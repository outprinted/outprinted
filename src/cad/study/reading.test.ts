import { describe, expect, it } from "vitest";
import { amiss, explainAsked, figures, goodFor, holdsAt, holdsSaid, initialValue, valueAt, within, withUnit } from "./reading";
import type { DeclaredStudy, StudyValue } from "./types";

/**
 * A study read between the points it was worked out at: a value on the line
 * between two of them and none beside a gap, the crossing of a limit where
 * the formula has it and not at the sample next to it, and what several
 * limits come to together, which is the first of them to be passed.
 */

const at = Array.from({ length: 61 }, (_, i) => i / 5);
const of = (label: string, f: (x: number) => number | null, limit?: [side: "max" | "min", value: number]): StudyValue => ({ key: label, label, unit: "MPa", values: at.map(f), ...(limit ? { limit: { side: limit[0], value: limit[1], label: "Limit" } } : {}) });
const study = (...values: StudyValue[]): Pick<DeclaredStudy, "at" | "values" | "input"> => ({ at, values, input: { label: "Pressure", unit: "bar", start: 6 } });

describe("a value between two points", () => {
  it("lies on the line between them, and is each point's own at it", () => {
    expect(valueAt([0, 1, 2], [0, 10, 40], 1.5)).toBe(25);
    expect([0, 1, 2].map((x) => valueAt([0, 1, 2], [0, 10, 40], x))).toEqual([0, 10, 40]);
  });
  it("is none beside a gap or outside the input", () => {
    expect([0.5, 1, 1.5, -0.1, 2.1].map((x) => valueAt([0, 1, 2], [null, 10, 40], x))).toEqual([null, 10, 25, null, null]);
  });
});

describe("where a value keeps to its limit", () => {
  it("is over a most and under a least where it does not", () => {
    expect([amiss(of("stress", (x) => x, ["max", 5])), amiss(of("days", (x) => x, ["min", 5]))]).toEqual(["Over", "Under"]);
  });
  it("ends where the formula crosses it, between the samples", () => {
    const [span, ...rest] = goodFor(at, of("stress", (x) => 3.7 * x, ["max", 25]));
    expect(rest).toEqual([]);
    expect(span!.from).toBe(0);
    expect(span!.to).toBeCloseTo(25 / 3.7, 9);
  });
  it("is found within a hundredth of a curve's own crossing", () => {
    expect(goodFor(at, of("heat", (x) => 22 + 9 * x ** 0.8, ["max", 65]))[0]!.to).toBeCloseTo((43 / 9) ** 1.25, 2);
  });
  it("starts where a least is reached, and comes again after a dip", () => {
    const spans = goodFor(at, of("grip", (x) => Math.abs(x - 6), ["min", 2]));
    expect(spans.map((s) => [s.from, s.to].map((x) => Math.round(1000 * x) / 1000))).toEqual([[0, 4], [8, 12]]);
  });
  it("stops at a gap and goes on after it", () => {
    expect(goodFor([0, 1, 2, 3, 4], { values: [1, 1, null, 1, 1], limit: { side: "max", value: 2, label: "" } })).toEqual([{ from: 0, to: 1 }, { from: 3, to: 4 }]);
  });
  it("tolerates interpolation floating-point noise right at a limit without overshooting sample bounds", () => {
    const lim = { limit: { side: "min" as const, value: 16, label: "Days" } };
    expect(within(lim, 16 - 2e-15)).toBe(true);
    expect(within(lim, 15.999999)).toBe(false);
    const spans = goodFor([0, 1, 2], { values: [15, 16 - 5e-10, 17], ...lim });
    expect(spans).toEqual([{ from: 1, to: 2 }]);
  });
});

describe("what a study holds to", () => {
  const wall = of("Wall stress", (x) => 3 * x, ["max", 30]);
  const thread = of("Thread shear", (x) => 2 * x, ["max", 13]);
  it("is the first limit to be passed, not the first value's", () => {
    const s = study(wall, thread, of("Push", (x) => 40 * x));
    const h = holdsAt(s, 3);
    expect([h.now, h.by.to?.label]).toEqual([true, "Thread shear"]);
    expect(holdsSaid(s, h)).toEqual({ line: "Holds up to 6.5 bar", why: "Thread shear reaches its limit there" });
    expect(holdsAt(s, 9).now).toBe(false);
  });
  it("says a stretch, a least, the whole range and none at all", () => {
    const said = (...values: StudyValue[]) => holdsSaid(study(...values), holdsAt(study(...values), 6))?.line;
    expect(said(wall, of("Seal", (x) => x, ["min", 2]))).toBe("Holds from 2 bar to 10 bar");
    const s = study(wall, of("Seal", (x) => x, ["min", 2]));
    expect(holdsSaid(s, holdsAt(s, 6))!.why).toBe("Low end: Seal. High end: Wall stress");
    expect(said(of("Seal", (x) => x, ["min", 2]))).toBe("Holds from 2 bar");
    expect(said(of("Wall", (x) => x, ["max", 100]))).toBe("Holds all the way to 12 bar");
    expect(said(of("Wall", (x) => x + 200, ["max", 100]))).toBe("Past a limit all the way from 0 bar to 12 bar");
    expect(said(of("Push", (x) => x))).toBeUndefined();
  });
  it("blames no limit where a value only stops", () => {
    const till = study(of("Pull", (x) => (x > 5 ? null : x), ["max", 30]));
    expect(holdsSaid(till, holdsAt(till, 1))).toEqual({ line: "Holds up to 5 bar", why: "Pull has no value past that" });
    const since = study(of("Pull", (x) => (x < 5 ? null : x), ["max", 30]));
    expect(holdsSaid(since, holdsAt(since, 9))).toEqual({ line: "Holds from 5 bar", why: "Pull has no value before that" });
    const apart = study(of("Pull", (x) => (x > 5 ? null : x), ["max", 30]), of("Push", (x) => (x < 7 ? null : x), ["max", 30]));
    expect(holdsSaid(apart, holdsAt(apart, 1))!.line).toBe("Keeps to all its limits nowhere from 0 bar to 12 bar");
  });
  it("never promises more than it found: an end is rounded into the stretch", () => {
    const s = study(of("Wall", (x) => 3.7 * x, ["max", 25]));
    // 25 / 3.7 is 6.7567…
    expect(holdsSaid(s, holdsAt(s, 0))!.line).toBe("Holds up to 6.75 bar");
  });
  it("never prints inverted bounds when rounding crosses on a narrow passing stretch", () => {
    const narrow = study(of("Low", (x) => x, ["min", 4.512]), of("High", (x) => x, ["max", 4.518]));
    expect(holdsSaid(narrow, holdsAt(narrow, 4.515))!.line).toBe("Holds from 4.512 bar to 4.518 bar");
    const tie = study(of("Low", (x) => x, ["min", 4.512]), of("High", (x) => x, ["max", 4.528]));
    expect(holdsSaid(tie, holdsAt(tie, 4.52))!.line).toBe("Holds from 4.512 bar to 4.528 bar");
    const point = study(of("Low", (x) => x, ["min", 4.512]), of("High", (x) => x, ["max", 4.512]));
    expect(holdsSaid(point, holdsAt(point, 4.512))!.line).toBe("Holds at 4.512 bar");
    const tiny = study(of("Low", (x) => x, ["min", 4.5123451]), of("High", (x) => x, ["max", 4.5123452]));
    expect(holdsSaid(tiny, holdsAt(tiny, 4.51234515))!.line).toBe("Holds at 4.5123452 bar");
  });
  it("keeps one-sided bounds and collapsed points inside the passing interval", () => {
    const ranged = (lo: number, hi: number, unit: string, ...limits: Array<[side: "max" | "min", value: number]>): Pick<DeclaredStudy, "at" | "values" | "input"> => {
      const xs = Array.from({ length: 61 }, (_, i) => lo + ((hi - lo) * i) / 60);
      return {
        at: xs,
        input: { label: "Temp", unit, start: (lo + hi) / 2 },
        values: limits.map(([side, value], i) => ({ key: `v${i}`, label: `L${i}`, unit, values: xs, limit: { side, value, label: "Limit" } })),
      };
    };
    const highEnd = ranged(290, 310.4, "K", ["min", 310.1]);
    expect(holdsSaid(highEnd, holdsAt(highEnd, 310.2))!.line).toBe("Holds from 310.1 K");
    const highSliver = ranged(290, 310.4, "K", ["min", 310.3999]);
    expect(holdsSaid(highSliver, holdsAt(highSliver, 310.4))!.line).toBe("Holds at 310.4 K");

    const lowEnd = ranged(1234, 1300, "K", ["max", 1237]);
    expect(holdsSaid(lowEnd, holdsAt(lowEnd, 1235))!.line).toBe("Holds up to 1,237 K");
    const lowFrac = ranged(1234, 1300, "K", ["max", 1234.5]);
    expect(holdsSaid(lowFrac, holdsAt(lowFrac, 1234.2))!.line).toBe("Holds up to 1,234.5 K");
    const lowSliver = ranged(1234, 1300, "K", ["max", 1234.0001]);
    expect(holdsSaid(lowSliver, holdsAt(lowSliver, 1234))!.line).toBe("Holds at 1,234 K");

    const largeNarrow = ranged(123450, 123460, "mm", ["min", 123456.2], ["max", 123456.4]);
    expect(holdsSaid(largeNarrow, holdsAt(largeNarrow, 123456.3))!.line).toBe("Holds at 123,456.3 mm");
    expect(holdsAt(largeNarrow, 123456.3).now).toBe(true);
  });
});

it("says a number to three figures", () => {
  expect([228.04, 21.76, 0.003204, 12412, 8.4, 0, -3.456, 1000].map((n) => figures(n))).toEqual(["228", "21.8", "0.0032", "12,400", "8.4", "0", "-3.46", "1,000"]);
  expect([figures(6.7567, "down"), figures(6.7512, "up"), figures(8.4, "down")]).toEqual(["6.75", "6.76", "8.4"]);
});

it("asks for an explanation with the numbers on the screen, their limits and what is assumed", () => {
  const s = { id: "study_1", name: "Bottle", about: "", assumes: ["Even walls."], sources: [], ...study({ ...of("Wall stress", (x) => 3 * x, ["max", 30]), part: "cap", limit: { side: "max", value: 30, label: "PETG across its layers" } }) } satisfies DeclaredStudy;
  const said = explainAsked(s, 11);
  expect(said).toContain("With pressure at 11 bar:\n- Wall stress, of cap: 33 MPa (limit: at most 30 MPa, PETG across its layers, passed)\nHolds up to 10 bar. Wall stress reaches its limit there.");
  expect(said).toContain("It assumes: Even walls.");
});

it("joins tight units directly and renders safety-factor x as a multiplication sign", () => {
  expect([withUnit("21.8", "MPa"), withUnit("45", "°"), withUnit("33", "%"), withUnit("9.21", ":1"), withUnit("3.92", "x"), withUnit("1.79", "×"), withUnit("10", "")]).toEqual([
    "21.8 MPa",
    "45°",
    "33%",
    "9.21:1",
    "3.92×",
    "1.79×",
    "10",
  ]);
});

it("opens on a failing or governing metric instead of a non-limiting headline", () => {
  const mild = { ...of("Bending stress", (x) => x, ["max", 100]), headline: true as const };
  const slip = of("Clamp slip safety", (x) => 12 - x, ["min", 5]);
  // Non-limiting headline yields to the metric that actually limits the study.
  expect(initialValue(study(mild, slip))?.label).toBe("Clamp slip safety");
  // When the headline itself is a limiting metric, it stays selected.
  const headlineLimit = { ...of("Wall stress", (x) => 3 * x, ["max", 30]), headline: true as const };
  const seal = of("Seal", (x) => x, ["min", 2]);
  expect(initialValue(study(headlineLimit, seal))?.label).toBe("Wall stress");
  // When a metric is already failing at the starting input, it takes priority.
  const failingStart = of("Overtemp", (x) => x + 50, ["max", 40]);
  expect(initialValue(study(headlineLimit, failingStart))?.label).toBe("Overtemp");
  // Without any limits, the headline (or first value) opens.
  expect(initialValue(study({ ...of("Foot", (x) => x), headline: true }, of("Rim", (x) => 2 * x)))?.label).toBe("Foot");
});

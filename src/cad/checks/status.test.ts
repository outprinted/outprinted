import { describe, expect, it } from "vitest";
import type { Fault, ParamSweep, SweepReport } from "./sweepJudge";
import { sweepChecks } from "./sweepReport";

const param = (name: string, sampled: number[], domain: [number, number] | null, faults: Fault[] = []): ParamSweep => ({
  name,
  group: "",
  line: 1,
  range: { min: domain?.[0] ?? 0, max: domain?.[1] ?? 100 },
  annotated: true,
  slider: true,
  samples: sampled.map((value) => ({ value: { kind: "number", value }, literal: `${name} = ${value}`, ok: true, faults: [], ms: 1 })),
  faults,
  domain: domain ? { min: domain[0], max: domain[1] } : null,
});

describe("sweep wording", () => {
  const sweep: SweepReport = {
    baseline: { value: { kind: "string", value: "default" }, literal: "the defaults", ok: true, faults: [], ms: 1 },
    renders: 5,
    ms: 10,
    budgetMs: 4000,
    panel: [],
    still: [],
    swept: [param("length", [20, 200], [20, 200]), param("width", [0, 80], [0, 80])],
    skipped: [{ name: "color", why: "color" }],
  };

  it("says sampled checks passed, and what was not rendered", () => {
    const [head, ...rest] = sweepChecks(sweep);
    expect(head.title).toBe("Sampled checks passed: 2 parameters");
    expect(head.detail).toMatch(/Values in between and combinations of parameters were not rendered/);
    expect(head.detail).toMatch(/length: 20, 200; width: 0, 80/);
    expect(JSON.stringify([head, ...rest])).not.toMatch(/safe|guarantee/i);
    expect(rest).toEqual([]);
  });

  it("lists parameters the budget ran out on as unchecked, not fine", () => {
    const items = sweepChecks({ ...sweep, skipped: [{ name: "depth", why: "no budget left" }] });
    expect(items.find((i) => i.id === "sweep:budget")?.title).toBe("1 parameter not sampled: time budget ran out");
    // Nor passes one it reached at one end only as set to both.
    const short = sweepChecks({ ...sweep, swept: [sweep.swept[0], param("width", [0], [0, 40])], skipped: [{ name: "width", why: "partly checked, no budget left" }] });
    expect(short[0]).toMatchObject({ title: "Sampled checks passed: 1 parameter, and width at one end only", detail: expect.stringMatching(/^Each parameter was set to the ends of its range \(width to one end only, the time running out\), one at a time/) });
  });

  it("says a sweep that had nothing to sample sampled nothing, so it does not read as one not run", () => {
    expect(sweepChecks({ ...sweep, swept: [] })).toEqual([{ id: "sweep", level: "ok", title: "No parameter to sample", detail: "Left alone: color (color)." }]);
  });

  it("links a fault to its parameter, and marks a verdict for an older program", () => {
    const items = sweepChecks({ ...sweep, swept: [param("hole", [2, 30], [2, 12], [{ kind: "broke", message: "hole = 30: the render failed" }])] }, true);
    const fault = items.find((i) => i.param === "hole")!;
    expect(fault.level).toBe("info");
    expect(fault).toMatchObject({ title: "hole = 30: the render failed", detail: "(for an earlier version of the program)." });
    expect(items.find((i) => i.id === "sweep")!.title).toMatch(/earlier version/);
  });
});

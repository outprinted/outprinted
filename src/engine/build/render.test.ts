import { describe, expect, it, vi } from "vitest";
import * as box from "./box";
import { buildPart } from "../../cad/kind.testing";
import { py } from "../../cad/build123d/programs.testing";

/**
 * A build whose run the box could not read (render.ts renderProject): the
 * box's job on what the run wrote ran past its time, its heap, or threw.
 * Whoever asked — the agent's step, an MCP tool, the panel — gets a failed
 * build that says why, where it once got the job's error thrown at it,
 * which ended the agent's whole turn as the provider's fault.
 */
describe("a build whose run the box could not read", () => {
  it("is a failed build that says why, not an error thrown at whoever asked", async () => {
    const real = box.run;
    vi.spyOn(box, "run").mockImplementation(async (job) => {
      const done = await real(job);
      return { ...done, ...(done.made ? { made: done.made.map(() => ({ error: "a job ran past 120 s and was stopped" })) } : {}) };
    });
    // A program nothing has kept a run of, so it runs in the box.
    const { report, build } = await buildPart({ code: py(`show(Box(${Math.random() + 1}, 1, 1))`) });
    expect(report.ok).toBe(false);
    // Follow-up engine jobs on what the run wrote say so in their own words.
    expect(report.error).toBe("What the program made could not be read: a job ran past 120 s and was stopped. A part this heavy needs fewer or simpler shapes.");
    expect(build).toBeUndefined();
  }, 60_000);
});

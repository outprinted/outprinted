import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, it } from "vitest";
import { runMain } from "./exact.testing";
import { madeSaid } from "./poses";
import { locatePython } from "./run";

/**
 * The steps a program says itself (build123d/making.py), run as a build runs
 * it: each with its parts by their solids, and one written wrong refused at
 * the line that says it. Where build123d's Python runtime is not installed
 * nothing is run.
 */
const DIR = mkdtempSync(join(tmpdir(), "app-making-"));
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

/** A plate and its peg, then what is said of them: its first line is the program's seventh. */
const run = (said: string) =>
  runMain(mkdtempSync(join(DIR, "run-")), `from build123d import *
from ocp_vscode import show
plate = Box(20, 20, 5)
plate.label = "plate"
peg = Pos(0, 0, 5) * Cylinder(4, 5)
peg.label = "peg"
${said}
show(plate, peg)
`, join(DIR, "cache"));

describe.skipIf(!locatePython()).concurrent("build_step in a build123d program", () => {
  it("says a step with its parts, its tool and its directions as numbers", async ({ expect }) => {
    const { stderr } = await run(`build_step("Glue the peg on", peg, note="Hold it.", tool="glue", look=Vector(0, -1, 0), up=(0, 0, 1))`);
    expect(madeSaid(stderr).kept!.made!.making!.steps).toEqual([{ title: "Glue the peg on", solids: [1], note: "Hold it.", tool: "glue", look: [0, -1, 0], up: [0, 0, 1] }]);
  });

  it.for([
    ["a tool that is none", `build_step("Fit it", peg, tool="spanner")`, /tool='spanner': say one of 'hex-key', /],
    ["a direction in the flat", `build_step("Fit it", peg, look=(0, 1))`, /look=\(0, 1\): it is a direction out of the part, three numbers/],
    ["a direction in words", `build_step("Fit it", peg, up="top")`, /up='top': it is a direction/],
    ["a direction to nowhere", `build_step("Fit it", peg, up=(0, 0, 0))`, /up=\(0, 0, 0\): it is a direction/],
    ["a part for a title", `build_step(peg)`, /is given its title first/],
    ["no parts", `build_step("Fit it")`, /names no parts/],
    ["a part not shown", `build_step("Fit it", Box(1, 1, 1))`, /'Fit it'\) names parts that are not in what the program shows/],
  ] as Array<[string, string, RegExp]>)("refuses %s at its line", async ([, said, message], { expect }) => {
    const stderr = await run(said).then((r) => r.stderr, (e: { stderr: string }) => e.stderr);
    const told = JSON.parse(stderr.split("\n").find((l) => l.startsWith("ERROR: "))?.slice(7) ?? "{}") as { message?: string; line?: number };
    expect(told.message).toMatch(message);
    expect(told.message).toMatch(/^build_step/);
    expect(told.line).toBe(7);
  });
});

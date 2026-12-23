import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import * as box from "../../engine/build/box";
import type { Doc } from "../../commands/commands";
import { allCommands } from "../../commands/table";
import { join } from "node:path";
import { driver, registerDriver } from "../../document/driver";
import { actingFor, getSession, markIntended, mutateCode, startChecks, viewOf } from "../../document/session";
import { completionUnmet, describeUnmet, runChecks } from "../../engine/checks/verify";
import { block, py } from "../build123d/programs.testing";
import { told } from "../report";

/**
 * The checks as the completion gate asks them: each in the table's order.
 */

// An assembly whose second piece sits in the first at rest and turns there, with a slider wired to nothing.
const PROGRAM = py(
  `a = ${block(20, 20, 10)}
a.label = "a"
b = Pos(5, 5, 5) * ${block(10)}
b.label = "b"
show(a, b)

def exploded():
    b.location = Pos(0, 0, 20) * b.location

def turn(angle):  # [0:360]
    b.location = Pos(5, 5, 0) * Rot(0, 0, angle) * Pos(-5, -5, 0) * b.location`,
  "size = 10  # [5:1:20]",
);

/** Which checks the gate's sentences come from, in its order. */
const from = (unmet: string[]) => unmet.map((u) => u.split(":")[0]).filter((name) => ["assembly", "parametric", "motion"].includes(name));

describe("the completion gate", () => {
  it("says the checks' faults in the table's order, the overlap of the pieces at rest first", async () => {
    const s = await getSession(`checks-gate-${Date.now()}`);
    await mutateCode(s, () => PROGRAM, "write program");
    const on = (await completionUnmet(s, new Set(), {})).unmet;
    expect(from(on)).toEqual(["assembly", "parametric", "motion"]);
    expect(on.find((u) => u.startsWith("assembly:"))).toMatch(/^assembly: a and b share 500 mm³ around \(.*\) — give the pieces clearance(?: \(or mark intentional interference with press_fit = True\))?$/);
  }, 300_000);

  it("holds nobody to a fault the person marked intended, which the status bar counts not, until it moves", async () => {
    const s = await getSession(`checks-intended-${Date.now()}`);
    // A slider wired to nothing.
    const program = (slider: string) => py(`show(${block(20)})`, `${slider} = 10  # [5:1:20]`);
    await mutateCode(s, () => program("size"), "write program");
    await startChecks(s);
    const before = await viewOf(s);
    const dead = before.checks.find((i) => i.param === "size" && i.level === "warn")!;
    // As the person marks it from the status bar's item: out of its count and Fix, and off the gate.
    await markIntended(s, { ...dead.fault!, said: dead.title, at: 1 });
    const view = await viewOf(s);
    expect([view.problems, view.checks.filter((i) => i.intended).map((i) => i.id)]).toEqual([before.problems - 1, [dead.id]]);
    expect((await completionUnmet(s, new Set(), {})).unmet).toEqual([]);
    // The slider renamed: a dead slider of another name, which the gate says again.
    await mutateCode(s, () => program("depth"), "write program");
    expect(from((await completionUnmet(s, new Set(), {})).unmet)).toEqual(["parametric"]);
  }, 300_000);

  it("hands the status bar a motion's fault it holds the agent to, in the words Move calls the motion, counted until the person marks it intended", async () => {
    const s = await getSession(`checks-motion-bar-${Date.now()}`);
    // A lid 0.5 mm over its base that a motion sinks 2 mm: into the base from halfway down.
    await mutateCode(
      s,
      () => py(`base = ${block(30, 20, 10)}\nbase.label = "base"\nlid = Pos(0, 0, 10.5) * ${block(30, 20, 2)}\nlid.label = "lid"\nshow(base, lid)\n\ndef lid_sink(depth):  # [0:2] Lid sink (mm)\n    lid.location = Pos(0, 0, -depth) * lid.location`),
      "write program",
    );
    const motionItems = async () => (await viewOf(s)).checks.filter((i) => i.id.startsWith("motion:"));
    expect(await motionItems()).toEqual([]);
    expect(from((await completionUnmet(s, new Set(), {})).unmet)).toContain("motion");
    const [item] = await motionItems();
    expect(item).toMatchObject({ level: "warn", title: expect.stringMatching(/^Lid sink: parts pass through each other at \d+ of 25 positions$/), detail: expect.stringContaining("lid_sink = 2") });
    const counted = (await viewOf(s)).problems;
    await markIntended(s, { ...item.fault!, said: item.title, at: 1 });
    expect((await viewOf(s)).problems).toBe(counted - 1);
  }, 300_000);

  it("holds to a range end too thin to print by default and skips it when printing is ruled out", async () => {
    const s = await getSession(`checks-thin-${Date.now()}`);
    // A plate standing on its edge, 0.3 mm thick at the end of its range: thinner than a printer makes sideways.
    await mutateCode(s, () => py(`show(${block(40, "thickness", 30)})`, "thickness = 2  # [0.3:0.1:3]"), "write program");
    const thin = /^parametric: thickness: thickness = 0\.3: a wall down to 0\.30 mm, thinner than a printer makes/;
    expect((await completionUnmet(s, new Set(["!printing"]), {})).unmet.filter((u) => u.startsWith("parametric"))).toEqual([]);
    expect((await completionUnmet(s, new Set(), {})).unmet).toContainEqual(expect.stringMatching(thin));
    expect((await completionUnmet(s, new Set(["printing"]), {})).unmet).toContainEqual(expect.stringMatching(thin));
  }, 300_000);
});

describe("a printed piece against the bought parts drawn where they go", () => {
  // A bracket 5 mm into a case the person has, which no print can make room for once it is printed.
  const inCase = (more = "", also: string[] = []) =>
    py(`case = ${block(60, 40, 20)}
case.label = "case"
case.bought = "after"
case.have = True
bracket = Pos(55, 0, 2) * ${block(10, 40, 16)}
bracket.label = "bracket"
${more}show(${["case", "bracket", ...also].join(", ")})`);

  it.each([
    ["of one piece", inCase()],
    ["among others", inCase(`foot = Pos(80, 0, 0) * ${block(10)}\nfoot.label = "foot"\n`, ["foot"])],
  ])("holds a turn to a printed piece %s inside a bought part, naming both, as the build report says it", async (_, program) => {
    const s = await getSession(`checks-bought-${randomUUID()}`);
    await mutateCode(s, () => program, "write program");
    const said = /bracket and case share 3200 mm³ around \(57\.5, 20, 10\)/;
    expect((await completionUnmet(s, new Set(), {})).unmet.filter((u) => u.startsWith("assembly:"))).toEqual([expect.stringMatching(new RegExp(`^assembly: ${said.source} — give the pieces clearance`))]);
    expect((await told(s, s.report!, null)).faults?.items.map((d) => d.message)).toEqual([expect.stringMatching(new RegExp(`^pieces inside each other as the program stands: ${said.source}.*; a bought part that bites in by design, a screw that cuts its own thread, is marked press_fit = True$`))]);
  }, 300_000);

  it("lets a bought part marked press_fit share what it shares, and weighs no two bought parts against each other", async () => {
    const s = await getSession(`checks-bought-pressed-${Date.now()}`);
    // The case pressed onto the bracket by design, and a screw in its nut, both bought, clear of what prints.
    const parts = `case.press_fit = True
nut = Pos(100, 0, 0) * ${block(10, 10, 5)}
nut.label = "nut"
nut.bought = "after"
screw = Pos(102, 2, 0) * ${block(6, 6, 20)}
screw.label = "screw"
screw.bought = "after"
`;
    await mutateCode(s, () => inCase(parts, ["nut", "screw"]), "write program");
    expect((await runChecks(s, new Set(["assembly"])))[0]).toMatchObject({ state: "passed", diagnostics: [] });
    expect((await told(s, s.report!, null)).faults).toBeUndefined();
  }, 300_000);
});

describe("the checks by name", () => {
  let n = 0;
  const session = async (code: string) => {
    const s = await getSession(`checks-named-${Date.now()}-${n++}`);
    await mutateCode(s, () => code, "write program");
    return s;
  };
  const run = (s: Awaited<ReturnType<typeof session>>, ...names: string[]) => runChecks(s, new Set(names));
  const unmet = async (s: Awaited<ReturnType<typeof session>>, ...names: string[]) => describeUnmet(await run(s, ...names));

  it("parametric names a slider the geometry ignores", async () => {
    const s = await session(py(`show(${block(10)})`, "size = 10  # [5:1:20]"));
    expect((await unmet(s, "parametric")).some((f) => f.startsWith("parametric: size"))).toBe(true);
    expect((await run(s, "parametric"))[0]).toMatchObject({ check: "parametric", state: "failed" });
  });

  it("records gate parametric sweep duration via countSweep", async () => {
    const s = await session(py(`show(${block("size")})`, `size = 10  # [5:1:20]\n# ${randomUUID()}`));
    const recorded: Array<{ work: string; sweepMs?: number }> = [];
    const baseDriver = driver();
    registerDriver({
      ...baseDriver,
      counted(doc, work, stats) {
        if (stats.sweepMs !== undefined) recorded.push({ work, sweepMs: stats.sweepMs });
        baseDriver.counted(doc, work, stats);
      },
    });
    try {
      await actingFor(s.id, "turn-gate-sweep", () => completionUnmet(s, new Set(), {}));
    } finally {
      registerDriver(baseDriver);
    }
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ work: "turn-gate-sweep", sweepMs: expect.any(Number) });
    expect(recorded[0].sweepMs!).toBeGreaterThanOrEqual(0);
  }, 120_000);

  it("check_params sends no model to fix a line where nothing failed and a value was not rendered, but to check again", async () => {
    const mark = randomUUID();
    const s = await session(`${py(`show(${block("size")})`, "size = 10  # [5:1:20]")}# ${mark}\n`);
    const real = box.run;
    let renders = 0;
    // The box ends the first value's render, as one under load runs past its time: the defaults are the build on screen.
    const jobs = vi.spyOn(box, "run").mockImplementation((job) => (job.kind === "render" && readFileSync(join(job.run, "main.py"), "utf8").includes(mark) && renders++ === 0 ? Promise.resolve({ end: "timeout" as const, code: null, stdout: "", stderr: "", ms: 120_000 }) : real(job)));
    const doc: Doc = { id: () => s.id, current: async () => s, link: (path) => `http://app.test${path}`, bring: async () => ({ error: "nothing is fetched here" }), asked: new Set() };
    try {
      const said = await allCommands().check_params.run(doc, {});
      expect([said.lines.join("\n"), said.next]).toEqual([expect.stringMatching(/no problems in what was rendered\.\nNot checked, the build server not having rendered it/), expect.stringMatching(/^nothing to repair: the check was cut short, and nothing it rendered is at fault\. check_params again carries on from there/)]);
    } finally {
      jobs.mockRestore();
    }
  }, 120_000);

  it("motion names parts that pass through each other, and does not apply to a program that does not move", async () => {
    const moving = await session(
      py(`still = ${block(10)}\nstill.label = "still"\narm = Pos(8, 0, 0) * Box(6, 6, 6)\narm.label = "arm"\nshow(still, arm)\n\ndef swing(angle):  # [0:360]\n    arm.location = Rot(0, 0, angle) * arm.location`),
    );
    expect((await unmet(moving, "motion")).some((f) => f.startsWith("motion:"))).toBe(true);
    const still = await session(py(`show(${block(10)})`));
    expect((await run(still, "motion"))[0]).toMatchObject({ state: "not-run" });
    expect(await unmet(still, "motion")).toEqual([]);
  }, 300_000);
});

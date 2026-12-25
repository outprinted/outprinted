import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ASKED_SWEEP_MS, sweepOf, sweepProgram, sweepState } from "./sweep";
import { candidates, identical, type Sample } from "./sweepJudge";
import { describeSweep } from "./sweepReport";
import { ahead, aheadSignal } from "../../engine/build/ahead";
import { parametric, startSweep, sweepChecking } from "./parameters";
import { rendersAtOnce } from "../../engine/build/box";
import { cannotRender } from "../../engine/build/runner";
import * as box from "../../engine/build/box";
import { snapshotOf } from "../../engine/build/kept";
import { keepBeside, readBeside } from "../../engine/build/outputs";
import * as cadOps from "../ops";
import { endChecks } from "../../document/session";
import { installed } from "../../testing/restart";
import { block, broken, py, sized } from "../build123d/programs.testing";
import { readPython } from "../build123d/program";

await installed();

/** A document of `code` as a new process holds it: the program and nothing built in memory unless given. */
const docOf = (id: string, code: string, more: Record<string, unknown> = {}) => ({ id, code, history: [], report: null, ...more });

/** A spacer whose three dimensions drive the geometry, each with its range; `od` the diameter the rod is drawn at, `check` what runs first, `globals` more of the program's own. */
const spacer = ({ od = "[8:1:20]", bore = "[3:0.5:8]", drawn = "od", check = "", globals = "" } = {}) =>
  py(
    `${check}show(Pos(0, 0, len / 2) * Cylinder(${drawn} / 2, len) - Pos(0, 0, len / 2) * Cylinder(bore / 2, len + 2))`,
    `# Outside diameter\nod = 12  # ${od}\n# Bore\nbore = 6  # ${bore}\n# Length\nlen = 40  # [10:1:60]${globals ? `\n\n${globals}` : ""}`,
  );

/** A spacer whose three dimensions all drive the geometry and whose range ends all build. */
const sound = spacer();

/** The commonest fault a model produces: the parameter is declared and the number is written out below. */
const dead = spacer({ drawn: "12" });

/** A bore that runs past the outside diameter at the top of its own range. */
const unguarded = spacer({ bore: "[3:0.5:20]" });

/** The program's refusal of a bore that leaves too little wall. */
const WALL = 'assert bore <= od - 1.6, "bore must leave 0.8 mm of wall on each side"\n';

/**
 * The same program, refusing the combination in its own words — but still
 * offering 20 mm of bore on its own slider. The annotation and the assertion
 * contradict each other, which is its own fault.
 */
const guarded = spacer({ bore: "[3:0.5:20]", check: WALL });

/**
 * The honest version: the bore's range is one the program will actually
 * build, and the assertion is there for the combination a user can still
 * reach by moving the OTHER slider. Nothing the sweep drives it to trips it.
 */
const honest = spacer({ od: "[11:1:20]", check: WALL });

/** An assertion reached only through a range nobody wrote: inferRange guessed it. */
const unannotated = py(`${WALL}show(Pos(0, 0, 10) * Cylinder(od / 2, 20) - Pos(0, 0, 10) * Cylinder(bore / 2, 22))`, "od = 12\nbore = 6");

/** Ten blocks in a row, each its own slider: more parameters than a sweep's floor renders. */
const blocks = (comments = false) =>
  py(
    `show(${Array.from({ length: 10 }, (_, i) => `Pos(${i * 12}, 0, 0) * ${block(`b${i}`)}`).join(" + ")})`,
    Array.from({ length: 10 }, (_, i) => `${comments ? `# Block ${i}\n` : ""}b${i} = 5  # [2:1:9]`).join("\n"),
  );

/** A program no earlier run has built or swept, the projects of one test run sharing where outputs are kept; and whether a job of the box renders it, at any value: a sweep that rejected still renders its other values, into the test after it. */
function marked(code: string): { code: string; rendering: (job: box.Job) => boolean } {
  const mark = randomUUID();
  return { code: `${code}# ${mark}\n`, rendering: (job) => job.kind === "render" && readFileSync(join(job.run, "main.py"), "utf8").includes(mark) };
}
const unique = (code: string) => marked(code).code;

describe("what the parameter sweep takes", () => {
  it("leaves an advanced parameter unless the sweep names parameters or asks for the advanced too, and a print setting always", async () => {
    const { params } = await readPython('# [Cap]\nthread_gap = 0.2  # [0.1:0.05:0.4]\nthread_len = 8  # [4:1:12] advanced\n# [Print]\nmaterial = "PETG"\n');
    const of = (options?: Parameters<typeof candidates>[1]) => {
      const { sweep, skipped } = candidates(params, options);
      return [sweep.map((p) => p.name), skipped];
    };
    expect(of()).toEqual([["thread_gap"], [{ name: "thread_len", why: "advanced" }, { name: "material", why: "print setting" }]]);
    for (const options of [{ only: ["thread_len", "material"] }, { advanced: true as const }]) expect(of(options)).toEqual([["thread_gap", "thread_len"], [{ name: "material", why: "print setting" }]]);
  });
});

// Every case here renders; runner.test.ts is the one that reports a missing
// binary, so this skips rather than failing twenty times over.
describe.skipIf(cannotRender())("parameter sweep", () => {
  it("passes a part whose every parameter is live and whose range ends build", async () => {
    const r = await sweepProgram(sound);
    expect(r.baseline.ok, r.baseline.error).toBe(true);
    expect(r.swept.map((s) => s.name)).toEqual(["od", "bore", "len"]);
    expect(r.swept.flatMap((s) => s.faults)).toEqual([]);
    expect(describeSweep(r)).toMatch(/Nothing to fix/);
  }, 120_000);

  it("says a motion that moves no piece at any setting it builds, and none that moves one at a setting another leaves it out of", async () => {
    // A base and a post, and an arm built where `arm_on` is set, which `swing` turns, or turns a copy of.
    const arm = (swung: string) =>
      py(
        `base = ${block(20, 20, 4)}\nbase.label = "base"\npost = Pos(16, 16, 4) * ${block(4, 4, 8)}\npost.label = "post"\narm = Pos(0, 0, 4) * ${block(10, 4, 4)}\narm.label = "arm"\nif arm_on:\n    show(base, post, arm)\nelse:\n    show(base, post)\n\ndef swing(angle):  # [0:90]\n    ${swung}.location = Rot(0, 0, angle) * ${swung}.location`,
        "arm_on = False",
      );
    const hidden = await sweepProgram(arm("arm"));
    expect([hidden.baseline.ok, hidden.still, hidden.swept.flatMap((s) => s.faults)]).toEqual([true, [], []]);
    const copied = arm("copy").replace("def swing(angle):  # [0:90]\n", "def swing(angle):  # [0:90]\n    copy = arm.moved(Location())\n");
    const still = await sweepProgram(copied);
    const line = copied.split("\n").findIndex((l) => l.startsWith("def swing(")) + 1;
    expect(still.still).toEqual([{ name: "swing", line, message: "swing moves no piece at any setting of the 2 built: it moves pieces the build shows by setting their location, and none moves; it is not played" }]);
    expect(describeSweep(still)).toMatch(new RegExp(`^Swept 1 parameter in \\d+ renders; 1 problem:\n- swing moves no piece at any setting of the 2 built: [^\n]*\\(line ${line}\\)\n`));
  }, 120_000);

  it("catches a parameter that is wired to nothing", async () => {
    const r = await sweepProgram(dead);
    const od = r.swept.find((s) => s.name === "od")!;
    expect(od.faults.map((f) => f.kind)).toContain("dead");
    // The two that are live are not accused.
    expect(r.swept.filter((s) => s.name !== "od").flatMap((s) => s.faults)).toEqual([]);
    expect(describeSweep(r)).toMatch(/od is never used/);
  }, 120_000);

  it("says each fault once, with the line to fix, the group and the range — the panel's guess where the program writes none", async () => {
    const r = await sweepProgram(py(`show(${block(12)})`, "# [Size]\nw = 10"));
    const text = describeSweep(r);
    expect(text).toMatch(/- w is never used[^\n]*\(line 5, group Size, range guessed — the program writes none; the panel offers \[[\d.]+, [\d.]+\]\)/);
    expect(text.match(/w is never used/g)).toHaveLength(1);
  }, 120_000);

  it("tells a name never mentioned again from one the geometry does not depend on", async () => {
    // od is mentioned — in a function nothing calls — but the part is the same
    // at every value of it, which is the fault worth naming.
    const r = await sweepProgram(spacer({ drawn: "12", globals: "def unused_cap():\n    return Cylinder(od / 2, 2)" }));
    const od = r.swept.find((s) => s.name === "od")!;
    expect(od.faults[0].message).toMatch(/od changes nothing/);
  }, 120_000);

  it("catches a range whose end is not a part, and narrows it to what builds", async () => {
    const r = await sweepProgram(unguarded, { refine: 3 });
    const bore = r.swept.find((s) => s.name === "bore")!;
    expect(bore.faults.length).toBeGreaterThan(0);
    // 20 mm of bore through a 12 mm rod leaves nothing, or leaves shards.
    expect(bore.domain).not.toEqual(bore.range);
    if (bore.domain) expect(bore.domain.max).toBeLessThan(bore.range.max);
  }, 180_000);

  it("says it built the range's ends, not a value set past them, which it did not sample", async () => {
    const r = await sweepProgram(sized(150, "width", "[50:1:90]"));
    expect([r.swept[0].samples.map((s) => s.value), r.swept[0].domain]).toEqual([
      [
        { kind: "number", value: 50 },
        { kind: "number", value: 90 },
      ],
      { min: 50, max: 90 },
    ]);
  }, 120_000);

  it("narrows a whole number to a whole number, each it builds the program at", async () => {
    // Halfway from the default to 17 is 10.5, which the program, holding it whole, would build at 11.
    const r = await sweepProgram(py(`assert ribs <= 11, "no more than 11 ribs fit"\nshow(${block("ribs * 2")})`, "ribs: int = 4  # [2:1:17]"), { refine: 3 });
    const ribs = r.swept.find((s) => s.name === "ribs")!;
    expect(ribs.faults.map((f) => f.kind)).toEqual(["refused"]);
    expect(ribs.domain).toEqual({ min: 2, max: 11 });
  }, 120_000);

  it("narrows a range of ten-thousandths to a value it built, not to the end that it refuses", async () => {
    // Rounded to a thousandth, the last value that built, 0.00075, is the end the program refuses.
    const r = await sweepProgram(py(`assert gap <= 0.0008, "a gap of no more than 0.0008"\nshow(${block("10 + gap", 10, 10)})`, "gap = 0.0005  # [0.0001:0.0001:0.001]"), { refine: 3 });
    expect(r.swept[0].domain?.min).toBe(0.0001);
    expect(r.swept[0].domain?.max).toBeCloseTo(0.00075, 9);
  }, 120_000);

  it("counts an assert as the program working where nothing promised the value", async () => {
    // No annotation, so the ends come from inferRange: the program never
    // offered them and cannot be blamed for refusing one.
    const r = await sweepProgram(unannotated);
    const bore = r.swept.find((s) => s.name === "bore")!;
    expect(bore.annotated).toBe(false);
    expect(bore.samples.some((s) => s.refusal)).toBe(true);
    expect(r.swept.flatMap((s) => s.faults)).toEqual([]);
  }, 120_000);

  it("holds an assert against the program when it refuses a value its own range offers", async () => {
    const r = await sweepProgram(guarded, { refine: 3 });
    const bore = r.swept.find((s) => s.name === "bore")!;
    expect(bore.annotated).toBe(true);
    expect(bore.faults.map((f) => f.kind)).toContain("refused");
    // The program's own sentence, whole, and its line: not the line's code, nor the compiler's rendering of the expression.
    expect(bore.faults[0].message).toMatch(/^bore = [\d.]+: the program refuses what its range offers — bore must leave 0\.8 mm of wall on each side, at line \d+$/);
    // And it still says where the slider does work.
    expect(bore.domain?.max).toBeLessThan(bore.range.max);
  }, 180_000);

  it("lets an assert refuse what two ranges offer together, each end building alone, and holds a program that only breaks there", async () => {
    // Each end builds with the other at its default; the thinnest rod with the widest bore does not.
    const tied = (check: string) => spacer({ check });
    const said = await sweepProgram(tied('room = od - 1.5\nassert bore <= room, "bore must leave 0.75 mm of wall on each side"\n'));
    expect(said.swept.flatMap((s) => s.faults)).toEqual([]);
    // Tied by an assertion that lets the corner through, where the program breaks.
    const broke = await sweepProgram(tied('assert bore <= od, "bore must fit in the rod"\nroom = od - 1.5\n[0][int(bore > room)]\n'));
    expect(broke.swept.find((s) => s.name === "bore")!.faults).toEqual([]);
    expect(broke.swept.find((s) => s.name === "od")!.faults).toEqual([{ kind: "broke", message: expect.stringMatching(/^od = 8 with bore = 8: IndexError/) }]);
  }, 180_000);

  it("passes a program whose range is one it will actually build, assert and all", async () => {
    const r = await sweepProgram(honest);
    expect(r.swept.flatMap((s) => s.faults)).toEqual([]);
  }, 120_000);

  it("does not call a parameter dead when all it changes is the color", async () => {
    const painted = py(`cube = ${block(10)}\ncube.color = Color("red" if tone == 0 else "blue")\nshow(cube)`, "tone: int = 0  # [0:1:1]");
    const r = await sweepProgram(painted);
    expect(r.swept[0].faults).toEqual([]);
  }, 60_000);

  it("does not sweep a program again after a restart: the sweep is kept beside its output", async () => {
    // The document as a new process holds it: the program, and nothing in memory.
    const restarted = () => docOf("sweep-kept", `${sound}# kept\n`);
    const first = await sweepOf(restarted());
    expect(first.swept).toHaveLength(3);
    const renders = vi.spyOn(box, "run");
    expect(await sweepOf(restarted())).toEqual(first);
    expect(renders).not.toHaveBeenCalled();
    renders.mockRestore();
  }, 120_000);

  it("hands no ask a check made ahead that a box job failed: check_params and the button sweep again", async () => {
    // A program swept from its defaults.
    const bare = marked(sound);
    const swept = docOf("sweep-failing", bare.code);
    const real = box.run;
    let renders = 0;
    // Every render's measure fails in the box, as on a box whose engine keeps dying: its jobs, which read what the box holds of what the run wrote.
    const jobs = vi.spyOn(box, "run").mockImplementation(async (job) => {
      const done = await real(job);
      if (!bare.rendering(job)) return done;
      renders++;
      return done.made ? { ...done, made: done.made.map(() => ({ error: "the engine went away" })) } : done;
    });
    /** The check made ahead after a version (document/ahead.ts checkAhead), or the button's ask. */
    const check = (s: Parameters<typeof startSweep>[0], asked = false) => (asked ? startSweep(s, () => undefined) : ahead(new AbortController().signal, () => startSweep(s, () => undefined)));
    try {
      await check(swept);
      // It ended with what it found: none under way.
      expect(await sweepChecking(swept)).toBe(false);
      expect(sweepState(swept).verdict?.result.baseline.error).toBe("the engine went away");
      // check_params' ask sweeps again, and so does the button.
      const once = renders;
      await sweepOf(swept, { timeBudgetMs: ASKED_SWEEP_MS });
      expect(renders).toBeGreaterThan(once);
      const asked = renders;
      await check(swept, true);
      expect(renders).toBeGreaterThan(asked);
    } finally {
      jobs.mockRestore();
    }
  }, 120_000);

  it("hands an ask the sweep made ahead of it where it is whole; where its allowance cut it short, or it is not done, the ask sweeps on, every render it made read back", async () => {
    // The box's jobs of the sweeps made ahead here run as jobs someone waits on: when the engine's idle class gets the processor is the engine's to hold (engine.test.ts), and on a machine kept busy it gets almost none (on two processors three busy loops shared, each sweep made ahead here took half a minute, where it takes a fifth of a second alone). What this holds is what the sweep makes of the work made ahead.
    const outside = AsyncLocalStorage.snapshot();
    const real = box.run;
    let asked = 0;
    let hold: Promise<void> | undefined;
    const jobs = vi.spyOn(box, "run").mockImplementation(async (job) => {
      const signal = aheadSignal();
      if (!signal) return (asked++, real(job));
      await hold;
      // Its work ended meanwhile, it ends as such work does, nothing run.
      return signal.aborted ? real(job) : outside(() => real(job));
    });
    try {
      // Whole: the ask's answer, nothing rendered for it. Made with no time held to it, its two parameters within the renders any sweep is given, it is whole however long it took.
      const whole = docOf("ahead-whole", unique(sound));
      const made = await ahead(new AbortController().signal, () => sweepOf(whole));
      expect(made.skipped.some((p) => /budget/.test(p.why))).toBe(false);
      const before = asked;
      expect(await sweepOf(whole, { timeBudgetMs: 8000 })).toBe(made);
      expect(asked).toBe(before);
      // Cut short by its allowance, made ahead: no ask's answer, though the same allowance was asked.
      const cut = docOf("ahead-cut", unique(blocks()));
      const short = await ahead(new AbortController().signal, () => sweepOf(cut, { timeBudgetMs: 1 }));
      expect(short.skipped.some((p) => /budget/.test(p.why))).toBe(true);
      expect(await sweepOf(cut, { timeBudgetMs: 1 })).not.toBe(short);
      // Not done, its renders held: the ask neither waits for it nor takes it, and sweeps at once, whole as the first is.
      const running = docOf("ahead-running", unique(sound));
      let release!: () => void;
      hold = new Promise<void>((done) => (release = done));
      const stop = new AbortController();
      const late = ahead(stop.signal, () => sweepOf(running));
      try {
        const answer = await sweepOf(running);
        expect(answer.skipped.some((p) => /budget/.test(p.why))).toBe(false);
        expect(sweepState(running).sweep?.ahead).toBeUndefined();
      } finally {
        // Ended as the ask ends what the app makes ahead (document/ahead.ts endAhead), which reaches only that: its held render let go, stopped.
        stop.abort();
        release();
        await late;
      }
    } finally {
      jobs.mockRestore();
    }
  }, 120_000);

  it("announces the end of the ask's sweep that took the place of one made ahead, as a check_params right after a build does", async () => {
    const doc = docOf("ahead-ended", unique(sound));
    const stop = new AbortController();
    const told: boolean[] = [];
    const tell = () => void told.push(!!sweepState(doc).sweep?.verdict);
    const made = ahead(stop.signal, () => startSweep(doc, tell));
    const asked = sweepOf(doc);
    // The ask ends what the app makes ahead (document/ahead.ts endAhead).
    stop.abort();
    await Promise.all([made, asked]);
    expect(told.at(-1)).toBe(true);
  }, 120_000);

  it("hands a caller the answer it waited on where that suits it, though another caller started a newer sweep meanwhile", async () => {
    const doc = docOf("sweep-waited", unique(blocks()));
    const partial = sweepOf(doc, { timeBudgetMs: 1 });
    // Waiting on it, in this order: one that wants the whole, which starts another, and one content with what a millisecond buys.
    const whole = sweepOf(doc, { timeBudgetMs: 8000 });
    const content = sweepOf(doc, { timeBudgetMs: 1 });
    expect((await partial).skipped.some((p) => /budget/.test(p.why))).toBe(true);
    expect(await content).toBe(await partial);
    expect((await whole).skipped.some((p) => /budget/.test(p.why))).toBe(false);
  }, 120_000);

  it("has two callers that find no report to reuse share one new sweep", async () => {
    const doc = docOf("sweep-shared", unique(sound));
    const [a, b] = await Promise.all([sweepOf(doc), sweepOf(doc)]);
    expect(a.swept).toHaveLength(3);
    expect(b).toBe(a);
  }, 120_000);

  it("says a value whose render did not finish is not checked, no fault of the program's, and keeps no report beside the build: a process after this one sweeps it again", async () => {
    const { code, rendering } = marked(sound);
    // The document as a new process holds it each time: the program, and nothing in memory.
    const restarted = () => docOf("sweep-unfinished", code);
    const real = box.run;
    let renders = 0;
    // The box ends the first value's render after the defaults, as one under load runs past its time.
    const jobs = vi.spyOn(box, "run").mockImplementation((job) => (rendering(job) && renders++ === 1 ? Promise.resolve({ end: "timeout" as const, code: null, stdout: "", stderr: "", ms: 120_000 }) : real(job)));
    try {
      const r = await sweepOf(restarted());
      expect(r.swept.flatMap((p) => p.faults.map((f) => f.kind))).toEqual(["unfinished"]);
      expect(describeSweep(r)).toMatch(/no problems in what was rendered\.\nNot checked, the build server not having rendered it/);
    } finally {
      jobs.mockRestore();
    }
    expect((await sweepOf(restarted())).swept.flatMap((p) => p.faults)).toEqual([]);
  }, 120_000);

  it("keeps beside the build a sweep a value of which ran out of the memory a run may take: that is the program's", async () => {
    const { code, rendering } = marked(sound);
    const restarted = () => docOf("sweep-out-of-memory", code);
    const real = box.run;
    let renders = 0;
    // The first value's build after the defaults ends as one does past the memory a run may take.
    const outOfMemory = { end: "exited" as const, code: 1, stdout: "", stderr: 'ERROR: {"message":"MemoryError: out of memory"}\n', ms: 900 };
    const jobs = vi.spyOn(box, "run").mockImplementation((job) => (rendering(job) && renders++ === 1 ? Promise.resolve(outOfMemory) : real(job)));
    let first: Awaited<ReturnType<typeof sweepOf>>;
    try {
      first = await sweepOf(restarted());
    } finally {
      jobs.mockRestore();
    }
    expect(first.swept.flatMap((p) => p.faults.map((f) => f.kind))).toEqual(["broke"]);
    // After a restart it is read back, with no render.
    await vi.waitFor(async () => expect(await readBeside((await cadOps.keyOf(restarted()))!, "sweep8")).not.toBeNull());
    const renders2 = vi.spyOn(box, "run");
    try {
      expect(await sweepOf(restarted())).toEqual(first);
      expect(renders2).not.toHaveBeenCalled();
    } finally {
      renders2.mockRestore();
    }
  }, 120_000);

  it("does not read back a sweep kept before 2 November, which may hold a value that timed out as a fault: the program is swept again", async () => {
    const code = unique(sound);
    const restarted = () => docOf("sweep-kept-before", code);
    const r = await sweepProgram(code);
    // As a process before then kept it beside the build, under the name it kept sweeps by.
    const timedOut = { ...r, swept: r.swept.map((p, i) => (i ? p : { ...p, faults: [{ kind: "broke", message: `${p.name} = 8: the build took longer than 120s — simplify the part, or build fewer or simpler shapes` }] })) };
    const key = (await cadOps.keyOf(restarted()))!;
    keepBeside(key, "sweep", timedOut);
    await vi.waitFor(async () => expect(await readBeside(key, "sweep")).toEqual(timedOut));
    expect((await sweepOf(restarted())).swept.flatMap((p) => p.faults)).toEqual([]);
  }, 120_000);

  it("lets the document go of an unfinished sweep the completion gate made on its copy once its minute is up", async () => {
    const bare = marked(sound);
    const doc = docOf("sweep-gate-copy", bare.code);
    const real = box.run;
    // Every render's measure fails in the box, as on a box whose engine keeps dying: its jobs, which read what the box holds of what the run wrote.
    const jobs = vi.spyOn(box, "run").mockImplementation(async (job) => {
      const done = await real(job);
      if (!bare.rendering(job)) return done;
      return done.made ? { ...done, made: done.made.map(() => ({ error: "the engine went away" })) } : done;
    });
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      // The gate checks a copy, and hands back what it worked out (engine/checks/verify.ts completionUnmet).
      const { copy, keep } = snapshotOf(doc);
      expect((await sweepOf(copy, { timeBudgetMs: ASKED_SWEEP_MS })).unfinished).toBe(true);
      keep();
      expect(sweepState(doc).sweep).toBeDefined();
      vi.advanceTimersByTime(60_000);
      await vi.waitFor(() => expect(sweepState(doc).sweep).toBeUndefined());
    } finally {
      vi.useRealTimers();
      jobs.mockRestore();
    }
  }, 120_000);

  it("upgrades a partial cached sweep for handover, then reuses its complete coverage", async () => {
    const state = docOf("sweep-upgrade", blocks());
    const partial = await sweepOf(state, { timeBudgetMs: 0 });
    expect(partial.skipped.some((p) => /budget/.test(p.why))).toBe(true);
    const complete = await sweepOf({ ...state }, { timeBudgetMs: 8000 });
    expect(complete.swept).toHaveLength(10);
    expect(complete.skipped.some((p) => /budget/.test(p.why))).toBe(false);
    const renders = vi.spyOn(box, "run");
    try {
      expect(await sweepOf(state, { timeBudgetMs: 8000 })).toEqual(complete);
      expect(await sweepOf({ ...state }, { timeBudgetMs: 8000 })).toEqual(complete);
      expect(renders).not.toHaveBeenCalled();
    } finally { renders.mockRestore(); }
  }, 120_000);

  it("is no pass of the parametric check where its time ran out, nor a fault: the next go carries on, and passes", async () => {
    const state = docOf("sweep-carried-on", unique(blocks()));
    const cut = await sweepOf(state, { timeBudgetMs: 1 });
    // As the sweep the check itself waited on would end, its whole time spent.
    const running = { ...sweepState(state).sweep!, report: Promise.resolve({ ...cut, budgetMs: ASKED_SWEEP_MS }) };
    delete running.verdict;
    sweepState(state).sweep = running;
    expect(await parametric.run(state as never)).toEqual({ check: "parametric", state: "unavailable", diagnostics: [], detail: expect.stringMatching(/^the time a check is given ran out before both ends of /), again: true });
    running.verdict = await running.report;
    expect(await parametric.run(state as never)).toEqual({ check: "parametric", state: "passed", diagnostics: [] });
  }, 120_000);

  it("leaves an advanced parameter to an ask that names it, and says which it left", async () => {
    const tagged = sound.replace("# [10:1:60]", "# [10:1:60] advanced");
    const r = await sweepProgram(tagged);
    expect([r.swept.map((s) => s.name), r.skipped]).toEqual([["od", "bore"], [{ name: "len", why: "advanced" }]]);
    expect(describeSweep(r)).toMatch(/Nothing to fix\.\nNot swept, being advanced: len; check_params sweeps one named in only\.$/);
    const named = await sweepProgram(tagged, { only: ["len"] });
    expect([named.swept.map((s) => s.name), named.swept.flatMap((s) => s.faults)]).toEqual([["len"], []]);
  }, 120_000);

  it("sweeps only the parameters asked for, and says why the rest were left", async () => {
    const r = await sweepProgram(sound, { only: ["bore"] });
    expect(r.swept.map((s) => s.name)).toEqual(["bore"]);
    // The others are accounted for rather than silently missing.
    expect(r.skipped).toEqual(expect.arrayContaining([
      { name: "od", why: "not asked for" },
      { name: "len", why: "not asked for" },
    ]));
  }, 60_000);

  it("never claims a span wider than it rendered when the budget runs out mid-parameter", async () => {
    // Baseline plus three: od gets both its ends, bore only its low one.
    const r = await sweepProgram(sound, { budget: 4 });
    expect(r.renders).toBe(4);
    const od = r.swept.find((s) => s.name === "od")!;
    expect(od.domain).toEqual({ min: 8, max: 20 });
    const bore = r.swept.find((s) => s.name === "bore")!;
    expect(bore.samples).toHaveLength(1);
    // 8 was never built, so the verified span stops at the default.
    expect(bore.range).toMatchObject({ min: 3, max: 8 });
    expect(bore.domain).toEqual({ min: 3, max: 6 });
    expect(r.skipped).toEqual(expect.arrayContaining([{ name: "len", why: "no budget left" }]));
    // Nor says the part builds at every value of them, nothing to fix: what the time did not reach is not checked.
    expect(describeSweep(r)).toMatch(/^Swept 2 parameters in 4 renders; no problems in what was rendered\.\nNot checked yet, the time a check is given having run out first \(nothing to repair; asked again, the check carries on from here\): bore at one end of its range only, len$/);
  }, 120_000);

  it("turns a time allowance into as many renders as this part's own cost allows", async () => {
    // Ten parameters are more renders than the floor allows, so only the time
    // can pay for all of them: thirty seconds of a part that renders in tens of
    // milliseconds does, and one that renders ten times slower on a loaded
    // machine too, where four seconds, spent by the clock, ran out at nine of
    // ten. A sweep with no narrowing ends once its renders are done, so a
    // machine that has the time spends no more of it.
    const many = blocks(true);
    const generous = await sweepProgram(many, { timeBudgetMs: 30_000 });
    expect(generous.swept).toHaveLength(10);
    expect(generous.skipped.map((s) => s.why)).not.toContain("no budget left");
    // Zero time buys nothing, and one floor round still checks the first few
    // without starting a second round (even when every render hits disk cache).
    const mean = await sweepProgram(many, { timeBudgetMs: 0 });
    expect(mean.swept.length).toBeGreaterThan(0);
    expect(mean.renders).toBeLessThanOrEqual(1 + rendersAtOnce());
    expect(mean.skipped.map((s) => s.why)).toContain("no budget left");
  }, 120_000);

  it("answers as its time runs out with what it did not check, what still renders going on: the next ask waits on that, and renders nothing twice", async () => {
    const bare = marked(sized(10, "width", "[5:1:20]"));
    const doc = docOf("sweep-left-running", bare.code);
    const real = box.run;
    // Both ends of the one range take longer than two checks are given.
    const ends: AbortSignal[] = [];
    let release!: () => void;
    let begun!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const bothBegun = new Promise<void>((resolve) => (begun = resolve));
    let renders = 0;
    const jobs = vi.spyOn(box, "run").mockImplementation(async (job) => {
      if (!bare.rendering(job)) return real(job);
      if (renders++ === 0) return real(job);
      ends.push(job.signal!);
      if (ends.length === Math.min(2, rendersAtOnce())) begun();
      await released;
      return real(job);
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      for (const ask of [1, 2]) {
        const running = parametric.run(doc);
        await bothBegun;
        // The second ask's baseline is read back from the store before its time is counted.
        await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0));
        await vi.advanceTimersByTimeAsync(ASKED_SWEEP_MS);
        expect([ask, await running]).toEqual([ask, { check: "parametric", state: "unavailable", diagnostics: [], detail: "the time a check is given ran out before both ends of width were built", again: true }]);
        expect(ends.map((signal) => signal.aborted)).toEqual(ends.map(() => false));
      }
      const last = parametric.run(doc);
      release();
      expect(await last).toEqual({ check: "parametric", state: "passed", diagnostics: [] });
      expect(renders).toBe(3);
    } finally {
      release();
      vi.useRealTimers();
      jobs.mockRestore();
    }
  }, 120_000);

  it("ends what it left running once the program it checks is no longer the document's", async () => {
    const bare = marked(sized(10, "width", "[5:1:20]"));
    const doc = docOf("sweep-left-ended", bare.code);
    const real = box.run;
    let renders = 0;
    const ended: string[] = [];
    let begun!: () => void;
    const under = new Promise<void>((resolve) => (begun = resolve));
    const jobs = vi.spyOn(box, "run").mockImplementation((job) => {
      if (!bare.rendering(job) || renders++ === 0) return real(job);
      begun();
      return new Promise((resolve) => job.signal!.addEventListener("abort", () => (ended.push("stopped"), resolve({ end: "stopped", code: null, stdout: "", stderr: "", error: "The operation was aborted", ms: 1 })), { once: true }));
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const running = sweepOf(doc, { timeBudgetMs: ASKED_SWEEP_MS, only: ["width"] });
      await under;
      await vi.advanceTimersByTimeAsync(ASKED_SWEEP_MS);
      expect((await running).skipped).toEqual([{ name: "width", why: "no budget left" }]);
      expect(ended).toEqual([]);
      endChecks(doc);
      expect(ended).toHaveLength(Math.min(2, rendersAtOnce()));
    } finally {
      vi.useRealTimers();
      jobs.mockRestore();
    }
  }, 120_000);

  it("lets a slow baseline finish its first batch past ASKED_SWEEP_MS and never wall-clock cuts an idle ahead sweep", async () => {
    const outside = AsyncLocalStorage.snapshot();
    const real = box.run;

    // 1. Slow baseline (30 s): first-round allowance scales with baseline.ms (up to 120 s), so 75 s does not starve the first round.
    const slow = marked(sized(10, "width", "[5:1:20]"));
    let slowCalls = 0;
    let slowEntered!: () => void;
    let slowRelease!: () => void;
    const slowInFlight = new Promise<void>((resolve) => (slowEntered = resolve));
    const slowHold = new Promise<void>((resolve) => (slowRelease = resolve));
    let slowSignal: AbortSignal | undefined;
    const slowJobs = vi.spyOn(box, "run").mockImplementation(async (job) => {
      if (!slow.rendering(job)) return real(job);
      const n = slowCalls++;
      if (n === 0) return { ...(await real(job)), ms: 30_000 };
      if (n === 1) {
        slowSignal = job.signal;
        slowEntered();
        await slowHold;
      }
      return real(job);
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const running = sweepProgram(slow.code, { timeBudgetMs: ASKED_SWEEP_MS });
      await slowInFlight;
      await vi.advanceTimersByTimeAsync(ASKED_SWEEP_MS);
      expect(slowSignal?.aborted ?? false).toBe(false);
      slowRelease();
      const report = await running;
      expect(report.unfinished).toBeUndefined();
      expect(report.swept).toHaveLength(1);
    } finally {
      slowRelease?.();
      vi.useRealTimers();
      slowJobs.mockRestore();
    }

    // 2. Idle ahead sweep: never cut by wall-clock budgetCut (ahead.ts contract).
    const idleCode = marked(sized(12, "width", "[5:1:20]"));
    let idleCalls = 0;
    let idleEntered!: () => void;
    let idleRelease!: () => void;
    const idleInFlight = new Promise<void>((resolve) => (idleEntered = resolve));
    const idleHold = new Promise<void>((resolve) => (idleRelease = resolve));
    let idleSignal: AbortSignal | undefined;
    const idleJobs = vi.spyOn(box, "run").mockImplementation(async (job) => {
      if (!idleCode.rendering(job)) return outside(() => real(job));
      const n = idleCalls++;
      if (n === 1) {
        idleSignal = job.signal;
        idleEntered();
        await idleHold;
      }
      return outside(() => real(job));
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const stop = new AbortController();
      const running = ahead(stop.signal, () => sweepProgram(idleCode.code, { timeBudgetMs: ASKED_SWEEP_MS }));
      await idleInFlight;
      await vi.advanceTimersByTimeAsync(ASKED_SWEEP_MS * 2);
      expect(idleSignal?.aborted ?? false).toBe(false);
      idleRelease();
      const report = await running;
      expect(report.unfinished).toBeUndefined();
      expect(report.swept).toHaveLength(1);
    } finally {
      idleRelease?.();
      vi.useRealTimers();
      idleJobs.mockRestore();
    }
  }, 120_000);

  it("drives a numbered choice to its other options, never between them", async () => {
    // The panel draws this as a dropdown, so 0 and 3 are not values the user
    // can pick; sweeping the inferred 0-to-twice range would build parts the
    // program was never asked for and report the failures as its fault.
    const choice = py(
      `assert ribs in (1, 2, 4), "ribs must be one of the offered counts"\nwall = ${block(4, 10, 10)}\nfor i in range(1, ribs):\n    wall = wall + Pos(i * 6, 0, 0) * ${block(4, 10, 10)}\nshow(wall)`,
      "# Wall style\nribs: int = 2  # [1:One, 2:Two, 4:Four]",
    );
    const r = await sweepProgram(choice, { refine: 2 });
    const p = r.swept.find((s) => s.name === "ribs")!;
    expect(p.samples.map((s) => (s.value.kind === "number" ? s.value.value : null))).toEqual([1, 4]);
    expect(p.faults).toEqual([]);
  }, 60_000);

  it("holds a choice to every option it lists and a toggle to its other state, which the program offers as it does a range", async () => {
    // Only the last of four options changes the part, and the last of another four does not build: neither is known from two of them.
    const dead = await sweepProgram(py(`show(${block(10, 10, 20)} if shape == "tall" else ${block(10)})`, 'shape = "box"  # [box, cube, square, tall]'));
    expect(dead.swept[0]).toMatchObject({ samples: [{ literal: 'shape = "cube"' }, { literal: 'shape = "square"' }, { literal: 'shape = "tall"' }], faults: [] });
    const broken = await sweepProgram(
      py(
        `if shape == "broken":\n    raise RuntimeError("no such shape")\nif shape == "tall":\n    show(${block(10, 10, 20)})\nelif shape == "flat":\n    show(${block(10, 10, 5)})\nelse:\n    show(${block(10)})`,
        'shape = "box"  # [box, tall, flat, broken]',
      ),
    );
    // Nor is what the program lists a range the panel guessed: a fault, on the line to fix.
    expect(broken.swept[0].faults).toEqual([{ kind: "broke", message: expect.stringMatching(/^shape = "broken": RuntimeError: no such shape/) }]);
    const toggle = await sweepProgram(py(`if not lid:\n    raise RuntimeError("no lid, no part")\nshow(${block(10)})`, "lid = True"));
    expect(describeSweep(toggle)).toMatch(/^Swept 1 parameter in 2 renders; 1 problem:\n- lid = false: RuntimeError: no lid, no part.* \(line 4\)$/m);
  }, 120_000);

  it("calls a one-piece part coming apart a fault, and a count making more pieces not", async () => {
    // A boss that stops touching the wall: one piece became two, which is
    // always wrong.
    const comes_apart = py(`show(${block(20, 10, 4)} + Pos(20 + gap, 0, 0) * ${block(10, 10, 4)})`, "gap = 0  # [0:1:6]");
    const apart = await sweepProgram(comes_apart);
    expect(apart.swept[0].faults.map((f) => f.message)).toContainEqual(expect.stringMatching(/^gap = 6: the part comes apart into 2 pieces — \d+ mm³ at \(/));

    // A count that makes more of something, which is the parameter working.
    const many = py(`row = ${block(10, 10, 4)}\nfor i in range(1, pegs):\n    row = row + Pos(i * 20, 0, 0) * ${block(10, 10, 4)}\nshow(row)`, "# How many pegs\npegs: int = 2  # [1:1:6]");
    const r = await sweepProgram(many);
    expect(r.swept[0].faults).toEqual([]);
  }, 120_000);

  it("calls a body the part always has a piece, however far the rest grows", async () => {
    // A small ring the program always makes, beside a body a parameter grows
    // past the fragment ratio: the ring is there at every value, so it is no
    // stray fragment.
    const ring = py(`show(${block(30, 30, "body_length")} + Pos(0, 0, body_length + 8) * ${block(6)})`, "# Body length\nbody_length = 60  # [40:1:140]");
    const kept = await sweepProgram(ring, { refine: 0 });
    expect(kept.swept[0].faults.filter((f) => f.kind === "bodies")).toEqual([]);
  }, 120_000);

  it("does not call a parameter dead for changing the part only very slightly", async () => {
    // Rounding a 10 mm tab on a 100 mm cube moves the volume by a few parts
    // in a million. It is doing its job, and an approximate comparison
    // reported it as wired to nothing.
    const tiny = py(`show(${block(100)} + Pos(105, 5, 0) * extrude(RectangleRounded(10, 10, tab_round), 4))`, "# Corner round on the tab\ntab_round = 1  # [0.5:0.5:2]");
    const r = await sweepProgram(tiny);
    const p = r.swept.find((s) => s.name === "tab_round")!;
    expect(p.faults).toEqual([]);
    // And the change really is far below what a loose tolerance would see.
    const [a, b] = p.samples.map((s) => s.volume!);
    expect(Math.abs(a - b) / Math.max(a, b)).toBeLessThan(1e-4);
  }, 120_000);

  it("does not call a parameter dead for only moving something", async () => {
    // Volume, bounding box and triangle count are all unchanged by sliding
    // the hole along; only the center of mass moves.
    const slides = py(`show(${block(40, 10, 10)} - Pos(hole_x, 5, 5) * Cylinder(2, 12))`, "# Where the hole sits along the bar\nhole_x = 20  # [10:1:30]");
    const r = await sweepProgram(slides);
    expect(r.swept[0].faults).toEqual([]);
  }, 120_000);

  it("does not call a parameter dead for moving symmetric features in or out together", async () => {
    // Four square holes inset from the corners of a plate: the volume, the
    // box, the center of mass and the triangle count stay as they were, to
    // the last bit; only how the material spreads about its center changes.
    const inset = py(
      `plate = Pos(-25, -25, 0) * ${block(50, 50, 4)}\nfor x in (-1, 1):\n    for y in (-1, 1):\n        plate = plate - Pos(x * (25 - hole_inset) - 2, y * (25 - hole_inset) - 2, -1) * ${block(4, 4, 6)}\nshow(plate)`,
      "# How far each hole sits in from the plate's corners\nhole_inset = 8  # [5:1:15]",
    );
    const r = await sweepProgram(inset);
    expect(r.swept[0].faults).toEqual([]);
  }, 120_000);

  it("leaves an assembly's print settings alone and does not call its pieces a fault", async () => {
    const assembly = py(
      `box = ${block(40, 30, 20)} - Pos(wall, wall, wall) * ${block("40 - 2 * wall", "30 - 2 * wall", 20)}\nbox.label = "box"\nlid = Pos(0, 0, 20) * ${block(40, 30, 3)}\nlid.label = "lid"\nshow(box, lid)\n\ndef exploded():\n    lid.location = Pos(0, 0, 30) * lid.location`,
      '# [Box]\n# Wall thickness\nwall = 2  # [1.5:0.5:4]\n# [Print]\nmaterial = "PETG"  # [PLA, PETG]\nbrim = True',
    );
    const r = await sweepProgram(assembly);
    // A print setting changes no triangle: it is no dimension.
    expect(r.skipped).toEqual(expect.arrayContaining([{ name: "material", why: "print setting" }, { name: "brim", why: "print setting" }]));
    expect(r.swept.map((s) => s.name)).toEqual(["wall"]);
    // The box and its lid, two pieces, at the default and at every value.
    expect(r.baseline.bodies).toBe(2);
    expect(r.swept[0].faults).toEqual([]);
  }, 120_000);

  it("says two pieces that share space at both by their share of the smaller, named again where the setting makes the other the smaller, and by their volumes where a reading says no share", async () => {
    // Always 800 mm³ in each other, which is half of the plate at its default.
    const { code } = marked(
      py(
        `plate = Box(20, 20, thickness, align=(Align.CENTER, Align.CENTER, Align.MIN))\nplate.label = "plate"\nstem = Pos(0, 0, 2) * Box(30, 30, 4, align=(Align.CENTER, Align.CENTER, Align.MAX))\nstem.label = "stem"\nshow(plate, stem)`,
        "# Plate thickness\nthickness = 4  # [2:1:10]",
      ),
    );
    const said = async () => (await sweepProgram(code, { refine: 0 })).swept[0].faults.map((f) => f.message);
    expect(await said()).toEqual([
      "thickness = 2: plate shares 800 mm³ with stem, 100% of plate, where it was 50% at the defaults",
      "thickness = 10: stem shares 800 mm³ with plate, 22% of stem, where it was 50% of plate at the defaults",
    ]);

    const real = cadOps.setting;
    const before = vi.spyOn(cadOps, "setting").mockImplementation(async (...asked) => {
      const r = await real(...asked);
      for (const piece of r.made?.[0].result.otherwise?.pieces ?? []) for (const w of piece.with) for (const s of [w.was, w.now]) delete s?.of;
      return r;
    });
    try {
      expect(await said()).toEqual([
        "thickness = 2: plate shares 800 mm³ with stem, sharing 800 mm³ with it at the defaults",
        "thickness = 10: stem shares 800 mm³ with plate, sharing 800 mm³ with it at the defaults",
      ]);
    } finally {
      before.mockRestore();
    }
  }, 120_000);

  it("checks a feature the defaults switch off with the setting that switches it on", async () => {
    // Sweeping keyway_width alone can never cut the keyway, because the other
    // half of its condition is still zero; with keyway_depth at the end of its
    // range it can, and there it is checked like any other slider.
    const optional = py(
      `hub = Pos(0, 0, 5) * Cylinder(15, 10) - Pos(0, 0, 5) * Cylinder(4, 12)\nif keyway_width > 0 and keyway_depth > 0:\n    hub = hub - Pos(-keyway_width / 2, 3, -1) * ${block("keyway_width", "keyway_depth + 1", 12)}\nshow(hub)`,
      "# Keyway width, 0 for none\nkeyway_width = 0  # [0:0.5:6]\n# Keyway depth, 0 for none\nkeyway_depth = 0  # [0:0.5:4]",
    );
    const r = await sweepProgram(optional);
    const w = r.swept.find((s) => s.name === "keyway_width")!;
    expect(w.under).toBe("keyway_depth = 4");
    expect(r.swept.flatMap((s) => s.faults)).toEqual([]);
  }, 120_000);

  it("builds a setting two parameters' sweeps meet at once: each swept with the other's switch on, both at their ends", async () => {
    const meets = unique(
      py(
        `hub = Pos(0, 0, 5) * Cylinder(15, 10) - Pos(0, 0, 5) * Cylinder(4, 12)\nif keyway_width > 0 and keyway_depth > 0:\n    hub = hub - Pos(-keyway_width / 2, 3, -1) * ${block("keyway_width", "keyway_depth + 1", 12)}\nshow(hub)`,
        "# Keyway width, 0 for none\nkeyway_width = 0  # [0:0.5:6]\n# Keyway depth, 0 for none\nkeyway_depth = 0  # [0:0.5:4]",
      ),
    );
    const real = box.run;
    const built: string[] = [];
    const runs = vi.spyOn(box, "run").mockImplementation(async (job) => {
      built.push(readFileSync(join(job.run, "main.py"), "utf8"));
      return real(job);
    });
    try {
      const r = await sweepProgram(meets);
      // Each is swept under the setting that switches the other on, so their ends meet at one program, read for each.
      const literals = r.swept.flatMap((s) => s.samples.map((x) => x.literal));
      expect(literals).toEqual(expect.arrayContaining(["keyway_width = 6 with keyway_depth = 4", "keyway_depth = 4 with keyway_width = 6"]));
      expect(built.filter((code) => /keyway_depth = 4\b/.test(code) && /keyway_width = 6\b/.test(code))).toHaveLength(1);
    } finally {
      runs.mockRestore();
    }
  }, 120_000);

  it("checks a slider behind a choice with that choice made, and still finds it dead there", async () => {
    // The unit switch the panel hides a slider for: size_cm does nothing while
    // units is "in", and everything with units = "cm".
    const units = py(
      `show(${block(10, 10, 'size_cm * 10 if units == "cm" else size_in * 25.4')})`,
      '# Unit\nunits = "in"  # [in, cm]\n# Length (inches)\nsize_in = 2  # [1:0.5:4]\n# Length (cm)\nsize_cm = 5  # [3:0.5:10]',
    );
    const r = await sweepProgram(units);
    const cm = r.swept.find((s) => s.name === "size_cm")!;
    expect(cm.under).toBe('units = "cm"');
    expect(cm.faults).toEqual([]);
    expect(describeSweep(r)).toMatch(/size_cm with units = "cm"/);

    // Hardcoded in the cm arm: dead, and the message says the setting it had.
    const r2 = await sweepProgram(units.replace("size_cm * 10", "50"));
    expect(r2.swept.find((s) => s.name === "size_cm")!.faults.map((f) => f.message)).toEqual([
      expect.stringMatching(/size_cm is never used|size_cm changes nothing, even with units = "cm"/),
    ]);
  }, 180_000);

  it("activates 2-flag gated sliders and reports 3-flag gated sliders without rendering them", async () => {
    const two = py(`plate = ${block(20, 20, 4)}\nif a and b:\n    plate = plate + Pos(0, 0, 4) * ${block(2, 20, "rib_h")}\nshow(plate)`, "a = False\nb = False\n# Rib height\nrib_h = 2  # [1:5]");
    const rTwo = await sweepProgram(two);
    const ribTwo = rTwo.swept.find((s) => s.name === "rib_h")!;
    expect(ribTwo.samples.length).toBeGreaterThan(0);
    expect(ribTwo.faults).toEqual([]);

    const three = py(`plate = ${block(20, 20, 4)}\nif a and b and c:\n    plate = plate + Pos(0, 0, 4) * ${block(2, 20, "rib_h")}\nshow(plate)`, "a = False\nb = False\nc = False\n# Rib height\nrib_h = 2  # [1:5]");
    const r = await sweepProgram(three);
    const rib = r.swept.find((s) => s.name === "rib_h")!;
    expect(rib.samples).toEqual([]);
    // Its gate is the one thing said, and the switches are not called dead.
    expect(r.swept.flatMap((s) => s.faults.map((f) => `${s.name}: ${f.kind}`))).toEqual(["rib_h: gated"]);
  }, 120_000);

  it("finds the gate when it is a different parameter, and not when nothing is off", async () => {
    // The shape a model actually writes: an enable flag, defaulted off, with
    // the feature's own dimensions at ordinary values.
    const flagged = py(
      `hub = Pos(0, 0, 5) * Cylinder(15, 10) - Pos(0, 0, 5) * Cylinder(4, 12)\nif keyway_enable and keyway_width > 0:\n    hub = hub - Pos(-keyway_width / 2, 3, -1) * ${block("keyway_width", 3, 12)}\nshow(hub)`,
      "# Cut a keyway\nkeyway_enable = False\n# Keyway width\nkeyway_width = 3  # [1:0.5:6]",
    );
    const r = await sweepProgram(flagged);
    const w = r.swept.find((s) => s.name === "keyway_width")!;
    expect(w.under).toBe("keyway_enable = true");
    expect(w.faults).toEqual([]);
    // The flag itself is live: turning it on cuts the keyway.
    expect(r.swept.find((s) => s.name === "keyway_enable")!.faults).toEqual([]);

    // A condition with nothing switched off in it is no excuse.
    const excuse = flagged
      .replace("keyway_enable = False", "keyway_enable = True")
      // Both uses hardcoded, position as well as size: a slot that still
      // SHIFTS with the parameter is a live parameter, not a dead one.
      .replace(`Pos(-keyway_width / 2, 3, -1) * ${block("keyway_width", 3, 12)}`, `Pos(-1.5, 3, -1) * ${block(3, 3, 12)}`);
    const r2 = await sweepProgram(excuse);
    expect(r2.swept.find((s) => s.name === "keyway_width")!.faults.map((f) => f.kind)).toEqual(["dead"]);
  }, 180_000);

  it("does not let a parameter excuse itself: its own switch turning it on means it is dead", async () => {
    // `rib_count = 0` behind `if rib_count > 0` IS turned on by its own
    // sweep, so a part that never moves has a dead slider — the gate has to
    // be something the sweep cannot reach.
    // The rib it switches on is buried inside the block, so the union leaves
    // the part exactly as it was: nothing happens at any value, and the
    // parameter is the only thing switched off. That is dead, not gated.
    const own_switch = py(`bar = ${block(40, 10, 4)}\nif rib_count > 0:\n    bar = bar + Pos(10, 2, 1) * ${block(2, 2, 1)}\nshow(bar)`, "# How many ribs\nrib_count: int = 0  # [0:1:6]");
    const r = await sweepProgram(own_switch);
    const kinds = r.swept[0].faults.map((f) => f.kind);
    expect(kinds).toContain("dead");
    expect(kinds).not.toContain("gated");
  }, 120_000);

  it("never calls a parameter dead when the budget rendered only one of its ends", async () => {
    // Baseline plus three: bore gets one end only. Even if that one end
    // matches the default exactly, nothing may be concluded from it.
    const r = await sweepProgram(dead, { budget: 4 });
    const bore = r.swept.find((s) => s.name === "bore")!;
    expect(bore.samples).toHaveLength(1);
    expect(bore.faults.map((f) => f.kind)).not.toContain("dead");
    expect(r.skipped).toEqual(expect.arrayContaining([{ name: "bore", why: "partly checked, no budget left" }]));
    // od got both its ends and is genuinely dead in this fixture.
    expect(r.swept.find((s) => s.name === "od")!.faults.map((f) => f.kind)).toContain("dead");
  }, 120_000);

  it("says nothing was swept rather than that there is nothing to sweep", async () => {
    const colors = py(
      `base = ${block(10)}\nbase.color = Color(body)\ntop = Pos(0, 0, 10) * ${block(10)}\ntop.color = Color(trim)\nshow(base, top)`,
      '# Body color\nbody = "red"\n# Trim color\ntrim = "blue"',
    );
    const r = await sweepProgram(colors);
    expect(r.swept).toEqual([]);
    expect(describeSweep(r)).toMatch(/Nothing to sweep: body \(color\), trim \(color\)/);
  }, 60_000);

  it("says so plainly when the program does not build as written", async () => {
    const r = await sweepProgram(broken(py(`show(${block(10)})`)));
    expect(r.baseline.ok).toBe(false);
    expect(r.swept).toEqual([]);
    expect(describeSweep(r)).toMatch(/does not build as written/);
  }, 60_000);

  it("check_params calls an answer the same only for one that asked before: the sweep a page runs unasked is no last check", async () => {
    const [session, table] = await Promise.all([import("../../document/session"), import("../../commands/table")]);
    const s = await session.newDocument(`sweep-asked-${Date.now()}`);
    await session.mutateCode(s, () => py(`show(${block(10)})`, `size = 10  # [5:1:20]\n# ${s.id}`), "size 10", { filesId: null });
    // As a page that reads the document after the change sweeps it, nobody asking.
    await session.startChecks(s);
    const part = {
      id: () => s.id,
      current: async () => session.ready(s),
      link: (path: string) => `http://app.test${path}`,
      bring: async () => ({ error: "nothing is fetched here" }),
      asked: new Set(["printing"]),
    };
    const said = async () => (await table.allCommands().check_params.run(part, {})).lines.join("\n");
    expect(await said()).not.toContain("has not changed since the last check");
    expect(await said()).toContain("The program has not changed since the last check, so this is the same answer.");
    // One asked of some of the parameters is another question, and the next of them all is another again.
    const some = async () => (await table.allCommands().check_params.run(part, { only: ["size"] })).lines.join("\n");
    expect(await some()).not.toContain("has not changed since the last check");
    expect(await some()).toContain("The program has not changed since the last check, so this is the same answer.");
    expect(await said()).not.toContain("has not changed since the last check");
  }, 120_000);

  it("does not call a parameter dead when it only changes bought hardware geometry, while still catching truly dead params", async () => {
    const code = py(
      `housing = ${block(20, 20, 10)}
housing.label = "housing"
led = Pos(10, 10, 10) * Cylinder(led_dia / 2, 8, align=(Align.CENTER, Align.CENTER, Align.MIN))
led.label = "LED"
led.bought = True
show(Compound(children=[housing, led], label="unit"))`,
      "led_dia = 5  # [3:1:8]\nunused = 10  # [5:1:20]",
    );
    const r = await sweepProgram(code);
    expect(r.swept.find((s) => s.name === "led_dia")!.faults).toEqual([]);
    expect(r.swept.find((s) => s.name === "unused")!.faults.map((f) => f.kind)).toContain("dead");
  }, 120_000);

  it("sweeps multi-color one_piece assemblies with varying insert counts cleanly and catches a detached one_piece insert", async () => {
    const chips = py(
      `def make_chip(label, cx):
    body = Cylinder(dia / 2, 3.2, align=(Align.CENTER, Align.CENTER, Align.MIN))
    spots = []
    for i in range(edge_spots):
        bar = Rot(0, 0, i * 360.0 / edge_spots) * Pos(dia / 2 - 3, 0, -1) * Box(5, 2.5, 5.2, align=(Align.MIN, Align.CENTER, Align.MIN))
        spots.append(bar & body)
    for s in spots:
        body = body - s
    body.color = Color("#1B7340")
    for s in spots:
        s.color = Color("#F3EFE6")
    c = Compound(children=[body, *spots], label=label)
    c.one_piece = True
    return Pos(cx, 0, 0) * c

show(Compound(children=[make_chip("chip A", -25), make_chip("chip B", 25)], label="chips"))`,
      "dia = 39.0  # [35.0:2.0:43.0]\nedge_spots = 6  # [4:2:8]",
    );
    const clean = await sweepProgram(chips);
    expect(clean.swept.flatMap((s) => s.faults)).toEqual([]);

    const detached = py(
      `body = Box(size, 20, 4, align=(Align.CENTER, Align.CENTER, Align.MIN))
inlay = Pos(12, 0, 3) * Box(6, 6, 1, align=(Align.CENTER, Align.CENTER, Align.MIN))
body -= inlay
body.color = Color("#F3EFE6")
inlay.color, inlay.label = Color("#C62828"), "badge"
tag = Compound(children=[body, inlay], label="tag")
tag.one_piece = True
show(tag)`,
      "size = 40  # [14:2:50]",
    );
    const bad = await sweepProgram(detached, { refine: 0 });
    expect(bad.swept[0].faults.map((f) => f.message)).toContainEqual(expect.stringMatching(/^size = 14: tag comes apart into 2 disconnected parts, 1 at the defaults — badge at \(12, 0, 3\.5\) is 2\.0 mm from the rest of it/));
  }, 120_000);
});

describe("identical() with bought hardware", () => {
  const sample = (bought?: string): Sample => ({
    value: { kind: "number", value: 5 },
    literal: "x = 5",
    ok: true,
    volume: 1000,
    size: [10, 10, 10],
    centroid: [5, 5, 5],
    spread: [1, 1, 1, 0, 0, 0],
    triangles: 12,
    colors: [],
    poses: "null",
    ...(bought !== undefined ? { bought } : {}),
    bodyDetail: [{ volume: 1000, where: "", size: [10, 10, 10], insert: false, largest: 1000, fragment: false }],
    faults: [],
    ms: 10,
  });

  it("does not say pieces lost their holder at a setting that makes it bought, and does where the setting leaves it out", async () => {
    // A top bridging two modules 80 mm apart: printed at the defaults, bought at one setting, gone at another.
    const stand = py(
      `left = ${block(20, 20, 30)}
left.label = "left module"
right = Pos(100, 0, 0) * ${block(20, 20, 30)}
right.label = "right module"
parts = [left, right]
if top != "none":
    plate = Pos(0, 0, 30) * ${block(120, 20, 4)}
    plate.label = "top"
    plate.bought = top == "bought"
    parts.append(plate)
show(Compound(children=parts, label="stand"))`,
      'top = "printed"  # [printed, bought, none]',
    );
    const faults = (await sweepProgram(stand)).swept.flatMap((s) => s.faults.map((f) => f.message));
    expect(faults.filter((m) => m.startsWith('top = "bought"'))).toEqual([]);
    expect(faults).toContainEqual(expect.stringMatching(/^top = "none": .*held to it by top at the defaults, which this setting leaves out/));
  }, 120_000);

  it("treats samples as different when bought hardware geometry changes even if printed geometry is unchanged", () => {
    expect(identical(sample('{"solids":[{"volume":100}]}'), sample('{"solids":[{"volume":200}]}'))).toBe(false);
    expect(identical(sample(undefined), sample('{"solids":[{"volume":100}]}'))).toBe(false);
    expect(identical(sample('{"solids":[{"volume":100}]}'), sample('{"solids":[{"volume":100}]}'))).toBe(true);
  });
});

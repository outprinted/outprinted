import { describe, expect, it, vi } from "vitest";
import { getSession, markIntended, mutateCode, type Session } from "../../document/session";
import { completionUnmet, describeUnmet, runChecks } from "./verify";
import { sweepState } from "../../cad/checks/sweep";
import * as sliceMod from "../../cad/print/slice";
import { reported } from "../output/report";
import * as adviceMod from "../output/advice";
import * as box from "../build/box";
import * as check from "./check";
import { faultOf } from "./intended";
import type { CadReport } from "../../cad/shared";
import { block, py, sized } from "../../cad/build123d/programs.testing";
import { collected } from "../../shared/collect.testing";

/**
 * The named checks are run by code, not left to the model: each names what
 * fails on the current program, and a measurement that could not be made is
 * unavailable rather than passed.
 */
let n = 0;
const session = async (code: string) => {
  const s = await getSession(`verify-${Date.now()}-${n++}`);
  await mutateCode(s, () => code, "write program");
  return s;
};
const run = (s: Session, ...checks: string[]) => runChecks(s, new Set(checks));
const unmet = async (s: Session, ...checks: string[]) => describeUnmet(await run(s, ...checks));
/** A plate `w` thick, its thickness a slider from 0.2 to 2. */
const PLATE = py(`show(${block(20, 20, "w")})`, "w = 0.4  # [0.2:0.1:2]");

describe("the named checks", () => {
  it("includes printing advice in a report by default and hides it when printing is ruled out", async () => {
    const s = await session(PLATE);
    expect((await reported(s, s.report!, undefined, new Set())).report.printing).toEqual([expect.stringMatching(/thinnest wall is about 0.4 mm/)]);
    expect((await reported(s, s.report!, undefined, new Set(["printing"]))).report.printing).toEqual([expect.stringMatching(/thinnest wall is about 0.4 mm/)]);
    expect((await reported(s, s.report!, undefined, new Set(["!printing"]))).report.printing).toBeUndefined();
  });

  it("says a category no advice claims plainly: its faults among the faults, its notes among the observations", async () => {
    const s = await session(PLATE);
    const spy = vi.spyOn(adviceMod, "advice").mockReturnValue([]);
    try {
      const said = (await reported(s, s.report!, undefined, new Set(["printing"]))).report;
      expect(said.printing).toBeUndefined();
      expect([...((said.faults as string[] | undefined) ?? []), ...((said.observations as string[] | undefined) ?? [])]).toContainEqual(expect.stringMatching(/thinnest wall is about 0.4 mm/));
    } finally {
      spy.mockRestore();
    }
  });


  it("printable names a wall too thin to print, and passes a sound part", async () => {
    const thin = await session(py(`show(${block(20, 20, 0.15)})`));
    expect((await unmet(thin, "printable")).some((f) => /^printable: a wall only 0\.15 mm thick/.test(f))).toBe(true);
    // Two layers is thin, and advice, not a failure.
    const plate = await session(py(`show(${block(20, 20, 0.4)})`));
    expect(await run(plate, "printable")).toEqual([{ check: "printable", state: "passed", diagnostics: [] }]);
    const sound = await session(py(`show(${block(20, 20, 5)})`));
    expect(await run(sound, "printable")).toEqual([{ check: "printable", state: "passed", diagnostics: [] }]);
  });

  it("printable fails on what the slicer refuses in the Bambu 3MF, and on what it will want supports for, which the mesh alone passes", async () => {
    // A bar longer than the A1's bed (the configuration's printer) is sound as a mesh, and is said with its size, once: what the slicer refuses of it is that.
    const long = await session(py(`show(${block(300, 20, 5)})`));
    expect(await unmet(long, "printable")).toEqual(["printable: part, 300 × 20 × 5 mm, is larger than the Bambu Lab A1 0.4 nozzle prints (256 × 256 × 256 mm), so no plate holds it — split it, or turn it to fit"]);
    // A plate within the bed whose every corner is under it leaves the prime tower its support material needs no room,
    // which is said as that rather than claiming the piece is larger than the bed.
    const wide = await session(py(`show(${block(230, 230, 3)})`, '# [Print]\nsupports = True\nsupport_material = "PETG"\n# [Hidden]'));
    expect(await unmet(wide, "printable")).toEqual([
      "printable: the slicer refuses it: part fits the Bambu Lab A1 0.4 nozzle's bed (256 × 256 × 256 mm) alone, but leaves no room on it for the prime tower its filament changes need: a 45 mm square 15 mm clear of the piece, in a corner of the bed — turn or shrink the piece so a 60 × 60 mm corner stays clear, or print it in one filament",
    ]);
    // A slab held up by a post: as the mesh stands, an overhang is setup, not a fault; the slicer will want supports
    // for it (agpl/support.cpp), which its own warning of a slice says too, and it is said once.
    const slab = await session(py(`show(${block(10, 10, 30)} + Pos(-30, -30, 30) * ${block(70, 70, 3)})`));
    expect(await unmet(slab, "printable")).toEqual([expect.stringMatching(/^printable: The slicer will want supports for \w+: it warns of floating cantilever — at 30\.2 mm an overhang reaches 41\.9 mm out/)]);
  }, 60_000);

  it("reports a check it could not measure as unavailable, not passed", async () => {
    const s = await session(py(`show(${block(10)})`));
    s.report = { ...s.report!, printability: undefined } as CadReport;
    expect((await run(s, "printable"))[0]).toMatchObject({ state: "unavailable" });
    expect(await unmet(s, "printable")).toEqual([expect.stringMatching(/^printable: could not be checked/)]);
  });

  it("runs quick print checks by default without slicing, repairing thin walls and tipping while noting bed size and supports", async () => {
    const sliced = vi.spyOn(sliceMod, "sliceOf");
    try {
      // Thin wall: goes back to the agent as unmet by default, skipped when ruled out.
      const thin = await session(py(`show(${block(20, 20, 0.15)})`));
      expect((await completionUnmet(thin, new Set(), {})).unmet).toContainEqual(expect.stringMatching(/^printable: a wall only 0\.15 mm thick/));
      expect(await completionUnmet(thin, new Set(["!printing"]), {})).toMatchObject({ unmet: [], unchecked: [] });

      // Tipping over + supports needed: tips-over is unmet; needs-support is a note; marking tips-over intended leaves only the note.
      const lean = await session(py(`show(${block(4, 4, 30)} + Pos(4, -8, 26) * ${block(20, 20, 4)})`));
      const leanDefault = await completionUnmet(lean, new Set(), {});
      expect(leanDefault.unmet).toEqual([expect.stringMatching(/^printable: .* tips over as it prints:/)]);
      expect(leanDefault.unchecked).toEqual([expect.stringMatching(/^The slicer will want supports for /)]);
      expect(leanDefault.unchecked[0]).not.toContain("Stand it another way");
      expect(await completionUnmet(lean, new Set(["!printing"]), {})).toMatchObject({ unmet: [], unchecked: [] });

      const tipDiag = (await check.checks().find((c) => c.name === "printable")!.quick!(lean)).diagnostics.find((d) => d.code === "tips-over")!;
      await markIntended(lean, { ...faultOf(tipDiag), said: tipDiag.message, at: 1 });
      const afterIntended = await completionUnmet(lean, new Set(), {});
      expect(afterIntended.unmet).toEqual([]);
      expect(afterIntended.unchecked).toEqual([expect.stringMatching(/^The slicer will want supports for /)]);

      // Too big for the bed: one-line note to the person by default, skipped when ruled out, repair when explicitly printing.
      const long = await session(py(`show(${block(300, 20, 5)})`));
      expect(await completionUnmet(long, new Set(), {})).toMatchObject({
        unmet: [],
        unchecked: ["part, 300 × 20 × 5 mm, is larger than the Bambu Lab A1 0.4 nozzle prints (256 × 256 × 256 mm), so no plate holds it"],
      });
      expect(await completionUnmet(long, new Set(["!printing"]), {})).toMatchObject({ unmet: [], unchecked: [] });
      expect(sliced).not.toHaveBeenCalled();

      // Explicit printing still runs the real slice and treats bed size as a repair.
      const explicitLong = await completionUnmet(long, new Set(["printing"]), {});
      expect(explicitLong.unmet).toEqual(["printable: part, 300 × 20 × 5 mm, is larger than the Bambu Lab A1 0.4 nozzle prints (256 × 256 × 256 mm), so no plate holds it — split it, or turn it to fit"]);
      expect(sliced).toHaveBeenCalled();
    } finally {
      sliced.mockRestore();
    }
  }, 120_000);

  it("fails every check of a program that does not build", async () => {
    const s = await session(py("show(Box(10, 10)"));
    expect((await run(s, "parametric", "printable")).map((r) => r.state)).toEqual(["failed", "failed"]);
  });
});

describe("handover receipts", () => {
  it("rejects an async result after the project changes and never publishes it onto that project", async () => {
    const s = await session(sized(10, "size", "[5:1:20]"));
    const pending = completionUnmet(s);
    s.code = sized(20, "size", "[5:1:20]");
    expect((await pending).unmet).toEqual([expect.stringContaining("changed during handover")]);
    expect(sweepState(s).sweep).toBeUndefined();
    expect((await completionUnmet(s)).unmet).toEqual(["the latest version has not been built"]);
  });

  it("keeps no receipt of a validation that threw: the next attempt on the same project runs it again", async () => {
    const s = await session(sized(11, "size", "[5:1:20]"));
    const scope = {};
    const failing = vi.spyOn(check, "checks").mockImplementationOnce(() => {
      throw new Error("the box did not answer");
    });
    try {
      expect(await completionUnmet(s, new Set(), scope)).toMatchObject({ unmet: [], unchecked: ["the checks could not finish: the box did not answer"] });
      expect(await completionUnmet(s, new Set(), scope)).toMatchObject({ unmet: [], unchecked: [] });
    } finally { failing.mockRestore(); }
  });

  it("gives a check cut short a second go, says it was not checked and not that the part is at fault, and keeps no receipt of it", async () => {
    const s = await session(sized(14, "size", "[5:1:20]"));
    const scope = {};
    let arrived = false;
    const waiting: check.Check = {
      name: "waiting",
      label: "Checking waiting…",
      run: async () => (arrived ? { check: "waiting", state: "passed", diagnostics: [] } : { check: "waiting", state: "unavailable", diagnostics: [], detail: "what it needs is on its way", again: true }),
    };
    const listed = vi.spyOn(check, "checks").mockReturnValue([waiting]);
    try {
      const labels: string[] = [];
      expect(await completionUnmet(s, new Set(), scope, undefined, (label) => labels.push(label))).toMatchObject({ unmet: [], unchecked: ["waiting: could not be checked — what it needs is on its way"] });
      expect(labels).toEqual(["Checking waiting…", "Checking waiting…"]);
      arrived = true;
      expect(await completionUnmet(s, new Set(), scope)).toMatchObject({ unmet: [], unchecked: [] });
    } finally {
      listed.mockRestore();
    }
  });

  it("keeps the turn it was made for alive no longer than the turn, though the document keeps the receipt", async () => {
    const s = await session(sized(13, "size", "[5:1:20]"));
    // A turn's request context, which holds the turn's whole run.
    let scope: object | undefined = {};
    const turn = new WeakRef(scope);
    expect((await completionUnmet(s, new Set(), scope)).unmet).toEqual([]);
    scope = undefined;
    await collected();
    expect(turn.deref()).toBeUndefined();
  });

  it("shares one complete receipt with the outcome and the document's explicit checks", async () => {
    const s = await session(sized(12, "size", "[5:1:20]"));
    const scope = {};
    const first = await completionUnmet(s, new Set(), scope);
    expect(first.unmet).toEqual([]);
    expect(sweepState(s).sweep).toBeDefined();
    const renders = vi.spyOn(box, "run");
    try {
      expect(await completionUnmet(s, new Set(), scope)).toEqual(first);
      expect(await unmet(s, "parametric")).toEqual([]);
      expect(renders).not.toHaveBeenCalled();
    } finally { renders.mockRestore(); }
  });
});

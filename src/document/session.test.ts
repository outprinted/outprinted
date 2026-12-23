import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { builtVersion, isStale } from "../engine/build/state";
import { restart } from "../testing/restart";
import type { CadReport } from "../cad/shared";
import { block, broken, cube, HEAD, py, sized } from "../cad/build123d/programs.testing";
import { entryText } from "../shared/unzip.testing";

/**
 * Document session contract: edits create versions, failed panel edits roll back,
 * slider edits coalesce, and revert creates a new version. `APP_DOCS` must be
 * set before importing `./session`.
 */
const dir = mkdtempSync(join(tmpdir(), "cad-test-"));
process.env.APP_DOCS = dir;
type Session = typeof import("./session");
let session: Session;
/** The documents as they are kept, past the session: what a test writes or reads there is what a process that died left, or finds. */
let kept: typeof import("../store/store")["documentStore"];
let project: typeof import("../store/project");
const adopt = async () => {
  session = await import("./session");
  kept = (await import("../store/store")).documentStore;
  project = await import("../store/project");
};
beforeAll(adopt);
/** The session module evaluated again, as Vite does in dev when a file under src/ changes: the process, and what it holds, carry on. */
const reevaluated = async (): Promise<Session> => {
  vi.resetModules();
  return import("./session");
};
/**
 * The session module loaded afresh, as after a restart: nothing in memory,
 * everything from where the documents are kept (host/restart.ts). The tests
 * after it run in that process, as the app does; one that goes on with what
 * it took before is the process that went, still running beside it.
 */
const reloaded = async (): Promise<Session> => {
  await restart();
  await adopt();
  return session;
};
/** The session module as it stands now, after any reload. */
const current = (): Promise<Session> => import("./session");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A library beside the program, a module of one part, and a program that shows its part. */
const LIBRARY = new Map([["lib.py", new TextEncoder().encode("from build123d import Box\ndef part():\n    return Box(4, 4, 4)\n")]]);
const USES_LIBRARY = `${HEAD}from lib import part\n\nshow(part())\n`;

describe("document", () => {
  it("edits, rolls back, coalesces, keeps history and reverts", async () => {
    const { getSession, historyIndex, mutateCode, revert } = session;
    const s = await getSession("document-test");

    const r1 = await mutateCode(s, () => sized(10), "write program");
    expect(r1.ok).toBe(true);
    expect((r1 as CadReport).volume).toBeCloseTo(1000, 6);

    // Two slider moves coalesce into one version.
    await mutateCode(s, () => sized(20), "set size", { coalesce: true });
    const r3 = await mutateCode(s, () => sized(30), "set size", { coalesce: true });
    expect((r3 as CadReport).volume).toBeCloseTo(27000, 6);

    // A bad edit from the panel rolls back.
    const bad = await mutateCode(s, () => broken(sized(30)), "edited in panel", { rollback: true });
    expect(bad.ok).toBe(false);
    expect(s.code).toBe(sized(30));
    expect((s.report as CadReport | null)?.volume).toBeCloseTo(27000, 6);

    // The model's own bad write stays in the document for it to fix.
    const kept = await mutateCode(s, () => broken(sized(30)), "write program");
    expect(kept.ok).toBe(false);
    expect(s.code).toBe(broken(sized(30)));

    const fixed = await mutateCode(s, () => sized(30), "write program");
    expect(fixed.ok).toBe(true);

    const r4 = await revert(s, 0);
    expect(r4.ok).toBe(true);
    expect((r4 as CadReport).volume).toBeCloseTo(1000, 6);

    expect(historyIndex(s).map((h) => h.label)).toEqual(["write program", "set size", "write program", "revert to #1"]);
  });

  it("after a failed edit, the report and every export are of the build still on screen", async () => {
    const { getSession, mutateCode } = session;
    const { exportFile } = await import("../engine/output/export");
    const s = await getSession("stale-build-test");
    await mutateCode(s, () => sized(10), "write program");
    const bad = await mutateCode(s, () => broken(sized(20)), "write program");
    expect(bad.ok).toBe(false);
    // The latest attempt failed; nothing may look like a current green result.
    expect(s.report?.ok).toBe(false);
    expect(isStale(s)).toBe(true);
    // What is on screen is still described, and by its own report.
    expect(s.shown?.report?.ok).toBe(true);
    expect((s.shown?.report as CadReport | undefined)?.volume).toBeCloseTo(1000, 6);
    expect(builtVersion(s).code).toBe(sized(10));
    // The project beside the part is the project that part was built from.
    const project = (await exportFile(s, "zip")) as { body: Uint8Array; filename: string };
    expect([project.filename, await entryText(project.body, "main.py")]).toEqual([expect.stringMatching(/ v1\.zip$/), sized(10)]);
  });

  it("every write moves the document's write count higher, a process that loads it again counting on from it, and the view names the build it holds", async () => {
    const { getSession, mutateCode, onChange, setTitle, viewOf } = session;
    const s = await getSession("rev-test");
    const seen: number[] = [];
    const off = onChange(s.id, (d) => seen.push(d.rev));
    await mutateCode(s, () => cube(10), "write program");
    const built = (await viewOf(s)).build;
    expect(built).toBeTruthy();
    setTitle(s, "A cube");
    // A failed write the model keeps is a write; the build on screen stays.
    await mutateCode(s, () => broken(cube(10)), "write program");
    off();
    expect(seen).toHaveLength(3);
    expect(seen[0] < seen[1] && seen[1] < seen[2]).toBe(true);
    expect(await viewOf(s)).toMatchObject({ rev: seen[2], build: built, title: "A cube", code: broken(cube(10)), report: { ok: false }, built: { ok: true } });

    // A page holding that view, and the process after a restart, say the same of it; the next write is another.
    const again = await reloaded();
    const back = await again.getSession("rev-test");
    expect(back.rev).toBe(seen[2]);
    again.setTitle(back, "A cube again");
    expect(back.rev).toBeGreaterThan(seen[2]);
  });

  it("a version that cannot be written down leaves everything as it was, and says so", async () => {
    const { getSession, mutateCode } = session;
    const { documentStore } = await import("../store/store");
    const s = await getSession("unsaveable-test");
    await mutateCode(s, () => sized(1, "a"), "write program");
    await mutateCode(s, () => broken(sized(1, "a")), "write program");
    const before = { code: s.code, filesId: s.filesId, report: s.report, shown: s.shown, history: s.history.map((h) => ({ ...h })) };
    const fail = vi.spyOn(documentStore, "publish").mockImplementationOnce(() => {
      throw new Error("SQLITE_FULL: database or disk is full");
    });
    const r = await mutateCode(s, () => sized(2, "a"), "write program");
    fail.mockRestore();
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/could not be saved.*as it was/) });
    expect({ code: s.code, filesId: s.filesId, report: s.report, shown: s.shown, history: s.history }).toEqual(before);
    expect(s.shown).toBe(before.shown);
  });

  it("a version the store answers for neither, nor its head after it, is an outage: the copy stays the one held, and the next version is saved", async () => {
    const { getSession, loadedSession, mutateCode } = session;
    const { documentStore } = await import("../store/store");
    const s = await getSession("outage-test");
    await mutateCode(s, () => cube(1), "write program");
    const down = new Error("the store did not answer");
    const failing = [
      vi.spyOn(documentStore, "publish").mockImplementationOnce(() => {
        throw down;
      }),
      vi.spyOn(documentStore, "head").mockImplementationOnce(() => {
        throw down;
      }),
    ];
    const r = await mutateCode(s, () => cube(2), "write program");
    for (const f of failing) f.mockRestore();
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/could not be saved: the store did not answer/) });
    expect(loadedSession("outage-test")).toBe(s);
    expect((await mutateCode(s, () => cube(3), "write program")).ok).toBe(true);
  });

  it("a document restored from disk whose program fails is rendered once, not on every read", async () => {
    const { getSession, ready } = session;
    kept.save("broken-restored", { id: "broken-restored", code: broken(cube(1)), updatedAt: 1 });
    const s = await ready(await getSession("broken-restored"));
    expect(s.report).toMatchObject({ ok: false, error: expect.stringMatching(/at line 4/) });
    const first = s.report;
    await ready(s);
    await ready(s);
    expect(s.report).toBe(first);
    expect(s.shown).toBeUndefined();
  });

  it("after a restart, a program kept for repair is shown beside its last good build, as before the restart", async () => {
    const { getSession, mutateCode } = session;
    const s = await getSession("kept-for-repair");
    await mutateCode(s, () => sized(10), "write program");
    expect((await mutateCode(s, () => broken(sized(20)), "write program")).ok).toBe(false);

    const { getSession: reopen, ready } = await reloaded();
    const restored = await ready(await reopen("kept-for-repair"));
    expect(restored.code).toBe(broken(sized(20)));
    expect(restored.report?.ok).toBe(false);
    expect((restored.shown?.report as CadReport | undefined)?.volume).toBeCloseTo(1000, 6);
    expect(builtVersion(restored).code).toBe(sized(10));
  });

  it("is listed as failed while its program as it stands does not build, after a restart too, until a change builds", async () => {
    const { getSession, mutateCode, listDocuments } = session;
    const id = `listed-failed-${Date.now()}`;
    const s = await getSession(id);
    const state = async (list: typeof listDocuments) => (await list("")).find((d) => d.id === id)?.state;
    await mutateCode(s, () => sized(10), "write program");
    expect(await state(listDocuments)).toBeUndefined();
    expect((await mutateCode(s, () => broken(sized(20)), "write program")).ok).toBe(false);
    expect(await state(listDocuments)).toBe("failed");
    // Not loaded since: as written down.
    const again = await reloaded();
    expect(await state(again.listDocuments)).toBe("failed");
    expect((await again.mutateCode(await again.getSession(id), () => sized(20), "write program")).ok).toBe(true);
    expect(await state(again.listDocuments)).toBeUndefined();
  });

  it("after a restart, a document opens as it was built: its build read back as it was kept, nothing rendered or asked of the box", async () => {
    const { getSession, mutateCode, viewOf } = session;
    const s = await getSession("opened-as-built");
    await mutateCode(s, () => sized(10), "write program");
    const { rev: _, ...before } = await viewOf(s);
    // The build is persisted asynchronously (`outputs.ts` `keepBuild`).
    const { readBuild } = await import("../engine/build/outputs");
    await vi.waitFor(async () => expect(await readBuild(s.shown!.output)).not.toBeNull());

    const { getSession: reopen, ready, viewOf: view } = await reloaded();
    const box = await import("../engine/build/box");
    const runner = await import("../engine/build/runner");
    const asked = [vi.spyOn(box, "run"), vi.spyOn(box, "inBox"), vi.spyOn(runner, "keptRender")];
    const opened = await ready(await reopen("opened-as-built"));
    const { rev: __, ...after } = await view(opened);
    expect(after).toEqual(before);
    for (const spy of asked) {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
  });

  it("after a restart, a document whose build could not be made at its first read is made at a later one, not left with none", async () => {
    const { getSession, mutateCode } = session;
    const s = await getSession("built-after-a-failed-read");
    await mutateCode(s, () => sized(10), "write program");

    const { getSession: reopen, ready } = await reloaded();
    const outputs = await import("../engine/build/outputs");
    const render = await import("../engine/build/render");
    // Its build no longer kept, and the first attempt to make it again failing, as a store that did not answer would.
    const kept = vi.spyOn(outputs, "readBuild").mockResolvedValue(null);
    const failed = vi.spyOn(render, "renderProject").mockRejectedValueOnce(new Error("the store did not answer"));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const again = await reopen("built-after-a-failed-read");
      await expect(ready(again)).rejects.toThrow("the store did not answer");
      // A read half a minute on tries again.
      vi.setSystemTime(Date.now() + 31_000);
      expect(((await ready(again)).report as CadReport | undefined)?.volume).toBeCloseTo(1000, 6);
    } finally {
      vi.useRealTimers();
      kept.mockRestore();
      failed.mockRestore();
    }
  });

  it("a reset baseline moves with accepted revisions, not with sliders, and an undo restores the one it was made under", async () => {
    const { getSession, mutateCode, revert, historyIndex, programOf } = session;
    const s = await getSession("baseline-test");
    await mutateCode(s, () => sized(1, "a"), "write program");
    expect(s.baseline).toMatchObject({ version: 1, label: "write program" });
    // Two drags of one slider, adjustments as the panel makes them: two versions, and neither moves the baseline.
    await mutateCode(s, () => sized(2, "a"), "set a", { coalesce: "drag-1", edit: "adjust" });
    await mutateCode(s, () => sized(3, "a"), "set a", { coalesce: "drag-1", edit: "adjust" });
    await mutateCode(s, () => sized(4, "a"), "set a", { coalesce: "drag-2", edit: "adjust" });
    expect(historyIndex(s).map((h) => h.label)).toEqual(["write program", "set a", "set a"]);
    expect(await programOf(s, 1)).toContain("a = 3");
    expect(s.baseline?.code).toContain("a = 1");
    // The model's next version is accepted: a reset now returns to it.
    await mutateCode(s, () => py(`show(${block("a * 2")})`, "a = 5"), "edit: cube(a)");
    expect(s.baseline).toMatchObject({ version: 4, label: "edit: cube(a)" });
    // Undoing that version puts back the baseline the earlier sliders were adjusting.
    await revert(s, 2);
    expect(s.baseline).toMatchObject({ version: 1, label: "write program" });
  });

  it("a value turned to show a setting stays turned through a revision that carries it along, and a revision that writes a value moves the baseline to it", async () => {
    const { getSession, mutateCode } = session;
    const s = await getSession("baseline-carried-test");
    const program = (end: string, size: number, h: number) => py(`show(Cylinder((size if end == "male" else size + 4) / 2, ${h}))`, `end = "${end}"  # [female, male]\nsize = ${size}`);
    await mutateCode(s, () => program("female", 20, 10), "write main.py");
    // The agent shows the other option, then edits elsewhere: the turned value comes along unwritten.
    await mutateCode(s, () => program("male", 20, 10), "set end", { edit: "adjust" });
    await mutateCode(s, () => program("male", 20, 12), "edit_file main.py");
    expect(s.baseline).toMatchObject({ version: 3, code: program("female", 20, 12) });
    // A size turned and then written over by the next revision is the written one's.
    await mutateCode(s, () => program("male", 30, 12), "set size", { edit: "adjust" });
    await mutateCode(s, () => program("male", 25, 12), "edit_file main.py");
    expect(s.baseline).toMatchObject({ version: 5, code: program("female", 25, 12) });
  });

  it("checks each program's ranges as check_params asks of it, with the verdict in the view, kept while the next runs", async () => {
    const { startChecks, getSession, mutateCode, onChange, viewOf } = await current();
    const s = await getSession("ranges-test");
    await mutateCode(s, () => sized(10, "size", "[5:20]"), "write program");
    const seen: number[] = [];
    const off = onChange(s.id, (d) => seen.push(d.rev));
    const check = startChecks(s);
    // Running: the view says so, and the page hears it start and end.
    expect(await viewOf(s)).toMatchObject({ checking: true });
    expect((await viewOf(s)).panel.sweep).toBeUndefined();
    await check;
    expect(seen).toHaveLength(2);
    expect((await viewOf(s)).checking).toBeUndefined();
    expect((await viewOf(s)).panel.params[0].check).toMatchObject({ ok: true, text: "✓ Builds at 5 and 20" });
    expect((await viewOf(s)).panel.sweep).toMatchObject({ stale: false, sampled: expect.any(String) });
    expect((await viewOf(s)).checks.find((i) => i.id === "sweep")?.title).toBe("Sampled checks passed: 1 parameter");
    // A value turned is another program, which check_params asks of: swept, its verdict the view's.
    await mutateCode(s, () => sized(12, "size", "[5:20]"), "set size");
    const { sweepState } = await import("../cad/checks/sweep");
    const swept = sweepState(s).sweep;
    await startChecks(s);
    expect(sweepState(s).sweep).not.toBe(swept);
    expect((await viewOf(s)).panel.sweep).toMatchObject({ stale: false, sampled: expect.any(String) });
    // A new range is a new shape: checked again, its verdict the one in the view.
    await mutateCode(s, () => sized(12, "size", "[5:30]"), "write program");
    await startChecks(s);
    off();
    expect((await viewOf(s)).panel.sweep).toMatchObject({ stale: false, sampled: expect.any(String) });
    expect((await viewOf(s)).panel.params[0].check?.text).toBe("✓ Builds at 5 and 30");
  });

  it("says the ranges' verdict is of an earlier version once a file the program reads has changed, until the files as they are now are checked", async () => {
    const { startChecks, getSession, mutateCode, viewOf } = await current();
    const { storeFiles } = await import("../store/project");
    const s = await getSession("ranges-files-test");
    const lib = (height: number) => storeFiles("ranges-files-test", new Map([["lib.py", new TextEncoder().encode(`from build123d import *\ndef part(size):\n    return ${block("size", "size", height)}\n`)]]));
    const program = `${HEAD}from lib import part\n\nsize = 10  # [5:20]\n\nshow(part(size))\n`;
    await mutateCode(s, () => program, "write program", { filesId: await lib(2) });
    await startChecks(s);
    expect((await viewOf(s)).panel.sweep).toMatchObject({ stale: false, sampled: expect.any(String) });
    // The library written, the program as it was: the verdict is of the files before.
    await mutateCode(s, () => program, "edit_file lib.py", { filesId: await lib(3) });
    expect((await viewOf(s)).panel.sweep).toEqual({ stale: true });
    expect((await viewOf(s)).checks.find((i) => i.id === "sweep")?.title).toBe("Sampled checks passed: 1 parameter (for an earlier version of the program)");
    await startChecks(s);
    expect((await viewOf(s)).panel.sweep).toMatchObject({ stale: false, sampled: expect.any(String) });
  });

  it("says a fault the ranges' verdict found on an earlier shape of the program, and neither counts it, nor says its count over the controls, nor has Fix send it: the version on screen was not swept", async () => {
    const { startChecks, getSession, mutateCode, viewOf } = await current();
    const { requestNamed } = await import("../commands/requests");
    const s = await getSession("ranges-stale-fault-test");
    // A slider wired to nothing, swept; then the program that uses it, not swept yet.
    await mutateCode(s, () => py(`show(${block(10)})`, "size = 10  # [5:20]"), "write program");
    await startChecks(s);
    expect((await viewOf(s)).problems).toBe(1);
    expect((await viewOf(s)).panel.sweep?.note?.text).toBe("The sampled parameter has a problem at a range end.");
    await mutateCode(s, () => sized(10, "size", "[5:20]"), "use size");
    const view = await viewOf(s);
    expect(view.checks.find((i) => i.param === "size")).toMatchObject({ level: "info", detail: expect.stringMatching(/size is never used.*\(for an earlier version of the program\)\.$/) });
    expect(view.panel.sweep).toEqual({ stale: true });
    expect(view.problems).toBe(0);
    expect(await requestNamed("fix")!.words(s, "")).toEqual({ refused: "The checks flag nothing on this build any more." });
  });

  it("offers Check ranges again after a sweep its time ran out on, which sweeps on: only a whole verdict is said to be sampled", async () => {
    const { startChecks, getSession, mutateCode, viewOf } = await current();
    const { sweepOf } = await import("../cad/checks/sweep");
    const s = await getSession("ranges-partial-test");
    // Ten sliders, more than a sweep given a millisecond renders; a program of its own, so no sweep kept of it is read back.
    const blocks = Array.from({ length: 10 }, (_, i) => `Pos(${i * 12}, 0, 0) * ${block(`b${i}`)}`).join(" + ");
    await mutateCode(s, () => `${py(`show(${blocks})`, Array.from({ length: 10 }, (_, i) => `b${i} = 5  # [2:1:9]`).join("\n"))}# ${Date.now()}\n`, "write program");
    await sweepOf(s, { timeBudgetMs: 1 });
    expect((await viewOf(s)).panel.sweep).toEqual({ stale: false });
    await startChecks(s);
    expect((await viewOf(s)).panel.sweep).toMatchObject({ stale: false, sampled: expect.any(String) });
  });

  it("leaves the advanced settings to whoever asks for them, the panel offering it, and an ask that does not want them is answered by the sweep that took them", async () => {
    const { startChecks, getSession, mutateCode, viewOf } = await current();
    const { sweepOf, sweepState } = await import("../cad/checks/sweep");
    const s = await getSession("ranges-advanced-test");
    await mutateCode(s, () => `${py(`show(${block("size", "size", "tall")})`, "size = 10  # [5:20]\ntall = 4  # [2:8] advanced")}# ${Date.now()}\n`, "write program");
    await startChecks(s);
    const before = (await viewOf(s)).panel;
    expect([before.sweep?.unswept, before.params.map((p) => p.check?.track)]).toEqual([true, [{ built: [5, 20], swept: [5, 20] }, undefined]]);
    await startChecks(s, { advanced: true });
    const { panel } = await viewOf(s);
    expect([panel.sweep?.unswept, panel.params[1].check?.track]).toEqual([undefined, { built: [2, 8], swept: [2, 8] }]);
    expect(await sweepOf(s)).toBe(await sweepState(s).sweep!.report);
  });

  it("says every option of a choice builds only once the sweep has built every one", async () => {
    const { startChecks, getSession, mutateCode, viewOf } = await current();
    const { sweepOf } = await import("../cad/checks/sweep");
    const s = await getSession("ranges-choice-test");
    // Forty options, more than a sweep given a millisecond builds, each a box of its own width.
    const options = Array.from({ length: 40 }, (_, i) => "a".repeat(i + 1));
    await mutateCode(s, () => `${py(`show(${block("10 + len(shape)")})`, `shape = "a"  # [${options.join(", ")}]`)}# ${Date.now()}\n`, "write program");
    await sweepOf(s, { timeBudgetMs: 1 });
    expect((await viewOf(s)).panel.params[0].check?.text).toMatch(/^✓ Builds at "aa"/);
    await startChecks(s);
    expect((await viewOf(s)).panel.params[0].check?.text).toBe("✓ Every option builds");
  });

  it("sweeps a program's ranges in check_params' time, made ahead after a version or asked for by Check ranges", async () => {
    const { startChecks, getSession, mutateCode } = await current();
    const { sweepState, ASKED_SWEEP_MS } = await import("../cad/checks/sweep");
    const s = await getSession("ranges-asked-test");
    // A program of its own, so no sweep another test kept of it is read back.
    await mutateCode(s, () => sized(10, "asked", "[5:20]"), "write program");
    await startChecks(s);
    expect((await sweepState(s).sweep!.report).budgetMs).toBe(ASKED_SWEEP_MS);
  });

  it("keeps the documents when the module is evaluated again", async () => {
    const { getSession } = await reevaluated();
    const s = await getSession("reevaluated-test");
    const again = await reevaluated();
    expect(await again.getSession("reevaluated-test")).toBe(s);
  });

  it("tags an agent turn's versions and reverts the whole turn at once", async () => {
    const { getSession, historyIndex, mutateCode, revertTurn, withSession } = session;
    const s = await getSession("turn-test");

    // A hand edit belongs to no turn.
    await mutateCode(s, () => cube(10), "write program");
    expect(historyIndex(s).map((h) => h.turn)).toEqual([undefined]);
    // Everything an agent turn writes carries its id, however it is issued:
    // bound to the request, or named on the edit itself.
    await withSession(s, async () => {
      await mutateCode(s, () => cube(20), "rewrite program");
      await mutateCode(s, () => cube(30), "edit: 30");
    }, "turn-a");
    await mutateCode(s, () => cube(40), "edit: 40", { work: "turn-b" });
    expect(historyIndex(s).map((h) => h.turn)).toEqual([undefined, "turn-a", "turn-a", "turn-b"]);
    expect((s.report as CadReport | null)?.volume).toBeCloseTo(64000, 6);

    // Reverting turn A restores the version before its first entry and is
    // itself a plain revert in the history, with no turn of its own.
    const r = await revertTurn(s, "turn-a");
    expect(r.ok).toBe(true);
    expect((r as CadReport).volume).toBeCloseTo(1000, 6);
    expect(s.code).toBe(cube(10));
    expect(historyIndex(s).map((h) => h.label)).toEqual(["write program", "rewrite program", "edit: 30", "edit: 40", "revert to #1"]);
    expect(historyIndex(s)[4].turn).toBeUndefined();

    // A turn that wrote nothing, or wrote the very first version, has nothing to go back to.
    expect((await revertTurn(s, "no-such-turn")).ok).toBe(false);
    const t = await getSession("turn-first-test");
    await mutateCode(t, () => cube(5), "write program", { work: "turn-c" });
    expect((await revertTurn(t, "turn-c")).ok).toBe(false);
    expect(t.code).toBe(cube(5));
  });

  it("keeps the title written down and lists it", async () => {
    const { getSession, listDocuments, mutateCode, setTitle } = session;
    const s = await getSession("titled-test");
    await mutateCode(s, () => cube(5), "write program");
    setTitle(s, "Small cube");
    expect((await listDocuments()).find((d) => d.id === "titled-test")?.title).toBe("Small cube");
    expect(kept.load("titled-test")?.title).toBe("Small cube");
    // One written down empty, as set_title once wrote a title of only spaces, reads as none, as the list reads it.
    kept.save("untitled-test", { id: "untitled-test", rev: 1, code: cube(5), title: "", updatedAt: 1 });
    expect((await getSession("untitled-test")).title).toBeUndefined();
  });

  it("lists the example a document was opened from", async () => {
    const { listDocuments } = session;
    kept.save("example-listed", { id: "example-listed", rev: 1, code: cube(5), example: "wall-bracket", updatedAt: 1 });
    expect((await listDocuments()).find((d) => d.id === "example-listed")?.example).toBe("wall-bracket");
  });

  it("lists a document that has work but no program yet, and not a blank one", async () => {
    const { getSession, listDocuments, saveDraft } = session;
    const { storeFiles } = project;
    await getSession("blank-test");
    const s = await getSession("import-test");
    await saveDraft(s, { code: "", filesId: await storeFiles("import-test", new Map([["part.stl", new Uint8Array([1])]])), at: Date.now() });
    const ids = (await listDocuments()).map((d) => d.id);
    expect(ids).toContain("import-test");
    expect(ids).not.toContain("blank-test");
  });

  it("finds documents by title or program, in any case", async () => {
    const { getSession, listDocuments, mutateCode, setTitle } = session;
    const s = await getSession("search-test");
    await mutateCode(s, () => sized(17, "spur_gear_teeth"), "write program");
    setTitle(s, "Drive wheel");
    const ids = async (q: string) => (await listDocuments(q)).map((d) => d.id);
    expect(await ids("drive")).toEqual(["search-test"]);
    expect(await ids("SPUR_GEAR")).toEqual(["search-test"]);
    expect(await ids("no such text")).toEqual([]);
  });

  it("deletes a document from memory and from where it is kept", async () => {
    const { deleteDocument, getSession, listDocuments, mutateCode } = await current();
    const s = await getSession("delete-test");
    await mutateCode(s, () => cube(3), "write program");
    expect(await deleteDocument("delete-test")).toBeUndefined();
    expect(kept.load("delete-test")).toBeNull();
    expect((await listDocuments()).map((d) => d.id)).not.toContain("delete-test");
    expect((await getSession("delete-test")).code).toBe("");
  });

  it("duplicates the latest version with its files as a new document, which outlives the original", async () => {
    const { deleteDocument, duplicateDocument, getSession, mutateCode, setPrintChoices, setTitle } = session;
    const { storeFiles } = project;
    const s = await getSession("duplicate-test");
    const filesId = await storeFiles("duplicate-test", LIBRARY);
    await mutateCode(s, () => USES_LIBRARY, "write program", { filesId });
    setTitle(s, "Block");
    const printChoices = { process: "0.16mm Optimal @BBL A1", changed: { wall_loops: "4" } };
    await setPrintChoices(s, printChoices);
    // A program kept for repair is not a version, and stays behind.
    await mutateCode(s, () => broken(USES_LIBRARY), "write program");

    expect(await duplicateDocument("no-such-document")).toEqual({ ok: false, error: expect.any(String) });
    const r = await duplicateDocument("duplicate-test");
    if (!r.ok) throw new Error(r.error);
    const copy = r.session;
    expect(copy.id).not.toBe("duplicate-test");
    expect(copy.title).toBe("Block copy");
    expect(copy.history).toHaveLength(1);
    expect(copy.code).toBe(USES_LIBRARY);
    expect((copy.report as CadReport | null)?.volume).toBeCloseTo(64, 6);
    expect(copy.printChoices).toEqual(printChoices);

    // Read back after a restart with the original gone, it still builds from its own files, and prints as it was set to.
    await deleteDocument("duplicate-test");
    const restarted = await reloaded();
    const again = await restarted.ready(await restarted.getSession(copy.id));
    expect((again.report as CadReport | null)?.volume).toBeCloseTo(64, 6);
    expect(again.printChoices).toEqual(printChoices);
  });

  it("leaves no document behind for an example that did not open, whether its build failed or could not run", async () => {
    const { listDocuments } = session;
    const { openExample } = await import("./examples");
    const render = await import("../engine/build/render");
    const failed = vi.spyOn(render, "renderProject").mockResolvedValueOnce({ report: { ok: false, error: "the build ran out of its time", diagnostics: [] } });
    expect(await openExample("wall-bracket", "example-failed")).toEqual({ ok: false, error: "the build ran out of its time" });
    failed.mockRestore();
    const thrown = vi.spyOn(render, "renderProject").mockRejectedValueOnce(new Error("the box did not answer"));
    await expect(openExample("wall-bracket", "example-thrown")).rejects.toThrow("the box did not answer");
    thrown.mockRestore();
    const listed = (await listDocuments("")).map((d) => d.id);
    for (const id of ["example-failed", "example-thrown"]) expect([id, kept.load(id), listed.includes(id)]).toEqual([id, null, false]);
  });

  it("keeps the copy it makes in memory while its files are named the copy's, however many other documents are read meanwhile", async () => {
    const { duplicateDocument, getSession, loadedSession, mutateCode } = session;
    const s = await getSession("duplicate-held");
    const filesId = await project.storeFiles("duplicate-held", LIBRARY);
    await mutateCode(s, () => USES_LIBRARY, "write program", { filesId });
    let arrived = () => {};
    const naming = new Promise<void>((resolve) => (arrived = resolve));
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const copying = duplicateDocument("duplicate-held", {
      placed: async () => {
        arrived();
        await held;
      },
    });
    await naming;
    for (let i = 0; i < 64; i++) await getSession(`duplicate-held-other-${i}`);
    release();
    const r = await copying;
    if (!r.ok) throw new Error(r.error);
    expect(loadedSession(r.session.id)).toBe(r.session);
  });
});

describe("the history in the store", () => {
  it("keeps labels, turns, authors, the draft and the baseline across a reload", async () => {
    const { getSession, mutateCode, saveDraft, withAuthor, historyIndex } = session;
    const s = await getSession("reload-test");
    // A version tagged with a turn id on the edit itself.
    await mutateCode(s, () => cube(1), "write main.py", { work: "turn-1" });
    await withAuthor({ harness: "Codex", model: "gpt-6", effort: "high" }, () => mutateCode(s, () => cube(2), "edit\nover two lines  "));
    await mutateCode(s, () => cube(3), "set size");
    // The revert puts back the baseline version 1 was made under.
    await session.revert(s, 0);
    await saveDraft(s, { code: broken(cube(4)), at: Date.now(), turn: "turn-2" });
    const before = { history: historyIndex(s), baseline: s.baseline, code: s.code, draft: s.draft };
    expect(before.history.map((h) => h.label)).toEqual(["write main.py", "edit over two lines", "set size", "revert to #1"]);
    expect(before.baseline).toMatchObject({ version: 1 });
    expect(kept.history("reload-test").versions.map((v) => v.label)).toEqual(["write main.py", "edit over two lines", "set size", "revert to #1"]);

    const again = await reloaded();
    const back = await again.getSession("reload-test");
    expect(again.historyIndex(back)).toEqual(before.history);
    expect(await Promise.all(back.history.map((_, i) => again.programOf(back, i)))).toEqual([cube(1), cube(2), cube(3), cube(1)]);
    expect(back.baseline).toEqual(before.baseline);
    expect(back.code).toBe(before.code);
    expect(back.draft).toEqual(before.draft);
  });

  it("keeps the date it last changed when it is opened, read over MCP and listed, and a change dates it", async () => {
    const { getSession, keepKnown, listDocuments, setTitle } = session;
    const listed = async () => (await listDocuments()).find((d) => d.id === "dated-test")?.updatedAt;
    kept.save("dated-test", { id: "dated-test", rev: 1, code: cube(1), updatedAt: 1000 });
    const s = await getSession("dated-test");
    // A tool's call over MCP opens it and writes down what it knew, as list_documents' next call reads it.
    await keepKnown(s, "a tool", { versions: 0 });
    await getSession("dated-test");
    expect([s.updatedAt, await listed()]).toEqual([1000, 1000]);
    setTitle(s, "Dated");
    await vi.waitFor(async () => expect(await listed()).toBeGreaterThan(1000));
  });

  it("makes one stored version per slider gesture", async () => {
    const { getSession, mutateCode } = session;
    const s = await getSession("gesture-test");
    await mutateCode(s, () => sized(1, "a"), "write program");
    for (const a of [2, 3, 4]) await mutateCode(s, () => sized(a, "a"), "set a", { coalesce: "g1" });
    expect(kept.history("gesture-test").versions.map((v) => v.label)).toEqual(["write program", "set a"]);
    for (const a of [5, 6]) await mutateCode(s, () => sized(a, "a"), "set a", { coalesce: "g2" });
    expect(kept.history("gesture-test").versions.map((v) => v.label)).toEqual(["write program", "set a", "set a"]);
  });

  it("takes the latest version as the project when the JSON was not written after it", async () => {
    const { getSession, mutateCode } = session;
    const s = await getSession("stale-head-test");
    await mutateCode(s, () => cube(1), "write program");
    const stale = kept.load("stale-head-test") as { updatedAt: number };
    await mutateCode(s, () => cube(2), "write program");
    // As if the process died between the repository and the JSON.
    kept.save("stale-head-test", stale);
    const again = await reloaded();
    const back = await again.getSession("stale-head-test");
    expect(back.history).toHaveLength(2);
    expect(back.code).toBe(cube(2));
  });

  it("refuses a version when another process moved the history meanwhile, reads it again, and keeps that copy the one held", async () => {
    const { getSession, loadedSession, mutateCode, setTitle, withDocument } = session;
    const s = await getSession("moved-test");
    await mutateCode(s, () => cube(1), "write program");
    const other = await reloaded();
    const elsewhere = await other.getSession("moved-test");
    expect((await other.mutateCode(elsewhere, () => cube(5), "from elsewhere")).ok).toBe(true);
    // Two changes queued on the stale copy, and the document read again between them, as whoever the first answers does.
    const refused = mutateCode(s, () => cube(2), "write program");
    const reread = withDocument(s, () => getSession("moved-test"));
    const behind = mutateCode(s, () => cube(3), "write program");
    expect(await refused).toMatchObject({ ok: false, error: expect.stringMatching(/another process/) });
    expect(await behind).toMatchObject({ ok: false, error: expect.stringMatching(/no longer current/) });
    expect(s.history).toHaveLength(1);
    const fresh = await reread;
    expect(fresh).not.toBe(s);
    expect(fresh.history.map((h) => h.label)).toEqual(["write program", "from elsewhere"]);
    // The copy read again stays the one held, and nothing more is written through the stale one.
    expect(loadedSession("moved-test")).toBe(fresh);
    expect(() => setTitle(s, "From the stale copy")).toThrow(/no longer current/);
  });

  it("through a copy found stale, a turn's step is told it can save nothing more, a hand edit is refused in its report, and no file is added to the workspace", async () => {
    const { getSession, mutateCode, saveDraft, withSession } = session;
    // This process's, which the stale copy stays in.
    const draft = await import("../commands/draft");
    const { putFile } = await import("../commands/addfile");
    const s = await getSession("stale-workspace-test");
    await mutateCode(s, () => cube(1), "write program");
    await saveDraft(s, { code: cube(4), at: Date.now() });
    const other = await reloaded();
    expect((await other.mutateCode(await other.getSession("stale-workspace-test"), () => cube(5), "from elsewhere")).ok).toBe(true);
    expect(await mutateCode(s, () => cube(2), "write program")).toMatchObject({ ok: false, error: expect.stringMatching(/another process/) });
    // A turn's step on it changed the workspace.
    writeFileSync(join(await draft.openWorkspace(s), "main.py"), cube(6));
    expect(await withSession(s, () => draft.buildIfChanged(s, "write main.py"))).toMatchObject({ ok: false, error: expect.stringMatching(/nothing more this turn makes can be saved/) });
    expect(await draft.editProgram(s, async () => ({ code: cube(3) }), "set size")).toMatchObject({ ok: false, error: expect.stringMatching(/no longer current/) });
    expect(await putFile(s, "assets/note.txt", new TextEncoder().encode("a note"))).toEqual({ refused: expect.stringMatching(/no longer current/) });
    expect(existsSync(join(draft.workspaceDir(s.id), "assets", "note.txt"))).toBe(false);
  });
});

describe("what the document's driver keeps on it", () => {
  // The agent's, as a document written before the core stopped reading them holds them: a finished turn with its render time, one running on a coding agent, one from before outcomes had reasons, the queue, a summary whose keys are in the order an older write left them, a coding agent's sessions, the model and effort.
  const BAG = {
    turns: [
      { turn: "turn-1", model: "local-proxy/claude-opus-5-5", effort: "high", startedAt: 1000, state: "completed", endedAt: 2000, usage: { inputTokens: 10, outputTokens: 5 }, builds: 1, renderMs: 120, sweepMs: 40 },
      { turn: "turn-2", model: "local-proxy/gemini-3.8-flash", startedAt: 2100, state: "error", quota: true },
      { turn: "turn-3", model: "acp/claude/opus", agent: "Claude Code", startedAt: 3000, state: "running" },
    ],
    queued: [{ id: "q-1", text: "make it red", at: 3500 }],
    compaction: { summary: "A 10 mm cube so far.", at: 2040 },
    acp: { agent: "claude", session: "acp-1", earlier: [{ agent: "codex", session: "acp-0", until: 900 }] },
    model: "acp/claude/opus",
    effort: "high",
  };

  it("goes back down as it came up through a version and a name, with no driver to read it", async () => {
    const { driver, NONE, registerDriver } = await import("./driver");
    const prev = driver();
    registerDriver(NONE);
    try {
      kept.save("bag-test", { id: "bag-test", rev: 1, code: "", ...BAG, updatedAt: 1 });
      const s = await session.getSession("bag-test");
      expect((await session.mutateCode(s, () => cube(2), "write program")).ok).toBe(true);
      session.setTitle(s, "Kept");
      const back = kept.load("bag-test")!;
      expect(back).toMatchObject({ code: cube(2), title: "Kept" });
      expect(Object.keys(BAG).map((key) => JSON.stringify(back[key]))).toEqual(Object.values(BAG).map((value) => JSON.stringify(value)));
    } finally {
      registerDriver(prev);
    }
  });
});

describe("document keys kept on a document", () => {
  it("is read back as written, said in the view after the summary line, written down after the title, not copied, and gone with the document", async () => {
    const { removeDocument } = await import("../routes/api/-remove");
    kept.save("keyed-test", { id: "keyed-test", rev: 1, code: "", ticked: ["plate 1"], updatedAt: 1 });
    const s = await session.getSession("keyed-test");
    expect(s.ticked).toEqual(["plate 1"]);
    expect((await session.mutateCode(s, () => cube(2), "write program")).ok).toBe(true);
    session.setTitle(s, "Noted");
    const view = (await session.viewOf(s)) as unknown as Record<string, unknown>;
    expect([Object.keys(view)[Object.keys(view).indexOf("line") + 1], view.ticked]).toEqual(["ticked", ["plate 1"]]);
    const written = Object.keys(kept.load("keyed-test")!);
    expect(written[written.indexOf("title") + 1]).toBe("ticked");
    const copy = await session.duplicateDocument("keyed-test");
    expect(copy.ok && copy.session.ticked).toBeUndefined();
    await session.setTicked(s, undefined);
    expect(kept.load("keyed-test")!.ticked).toBeUndefined();
    expect(await removeDocument("keyed-test")).toBeUndefined();
    expect(kept.load("keyed-test")).toBeNull();
  });

  it("drops blobs kept beside a document when the document is removed, and treats an unknown key on a blank document as not worked", async () => {
    const [{ removeDocument }, { getBlob, putBlob }] = await Promise.all([import("../routes/api/-remove"), import("../store/blobs")]);
    kept.save("sheet-off-test", { id: "sheet-off-test", rev: 1, code: "", unknownKey: { n: 1 }, updatedAt: 1 });
    await putBlob("sheets/sheet-off-test/1/top.jpg", new Uint8Array([1, 2, 3]));
    expect((await session.listDocuments()).map((d) => d.id)).not.toContain("sheet-off-test");
    expect(await removeDocument("sheet-off-test")).toBeUndefined();
    expect(await getBlob("sheets/sheet-off-test/1/top.jpg")).toBeNull();
  });

  it("preserves unknown keys on disk while leaving them out of the view", async () => {
    kept.save("unkeyed-test", { id: "unkeyed-test", rev: 1, code: "", note: "kept", updatedAt: 1 });
    const s = await session.getSession("unkeyed-test");
    expect("note" in (await session.viewOf(s))).toBe(false);
    expect((await session.mutateCode(s, () => cube(2), "write program")).ok).toBe(true);
    await session.setTitle(s, "Kept");
    const saved = kept.load("unkeyed-test");
    expect(saved).toMatchObject({ title: "Kept", note: "kept" });
  });

  it("rebuildAtStart uses listDocs().built without calling loadDoc on unbuilt documents", async () => {
    kept.save("unbuilt-startup-test", { id: "unbuilt-startup-test", rev: 1, code: cube(2), updatedAt: 1 });
    const prev = process.env.APP_AHEAD;
    delete process.env.APP_AHEAD;
    const loads = vi.spyOn(kept, "load");
    try {
      await session.rebuildAtStart();
      expect(loads.mock.calls.map(([id]) => id)).not.toContain("unbuilt-startup-test");
    } finally {
      loads.mockRestore();
      if (prev === undefined) delete process.env.APP_AHEAD;
      else process.env.APP_AHEAD = prev;
    }
  });
});

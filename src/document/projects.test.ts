import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { outsideRun, runSignal, startRun, withRun } from "@platform/agent/turn/run.ts";
import { linkSettingsOf } from "../cad/build123d/program";
import { block, cube, py, sized } from "../cad/build123d/programs.testing";
import { handEdit } from "../commands/build";
import { unmetIn } from "../commands/gate";
import { openWorkspace } from "../commands/workspace";
import { cannotRender } from "../engine/build/runner";
import { registerStopSignal } from "../engine/build/stop";
import { filesOf, storeFiles } from "../store/project";
import { settingSaid } from "../shared/types";
import { installed } from "../testing/restart";
import { changeFiles } from "../commands/draft";
import { correctSize, sizesOf } from "../cad/measure/measurements";
import { drop, setPrinted } from "./store";
import { compareVersions } from "./changes";
import { renamePart } from "../commands/rename";
import { driver, registerDriver } from "./driver";
import { linkedNames, linksOfVersion, onRebuilt, type Rebuilt, renamedLinks } from "./links";
import { addPart, changePart, leaveProject, makeProject, memberOf, projectOf, projectView } from "./projects";
import { actingFor, deleteDocument, getSession, letGo, listDocuments, mutateCode, newDocument, onChange, programOf, revert, saveDraft, type Session, viewOf, withDocument, withSession } from "./session";

await installed();

describe("the parts a program links", () => {
  it("are each part(\"name\") it calls with the name written out, outside its comments and strings", () => {
    const code = `case = part("bottom-case")\nplate = part('plate', "stab")\n# old = part("tray")\ns = "# part(\\"x\\")"\nkey = part(name="touch-id")\nmine = self.part("no")\necho('part("lid")')\nwhich = part(name)\n`;
    expect(linkedNames(code)).toEqual(["bottom-case", "plate", "touch-id"]);
  });

  it("are read at the values each call writes out, each setting once; a value not written out is none the app reads", async () => {
    const code = `a = part("tray", width=40, deep=True, finish="matte")\nb = part("tray", "lid", width=40.0, deep=True, finish="matte")\nc = part(name="case", sizes=[1, 2])\nd = part("tray", width=w)\ne = part("tray")\nf = part("tray", **more)\ng = part("tray", flat=1)\nassert part("tray", flat=True).volume > 0\n`;
    expect(await linkSettingsOf(code)).toEqual([
      { name: "tray", params: { width: 40, deep: true, finish: "matte" } },
      { name: "case", params: { sizes: [1, 2] } },
      { name: "tray", params: { flat: 1 } },
      { name: "tray", params: { flat: true } },
    ]);
    expect(settingSaid({ width: 40, deep: true, finish: "matte, dark", sizes: [1, 2] })).toBe(`width=40, deep=True, finish="matte, dark", sizes=[1, 2]`);
  });

  it("are renamed where the name is written out, and nowhere else", () => {
    const code = `c = part("bottom-case")\nplate = part('bottom-case', "stab")\n# part("bottom-case") stays\ns = "part(\\"bottom-case\\")"\nkey = part(name="bottom-case")\nnext = part("bottom-case-2")\nmine = self.part("bottom-case")\n`;
    expect(renamedLinks(code, { "bottom-case": "case" })).toBe(`c = part("case")\nplate = part('case', "stab")\n# part("bottom-case") stays\ns = "part(\\"bottom-case\\")"\nkey = part(name="case")\nnext = part("bottom-case-2")\nmine = self.part("bottom-case")\n`);
  });
});

/** The next rebuild of `part` that what it links sets off. */
const rebuiltNext = (part: Session): Promise<Rebuilt> =>
  new Promise((done) => {
    const stop = onRebuilt((r) => {
      if (r.part.id !== part.id) return;
      stop();
      done(r);
    });
  });

const LEADS_TURN = "the-lead's-turn";
const LEAD = { harness: "Claude Code", model: "acp/claude/opus" };

/** `fn` as the lead's turn on project `p`, which the documents' driver says `LEAD` runs, called from its agent over MCP. */
async function asTheLead<T>(p: Session, fn: () => Promise<T>): Promise<T> {
  const base = driver();
  registerDriver({ ...base, work: (s, id) => (id === LEADS_TURN ? { by: LEAD, ended: false } : base.work(s, id)) });
  try {
    return await actingFor(p.id, LEADS_TURN, () => withSession(p, fn));
  } finally {
    registerDriver(base);
  }
}

/** An id for a project's document that comes before any other's (uuids), so a rename takes it first (commands/rename.ts holdingAll). */
const first = () => `0000000000000000${randomUUID().replaceAll("-", "")}`;

/** `start`, while `s` is held, and `meanwhile` done as it waits for it; then what `start` comes to. */
async function waitingOn<T>(s: Session, start: () => Promise<T>, meanwhile: () => Promise<unknown>): Promise<T> {
  let release!: () => void;
  const holding = withDocument(s, () => new Promise<void>((done) => (release = done)));
  const started = start();
  await new Promise((done) => setTimeout(done, 50));
  await meanwhile();
  release();
  await holding;
  return started;
}

/** A measurements.json with one size, `w`, measured as `mm`. */
const measurements = (mm: number) => new TextEncoder().encode(JSON.stringify({ sheets: [{ sheet: 1, steps: [{ id: "w", kind: "number", values: [mm] }] }] }));

/** A new project, with a part of each role; its document's id `id` where one is given. */
async function project(id?: string): Promise<{ project: Session; block: Session; tray: Session }> {
  const project = await newDocument(id);
  await makeProject(project);
  const one = await addPart(project, { title: "Block", role: "reference" });
  const two = await addPart(project, { title: "Tray", role: "printed" });
  if ("refused" in one || "refused" in two) throw new Error("not made");
  return { project, block: one.part, tray: two.part };
}

describe("a project", () => {
  it("keeps its parts in order, each named once, and lists them while they are empty", async () => {
    const { project: p, block: b, tray } = await project();
    expect(p.members?.map((m) => [m.name, m.role])).toEqual([
      ["block", "reference"],
      ["tray", "printed"],
    ]);
    expect(await addPart(p, { title: "block", role: "printed" })).toEqual({ refused: expect.stringContaining("named block already") });
    expect((await projectOf(tray.id))?.id).toBe(p.id);
    expect(await projectView(b)).toEqual({ partOf: { id: p.id, member: { id: b.id, name: "block", role: "reference" } } });
    const listed = await listDocuments();
    expect(listed.find((d) => d.id === p.id)?.members?.length).toBe(2);
    expect(listed.find((d) => d.id === tray.id)?.partOf).toBe(p.id);
  });

  it("ends its lead's turn with its plan written and no assembly yet, held to no build", async () => {
    const { project: p } = await project();
    await saveDraft(p, { code: "", filesId: await storeFiles(p.id, new Map([["PROJECT.md", new TextEncoder().encode("# Plan\n")]])), at: Date.now() });
    expect((await unmetIn(p, new Set())).unmet).toEqual([]);
  });
});

describe.skipIf(cannotRender())("a part linked by another", () => {
  it("is built against, its version kept with the build, and a new version of it rebuilds the part that links it", async () => {
    const { block: b, tray } = await project();
    expect((await mutateCode(b, () => cube(10), "block")).ok).toBe(true);
    const tray_ = py(`tray = ${block(30, 30, 4)} - part("block")\ntray.label = "tray"\nshow(tray)`);
    const made = await mutateCode(tray, () => tray_, "tray");
    expect(made.ok, made.error).toBe(true);
    expect(tray.history.at(-1)?.links).toEqual([expect.objectContaining({ name: "block", doc: b.id, number: 1 })]);
    const heard = new Promise<Rebuilt>((done) => {
      const stop = onRebuilt((r) => {
        if (r.part.id !== tray.id) return;
        stop();
        done(r);
      });
    });
    expect((await mutateCode(b, () => cube(12), "bigger block")).ok).toBe(true);
    expect((await heard).outcome).toBe("built");
    const now = await getSession(tray.id);
    expect(now.history.at(-1)?.label).toBe("rebuilt against block v2");
    expect(now.history.at(-1)?.links?.[0]?.number).toBe(2);
  });

  it("says which part is missing, and refuses a loop", async () => {
    const { block: b, tray } = await project();
    const none = await mutateCode(tray, () => py(`show(part("lid"))`), "lid");
    expect(none.error).toContain("its parts are block");
    const early = await mutateCode(tray, () => py(`show(part("block"))`), "early");
    expect(early.error).toContain("has no good build yet");
    expect((await mutateCode(b, () => cube(10), "block")).ok).toBe(true);
    expect((await mutateCode(tray, () => py(`show(part("block"))`), "tray")).ok).toBe(true);
    const loop = await mutateCode(b, () => py(`show(part("tray"))`), "loop");
    expect(loop.error).toContain("makes a loop");
  });
});

describe.skipIf(cannotRender())("a part linked at other values", () => {
  it("is that part built at them and kept, each reading recorded, built again with the part's new version, a printed part keeping its own", async () => {
    const { block: b, tray } = await project();
    expect((await mutateCode(b, () => sized(10, "size", "[5:30]"), "block")).ok).toBe(true);
    const fitted = py(`small = part("block")\nbig = part("block", size=20)\nassert big.bounding_box().size.X > 19.9 and small.bounding_box().size.X < 15\nshow(${block(40, 40, 4)} - big)`);
    const made = await mutateCode(tray, () => fitted, "tray");
    expect(made.ok, made.error).toBe(true);
    expect(tray.history.at(-1)?.links?.map((l) => [l.name, l.number, l.params])).toEqual([
      ["block", 1, undefined],
      ["block", 1, { size: 20 }],
    ]);
    const was = tray.history.at(-1)!.links![1]!.output;
    // Built again as it was, from what it recorded.
    expect((await mutateCode(tray, () => fitted, "tray again")).ok).toBe(true);
    expect(tray.history.at(-1)?.links?.[1]?.output).toBe(was);
    const heard = rebuiltNext(tray);
    // Wider at every value, so at size=20 too.
    expect((await mutateCode(b, () => py(`show(${block("size + 2", "size", "size")})`, "size = 12  # [5:40]"), "block v2")).ok).toBe(true);
    expect((await heard).outcome).toBe("built");
    const now = await getSession(tray.id);
    expect(now.history.at(-1)?.links?.map((l) => [l.number, l.params])).toEqual([
      [2, undefined],
      [2, { size: 20 }],
    ]);
    // Each version built again at size=20 against the block it recorded, the two compared.
    const compared = await compareVersions(now, now.history.length - 1, now.history.length - 2, { builds: true });
    if ("refused" in compared) throw new Error(compared.refused);
    const said = compared.builds?.lines.join("\n") ?? "";
    expect(said).not.toContain("does not build again");
    expect(said).toMatch(/volume|mm³/);
    await setPrinted(now);
    const printed = rebuiltNext(tray);
    expect((await mutateCode(b, () => sized(14, "size", "[5:40]"), "block v3")).ok).toBe(true);
    expect((await printed).outcome).toBe("printed");
  });

  it("marks bought what the part marks bought at them, which its own build may not make, as made and as recorded", async () => {
    const { project: p, tray } = await project();
    const pinned = py(`body = ${block(20, 20, 5)}\nbody.label = "body"\npin = Cylinder(1, 10)\npin.label = "pin"\npin.bought = True\nshow(*([body, pin] if with_pin else [body]))`, "with_pin = False");
    expect((await mutateCode(tray, () => pinned, "tray")).ok).toBe(true);
    const made = await mutateCode(p, () => py(`show(part("tray", with_pin=True))`), "assembly");
    expect(made.ok, made.error).toBe(true);
    expect((p.shown?.read.made as { bought?: number } | undefined)?.bought).toBe(1);
    const recorded = await linksOfVersion(p, p.history.length - 1, await programOf(p, p.history.length - 1));
    expect(JSON.parse(recorded!.about).parts.tray.settings).toEqual([{ params: { with_pin: true }, file: expect.any(String), bought: ["pin"] }]);
    expect(recorded?.key).toBe(p.shown?.linked?.key);
  });

  it("is refused at a name no slider has, a value past its range, and a value not written out", async () => {
    const { block: b, tray } = await project();
    expect((await mutateCode(b, () => sized(10, "size", "[5:30]"), "block")).ok).toBe(true);
    expect((await mutateCode(tray, () => py(`show(part("block", width=20))`), "width")).error).toContain(`part("block", width=20): no parameter named width; main.py has size`);
    expect((await mutateCode(tray, () => py(`show(part("block", size=50))`), "too big")).error).toContain(`part("block", size=50): size: 50 is outside its range, 5 to 30`);
    expect((await mutateCode(tray, () => py(`n = 20\nshow(part("block", size=n))`), "unread")).error).toContain("where the call writes each out");
  });
});

describe.skipIf(cannotRender())("a project's rebuilds", () => {
  /** A project whose tray, printed, is cut from its block, reference, both built; its document's id `id` where one is given. */
  async function linked(id?: string): Promise<{ project: Session; block: Session; tray: Session }> {
    const made = await project(id);
    expect((await mutateCode(made.block, () => cube(10), "block")).ok).toBe(true);
    expect((await mutateCode(made.tray, () => py(`tray = ${block(30, 30, 4)} - part("block")\ntray.label = "tray"\nshow(tray)`), "tray")).ok).toBe(true);
    return made;
  }

  it("leave a printed part as it was printed, and say so", async () => {
    const { block: b, tray } = await linked();
    // A machine's clock may be set back between a version and its print.
    const clock = vi.spyOn(Date, "now").mockReturnValue(tray.history.at(-1)!.at - 5);
    await setPrinted(tray).finally(() => clock.mockRestore());
    const heard = rebuiltNext(tray);
    expect((await mutateCode(b, () => cube(12), "bigger block")).ok).toBe(true);
    expect((await heard).outcome).toBe("printed");
    expect((await getSession(tray.id)).history).toHaveLength(1);
  });

  it("change nothing where the part that links no longer builds, and say why", async () => {
    const { block: b, tray } = await linked();
    const strict = py(`b = part("block")\nassert b.bounding_box().size.X < 11, "the block outgrew the tray"\ntray = ${block(30, 30, 4)} - b\ntray.label = "tray"\nshow(tray)`);
    expect((await mutateCode(tray, () => strict, "strict tray")).ok).toBe(true);
    const heard = rebuiltNext(tray);
    expect((await mutateCode(b, () => cube(12), "bigger block")).ok).toBe(true);
    const r = await heard;
    expect(r.outcome).toBe("failed");
    expect(r.error).toContain("outgrew");
    expect((await getSession(tray.id)).history.at(-1)?.label).toBe("strict tray");
  });

  it("give the part that links a new build on screen, which its view names anew", async () => {
    const { block: b, tray } = await linked();
    const was = (await viewOf(tray)).build;
    const heard = rebuiltNext(tray);
    expect((await mutateCode(b, () => cube(12), "bigger block")).ok).toBe(true);
    expect((await heard).outcome).toBe("built");
    expect((await viewOf(await getSession(tray.id))).build).not.toBe(was);
  });

  it("compare a rebuilt version with the one before, each built against what it was", async () => {
    const { block: b, tray } = await linked();
    const heard = rebuiltNext(tray);
    expect((await mutateCode(b, () => cube(12), "bigger block")).ok).toBe(true);
    await heard;
    const now = await getSession(tray.id);
    const compared = await compareVersions(now, 1, 0, { builds: true });
    if ("refused" in compared) throw new Error(compared.refused);
    expect(compared.patches).toEqual([]);
    expect(compared.builds?.lines.join("\n") ?? "").toMatch(/volume|mm³/);
  });

  it("follow a part's new role", async () => {
    const { project: p, block: b, tray } = await linked();
    const heard = rebuiltNext(tray);
    await changePart(p, b.id, { role: "printed" });
    expect((await heard).outcome).toBe("built");
    expect((await getSession(tray.id)).history.at(-1)?.label).toBe("rebuilt against block, now printed");
  });

  it("tell the lead what no longer builds when a part it links is deleted", async () => {
    const { block: b, tray } = await linked();
    const heard = rebuiltNext(tray);
    expect(await deleteDocument(b.id)).toBeUndefined();
    await leaveProject(b.id);
    const r = await heard;
    expect([r.outcome, r.changed.what]).toEqual(["failed", "block, deleted"]);
    expect(r.error).toContain("no part of that name");
  });

  it("read the project's measurements before its assembly has a version, and follow them", async () => {
    const { project: p, block: b } = await project();
    expect(await changeFiles(p, { add: new Map([["measurements.json", measurements(10)]]) }, "measured")).toEqual({ saved: "draft" });
    expect((await mutateCode(b, () => py(`show(Box(measured("w"), 5, 5))`), "measured block")).ok).toBe(true);
    const heard = rebuiltNext(b);
    expect(await changeFiles(p, { add: new Map([["measurements.json", measurements(12)]]) }, "measured again")).toEqual({ saved: "draft" });
    expect((await heard).outcome).toBe("built");
    expect((await getSession(b.id)).history.at(-1)?.label).toBe("rebuilt against the project's measurements");
  });

  it("list the project's sizes in a part's panel, its own in their place, and take a correction into the file each is read from", async () => {
    const { project: p, block: b, tray } = await project();
    expect(await changeFiles(p, { add: new Map([["measurements.json", measurements(10)]]) }, "measured")).toEqual({ saved: "draft" });
    expect((await mutateCode(b, () => py(`show(Box(measured("w"), 5, 5))`), "measured block")).ok).toBe(true);
    expect((await viewOf(b)).panel.measured).toEqual([{ step: "w", line: expect.any(Number), reading: "10 mm", unit: "mm", how: "w, sheet 1", of: "project" }]);
    // A part that reads none lists the project's, which it shares; the project lists them from its unbuilt work, where they are kept.
    expect((await viewOf(tray)).panel.measured).toEqual([{ step: "w", reading: "10 mm", unit: "mm", how: "w, sheet 1", of: "project" }]);
    expect((await sizesOf(p)).map((x) => [x.step, x.values, x.of])).toEqual([["w", [10], undefined]]);
    const heard = rebuiltNext(b);
    const told = tray.rev;
    expect(await correctSize(b, "w", "11")).toEqual({ saved: "draft", of: "project" });
    expect((await heard).outcome).toBe("built");
    // The part open that does not read it is told too: its panel lists the project's.
    expect(tray.rev).toBeGreaterThan(told);
    const part = await getSession(b.id);
    expect((await viewOf(part)).panel.measured[0]).toMatchObject({ reading: "11 mm", how: "w, sheet 1, corrected by hand", of: "project" });
    // Its own of that id takes the place of the project's, and a correction of it is its own.
    expect(await changeFiles(part, { add: new Map([["measurements.json", measurements(9)]]) }, "measured here")).toEqual({ saved: "version" });
    expect((await viewOf(part)).panel.measured[0]).toEqual({ step: "w", line: expect.any(Number), reading: "9 mm", unit: "mm", how: "w, sheet 1", over: "11 mm" });
    expect(await correctSize(part, "w", "9.5")).toEqual({ saved: "version" });
    expect([(await viewOf(part)).panel.measured[0].reading, part.history.at(-1)?.label]).toEqual(["9.5 mm", "corrected w: 9 → 9.5 mm"]);
    expect(await correctSize(part, "lid", "4")).toEqual({ refused: "measurements.json has no size lid" });
  });

  it("list a size from unbuilt work where it is kept, and take its correction there, saying the build on screen has not", async () => {
    const { project: p, tray } = await project();
    expect(await changeFiles(p, { add: new Map([["measurements.json", measurements(10)]]) }, "measured")).toEqual({ saved: "draft" });
    expect((await mutateCode(tray, () => cube(10), "tray")).ok).toBe(true);
    await saveDraft(tray, { code: tray.code, filesId: await storeFiles(tray.id, new Map([["measurements.json", measurements(8)]])), at: Date.now() });
    expect((await sizesOf(tray)).map((x) => [x.step, x.values, x.of, x.over?.values])).toEqual([["w", [8], undefined, [10]]]);
    expect(await correctSize(tray, "w", "8.5")).toEqual({ saved: "draft", note: expect.stringContaining("unbuilt work") });
    expect((await sizesOf(tray))[0]?.values).toEqual([8.5]);
    expect((await sizesOf(p))[0]?.values).toEqual([10]);
    // Corrected on the project, which has no build on screen to wait for: the parts open are told, as each lists it.
    const told = tray.rev;
    expect(await correctSize(p, "w", "11")).toEqual({ saved: "draft" });
    expect(tray.rev).toBeGreaterThan(told);
    expect((await sizesOf(tray))[0]?.over?.values).toEqual([11]);
  });

  it("rename the name a part is linked by in every program that writes it out, each a new version built against what it was, a printed part kept printed", async () => {
    const { project: p, block: b, tray } = await linked();
    const notes = new TextEncoder().encode(`# part("block") here is a comment\nspare = part("block")\n`);
    expect(await changeFiles(tray, { add: new Map([["notes.py", notes]]) }, "notes")).toEqual({ saved: "version" });
    expect((await mutateCode(p, () => py(`# part("block") is the base\nshow(part("block"), part("tray"))`), "assembly")).ok).toBe(true);
    await setPrinted(tray);
    const against = tray.history.at(-1)?.links;
    expect(await renamePart(p, b.id, "base")).toEqual({ member: { id: b.id, name: "base", role: "reference" }, rewrote: ["the assembly", "Tray"] });
    expect((await getSession(p.id)).members?.map((m) => m.name)).toEqual(["base", "tray"]);
    const [assembly, part] = [await getSession(p.id), await getSession(tray.id)];
    expect(assembly.code).toBe(py(`# part("block") is the base\nshow(part("base"), part("tray"))`));
    expect(part.code).toContain(`- part("base")`);
    expect(new TextDecoder().decode((await filesOf(part.filesId)).get("notes.py"))).toBe(`# part("block") here is a comment\nspare = part("base")\n`);
    expect(part.history.at(-1)).toMatchObject({ label: "renamed part block to base", links: against?.map((l) => ({ ...l, name: "base" })) });
    expect(part.printed).toBeGreaterThanOrEqual(part.history.at(-1)!.at);
    expect(assembly.history.at(-1)?.links?.map((l) => l.name)).toEqual(["base", "tray"]);
  });

  it("refuse a name taken, one that is no name, and one a program would not build with, changing nothing", async () => {
    const { project: p, block: b, tray } = await linked();
    expect(await renamePart(p, b.id, "tray")).toEqual({ refused: "the project has a part named tray already: give this one another name" });
    expect(await renamePart(p, b.id, "Big block")).toEqual({ refused: expect.stringContaining('"Big block" is no name a part is linked by') });
    expect((await mutateCode(tray, () => py(`b = part("block")\nassert b.label == "block", "the block is no longer named block"\nshow(${block(30, 30, 4)} - b)`), "named tray")).ok).toBe(true);
    const versions = tray.history.length;
    expect(await renamePart(p, b.id, "base")).toEqual({ refused: expect.stringMatching(/^Tray does not build with part\("base"\): .*no longer named block.*; nothing was renamed$/) });
    expect([(await getSession(p.id)).members?.map((m) => m.name), (await getSession(tray.id)).history.length]).toEqual([["block", "tray"], versions]);
  });

  it("make a turn's change of another document no version of that turn's, which that document's History could not name, but its author's", async () => {
    const { project: p, block: b } = await project();
    const r = await asTheLead(p, async () => [await mutateCode(b, () => cube(10), "block"), await mutateCode(p, () => py(`show(part("block"))`), "assembly")]);
    expect(r.map((x) => x.ok)).toEqual([true, true]);
    expect([b.history.at(-1)?.turn, b.history.at(-1)?.author, p.history.at(-1)?.turn]).toEqual([undefined, LEAD, LEADS_TURN]);
  });

  it("rename to the end a turn asked for though the turn ends half-way, its versions and unbuilt work no turn's of another document's but its author's, rebuilding nothing that links them", async () => {
    const { project: p, block: b, tray } = await linked();
    const lid = await addPart(p, { title: "Lid", role: "printed" });
    if ("refused" in lid) throw new Error(lid.refused);
    expect((await mutateCode(lid.part, () => py(`show(${block(30, 30, 2)} - part("tray"))`), "lid")).ok).toBe(true);
    await setPrinted(lid.part);
    expect((await mutateCode(p, () => py(`show(part("block"), part("tray"))`), "assembly")).ok).toBe(true);
    // The tray's workspace holds an edit on disk not yet read.
    writeFileSync(join(await openWorkspace(tray), "spare.py"), `spare = part("block")\n`);
    const heard: Rebuilt[] = [];
    const listening = onRebuilt((r) => void heard.push(r));
    registerStopSignal(runSignal, outsideRun);
    const stop = new AbortController();
    // The turn is stopped as the first rewrite is made.
    const stopping = onChange(p.id, () => stop.abort());
    const r = await withRun(startRun(stop.signal), () => asTheLead(p, () => renamePart(p, b.id, "base")));
    stopping();
    expect(r).toEqual({ member: { id: b.id, name: "base", role: "reference" }, rewrote: ["the assembly", "Tray"] });
    const [assembly, part] = [await getSession(p.id), await getSession(tray.id)];
    expect([assembly.code, part.code].map((code) => linkedNames(code))).toEqual([["base", "tray"], ["base"]]);
    expect([assembly.history.at(-1), part.history.at(-1)].map((h) => [h?.turn, h?.author])).toEqual([
      [undefined, LEAD],
      [undefined, LEAD],
    ]);
    expect([part.draft?.turn, new TextDecoder().decode((await filesOf(part.draft?.filesId)).get("spare.py"))]).toEqual([undefined, `spare = part("base")\n`]);
    // The assembly is built once, against the versions it was; what links the tray is left as it was, its geometry the same.
    await new Promise((done) => setTimeout(done, 500));
    listening();
    expect([heard, assembly.history.map((h) => h.label), (await getSession(lid.part.id)).history]).toEqual([[], ["assembly", "renamed part block to base"], lid.part.history]);
  });

  it("rename unbuilt work as unbuilt work and make none, keep a printed part's links as printed, and restore a version from before", async () => {
    const { project: p, block: b, tray } = await linked();
    const v1 = tray.history.at(-1)!.links;
    await setPrinted(tray);
    expect((await mutateCode(b, () => cube(12), "bigger block")).ok).toBe(true);
    // As after a restart that did not keep its build, its workspace open: made again, it links block v2, not what it was printed against.
    const printed = await getSession(tray.id);
    await openWorkspace(printed);
    printed.shown = undefined;
    printed.hydrated = false;
    const fresh = await addPart(p, { title: "Plate", role: "printed" });
    if ("refused" in fresh) throw new Error(fresh.refused);
    await saveDraft(fresh.part, { code: py(`show(part("block"))`), at: Date.now() });
    expect(await renamePart(p, b.id, "base")).toMatchObject({ member: { name: "base" } });
    const [part, plate] = [await getSession(tray.id), await getSession(fresh.part.id)];
    expect(part.history.at(-1)).toMatchObject({ label: "renamed part block to base", links: v1?.map((l) => ({ ...l, name: "base" })) });
    expect(part.printed).toBeGreaterThanOrEqual(part.history.at(-1)!.at);
    // Its workspace held nothing it had not read: it has no unbuilt work.
    expect(part.draft).toBeUndefined();
    expect([linkedNames(plate.draft?.code ?? ""), plate.history.length]).toEqual([["base"], 0]);
    expect((await revert(part, 0)).ok).toBe(true);
    expect([linkedNames(part.code), part.history.at(-1)?.label]).toEqual([["base"], "revert to #1"]);
  });

  it("refuse a rename where a part it is to change holds an edit that did not build, making no version of that edit", async () => {
    const { project: p, block: b, tray } = await linked();
    const lid = await addPart(p, { title: "Lid", role: "printed" });
    if ("refused" in lid) throw new Error(lid.refused);
    expect((await mutateCode(lid.part, () => py(`show(${block(30, 30, 2)} - part("tray"))`), "lid")).ok).toBe(true);
    await setPrinted(tray);
    await openWorkspace(tray);
    const was = { versions: tray.history.length, printed: tray.printed, lid: lid.part.history.length };
    const refused = { refused: "Tray holds an edit that did not build: make it build, or undo it, then rename again; nothing was renamed" };
    // Written for the new name before it is given, it does not build until then.
    expect(await handEdit(tray, () => mutateCode(tray, () => py(`show(${block(25, 25, 4)} - part("base"))`), "early"))).toMatchObject({ ok: false });
    expect(await renamePart(p, b.id, "base")).toEqual(refused);
    // An edit that names neither, where the version before it is to be rewritten.
    expect(await handEdit(tray, () => mutateCode(tray, () => py(`show(Box(`), "broken"))).toMatchObject({ ok: false });
    expect(await renamePart(p, b.id, "base")).toEqual(refused);
    await new Promise((done) => setTimeout(done, 200));
    expect([p.members?.map((m) => m.name), tray.history.length, tray.printed, tray.draft, tray.code, lid.part.history.length]).toEqual([["block", "tray", "lid"], was.versions, was.printed, undefined, py(`show(Box(`), was.lid]);
    // A part's first edit that did not build, linking the part by its old name.
    const plate = await addPart(p, { title: "Plate", role: "printed" });
    if ("refused" in plate) throw new Error(plate.refused);
    expect((await revert(tray, 0)).ok).toBe(true);
    expect((await mutateCode(plate.part, () => py(`show(part("block") + Box(`), "first")).ok).toBe(false);
    expect(await renamePart(p, b.id, "base")).toEqual({ refused: refused.refused.replace("Tray", "Plate") });
  });

  it("keep every document it is to change in memory while it waits for the others", async () => {
    const { project: p, block: b, tray } = await linked(first());
    expect((await mutateCode(p, () => py(`show(part("block"), part("tray"))`), "assembly")).ok).toBe(true);
    // Documents enough read as it waits that every one idle is let go from memory (store.ts evictIdle).
    const r = await waitingOn(p, () => renamePart(p, b.id, "base"), async () => {
      for (let i = 0; i < 70; i++) await newDocument();
    });
    expect(r).toEqual({ member: { id: b.id, name: "base", role: "reference" }, rewrote: ["the assembly", "Tray"] });
    expect([b, tray].map(letGo)).toEqual([false, false]);
  });

  it("take the project's documents again where one was deleted while it waited, and rename the rest", async () => {
    const { project: p, block: b, tray } = await linked(first());
    expect((await mutateCode(p, () => py(`show(part("block"))`), "assembly")).ok).toBe(true);
    let leaving: Promise<void> | undefined;
    const r = await waitingOn(p, () => renamePart(p, b.id, "base"), async () => {
      expect(await deleteDocument(tray.id)).toBeUndefined();
      leaving = leaveProject(tray.id);
    });
    await leaving;
    expect(r).toEqual({ member: { id: b.id, name: "base", role: "reference" }, rewrote: ["the assembly"] });
    expect([(await getSession(p.id)).members?.map((m) => m.name), linkedNames((await getSession(p.id)).code)]).toEqual([["base"], ["base"]]);
  });

  it("undo whole a rename it cannot finish, a printed part printed still and unbuilt work as it was", async () => {
    const { project: p, block: b, tray } = await linked();
    expect((await mutateCode(p, () => py(`show(part("block"), part("tray"))`), "assembly")).ok).toBe(true);
    await setPrinted(tray);
    const plate = await addPart(p, { title: "Plate", role: "printed" });
    if ("refused" in plate) throw new Error(plate.refused);
    const unbuilt = py(`show(part("block"))`);
    await saveDraft(plate.part, { code: unbuilt, at: Date.now() });
    // The plate is let go from memory as the part takes its new name, before its unbuilt work is rewritten.
    const letting = onChange(p.id, () => {
      if (memberOf(p, b.id)?.name === "base") drop(plate.part);
    });
    const r = await renamePart(p, b.id, "base");
    letting();
    expect(r).toEqual({ refused: expect.stringMatching(/^Plate could not be written: .*; nothing was renamed$/) });
    const [assembly, part, kept] = [await getSession(p.id), await getSession(tray.id), await getSession(plate.part.id)];
    expect(assembly.members?.map((m) => m.name)).toEqual(["block", "tray", "plate"]);
    expect([assembly, part].map((s) => [linkedNames(s.code), s.history.at(-1)?.label])).toEqual([
      [["block", "tray"], "rename of part block undone"],
      [["block"], "rename of part block undone"],
    ]);
    expect(part.printed).toBeGreaterThanOrEqual(part.history.at(-1)!.at);
    expect(kept.draft?.code).toBe(unbuilt);
  });

  it("refuse a rename with nothing written, not even edits on disk not yet read", async () => {
    const { project: p, block: b, tray } = await linked();
    expect((await mutateCode(tray, () => py(`b = part("block")\nassert b.label == "block", "the block is no longer named block"\nshow(${block(30, 30, 4)} - b)`), "named tray")).ok).toBe(true);
    writeFileSync(join(await openWorkspace(tray), "notes.md"), "a note\n");
    expect(await renamePart(p, b.id, "base")).toEqual({ refused: expect.stringContaining("nothing was renamed") });
    expect(tray.draft).toBeUndefined();
  });

  it("copy a part into its project under a free name, built against the parts it links there", async () => {
    const { project: p, tray } = await linked();
    const made = await addPart(p, { title: "Tray copy", name: "tray-copy", role: "printed", from: tray, unique: true });
    if ("refused" in made) throw new Error(made.refused);
    expect([made.member.name, made.unbuilt, made.part.history.at(-1)?.links?.[0]?.name]).toEqual(["tray-copy", undefined, "block"]);
    const again = await addPart(p, { title: "Tray copy", name: "tray-copy", role: "printed", from: tray, unique: true });
    expect("member" in again && again.member.name).toBe("tray-copy-2");
  });

  it("preserves rich part attributes across .vxpart project links and shares project Python modules with automatic rebuilds", async () => {
    const { project: p, tray } = await project();
    const layout = (w: number) => new TextEncoder().encode(`PLATE_W = ${w}\n`);
    expect(await changeFiles(p, { add: new Map([["layout.py", layout(24)]]) }, "shared layout")).toEqual({ saved: "draft" });

    const partCode = py(`
import layout
body = Box(layout.PLATE_W, 12, 4, align=(Align.CENTER, Align.CENTER, Align.MIN))
body.label = "body"
body.finish = "satin"
body.press_fit = True
screw = hardware(Pos(0, 0, 4) * Cylinder(1.5, 6), "m3_screw", finish="metal", url="https://example.test/m3", have=True, price=0.12)
show(Compound(children=[body, screw], label="tray"))
`);
    const builtTray = await mutateCode(tray, () => partCode, "tray with shared layout");
    expect(builtTray.ok, builtTray.error).toBe(true);

    // Project assembly imports linked tray via .vxpart and reads its preserved rich attributes.
    const asmCode = py(`
t = part("tray")
body = part("tray", "body")
screw = part("tray", "m3_screw")
assert body.finish == "satin" and body.press_fit is True
assert screw.bought == "after" and screw.finish == "metal" and screw.have is True and screw.url == "https://example.test/m3"
show(t)
`);
    const builtAsm = await mutateCode(p, () => asmCode, "assembly checking vxpart attrs");
    expect(builtAsm.ok, builtAsm.error).toBe(true);

    // Updating the shared layout.py on the project automatically rebuilds tray.
    const heard = rebuiltNext(tray);
    expect(await changeFiles(p, { add: new Map([["layout.py", layout(32)]]) }, "wider shared layout")).toEqual({ saved: "draft" });
    expect((await heard).outcome).toBe("built");
    const rebuiltTray = await getSession(tray.id);
    expect((rebuiltTray.report as { bbox?: { size: number[] } } | undefined)?.bbox?.size[0]).toBeCloseTo(32, 1);
  });
});

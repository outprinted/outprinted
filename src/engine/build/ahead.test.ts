import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport, type CallToolResult } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Work made ahead of an outside agent's asks, over MCP
 * (src/engine/build/ahead.ts): a write starts the build build_project then
 * reads, rendering nothing, its answer the one a build made with nothing
 * ahead gives; a write in the middle of a build made ahead ends it; and the
 * check made ahead after a version is check_params' answer, nothing
 * rendered for it, the answer it gives asked at once. The store is a fresh one, and the engine one of its own.
 */
const DOCS = mkdtempSync(join(tmpdir(), "app-ahead-"));
process.env.APP_DOCS = DOCS;
afterAll(() => rmSync(DOCS, { recursive: true, force: true }));
// An engine of its own, as the desktop app's is: the user's is every server's and test pass's on the machine, and work made
// ahead waits in it for as long as any of theirs is asked (engine/core/line.hpp), which another pass can keep it for minutes.
const ENGINE = process.env.APP_ENGINE_FOLDER;
process.env.APP_ENGINE_FOLDER = join(DOCS, "engine");
mkdirSync(process.env.APP_ENGINE_FOLDER);
afterAll(() => {
  if (ENGINE === undefined) delete process.env.APP_ENGINE_FOLDER;
  else process.env.APP_ENGINE_FOLDER = ENGINE;
});
// What the other tests make nothing of (vitest.config.ts), made ahead here.
const off = process.env.APP_AHEAD;
delete process.env.APP_AHEAD;
afterAll(() => {
  process.env.APP_AHEAD = off;
});
const { locatePython } = await import("../../cad/build123d/run");
await (await import("../../testing/restart")).installed();

/** A plate with a hole, two settings and a mark of its own, so no build or sweep another test kept of it is read back. */
const plate = (mark: string) => `from build123d import *
from ocp_vscode import show

# Width
width = 40  # [30:1:60]
# Hole
hole = 6  # [3:0.5:10]

plate = Box(width, 30, 4) - Cylinder(hole / 2, 10)
plate.label = "plate"
show(plate)
# ${mark}
`;

/**
 * How long a test waits for work made ahead, which runs at the system's idle
 * priority, only where the machine would run nothing else: on a machine a
 * whole test pass keeps busy it waits for the pass's other files.
 */
const AHEAD = { timeout: 280_000 };
/** A test's own time, past its waits for work made ahead. */
const LONG = { timeout: 600_000 };

/** A program whose build takes seconds: its build made ahead is still running when the next write lands. */
const SLOW = `import time
from build123d import *
from ocp_vscode import show

time.sleep(3)
show(Box(10, 10, 10))
`;

describe.skipIf(!locatePython())("work made ahead of an outside agent's asks", () => {
  beforeAll(async () => (await import("../../testing/restart")).installed());
  afterAll(async () => (await import("../../testing/restart")).installed());

  /** An MCP client of the app's, a document of its own each: its tools' answers as text, the document's id written out of them. */
  const agent = async () => {
    const { createMcpServer } = await import("../../mcp/server");
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createMcpServer({ appUrl: "http://app.test/" }).connect(a);
    const client = new Client({ name: "ahead", version: "0" });
    await client.connect(b);
    const open = (await client.callTool({ name: "open_document", arguments: {} })) as CallToolResult;
    const { document, workspace } = JSON.parse((open.content[0] as { text: string }).text) as { document: string; workspace: string };
    const write = (path: string, content: string) => writeFileSync(join(workspace, path), content);
    const call = async (name: string, args: Record<string, unknown> = {}) => ((await client.callTool({ name, arguments: { ...args, document } })) as CallToolResult).content.map((c) => (c.type === "text" ? c.text : "")).join("\n").replaceAll(document, "<document>");
    return { document, workspace, write, call };
  };

  /** The box's runs, each with the program it built, the key its build is kept by, and how it ended, as they end. */
  const watchRuns = async () => {
    const box = await import("./box");
    const real = box.run;
    const runs: Array<{ program: string; key?: string; end?: string }> = [];
    const spy = vi.spyOn(box, "run").mockImplementation(async (job) => {
      const seen = { program: readFileSync(join(job.run, "main.py"), "utf8"), key: job.after?.hold?.key };
      runs.push(seen);
      const done = await real(job);
      Object.assign(seen, { end: done.end });
      return done;
    });
    return { runs, of: (mark: string) => runs.filter((r) => r.program.includes(mark)), exactly: (program: string) => runs.filter((r) => r.program === program), restore: () => spy.mockRestore() };
  };

  it("builds what a write leaves ahead of build_project, which then renders nothing and answers as with nothing made ahead; a write in the middle of one ends it", LONG, async () => {
    const watched = await watchRuns();
    try {
      // Built ahead, then asked. On a machine other work keeps busy it is built later, never ended past its time: that is
      // the processor's time it had (engine/core/engine.hpp).
      const ahead = await agent();
      const made = plate(randomUUID());
      ahead.write("main.py", made);
      await vi.waitFor(() => expect(watched.exactly(made)[0]?.end).toBeDefined(), { ...AHEAD, interval: 50 });
      expect(watched.exactly(made).map((r) => r.end)).toEqual(["exited"]);
      // And kept, which follows its run's end by its files' reading and writing: an ask before that ends the work made ahead, which then keeps nothing.
      const { readSaid } = await import("./outputs");
      await vi.waitFor(async () => expect(await readSaid(watched.exactly(made)[0]!.key!)).not.toBeNull(), { timeout: 30_000, interval: 50 });
      const built = await ahead.call("build_project");
      // Its one render the one made ahead (the check made ahead after it renders the program at other values).
      expect(watched.exactly(made)).toHaveLength(1);
      // Asked at once: what was started ahead is ended, and the ask builds it.
      const asked = await agent();
      const other = plate(randomUUID());
      asked.write("main.py", other);
      expect(await asked.call("build_project")).toBe(built);
      expect(watched.exactly(other).filter((r) => r.end === "exited")).toHaveLength(1);
      // A build made ahead that a write lands in the middle of is ended there, and the next is built.
      const writes = await agent();
      writes.write("main.py", SLOW);
      await vi.waitFor(() => expect(watched.exactly(SLOW)).toHaveLength(1), { timeout: 60_000, interval: 50 });
      const t0 = performance.now();
      writes.write("main.py", plate(randomUUID()));
      await vi.waitFor(() => expect(watched.exactly(SLOW).map((r) => r.end)).toEqual(["stopped"]), { timeout: 2_000, interval: 20 });
      expect(performance.now() - t0).toBeLessThan(2_000);
      expect(await writes.call("build_project")).toMatch(/built version 1 — ok/);
    } finally {
      watched.restore();
    }
  });

  it("makes check_params' answer ahead after a version: asked, it renders nothing, and answers as asked at once", LONG, async () => {
    const { getSession } = await import("../../document/session");
    const { sweepState } = await import("../../cad/checks/sweep");
    const watched = await watchRuns();
    try {
      const ahead = await agent();
      const made = randomUUID();
      ahead.write("main.py", plate(made));
      await ahead.call("build_project");
      const s = await getSession(ahead.document);
      await vi.waitFor(() => expect(sweepState(s).sweep?.verdict).toBeDefined(), { ...AHEAD, interval: 100 });
      const swept = watched.of(made).length;
      // Work made ahead is the first the system ends where memory runs out (engine.ts `killedAhead`): a sweep some of
      // whose renders it ended is no answer, and the ask renders those again; else the ask renders nothing.
      const whole = !(await sweepState(s).sweep!.report).unfinished;
      const checked = await ahead.call("check_params");
      if (whole) expect(watched.of(made)).toHaveLength(swept);
      expect(checked).not.toMatch(/SIGKILL|not rendered by the build server/);
      // Asked at once, straight after its version: what was started ahead is ended, and the ask sweeps it.
      const asked = await agent();
      const other = randomUUID();
      asked.write("main.py", plate(other));
      await asked.call("build_project");
      expect(await asked.call("check_params")).toBe(checked);
    } finally {
      watched.restore();
    }
  });

  it("checks nothing ahead of a person's turn of the panel, and an agent's set_param it does", LONG, async () => {
    const { getSession } = await import("../../document/session");
    const { panelEdit } = await import("../../commands/draft");
    const { sweepState } = await import("../../cad/checks/sweep");
    const watched = await watchRuns();
    try {
      const ahead = await agent();
      const made = randomUUID();
      ahead.write("main.py", plate(made));
      await ahead.call("build_project");
      const s = await getSession(ahead.document);
      await vi.waitFor(() => expect(sweepState(s).sweep?.verdict).toBeDefined(), { ...AHEAD, interval: 100 });
      const before = watched.of(made).length;
      expect(await panelEdit(s, [{ op: "set", name: "hole", value: 6.5 }], { sent: Date.now() })).toMatchObject({ r: { ok: true } });
      // Its own build, and nothing after it: a sweep would have begun within the box's quiet time (engine/build/ahead.ts QUIET_MS).
      await new Promise((settle) => setTimeout(settle, 2_000));
      expect(watched.of(made)).toHaveLength(before + 1);
      expect(sweepState(s).sweep?.code).not.toBe(s.code);
      // Another setting than the one turned, which an agent sets only when asked to.
      expect(await ahead.call("set_param", { name: "width", value: 45 })).toMatch(/width = 45/);
      await vi.waitFor(() => expect(sweepState(s).sweep?.code).toBe(s.code), { ...AHEAD, interval: 100 });
    } finally {
      watched.restore();
    }
  });

  /**
   * A document whose build on screen another program made: its build, kept under another key, its run naming an
   * earlier library, the document naming that build, loaded after a restart, as a release opens what an older one built.
   */
  const builtByAnother = async (id: string, program: string, keptAs?: string) => {
    const { getSession, mutateCode } = await import("../../document/session");
    const { readBuild } = await import("./outputs");
    const { getBlob, putBlob } = await import("../../store/blobs");
    const { documentStore } = await import("../../store/store");
    const s = await getSession(id);
    await mutateCode(s, () => program, "write program");
    const current = s.shown!.output;
    await vi.waitFor(async () => expect([await readBuild(current), await getBlob(`outputs/${current}.json`)]).not.toContain(null), { timeout: 30_000 });
    const old = randomUUID().replaceAll("-", "").repeat(2);
    for (const suffix of [".build.json", ".json", ".step", ".objects"]) {
      const bytes = await getBlob(`outputs/${current}${suffix}`);
      if (!bytes) continue;
      let out = bytes;
      if (suffix === ".build.json") {
        const kept = JSON.parse(new TextDecoder().decode(bytes));
        kept.build = { ...kept.build, output: old, ...(keptAs ? { code: keptAs } : {}) };
        out = new TextEncoder().encode(JSON.stringify(kept));
      }
      if (suffix === ".json") out = new TextEncoder().encode(JSON.stringify({ ...JSON.parse(new TextDecoder().decode(bytes)), program: "build123d 0.0.0, an earlier library" }));
      await putBlob(`outputs/${old}${suffix}`, out);
    }
    const doc = documentStore.load(id)!;
    documentStore.save(id, { ...doc, built: old, ...(keptAs ? { code: keptAs } : {}) } as never);
    await (await import("../../testing/restart")).restart();
    const opened = await (await import("../../document/session")).getSession(id);
    return { opened, old, current, updatedAt: doc.updatedAt, versions: opened.history.length };
  };

  it("builds again with this release a document whose build on screen an earlier one made, as work made ahead: the new build shown and written down, no version made, the document not dated anew", LONG, async () => {
    const { opened, old, current, updatedAt, versions } = await builtByAnother(`rebuilt-${randomUUID()}`, plate(randomUUID()));
    expect(opened.shown!.output).toBe(old);
    await vi.waitFor(() => expect(opened.shown!.output).toBe(current), { ...AHEAD, interval: 100 });
    const { documentStore } = await import("../../store/store");
    await vi.waitFor(() => expect(documentStore.load(opened.id)!.built).toBe(current), { timeout: 10_000 });
    expect([documentStore.load(opened.id)!.updatedAt, opened.history.length, opened.report?.ok]).toEqual([updatedAt, versions, true]);
  });

  it("keeps the build an earlier release made where this one cannot build its program, and says so in the document's report", LONG, async () => {
    const mark = randomUUID();
    const broken = plate(mark).replace("show(plate)", "show(plate");
    const { opened, old } = await builtByAnother(`not-rebuilt-${mark}`, plate(mark), broken);
    await vi.waitFor(() => expect(opened.report?.diagnostics.map((d) => d.code)).toContain("not-rebuilt"), { ...AHEAD, interval: 100 });
    expect(opened.shown!.output).toBe(old);
    expect(opened.report!.diagnostics.find((d) => d.code === "not-rebuilt")!.message).toMatch(/^This release could not build the part again \(.+\): what is shown, checked and exported is the build an earlier release made\.$/);
    const { documentStore } = await import("../../store/store");
    expect(documentStore.load(opened.id)!.built).toBe(old);
  });
});


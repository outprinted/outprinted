import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport, type CallToolResult } from "@modelcontextprotocol/client";
import { afterAll, describe, expect, it, onTestFinished, vi } from "vitest";

/**
 * What an agent asks beside a build under way, over MCP: a look and a file
 * shown are of the files as they stand, which a build only reads, so neither
 * waits for it; what changes the files is waited for. The store is a fresh
 * one, and a build is held where it is asked of the box.
 */
const DOCS = mkdtempSync(join(tmpdir(), "app-beside-"));
process.env.APP_DOCS = DOCS;
afterAll(() => rmSync(DOCS, { recursive: true, force: true }));
const { cannotRender } = await import("../engine/build/runner");
await (await import("../testing/restart")).installed();
const { sized } = await import("../cad/build123d/programs.testing");

describe.skipIf(!!cannotRender())("what is asked beside a build under way", () => {
  /** An MCP client with a document of its own, a cube of `side`, built. */
  const agent = async (side = 20) => {
    const { createMcpServer } = await import("./server");
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createMcpServer({ appUrl: "http://app.test/" }).connect(a);
    const client = new Client({ name: "beside", version: "0" });
    await client.connect(b);
    const open = (await client.callTool({ name: "open_document", arguments: {} })) as CallToolResult;
    const { document, workspace } = JSON.parse((open.content[0] as { text: string }).text) as { document: string; workspace: string };
    const write = (size: number) => {
      // A program of its own each time, so none another test built is read back.
      const code = `${sized(size, "size", "[5:1:50]")}# ${randomUUID()}\n`;
      writeFileSync(join(workspace, "main.py"), code);
      return code;
    };
    const call = async (name: string, args: Record<string, unknown> = {}) => ((await client.callTool({ name, arguments: { ...args, document } })) as CallToolResult).content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
    write(side);
    expect(await call("build_project", { views: [] })).toMatch(/^built version 1 — ok/);
    return { document, workspace, write, call };
  };

  /** The box's renders of the programs `holds` takes held until `release`; `began` once one is asked. */
  const held = async (holds: (program: string) => boolean) => {
    const box = await import("../engine/build/box");
    const real = box.run;
    let release!: () => void;
    let start!: () => void;
    const released = new Promise<void>((done) => (release = done));
    const began = new Promise<void>((done) => (start = done));
    const spy = vi.spyOn(box, "run").mockImplementation(async (job) => {
      if (job.kind === "render" && holds(readFileSync(join(job.run, "main.py"), "utf8"))) {
        start();
        await released;
      }
      return real(job);
    });
    return { began, release, restore: () => (release(), spy.mockRestore()) };
  };

  /** `work`'s answer, or "waits" where it has none in ten seconds, which a look at a cube takes a fraction of. */
  const within = <T>(work: Promise<T>): Promise<T | "waits"> => Promise.race([work, new Promise<"waits">((done) => setTimeout(() => done("waits"), 10_000).unref())]);

  it("answers a look and shows a file at once, an edit written meanwhile in it, and builds what it was given", async () => {
    const { workspace, write, call } = await agent();
    const asked = write(30);
    const box = await held((program) => program === asked);
    try {
      const built = call("build_project", { views: [] });
      await box.began;
      expect(await within(call("look", { views: [], params: { size: 10 } }))).toMatch(/^a look at size = 10, not a version — ok\nvolume 1000 mm³/);
      writeFileSync(join(workspace, "notes.txt"), "hello");
      expect(await within(call("inspect_file", { path: "main.py" }))).not.toBe("waits");
      // The agent goes on writing: a look is of what it wrote, and the build of what it was asked.
      write(40);
      expect(await within(call("look", { views: [] }))).toMatch(/^a look at the project as it stands, not a version — ok\nvolume 64000 mm³/);
      box.release();
      expect(await built).toMatch(/^built version 2 — ok\nvolume 27000 mm³/);
      expect(readFileSync(join(workspace, "main.py"), "utf8")).toContain("size = 40");
      expect(await call("build_project", { views: [] })).toMatch(/^built version 3 — ok\nvolume 64000 mm³/);
    } finally {
      box.restore();
    }
  });

  it("builds beside a look under way, and answers a look beside another", async () => {
    const { write, call } = await agent();
    // As a machine with room for two renders does: the looks of one with room for a single one take turns.
    const room = vi.spyOn(await import("../engine/build/box"), "rendersAtOnce").mockReturnValue(2);
    onTestFinished(() => room.mockRestore());
    const box = await held((program) => /size = 11\b/.test(program));
    try {
      const looked = call("look", { views: [], params: { size: 11 } });
      await box.began;
      expect(await within(call("look", { views: [], params: { size: 12 } }))).toMatch(/^a look at size = 12, not a version — ok/);
      write(30);
      expect(await within(call("build_project", { views: [] }))).toMatch(/^built version 2 — ok/);
      box.release();
      expect(await looked).toMatch(/^a look at size = 11, not a version — ok\nvolume 1331 mm³/);
    } finally {
      box.restore();
    }
  });

  it("has a look wait for what changes the files it reads", async () => {
    const { call } = await agent();
    const box = await held((program) => /size = 25\b/.test(program));
    try {
      const set = call("set_param", { name: "size", value: 25 });
      await box.began;
      const looked = call("look", { views: [] });
      expect(await Promise.race([looked, new Promise((done) => setTimeout(() => done("waits"), 1_000))])).toBe("waits");
      box.release();
      expect(await set).toMatch(/^set size = 25: version 2 — ok\nvolume 15625 mm³/);
      // Of what set_param made: its report is the one set_param gave.
      expect(await looked).toBe("a look at the project as it stands, not a version — ok\n(Its report is the last one you were given, line for line; build_project gives it whole.)");
    } finally {
      box.restore();
    }
  });
});

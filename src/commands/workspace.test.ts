import { existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { describe, expect, it, vi } from "vitest";
import { block, py } from "../cad/build123d/programs.testing";
import { cannotRender } from "../engine/build/runner";
import { installed, restart } from "../testing/restart";

// Whether anything renders here is the box's to say, which the plugins answer: installed before it is asked, as the file is collected.
await installed();

const CUBE = py(`show(${block("size")})`, "size = 20  # [5:1:50]");
const BALL = py("show(Sphere(size))", "size = 10  # [5:1:20]");

/** The app's modules as they are since its last restart. */
const app = async () => ({ ...(await import("../document/session")), ...(await import("./draft")) });

let n = 0;
const write = (dir: string, path: string, text: string) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
};
const read = (dir: string, path: string) => readFileSync(join(dir, path), "utf8");

/** A document with one version, a cube, and its folder written, as open_document leaves it. */
async function cube() {
  const { getSession, mutateCode, openWorkspace, withDocument } = await app();
  const s = await getSession(`workspace-${Date.now()}-${n++}`);
  expect((await mutateCode(s, () => CUBE, "write program")).ok).toBe(true);
  return { s, id: s.id, dir: await withDocument(s, () => openWorkspace(s)) };
}

/** Its folder opened after a restart, as the first call on it does. */
async function reopened(id: string) {
  const { getSession, openWorkspace, withDocument } = await app();
  const s = await getSession(id);
  await withDocument(s, () => openWorkspace(s));
  return s;
}

describe.skipIf(cannotRender())("a build stopped before it was made", () => {
  it("leaves what it was to build in the folder, which the next use of the folder does not write over", async () => {
    const { s, dir } = await cube();
    const { buildHeld, openWorkspace, withDocument } = await app();
    const [{ registerStopSignal }, { outsideRun, runSignal, startRun, withRun }] = await Promise.all([import("../engine/build/stop"), import("@platform/agent/turn/run.ts")]);
    registerStopSignal(runSignal, outsideRun);
    write(dir, "main.py", BALL);
    // As a build is that waits behind another and is stopped there.
    const r = await withRun(startRun(AbortSignal.abort()), () => withDocument(s, () => buildHeld(s, "ball")));
    expect([r.ok, s.history.length]).toEqual([false, 1]);
    await withDocument(s, () => openWorkspace(s));
    expect(read(dir, "main.py")).toBe(BALL);
  });
});

// An agent outside the app works in a document's folder whether the app runs or not, and an update restarts the app while it does.
describe.skipIf(cannotRender())("a document's folder after the app restarts", () => {
  it("keeps what an agent wrote in it since, which its next build_project builds", async () => {
    const { id, dir } = await cube();
    await restart();
    write(dir, "main.py", BALL);
    write(dir, "lib/notes.md", "written while the app restarted\n");
    const [a, b] = InMemoryTransport.createLinkedPair();
    await (await import("../mcp/server")).createMcpServer({ appUrl: "http://app.test/" }).connect(a);
    const agent = new Client({ name: "test", version: "0" });
    await agent.connect(b);
    const built = (await agent.callTool({ name: "build_project", arguments: { document: id, views: [] } })) as CallToolResult;
    expect((built.content[0] as { text: string }).text).toMatch(/^built version 2 — ok\n/);
    expect([read(dir, "main.py"), read(dir, "lib/notes.md")]).toEqual([BALL, "written while the app restarted\n"]);
    await agent.close();
  });

  it("writes nothing in one that holds the document as it is", async () => {
    const { id, dir } = await cube();
    const before = statSync(join(dir, "main.py")).mtimeMs;
    await restart();
    await reopened(id);
    expect(statSync(join(dir, "main.py")).mtimeMs).toBe(before);
  });

  it("keeps unbuilt changes an agent took back in it, and the document then holds none", async () => {
    const { s, id, dir } = await cube();
    const { checkpoint, withDocument } = await app();
    write(dir, "main.py", BALL);
    await withDocument(s, () => checkpoint(s));
    expect(s.draft?.code).toBe(BALL);
    await restart();
    write(dir, "main.py", CUBE);
    const again = await reopened(id);
    expect(read(dir, "main.py")).toBe(CUBE);
    await (await app()).withDocument(again, async () => (await app()).checkpoint(again));
    expect(again.draft).toBeUndefined();
  });

  it("writes one afresh that an earlier version was left in, as by a save the app ended in", async () => {
    const { s, id, dir } = await cube();
    const { mutateCode } = await app();
    expect((await mutateCode(s, () => BALL, "a ball")).ok).toBe(true);
    expect(read(dir, "main.py")).toBe(CUBE);
    await restart();
    expect((await reopened(id)).draft).toBeUndefined();
    expect(read(dir, "main.py")).toBe(BALL);
  });

  it("writes the project's other files back beside what an agent wrote in one removed meanwhile", async () => {
    const { s, id, dir } = await cube();
    expect(await (await app()).addFiles(s, [{ name: "logo.txt", bytes: Buffer.from("a logo") }])).toMatchObject({ saved: "version" });
    await restart();
    rmSync(dir, { recursive: true });
    write(dir, "main.py", BALL);
    const again = await reopened(id);
    expect([read(dir, "main.py"), read(dir, "assets/logo.txt")]).toEqual([BALL, "a logo"]);
    expect(again.draft).toMatchObject({ code: BALL, filesId: again.filesId });
  });

  it("counts what an agent wrote in it as unbuilt changes, which a value set by hand drops and says so", async () => {
    const { id, dir } = await cube();
    await restart();
    write(dir, "notes.md", "not built yet\n");
    const { getSession, panelEdit } = await app();
    const s = await getSession(id);
    const made = await panelEdit(s, [{ op: "set", name: "size", value: 25 }]);
    expect("superseded" in made ? made : made.r).toMatchObject({ ok: true });
    expect(s.draftDropped).toBe(1);
    expect([read(dir, "main.py"), existsSync(join(dir, "notes.md"))]).toEqual([expect.stringContaining("size = 25"), false]);
  });

  it("keeps what an agent wrote in one as the document's unbuilt changes before it removes the folder, an hour unused", async () => {
    const { id, dir } = await cube();
    await restart();
    write(dir, "main.py", BALL);
    const unused = new Date(Date.now() - 2 * 60 * 60 * 1000);
    for (const path of [join(dir, "main.py"), dir]) utimesSync(path, unused, unused);
    // Opening any document's folder sweeps the others'.
    await cube();
    await vi.waitFor(() => expect(existsSync(dir)).toBe(false), { timeout: 10_000 });
    const { getSession } = await app();
    expect((await getSession(id)).draft?.code).toBe(BALL);
  });
});

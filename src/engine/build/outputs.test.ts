import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import * as box from "./box";
import { buildPart } from "../../cad/kind.testing";
import { buildMesh } from "../../cad/read";
import { cannotRender, outputKey } from "./runner";
import { block, py } from "../../cad/build123d/programs.testing";
import { keepBuild, keptOnce, madeOnce, readBuild, readMade, readOutput, sweepOutputs } from "./outputs";
import { ahead } from "./ahead";
import { restart, installed } from "../../testing/restart";
import * as blobs from "../../store/blobs";
import { storeFiles } from "../../store/project";
import { DOCS } from "../../store/store";

// Whether anything renders here is the box's to say, which the plugins answer: installed before it is asked, as the file is collected.
await installed();

/**
 * In a documents folder of its own: its sweep takes away everything kept
 * beside the documents but one build, and another file's test that kept an
 * output or a slice meanwhile, to read it back next, found it gone.
 */
const shared = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const before = process.env.APP_DOCS;
  process.env.APP_DOCS = mkdtempSync(join(tmpdir(), "cad-outputs-docs-"));
  return before;
});
afterAll(() => {
  if (shared === undefined) delete process.env.APP_DOCS;
  else process.env.APP_DOCS = shared;
});

/** Every build is a job for the box: counting its jobs counts the renders. */
const renders = () => vi.spyOn(box, "run");

describe("something made once and kept", () => {
  it("is made again a day on when the store no longer has it, as after the week's sweep took it", async () => {
    const name = `kept-once-${Date.now()}.bin`;
    const made: number[] = [];
    const make = async () => (made.push(made.length), new Uint8Array([1, 2, 3]));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await keptOnce(name, make);
      await vi.waitFor(async () => expect(await readMade(name)).not.toBeNull());
      await blobs.deleteBlobs(`outputs/${name}`);
      vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
      await keptOnce(name, make);
      expect(made).toHaveLength(2);
      await vi.waitFor(async () => expect(await readMade(name)).not.toBeNull());
    } finally {
      vi.useRealTimers();
    }
  });

  // A folder made read-only refuses writes (skipped as root or on Windows, which lacks POSIX modes).
  it.skipIf(process.getuid?.() === 0 || process.platform === "win32").each([
    ["keptOnce", keptOnce],
    ["madeOnce", madeOnce],
  ])("is made again when the store refused to keep it (%s)", async (_, once) => {
    // In a folder of its own, made read-only: the outputs folder is the whole run's, whose other files' writes go on meanwhile.
    const own = `refused-${process.pid}-${Date.now()}`;
    const name = `${own}/made.bin`;
    const made: number[] = [];
    const make = async () => (made.push(made.length), new Uint8Array([1, 2, 3]));
    const folder = join(DOCS, "blobs", "outputs", own);
    mkdirSync(folder, { recursive: true });
    chmodSync(folder, 0o555);
    try {
      expect(await once(name, make)).toBe(name);
      // A read waits for this process's write of the name, which the store refused.
      expect(await readMade(name)).toBeNull();
    } finally {
      chmodSync(folder, 0o755);
    }
    expect(await once(name, make)).toBe(name);
    expect(made).toHaveLength(2);
    await vi.waitFor(async () => expect(await readMade(name)).not.toBeNull());
  });
});

describe("something made once, ahead of an ask", () => {
  it("is made by an ask without waiting on the work made ahead, whose failure is not the ask's; and read by an ask once that work has kept it", async () => {
    const name = `ahead-${process.pid}-${Date.now()}.bin`;
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    // Made ahead, held, then failing: as a job of it the ask's end dropped.
    const before = ahead(new AbortController().signal, () => madeOnce(name, () => held.then(() => Promise.reject(new Error("dropped")))));
    const asked = vi.fn(async () => new Uint8Array([1, 2, 3]));
    const waited = new Promise((done) => setTimeout(() => done("waited on the work made ahead"), 5_000).unref());
    expect(await Promise.race([madeOnce(name, asked), waited])).toBe(name);
    expect(asked).toHaveBeenCalledTimes(1);
    release();
    await expect(before).rejects.toThrow("dropped");
    // Made ahead and kept: the ask reads it.
    const later = `${name}.later`;
    await ahead(new AbortController().signal, () => madeOnce(later, async () => new Uint8Array([4])));
    await vi.waitFor(async () => expect(await readMade(`${later}.made`)).not.toBeNull());
    const again = vi.fn(async () => new Uint8Array([5]));
    expect(await madeOnce(later, again)).toBe(later);
    expect(again).not.toHaveBeenCalled();
    expect([...(await readMade(later))!]).toEqual([4]);
  });
});

describe("a kept build", () => {
  it("keeps what the readers of its echoes kept as its own keys, where bought has always stood, and reads them back under read; one kept with none reads as one", async () => {
    const report = { ok: true as const, build: "zzkept", diagnostics: [] };
    const build = { code: "cube(1);", output: "zz-kept-read", report, read: { bought: [{ name: "M3 screw", count: 2 }] }, values: { pull: 4 }, points: {}, unread: {}, ms: 3 };
    keepBuild(build);
    const back = await vi.waitFor(async () => (await readBuild("zz-kept-read")) ?? Promise.reject(new Error("not kept yet")));
    expect([back, Object.keys(back)]).toEqual([build, Object.keys(build)]);
    const stored = JSON.parse(new TextDecoder().decode((await blobs.getBlob("outputs/zz-kept-read.build.json"))!));
    expect(Object.keys(stored.build)).toEqual(["code", "output", "report", "bought", "values", "points", "unread", "ms"]);
    const none = { ...build, output: "zz-kept-none", read: {} };
    keepBuild(none);
    expect(await vi.waitFor(async () => (await readBuild("zz-kept-none")) ?? Promise.reject(new Error("not kept yet")))).toEqual(none);
  });
});

describe.skipIf(cannotRender())("stored outputs", () => {
  it("builds a project it has built before from what it wrote, with the same report, until a file it reads changes — a note is not one", async () => {
    const code = `from build123d import *\nfrom ocp_vscode import show\nfrom sizes import size\n\nshow(${block("size")})\n`;
    const sizes = (size: number) => ["sizes.py", new TextEncoder().encode(`size = ${size}\n`)] as [string, Uint8Array];
    const filesId = await storeFiles("outputs-test", new Map([sizes(10)]));
    const first = await buildPart({ code, filesId });
    expect(first.report.volume).toBeCloseTo(1000, 6);
    // It is kept without anybody waiting (outputs.ts keepOutput).
    const key = (await outputKey(code, filesId))!;
    await vi.waitFor(async () => expect(await readOutput(key, "objects")).not.toBeNull());

    const counted = renders();
    const again = await buildPart({ code, filesId });
    expect(counted).not.toHaveBeenCalled();
    expect(again.report).toEqual(first.report);
    expect(again.build?.output).toBe(key);
    // What one more render costs a sweep is the render's time, not the read's.
    expect(again.build!.ms).toBeGreaterThanOrEqual((await readOutput(key, "objects"))!.ms);

    const noted = await storeFiles("outputs-test", new Map([sizes(10), ["how-to-print.md", new TextEncoder().encode("# Flat side down\n")]]));
    expect((await buildPart({ code, filesId: noted })).report.volume).toBeCloseTo(1000, 6);
    expect(counted).not.toHaveBeenCalled();

    const larger = await storeFiles("outputs-test", new Map([sizes(20)]));
    expect((await buildPart({ code, filesId: larger })).report.volume).toBeCloseTo(8000, 6);
    expect(counted).toHaveBeenCalledTimes(1);
    counted.mockRestore();
  });

  it("sweeps away what is neither of a document's build as it stands, its mesh with it, nor written in the last week", async () => {
    const current = await buildPart({ code: py(`show(${block(3)})`) });
    const moved = await buildPart({ code: py(`show(${block(4)})`) });
    const stored = async (b: typeof current) => [(await readOutput(b.build!.output, "objects")) !== null, (await readMade(await buildMesh(b.build!))) !== null];
    // Both are kept without anybody waiting (outputs.ts keepOutput).
    await vi.waitFor(async () => expect([await stored(current), await stored(moved)]).toEqual([[true, true], [true, true]]));

    const keep = new Set([current.build!.output]);
    await sweepOutputs(keep);
    expect([await stored(current), await stored(moved)]).toEqual([[true, true], [true, true]]);
    await sweepOutputs(keep, Date.now() + 8 * 24 * 60 * 60 * 1000);
    expect([await stored(current), await stored(moved)]).toEqual([[true, true], [false, false]]);
  });

  // Last: what it starts again is the process.
  it("sends a mesh another process made and kept, neither making it nor putting it again", async () => {
    const put = vi.spyOn(blobs, "putBlob");
    const { build } = await buildPart({ code: py(`show(${block(6)})`) });
    const name = await buildMesh(build!);
    // Kept without anybody waiting: every write waited for, those a write starts once it is done among them.
    for (let i = 0; i < put.mock.results.length; i++) await put.mock.results[i].value;
    put.mockRestore();
    const mesh = await readMade(name);

    // A home that slept starts afresh: a new process, which has made nothing, and keeps things where this one does
    // (in the run over a box its setup loaded the stores before this file named a folder of its own).
    process.env.APP_DOCS = DOCS;
    await restart();
    const again = await import("../../cad/read");
    const asked = vi.spyOn(await import("./box"), "inBox");
    const putting = vi.spyOn(await import("../../store/blobs"), "putBlob");
    expect(await again.buildMesh(build!)).toBe(name);
    expect(asked).not.toHaveBeenCalled();
    expect(putting).not.toHaveBeenCalled();
    expect(await (await import("./outputs")).readMade(name)).toEqual(mesh);
    asked.mockRestore();
    putting.mockRestore();
  });
});

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { restart } from "../testing/restart";

/**
 * Local SQLite + CAS store contracts: atomic publish with CAS conflict checks,
 * ordered writes, restart survival, tree deduplication and GC expiry/freshening,
 * damaged blob detection, blob prefix deletion, partial-write cleanup, plugin
 * inventory persistence, and issue report withdrawal.
 */
const shared = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const before = process.env.APP_DOCS;
  process.env.APP_DOCS = mkdtempSync(join(tmpdir(), "cad-storage-docs-"));
  return before;
});
afterAll(() => {
  if (shared === undefined) delete process.env.APP_DOCS;
  else process.env.APP_DOCS = shared;
});
afterEach(() => void vi.useRealTimers());

const stores = async () => ({
  ...(await import("./store")),
  ...(await import("./project")),
  ...(await import("./blobs")),
  ...(await import("../cad/print/inventory/store")),
  ...(await import("./reports")),
});

/** A folder of files, and their paths sorted by UTF-8 bytes. */
const folder = (files: Record<string, string | Uint8Array>) => {
  const dir = mkdtempSync(join(tmpdir(), "cad-storage-"));
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  return { dir, paths: Object.keys(files).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))) };
};

let n = 0;
const fresh = (name: string) => `${name}-${Date.now()}-${n++}`;
const bytes = (text: string) => new TextEncoder().encode(text);

describe("the documents", () => {
  it("keeps the last of several writes in order, and lists documents newest first", async () => {
    const { documentStore } = await stores();
    const [older, newer] = [fresh("order"), fresh("order")];
    expect(documentStore.load(older)).toBeNull();
    for (let i = 1; i <= 8; i++) documentStore.save(older, { id: older, title: `write ${i}`, code: "cube(1);", updatedAt: 1000 + i });
    documentStore.save(newer, { id: newer, code: "", turns: [{ turn: "t1", startedAt: 1 }], updatedAt: 5000 });
    expect(documentStore.load(older)).toMatchObject({ title: "write 8", updatedAt: 1008 });
    const listed = documentStore.list().filter((d) => [older, newer].includes(d.id));
    expect(listed).toEqual([
      { id: newer, code: "", versions: 0, updatedAt: 5000, worked: true },
      { id: older, title: "write 8", code: "cube(1);", versions: 0, updatedAt: 1008, worked: false },
    ]);
  });

  it("moves a document's history, draft, and JSON atomically, and rejects stale expected ids whole", async () => {
    const { documentStore } = await stores();
    const id = fresh("publish");
    const first = { id: "v1", at: 1_000_000, label: "one", code: "cube(1);" };
    const second = { id: "v2", at: 2_000_000, label: "two", code: "cube(2);" };
    const draft = { id: "d1", at: 2_500_000, code: "cube(2" };

    documentStore.publish(id, { version: { ...first, from: null } }, { id, code: "cube(1);", updatedAt: 1 });
    // Stale expected head (`from: null` when head is `v1`) refuses version, draft, and document JSON together.
    expect(() => documentStore.publish(id, { version: { ...second, from: null }, draft }, { id, code: "cube(2);", updatedAt: 2 })).toThrow();
    expect(documentStore.head(id)).toBe("v1");
    expect(documentStore.history(id).draft).toBeUndefined();
    expect(documentStore.load(id)).toMatchObject({ code: "cube(1);", updatedAt: 1 });

    documentStore.publish(id, { version: { ...second, from: "v1" }, draft }, { id, code: "cube(2);", updatedAt: 3 });
    expect(documentStore.head(id)).toBe("v2");
    expect(documentStore.history(id).draft).toEqual(draft);
    expect(documentStore.load(id)).toMatchObject({ code: "cube(2);", updatedAt: 3 });
    expect(documentStore.list().find((d) => d.id === id)).toMatchObject({ versions: 2, worked: true });

    // Coalescing replaces the tip in place without adding a third version.
    const replaced = { id: "v2b", at: 2_600_000, label: "two", code: "cube(2.5);" };
    documentStore.publish(id, { version: { ...replaced, replace: true, from: "v2" } }, { id, code: "cube(2.5);", updatedAt: 4 });
    expect(documentStore.history(id).versions.map((v) => v.id)).toEqual(["v1", "v2b"]);

    // Dropping a draft checks `fromDraft` and refuses when stale.
    expect(() => documentStore.publish(id, { draft: null, fromDraft: "wrong" })).toThrow();
    documentStore.publish(id, { draft: null, fromDraft: "d1" });
    expect(documentStore.draftId(id)).toBeUndefined();
  });

  it("gives a fresh process a document's versions, draft, and supporting files exactly", async () => {
    const before = await stores();
    const id = fresh("restart");
    const binary = new Uint8Array([0, 255, 10, 13, 0, 1]);
    const files = new Map<string, Uint8Array>([
      ["lib/part.py", bytes("def part(): return Box(4, 4, 4)")],
      ["assets/é ü.bin", binary],
      ["empty.txt", new Uint8Array()],
    ]);
    const filesId = (await before.storeFiles(id, files))!;
    let tip: string | null = null;
    for (let v = 1; v <= 3; v++) {
      const vid = `${id}-v${v}`;
      before.documentStore.publish(id, { version: { id: vid, at: v * 1_000_000, label: `version ${v}`, code: `show(Box(${v}, ${v}, ${v}))`, filesId, turn: "turn-1", from: tip } });
      tip = vid;
    }
    const draft = { id: `${id}-draft`, at: 4_000_000, code: "show(Box(", filesId };
    before.documentStore.publish(id, { draft }, { id, code: "show(Box(3, 3, 3))", filesId, updatedAt: 9 });

    await restart();
    const after = await stores();
    expect(after.documentStore.load(id)).toMatchObject({ code: "show(Box(3, 3, 3))", filesId, updatedAt: 9 });
    expect(after.documentStore.anchored(id)).toEqual([filesId]);
    const { versions, draft: draftBack } = after.documentStore.history(id);
    expect(versions.map((v) => [v.label, v.at, v.code, v.filesId, v.turn])).toEqual([1, 2, 3].map((v) => [`version ${v}`, v * 1_000_000, `show(Box(${v}, ${v}, ${v}))`, filesId, "turn-1"]));
    expect(draftBack).toEqual(draft);
    const back = await after.filesOf(filesId);
    expect([...back.keys()].sort()).toEqual([...files.keys()].sort());
    for (const [path, body] of files) expect(Buffer.compare(back.get(path)!, body), path).toBe(0);
  });

  it("removes a document whole, and leaves another its files, including shared ones", async () => {
    const before = await stores();
    const [gone, stays] = [fresh("gone"), fresh("stays")];
    const { dir, paths } = folder({ "common/std.py": "def common(): return Box(1, 1, 1)" });
    const common = (await before.documentStore.storeTree({ dir, paths }))!;
    const own = (await before.storeFiles(gone, new Map([["own.py", bytes(`# ${gone}`)]])))!;
    for (const id of [gone, stays]) {
      before.documentStore.anchor(id, common);
      before.documentStore.publish(id, { version: { id: `${id}-v1`, at: 1_000_000, label: "one", code: "show(common())", filesId: common, from: null } }, { id, code: "show(common())", filesId: common, updatedAt: 1 });
    }
    expect(before.documentStore.anchored(gone)).toContain(own);

    before.documentStore.remove(gone);
    expect(before.documentStore.load(gone)).toBeNull();
    expect(before.documentStore.history(gone).versions).toEqual([]);
    expect(before.documentStore.anchored(gone)).toEqual([]);
    expect(before.documentStore.list().map((d) => d.id)).not.toContain(gone);

    await restart();
    const after = await stores();
    expect(after.documentStore.anchored(stays)).toEqual([common]);
    expect(Buffer.from((await after.filesOf(common)).get("common/std.py")!).toString()).toBe("def common(): return Box(1, 1, 1)");
  });

  it("re-anchors files when a deleted document id is recreated, and GC retains anchored or recently freshened trees while pruning orphans and stale temps", async () => {
    const { documentStore, filesOf, storeFiles } = await stores();
    const id = fresh("again");
    const kept = new Map([["lib/part.py", bytes(`def part(): return Box(3, 3, 3) # ${id}`)]]);
    const tree = (await storeFiles(id, kept))!;
    documentStore.remove(id);
    expect(await storeFiles(id, kept)).toBe(tree);
    expect(documentStore.anchored(id)).toEqual([tree]);
    await documentStore.gc(true);
    expect([...(await filesOf(tree)).keys()]).toEqual(["lib/part.py"]);

    // Unanchored trees expire after 5 minutes unless freshened by another storeTree call.
    const lost = folder({ "lost.txt": `lost ${Date.now()}` });
    const again = folder({ "again.txt": `again ${Date.now()}` });
    const lostTree = (await documentStore.storeTree(lost))!;
    const againTree = (await documentStore.storeTree(again))!;
    const staleTmpDir = join(process.env.APP_DOCS!, "blobs", "cas", "00");
    mkdirSync(staleTmpDir, { recursive: true });
    const deadTmp = join(staleTmpDir, "dead.tmp");
    const liveTmp = join(staleTmpDir, "live.tmp");
    writeFileSync(deadTmp, "partial");
    utimesSync(deadTmp, new Date(Date.now() - 2 * 3600_000), new Date(Date.now() - 2 * 3600_000));
    writeFileSync(liveTmp, "partial");

    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 10 * 60_000 });
    expect(await documentStore.storeTree(again)).toBe(againTree);
    await documentStore.gc(false);
    expect([existsSync(deadTmp), existsSync(liveTmp)]).toEqual([false, true]);
    rmSync(liveTmp, { force: true });
    expect(Buffer.from((await filesOf(againTree)).get("again.txt")!).toString()).toMatch(/^again/);
    await expect(filesOf(lostTree)).rejects.toThrow();
  });

  it("diffs file trees via changedPaths and catches damaged CAS blobs on read", async () => {
    const { documentStore, filesOf, storeFiles } = await stores();
    const id = fresh("diff");
    const a = (await storeFiles(id, new Map([["same.py", bytes("x = 1")], ["edit.py", bytes("y = 1")], ["drop.py", bytes("z = 1")]])))!;
    const b = (await storeFiles(id, new Map([["same.py", bytes("x = 1")], ["edit.py", bytes("y = 2")], ["add.py", bytes("w = 1")]])))!;
    expect(documentStore.changedPaths(a, a)).toEqual([]);
    const diff = documentStore.changedPaths(a, b);
    expect(diff.map((d) => [d.path, Boolean(d.from), Boolean(d.to)])).toEqual([
      ["add.py", false, true],
      ["drop.py", true, false],
      ["edit.py", true, true],
    ]);

    // Corrupting a CAS blob on disk is detected on read via its SHA-256 hash.
    const corruptDoc = fresh("corrupt");
    const cTree = (await storeFiles(corruptDoc, new Map([["data.bin", bytes(`unique-corrupt-${corruptDoc}`)]])))!;
    const hash = documentStore.listTree(cTree).get("data.bin")!;
    writeFileSync(join(process.env.APP_DOCS!, "blobs", "cas", hash.slice(0, 2), hash), "tampered");
    await expect(filesOf(cTree)).rejects.toThrow(/damaged/);
  });
});

describe("the blobs", () => {
  it("keeps bytes by key, streams them as they are read, and takes with a prefix what is under it, not what only starts like it", async () => {
    const { deleteBlobs, getBlob, putBlob, streamBlob } = await stores();
    const at = fresh("blobs");
    const body = new Uint8Array([0, 1, 2, 255]);
    await putBlob(`${at}/1/a b.jpg`, body);
    await putBlob(`${at}/10/a.jpg`, bytes("ten"));
    await putBlob(`${at}/1/again/é.jpg`, bytes("deeper"));
    expect(Buffer.compare((await getBlob(`${at}/1/a b.jpg`))!, body)).toBe(0);
    expect(Buffer.compare(new Uint8Array(await new Response(await streamBlob(`${at}/1/a b.jpg`)).arrayBuffer()), body)).toBe(0);
    expect(await getBlob(`${at}/2/a.jpg`)).toBeNull();
    expect(await streamBlob(`${at}/2/a.jpg`)).toBeNull();
    await putBlob(`${at}/10/a.jpg`, bytes("ten again"));

    await deleteBlobs(`${at}/1`);
    expect(await getBlob(`${at}/1/a b.jpg`)).toBeNull();
    expect(await getBlob(`${at}/1/again/é.jpg`)).toBeNull();
    expect(Buffer.from((await getBlob(`${at}/10/a.jpg`))!).toString()).toBe("ten again");
    await deleteBlobs(`${at}/10/`);
    expect(await getBlob(`${at}/10/a.jpg`)).toBeNull();
    await deleteBlobs(`${at}/never-there`);
  });

  // A write the disk takes only part of: in a process whose files may grow to 8 KiB (`ulimit -f`), POSIX only.
  it.runIf(process.platform !== "win32")("keeps nothing of a write the disk could not take whole, so its room is there for the next", async () => {
    const { getBlob } = await stores();
    const key = `media/${fresh("full")}/photo.jpg`;
    const put = `const { putBlob } = await import("./src/store/blobs.ts"); await putBlob(${JSON.stringify(key)}, new Uint8Array(1 << 20)).catch((e) => console.log(e.code));`;
    const hooks = new URL("../../scripts/import-hooks.ts", import.meta.url).href;
    const run = spawnSync("bash", ["-c", `trap '' XFSZ; ulimit -f 8; exec "$0" --import "$1" --input-type=module -e "$2"`, process.execPath, hooks, put], { encoding: "utf8" });
    expect(run.stdout.trim()).toBe("EFBIG");
    expect(await getBlob(key)).toBeNull();
    expect(readdirSync(dirname(join(process.env.APP_DOCS!, "blobs", key)))).toEqual([]);
  });

  it("rejects traversal, empty, dot, and backslash keys and never reads or deletes outside DOCS/blobs", async () => {
    const { deleteBlobs, forgetDocumentBlobs, getBlob, putBlob, streamBlob, sweepBlobs } = await stores();
    const canary = join(process.env.APP_DOCS!, `blob-canary-${Date.now()}.txt`);
    writeFileSync(canary, "untouched");
    try {
      for (const bad of ["", "/", ".", "..", "a/..", "a/./b", "a//b", "/leading", "a\\b", "media/..\\..", "a\0b"]) {
        await expect(putBlob(bad, bytes("x"))).rejects.toThrow(/invalid blob key|escapes store/);
        await expect(getBlob(bad)).rejects.toThrow(/invalid blob key|escapes store/);
        await expect(streamBlob(bad)).rejects.toThrow(/invalid blob key|escapes store/);
        await expect(deleteBlobs(bad)).rejects.toThrow(/invalid blob key|escapes store/);
        await expect(sweepBlobs(bad, Date.now(), () => false)).rejects.toThrow(/invalid blob key|escapes store/);
      }
      await expect(putBlob("a/trailing/", bytes("x"))).rejects.toThrow(/invalid blob key/);
      await expect(getBlob("a/trailing/")).rejects.toThrow(/invalid blob key/);
      await expect(forgetDocumentBlobs("..")).rejects.toThrow(/invalid blob key/);
      await expect(forgetDocumentBlobs("../../canary")).rejects.toThrow(/invalid blob key/);
      expect(existsSync(canary)).toBe(true);
    } finally {
      rmSync(canary, { force: true });
    }
  });
});

describe("a plugin's own records, the inventory's", () => {
  it("keeps its lines in the order added, changes and removes one by its id, and holds no more than its limit", async () => {
    const { dropStock, putStock, readInventory } = await stores();
    expect(await readInventory()).toEqual([]);
    await putStock({ kind: "Magnets", name: "Disc magnet 6 × 3 mm", amount: { n: 40 } });
    await putStock({ kind: "Filament", name: "PLA matte black" });
    const lines = (await putStock({ kind: "Screws", name: "M3×8 socket head", amount: { n: 0 } })) as Array<{ id: string; kind: string; name: string; amount?: { n: number } }>;
    expect(lines.map(({ id: _, ...line }) => line)).toEqual([
      { kind: "Magnets", name: "Disc magnet 6 × 3 mm", amount: { n: 40 } },
      { kind: "Filament", name: "PLA matte black" },
      { kind: "Screws", name: "M3×8 socket head", amount: { n: 0 } },
    ]);
    const changed = (await putStock({ id: lines[0].id, kind: "Magnets", name: "Disc magnet 6 × 2 mm" })) as typeof lines;
    expect(changed.map((l) => l.name)).toEqual(["Disc magnet 6 × 2 mm", "PLA matte black", "M3×8 socket head"]);
    expect(changed[0]).toEqual({ id: lines[0].id, kind: "Magnets", name: "Disc magnet 6 × 2 mm" });
    expect(await putStock({ id: "no-such-line", kind: "Magnets", name: "x" })).toEqual({ refused: expect.stringContaining("no line") });
    expect((await dropStock(lines[1].id)).map((l) => l.kind)).toEqual(["Magnets", "Screws"]);

    await restart();
    const after = await stores();
    expect((await after.readInventory()).map((l) => l.kind)).toEqual(["Magnets", "Screws"]);
    for (let i = 2; i < 1000; i++) await after.putStock({ kind: "Fill", name: `line ${i}` });
    expect(await after.putStock({ kind: "One", name: "too many" })).toEqual({ refused: expect.stringContaining("at most 1000") });
    expect(await after.readInventory()).toHaveLength(1000);
  });

  it("takes a part's colors from the printer until that is turned off, and again once it is turned on", async () => {
    const { colorsFromPrinter, readInventory, setColorsFromPrinter } = await stores();
    const lines = (await readInventory()).length;
    expect(await colorsFromPrinter()).toBe(true);
    await setColorsFromPrinter(false);
    await restart();
    const after = await stores();
    expect(await after.colorsFromPrinter()).toBe(false);
    await after.setColorsFromPrinter(true);
    expect(await after.colorsFromPrinter()).toBe(true);
    expect(await after.readInventory()).toHaveLength(lines);
  });
});

describe("the reports", () => {
  it("lists what was filed newest first, reads one by its id, and has none of one withdrawn", async () => {
    const { fileReport } = await stores();
    const report = (title: string) => ({ kind: "bug", title, happened: "h".repeat(4000), said: "They said nothing.", repro: "Open a new document.", door: "mcp" });
    expect(await fileReport({ ...report("no door"), door: "window" })).toEqual({ refused: expect.stringContaining("door") });
    const first = (await fileReport(report("first"))) as { id: string; at: number };
    const second = (await fileReport(report("second"))) as { id: string; at: number };
    expect(second.id).not.toBe(first.id);

    await restart();
    const after = await stores();
    expect((await after.listReports()).map((r) => r.title)).toEqual(["second", "first"]);
    expect(await after.readReport(first.id)).toEqual({ ...report("first"), ...first });
    expect(await after.withdrawReport(first.id)).toBe(true);
    expect(await after.withdrawReport(first.id)).toBe(false);
    expect(await after.readReport(first.id)).toBeUndefined();
    expect((await after.listReports()).map((r) => r.id)).toEqual([second.id]);
  });
});

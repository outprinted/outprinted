import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { lastOpened, opened } from "./opened";
import { changeSetup, setup } from "./setup";
import { DOCS, documentStore, readKv } from "./store";

/**
 * Resilience of the SQLite document and CAS store (`store.ts`) against corrupt
 * database rows: GC aborts its CAS blob unlink pass when any tree manifest is
 * unreadable (preserving blobs rather than risking data loss), loading a
 * document with corrupt JSON throws instead of returning null, and `setup`/
 * `opened` persist atomically in `documents.db` (`kv`) with safe legacy migration.
 */
afterEach(() => vi.restoreAllMocks());

describe("SQLite store corruption hardening", () => {
  it("logs and aborts CAS blob deletion when a tree manifest is corrupt, preserving blobs until repaired", async () => {
    const keptTree = (await documentStore.storeTree(new Map([["keep.txt", new TextEncoder().encode("keep-me")]])))!;
    documentStore.publish("gc-doc", { anchor: [keptTree] }, { id: "gc-doc", code: "", updatedAt: 1 });

    const orphanTree = (await documentStore.storeTree(new Map([["drop.txt", new TextEncoder().encode("drop-me")]])))!;
    const orphanHash = documentStore.listTree(orphanTree).get("drop.txt")!;
    const keptHash = documentStore.listTree(keptTree).get("keep.txt")!;

    // Inject a corrupt tree row anchored to the document so DELETE leaves it behind for sweepStore to parse.
    const db = new DatabaseSync(join(DOCS, "documents.db"), { timeout: 5000 });
    try {
      db.prepare("INSERT INTO trees (id, created_at, manifest) VALUES (?, ?, ?)").run("bad-tree-id", Date.now(), "{not-json");
      db.prepare("INSERT INTO doc_trees (doc_id, tree_id) VALUES (?, ?)").run("gc-doc", "bad-tree-id");
    } finally {
      db.close();
    }

    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await documentStore.gc(true);

    expect(errors.mock.calls.some((call) => String(call[0]).includes("bad-tree-id"))).toBe(true);
    // Corrupt manifest aborts CAS deletion: neither orphan nor kept blobs are unlinked.
    expect(existsSync(join(DOCS, "blobs", "cas", orphanHash.slice(0, 2), orphanHash))).toBe(true);
    expect(existsSync(join(DOCS, "blobs", "cas", keptHash.slice(0, 2), keptHash))).toBe(true);

    // Once the corrupt row is removed, GC sweeps unreferenced blobs normally while retaining referenced ones.
    const repair = new DatabaseSync(join(DOCS, "documents.db"), { timeout: 5000 });
    try {
      repair.prepare("DELETE FROM doc_trees WHERE tree_id = ?").run("bad-tree-id");
      repair.prepare("DELETE FROM trees WHERE id = ?").run("bad-tree-id");
    } finally {
      repair.close();
    }
    await documentStore.gc(true);
    expect(existsSync(join(DOCS, "blobs", "cas", orphanHash.slice(0, 2), orphanHash))).toBe(false);
    expect(existsSync(join(DOCS, "blobs", "cas", keptHash.slice(0, 2), keptHash))).toBe(true);
  });

  it("throws when loading a corrupt documents.data JSON row instead of returning null and risking silent overwrite", () => {
    documentStore.save("good-doc", { id: "good-doc", title: "Good", code: "", updatedAt: 10 });
    const db = new DatabaseSync(join(DOCS, "documents.db"), { timeout: 5000 });
    try {
      db.prepare("INSERT INTO documents (id, updated_at, data) VALUES (?, ?, ?)").run("corrupt-doc", 20, "{broken-json");
    } finally {
      db.close();
    }

    expect(() => documentStore.load("corrupt-doc")).toThrow(/stored document corrupt-doc is damaged/);

    // Listing still logs and skips the damaged row while returning valid documents.
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const listed = documentStore.list();
    expect(listed.map((d) => d.id)).toContain("good-doc");
    expect(listed.map((d) => d.id)).not.toContain("corrupt-doc");
    expect(errors.mock.calls.some((call) => String(call[0]).includes("corrupt-doc"))).toBe(true);
  });

  it("stores setup and opened in SQLite kv, migrates legacy JSON files, and backs up corrupt setup.json", () => {
    const clearKv = (key: string) => {
      const db = new DatabaseSync(join(DOCS, "documents.db"), { timeout: 5000 });
      try {
        db.prepare("DELETE FROM kv WHERE key = ?").run(key);
      } finally {
        db.close();
      }
    };

    // Legacy setup.json migrates into kv and is removed.
    clearKv("setup");
    const legacySetup = join(DOCS, "setup.json");
    writeFileSync(legacySetup, JSON.stringify({ asked: true, agent: false, tools: true, connected: [] }));
    expect(setup()).toEqual({ asked: true, agent: false, tools: true, connected: [] });
    expect(existsSync(legacySetup)).toBe(false);
    expect(JSON.parse(readKv("setup")!)).toMatchObject({ asked: true, agent: false, tools: true });

    // Corrupt legacy setup.json is backed up instead of silently overwritten.
    clearKv("setup");
    writeFileSync(legacySetup, "{not-valid-json");
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(setup()).toEqual({ asked: false, agent: true, tools: false, connected: [] });
    expect(existsSync(legacySetup)).toBe(false);
    expect(readFileSync(`${legacySetup}.corrupt`, "utf8")).toBe("{not-valid-json");
    expect(errors.mock.calls.some((call) => String(call[0]).includes("setup.json is damaged"))).toBe(true);
    rmSync(`${legacySetup}.corrupt`, { force: true });

    // changeSetup persists atomically in kv.
    changeSetup((s) => ({ ...s, asked: true }));
    expect(setup().asked).toBe(true);

    // Legacy opened.json migrates into kv and subsequent updates persist in kv.
    clearKv("opened");
    const legacyOpened = join(DOCS, "opened.json");
    writeFileSync(legacyOpened, JSON.stringify({ id: "doc-from-json" }));
    expect(lastOpened()).toBe("doc-from-json");
    expect(existsSync(legacyOpened)).toBe(false);
    opened("doc-in-sqlite");
    expect(lastOpened()).toBe("doc-in-sqlite");
    expect(readKv("opened")).toBe("doc-in-sqlite");
  });
});

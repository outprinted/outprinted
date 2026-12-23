import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, utimesSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DOCS_DIR, ROOT } from "../shared/env";
import { atomicWrite } from "@platform/shared/files.ts";
import { onStop, perProcess } from "@platform/shared/process.ts";
import { type DocChanges, driverKept, type StoredDoc, type StoredDraft, type StoredSummary, type StoredVersion, summaryOf } from "./storage";

/**
 * Local SQLite document store (`<DOCS>/documents.db`, WAL + full sync) with
 * content-addressed supporting file blobs under `<DOCS>/blobs/cas/` and a `kv`
 * table for small process-shared settings (`setup`, `opened`).
 */

export const DOCS = process.env.APP_DOCS ?? join(ROOT, DOCS_DIR);

/** Unreferenced trees and blobs stay this long so concurrent writes can anchor them before GC runs. */
const EXPIRY_MS = 5 * 60 * 1000;
const TMP_STALE_MS = 60 * 60 * 1000;
const STRETCH_MS = 20;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  updated_at INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS documents_updated_at ON documents (updated_at DESC);
CREATE TABLE IF NOT EXISTS versions (
  doc_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  id TEXT NOT NULL,
  at INTEGER NOT NULL,
  label TEXT NOT NULL,
  code TEXT NOT NULL,
  edit TEXT,
  turn TEXT,
  author TEXT,
  files_id TEXT,
  links TEXT,
  PRIMARY KEY (doc_id, seq)
);
CREATE INDEX IF NOT EXISTS versions_id ON versions (id);
CREATE TABLE IF NOT EXISTS drafts (
  doc_id TEXT PRIMARY KEY,
  id TEXT NOT NULL,
  at INTEGER NOT NULL,
  code TEXT NOT NULL,
  turn TEXT,
  files_id TEXT
);
CREATE TABLE IF NOT EXISTS trees (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  manifest TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS doc_trees (
  doc_id TEXT NOT NULL,
  tree_id TEXT NOT NULL,
  PRIMARY KEY (doc_id, tree_id)
);
CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS doc_trees_tree ON doc_trees (tree_id);
CREATE INDEX IF NOT EXISTS versions_files ON versions (files_id) WHERE files_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS drafts_files ON drafts (files_id) WHERE files_id IS NOT NULL;
`;

class RefConflict extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RefConflict";
  }
}

/** Lets other work in: after a stretch on the CPU, yields to the event loop once. */
export function breather(): () => Promise<void> {
  let since = performance.now();
  return async () => {
    if (performance.now() - since < STRETCH_MS) return;
    await new Promise((r) => setImmediate(r));
    since = performance.now();
  };
}

/** Run `work` inside one immediate SQLite write transaction, rolling back on error. */
function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = work();
    db.exec("COMMIT");
    return out;
  } catch (e) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // SQLite may have rolled back already (e.g. disk full).
    }
    throw e;
  }
}

const casDir = (docsDir = DOCS) => join(docsDir, "blobs", "cas");
const casPath = (hash: string, docsDir = DOCS) => join(casDir(docsDir), hash.slice(0, 2), hash);
const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

/** Store content-addressed bytes on disk (fsynced); freshens mtime when already present so GC retains it. */
function writeCasBlob(bytes: Uint8Array, docsDir = DOCS): string {
  const hash = sha256(bytes);
  const dest = casPath(hash, docsDir);
  if (existsSync(dest)) {
    try {
      const now = new Date();
      utimesSync(dest, now, now);
      return hash;
    } catch {
      // Swept concurrently: write again below.
    }
  }
  mkdirSync(dirname(dest), { recursive: true });
  try {
    atomicWrite(dest, bytes, { sync: true });
    // Align mtime with JS Date.now() (including tests using fake timers) so GC honors the expiry window.
    const now = new Date();
    utimesSync(dest, now, now);
  } catch (e) {
    // Another writer placed the identical blob first (Windows refuses rename over an open target).
    if (existsSync(dest)) {
      try {
        const now = new Date();
        utimesSync(dest, now, now);
      } catch {
        // Already present on disk.
      }
      return hash;
    }
    throw e;
  }
  return hash;
}

/** Read and hash-verify one CAS blob; returns undefined when absent, throws when damaged. */
function readCasBlob(hash: string): Buffer | undefined {
  if (!/^[0-9a-f]{64}$/.test(hash)) return undefined;
  let body: Buffer;
  try {
    body = readFileSync(casPath(hash));
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    throw e;
  }
  if (sha256(body) !== hash) throw new Error(`stored file ${hash} is damaged`);
  return body;
}

/** Parse a canonical JSON tree manifest (`[[path, blobHash], ...]`) into path → hash. */
function parseManifest(manifest: string): Map<string, string> {
  if (!manifest) return new Map();
  const parsed: unknown = JSON.parse(manifest);
  if (!Array.isArray(parsed)) throw new Error("tree manifest is not an array");
  return new Map(parsed as Array<[string, string]>);
}

/** Format sorted path → hash pairs as a deterministic JSON manifest string. */
function formatManifest(entries: Array<[string, string]>): string {
  const sorted = [...entries].sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return JSON.stringify(sorted);
}

interface DbSlot {
  db?: DatabaseSync;
  docs?: string;
  gcTimer?: NodeJS.Timeout;
  stopHook?: () => void;
  close(): void;
}

/** Process-wide database handle and GC timer (@platform/shared/process.ts), closed on stop and test restarts. */
const machine = perProcess<DbSlot>("documentsDb", () => ({
  close() {
    if (this.gcTimer) {
      clearInterval(this.gcTimer);
      this.gcTimer = undefined;
    }
    this.stopHook?.();
    this.stopHook = undefined;
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // Already closed.
      }
      this.db = undefined;
      this.docs = undefined;
    }
  },
}));

const collecting = perProcess("documentsCollecting", () => ({ current: undefined as Promise<void> | undefined }));
/** The trees this process has anchored for each document, so anchoring a set again costs no write. */
const anchoredTrees = perProcess("anchored", () => new Map<string, Set<string>>());

/** Open `<DOCS>/documents.db` lazily. */
function openDb(): DatabaseSync {
  if (machine.db && machine.docs === DOCS) return machine.db;
  if (machine.db) machine.close();
  mkdirSync(DOCS, { recursive: true, mode: 0o700 });
  const dbPath = join(DOCS, "documents.db");
  const db = new DatabaseSync(dbPath, { timeout: 5000 });
  if (process.platform !== "win32") {
    try {
      chmodSync(dbPath, 0o600);
    } catch {
      // Ignore filesystems that do not support POSIX chmod.
    }
  }
  try {
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    db.exec(SCHEMA);
    // What a version was built against (src/document/links.ts), added after the first release with versions in SQLite. Two processes opening one store at once may both find it missing: the second's is no error.
    if (!(db.prepare("PRAGMA table_info(versions)").all() as Array<{ name: string }>).some((c) => c.name === "links")) {
      try {
        db.exec("ALTER TABLE versions ADD COLUMN links TEXT");
      } catch (e) {
        if (!/duplicate column name/i.test(e instanceof Error ? e.message : String(e))) throw e;
      }
    }
  } catch (e) {
    try {
      db.close();
    } catch {
      // Ignore close failure while unwinding init error.
    }
    throw e;
  }
  machine.db = db;
  machine.docs = DOCS;
  machine.stopHook = onStop(() => machine.close());
  if (!machine.gcTimer) {
    machine.gcTimer = setInterval(() => void runGc(false), 60 * 60 * 1000);
    machine.gcTimer.unref();
  }
  return db;
}

function runGc(now = false): Promise<void> {
  if (collecting.current && !now) return collecting.current;
  const running = (collecting.current ?? Promise.resolve())
    .then(() => sweepStore(now))
    .catch((e) => console.error(`[cad] collecting document storage: ${e instanceof Error ? e.message : e}`))
    .finally(() => {
      if (collecting.current === running) collecting.current = undefined;
    });
  collecting.current = running;
  return running;
}

async function sweepStore(now: boolean): Promise<void> {
  const db = openDb();
  const cutoff = now ? Number.MAX_SAFE_INTEGER : Date.now() - EXPIRY_MS;
  const tmpCutoff = now ? Number.MAX_SAFE_INTEGER : Date.now() - TMP_STALE_MS;
  const trees = transaction(db, () => {
    db.prepare(
      `DELETE FROM trees
       WHERE created_at < ?
         AND id NOT IN (SELECT tree_id FROM doc_trees)
         AND id NOT IN (SELECT files_id FROM versions WHERE files_id IS NOT NULL)
         AND id NOT IN (SELECT files_id FROM drafts WHERE files_id IS NOT NULL)`,
    ).run(cutoff);
    return db.prepare("SELECT id, manifest FROM trees").all() as Array<{ id: string; manifest: string }>;
  });
  const keep = new Set<string>();
  for (const { id, manifest } of trees) {
    try {
      for (const hash of parseManifest(manifest).values()) keep.add(hash);
    } catch (e) {
      // Abort the CAS unlink pass rather than risk deleting blobs referenced by an unreadable manifest.
      console.error(`[cad] aborting CAS sweep: corrupt tree manifest ${id}: ${e instanceof Error ? e.message : e}`);
      return;
    }
  }

  const root = casDir();
  let buckets: string[];
  try {
    buckets = readdirSync(root);
  } catch {
    return;
  }
  const pause = breather();
  for (const bucket of buckets) {
    if (!/^[0-9a-f]{2}$/.test(bucket)) continue;
    const folder = join(root, bucket);
    let names: string[];
    try {
      names = readdirSync(folder);
    } catch {
      continue;
    }
    for (const name of names) {
      const full = join(folder, name);
      try {
        if (name.endsWith(".tmp")) {
          if (statSync(full).mtimeMs < tmpCutoff) rmSync(full, { force: true });
        } else if (/^[0-9a-f]{64}$/.test(name) && !keep.has(name) && statSync(full).mtimeMs < cutoff) {
          rmSync(full, { force: true });
        }
      } catch {
        // Gone already.
      }
      await pause();
    }
    try {
      rmdirSync(folder);
    } catch {
      // Not empty.
    }
  }
}

const toVersion = (r: Record<string, unknown>): StoredVersion => ({
  id: String(r.id),
  at: Number(r.at),
  label: String(r.label),
  code: String(r.code),
  ...(r.edit != null ? { edit: String(r.edit) } : {}),
  ...(r.turn != null ? { turn: String(r.turn) } : {}),
  ...(r.author != null ? { author: String(r.author) } : {}),
  ...(r.files_id != null ? { filesId: String(r.files_id) } : {}),
  ...(r.links != null ? { links: String(r.links) } : {}),
});

const toDraft = (r: Record<string, unknown>): StoredDraft => ({
  id: String(r.id),
  at: Number(r.at),
  code: String(r.code),
  ...(r.turn != null ? { turn: String(r.turn) } : {}),
  ...(r.files_id != null ? { filesId: String(r.files_id) } : {}),
});

function readTreeManifest(id: string): Map<string, string> {
  const row = openDb().prepare("SELECT manifest FROM trees WHERE id = ?").get(id) as { manifest: string } | undefined;
  if (!row) throw new Error(`no stored tree ${id}`);
  return parseManifest(row.manifest);
}

/** Write a document's JSON, in place of what it was. */
function saveDocRow(db: DatabaseSync, id: string, doc: StoredDoc): void {
  db.prepare("INSERT INTO documents (id, updated_at, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at, data = excluded.data").run(id, Number(doc.updatedAt) || 0, JSON.stringify(doc));
}

/** Read a small string entry from `documents.db`'s `kv` table. */
export function readKv(key: string): string | undefined {
  const row = openDb().prepare("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value;
}

/** Write a small string entry atomically to `documents.db`'s `kv` table. */
export function writeKv(key: string, value: string): void {
  openDb().prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

/** The documents in SQLite (`documents.db`) and their supporting files in `blobs/cas/`. */
export const documentStore = {
  load(id: string): Record<string, unknown> | null {
    const row = openDb().prepare("SELECT data FROM documents WHERE id = ?").get(id) as { data: string } | undefined;
    if (!row) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.data);
    } catch (e) {
      // Throw rather than returning null so callers never treat a damaged row as absent and overwrite it.
      throw new Error(`stored document ${id} is damaged`, { cause: e });
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`stored document ${id} is damaged`);
    }
    return parsed as Record<string, unknown>;
  },

  save(id: string, doc: StoredDoc): void {
    saveDocRow(openDb(), id, doc);
  },

  history(id: string): { versions: StoredVersion[]; draft?: StoredDraft } {
    const db = openDb();
    const versions = (db.prepare("SELECT id, at, label, code, edit, turn, author, files_id, links FROM versions WHERE doc_id = ? ORDER BY seq ASC").all(id) as Array<Record<string, unknown>>).map(toVersion);
    const draftRow = db.prepare("SELECT id, at, code, turn, files_id FROM drafts WHERE doc_id = ?").get(id) as Record<string, unknown> | undefined;
    return { versions, ...(draftRow ? { draft: toDraft(draftRow) } : {}) };
  },

  head(id: string): string | undefined {
    const row = openDb().prepare("SELECT id FROM versions WHERE doc_id = ? ORDER BY seq DESC LIMIT 1").get(id) as { id: string } | undefined;
    return row?.id;
  },

  draftId(id: string): string | undefined {
    const row = openDb().prepare("SELECT id FROM drafts WHERE doc_id = ?").get(id) as { id: string } | undefined;
    return row?.id;
  },

  anchored(id: string): string[] {
    return (openDb().prepare("SELECT tree_id FROM doc_trees WHERE doc_id = ? ORDER BY tree_id").all(id) as Array<{ tree_id: string }>).map((r) => r.tree_id);
  },

  /** Anchor a tree of supporting files to a document so GC retains it while the document exists. */
  anchor(id: string, tree: string): void {
    if (anchoredTrees.get(id)?.has(tree)) return;
    documentStore.publish(id, { anchor: [tree] });
    const trees = anchoredTrees.get(id) ?? new Set<string>();
    anchoredTrees.set(id, trees.add(tree));
  },

  readPrograms(ids: string[]): Map<string, string> {
    const out = new Map<string, string>();
    const unique = [...new Set(ids)];
    if (!unique.length) return out;
    const db = openDb();
    for (let i = 0; i < unique.length; i += 500) {
      const chunk = unique.slice(i, i + 500);
      const rows = db.prepare(`SELECT id, code FROM versions WHERE id IN (${chunk.map(() => "?").join(",")})`).all(...chunk) as Array<{ id: string; code: string }>;
      for (const r of rows) out.set(r.id, r.code);
    }
    return out;
  },

  publish(id: string, changes: DocChanges, doc?: StoredDoc): void {
    const db = openDb();
    transaction(db, () => {
      const hasTree = db.prepare("SELECT 1 FROM trees WHERE id = ?");
      if (changes.anchor?.length) for (const t of changes.anchor) if (!hasTree.get(t)) throw new Error(`tree ${t} is not stored`);
      if (changes.version?.filesId && !hasTree.get(changes.version.filesId)) throw new Error(`tree ${changes.version.filesId} is not stored`);
      if (changes.draft && changes.draft.filesId && !hasTree.get(changes.draft.filesId)) throw new Error(`tree ${changes.draft.filesId} is not stored`);

      const tip = db.prepare("SELECT id, seq FROM versions WHERE doc_id = ? ORDER BY seq DESC LIMIT 1").get(id) as { id: string; seq: number } | undefined;
      if (changes.version && changes.version.from !== undefined) {
        const current = tip?.id ?? null;
        if (current !== changes.version.from) throw new RefConflict(`versions for ${id} is ${current ?? "none"}, not ${changes.version.from ?? "none"}`);
      }
      if (changes.fromDraft !== undefined) {
        const current = (db.prepare("SELECT id FROM drafts WHERE doc_id = ?").get(id) as { id: string } | undefined)?.id ?? null;
        if (current !== changes.fromDraft) throw new RefConflict(`draft for ${id} is ${current ?? "none"}, not ${changes.fromDraft ?? "none"}`);
      }

      if (changes.version) {
        const v = changes.version;
        let seq: number;
        if (v.replace && tip) {
          db.prepare("DELETE FROM versions WHERE doc_id = ? AND seq = ?").run(id, tip.seq);
          seq = tip.seq;
        } else {
          seq = (tip?.seq ?? 0) + 1;
        }
        db.prepare("INSERT INTO versions (id, doc_id, seq, at, label, code, edit, turn, author, files_id, links) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
          v.id,
          id,
          seq,
          v.at,
          v.label,
          v.code,
          v.edit ?? null,
          v.turn ?? null,
          v.author ?? null,
          v.filesId ?? null,
          v.links ?? null,
        );
      }

      if (changes.draft === null) {
        db.prepare("DELETE FROM drafts WHERE doc_id = ?").run(id);
      } else if (changes.draft !== undefined) {
        const d = changes.draft;
        db.prepare(
          "INSERT INTO drafts (doc_id, id, at, code, turn, files_id) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(doc_id) DO UPDATE SET id = excluded.id, at = excluded.at, code = excluded.code, turn = excluded.turn, files_id = excluded.files_id",
        ).run(id, d.id, d.at, d.code, d.turn ?? null, d.filesId ?? null);
      }

      if (changes.anchor?.length) {
        const insertAnchor = db.prepare("INSERT OR IGNORE INTO doc_trees (doc_id, tree_id) VALUES (?, ?)");
        for (const t of changes.anchor) insertAnchor.run(id, t);
      }

      if (doc) saveDocRow(db, id, doc);
    });
  },

  remove(id: string): void {
    const db = openDb();
    try {
      transaction(db, () => {
        db.prepare("DELETE FROM documents WHERE id = ?").run(id);
        db.prepare("DELETE FROM versions WHERE doc_id = ?").run(id);
        db.prepare("DELETE FROM drafts WHERE doc_id = ?").run(id);
        db.prepare("DELETE FROM doc_trees WHERE doc_id = ?").run(id);
      });
    } finally {
      anchoredTrees.delete(id);
    }
    void runGc(false);
  },

  list(): StoredSummary[] {
    const rows = openDb()
      .prepare(
        `SELECT d.id, d.data,
          (SELECT COUNT(*) FROM versions v WHERE v.doc_id = d.id) AS versions,
          EXISTS(SELECT 1 FROM drafts dr WHERE dr.doc_id = d.id) AS has_draft
         FROM documents d
         ORDER BY d.updated_at DESC`,
      )
      .all() as Array<{ id: string; data: string; versions: number; has_draft: number }>;
    const out: StoredSummary[] = [];
    for (const r of rows) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(r.data);
      } catch (e) {
        console.error(`[cad] skipping corrupt document ${r.id}: ${e instanceof Error ? e.message : e}`);
        continue;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        console.error(`[cad] skipping corrupt document ${r.id}: not a JSON object`);
        continue;
      }
      const doc = parsed as Record<string, unknown>;
      const hasDrawings = Array.isArray(doc.drawings) && doc.drawings.length > 0;
      out.push(summaryOf(r.id, doc, { versions: Number(r.versions), updatedAt: Number(doc.updatedAt ?? 0), worked: driverKept(doc) || Boolean(r.has_draft) || hasDrawings }));
    }
    return out;
  },

  async storeTree(source: { dir: string; paths: string[] } | Map<string, Uint8Array>): Promise<string | undefined> {
    const items: Array<[string, () => Uint8Array]> = source instanceof Map ? [...source].map(([path, bytes]) => [path, () => bytes]) : source.paths.map((path) => [path, () => readFileSync(join(source.dir, path))]);
    if (!items.length) return undefined;
    const entries: Array<[string, string]> = [];
    const seen = new Set<string>();
    const pause = breather();
    for (const [path, read] of items) {
      if (seen.has(path)) throw new Error(`${path} is given twice`);
      seen.add(path);
      entries.push([path, writeCasBlob(read())]);
      await pause();
    }
    const manifest = formatManifest(entries);
    const id = sha256(manifest);
    openDb()
      .prepare("INSERT INTO trees (id, created_at, manifest) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET created_at = excluded.created_at")
      .run(id, Date.now(), manifest);
    return id;
  },

  listTree(tree: string): Map<string, string> {
    return readTreeManifest(tree);
  },

  changedPaths(from: string | undefined, to: string | undefined): Array<{ path: string; from?: string; to?: string }> {
    if (from === to) return [];
    const was = from ? readTreeManifest(from) : new Map<string, string>();
    const now = to ? readTreeManifest(to) : new Map<string, string>();
    const out: Array<{ path: string; from?: string; to?: string }> = [];
    for (const path of [...new Set([...was.keys(), ...now.keys()])].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))) {
      const [a, b] = [was.get(path), now.get(path)];
      if (a !== b) out.push({ path, ...(a ? { from: a } : {}), ...(b ? { to: b } : {}) });
    }
    return out;
  },

  async readBlobs(hashes: string[]): Promise<Map<string, Buffer>> {
    const got = new Map<string, Buffer>();
    const pause = breather();
    for (const hash of new Set(hashes)) {
      const body = readCasBlob(hash);
      if (body) got.set(hash, body);
      await pause();
    }
    return got;
  },

  gc: runGc,

  problem(): string | undefined {
    try {
      openDb();
      return undefined;
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  },
};

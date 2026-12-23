import { createReadStream, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { atomicWrite } from "./files";

/**
 * Local filesystem blob store under a caller-supplied root folder.
 * Keys are slash-separated paths validated against traversal, encoded per
 * segment on disk, and written atomically.
 */
export interface BlobStore {
  /** Absolute path on disk for `key`, after validating against traversal. */
  file(key: string, allowTrailingSlash?: boolean): string;
  /** Store `body` under `key`, whole or not at all. */
  put(key: string, body: Uint8Array): Promise<void>;
  /** Read `key`, or null when absent. */
  get(key: string): Promise<Uint8Array | null>;
  /** Stream `key`, or null when absent (opened upfront so concurrent sweeps leave the read intact). */
  stream(key: string): Promise<ReadableStream<Uint8Array> | null>;
  /** Delete everything under `prefix`. */
  remove(prefix: string): Promise<void>;
  /** Delete blobs directly under `prefix` older than `before` (epoch ms), except names `keep` retains. */
  sweep(prefix: string, before: number, keep: (name: string) => boolean): Promise<void>;
}

/** Create a path-safe filesystem blob store rooted at `root`. */
export function blobStore(root: string): BlobStore {
  const base = resolve(root);

  function local(key: string, allowTrailingSlash = false): string {
    const trimmed = allowTrailingSlash && key.endsWith("/") ? key.slice(0, -1) : key;
    if (!trimmed) throw new Error(`invalid blob key: ${JSON.stringify(key)}`);
    const parts = trimmed.split("/");
    for (const part of parts) {
      if (!part || part === "." || part === ".." || part.includes("\\") || part.includes("\0")) {
        throw new Error(`invalid blob key: ${JSON.stringify(key)}`);
      }
    }
    const out = resolve(base, ...parts.map(encodeURIComponent));
    const rel = relative(base, out);
    if (!rel || rel === "." || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error(`blob key escapes store: ${JSON.stringify(key)}`);
    }
    return out;
  }

  return {
    file: local,
    async put(key, body) {
      const path = local(key);
      mkdirSync(dirname(path), { recursive: true });
      atomicWrite(path, body);
    },
    async get(key) {
      const path = local(key);
      try {
        return readFileSync(path);
      } catch {
        return null;
      }
    },
    async stream(key) {
      const path = local(key);
      let fd: number;
      try {
        // Opened now, so a sweep removing the file meanwhile leaves this read whole.
        fd = openSync(path, "r");
      } catch {
        return null;
      }
      return Readable.toWeb(createReadStream("", { fd })) as ReadableStream<Uint8Array>;
    },
    async remove(prefix) {
      rmSync(local(prefix, true), { recursive: true, force: true });
    },
    async sweep(prefix, before, keep) {
      const dir = local(prefix, true);
      let names: string[] = [];
      try {
        names = readdirSync(dir);
      } catch {
        return;
      }
      for (const name of names) {
        const path = join(dir, name);
        try {
          // A write a crash left half done (`.tmp`) is never kept.
          if ((name.endsWith(".tmp") || !keep(decodeURIComponent(name))) && statSync(path).mtimeMs < before) rmSync(path, { force: true });
        } catch {
          // Gone already.
        }
      }
    },
  };
}

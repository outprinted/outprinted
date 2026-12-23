import { closeSync, fchmodSync, fsyncSync, openSync, renameSync, rmSync, writeSync } from "node:fs";

/** Writes this process began, so no two share a temporary file. */
let writes = 0;

/**
 * Write a file whole or not at all: write to a `.tmp` sibling, optionally
 * fsync for power-cut durability, and rename into place, removing the temp
 * file immediately on failure (e.g. disk full). With `mode`, the file has it
 * whatever the process's umask.
 */
export function atomicWrite(path: string, body: string | Uint8Array, opts?: { sync?: boolean; mode?: number }) {
  const tmp = `${path}.${process.pid}.${(writes++).toString(36)}.tmp`;
  const data = typeof body === "string" ? Buffer.from(body) : body;
  let fd: number | undefined;
  try {
    fd = openSync(tmp, "w", opts?.mode);
    if (opts?.mode !== undefined) fchmodSync(fd, opts.mode);
    for (let at = 0; at < data.length; ) at += writeSync(fd, data, at, data.length - at);
    if (opts?.sync) fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, path);
  } catch (e) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close failure while unwinding the original write error.
      }
    }
    rmSync(tmp, { force: true });
    throw e;
  }
}

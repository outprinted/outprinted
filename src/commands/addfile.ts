import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, posix, relative } from "node:path";
import { BUILD123D } from "../cad/build123d/names";
import { letGo, NoLongerCurrent, type Session, withDocument } from "../document/session";
import { botCheck, guardedFetch, readBytes, whyNotFetched } from "@platform/shared/outside.ts";
import { captureDir, pathProblem, projectLimits } from "../store/files";
import { assertNoWorkspaceSymlink, checkpoint, openWorkspace, refusedWrite, writerRefusal } from "./draft";

/**
 * A file brought into the project from outside it — what add_file is given
 * (commands.ts), a model file an import reads and writes beside it — and a
 * file of the workspace as it stands: fetched from an http(s) address
 * (`fileFrom`); written into the workspace as the draft, under its lock
 * (`putFile`); read where it is on disk, inside the folder and nowhere else
 * (`workspaceFile`, `workspaceFiles`). What a model file is, inspect_file and
 * add_file ask the import (cad/import/convert.ts `aboutModel`).
 */

/** A file of the workspace folder `root` (already realpath-resolved) by its plain path, links resolved: where it is on disk, inside the folder, or why not. */
function projectFileIn(root: string, path: string): { onDisk: string } | { refused: string } {
  const bad = pathProblem(path);
  if (bad) return { refused: `not a file of the project: ${bad}` };
  let full: string;
  try {
    full = realpathSync(join(root, path));
  } catch {
    return { refused: `no file ${path} in the project` };
  }
  const inside = relative(root, full);
  if (!inside || inside.startsWith("..") || isAbsolute(inside)) return { refused: `${path} is not inside the project` };
  return { onDisk: full };
}

/** A file of the project as the workspace holds it now, unbuilt changes and all; only a file inside it is read. */
export async function workspaceFile(s: Session, path: string): Promise<Uint8Array | { refused: string }> {
  const bad = pathProblem(path);
  if (bad) return { refused: `not a file of the project: ${bad}` };
  return withDocument(s, async () => {
    const found = projectFileIn(realpathSync(await openWorkspace(s)), path);
    return "refused" in found ? found : new Uint8Array(readFileSync(found.onDisk));
  });
}

/** Regular files of the workspace as it stands on disk, keyed by project path. */
export async function workspaceFiles(s: Session): Promise<ReadonlyMap<string, Uint8Array>> {
  return withDocument(s, async () => {
    const dir = await openWorkspace(s);
    const root = realpathSync(dir);
    const { paths } = captureDir(dir, BUILD123D.main);
    const out = new Map<string, Uint8Array>();
    for (const path of paths) {
      const found = projectFileIn(root, path);
      if (!("refused" in found)) out.set(path, new Uint8Array(readFileSync(found.onDisk)));
    }
    return out;
  });
}

/** A file written into the workspace from outside it, under its lock, as the draft; a refusal, or nothing. */
export async function putFile(s: Session, path: string, bytes: Uint8Array): Promise<{ refused: string } | undefined> {
  const refused = writerRefusal(s) ?? pathProblem(path);
  if (refused) return { refused };
  const main = BUILD123D.main;
  if (path === main) return { refused: `${main} is the program; edit it directly in the workspace` };
  return withDocument(s, async () => {
    // Nothing is written into the workspace through a copy let go of meanwhile (session.ts letGo): the copy held next would take it for unbuilt work.
    if (letGo(s)) return { refused: new NoLongerCurrent().message };
    const dir = await openWorkspace(s);
    try {
      assertNoWorkspaceSymlink(dir, path);
      mkdirSync(join(dir, posix.dirname(path)), { recursive: true });
      if (lstatSync(join(dir, path), { throwIfNoEntry: false })?.isSymbolicLink()) {
        return { refused: `cannot write through symbolic link ${path}` };
      }
      writeFileSync(join(dir, path), bytes);
      await checkpoint(s);
    } catch (e) {
      const refused = refusedWrite(s, e);
      if (refused) return refused;
      throw e;
    }
    return undefined;
  });
}

/** How long a file's address may take to answer in all, ms. */
const FETCH_MS = 120_000;

/** How much of a refusal is read for the words of a bot check's page. */
const BOT_CHECK_BYTES = 256 * 1024;

/** What an agent is told when a plain fetch of a file URL hits a site's bot check. */
const inBrowser = (url: string, why: string) =>
  `${url} ${why}. A browser gets a page a plain fetch is kept from, past a site's bot check or drawn by its scripts: open it in a browser tool you have (one that drives a real Chrome), read it there, and get its files through it into the project's folder; with no browser tool, ask the person to download them into the folder`;

/**
 * Fetch a file's bytes from an http(s) address, bounded by the project's size
 * limit and following redirects.
 */
export async function fileFrom(from: string): Promise<{ bytes: Uint8Array } | { error: string }> {
  const limit = projectLimits().bytes;
  if (/^https?:\/\//i.test(from)) {
    const unfetched = (e: unknown) => ({ error: `${from} could not be fetched: ${whyNotFetched(e)}` });
    let r: Response;
    try {
      r = await guardedFetch(from, { signal: AbortSignal.timeout(FETCH_MS), redirect: "follow" });
    } catch (e) {
      return unfetched(e);
    }
    if (!r.ok) {
      const answered = `answered ${r.status} ${r.statusText}`;
      if (r.headers.get("cf-mitigated") === "challenge") {
        void r.body?.cancel();
        return { error: inBrowser(from, `${answered}, a bot check`) };
      }
      if (!botCheck(r.status, undefined)) {
        void r.body?.cancel();
        return { error: `${from} ${answered}` };
      }
      // Read only as far as a bot check's page needs to say it is one.
      const words = await readBytes(r, BOT_CHECK_BYTES, true).then((b) => (b ? new TextDecoder().decode(b) : ""), () => "");
      return { error: botCheck(r.status, words) ? inBrowser(from, `${answered}, a bot check`) : `${from} ${answered}` };
    }
    if (Number(r.headers.get("content-length") ?? 0) > limit) {
      void r.body?.cancel();
      return { error: `${from} is larger than a project may be` };
    }
    try {
      const bytes = await readBytes(r, limit);
      return bytes ? { bytes } : { error: `${from} is larger than a project may be` };
    } catch (e) {
      // The guard ends an answer that runs past the limit, or goes quiet, as it is read, and says which.
      return unfetched(e);
    }
  }
  return { error: `${from} is not an http(s) address` };
}

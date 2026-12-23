import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { memo } from "@platform/shared/process.ts";
import type { Link } from "../shared/types";
import { isBuiltFile } from "../cad/build123d/run";
import { checkFiles, type Files, ProjectError, writeProject } from "./files";
import { documentStore } from "./store";

/**
 * A document's supporting files, by id: manifests live in SQLite and file
 * bytes are content-addressed in `<DOCS>/blobs/cas/` (`src/store/store.ts`),
 * so identical files across versions or documents are stored once. Files are
 * read back selectively (`projectFiles`) or materialized whole for builds,
 * workspaces, and ZIP exports without keeping projects in memory.
 */

/**
 * Store the files at `paths` (relative to `dir`, as captureDir returns them)
 * for a document and return their id; undefined for none. Stored and anchored
 * before the id is handed back, so a version naming it can never be written
 * first.
 */
export async function storeDir(doc: string, dir: string, paths: string[]): Promise<string | undefined> {
  const tree = await documentStore.storeTree({ dir, paths });
  if (tree) documentStore.anchor(doc, tree);
  return tree;
}

/** Store a set of files held in memory for a document, anchored as the document's; their id, undefined for none. `main`, the program's main file where the caller knows it, is refused among them. */
export async function storeFiles(doc: string, files: Files, main?: string): Promise<string | undefined> {
  if (!files.size) return undefined;
  checkFiles(files, main);
  const id = await documentStore.storeTree(files);
  if (id) documentStore.anchor(doc, id);
  return id;
}

/** The paths of a set and the blob each is, by its id; throws when they are not stored. */
function entriesOf(filesId: string): Map<string, string> {
  try {
    return documentStore.listTree(filesId);
  } catch (e) {
    throw new ProjectError(`no stored files ${filesId}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** The files of a set at the paths `wanted` takes, read now and kept by nobody. */
async function readPaths(filesId: string, entries: Map<string, string>, wanted: (path: string) => boolean): Promise<Files> {
  const paths = [...entries.keys()].filter(wanted);
  const read = await documentStore.readBlobs([...new Set(paths.map((path) => entries.get(path)!))]);
  const files: Files = new Map();
  for (const path of paths) {
    const body = read.get(entries.get(path)!);
    if (!body) throw new ProjectError(`stored files ${filesId} are missing ${path}`);
    files.set(path, new Uint8Array(body));
  }
  return files;
}

/** The supporting files of a version, every one of them: the whole project, for what is the whole of it; throws when they are not stored or not a valid project. */
export async function filesOf(filesId: string | undefined): Promise<Files> {
  if (!filesId) return new Map();
  const files = await readPaths(filesId, await entriesOf(filesId), () => true);
  checkFiles(files);
  return files;
}

/** The files of a version at the paths `wanted` takes, a project's own beside its libraries: how-to-print.md, the files beside its main file. */
export async function projectFiles(filesId: string | undefined, wanted: (path: string) => boolean): Promise<Files> {
  if (!filesId) return new Map();
  return readPaths(filesId, await entriesOf(filesId), wanted);
}

/** One file of a version, by its path; undefined where it has none. */
export async function projectFile(filesId: string | undefined, path: string): Promise<Uint8Array | undefined> {
  return (await projectFiles(filesId, (p) => p === path)).get(path);
}

/**
 * The paths set `to` holds that set `from` does not, when `to` is `from` with
 * files added and nothing else: every file of `from` still at its path,
 * unchanged. Undefined when one was changed, renamed or removed.
 */
export async function filesAdded(from: string | undefined, to: string | undefined): Promise<string[] | undefined> {
  const [was, now] = await Promise.all([from ? documentStore.listTree(from) : new Map<string, string>(), to ? documentStore.listTree(to) : new Map<string, string>()]);
  for (const [path, blob] of was) if (now.get(path) !== blob) return undefined;
  return [...now.keys()].filter((path) => !was.has(path));
}

const built = memo<string, string | undefined>({ most: 96 });

/** Hash of build-relevant files in `filesId` (excluding markdown notes), or undefined if none. */
export async function builtFiles(filesId: string | undefined): Promise<string | undefined> {
  if (!filesId) return undefined;
  return built.get(filesId, () => {
    const read = [...documentStore.listTree(filesId)].filter(([path]) => isBuiltFile(path));
    return read.length ? createHash("sha256").update(read.map(([path, blob]) => `${path}\0${blob}`).join("\n")).digest("hex") : undefined;
  });
}

/** Whether a value names a set of files: its tree's SHA-256 (store.ts). */
export const isFilesId = (x: unknown): x is string => typeof x === "string" && /^[0-9a-f]{64}$/.test(x);

/** Where render copies go: per-user `0700` scratch space, by content, so every documents folder can share read-only copies safely (runner.ts). */
export const RENDER = join(tmpdir(), typeof process.getuid === "function" ? `cad-projects-${process.getuid()}` : "cad-projects");

/** Verify `RENDER` is a real directory owned by the current user with `0700` permissions (never a symlink or world-writable shared folder). */
function ensureRenderDir(): void {
  mkdirSync(RENDER, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") return;
  const st = lstatSync(RENDER);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new ProjectError(`render cache ${RENDER} is not a real directory`);
  }
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) {
    throw new ProjectError(`render cache ${RENDER} is not owned by this user`);
  }
  if ((st.mode & 0o077) !== 0) {
    chmodSync(RENDER, 0o700);
    if ((lstatSync(RENDER).mode & 0o077) !== 0) {
      throw new ProjectError(`render cache ${RENDER} must not be accessible to other users`);
    }
  }
}

/** Mark cached files read-only (`0444`) and directories non-writable (`0555`) so user Python builds cannot mutate shared render copies. */
function freezeTree(dir: string, freezeSelf = true): void {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = lstatSync(full);
    if (st.isDirectory()) freezeTree(full, true);
    else if (st.isFile()) chmodSync(full, 0o444);
  }
  if (freezeSelf && process.platform !== "win32") chmodSync(dir, 0o555);
}

/** Restore write bits on a read-only render copy before deleting it cleanly on POSIX and Windows. */
function thawTree(dir: string): void {
  try {
    const st = lstatSync(dir);
    if (st.isDirectory()) {
      if (process.platform !== "win32") chmodSync(dir, 0o700);
      for (const name of readdirSync(dir)) thawTree(join(dir, name));
    } else if (st.isFile()) {
      chmodSync(dir, 0o600);
    }
  } catch {
    // Already removed or inaccessible.
  }
}

/** Delete the render copies last used before `before` (epoch ms); the next render of one makes it again. */
export function sweepRenderCopies(before: number): void {
  if (process.platform !== "win32") {
    try {
      const st = lstatSync(RENDER);
      const uid = process.getuid?.();
      if (st.isSymbolicLink() || !st.isDirectory() || (uid !== undefined && st.uid !== uid)) return;
    } catch {
      return;
    }
  }
  let names: string[] = [];
  try {
    names = readdirSync(RENDER);
  } catch {
    return;
  }
  for (const name of names) {
    if (!isFilesId(name)) continue;
    try {
      if (statSync(join(RENDER, name)).mtimeMs >= before) continue;
      // Out of the way first, so a render never finds half of one. macOS APFS requires write permission on the moved directory to rename it.
      const target = join(RENDER, name);
      if (process.platform !== "win32") chmodSync(target, 0o700);
      const gone = join(RENDER, `.gone-${name}-${process.pid}`);
      renameSync(target, gone);
      thawTree(gone);
      rmSync(gone, { recursive: true, force: true });
    } catch {
      // Gone already.
    }
  }
}

/**
 * A copy made in `from` renamed into place at `to`: false where `to` is
 * there whole already, which another process made first. Windows refuses
 * to rename a folder while another process holds a file of it, as its
 * antivirus does each new file a moment: tried again there for some 2 s
 * (which once left a build a copy that was never made). Anything else is
 * thrown.
 */
async function renamedInto(from: string, to: string): Promise<boolean> {
  for (let tries = 0; ; tries++) {
    try {
      renameSync(from, to);
      return true;
    } catch (e) {
      if (existsSync(join(to, ".complete"))) return false;
      const held = process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes((e as NodeJS.ErrnoException).code ?? "");
      if (!held || tries >= 20) throw e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

/** Copies being made, so two renders of the same files wait for one copy. */
const making = new Map<string, Promise<string>>();

/**
 * The files as a directory on disk, for a render; undefined when there are
 * none: a read-only copy in RENDER, shared by every render of it. Keyed by
 * content, so two documents with the same files share one copy and a copy
 * never changes under a render; made in a scratch directory and renamed
 * into place, so a half-written one is never seen. Each use marks it used
 * now: a sweep deletes the copies unused for an hour (sweepRenderCopies),
 * and the next use makes one again.
 */
export async function filesDir(filesId: string | undefined): Promise<string | undefined> {
  if (!filesId) return undefined;
  ensureRenderDir();
  const dir = join(RENDER, filesId);
  if (existsSync(join(dir, ".complete"))) {
    const now = new Date();
    try {
      utimesSync(dir, now, now);
      return dir;
    } catch {
      // Swept meanwhile: made again below.
    }
  }
  let hit = making.get(dir);
  if (hit) return hit;
  hit = (async () => {
    const files = await filesOf(filesId);
    ensureRenderDir();
    const scratch = mkdtempSync(join(RENDER, `.${filesId}-`));
    try {
      writeProject(scratch, files);
      writeFileSync(join(scratch, ".complete"), "");
      // Freeze children first, keeping `scratch` writable until after renameSync because macOS APFS rejects renaming a 0555 directory.
      freezeTree(scratch, false);
      // Where another process made it first, its copy has the same content.
      if (await renamedInto(scratch, dir)) {
        if (process.platform !== "win32") chmodSync(dir, 0o555);
      } else {
        thawTree(scratch);
        await rm(scratch, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
      }
    } catch (e) {
      thawTree(scratch);
      await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
      throw e;
    }
    return dir;
  })();
  making.set(dir, hit);
  hit.finally(() => making.delete(dir)).catch(() => undefined);
  return hit;
}

/**
 * What a part of a project builds against beyond its own files
 * (src/document/links.ts): the other parts its program links, as the run
 * reads them (`about`, the runner's parts.json: build123d/links.py), the
 * project's measurements by their blob, and the key all of it adds to the
 * build's (runner.ts outputKey).
 */
export interface Linked {
  key: string;
  links: Link[];
  about: string;
  measurements?: string;
  /** Shared Python modules from the project document (`path -> blobHash`) mounted into `.cad-project/shared/`. */
  sharedFiles?: Record<string, string>;
}

/** The project a render reads its libraries and assets from: a set of files by id, and the parts it links. */
export interface ProjectRef {
  filesId?: string;
  linked?: Linked;
}

/** The project a build was made in, to make it again: its files and what it linked. */
export const refOf = (b: { filesId?: string; linked?: Linked }): ProjectRef => ({ ...(b.filesId ? { filesId: b.filesId } : {}), ...(b.linked ? { linked: b.linked } : {}) });

const scope = new AsyncLocalStorage<ProjectRef>();

/**
 * Carry a project through work that renders variants of its program — a
 * sweep, the pulled-apart view, motion frames — so each render reads the
 * same files without every signature passing them.
 */
export function withProject<T>(project: ProjectRef, fn: () => T): T {
  return scope.run(project, fn);
}

/** The project of the render being made; none outside withProject (a program on its own). */
export function currentProject(): ProjectRef | undefined {
  return scope.getStore();
}

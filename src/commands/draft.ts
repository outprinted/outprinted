import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { BUILD123D } from "../cad/build123d/names";
import { relink } from "../document/links";
import { isProject, toldParts } from "../document/projects";
import { mutateCode, type MutateOptions, programOf, type Session, withDocument } from "../document/session";
import type { Draft } from "../shared/types";
import { type Files, pathProblem, ProjectError } from "../store/files";
import { filesOf, storeFiles } from "../store/project";
import { buildHeld } from "./build";
import { checkpoint, openWorkspace, rewriteWorkspace, standing, synced, syncPendingDisk, writerRefusal } from "./workspace";

/**
 * Project file mutations (`changeFiles`, `addFiles`) and public re-exports of
 * the workspace (`./workspace`) and build/edit (`./build`) modules.
 */

export {
  buildHeld,
  buildIfChanged,
  DROPPED,
  type Edited,
  edited,
  editProgram,
  handEdit,
  panelEdit,
  probeWorkspace,
  Refusal,
  refusedByHand,
  unkept,
} from "./build";
export {
  changedSinceVersion,
  checkpoint,
  differsFromVersion,
  openWorkspace,
  readingFiles,
  readWorkspace,
  standing,
  versionOnScreen,
  watchWorkspace,
  watchWorkspaceIdle,
  workspaceDir,
  type WorkspaceProject,
  writerRefusal,
} from "./workspace";

/** Throw `ProjectError` if any path segment inside `root` is a pre-existing symbolic link (`allowLeaf` permits unlinking a leaf symlink itself). */
export function assertNoWorkspaceSymlink(root: string, relPosixPath: string, { allowLeaf = false }: { allowLeaf?: boolean } = {}): void {
  const parts = relPosixPath.split("/").filter(Boolean);
  const check = allowLeaf ? parts.slice(0, -1) : parts;
  let cursor = root;
  for (const part of check) {
    cursor = join(cursor, part);
    const stat = lstatSync(cursor, { throwIfNoEntry: false });
    if (!stat) break;
    if (stat.isSymbolicLink()) throw new ProjectError(`cannot write through symbolic link ${relPosixPath}`);
  }
}

/**
 * Why files written into the workspace from outside it are not kept, where the
 * project is at fault and not the server: past its limits, or a name both a
 * file and a folder of files (`assets` a file and `assets/a.png` asked for);
 * nothing where the fault is the server's. Either way the workspace is synced
 * afresh on its next use, so what was written is not left behind.
 */
export function refusedWrite(s: Session, e: unknown): { refused: string } | undefined {
  synced.set(s.id, null);
  if (e instanceof ProjectError) return { refused: e.message };
  if (["EISDIR", "ENOTDIR", "EEXIST"].includes((e as NodeJS.ErrnoException).code ?? "")) return { refused: "the project cannot be saved: a name in it would be both a file and a folder of files" };
  return undefined;
}

/**
 * Add/remove project files (and optionally edit `main.py`) from outside the
 * workspace. Creates a version directly when no draft exists; otherwise stages
 * into the workspace draft (building immediately if `opts.build` is set).
 */
export async function changeFiles(s: Session, change: { add?: Files; remove?: string[]; edit?: (code: string) => string | Promise<string> }, label: string, opts: { build?: boolean; version?: Pick<MutateOptions, "edit"> } = {}): Promise<{ saved: "version" | "draft"; error?: string } | { refused: string }> {
  const refused = writerRefusal(s);
  if (refused) return { refused };
  const main = BUILD123D.main;
  const bad = [...(change.add?.keys() ?? []), ...(change.remove ?? [])].map((p) => pathProblem(p) ?? (p === main ? `${main}, which is the program` : undefined)).find(Boolean);
  if (bad) return { refused: `not a file of the project: ${bad}` };
  const touched = [...(change.add?.keys() ?? []), ...(change.remove ?? [])];
  // A project's measurements and shared Python helpers are its parts' as it stands, built or not: rebuild reading parts now.
  const measurements = isProject(s) && touched.includes("measurements.json");
  const sharedPy = isProject(s) && touched.some((p) => p.endsWith(".py") && p !== main);
  return withDocument(s, async () => {
    await syncPendingDisk(s);
    const last = s.history.at(-1);
    if (s.draft || !last) {
      const dir = await openWorkspace(s);
      let draft: Draft | undefined;
      try {
        for (const [path, body] of change.add ?? []) {
          assertNoWorkspaceSymlink(dir, path);
          mkdirSync(dirname(join(dir, path)), { recursive: true });
          writeFileSync(join(dir, path), body);
        }
        for (const path of change.remove ?? []) {
          assertNoWorkspaceSymlink(dir, path, { allowLeaf: true });
          rmSync(join(dir, path), { recursive: true, force: true });
        }
        if (change.edit) {
          assertNoWorkspaceSymlink(dir, main);
          writeFileSync(join(dir, main), await change.edit(readFileSync(join(dir, main), "utf8")));
        }
        draft = await checkpoint(s);
      } catch (e) {
        const refused = refusedWrite(s, e);
        if (refused) return refused;
        throw e;
      }
      if (measurements || sharedPy) {
        relink(s, measurements ? undefined : "the project's shared modules");
        if (measurements) toldParts(s);
      }
      if (!opts.build || !draft?.code.trim()) return { saved: "draft" };
      const report = await buildHeld(s, label, undefined, { code: draft.code, ...(draft.filesId ? { filesId: draft.filesId } : {}) });
      return report.ok ? { saved: "version" } : { saved: "draft", error: `it did not build (${report.error ?? "see its report"}); the change is kept as unbuilt work` };
    }
    const files = new Map(await filesOf(last.filesId));
    for (const [path, body] of change.add ?? []) files.set(path, body);
    for (const path of change.remove ?? []) for (const f of [...files.keys()]) if (f === path || f.startsWith(`${path}/`)) files.delete(f);
    const latest = await programOf(s, s.history.length - 1);
    const code = change.edit ? await change.edit(latest) : latest;
    let filesId: string | undefined;
    try {
      filesId = await storeFiles(s.id, files, main);
    } catch (e) {
      if (e instanceof ProjectError) return { refused: e.message };
      throw e;
    }
    const report = await mutateCode(s, () => code, label, { filesId: filesId ?? null, rollback: true, ...opts.version });
    if (!report.ok) return { refused: `the program did not build with that change (${report.error ?? "see its report"}), so nothing was saved` };
    // Its new version rebuilt the parts that read them (session.ts mutateCode).
    if (measurements) toldParts(s);
    await rewriteWorkspace(s);
    return { saved: "version" };
  });
}

/**
 * Add uploaded files under `dir` (default `"assets"`). When `unique` is set,
 * deduplicates filenames (`-2`, `-3`, …) inside the document queue so concurrent
 * uploads of the same name never overwrite each other.
 */
export async function addFiles(s: Session, files: ReadonlyArray<{ name: string; bytes: Uint8Array }>, opts: { dir?: string; unique?: boolean } = {}): Promise<{ saved: "version" | "draft"; paths: string[] } | { refused: string }> {
  const dir = (opts.dir ?? "assets").replace(/^\/+|\/+$/g, "");
  return withDocument(s, async () => {
    const taken = opts.unique ? new Set((await standing(s)).files.keys()) : null;
    const added = new Map<string, Uint8Array>();
    for (const f of files) {
      const name = f.name.split(/[\\/]/).pop() ?? "";
      if (!name) return { refused: "a file with no name" };
      let path = dir ? `${dir}/${name}` : name;
      if (taken) {
        const dot = name.lastIndexOf(".");
        const ext = dot > 0 ? name.slice(dot) : "";
        const stem = path.slice(0, path.length - ext.length);
        for (let n = 2; taken.has(path); n++) path = `${stem}-${n}${ext}`;
        taken.add(path);
      }
      added.set(path, f.bytes);
    }
    const paths = [...added.keys()];
    const r = await changeFiles(s, { add: added }, `add ${paths.length > 2 ? `${paths[0]} and ${paths.length - 1} more files` : paths.join(", ")}`);
    return "refused" in r ? r : { saved: r.saved, paths };
  });
}

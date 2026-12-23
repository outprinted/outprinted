import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, readdirSync, rmSync, statSync, utimesSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import { BUILD123D } from "../cad/build123d/names";
import { cadPicture, sheetViews } from "../cad/read";
import { driver } from "../document/driver";
import { currentWork, DOCUMENT_ID, documentExists, endChecks, filesChanged, filesSettled, getSession, loadedSession, NoSuchDocument, outsideLocks, saveDraft, scratchDocument, type Session, standingOf, whileBuilding, withDocument, withSession, workAhead, workOn } from "../document/session";
import { readBuild, sweepOutputs } from "../engine/build/outputs";
import { linksFor } from "../document/links";
import { renderProject } from "../engine/build/render";
import { outputKey } from "../engine/build/runner";
import { isStale } from "../engine/build/state";
import { everyAdvice } from "../engine/output/advice";
import { reported } from "../engine/output/report";
import { onStop, perProcess } from "@platform/shared/process.ts";
import type { Draft } from "../shared/types";
import { buildIdOf, captureDir, EXCLUDED_DIRS, type Files, ProjectError, replaceDir, writeProject } from "../store/files";
import { filesOf, projectFiles, storeDir, sweepRenderCopies } from "../store/project";
import { DOCS, documentStore } from "../store/store";

/**
 * Per-document workspace directories under `<DOCS>/workspaces/<id>`:
 * materializing drafts/versions to disk, checkpointing edits back to the
 * document's draft, watching disk edits for live UI sync and speculative
 * builds, and sweeping idle workspaces/outputs hourly.
 */

const WORKSPACES = join(DOCS, "workspaces");

export const workspaceDir = (id: string) => {
  if (!DOCUMENT_ID.test(id)) throw new NoSuchDocument(id);
  return join(WORKSPACES, id);
};

/**
 * Build identity each document's workspace was last written or read at, by
 * document id; null where it is to be written afresh at its next use. None
 * for a folder this process has not used yet, which `adopt` takes up.
 */
export const synced = perProcess("draftSynced", () => new Map<string, string | null>());

export const keyOf = (p: { code: string; filesId?: string }) => buildIdOf(p.code, p.filesId);

/** Current accepted project of `s` (excluding any unbuilt draft). */
const settled = (s: Session): { code: string; filesId?: string } => ({ code: s.code, filesId: s.filesId });

/** Refusal message if an active agent turn other than the caller holds `s`. */
export function writerRefusal(s: Session): string | undefined {
  const holder = driver().holder(s);
  if (holder && holder.work !== currentWork()) return `a turn started at ${new Date(holder.since).toLocaleTimeString()} is changing this document; wait for it, or stop it`;
  return undefined;
}

/** Materialize the document's draft (or settled version) into its workspace directory. */
export async function openWorkspace(s: Session): Promise<string> {
  startSweep();
  const dir = workspaceDir(s.id);
  try {
    return await writeWorkspace(s, dir);
  } finally {
    touch(dir);
  }
}

function touch(dir: string) {
  const now = new Date();
  try {
    utimesSync(dir, now, now);
  } catch {
    // Missing directory: nothing to touch.
  }
}

/** Whether the workspace holds the document's draft (or settled version) and what was written in it since, so that using it writes nothing. */
const inStep = (s: Session): boolean => synced.get(s.id) === keyOf(s.draft ?? settled(s)) && existsSync(join(workspaceDir(s.id), BUILD123D.main));

async function writeWorkspace(s: Session, dir: string): Promise<string> {
  await adopt(s);
  if (inStep(s)) return dir;
  const target = s.draft ?? settled(s);
  const key = keyOf(target);
  replaceDir(dir, BUILD123D.main, target.code, await filesOf(target.filesId));
  synced.set(s.id, key);
  return dir;
}

/**
 * `read` of the workspace's files as they stand, beside a build of them
 * under way: what only reads them does not wait the minutes a build takes
 * (document/state.ts `withDocument` `keepsFiles`), but does for what may
 * change them, as a hand edit, asked before it. Read again where that came
 * in the middle; and in the document's queue where the folder is to be
 * written first.
 */
export async function readingFiles<T>(s: Session, read: (dir: string) => Promise<T>): Promise<T> {
  const dir = workspaceDir(s.id);
  for (;;) {
    await filesSettled(s);
    if (!inStep(s)) return withDocument(s, async () => read(await openWorkspace(s)), { keepsFiles: true });
    touch(dir);
    const times = filesChanged(s);
    try {
      const got = await read(dir);
      if (filesChanged(s) === times) return got;
    } catch (e) {
      if (filesChanged(s) === times) throw e;
    }
  }
}

/**
 * Write an open workspace afresh as the document now stands, after a version
 * made beside it (a hand edit, files added). One left as it was would hold
 * the version before; it is written afresh at its next use all the same,
 * so a failure here is only said.
 */
export async function rewriteWorkspace(s: Session): Promise<void> {
  synced.set(s.id, null);
  if (!existsSync(workspaceDir(s.id))) return;
  await openWorkspace(s).catch((e) => console.error(`[cad] the workspace of ${s.id} was not written afresh: ${e instanceof Error ? e.message : e}`));
}

/**
 * Take up a folder this process has not used yet. An agent outside the app
 * works in it whether the app runs or not, and an update restarts the app
 * under one: what it holds past the document is that agent's work, kept as
 * the draft. One left at an earlier version, by a save the app ended in, is
 * not, and is written afresh at its next use.
 */
export async function adopt(s: Session): Promise<void> {
  const dir = workspaceDir(s.id);
  if (synced.has(s.id) || !existsSync(join(dir, BUILD123D.main))) return;
  const target = s.draft ?? settled(s);
  // One that cannot be saved as a project is work all the same, whose fault its next build names.
  const disk = await readWorkspace(s).catch((e) => {
    if (e instanceof ProjectError) return undefined;
    throw e;
  });
  synced.set(s.id, keyOf(target));
  if (!disk || keyOf(disk) === keyOf(target)) return;
  const alike = s.history.filter((h) => h.filesId === disk.filesId).reverse();
  const programs = documentStore.readPrograms(alike.map((h) => h.commit));
  const version = alike.find((h) => programs.get(h.commit) === disk.code);
  if (version && version !== s.history.at(-1)) {
    synced.set(s.id, null);
    return;
  }
  // The folder may have been removed, an hour unused, before the agent wrote in it again: a file it lacks is not one the agent took out.
  const lacks = await projectFiles(target.filesId, (path) => !existsSync(join(dir, path)));
  writeProject(dir, lacks);
  await checkpoint(s, lacks.size ? undefined : disk);
}

/** Workspace program and supporting file manifest snapshot. */
export type WorkspaceProject = { code: string; filesId?: string };

/** Read the workspace directory back into `{ code, filesId }`, storing supporting files. */
export async function readWorkspace(s: Session): Promise<WorkspaceProject> {
  const dir = workspaceDir(s.id);
  const { code, paths } = captureDir(dir, BUILD123D.main);
  let filesId: string | undefined;
  try {
    filesId = await storeDir(s.id, dir, paths);
  } catch (e) {
    throw new ProjectError(`the project's files could not be stored: ${e instanceof Error ? e.message : String(e)}`);
  }
  return { code, ...(filesId ? { filesId } : {}) };
}

/** Capture disk edits in the workspace into `s.draft` (or clear `s.draft` if back to settled). */
export async function checkpoint(s: Session, read?: WorkspaceProject): Promise<Draft | undefined> {
  if (!read && !existsSync(join(workspaceDir(s.id), BUILD123D.main))) return s.draft;
  const project = read ?? (await readWorkspace(s));
  const key = keyOf(project);
  synced.set(s.id, key);
  if (key === keyOf(settled(s)) && !isStale(s)) {
    if (s.draft) await saveDraft(s, undefined);
    return undefined;
  }
  if (s.draft && key === keyOf(s.draft)) return s.draft;
  const turn = workOn(s);
  const draft: Draft = { ...project, at: Date.now(), ...(turn ? { turn } : {}) };
  await saveDraft(s, draft);
  return draft;
}

const diskSynced = new AsyncLocalStorage<Set<Session>>();

/** Keep as the draft what an agent wrote in the workspace since it was last written or read. */
async function keepUnread(s: Session): Promise<void> {
  await adopt(s);
  const last = synced.get(s.id);
  if (!last || !existsSync(join(workspaceDir(s.id), BUILD123D.main))) return;
  const disk = await readWorkspace(s);
  if (keyOf(disk) !== last) await checkpoint(s, disk);
}

/** Checkpoint unbuilt disk edits if no draft is recorded yet. */
export async function syncPendingDisk(s: Session): Promise<void> {
  if (s.draft || diskSynced.getStore()?.has(s)) return;
  try {
    await keepUnread(s);
  } catch {
    // Unreadable or invalid workspace edits should not block hand edits or file additions.
  }
}

/** Sync pending disk edits once and skip redundant `syncPendingDisk(s)` calls inside `fn`. */
export async function withDiskSynced<T>(s: Session, fn: () => Promise<T>): Promise<T> {
  const already = diskSynced.getStore();
  if (already?.has(s)) return fn();
  await syncPendingDisk(s);
  return diskSynced.run(new Set([...(already ?? []), s]), fn);
}

function buildAhead(s: Session, { code, filesId }: Draft): void {
  if (!code.trim()) return;
  endChecks(s);
  workAhead(s, "build", async () => {
    const rendered = await whileBuilding(s, async () => renderProject({ code, filesId, linked: await linksFor(s, code, filesId), from: s.shown }));
    const probe = scratchDocument(s, code, filesId, rendered);
    await reported(probe, rendered.report, s.report, everyAdvice());
    // The sheet build_project will show of it (mcp/tools.ts build), made while the agent writes.
    if (rendered.report.ok) await cadPicture(probe, s, { views: sheetViews(s.report, rendered.report).views });
  });
}

const isExcludedWatchPath = (filename: string | Buffer | null): boolean => {
  if (!filename) return false;
  const raw = String(filename);
  if (raw.endsWith(".pyc")) return true;
  return raw.split(/[/\\]/).some((seg) => EXCLUDED_DIRS.has(seg));
};

const activeWatchers = perProcess("draftWatchers", () => new Map<string, Set<() => void>>());
const mcpWatchers = perProcess("draftMcpWatchers", () => new Map<string, { session: Session; stop: () => void; idle: NodeJS.Timeout }>());

/**
 * Watches a document's workspace directory and checkpoints changes into `doc.draft`
 * (debounced, ignoring `EXCLUDED_DIRS` and tolerating transient mid-write read errors).
 */
export function watchWorkspace(s: Session, opts: { turn?: string; debounceMs?: number; ahead?: boolean } = {}): () => void {
  const dir = workspaceDir(s.id);
  if (!existsSync(dir)) return () => {};
  const debounceMs = opts.debounceMs ?? 250;
  let closed = false;
  let timer: NodeJS.Timeout | undefined;
  let syncing = false;
  let dirty = false;

  const sync = async () => {
    if (closed) return;
    if (loadedSession(s.id) !== s) {
      stop();
      return;
    }
    if (syncing) {
      dirty = true;
      return;
    }
    syncing = true;
    try {
      const work = async () => {
        if (closed || !synced.get(s.id) || !existsSync(dir)) return;
        const prev = s.draft && keyOf(s.draft);
        const draft = await checkpoint(s);
        if (opts.ahead && draft && keyOf(draft) !== prev) buildAhead(s, draft);
      };
      const kept = () => withDocument(s, work, { keepsFiles: true });
      await (opts.turn ? withSession(s, kept, opts.turn) : kept());
    } catch (e) {
      // A file caught mid-write reads whole at the next change; anything else is said.
      if (!(e instanceof ProjectError) && !["ENOENT", "EBUSY", "EPERM"].includes((e as NodeJS.ErrnoException).code ?? "")) console.error(`[cad] the workspace of ${s.id} could not be read back: ${e instanceof Error ? e.message : e}`);
    } finally {
      syncing = false;
      if (dirty && !closed) {
        dirty = false;
        schedule();
      }
    }
  };

  const schedule = () => {
    if (closed) return;
    clearTimeout(timer);
    timer = setTimeout(() => void sync(), debounceMs);
    timer.unref();
  };

  let watcher: FSWatcher;
  try {
    watcher = watch(dir, { recursive: true }, (_event, filename) => {
      if (isExcludedWatchPath(filename)) return;
      schedule();
    });
  } catch {
    try {
      watcher = watch(dir, (_event, filename) => {
        if (isExcludedWatchPath(filename)) return;
        schedule();
      });
    } catch {
      return () => {};
    }
  }
  watcher.on("error", () => {});
  watcher.unref();

  const stop = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    try {
      watcher.close();
    } catch {
      // Already closed.
    }
    const set = activeWatchers.get(s.id);
    set?.delete(stop);
    if (set?.size === 0) activeWatchers.delete(s.id);
    unStop();
  };

  const unStop = onStop(stop);
  const set = activeWatchers.get(s.id) ?? new Set<() => void>();
  set.add(stop);
  activeWatchers.set(s.id, set);
  return stop;
}

/**
 * Ensures an idle-expiring workspace watcher is attached for external MCP clients
 * editing files directly in the workspace returned by `open_document`.
 */
export function watchWorkspaceIdle(s: Session): void {
  const existing = mcpWatchers.get(s.id);
  if (existing) {
    if (existing.session === s) {
      existing.idle.refresh();
      return;
    }
    clearTimeout(existing.idle);
    existing.stop();
    mcpWatchers.delete(s.id);
  }
  const stop = watchWorkspace(s, { debounceMs: 120, ahead: true });
  const idle = setTimeout(() => {
    stop();
    if (mcpWatchers.get(s.id)?.stop === stop) mcpWatchers.delete(s.id);
  }, IDLE_MS);
  idle.unref();
  mcpWatchers.set(s.id, { session: s, stop, idle });
}

/** Whether `project` differs from the document's settled version. */
export const differsFromVersion = (s: Session, project: WorkspaceProject): boolean => keyOf(project) !== keyOf(settled(s));

/** Whether any project file (`main.py` or supporting files) in the workspace differs from the document's settled version. */
export async function changedSinceVersion(s: Session): Promise<boolean> {
  return withDocument(s, async () => {
    await openWorkspace(s);
    try {
      return differsFromVersion(s, await readWorkspace(s));
    } catch {
      return false;
    }
  }, { keepsFiles: true });
}

/** Latest version number if `project` (or the workspace on disk) matches the currently displayed valid build, else undefined. */
export async function versionOnScreen(s: Session, project?: WorkspaceProject): Promise<number | undefined> {
  if (!s.history.length || !s.shown || isStale(s) || !s.report?.ok) return undefined;
  let current = project;
  if (!current) {
    await openWorkspace(s);
    try {
      current = await readWorkspace(s);
    } catch (e) {
      if (e instanceof ProjectError) return undefined;
      throw e;
    }
  }
  if (differsFromVersion(s, current)) return undefined;
  return s.shown.output === (await outputKey(s.code, s.filesId, s.shown.linked?.key)) ? s.history.length : undefined;
}

/** Project as it currently stands (`standingOf`) with its supporting files loaded. */
export async function standing(s: Session): Promise<{ code: string; files: Files }> {
  const { code, filesId } = standingOf(s);
  return { code, files: await filesOf(filesId) };
}

const IDLE_MS = 60 * 60 * 1000;
const sweeper = perProcess("draftSweep", () => ({ timer: undefined as NodeJS.Timeout | undefined }));

function startSweep() {
  if (sweeper.timer) return;
  outsideLocks(() => {
    sweeper.timer = setInterval(() => void sweepIdle(), IDLE_MS);
    sweeper.timer.unref();
    void sweepIdle();
  });
}

/** The builds that builds were made against, near or far: a printed part keeps the build of a part it links after that part moved on (document/links.ts), and its STEP. */
async function linkedOutputs(built: string[]): Promise<string[]> {
  const kept = new Set<string>();
  let next = built;
  for (let depth = 0; next.length && depth < 16; depth++) {
    const builds = await Promise.all(next.map((key) => readBuild(key).catch(() => null)));
    next = [...new Set(builds.flatMap((b) => b?.linked?.links.map((l) => l.output) ?? []))].filter((key) => !kept.has(key));
    for (const key of next) kept.add(key);
  }
  return [...kept];
}

async function sweepIdle(): Promise<void> {
  const now = Date.now();
  let names: string[] = [];
  try {
    names = readdirSync(WORKSPACES);
  } catch {
    names = [];
  }
  const newestMtime = (root: string): number => {
    let latest = statSync(root).mtimeMs;
    try {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (EXCLUDED_DIRS.has(entry.name) && entry.name !== ".attachments") continue;
        const p = join(root, entry.name);
        try {
          const st = statSync(p);
          if (st.mtimeMs > latest) latest = st.mtimeMs;
        } catch {
          // Transient file removed mid-scan.
        }
      }
    } catch {
      // Directory gone.
    }
    return latest;
  };
  for (const name of names) {
    const dir = join(WORKSPACES, name);
    const idle = () => {
      try {
        return now - newestMtime(dir) >= IDLE_MS;
      } catch {
        return false;
      }
    };
    if (!idle()) continue;
    let id: string;
    try {
      id = decodeURIComponent(name);
    } catch (e) {
      console.error(`[cad] could not decode workspace directory name ${name}: ${e instanceof Error ? e.message : e}`);
      continue;
    }
    if (mcpWatchers.has(id) || activeWatchers.has(id)) continue;
    const dropWorkspace = () => {
      const mcp = mcpWatchers.get(id);
      if (mcp) {
        clearTimeout(mcp.idle);
        mcp.stop();
        mcpWatchers.delete(id);
      }
      for (const stop of [...(activeWatchers.get(id) ?? [])]) stop();
      rmSync(dir, { recursive: true, force: true });
      synced.delete(id);
    };
    try {
      if (!(await documentExists(id))) {
        dropWorkspace();
        continue;
      }
      const s = await getSession(id);
      if (driver().holder(s)) continue;
      await withDocument(s, async () => {
        if (idle()) await keepUnread(s);
        if (idle()) dropWorkspace();
      });
    } catch (e) {
      console.error(`[cad] could not sweep workspace ${id}: ${e instanceof Error ? e.message : e}`);
    }
  }
  sweepRenderCopies(now - IDLE_MS);
  try {
    const docs = documentStore.list();
    const keys = await Promise.all(docs.map((d) => outputKey(d.code, d.filesId).catch(() => undefined)));
    const inProjects = new Set(docs.flatMap((d) => (d.members ? [d.id, ...d.members.map((m) => m.id)] : [])));
    const linked = await linkedOutputs(docs.flatMap((d) => (d.built && inProjects.has(d.id) ? [d.built] : [])));
    await sweepOutputs(new Set([...keys, ...docs.map((d) => d.built), ...linked].filter((key): key is string => !!key)), now);
  } catch (e) {
    console.error(`[cad] could not sweep stored outputs: ${e instanceof Error ? e.message : e}`);
  }
}

import { existsSync } from "node:fs";
import { join } from "node:path";
import { BUILD123D } from "../cad/build123d/names";
import { renderProject } from "../engine/build/render";
import { isStale } from "../engine/build/state";
import { stopSignal } from "../engine/build/stop";
import { linksOfVersion, type Program, renamedLinked, renamedProgram } from "../document/links";
import { memberOf, notLinkName, setMemberName } from "../document/projects";
import { documentExists, getSession, inUse, letGo, mutateCode, NoLongerCurrent, programOf, saveDraft, type Session, setPrinted, uncut, whileBuilding, withDocument, workOn } from "../document/session";
import { type Draft, isLinkName, type Link, type Member } from "../shared/types";
import type { Linked } from "../store/project";
import { adopt, keyOf, openWorkspace, readWorkspace, synced, workspaceDir, writerRefusal } from "./workspace";

/**
 * A part's new link name: every `part("old")` the project's programs call,
 * the assembly's and the other parts', in main.py and the Python files
 * beside it, calls `part("new")`, each program a new version, and the part
 * is named so. Only names written out are rewritten, as only those link
 * (links.ts). One action, decided whole holding every document of the
 * project, and refused, nothing written, where a document is another turn's,
 * holds an edit that did not build which the rename would have to carry
 * (its version rewritten, or the edit linking the part), or a rewritten
 * version does not build; each is built first, against what the version
 * before it was built against, under the new name. Once begun it is made to
 * its end, a turn's stop notwithstanding, or undone whole. A rewrite builds
 * what the version before it built: the parts that link it are not rebuilt
 * for it, and a printed part stays printed. The workspace's unbuilt work is
 * rewritten as unbuilt work.
 */

/** What one document of the project is to change, decided before any is changed. */
interface Rewrite {
  s: Session;
  /** Its last version rewritten, built against what that version was under the new name, and as it was, to go back to. */
  version?: Program & { renamed?: Linked; was: Program & { linked?: Linked }; printed: boolean };
  /** Its workspace's unbuilt work as it is to be, its edits on disk not yet read among it; none where it is to have none. */
  draft?: Draft;
  /** That work as it stands, to go back to. */
  standing?: Draft;
}

/**
 * Run `work` holding each of `docs`, every one kept in memory (`inUse`)
 * before the first is waited on, the locks taken in one order, their ids',
 * so two renames never wait on each other.
 */
function holdingAll<T>(docs: Session[], work: () => Promise<T>): Promise<T> {
  const sorted = [...docs].sort((a, b) => a.id.localeCompare(b.id));
  const locked = sorted.reduceRight<() => Promise<T>>((inner, s) => () => withDocument(s, inner), work);
  return sorted.reduceRight<() => Promise<T>>((inner, s) => () => inUse(s, inner), locked)();
}

const titled = (s: Session, project: Session) => (s.id === project.id ? "the assembly" : (s.title ?? memberOf(project, s.id)?.name ?? s.id));

const sameLinks = (a: readonly Link[] = [], b: readonly Link[] = []) => a.length === b.length && a.every((l, i) => l.doc === b[i]!.doc && l.output === b[i]!.output);

/** What version `i`, its program `program`, was built against: the build on screen's where it is that version's as recorded (a build made again after a restart links what is there now), else as its links record it. */
async function builtAgainst(s: Session, i: number, program: Program): Promise<Linked | undefined> {
  const shown = s.shown;
  if (shown && shown.code === program.code && (shown.filesId ?? "") === (program.filesId ?? "") && sameLinks(shown.linked?.links, s.history[i]?.links)) return shown.linked;
  return linksOfVersion(s, i, program.code);
}

/** The workspace's unbuilt work as checkpointing it would make it (workspace.ts checkpoint), read and not kept: its own edits on disk not yet read count, and one back at its version is none. Another turn's (`busy`) is read as recorded, its disk possibly half written. */
async function standingDraft(s: Session, busy: boolean): Promise<Draft | undefined> {
  if (busy) return s.draft;
  await adopt(s).catch(() => undefined);
  if (!synced.get(s.id) || !existsSync(join(workspaceDir(s.id), BUILD123D.main))) return s.draft;
  const disk = await readWorkspace(s).catch(() => undefined);
  if (!disk) return s.draft;
  const key = keyOf(disk);
  // The disk as the document last wrote or read it holds nothing it has not: a failing edit written there is no unbuilt work.
  if (key === synced.get(s.id)) return s.draft;
  if (key === keyOf({ code: s.code, filesId: s.filesId }) && !isStale(s)) return undefined;
  if (s.draft && key === keyOf(s.draft)) return s.draft;
  const turn = workOn(s);
  return { ...disk, at: Date.now(), ...(turn ? { turn } : {}) };
}

/** What `s` is to change for part `from` to be linked as `to` in `renamed`, the project as it is to be; none where nothing of it calls it; refused where it holds an edit that did not build which the rename would have to carry. */
async function rewriteOf(s: Session, renamed: Session, from: string, to: string, busy: boolean): Promise<Rewrite | { failing: true } | undefined> {
  const names = { [from]: to };
  const i = s.history.length - 1;
  const last = s.history[i];
  const lastProgram = last && { code: await programOf(s, i), ...(last.filesId ? { filesId: last.filesId } : {}) };
  const r: Rewrite = { s };
  const next = lastProgram && (await renamedProgram(s.id, lastProgram, names));
  if (last && lastProgram && next) {
    const linked = await builtAgainst(s, i, lastProgram);
    r.version = { ...next, ...(linked ? { renamed: renamedLinked(renamed, s, linked, from, to), was: { ...lastProgram, linked } } : { was: lastProgram }), printed: !!s.printed && s.printed >= last.at };
  }
  // The program as it stands where it did not build: the version rewritten would take its place, and only a build of it, which may now make a version, could put it back.
  const own = { code: s.code, ...(s.filesId ? { filesId: s.filesId } : {}) };
  const failed = lastProgram ? keyOf(own) !== keyOf(lastProgram) : !!s.code.trim();
  if (failed && (r.version || (await renamedProgram(s.id, own, names)))) return { failing: true };
  const standing = await standingDraft(s, busy);
  const draftNext = standing && (await renamedProgram(s.id, standing, names));
  if (!r.version && !draftNext) return undefined;
  r.draft = standing && (draftNext ? { ...standing, ...draftNext, at: Date.now() } : standing);
  r.standing = standing;
  return r;
}

/** Rename part `id` of `project` to `to`: refused where the name is none, taken, or a program would not build with it; nothing changes then. */
export async function renamePart(project: Session, id: string, to: string): Promise<{ member: Member; rewrote: string[] } | { refused: string }> {
  if (!memberOf(project, id)) return { refused: "no part of this project has that id" };
  if (!isLinkName(to)) return { refused: notLinkName(to) };
  return inUse(project, async () => {
    for (;;) {
      if (letGo(project)) return { refused: new NoLongerCurrent().message };
      const members = project.members ?? [];
      const ids = new Set(members.map((m) => m.id));
      // A part deleted is no program to rewrite; one there that could not be read would be left calling the old name.
      const parts = await Promise.all(members.map(async (m) => ({ m, s: (await documentExists(m.id)) ? await getSession(m.id).catch(() => null) : undefined })));
      const unread = parts.find((p) => p.s === null);
      if (unread) return { refused: `${unread.m.name} could not be read: nothing was renamed` };
      const docs = [project, ...parts.flatMap((p) => (p.s ? [p.s] : []))];
      const done = await holdingAll(docs, async () => {
        // One let go of meanwhile, deleted or read again, or a part made or taken out, while they were being taken: take them all again.
        const now = project.members ?? [];
        if (docs.some(letGo) || now.length !== ids.size || now.some((m) => !ids.has(m.id))) return undefined;
        return renameHolding(project, docs, id, to);
      });
      if (done) return done;
    }
  });
}

async function renameHolding(project: Session, docs: Session[], id: string, to: string): Promise<{ member: Member; rewrote: string[] } | { refused: string }> {
  const was = memberOf(project, id);
  if (!was) return { refused: "no part of this project has that id" };
  const from = was.name;
  if (to === from) return { member: was, rewrote: [] };
  if (project.members!.some((m) => m.name === to)) return { refused: `the project has a part named ${to} already: give this one another name` };
  const stop = stopSignal();
  const ended = { refused: "the turn ended before the part was renamed: nothing was renamed" };
  const renamed: Session = { ...project, members: project.members!.map((m) => (m.id === id ? { ...m, name: to } : m)) };
  const rewrites: Rewrite[] = [];
  for (const s of docs) {
    if (s.id === id) continue;
    const busy = writerRefusal(s);
    const r = await rewriteOf(s, renamed, from, to, !!busy);
    if (busy && r) return { refused: `${titled(s, project)} links ${from}, and ${busy}: nothing was renamed` };
    if (r && "failing" in r) return { refused: `${titled(s, project)} holds an edit that did not build: make it build, or undo it, then rename again; nothing was renamed` };
    if (r) rewrites.push(r);
  }
  for (const { s, version } of rewrites) {
    if (!version) continue;
    const { report } = await whileBuilding(s, () => renderProject({ code: version.code, filesId: version.filesId, linked: version.renamed }, stop));
    if (stop?.aborted) return ended;
    if (!report.ok) return { refused: `${titled(s, project)} does not build with part("${to}"): ${(report.error ?? "see its report").split("\n")[0]}; nothing was renamed` };
  }
  if (stop?.aborted) return ended;
  return uncut(() => commit(project, id, from, to, rewrites));
}

/**
 * Make the rewrites decided: the name, each version, then the unbuilt work
 * and the workspaces. Each step made is kept with how to take it back: where
 * a version does not build after all, or a write fails, those are taken
 * back, last first, each a version as it was before, built against what it
 * was, a printed part printed still, and the part keeps its name.
 */
async function commit(project: Session, id: string, from: string, to: string, rewrites: Rewrite[]): Promise<{ member: Member; rewrote: string[] } | { refused: string }> {
  const label = `renamed part ${from} to ${to}`;
  const back = `rename of part ${from} undone`;
  const made: Array<() => Promise<unknown>> = [];
  const undone = async (why: string) => {
    for (const step of made.reverse()) await step().catch(() => undefined);
    return { refused: `${why}; nothing was renamed` };
  };
  let at = "the project";
  try {
    await setMemberName(project, id, to);
    made.push(() => setMemberName(project, id, from));
    for (const { s, version } of rewrites) {
      if (!version) continue;
      at = titled(s, project);
      // Built just now, and kept: it builds again from the cache, unless what it was built against was let go meanwhile.
      const report = await mutateCode(s, () => version.code, label, { filesId: version.filesId ?? null, rollback: true, ...(version.renamed ? { renamed: version.renamed } : {}) });
      if (!report.ok) return await undone(`${at} did not build with part("${to}"): ${(report.error ?? "see its report").split("\n")[0]}`);
      const { was, printed } = version;
      made.push(async () => {
        await mutateCode(s, () => was.code, back, { filesId: was.filesId ?? null, rollback: true, ...(was.linked ? { renamed: was.linked } : {}) });
        if (printed) await setPrinted(s);
      });
      if (printed) await setPrinted(s);
    }
    for (const { s, draft, standing } of rewrites) {
      at = titled(s, project);
      if ((draft && keyOf(draft)) !== (s.draft && keyOf(s.draft))) {
        await saveDraft(s, draft);
        made.push(() => saveDraft(s, standing));
      }
      // The workspace shows what the document now is: its draft, else its new version.
      if (existsSync(workspaceDir(s.id))) {
        made.push(() => openWorkspace(s));
        await openWorkspace(s);
      }
    }
  } catch (e) {
    return undone(`${at} could not be written: ${e instanceof Error ? e.message : String(e)}`);
  }
  return { member: { ...memberOf(project, id)! }, rewrote: rewrites.map((r) => titled(r.s, project)) };
}

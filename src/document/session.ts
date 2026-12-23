import { counted } from "../account/counts";
import { sweepSameBuild } from "../cad/checks/parameters";
import { forgetBeside } from "../engine/build/kept";
import { isStale } from "../engine/build/state";
import { stopSignal } from "../engine/build/stop";
import type { BuildReport } from "../shared/types";
import { documentStore } from "../store/store";
import type { DocChanges } from "../store/storage";
import { cancelAllAhead, checkAhead } from "./ahead";
import { driver } from "./driver";
import { announce, whileBuilding } from "./events";
import { linksFor, namedNow, relink } from "./links";
import { askedBy, dated, dropped, inUse, LET_GO, type MutateOptions, type Session, settled, withDocument, workOn } from "./state";
import { deleteDocument, documentExists, draftRecord, drop, getSession, newDocument, oneLine, programOf, rebase, stored, versionOf } from "./store";

/**
 * Document mutation lifecycle: rehydration, queued `mutateCode` builds,
 * version/turn reverts, document duplication, and public re-exports of the
 * `src/document/` session surface.
 */

export {
  afterRead,
  afterReadAhead,
  endAhead,
  endChecks,
  leaveRunning,
  prepareSoon,
  startChecks,
  workAhead,
} from "./ahead";
export {
  announce,
  announceRemoved,
  changeLine,
  eventOf,
  onChange,
  onStateMoved,
  stateOf,
  whileBuilding,
} from "./events";
export {
  actingFor,
  adjusts,
  countSweep,
  currentAuthor,
  currentWork,
  DOCUMENT_ID,
  drivenBy,
  filesChanged,
  filesSettled,
  firstUnseen,
  historyIndex,
  inUse,
  type Known,
  letGo,
  loadedSession,
  madeByHand,
  movesBaseline,
  type MutateOptions,
  NoLongerCurrent,
  NoSuchDocument,
  outsideLocks,
  seen,
  type Seen,
  type Session,
  settled,
  standingOf,
  uncut,
  withAuthor,
  withDocument,
  withSession,
  workOn,
} from "./state";
export {
  deleteDocument,
  documentExists,
  dropDraft,
  emptyDocument,
  getSession,
  keepKnown,
  listDocuments,
  markIntended,
  newDocument,
  persist,
  programOf,
  rebuildAtStart,
  saveDraft,
  setBomChoices,
  setDrawings,
  setPrintChoices,
  setPrinted,
  setPurchases,
  setSheet,
  setTestPrint,
  setTicked,
  setTitle,
  unmarkIntended,
} from "./store";
export { previewEdits, viewOf } from "./view";

const rehydrateFailed = new WeakMap<Session, number>();
const REHYDRATE_AGAIN_MS = 30_000;

/**
 * Render a restored session once if its build was not cached on disk (or its
 * code is a failing edit kept for repair). Runs inside the document queue so
 * an older render can never overwrite a newer edit.
 */
export function rehydrate(s: Session): Promise<void> {
  if (s.hydrated || !isStale(s) || Date.now() < (rehydrateFailed.get(s) ?? 0) + REHYDRATE_AGAIN_MS) return Promise.resolve();
  return withDocument(s, async () => {
    if (s.hydrated || !isStale(s)) return;
    s.hydrated = true;
    try {
      await rehydrated(s);
    } catch (e) {
      // Transient infrastructure failure: allow retry after backoff instead of treating as built.
      s.hydrated = false;
      rehydrateFailed.set(s, Date.now());
      throw e;
    }
  }, { keepsFiles: true });
}

async function rehydrated(s: Session): Promise<void> {
  const { renderProject } = await import("../engine/build/render");
  const last = s.history.at(-1);
  const latest = last && !s.shown ? await programOf(s, s.history.length - 1) : undefined;
  const kept = last && latest !== undefined && (latest !== s.code || last.filesId !== s.filesId) ? { code: latest, filesId: last.filesId } : undefined;
  const [current, good] = await Promise.all([
    linksFor(s, s.code, s.filesId).then((linked) => renderProject({ code: s.code, filesId: s.filesId, linked })),
    kept && linksFor(s, kept.code, kept.filesId).then((linked) => renderProject({ ...kept, linked })),
  ]);
  applyRender(s, s.code, s.filesId, current);
  if (!current.build && good?.build) s.shown = good.build;
}

type Rendered = Awaited<ReturnType<typeof import("../engine/build/render").renderProject>>;

/**
 * Apply a render result in memory: always updates code/files/report so broken
 * code can be edited, while replacing `shown` only on success so the last good
 * mesh stays visible. Returns prior fields for rollback on persistence error.
 */
function applyRender(s: Session, code: string, filesId: string | undefined, { report, build }: Rendered): Partial<Session> {
  const before = { code: s.code, filesId: s.filesId, report: s.report, shown: s.shown, hydrated: s.hydrated };
  if (build?.output && build.output === s.shown?.output) sweepSameBuild(s, filesId);
  // The same program and files built against other parts it links: every cache kept by program and files would still answer for the build before.
  const relinked = !!build && !!s.shown && build.code === s.shown.code && (build.filesId ?? "") === (s.shown.filesId ?? "") && build.linked?.key !== s.shown.linked?.key;
  Object.assign(s, { code, filesId, report, hydrated: true }, build ? { shown: build } : {});
  if (relinked) forgetBeside(s);
  return before;
}

/** Ephemeral unpersisted session populated with a probe render (for dry runs / look previews); one that failed leaves on screen what the document shows. */
export function scratchDocument(s: Session, code: string, filesId: string | undefined, rendered: Rendered): Session {
  const scratch: Session = { id: s.id, code: "", history: [], bag: {}, ...(s.intended ? { intended: s.intended } : {}), report: null, rev: 0, updatedAt: s.updatedAt, usedAt: Date.now() };
  applyRender(scratch, code, filesId, rendered);
  scratch.shown ??= s.shown;
  return scratch;
}

/**
 * Replace a document's program, render it, and commit the result atomically
 * inside the document's serialized queue. Success records a new version (or
 * coalesces a drag gesture); failure is kept as the draft/repair code unless
 * `rollback` is set.
 */
export function mutateCode(s: Session, change: (code: string) => string | Promise<string>, label = "edit program", opts: MutateOptions = {}): Promise<BuildReport> {
  // Capture request-bound context before entering the queue.
  const work = opts.work ?? workOn(s);
  const asked = stopSignal();
  const signal = asked && opts.signal ? AbortSignal.any([asked, opts.signal]) : (asked ?? opts.signal);
  const author = work ? undefined : askedBy();
  const stopped = (): BuildReport => ({ ok: false, error: "the turn ended before this change was applied; the document is as it was", diagnostics: [] });
  return withDocument(s, async () => {
    if (signal?.aborted || (work && driver().work(s, work)?.ended)) return stopped();
    cancelAllAhead(s);
    if (dropped.has(s)) return { ok: false, error: LET_GO, diagnostics: [] };
    const { renderProject, sameBuild } = await import("../engine/build/render");
    const next = await change(s.code);
    const files = opts.filesId !== undefined ? (opts.filesId ?? undefined) : s.filesId;
    const t0 = performance.now();
    const linked = opts.renamed ?? (await linksFor(s, next, files, { signal }));
    if (signal?.aborted) return stopped();
    const same = await sameBuild(s.shown, { code: next, filesId: files, linked });
    const rendered = same ?? (await whileBuilding(s, () => renderProject({ code: next, filesId: files, linked, from: s.shown }, signal)));
    if (signal?.aborted) return stopped();
    const { report } = rendered;
    if (!same) {
      counted("build");
      counted("build.ms", Math.round(performance.now() - t0));
      if (!report.ok) counted("build.failed");
    }
    if (work && (!same || opts.workspace)) driver().counted(s, work, { ...(!same ? { renderMs: Math.round(performance.now() - t0) } : {}), ...(opts.workspace ? { build: true as const } : {}) });
    if (!report.ok && opts.rollback) return report;

    const tip = s.history.at(-1)?.commit;
    // Rebuilding the exact tip program/files from the workspace after an intervening failed build clears the failure without duplicating the version.
    const again = !!same && !!opts.workspace && report.ok && !!tip && files === s.history.at(-1)!.filesId && next === (await programOf(s, s.history.length - 1));
    const before = { ...applyRender(s, next, files, rendered), history: s.history, baseline: s.baseline, draft: s.draft, updatedAt: s.updatedAt };
    const undo = () => Object.assign(s, before);
    dated(s);
    const changes: DocChanges = {};
    try {
      if (again) {
        if (s.draft) changes.draft = null;
        s.draft = undefined;
      } else if (report.ok) {
        const last = s.history.at(-1);
        const gesture = typeof opts.coalesce === "string" ? opts.coalesce : undefined;
        const fields = { label, edit: opts.edit === undefined ? "build" : opts.edit === "adjust" ? "adjust" : `revert ${opts.edit.revert + 1}`, ...(files ? { filesId: files } : {}), links: linked?.links };
        const replaced = !!opts.coalesce && !!last && last.label === oneLine(label) && (gesture === undefined || last.gesture === gesture);
        const made = replaced
          ? (() => {
              const { filesId: _, commit: __, at: ___, ...kept } = last!;
              return versionOf(next, { ...kept, ...fields });
            })()
          : versionOf(next, { ...fields, ...(work ? { turn: work } : {}), ...(gesture ? { gesture } : {}), ...(author ? { author } : {}) });
        s.history = replaced ? [...s.history.slice(0, -1), made.snapshot] : [...s.history, made.snapshot];
        s.baseline = await rebase(s, next, replaced, before.baseline);
        changes.version = { ...made.record, replace: replaced, from: tip ?? null };
        if (opts.workspace && s.draft) changes.draft = null;
        if (opts.workspace) s.draft = undefined;
      } else if (opts.workspace) {
        const made = draftRecord({ code: next, ...(files ? { filesId: files } : {}), at: Date.now(), ...(work ? { turn: work } : {}) });
        s.draft = made.draft;
        changes.draft = made.record;
      }
      announce(s);
      documentStore.publish(s.id, changes, stored(s));
      if (report.ok) checkAhead(s);
      if (changes.version && !opts.renamed) relink(s);
    } catch (e) {
      undo();
      announce(s);
      if (tip !== undefined || Object.keys(changes).length) {
        const failed = Symbol();
        let current: string | undefined | typeof failed;
        try {
          current = documentStore.head(s.id);
        } catch {
          current = failed;
        }
        if (current !== failed && current !== tip) {
          drop(s);
          return { ok: false, error: "another process changed this document meanwhile; the change was not saved — read the document again and redo it", diagnostics: [] };
        }
      }
      return { ok: false, error: `the new version could not be saved: ${e instanceof Error ? e.message : String(e)}; the document is as it was`, diagnostics: [] };
    }
    return report;
  });
}

/** Restore the program and files from version `index` as a new history version, each part it links called by its name now (links.ts namedNow). */
export async function revert(s: Session, index: number): Promise<BuildReport> {
  const snap = s.history[index];
  if (!snap) return { ok: false, error: `no version #${index + 1}`, diagnostics: [] };
  const { code, filesId } = await namedNow(s, index, { code: await programOf(s, index), ...(snap.filesId ? { filesId: snap.filesId } : {}) });
  return mutateCode(s, () => code, `revert to #${index + 1}`, { filesId: filesId ?? null, edit: { revert: index } });
}

/** Undo all versions created by `turn` by reverting to the version before its first. */
export function revertTurn(s: Session, turn: string): Promise<BuildReport> {
  const first = s.history.findIndex((h) => h.turn === turn);
  if (first < 0) return Promise.resolve({ ok: false, error: "that turn changed nothing", diagnostics: [] });
  if (first === 0) return Promise.resolve({ ok: false, error: "that turn wrote the first version; there is nothing before it", diagnostics: [] });
  return revert(s, first - 1);
}

/**
 * Create a new document from the latest accepted version of `id`, anchoring
 * its files first. `placed` puts the copy where it goes before it builds, as
 * a part of a project, whose links it builds against; `kept` keeps a copy
 * that does not build there, its program as it was, with what failed (as a
 * part copied from another project whose parts it links by other names).
 */
export async function duplicateDocument(id: string, opts: { placed?: (copy: Session) => Promise<void>; kept?: boolean } = {}): Promise<{ ok: true; session: Session; report: BuildReport } | { ok: false; error: string }> {
  if (!(await documentExists(id))) return { ok: false, error: "there is no such document" };
  const source = await getSession(id);
  const last = source.history.at(-1);
  if (!last) return { ok: false, error: "it has no version to copy yet" };
  const from = { code: await programOf(source, source.history.length - 1), filesId: last.filesId, title: source.title, intended: source.intended, printChoices: source.printChoices, bag: driver().copy(source.bag) };
  const copy = await newDocument();
  if (from.title) copy.title = `${from.title} copy`;
  if (from.intended?.length) copy.intended = from.intended;
  if (from.printChoices) copy.printChoices = from.printChoices;
  Object.assign(copy.bag, from.bag);
  const r = await inUse(copy, async () => {
    try {
      await opts.placed?.(copy);
      if (from.filesId) documentStore.anchor(copy.id, from.filesId);
      return await mutateCode(copy, () => from.code, `copy of ${from.title ?? "an untitled part"}`, { filesId: from.filesId ?? null, rollback: !opts.kept });
    } catch (e) {
      await deleteDocument(copy.id);
      throw e;
    }
  });
  if (r.ok || opts.kept) return { ok: true, session: copy, report: r };
  await deleteDocument(copy.id);
  return { ok: false, error: r.error ?? "the copy did not build" };
}

/** Wait for queued edits to settle and rehydrate the render into memory. */
export async function ready(s: Session): Promise<Session> {
  await settled(s);
  await rehydrate(s);
  return s;
}

import { AsyncLocalStorage } from "node:async_hooks";
import type { Author } from "@platform/agent/author.ts";
import type { Drawing } from "../cad/drawings";
import type { Sheet } from "../cad/measure/types";
import type { BomChoices, Purchase } from "../cad/print/bom/types";
import type { PrintChoices } from "../cad/print/choices";
import type { Region } from "../cad/print/region";
import type { BuildState } from "../engine/build/state";
import { unasked } from "../engine/build/stop";
import { perProcess } from "@platform/shared/process.ts";
import type { Baseline, DocumentView, Draft, HistoryEntry, Intended, Link, Member } from "../shared/types";
import type { Linked } from "../store/project";
import { type Bag, driver } from "./driver";

/**
 * Core document session types, per-process registries, AsyncLocalStorage scopes,
 * per-document locking, and pure history/snapshot helpers.
 */

export interface Snapshot {
  /** Version id in the document store. */
  commit: string;
  at: number;
  label: string;
  /** Driver work id (agent turn) that wrote this version; absent for hand edits. */
  turn?: string;
  /** External author (MCP client and model); driver work is named via `driver().work`. */
  author?: Author;
  /** Drag or typing gesture id for coalescing in-memory; never persisted. */
  gesture?: string;
  /** Supporting files tree id; absent when the version has none. */
  filesId?: string;
  /** Version classification (`build`, `adjust`, `revert <n>`). */
  edit?: string;
  /** The other parts of its project it was built against (links.ts). */
  links?: Link[];
}

/** Whether a version was made by hand (neither driver work nor an external MCP author). */
export const madeByHand = (h: { turn?: string; author?: unknown }): boolean => !h.turn && !h.author;

/** Whether a version is a panel or `set_param` adjustment of the preceding version. */
export const adjusts = (h: Pick<Snapshot, "edit">): boolean => h.edit === "adjust";

/** Version kind passed to `mutateCode`; defaults to `"build"`. */
type VersionEdit = "adjust" | { revert: number };

/** Whether a version establishes a new reset baseline (`build`, not panel adjustments or reverts). */
export function movesBaseline(h: Pick<Snapshot, "edit">): boolean {
  return (h.edit ?? "build") === "build";
}

/** 0-based target version index if `h` is a revert, otherwise undefined. */
export function revertedTo(h: Pick<Snapshot, "edit"> | undefined): number | undefined {
  const back = h?.edit && /^revert (\d+)$/.exec(h.edit);
  return back ? Number(back[1]) - 1 : undefined;
}

export interface Session extends BuildState {
  history: Snapshot[];
  /** Reset target: program at the last accepted baseline revision. */
  baseline?: Baseline;
  /** Set once the restored program has been rendered (or failed), preventing re-renders on every read. */
  hydrated?: boolean;
  /** Set when the user explicitly renamed the document; agents must not overwrite unasked. */
  titledBy?: "person";
  /** Example id this document was created from, if any. */
  example?: string;
  /** Whether `check_params` was explicitly called on this document. */
  checkedParams?: boolean;
  /** Whether `check_params` repeated the same faults for the same program. */
  repeatedCheck?: boolean;
  /** Unfinished agent workspace changes past the last accepted version. */
  draft?: Draft & { commit: string };
  /** Incremented in memory whenever a hand edit drops an unfinished draft. */
  draftDropped?: number;
  /** Persisted failure flag used by `stateOf` until a report is loaded in memory. */
  failed?: true;
  /** Monotonic write revision (`>= Date.now()`), persisted and sent on change events. */
  rev: number;
  /** Opaque state persisted for the document's driver (`src/agent/`). */
  bag: Bag;
  drawings?: Drawing[];
  sheet?: Sheet;
  purchases?: Record<string, Purchase>;
  bomChoices?: BomChoices;
  printChoices?: PrintChoices;
  ticked?: string[];
  printed?: number;
  /** The box of the part a test print is of, as the agent last named it (test_print), until another is named or it is cleared. */
  testPrint?: Region;
  /** Faults marked intended by the user (`engine/checks/intended.ts`). */
  intended?: Intended[];
  /** Last state known by each external MCP tool, keyed by tool name. */
  known?: Record<string, Known>;
  /** A project's parts (projects.ts): set, if empty, on a document that is a project. */
  members?: Member[];
  /** A project whose lead is not woken by its parts' reports (projects.ts). */
  leadPaused?: true;
  /** Last mutation timestamp (persisted). */
  updatedAt: number;
  /** Last access timestamp in this process for LRU eviction (in-memory only). */
  usedAt: number;
}

/** Versions an external tool has seen: count and tip commit (detects coalesced drags). */
export interface Seen {
  versions: number;
  tip?: string;
}

/** What an external tool last knew about a document to report outside changes on its next call. */
export interface Known extends Seen {
  draft?: string;
  draftDropped?: number;
  pointed?: number;
  built?: Seen;
}

export const seen = (s: Session): Seen => ({ versions: s.history.length, ...(s.history.length ? { tip: s.history.at(-1)!.commit } : {}) });

/** Index of the first version not among `Seen` (re-includes tip if a coalesced drag replaced it). */
export function firstUnseen(s: Session, { versions, tip }: Seen): number {
  return versions > 0 && tip && s.history[versions - 1] && s.history[versions - 1].commit !== tip ? versions - 1 : versions;
}

/** Change notification broadcast over the document event stream (`changeLine`). */
export interface Change {
  rev: number;
  running: string | null;
}

export interface MutateOptions {
  coalesce?: boolean | string;
  rollback?: boolean;
  /** Driver work id override (e.g. from test routes) when not bound via `currentWork()`. */
  work?: string;
  /** Supporting files tree OID; omitted keeps current, null clears all files. */
  filesId?: string | null;
  /** Build originated from the agent workspace: success clears draft, kept failure becomes draft. */
  workspace?: boolean;
  /** Version kind when not a regular build (`"adjust"` or `{ revert }`). */
  edit?: VersionEdit;
  /** Abort signal cancelling a queued or running build (e.g. superseded panel edit). */
  signal?: AbortSignal;
  /**
   * A rewrite of its `part()` calls to a part's new name (commands/rename.ts):
   * built against this, what the version before it was built against under
   * the new name, not what it links now (links.ts linksFor). Building what
   * that version built, it is no new version to the parts that link it,
   * which are not rebuilt for it.
   */
  renamed?: Linked;
}

export const sessions = perProcess("sessions", () => new Map<string, Session>());
export const dropped = perProcess("droppedSessions", () => new WeakSet<Session>());
export const using = perProcess("sessionsInUse", () => new WeakMap<Session, number>());
export const loading = perProcess("loading", () => new Map<string, Promise<Session>>());
export const queues = perProcess("queues", () => new WeakMap<Session, Promise<unknown>>());
/** Of each document, the last queued work that may change its workspace's files, and how many there have been. */
const changing = perProcess("filesChanging", () => new WeakMap<Session, { last?: Promise<unknown>; times: number }>());
const holding = perProcess("holding", () => new AsyncLocalStorage<Set<Session>>());
export const building = perProcess("building", () => new Map<string, number>());

export const LET_GO = "this copy of the document is no longer current; the change was not saved — read the document again and redo it";

/** Thrown when attempting to write through an evicted, stale, or deleted `Session` handle. */
export class NoLongerCurrent extends Error {
  constructor() {
    super(LET_GO);
    this.name = "NoLongerCurrent";
  }
}

/** Valid document id format; rejects path traversal since ids name workspaces and blob prefixes. */
export const DOCUMENT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** Thrown when a document id is invalid or does not exist. */
export class NoSuchDocument extends Error {
  constructor(id: string) {
    super(`no document has the id ${id}`);
    this.name = "NoSuchDocument";
  }
}

/** Whether this session handle has been dropped from memory. */
export const letGo = (s: Session): boolean => dropped.has(s);

/** Guard mutations against writing through a dropped session handle. */
export function writable(s: Session): void {
  if (dropped.has(s)) throw new NoLongerCurrent();
}

/** Mark the document as updated now. */
export function dated(s: Session): void {
  s.updatedAt = Date.now();
}

/** Project as it currently stands: unfinished draft if present, otherwise current version. */
export function standingOf(s: Session): { code: string; filesId?: string } {
  return { code: s.draft?.code ?? s.code, filesId: s.draft?.filesId ?? s.filesId };
}

/** Session held in memory (or currently loading) in this process. */
export const held = async (id: string): Promise<Session | undefined> => sessions.get(id) ?? (await loading.get(id)?.catch(() => undefined));

/** Session currently held in memory without loading from disk. */
export function loadedSession(id: string): Session | undefined {
  return sessions.get(id);
}

/** Keep `s` pinned against idle eviction for the duration of `fn`. */
export async function inUse<T>(s: Session, fn: () => Promise<T>): Promise<T> {
  using.set(s, (using.get(s) ?? 0) + 1);
  try {
    return await fn();
  } finally {
    const left = using.get(s)! - 1;
    if (left) using.set(s, left);
    else using.delete(s);
  }
}

const activeSession = new AsyncLocalStorage<{ session: Session; work?: string }>();
const authorScope = new AsyncLocalStorage<Author | undefined>();
const acting = new AsyncLocalStorage<{ doc: string; work: string }>();

/** Bind `s` (and optional driver work id) to the current async context. */
export function withSession<T>(s: Session, fn: () => Promise<T>, work?: string): Promise<T> {
  return activeSession.run({ session: s, work }, fn);
}

/** Bind an external MCP author to the current async context. */
export function withAuthor<T>(who: Author | undefined, fn: () => Promise<T>): Promise<T> {
  return authorScope.run(who, fn);
}

/** Bind an incoming request (e.g. ACP coding agent calling MCP) to an active driver turn. */
export function actingFor<T>(doc: string, work: string, fn: () => Promise<T>): Promise<T> {
  return acting.run({ doc, work }, fn);
}

/** Active driver work id bound via `withSession` or `actingFor` on the current document. */
export function currentWork(): string | undefined {
  const active = activeSession.getStore();
  if (active?.work) return active.work;
  const outside = acting.getStore();
  return outside && (!active || active.session.id === outside.doc) ? outside.work : undefined;
}

/** The driver work the current request is part of, where `s` is the document it works on: a turn makes no version of another document its own, which that document's History could not name (commands/rename.ts rewrites a project's parts). */
export function workOn(s: Session): string | undefined {
  return (activeSession.getStore()?.session.id ?? acting.getStore()?.doc) === s.id ? currentWork() : undefined;
}

/** Who the current request acts as, on the document it is bound to (`currentAuthor`): the author too of what it changes in another. */
export const askedBy = (): Author | undefined => currentAuthor(activeSession.getStore()?.session);

/**
 * Run `fn` to its end, whatever stops the work that started it: as who
 * asked it (`askedBy`), but as no turn's work and outside any turn's or
 * ahead's stop (stop.ts `unasked`), holding the documents it holds. For a
 * change across documents decided whole, which a turn's end must not leave
 * half made (commands/rename.ts).
 */
export function uncut<T>(fn: () => Promise<T>): Promise<T> {
  const who = askedBy();
  return unasked(() => activeSession.exit(() => acting.exit(() => authorScope.run(who, fn))));
}

/**
 * Who the current request acts as: the author of the driver's turn it is part
 * of, else the MCP client it came from. The turn first, as a version's author
 * is (`mutateCode`): a coding agent the app runs calls over MCP too, and its
 * client there names itself less well than its turn's record does, or not at
 * all.
 */
export function currentAuthor(s: Session | undefined): Author | undefined {
  return (s ? drivenBy(s) : undefined) ?? authorScope.getStore();
}

/** Author of the active driver work on `s`, if any. */
export function drivenBy(s: Session): Author | undefined {
  const work = currentWork();
  return work ? driver().work(s, work)?.by : undefined;
}

/** Run `fn` as work of no request: no document held, worked on or acted for, no author's, and no turn's or ahead's (engine/build/stop.ts `unasked`), so nothing it is started from attributes, holds or ends it. */
export function detached<T>(fn: () => T): T {
  return unasked(() => holding.exit(() => activeSession.exit(() => acting.exit(() => authorScope.exit(fn)))));
}

/** Run `fn` outside any held document locks (e.g. timers or background sweeps). */
export function outsideLocks<T>(fn: () => T): T {
  return holding.exit(fn);
}

/**
 * Serialize `work` on `s`'s re-entrant per-document queue so concurrent edits never interleave.
 * `keepsFiles`: it reads the workspace's files and changes none, as a build of them does, however
 * long it takes: what only reads them too does not wait for it (commands/workspace.ts `readingFiles`).
 */
export function withDocument<T>(s: Session, work: () => Promise<T>, { keepsFiles = false }: { keepsFiles?: boolean } = {}): Promise<T> {
  const heldLocks = holding.getStore();
  if (heldLocks?.has(s)) return work();
  const locked = () => holding.run(new Set([...(heldLocks ?? []), s]), work);
  const run = (queues.get(s) ?? Promise.resolve()).then(locked, locked);
  const tail = run.catch(() => undefined).then(() => {
    if (queues.get(s) === tail) queues.delete(s);
  });
  queues.set(s, tail);
  if (!keepsFiles) changing.set(s, { last: tail, times: filesChanged(s) + 1 });
  return run;
}

/** Wait until the queued work that may change the files of `s` has settled (no-op if already holding lock). */
export async function filesSettled(s: Session): Promise<void> {
  if (!holding.getStore()?.has(s)) await changing.get(s)?.last;
}

/** How many times work that may change the files of `s` was queued: another number later says a read of them begun before may be of both. */
export const filesChanged = (s: Session): number => changing.get(s)?.times ?? 0;

/** Wait until all currently queued edits on `s` have settled (no-op if already holding lock). */
export function settled(s: Session): Promise<unknown> {
  if (holding.getStore()?.has(s)) return Promise.resolve();
  return queues.get(s) ?? Promise.resolve();
}

/** Report parameter sweep duration to the driver when triggered inside a turn. */
export function countSweep(s: Session, ms: number) {
  const work = currentWork();
  if (work) driver().counted(s, work, { sweepMs: ms });
}

/** History metadata for the UI (labels, timestamps, turns, and authors without code). */
export function historyIndex(s: Session): HistoryEntry[] {
  return s.history.map((h, i) => {
    const author = h.author ?? (h.turn ? driver().work(s, h.turn)?.by : undefined);
    return { index: i, at: h.at, label: h.label, ...(h.turn ? { turn: h.turn } : {}), ...(author ? { author } : {}), ...(h.links?.length ? { links: h.links.map(({ name, number, params }) => ({ name, number, ...(params ? { params } : {}) })) } : {}) };
  });
}

/** First version index and reverted status for each agent turn that has a preceding version. */
export function turnVersions(s: Session): DocumentView["turnVersions"] {
  const back = revertedTo(s.history.at(-1));
  const out: DocumentView["turnVersions"] = {};
  const seenTurns = new Set<string>();
  s.history.forEach((h, i) => {
    if (!h.turn || seenTurns.has(h.turn)) return;
    seenTurns.add(h.turn);
    if (i > 0) out[h.turn] = { first: i, reverted: back === i - 1 };
  });
  return out;
}

/** Prompt/reply summaries recorded by the driver for each turn present in history, with who sent the prompt where another document did. */
export function turnsSaid(s: Session): DocumentView["turnsSaid"] {
  const out: DocumentView["turnsSaid"] = {};
  for (const turn of new Set(s.history.flatMap((h) => (h.turn ? [h.turn] : [])))) {
    const w = driver().work(s, turn);
    if (w?.asked || w?.answered || w?.from) out[turn] = { ...(w.asked ? { asked: w.asked } : {}), ...(w.answered ? { answered: w.answered } : {}), ...(w.from ? { from: w.from } : {}) };
  }
  return out;
}

import { randomUUID } from "node:crypto";
import { asAuthor, type Author } from "@platform/agent/author.ts";
import { sweepLoaded } from "../cad/checks/parameters";
import { type Drawing, readDrawings } from "../cad/drawings";
import { readSheet } from "../cad/measure/sheet";
import type { Sheet } from "../cad/measure/types";
import { type BomChoices, type Purchase, readBomChoices, readPurchases } from "../cad/print/bom/types";
import { type PrintChoices, readPrintChoices } from "../cad/print/choices";
import { type Region, readRegion } from "../cad/print/region";
import { readBuild } from "../engine/build/outputs";
import { isStale } from "../engine/build/state";
import { samePlace } from "../engine/checks/intended";
import { acceptedProgram } from "../engine/params/panel";
import { once } from "@platform/shared/process.ts";
import type { Baseline, DocState, Draft, Fault, Intended, Link, Member } from "../shared/types";
import { documentStore } from "../store/store";
import { isFilesId } from "../store/project";
import { OWN_KEYS, readMembers, readPrinted, readTicked, type StoredDoc, type StoredDraft, type StoredVersion } from "../store/storage";
import { cancelAllAhead, rebuildAhead } from "./ahead";
import { type Bag, driver } from "./driver";
import { announce, stateOf } from "./events";
import { linkedNames } from "./links";
import { dated, DOCUMENT_ID, dropped, held, type Known, loading, movesBaseline, NoSuchDocument, queues, revertedTo, type Seen, type Session, sessions, type Snapshot, using, writable } from "./state";

/**
 * Document persistence, history/draft loading, baseline tracking, metadata
 * setters, session cache eviction, and document listing/deletion.
 */

const SESSION_LIMIT = 64;

type OwnKey = (typeof OWN_KEYS)[number];
const isOwn = (key: string): key is OwnKey => (OWN_KEYS as readonly string[]).includes(key);

const keptOf = (bag: Bag): Bag => Object.fromEntries(Object.entries(bag).filter(([key, value]) => !isOwn(key) && value !== undefined && !(Array.isArray(value) && !value.length)));

/** Serialize session fields for `<DOCS>/<id>.json`. */
export function stored(s: Session): StoredDoc {
  // Every owned key, checked statically against `OWN_KEYS`.
  const own = {
    id: s.id,
    rev: s.rev,
    code: s.code,
    filesId: s.filesId,
    head: s.history.at(-1)?.commit,
    built: s.shown?.output,
    title: s.title,
    titledBy: s.titledBy,
    example: s.example,
    drawings: s.drawings,
    sheet: s.sheet,
    purchases: s.purchases,
    bomChoices: s.bomChoices,
    printChoices: s.printChoices,
    ticked: s.ticked,
    printed: s.printed,
    testPrint: s.testPrint,
    intended: s.intended?.length ? s.intended : undefined,
    known: s.known,
    failed: (s.report ? !s.report.ok : s.failed) || undefined,
    members: s.members,
    leadPaused: s.leadPaused,
    updatedAt: s.updatedAt,
  } satisfies Record<OwnKey, unknown>;
  return Object.assign({}, own, keptOf(s.bag));
}

/** Announce a change and persist the document JSON; fails if this session handle was dropped. */
export function persist(s: Session): Promise<void> {
  const write = (async () => {
    writable(s);
    announce(s);
    try {
      documentStore.save(s.id, stored(s));
    } catch (err) {
      console.error(`[cad] could not save document ${s.id}:`, err instanceof Error ? err.message : err);
      throw err;
    }
  })();
  write.catch(() => undefined);
  return write;
}

/** Drop a session from memory, cancel its ahead work, and mark the handle read-only. */
export function drop(s: Session): void {
  cancelAllAhead(s);
  if (sessions.get(s.id) === s) sessions.delete(s.id);
  dropped.add(s);
}

function evictIdle() {
  if (sessions.size < SESSION_LIMIT) return;
  const idle = [...sessions.values()].filter((s) => !queues.has(s) && !using.has(s) && !driver().holder(s)).sort((a, b) => a.usedAt - b.usedAt);
  for (const s of idle.slice(0, sessions.size - SESSION_LIMIT + 1)) drop(s);
}

const isKnown = (k: unknown): k is Known => typeof (k as Known | null)?.versions === "number";

function isIntended(x: unknown): x is Intended {
  const m = x as Partial<Intended> | null;
  return typeof m?.kind === "string" && typeof m.said === "string" && typeof m.at === "number" && (m.place === undefined || typeof m.place === "string") && (m.size === undefined || (typeof m.size === "number" && (m.worse === "more" || m.worse === "less")));
}

type Restored = Pick<Session, "code" | "filesId" | "title" | "titledBy" | "example" | "bag" | "drawings" | "sheet" | "purchases" | "bomChoices" | "printChoices" | "ticked" | "printed" | "testPrint" | "intended" | "known" | "failed" | "members" | "leadPaused" | "rev"> & { head?: string; built?: string };

function restore(doc: Record<string, any> | null): Restored {
  if (!doc) return { code: "", bag: {}, rev: 0 };
  const drawings = readDrawings(doc.drawings);
  const sheet = readSheet(doc.sheet);
  const purchases = readPurchases(doc.purchases);
  const bomChoices = readBomChoices(doc.bomChoices);
  const printChoices = readPrintChoices(doc.printChoices);
  const ticked = readTicked(doc.ticked);
  const printed = readPrinted(doc.printed);
  const testPrint = readRegion(doc.testPrint);
  return {
    code: typeof doc.code === "string" ? doc.code : "",
    rev: typeof doc.rev === "number" && Number.isFinite(doc.rev) ? doc.rev : 0,
    filesId: isFilesId(doc.filesId) ? doc.filesId : undefined,
    head: typeof doc.head === "string" ? doc.head : undefined,
    built: typeof doc.built === "string" ? doc.built : undefined,
    example: typeof doc.example === "string" ? doc.example : undefined,
    title: typeof doc.title === "string" && doc.title ? doc.title : undefined,
    titledBy: doc.titledBy === "person" ? "person" : undefined,
    // Preserve unknown/driver keys untouched in bag.
    bag: Object.fromEntries(Object.entries(doc).filter(([key]) => !isOwn(key))),
    ...(drawings !== undefined ? { drawings } : {}),
    ...(sheet !== undefined ? { sheet } : {}),
    ...(purchases !== undefined ? { purchases } : {}),
    ...(bomChoices !== undefined ? { bomChoices } : {}),
    ...(printChoices !== undefined ? { printChoices } : {}),
    ...(ticked !== undefined ? { ticked } : {}),
    ...(printed !== undefined ? { printed } : {}),
    ...(testPrint !== undefined ? { testPrint } : {}),
    intended: Array.isArray(doc.intended) && doc.intended.some(isIntended) ? doc.intended.filter(isIntended) : undefined,
    known: doc.known && typeof doc.known === "object" ? Object.fromEntries(Object.entries(doc.known).filter((e): e is [string, Known] => isKnown(e[1]))) : undefined,
    failed: doc.failed === true ? true : undefined,
    ...(Array.isArray(doc.members) ? { members: readMembers(doc.members) } : {}),
    ...(doc.leadPaused === true ? { leadPaused: true as const } : {}),
  };
}

/** Compute the reset baseline across a version history and its corresponding programs. */
async function baselineOf(history: Snapshot[], codes: string[]): Promise<Baseline | undefined> {
  const at: Array<Baseline | undefined> = [];
  for (const [i, h] of history.entries()) {
    const back = revertedTo(h);
    if (back !== undefined && back < i) {
      at.push(at[back]);
      continue;
    }
    if (!movesBaseline(h)) {
      at.push(at[i - 1]);
      continue;
    }
    const base = at[i - 1]?.code;
    at.push({ code: base !== undefined && base !== codes[i - 1] ? await acceptedProgram(codes[i], codes[i - 1], base) : codes[i], version: i + 1, label: h.label });
  }
  return at.at(-1);
}

/** Update the reset baseline after appending or replacing the latest version. */
export async function rebase(s: Session, code: string, replaced: boolean, was: Baseline | undefined): Promise<Baseline | undefined> {
  const i = s.history.length - 1;
  const last = s.history[i];
  const back = revertedTo(last);
  if ((back !== undefined && back < i) || (replaced && movesBaseline(last))) {
    const programs = documentStore.readPrograms(s.history.slice(0, -1).map((h) => h.commit));
    return baselineOf(s.history, [...s.history.slice(0, -1).map((h) => programs.get(h.commit) ?? ""), code]);
  }
  if (!movesBaseline(last)) return was;
  const before = i > 0 ? await programOf(s, i - 1) : undefined;
  return { code: before !== undefined && was !== undefined && was.code !== before ? await acceptedProgram(code, before, was.code) : code, version: i + 1, label: s.history[i].label };
}

/** Normalize a version label onto a single line without control characters or trailing whitespace. */
export function oneLine(label: string): string {
  return label.replace(/[\u0000-\u001f\u007f]/g, " ").trimEnd();
}

async function fromStore(id: string): Promise<Pick<Session, "history" | "draft" | "baseline"> & { latest?: string }> {
  const { versions, draft: storedDraft } = documentStore.history(id);
  const history: Snapshot[] = versions.map((v) => {
    let author: Author | undefined;
    try {
      author = v.author ? asAuthor(JSON.parse(v.author)) : undefined;
    } catch {
      author = undefined;
    }
    const links = v.links ? readLinks(v.links) : undefined;
    return { commit: v.id, at: v.at, label: v.label, ...(v.edit ? { edit: v.edit } : {}), ...(v.turn ? { turn: v.turn } : {}), ...(author ? { author } : {}), ...(v.filesId ? { filesId: v.filesId } : {}), ...(links?.length ? { links } : {}) };
  });
  const draft = storedDraft ? { commit: storedDraft.id, code: storedDraft.code, ...(storedDraft.filesId ? { filesId: storedDraft.filesId } : {}), at: storedDraft.at, ...(storedDraft.turn ? { turn: storedDraft.turn } : {}) } : undefined;
  const baseline = await baselineOf(history, versions.map((v) => v.code));
  return { history, draft, ...(baseline ? { baseline } : {}), ...(versions.length ? { latest: versions.at(-1)!.code } : {}) };
}

/** A version's links as written down, those well formed. */
function readLinks(written: string): Link[] {
  try {
    const all = JSON.parse(written) as Array<Partial<Link>>;
    return Array.isArray(all) ? all.filter((l): l is Link => typeof l?.name === "string" && typeof l.doc === "string" && typeof l.version === "string" && typeof l.number === "number" && typeof l.output === "string") : [];
  } catch {
    return [];
  }
}

/** Version `index`'s program, read by its version id. */
export async function programOf(s: Session, index: number): Promise<string> {
  const commitId = s.history[index]?.commit;
  if (!commitId) return "";
  return documentStore.readPrograms([commitId]).get(commitId) ?? "";
}

/** Build a `Snapshot` and its `StoredVersion` record (persisted inside `publish`). */
export function versionOf(code: string, fields: Omit<Snapshot, "commit" | "at">): { snapshot: Snapshot; record: StoredVersion } {
  const id = randomUUID();
  const at = Date.now();
  const label = oneLine(fields.label);
  const record: StoredVersion = {
    id,
    at,
    label: label || "(no label)",
    code,
    ...(fields.edit ? { edit: fields.edit } : {}),
    ...(fields.turn ? { turn: oneLine(fields.turn) } : {}),
    ...(fields.author ? { author: oneLine(JSON.stringify(fields.author)) } : {}),
    ...(fields.filesId ? { filesId: fields.filesId } : {}),
    ...(fields.links?.length ? { links: JSON.stringify(fields.links) } : {}),
  };
  return { snapshot: { ...fields, label, commit: id, at }, record };
}

/** Build a stored draft record (persisted inside `publish`). */
export function draftRecord(draft: Draft): { draft: Draft & { commit: string }; record: StoredDraft } {
  const id = randomUUID();
  const record: StoredDraft = {
    id,
    at: draft.at,
    code: draft.code,
    ...(draft.turn ? { turn: oneLine(draft.turn) } : {}),
    ...(draft.filesId ? { filesId: draft.filesId } : {}),
  };
  return { draft: { ...draft, commit: id }, record };
}

interface DocumentSummary {
  id: string;
  title?: string;
  example?: string;
  printed?: number;
  /** Program lines. */
  size: number;
  versions: number;
  updatedAt: number;
  state?: DocState;
  /** A project's parts (projects.ts). */
  members?: Member[];
  /** The project this part is of, by its id. */
  partOf?: string;
  /** The parts its program links, by name (links.ts `linkedNames`). */
  uses?: string[];
}

/** Listed documents, newest first; with `query`, filtered case-insensitively on title or code. A project and its parts are listed while still empty. */
export async function listDocuments(query = ""): Promise<DocumentSummary[]> {
  const needle = query.trim().toLowerCase();
  const all = documentStore.list();
  const partOf = new Map(all.flatMap((d) => (d.members ?? []).map((m) => [m.id, d.id] as const)));
  const out: DocumentSummary[] = [];
  for (const { code, worked, failed, ...d } of all) {
    if (needle && !`${d.title ?? ""}\n${code}`.toLowerCase().includes(needle)) continue;
    const size = code.split("\n").filter(Boolean).length;
    const state = stateOf(d.id, { failed });
    const of = partOf.get(d.id);
    const uses = linkedNames(code);
    if (size > 0 || worked || state === "turn" || state === "building" || d.members || of) out.push({ ...d, size, ...(state ? { state } : {}), ...(of ? { partOf: of } : {}), ...(uses.length ? { uses } : {}) });
  }
  return out;
}

/** Set the document title and persist it (`by: "person"` prevents unasked agent renames). */
export function setTitle(s: Session, title: string, by?: "person"): Promise<void> {
  writable(s);
  s.title = title;
  s.titledBy = by;
  dated(s);
  return persist(s);
}

/** Record or clear the agent's unfinished workspace draft and persist. */
export async function saveDraft(s: Session, draft: Draft | undefined): Promise<void> {
  writable(s);
  if (draft || s.draft) {
    if (draft) {
      const { draft: committed, record } = draftRecord(draft);
      documentStore.publish(s.id, { draft: record });
      s.draft = committed;
    } else {
      documentStore.publish(s.id, { draft: null });
      s.draft = undefined;
    }
    dated(s);
  }
  await persist(s);
}

/** Drop an unfinished draft after a hand edit or revert so the next turn starts cleanly. */
export async function dropDraft(s: Session): Promise<void> {
  if (!s.draft) return;
  writable(s);
  documentStore.publish(s.id, { draft: null, fromDraft: s.draft.commit });
  s.draft = undefined;
  s.draftDropped = (s.draftDropped ?? 0) + 1;
  dated(s);
  await persist(s);
}

async function saveField<K extends "drawings" | "sheet" | "purchases" | "bomChoices" | "printChoices" | "ticked" | "printed" | "testPrint">(s: Session, key: K, value: Session[K]): Promise<void> {
  writable(s);
  if (value === undefined) delete s[key];
  else s[key] = value;
  dated(s);
  await persist(s);
}

export const setDrawings = (s: Session, drawings: Drawing[] | undefined): Promise<void> => saveField(s, "drawings", drawings);
export const setSheet = (s: Session, sheet: Sheet | undefined): Promise<void> => saveField(s, "sheet", sheet);
export const setPurchases = (s: Session, purchases: Record<string, Purchase> | undefined): Promise<void> => saveField(s, "purchases", purchases);
export const setBomChoices = (s: Session, bomChoices: BomChoices | undefined): Promise<void> => saveField(s, "bomChoices", bomChoices);
export const setPrintChoices = (s: Session, printChoices: PrintChoices | undefined): Promise<void> => saveField(s, "printChoices", printChoices);
export const setTicked = (s: Session, ticked: string[] | undefined): Promise<void> => saveField(s, "ticked", ticked);
/** Mark the last version printed, now: a version is printed where this is no older than it, so a clock set back since it was made must not date its print before it. */
export const setPrinted = (s: Session): Promise<void> => saveField(s, "printed", Math.max(Date.now(), s.history.at(-1)?.at ?? 0));
export const setTestPrint = (s: Session, region: Region | undefined): Promise<void> => saveField(s, "testPrint", region);

/** Mark a fault intended, replacing any prior mark for the same kind and place. */
export async function markIntended(s: Session, mark: Intended): Promise<void> {
  writable(s);
  s.intended = [...(s.intended ?? []).filter((m) => !samePlace(m, mark)), mark];
  dated(s);
  await persist(s);
}

/** Remove an intended mark matching `fault`'s kind and place, returning the removed mark. */
export async function unmarkIntended(s: Session, fault: Fault): Promise<Intended | undefined> {
  const was = s.intended?.find((m) => samePlace(m, fault));
  if (!was) return undefined;
  writable(s);
  s.intended = s.intended!.filter((m) => m !== was);
  dated(s);
  await persist(s);
  return was;
}

/** Persist what an external MCP tool last knew about `s` if it changed. */
export async function keepKnown(s: Session, tool: string, known: Known): Promise<void> {
  const was = s.known?.[tool];
  const same = (a?: Seen, b?: Seen) => a?.versions === b?.versions && a?.tip === b?.tip;
  if (dropped.has(s) || (was && same(was, known) && was.draft === known.draft && was.draftDropped === known.draftDropped && was.pointed === known.pointed && same(was.built, known.built))) return;
  s.known = { ...s.known, [tool]: known };
  await persist(s);
}

/** Delete a document from memory and disk unless a turn or build is active on it. */
export async function deleteDocument(id: string): Promise<{ refused: string } | undefined> {
  const s = await held(id);
  if (driver().held(id) || (s && queues.has(s))) return { refused: "a turn or a build is running on it" };
  if (s) drop(s);
  documentStore.remove(id);
  return undefined;
}

/** Whether a document by this id exists in memory or on disk. */
export async function documentExists(id: string): Promise<boolean> {
  return !!(await held(id)) || documentStore.load(id) !== null;
}

/** Load a document by id, or hand back a new empty session for a fresh valid id. */
export async function getSession(id: string): Promise<Session> {
  let s = sessions.get(id);
  if (!s) s = await (loading.get(id) ?? load(id));
  s.usedAt = Date.now();
  return s;
}

/** Create or load an empty document under `id` (defaults to a fresh UUID). */
export async function newDocument(id: string = randomUUID()): Promise<Session> {
  await loading.get(id)?.catch(() => undefined);
  const s = sessions.get(id) ?? (await (loading.get(id) ?? load(id)));
  s.usedAt = Date.now();
  return s;
}

/** Create a new empty document and return its id. */
export async function emptyDocument(): Promise<string> {
  return (await newDocument()).id;
}

function load(id: string): Promise<Session> {
  const pending = (async () => {
    const kept = documentStore.load(id);
    if (!kept && !DOCUMENT_ID.test(id)) throw new NoSuchDocument(id);
    const { head, built, ...doc } = restore(kept);
    const [{ latest, ...repo }, build] = await Promise.all([fromStore(id), built ? readBuild(built).catch(() => null) : null]);
    const last = repo.history.at(-1);
    const current = last && last.commit !== head ? { code: latest ?? "", filesId: last.filesId } : {};
    const s: Session = { id, ...doc, ...repo, ...current, report: null, updatedAt: kept ? Number(kept.updatedAt) || 0 : Date.now(), usedAt: Date.now() };
    if (build) {
      s.shown = build;
      if (!isStale(s)) Object.assign(s, { report: build.report, hydrated: true });
      sweepLoaded(s);
    }
    evictIdle();
    sessions.set(id, s);
    rebuildAhead(s, persist);
    return s;
  })().finally(() => loading.delete(id));
  loading.set(id, pending);
  return pending;
}

/** On server startup, load up to `SESSION_LIMIT` recent documents with cached builds so `rebuildAhead` refreshes outdated runtimes without self-evicting earlier loads. */
export const rebuildAtStart = once(async (): Promise<void> => {
  if (process.env.APP_AHEAD === "off") return;
  let loaded = 0;
  for (const { id, built } of documentStore.list()) {
    if (!built) continue;
    await getSession(id).catch(() => undefined);
    if (++loaded >= SESSION_LIMIT) break;
  }
});

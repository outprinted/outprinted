import { perProcess } from "@platform/shared/process.ts";
import { type DocumentView, LINK_NAME_MAX, type Member, type PartRole } from "../shared/types";
import { documentStore } from "../store/store";
import { announce } from "./events";
import { dated, loadedSession, type Session, withDocument, writable } from "./state";
import { documentExists, getSession, newDocument, persist, setTitle } from "./store";

/**
 * Projects: a document whose parts are documents. The project keeps its
 * parts (`members`, in the order they were made), its program is the
 * assembly, its chat is the lead, and its files (PROJECT.md, measurements)
 * are the parts' to share. A part is any document, kept whole, in one project.
 */

/** Which project each part is of, by the part's id: read from the documents once, and again after a project's parts change. */
const index = perProcess("projectIndex", () => ({ of: undefined as Map<string, string> | undefined }));

function partsIndex(): Map<string, string> {
  if (!index.of) {
    const of = new Map<string, string>();
    for (const d of documentStore.list()) for (const m of d.members ?? []) of.set(m.id, d.id);
    index.of = of;
  }
  return index.of;
}

const reindex = () => void (index.of = undefined);

export const isProject = (s: { members?: Member[] }): boolean => s.members !== undefined;

/** The project `id` is a part of; undefined for a document of none. */
export async function projectOf(id: string): Promise<Session | undefined> {
  const of = partsIndex().get(id);
  // The index can name a project deleted since it was read: reading one makes it anew, empty (store.ts getSession).
  if (!of || !(await documentExists(of))) return undefined;
  const project = await getSession(of).catch(() => undefined);
  return project?.members?.some((m) => m.id === id) ? project : undefined;
}

/** The project a document works in: itself where it is one, else the one it is a part of. */
export async function homeOf(s: Session): Promise<Session | undefined> {
  return isProject(s) ? s : projectOf(s.id);
}

/** A part's place in its project. */
export const memberOf = (project: Session, id: string): Member | undefined => project.members?.find((m) => m.id === id);

/** A part by the name programs link it by, or by its document's id. */
export const memberNamed = (project: Session, name: string): Member | undefined => project.members?.find((m) => m.name === name || m.id === name);

/** Why a name is none a part is linked by, in a sentence's words. */
export const notLinkName = (name: string) => `"${name}" is no name a part is linked by: lower-case letters and digits, words joined by dashes, at most ${LINK_NAME_MAX}, as bottom-case`;

/** The name a part is linked by, made from words: lower case, words joined by dashes. */
const nameFrom = (words: string): string =>
  words
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, LINK_NAME_MAX)
    .replace(/-+$/, "");

/** Make `s` a project, with no parts yet. */
export async function makeProject(s: Session): Promise<void> {
  if (isProject(s)) return;
  writable(s);
  s.members = [];
  dated(s);
  await persist(s);
}

/** A name for a new part not yet taken in `project`: `name`, else `name-2`, `name-3`…, where `unique`; else `name` alone. */
function freeName(project: Session, name: string, unique: boolean): string | undefined {
  const taken = (n: string) => project.members?.some((m) => m.name === n);
  if (!taken(name)) return name;
  if (!unique) return undefined;
  for (let i = 2; ; i++) if (!taken(`${name}-${i}`)) return `${name}-${i}`;
}

/**
 * A new part of `project`: an empty document, or a copy of `from`'s latest
 * version, named `title` and linked by `name` (from the title where none is
 * given). Refused where the name is taken, unless `unique`, which takes the
 * next free one (the Project tab's, a duplicate's). A copy is made a part
 * before it builds, against this project's parts: one that does not build
 * here is kept as it was, with why (`unbuilt`).
 */
export async function addPart(project: Session, opts: { title: string; name?: string; role: PartRole; from?: Session; unique?: boolean }): Promise<{ part: Session; member: Member; unbuilt?: string } | { refused: string }> {
  const wanted = nameFrom(opts.name ?? opts.title);
  if (!wanted) return { refused: `"${opts.name ?? opts.title}" makes no name: give one of letters and digits, as bottom-case` };
  const name = freeName(project, wanted, !!opts.unique);
  if (!name) return { refused: `the project has a part named ${wanted} already: give this one another name` };
  if (opts.from && (await projectOf(opts.from.id))?.id === project.id && !opts.unique) return { refused: "that document is a part of this project already" };
  const member = (part: Session): Member => ({ id: part.id, name, role: opts.role });
  const join = async (part: Session) => {
    await setTitle(part, opts.title.trim() || name);
    await changeMembers(project, (members) => [...members, member(part)]);
    reindex();
  };
  if (!opts.from) {
    const part = await newDocument();
    await join(part);
    return { part, member: member(part) };
  }
  const { duplicateDocument } = await import("./session");
  let placed: Session | undefined;
  const copy = await duplicateDocument(opts.from.id, { kept: true, placed: (part) => join((placed = part)) }).catch((e: unknown) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }));
  if (!copy.ok) {
    if (placed) await leaveProject(placed.id);
    return { refused: `${opts.from.title ?? "that document"} could not be copied: ${copy.error}` };
  }
  return { part: copy.session, member: member(copy.session), ...(copy.report.ok ? {} : { unbuilt: (copy.report.error ?? "it did not build").split("\n")[0] }) };
}

/** Tell a page open on part `id` that its place in its project changed: its view says what it is there (`projectView`), sent again. */
function toldPart(id: string): void {
  const part = loadedSession(id);
  if (part) announce(part);
}

/** Tell the pages open on each part of `project` that its measurements changed: each part's Measured panel lists the project's sizes (measure's measurements.ts sizesOf). */
export function toldParts(project: Session): void {
  for (const m of project.members ?? []) toldPart(m.id);
}

/** Change a part's role in its project; the parts and assembly that link it are rebuilt, as what it is to them changed. Its name stays: a rename is commands/rename.ts's, which rewrites the programs that link it. */
export async function changePart(project: Session, id: string, change: { role: PartRole }): Promise<Member | { refused: string }> {
  const was = memberOf(project, id);
  if (!was) return { refused: "no part of this project has that id" };
  if (was.role === change.role) return was;
  const now: Member = { ...was, role: change.role };
  await changeMembers(project, (members) => members.map((m) => (m.id === id ? now : m)));
  toldPart(id);
  const { relink } = await import("./links");
  relink(await getSession(id), `${now.name}, now ${now.role}`);
  return now;
}

/** Give a part the name programs link it by, the programs that link it rewritten first (commands/rename.ts). */
export async function setMemberName(project: Session, id: string, name: string): Promise<void> {
  await changeMembers(project, (members) => members.map((m) => (m.id === id ? { ...m, name } : m)));
  toldPart(id);
}

/** Take a deleted document out of the project it was a part of; the parts and assembly that linked it are rebuilt, and say it is gone. */
export async function leaveProject(id: string): Promise<void> {
  const project = await projectOf(id);
  reindex();
  if (!project) return;
  const gone = memberOf(project, id);
  await changeMembers(project, (members) => members.filter((m) => m.id !== id)).catch(() => undefined);
  reindex();
  if (gone) (await import("./links")).relinkGone(project, gone);
}

/** The project's parts as `change` makes them of what they are, written down under the project's lock. */
function changeMembers(project: Session, change: (members: Member[]) => Member[]): Promise<void> {
  return withDocument(project, async () => {
    writable(project);
    project.members = change(project.members ?? []);
    dated(project);
    await persist(project);
  });
}

/** Wake the project's lead when its parts report, or let it sleep. */
export async function setLeadPaused(project: Session, paused: boolean): Promise<void> {
  writable(project);
  project.leadPaused = paused || undefined;
  dated(project);
  await persist(project);
}

/** What the page shows of a document's project: a project's parts, or the project a part is of. */
export async function projectView(s: Session): Promise<Pick<DocumentView, "members" | "partOf" | "leadPaused">> {
  if (isProject(s)) return { members: s.members, ...(s.leadPaused ? { leadPaused: true as const } : {}) };
  const project = await projectOf(s.id);
  const member = project && memberOf(project, s.id);
  return project && member ? { partOf: { id: project.id, ...(project.title ? { title: project.title } : {}), member, ...(project.leadPaused ? { leadPaused: true as const } : {}) } } : {};
}
